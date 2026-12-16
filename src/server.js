import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, openSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { pipeline } from "node:stream";
import { KEY_PATTERN, TOKEN_PATTERN, resolveAsset } from "./artifact-path.js";
import {
  ARTIFACT_HEADERS,
  CHALLENGE_PATTERN,
  chromeHeaders,
  wrapperHeaders,
  FONT_HEADERS,
  HttpError,
  SERVER_TOKEN_PATTERN,
  STATIC_HEADERS,
  assertBearer,
  assertHost,
  assertOrigin,
  readJsonBody,
  sendJson,
  tokenProof,
} from "./http-guard.js";
import { claimDaemon } from "./daemon-lock.js";
import { EventStreams } from "./events.js";
import { name, version } from "./identity.js";
import { limits } from "./limits.js";
import { artifactKind } from "./markdown.js";
import { DRAFT_ID_PATTERN, EPOCH_PATTERN, SessionStore } from "./session-store.js";
import { readJson, writeJsonAtomic } from "./state-dir.js";
import { acceptWebSocket, isWebSocketHandshake, offeredProtocols } from "./websocket.js";

/**
 * What a bind to the recorded port fails with once it cannot be had. Windows answers EACCES, not
 * EADDRINUSE, where another account's socket or an exclusive one holds the port on the wildcard address.
 */
const PORT_GONE = new Set(["EADDRINUSE", "EACCES"]);
/** How often a running daemon looks that it still holds its state directory: one directory read. */
const LOCK_CHECK_MS = 2_000;
const browserDir = new URL("./browser/", import.meta.url);
// Read once at startup like the chrome page itself: these bytes never change while the
// daemon runs, and a Map keeps a request for "__proto__" from finding anything.
const staticFiles = new Map(
  Object.entries({
    "/sdk.js": "text/javascript; charset=utf-8",
    "/chrome.js": "text/javascript; charset=utf-8",
    "/chrome.css": "text/css; charset=utf-8",
    "/recover.js": "text/javascript; charset=utf-8",
    "/wrapper.js": "text/javascript; charset=utf-8",
    "/markdown.css": "text/css; charset=utf-8",
    "/house/brand.tokens.css": "text/css; charset=utf-8",
    "/house/roles.css": "text/css; charset=utf-8",
    "/house/scales.css": "text/css; charset=utf-8",
    "/house/components.css": "text/css; charset=utf-8",
    "/house/radiogroup.js": "text/javascript; charset=utf-8",
    "/house/fonts/archivo/archivo-latin-wdth-normal.woff2": "font/woff2",
    "/house/fonts/ibm-plex-mono/ibm-plex-mono-latin-400-normal.woff2": "font/woff2",
    "/house/fonts/literata/literata-latin-opsz-normal.woff2": "font/woff2",
    "/icon.svg": "image/svg+xml",
    "/icon-32.png": "image/png",
  }).map(([path, type]) => [
    path,
    { type, body: readFileSync(new URL(path.slice(1), browserDir)) },
  ]),
);
const chromeHtml = readFileSync(new URL("chrome.html", browserDir), "utf8");
const wrapperHtml = readFileSync(new URL("wrapper.html", browserDir), "utf8");
const missingHtml = readFileSync(new URL("missing.html", browserDir), "utf8");
const spentHtml = readFileSync(new URL("spent.html", browserDir), "utf8");

const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
};

/**
 * Starts the loopback server and records how to reach it in `server.json`, which
 * only the owning user can read: the token in it is the one credential that exists.
 *
 * A restart comes back on the port and with the token the last server recorded, so a tab opened
 * before an idle-out, a stop or an upgrade reconnects on its own. `port` 0 asks for exactly that,
 * falling back to an ephemeral port when the old one is taken or refused; any other port is used as given.
 *
 * Resolves to null when another daemon already serves the state directory: two would each hold their
 * own copy of every session and overwrite the other's. A start that loses the race to publish its
 * port may already have loaded sessions and bound one before it steps aside. It also resolves to null
 * when the directory's daemon was stopped after this process began (`claimDaemon`).
 */
export async function serve({
  stateDir,
  port = 0,
  idleMs = limits.idleShutdownMs,
  // Called once the daemon has closed itself: idle, or no longer holding its state directory.
  onIdle = () => {},
}) {
  const recorded = join(stateDir, "server.json");
  const lock = await claimDaemon(stateDir);
  if (!lock) return null;
  const previous = readJson(recorded);
  const store = new SessionStore(stateDir, { live: (key) => streams.live(key) });
  const streams = new EventStreams(store);
  let idleTimer;
  let lockCheck;
  // The daemon idles out on inactivity. An open tab keeps it alive by heartbeating while the reviewer
  // is on it, not merely by holding a stream open, so a review left and walked away from releases the
  // process instead of pinning it forever. Every request - a poll, a heartbeat - is that activity.
  // One still being answered is activity too: a poll is held for minutes, which an idle time set
  // shorter than that would otherwise cut off under the agent waiting on it. Not so a page's asset: a
  // paused video holds its answer open for as long as its tab stays, walked away from or not.
  let answering = 0;
  const touch = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => (answering > 0 ? touch() : close().then(onIdle)), idleMs);
    idleTimer.unref();
  };

  const boundPort = () => /** @type {import("node:net").AddressInfo} */ (server.address()).port;
  const server = createServer(async (req, res) => {
    touch();
    if (req.url?.startsWith("/api/")) {
      answering += 1;
      res.on("close", () => (answering -= 1));
    }
    try {
      await route(req, res, { store, streams, token, port: boundPort(), idleMs, lock });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (!(error instanceof HttpError)) console.error(error);
      if (status === 413) res.setHeader("connection", "close");
      if (!res.headersSent) sendJson(res, status, { error: error.message });
      else res.destroy();
    }
  });
  server.requestTimeout = limits.pollTimeoutMaxMs + 10_000;
  server.headersTimeout = 30_000;
  // No idle connection is closed on Node's keep-alive timer, so the browser always closes first (the
  // idle-out below is the one close). WebKit sends a request on an idle connection the server is
  // closing and never retries a POST that dies there, which lost an add after a 5 s idle
  // (docs/ENGINEERING-NOTES.md).
  server.keepAliveTimeout = 0;
  // An upgraded socket leaves the server's own connection tracking, so these are closed by hand.
  const sockets = new Set();
  server.on("upgrade", (req, socket) => {
    touch();
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    try {
      eventStream(req, socket, { store, streams, token, port: boundPort() });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (!(error instanceof HttpError)) console.error(error);
      socket.end(`HTTP/1.1 ${status} ${error.message}\r\nconnection: close\r\n\r\n`);
    }
  });

  const close = () =>
    new Promise((resolve) => {
      clearTimeout(idleTimer);
      clearInterval(lockCheck);
      streams.closeAll();
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve(undefined));
      server.closeAllConnections();
      lock.release();
    });

  const listen = (at) =>
    new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(at, "127.0.0.1", () => {
        server.off("error", reject);
        resolve(undefined);
      });
    });
  const reused = Number.isInteger(previous?.port) && previous.port > 0 ? previous.port : 0;
  try {
    await listen(port || reused);
  } catch (error) {
    if (port !== 0 || reused === 0 || !PORT_GONE.has(error.code)) throw error;
    await listen(0);
    console.error(
      `port ${reused} is taken, so tabs opened before this start cannot reconnect; listening on ${boundPort()}`,
    );
  }
  const bound = boundPort();
  // The token is kept only with the port it was paired with: a tab can reach no other port, and a
  // fresh token on a fresh port is one fewer place an old one is still worth anything.
  const token =
    bound === previous?.port && SERVER_TOKEN_PATTERN.test(previous.token ?? "")
      ? previous.token
      : randomBytes(24).toString("hex");
  // A listening server whose start failed has no idle-out yet, so it is closed here or it never
  // exits; a state directory removed under the start makes either write throw.
  try {
    if (!lock.publish(bound)) {
      await close();
      return null;
    }
    writeJsonAtomic(recorded, {
      pid: process.pid,
      port: bound,
      token,
      version,
      startedAt: new Date().toISOString(),
    });
  } catch (error) {
    await close();
    throw error;
  }
  touch();
  // A daemon whose state directory was removed under it serves on where no stop can find it, beside
  // the daemon the next start brings up there, so it closes once its lock is gone.
  lockCheck = setInterval(() => {
    if (lock.holds()) return;
    console.error(`${stateDir} no longer holds this daemon's lock, so it is closing`);
    close().then(onIdle);
  }, LOCK_CHECK_MS);
  lockCheck.unref();
  return { port: bound, token, close, server };
}

async function route(req, res, ctx) {
  const url = new URL(req.url, "http://127.0.0.1");
  const { pathname } = url;
  assertHost(req, ctx.port);

  if (req.method === "GET" && pathname === "/health") {
    const challenge = url.searchParams.get("challenge");
    const proof =
      challenge !== null && CHALLENGE_PATTERN.test(challenge)
        ? { proof: tokenProof(ctx.token, challenge) }
        : {};
    return sendJson(res, 200, {
      ok: true,
      app: name,
      version,
      pid: process.pid,
      idleMs: ctx.idleMs,
      ...proof,
    });
  }
  if (req.method === "POST" && pathname === "/shutdown") {
    assertOrigin(req, ctx.port);
    assertBearer(req, ctx.token);
    ctx.lock.stopped();
    sendJson(res, 200, { status: "stopping" });
    setImmediate(() => process.exit(0));
    return;
  }
  const asset = req.method === "GET" ? staticFiles.get(pathname) : undefined;
  if (asset) {
    // A rendered Markdown page loads the house faces from its opaque-origin frame, which makes each
    // load a CORS request; these are the package's own public font files, so nothing is exposed.
    const cors = asset.type.startsWith("font/") ? { "access-control-allow-origin": "*" } : {};
    res.writeHead(200, { ...STATIC_HEADERS, ...cors, "content-type": asset.type });
    return res.end(asset.body);
  }

  const chrome = pathname.match(/^\/session\/([^/]+)$/);
  if (req.method === "GET" && chrome) {
    // A reviewer reloading the link of a review the daemon let go of reads why, not an API error.
    let held = true;
    try {
      ctx.store.get(chrome[1]);
    } catch (error) {
      if (error.status !== 404) throw error;
      held = false;
    }
    res.writeHead(held ? 200 : 404, {
      ...chromeHeaders(req.headers.host),
      "content-type": "text/html; charset=utf-8",
    });
    return res.end(held ? chromeHtml : spentHtml);
  }
  if (req.method === "GET" && pathname === "/wrapper.html") {
    res.writeHead(200, {
      ...wrapperHeaders(req.headers.host),
      "content-type": "text/html; charset=utf-8",
    });
    return res.end(wrapperHtml);
  }

  const artifact = pathname.match(/^\/artifact\/([^/]+)\/([^/]+)\/(.*)$/);
  if (req.method === "GET" && artifact) return serveArtifact(req, res, ctx.store, artifact);

  if (pathname.startsWith("/api/")) return api(req, res, url, ctx);
  throw new HttpError(404, "not found");
}

async function api(req, res, url, ctx) {
  const { pathname } = url;
  assertBearer(req, ctx.token);
  if (req.method !== "GET") assertOrigin(req, ctx.port);

  if (req.method === "POST" && pathname === "/api/sessions") {
    const body = await readJsonBody(req);
    if (typeof body.file !== "string" || body.file === "")
      throw new HttpError(400, "file required");
    if (body.root !== undefined && (typeof body.root !== "string" || body.root === ""))
      throw new HttpError(400, "root must be a directory path");
    let session;
    try {
      session = ctx.store.open(body.file, body.root);
    } catch (error) {
      if (error?.code === "ENOENT") throw new HttpError(404, `no such file: ${body.file}`);
      throw error;
    }
    // Said to the agent now, where the reviewer would only meet an error in the tab. Any other failure to
    // read the page is the tab's to show, as before.
    try {
      ctx.store.page(session.key);
    } catch (error) {
      if (error instanceof HttpError && error.status === 415) throw error;
    }
    const status = reopenStatus(ctx.store, session, body.reopen === true);
    return sendJson(res, 200, {
      key: session.key,
      file: session.file,
      url: `http://127.0.0.1:${ctx.port}/session/${session.key}`,
      status,
      live: ctx.streams.live(session.key),
      outside: ctx.store.outside(session.key),
    });
  }

  if (req.method === "GET" && pathname === "/api/poll") {
    const file = url.searchParams.get("file");
    if (!file) throw new HttpError(400, "file required");
    const key = ctx.store.keyFor(file);
    const timeoutMs = pollTimeout(url.searchParams.get("timeoutMs"));
    const cursor = pollCursor(url.searchParams);
    const controller = new AbortController();
    req.on("close", () => controller.abort());
    const answer = await ctx.store.waitForFeedback(key, timeoutMs, controller.signal, cursor);
    if (answer === null) return;
    return reply(res, answer);
  }

  const draft = pathname.match(/^\/api\/([^/]+)\/drafts\/([^/]+)$/);
  if (req.method === "DELETE" && draft) {
    if (!DRAFT_ID_PATTERN.test(draft[2])) throw new HttpError(404, "no such draft");
    return sendJson(res, 200, ctx.store.removeDraft(draft[1], draft[2]));
  }
  if (req.method === "PATCH" && draft) {
    if (!DRAFT_ID_PATTERN.test(draft[2])) throw new HttpError(404, "no such draft");
    const body = await readJsonBody(req);
    return sendJson(res, 200, ctx.store.editDraft(draft[1], draft[2], body.prompt));
  }

  const keyed = pathname.match(/^\/api\/([^/]+)\/(session|prompts|drafts|events|end|replies)$/);
  if (!keyed) throw new HttpError(404, "not found");
  const [, key, action] = keyed;
  if (req.method === "GET" && action === "session")
    return sendJson(res, 200, ctx.store.bootstrap(key));
  if (req.method === "POST" && action === "drafts") {
    const body = await readJsonBody(req);
    return sendJson(res, 200, ctx.store.addDraft(key, body.draft, body.structure, body.blocks));
  }
  // Send: the reviewer's notes reach the agent only as drafts this server already holds.
  if (req.method === "POST" && action === "prompts") {
    await readJsonBody(req);
    return sendJson(res, 200, ctx.store.send(key));
  }
  if (req.method === "POST" && action === "replies") {
    const body = await readJsonBody(req);
    return reply(res, ctx.store.reply(key, body.uid, body));
  }
  if (req.method === "POST" && action === "end") {
    const body = await readJsonBody(req);
    if (body.by !== "user" && body.by !== "agent")
      throw new HttpError(400, "by must be user or agent");
    if (body.drafts !== undefined && body.drafts !== "send" && body.drafts !== "discard")
      throw new HttpError(400, "drafts must be send or discard");
    if (body.verdict !== undefined && (body.verdict !== "approved" || body.by !== "user"))
      throw new HttpError(400, "verdict must be approved, and only the reviewer gives it");
    if (body.verdict !== undefined && !Number.isSafeInteger(body.revision))
      throw new HttpError(400, "an approval names the revision it was given on; reload this tab");
    return reply(res, ctx.store.end(key, body.by, body.drafts, body.verdict, body.revision));
  }
  throw new HttpError(405, "method not allowed");
}

/**
 * A review the reviewer ended is not revived by the agent opening the file again; that
 * takes an explicit reopen. A review the agent ended is its own to resume.
 */
function reopenStatus(store, session, asked) {
  if (!session.endedAt) return "opened";
  if (!asked && session.endedBy === "user") return "user-ended";
  store.reopen(session.key);
  return "opened";
}

/**
 * The event stream is a WebSocket rather than a held HTTP response: a browser gives one host six
 * HTTP connections in all, and a stream held per tab left the sixth review tab unable to add a
 * note and the seventh unable to load. A browser cannot set a header on a WebSocket, so the token
 * travels as the offered subprotocol `bearer.<token>`, and the server answers with `events`.
 * Whatever the handshake itself proves wrong is refused outright; a refusal the tab must act on
 * is a close code after it, since a refused handshake reaches a page only as a failed connection:
 * 4401 the token, 4404 the review, both spent for good, and 4429 too many streams, worth retrying.
 */
function eventStream(req, socket, ctx) {
  assertHost(req, ctx.port);
  assertOrigin(req, ctx.port);
  const keyed = new URL(req.url, "http://127.0.0.1").pathname.match(/^\/api\/([^/]+)\/events$/);
  if (!keyed) throw new HttpError(404, "not found");
  const offered = offeredProtocols(req);
  if (!isWebSocketHandshake(req) || !offered.includes("events"))
    throw new HttpError(400, "not an event stream handshake");
  const channel = acceptWebSocket(req, socket, "events");
  const bearer = offered.find((name) => name.startsWith("bearer.")) ?? "";
  try {
    assertBearer({ headers: { authorization: `Bearer ${bearer.slice(7)}` } }, ctx.token);
    ctx.store.get(keyed[1]);
  } catch (error) {
    return channel.close(error.status === 401 ? 4401 : 4404, error.message);
  }
  if (ctx.streams.size >= limits.eventStreams) return channel.close(4429, "too many event streams");
  const detach = ctx.streams.open(keyed[1], (event) => channel.send(JSON.stringify(event)));
  socket.on("close", detach);
}

function pollTimeout(raw) {
  if (raw === null) return limits.pollTimeoutDefaultMs;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0)
    throw new HttpError(400, "timeoutMs must be a non-negative integer");
  return Math.min(value, limits.pollTimeoutMaxMs);
}

/**
 * The cursor a poll acknowledges: the highest note uid the agent has already received, and the
 * epoch of the session that numbered it. The two travel together, because a uid alone cannot say
 * which life of the session it counts in.
 */
function pollCursor(params) {
  const ack = params.get("ack");
  const epoch = params.get("epoch");
  if (ack === null && epoch === null) return undefined;
  const uid = Number(ack);
  if (ack === null || !Number.isInteger(uid) || uid < 0)
    throw new HttpError(400, "ack must be a non-negative integer");
  if (!EPOCH_PATTERN.test(epoch ?? ""))
    throw new HttpError(400, "ack needs the epoch of the session it was received from");
  return { uid, epoch };
}

/**
 * A review whose file moved or was deleted answers 410 with the same body to a poll, a reply and an end,
 * so the chrome's end fails visibly and the CLI prints it and exits 1.
 */
function reply(res, answer) {
  if (answer.status !== "gone") return sendJson(res, 200, answer);
  sendJson(res, 410, { ...answer, error: `${answer.file} was moved or deleted` });
}

function serveArtifact(req, res, store, match) {
  const [, key, token, rest] = match;
  if (!KEY_PATTERN.test(key) || !TOKEN_PATTERN.test(token)) throw new HttpError(404, "not found");
  const session = store.get(key);
  if (!timingSafeEqual(Buffer.from(token), Buffer.from(session.assetToken))) {
    throw new HttpError(404, "not found");
  }
  const file = resolveAsset(session.root, rest);
  if (!file) {
    res.writeHead(404, { ...ARTIFACT_HEADERS, "content-type": contentTypes[".html"] });
    return res.end(missingHtml);
  }
  const type = contentTypes[extname(file).toLowerCase()] ?? "application/octet-stream";
  if (file === session.file) {
    // A session opened before other files were refused still names one; it shows nothing.
    if (!artifactKind(file)) throw new HttpError(404, "not found");
    const { body } = store.show(
      session.key,
      Number(new URL(req.url, "http://x").searchParams.get("r")),
    );
    res.writeHead(200, { ...ARTIFACT_HEADERS, "content-type": contentTypes[".html"] });
    return res.end(body);
  }
  const headers = type.startsWith("font/") ? FONT_HEADERS : ARTIFACT_HEADERS;
  serveAsset(req, res, file, { ...headers, "content-type": type });
}

/**
 * Sends a file as it is read, so a long video neither fills memory nor holds up every other review,
 * and the one range of it a player asks for, without which Safari plays none and no browser seeks.
 */
function serveAsset(req, res, file, headers) {
  // Judged on the open file: one swapped for a pipe since its path was checked would never end.
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  const stat = fstatSync(fd);
  if (!stat.isFile()) {
    closeSync(fd);
    throw new HttpError(404, "not found");
  }
  const { size } = stat;
  const range = byteRange(req.headers.range, size);
  if (range === null || size === 0) {
    closeSync(fd);
    res.writeHead(range === null ? 416 : 200, {
      ...headers,
      "content-length": 0,
      ...(range === null && { "content-range": `bytes */${size}` }),
    });
    return res.end();
  }
  const { start, end } = range ?? { start: 0, end: size - 1 };
  res.writeHead(range ? 206 : 200, {
    ...headers,
    "accept-ranges": "bytes",
    "content-length": end - start + 1,
    ...(range && { "content-range": `bytes ${start}-${end}/${size}` }),
  });
  const { socket } = req;
  const bytes = createReadStream(file, { fd, start, end });
  // A reader that leaves, or a file that fails midway, ends both; the headers have gone by then. A file
  // cut short as it was sent ends without an error, and its reader would wait for the rest for ever.
  pipeline(bytes, res, () => {
    if (bytes.bytesRead < end - start + 1) socket.destroy();
  });
}

/** The single byte range asked for: undefined for the whole file, null for one the file cannot meet. */
function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
  if (!match || (match[1] === "" && match[2] === "")) return undefined;
  const last = Number(match[2]);
  if (match[1] === "")
    return last === 0 || size === 0 ? null : { start: Math.max(0, size - last), end: size - 1 };
  const start = Number(match[1]);
  if (match[2] !== "" && last < start) return undefined;
  if (start >= size) return null;
  return { start, end: match[2] === "" ? size - 1 : Math.min(last, size - 1) };
}
