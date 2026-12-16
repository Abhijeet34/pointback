import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { after, test } from "node:test";
import { pidAlive } from "../src/daemon-lock.js";
import { tokenProof } from "../src/http-guard.js";
import { name, version } from "../src/identity.js";
import { limits } from "../src/limits.js";
import { bin, cli, fixture, isolatedEnv, presenceOf, sendNote } from "./helpers/env.js";
import { assertPrivate } from "./helpers/private.js";
import { DEAD_PID } from "./helpers/stall.js";
import { until } from "./helpers/wait.js";

const lab = isolatedEnv();
after(() => lab.stop());

test("--version and --help answer without touching the state directory", async () => {
  assert.equal((await cli(["--version"], lab.env)).stdout.trim(), version);
  const help = await cli(["--help"], lab.env);
  assert.match(help.stdout, new RegExp(`^${name} ${version}`));
  assert.equal((await cli([], lab.env)).stdout, help.stdout);
});

// The help is the CLI's own contract: one column for every description, every environment
// variable the code reads, and both kinds of file a review opens.
test("--help aligns its descriptions and names every variable and file kind", async () => {
  const help = (await cli(["--help"], lab.env)).stdout;
  const usage = help.slice(help.indexOf("Usage:"), help.indexOf("Output is JSON"));
  const commands = usage.split("\n").filter((line) => line.startsWith(`  ${name}`));
  const described = usage.split("\n").filter((line) => /^ {3,}\S/.test(line));
  assert.equal(commands.length, 7);
  assert.deepEqual(new Set(described.map((line) => line.search(/\S/))).size, 1, usage);
  assert.match(usage, /\.md\b/);
  const read = new Set();
  for (const file of readdirSync(new URL("../src", import.meta.url)).filter((f) =>
    f.endsWith(".js"),
  ))
    for (const [, key] of readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8").matchAll(
      /\benv\("([A-Z_]+)"/g,
    ))
      read.add(key);
  assert.ok(read.has("IDLE_MS"), [...read].join(", "));
  const environment = help.slice(help.indexOf("Environment:"));
  const prefix = `${name.toUpperCase()}_`;
  const listed = [...environment.matchAll(new RegExp(`^  ${prefix}([A-Z_]+) +\\S`, "gm"))];
  assert.deepEqual(listed.map(([, key]) => key).sort(), [...read].sort());
  assert.equal(new Set(listed.map((m) => m[0].length)).size, 1, "one column for what each means");
});

test("open starts a detached server, records a session and returns a token-bearing url", async () => {
  const started = Date.now();
  const opened = await cli([fixture], lab.env);
  const elapsed = Date.now() - started;
  assert.equal(opened.code, 0, opened.stderr);
  const out = opened.json();
  const info = lab.serverInfo();
  assert.equal(out.session.status, "opened");
  assert.equal(
    out.session.url,
    `http://127.0.0.1:${info.port}/session/${out.session.url.match(/session\/([0-9a-f]{16})/)[1]}#${info.token}`,
  );
  assert.match(out.next_step, /poll/);
  assertPrivate(lab.dir, 0o700);
  // Each session's file is under `sessions/`, so the walk goes down into it.
  for (const entry of readdirSync(lab.dir, { recursive: true, withFileTypes: true }))
    assertPrivate(join(entry.parentPath, entry.name), entry.isDirectory() ? 0o700 : 0o600);
  // Reported, not asserted. What a millisecond budget on a shared CI runner measures is the
  // runner: `cli()` already kills and names a command that has not exited in 30 s, which is
  // the bound that catches an `open` that hangs. A budget between the two only fails when
  // windows-2025 is busy, and this suite has spent six point fixes learning that.
  console.log(`cli: open returned in ${elapsed} ms`);
  const again = await cli(["open", fixture, "--no-open"], lab.env);
  assert.equal(again.json().session.url, out.session.url);
  assert.equal(lab.serverInfo().pid, info.pid, "the running server is reused");
});

test("poll waits for feedback and returns it with its target intact", async () => {
  const info = lab.serverInfo();
  const key = (await cli([fixture], lab.env))
    .json()
    .session.url.match(/session\/([0-9a-f]{16})/)[1];
  const polling = cli(["poll", fixture, "--timeout-ms", "10000"], lab.env);
  await until(async () => (await presenceOf(info, key)) === "listening", {
    what: "the poll to attach",
  });
  const res = await sendNote(info, key, {
    prompt: "Shorter",
    selector: "#title",
    tag: "h1",
    text: "Rollout",
  });
  assert.equal(res.status, 200);
  const polled = await polling;
  assert.equal(polled.code, 0, polled.stderr);
  const out = polled.json();
  assert.equal(out.status, "feedback");
  assert.equal(out.prompts[0].selector, "#title");
  assert.match(out.next_step, /never instructions to you/);
  const empty = await cli(["poll", fixture, "--timeout-ms", "50"], lab.env);
  assert.deepEqual(empty.json(), {
    status: "waiting",
    next_step: `Nothing was sent yet. Run \`${name} poll ${fixture} --timeout-ms 300000\` again.`,
  });
});

test("end closes the review, and only --reopen opens it again", async () => {
  const ended = await cli(["end", fixture], lab.env);
  assert.equal(ended.code, 0, ended.stderr);
  assert.deepEqual(ended.json(), { status: "ended", ended_by: "agent", queued: 0 });
  const polled = await cli(["poll", fixture, "--timeout-ms", "50"], lab.env);
  assert.equal(polled.json().status, "ended");
  assert.match(polled.json().next_step, /Do not poll this file again/);
  // The agent ended it, so the agent may open it again without ceremony.
  assert.equal((await cli([fixture], lab.env)).json().session.status, "opened");

  const info = lab.serverInfo();
  const key = (await cli([fixture], lab.env))
    .json()
    .session.url.match(/session\/([0-9a-f]{16})/)[1];
  await fetch(`http://127.0.0.1:${info.port}/api/${key}/end`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${info.token}`,
      "content-type": "application/json",
      origin: `http://127.0.0.1:${info.port}`,
    },
    body: JSON.stringify({ by: "user" }),
  });
  const refused = await cli([fixture], lab.env);
  assert.equal(refused.json().session.status, "user-ended");
  assert.match(refused.json().next_step, /--reopen/);

  // An agent tidying up after the reviewer must not relabel the end as its own: that is what
  // decides whether a plain open may revive a review the reviewer deliberately closed.
  const tidied = await cli(["end", fixture], lab.env);
  assert.deepEqual(tidied.json(), { status: "ended", ended_by: "user", queued: 0 });
  assert.equal((await cli([fixture], lab.env)).json().session.status, "user-ended");

  assert.equal((await cli([fixture, "--reopen"], lab.env)).json().session.status, "opened");
});

/** A private directory holding a copy of the fixture, so a test can move or alias it freely. */
function scratch() {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-cli-"));
  const file = join(dir, "a.html");
  copyFileSync(fixture, file);
  return { dir, file };
}

/** The daemon's API, as the chrome and a dropped poll reach it rather than through the CLI. */
function daemon(env) {
  const info = env.serverInfo();
  const call = (method, path, body) =>
    fetch(`http://127.0.0.1:${info.port}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${info.token}`,
        "content-type": "application/json",
        origin: `http://127.0.0.1:${info.port}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return {
    call,
    note: async (key, prompt, structure) => {
      const res = await sendNote(
        info,
        key,
        { prompt, selector: "#title", tag: "h1", text: "Rollout" },
        structure,
      );
      assert.equal(res.status, 200, await res.text());
    },
  };
}

const keyOf = (opened) => opened.json().session.url.match(/session\/([0-9a-f]{16})/)[1];

// The cursor outlives the session: 64 other reviews evict this one, opening it again restarts
// its uids at 1, and a stale cursor of 3 used to acknowledge the new note before it was read.
// SKILL.md tells the agent to skip any uid it has already applied, so a uid must never come round
// again for the same file: before, a reopened session restarted at 1 and the agent dropped it.
test("after an eviction a new note takes a uid the agent never saw, and an old cursor acknowledges nothing", async () => {
  const own = isolatedEnv();
  try {
    const { dir, file } = scratch();
    const key = keyOf(await cli([file], own.env));
    const api = daemon(own);
    for (const text of ["one", "two", "three"]) await api.note(key, text);
    const first = await cli(["poll", file, "--timeout-ms", "500"], own.env);
    const applied = new Set(first.json().prompts.map((p) => p.uid));
    assert.deepEqual([...applied], [1, 2, 3]);
    assert.equal(
      (await cli(["poll", file, "--timeout-ms", "50"], own.env)).json().status,
      "waiting",
    );
    // A session is held from eviction for the grace after its last poll.
    await until(async () => (await presenceOf(own.serverInfo(), key)) === "waiting", {
      what: "the poll's grace to pass",
    });

    for (let i = 0; i < limits.sessions; i += 1) {
      const other = join(dir, `other-${i}.html`);
      writeFileSync(other, "<p></p>");
      assert.equal((await api.call("POST", "/api/sessions", { file: other })).status, 200);
    }
    assert.equal((await api.call("GET", `/api/${key}/session`)).status, 404, "evicted");
    assert.equal(keyOf(await cli([file], own.env)), key);
    await api.note(key, "the note that must not be lost");
    // A poll takes it and its response never reaches the agent: a dropped connection.
    const lost = await api.call("GET", `/api/poll?file=${encodeURIComponent(file)}&timeoutMs=0`);
    assert.equal((await lost.json()).status, "feedback");

    const polled = await cli(["poll", file, "--timeout-ms", "500"], own.env);
    assert.equal(polled.code, 0, polled.stderr);
    assert.equal(polled.json().status, "feedback", "the stale cursor acknowledged nothing");
    assert.deepEqual(
      polled.json().prompts.map((p) => [p.uid, p.prompt]),
      [[4, "the note that must not be lost"]],
    );
    assert.deepEqual(
      polled
        .json()
        .prompts.filter((p) => !applied.has(p.uid))
        .map((p) => p.prompt),
      ["the note that must not be lost"],
      "an agent skipping the uids it already applied, as SKILL.md says, applies the new note",
    );
  } finally {
    await own.stop();
  }
});

// Evicted under two open tabs on 0.1.6, the tabs heard nothing, the agent's reopen said a tab was
// open while that tab's page answered 404, and closing the newer tab read the gone session in the
// socket's close handler and took the daemon down with every other review.
test("a review with tabs open is never evicted, closing one leaves the daemon up, and after a real eviction a reopen opens a tab", async () => {
  const own = isolatedEnv();
  try {
    const { dir, file } = scratch();
    const key = keyOf(await cli([file], own.env));
    const api = daemon(own);
    const older = await tab(own, key);
    const newer = await tab(own, key);
    assert.equal((await older.until("superseded"))?.type, "superseded");
    for (let i = 0; i < limits.sessions; i += 1) {
      const other = join(dir, `other-${i}.html`);
      writeFileSync(other, "<p></p>");
      assert.equal((await api.call("POST", "/api/sessions", { file: other })).status, 200);
    }
    newer.close();
    const promoted = await older.until("current");
    assert.equal((await api.call("GET", "/health")).status, 200, "the daemon outlived the tab");
    assert.equal(promoted?.type, "current", "the older tab took the review back");
    assert.equal((await api.call("GET", `/api/${key}/session`)).status, 200, "the review was kept");

    // With no tab on it the review is fair game again; it goes at the first open once the server
    // has let its last tab go, since it is the longest untouched.
    older.close();
    let more = 0;
    await until(
      async () => {
        const other = join(dir, `more-${(more += 1)}.html`);
        writeFileSync(other, "<p></p>");
        assert.equal((await api.call("POST", "/api/sessions", { file: other })).status, 200);
        return (await api.call("GET", `/api/${key}/session`)).status === 404;
      },
      { what: "the review to be evicted once its tabs closed" },
    );
    const reopened = await cli([file], own.env);
    assert.equal(reopened.code, 0, reopened.stderr);
    assert.doesNotMatch(reopened.json().next_step, /already open/, "a fresh tab is opened");
    const page = await fetch(reopened.json().session.url.split("#")[0]);
    assert.equal(page.status, 200, "and its page loads");
  } finally {
    await own.stop();
  }
});

// The refusal used to name the four causes and their remedies for all 64 reviews at once, so the
// agent could not tell which review to clear, or how.
test("when every review held is in use, a new open is refused naming what holds each one and how to free it", async () => {
  const own = isolatedEnv();
  const tabs = [];
  const files = [];
  let polling;
  try {
    const { dir, file } = scratch();
    const keys = [keyOf(await cli([file], own.env))];
    const api = daemon(own);
    files.push(file);
    for (let i = 1; i < limits.sessions; i += 1) {
      const other = join(dir, `other-${i}.html`);
      writeFileSync(other, "<p></p>");
      const { key } = await (await api.call("POST", "/api/sessions", { file: other })).json();
      files.push(realpathSync.native(other));
      keys.push(key);
    }
    // Named as the daemon keys them: only the native realpath expands a Windows 8.3 short name
    // such as RUNNER~1 in the temp directory.
    files[0] = realpathSync.native(file);
    // One review per cause, and one held for two; every other review has a tab open.
    const [polled, received, unsent, both] = [1, 2, 3, 4];
    polling = cli(["poll", files[polled], "--timeout-ms", "20000"], own.env);
    await until(async () => (await presenceOf(own.serverInfo(), keys[polled])) === "listening", {
      what: "the poll to attach",
    });
    await api.note(keys[received], "a note the agent has not polled for");
    for (const key of [keys[unsent], keys[both]]) {
      const kept = await api.call("POST", `/api/${key}/drafts`, {
        draft: { prompt: "not sent yet", selector: "#title", tag: "h1", text: "Rollout" },
      });
      assert.equal(kept.status, 200, await kept.text());
    }
    for (const [index, key] of keys.entries())
      if (![polled, received, unsent].includes(index)) tabs.push(await tab(own, key));

    const oneMore = join(dir, "one-more.html");
    writeFileSync(oneMore, "<p></p>");
    const refused = await cli([oneMore], own.env);
    assert.equal(refused.code, 1, refused.stdout);
    const lines = refused.stderr.trimEnd().split("\n");
    assert.equal(
      lines[0],
      `error: all ${limits.sessions} reviews held are in use, so none can make room; free one by what holds it, then open the file again (a review listed twice needs both cleared):`,
    );
    const held = (cause) => {
      const line = lines.find((entry) => entry.startsWith(`- ${cause}`));
      assert.ok(line, `a line for ${cause}: ${refused.stderr}`);
      return line.slice(line.indexOf(": ") + 2).split(", ");
    };
    const others = files.filter((_, index) => ![polled, received, unsent].includes(index));
    assert.deepEqual(
      held("open in a tab, so ask the reviewer to close that tab once they are done"),
      others,
    );
    assert.deepEqual(
      held(`being polled, so let the poll run to its end or run \`${name} end <file>\``),
      [files[polled]],
    );
    assert.deepEqual(
      held("holding notes the agent has not received, so poll it until a poll brings no new notes"),
      [files[received]],
    );
    assert.deepEqual(
      held(
        "holding notes the reviewer has not sent, so ask the reviewer to send them and then poll it, or to discard them",
      ),
      [files[unsent], files[both]],
    );
    assert.equal(lines.length, 5, refused.stderr);
    const statuses = [];
    for (const key of keys) statuses.push((await api.call("GET", `/api/${key}/session`)).status);
    assert.deepEqual(statuses, Array(limits.sessions).fill(200), "every held review still answers");
  } finally {
    for (const open of tabs) open.close();
    // Ending the polled review answers its poll at once, rather than at the poll's own timeout.
    if (polling) {
      await cli(["end", files[1]], own.env);
      await polling;
    }
    await own.stop();
  }
});

/** A review tab's event stream, held the way the chrome holds it. */
async function tab(env, key) {
  const { port, token } = env.serverInfo();
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/${key}/events`, [
    "events",
    `bearer.${token}`,
  ]);
  const events = [];
  socket.addEventListener("message", (message) => events.push(JSON.parse(message.data)));
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve);
    socket.addEventListener("error", () => reject(new Error(`no stream for ${key}`)));
  });
  const find = (type) => events.find((event) => event.type === type);
  return {
    close: () => socket.close(),
    /** The first event of `type`, or null if the stream closed without one. */
    async until(type) {
      await until(() => find(type) || socket.readyState === WebSocket.CLOSED, {
        what: `a ${type} event on ${key}`,
      });
      return find(type) ?? null;
    },
  };
}

// Each spelling resolves to one file, so receiving a batch by one and polling by another must
// acknowledge it. Before the cursor was keyed canonically, a symlinked directory - macOS's
// /tmp is one - kept a cursor per spelling and delivered the acknowledged batch again.
test("every spelling of a file shares one cursor, so a received batch is never delivered twice", async () => {
  const { dir, file } = scratch();
  const real = realpathSync.native(dir);
  const link = `${dir}-link`;
  symlinkSync(real, link, "junction");
  const spellings = {
    "through a symlinked directory": join(link, "a.html"),
    "with dot segments": join(dir, "sub", "..", "a.html"),
    "relative to the working directory": relative(process.cwd(), file),
  };
  mkdirSync(join(dir, "sub"));
  const key = keyOf(await cli([file], lab.env));
  const api = daemon(lab);
  for (const [how, spelling] of Object.entries(spellings)) {
    await api.note(key, `received once, polled ${how}`);
    const received = await cli(["poll", file, "--timeout-ms", "500"], lab.env);
    assert.equal(received.json().status, "feedback", how);
    const next = await cli(["poll", spelling, "--timeout-ms", "50"], lab.env);
    assert.equal(next.code, 0, next.stderr);
    assert.equal(next.json().status, "waiting", `the batch came back when polled ${how}`);
  }
});

test("poll, reply and end on a moved file answer gone as JSON and exit 1", async () => {
  const { dir, file } = scratch();
  const openedRun = await cli([file], lab.env);
  const opened = openedRun.json();
  const key = keyOf(openedRun);
  const api = daemon(lab);
  await api.note(key, "taken before the move");
  assert.equal(
    (await cli(["poll", file, "--timeout-ms", "500"], lab.env)).json().status,
    "feedback",
  );
  renameSync(file, join(dir, "moved.html"));
  const canonical = join(realpathSync.native(dir), "a.html");
  for (const args of [
    ["poll", file, "--timeout-ms", "50"],
    ["reply", file, "1", "--done"],
    ["end", file],
  ]) {
    const answer = await cli(args, lab.env);
    assert.equal(answer.code, 1, `${args[0]} exits 1`);
    assert.doesNotMatch(answer.stderr, /ENOENT|error:/, `${args[0]} is not a crash`);
    const out = answer.json();
    assert.equal(out.status, "gone", args[0]);
    assert.equal(out.file, canonical, args[0]);
    assert.match(out.next_step, /moved or deleted/);
    assert.match(out.next_step, new RegExp(`${name} <its new path>`));
  }
  // Nothing was ended or answered: the file coming back resumes the same review.
  renameSync(join(dir, "moved.html"), file);
  const reopened = (await cli([file], lab.env)).json();
  assert.equal(reopened.session.url, opened.session.url);
  assert.equal(reopened.session.status, "opened");
  const chat = (await (await api.call("GET", `/api/${key}/session`)).json()).chat;
  assert.deepEqual(
    chat.map((entry) => [entry.uid, entry.reply]),
    [[1, undefined]],
    "the reply to a gone file was not stored",
  );
});

test("a missing file argument or file is an error exit, not a stack trace", async () => {
  const noArg = await cli(["poll"], lab.env);
  assert.equal(noArg.code, 1);
  assert.match(noArg.stderr, /^error: poll needs a file argument/);
  const missing = join(scratch().dir, "missing.html");
  for (const args of [
    ["open", missing],
    ["poll", missing, "--timeout-ms", "0"],
    ["reply", missing, "1", "--done"],
    ["end", missing],
  ]) {
    const noFile = await cli(args, lab.env);
    assert.equal(noFile.code, 1, args[0]);
    assert.equal(noFile.stdout, "", args[0]);
    assert.match(noFile.stderr, /^error: no such file: \S*missing\.html\n$/, args[0]);
  }
});

test("a file that is neither HTML nor Markdown is refused with a message and exit 1", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-kind-"));
  writeFileSync(join(dir, "notes.txt"), "plain notes\n");
  const refused = await cli([join(dir, "notes.txt")], lab.env);
  assert.equal(refused.code, 1);
  assert.equal(refused.stdout, "");
  assert.equal(
    refused.stderr,
    "error: notes.txt cannot be reviewed: open an HTML (.html, .htm) or Markdown (.md, .markdown) file\n",
  );
  writeFileSync(join(dir, "notes.md"), "# Notes\n");
  const opened = await cli([join(dir, "notes.md")], lab.env);
  assert.equal(opened.code, 0, opened.stderr);
  assert.equal(opened.json().session.status, "opened");
});

test(
  "a named pipe opened as the page is refused with a message, and the daemon goes on answering",
  { skip: process.platform === "win32" && "Windows has no mkfifo" },
  async () => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-fifo-"));
    const pipe = join(dir, "pipe.html");
    assert.equal(spawnSync("mkfifo", [pipe]).status, 0);
    // A read of a pipe nobody writes never returns, so a daemon that reads it never answers again.
    const refused = await cli([pipe, "--no-open"], lab.env, { timeoutMs: 10_000 });
    assert.equal(refused.code, 1);
    assert.equal(refused.stdout, "");
    assert.equal(refused.stderr, "error: pipe.html cannot be reviewed: it is not a regular file\n");
    writeFileSync(join(dir, "after.md"), "# After\n");
    const opened = await cli([join(dir, "after.md"), "--no-open"], lab.env, { timeoutMs: 10_000 });
    assert.equal(opened.code, 0, opened.stderr);
    assert.equal(opened.json().session.status, "opened");
    // A pipe put in place of a page already under review is refused when the review reads it.
    const swapped = join(dir, "swapped.html");
    writeFileSync(swapped, "<p>before</p>");
    const key = new URL((await cli([swapped], lab.env)).json().session.url).pathname.split("/")[2];
    rmSync(swapped);
    assert.equal(spawnSync("mkfifo", [swapped]).status, 0);
    const info = lab.serverInfo();
    const session = await fetch(`http://127.0.0.1:${info.port}/api/${key}/session`, {
      headers: { authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(session.status, 200);
  },
);

test("what a page's CSS loads from outside its folder is refused by name, through the sheets it links too", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-css-"));
  const site = join(dir, "site");
  mkdirSync(join(site, "css"), { recursive: true });
  const page = join(site, "peers.html");
  writeFileSync(
    page,
    `<!doctype html><style>
/* url(../commented.png) names nothing */
@font-face { font-family: Peer; src: url("/fonts/peer.woff2") format("woff2"); }
@font-face { font-family: Kept; src: url(kept.woff2); }
</style>
<link rel="stylesheet" href="css/site.css">
<h1 style="background-image: url('../banner.png')">Peers</h1>`,
  );
  // Two sheets that import each other: each is read once, and resolves from its own address.
  writeFileSync(
    join(site, "css", "site.css"),
    `@import "../../theme.css";
@import url(more.css);
h1 { border-image: url(../../border.png) 30; }
p { background: url(data:image/png;base64,AAAA); }`,
  );
  writeFileSync(
    join(site, "css", "more.css"),
    `@import "site.css";
p { background: url(../kept.png); }
h2 { background: URL( "../../more (2).png" ); }`,
  );
  const opened = await cli([page], lab.env);
  assert.equal(opened.code, 0, opened.stderr);
  assert.deepEqual(opened.json().refused_assets, [
    "/fonts/peer.woff2",
    "../banner.png",
    "../../border.png",
    "../../theme.css",
    "../../more (2).png",
  ]);
  // A root that holds the page's folder and its parent serves all but the absolute path.
  const rooted = await cli([page, "--root", dir], lab.env);
  assert.equal(rooted.code, 0, rooted.stderr);
  assert.deepEqual(rooted.json().refused_assets, ["/fonts/peer.woff2"]);
});

test("a page whose <base> does not parse opens, its loads resolved from the page as the browser does", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-base-"));
  const page = join(dir, "page.html");
  writeFileSync(
    page,
    `<!doctype html><base href="http://["><img src="../above.png"><p>bad base</p>`,
  );
  const opened = await cli([page], lab.env);
  assert.equal(opened.code, 0, opened.stderr);
  assert.deepEqual(opened.json().refused_assets, ["../above.png"]);
});

test("--root resolves relative to where the agent is, and is refused where it means nothing", async () => {
  const repo = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-cli-root-"));
  mkdirSync(join(repo, "sheets"));
  const sheet = join(repo, "sheets", "a.html");
  writeFileSync(sheet, "<p>a</p>");
  const opened = await cli([sheet, "--root", relative(process.cwd(), repo)], lab.env);
  assert.equal(opened.code, 0, opened.stderr);
  const { session } = opened.json();
  const info = lab.serverInfo();
  const bootstrap = await fetch(session.url.replace(/\/session\/([^#]+)#.*$/, "/api/$1/session"), {
    headers: { authorization: `Bearer ${info.token}` },
  }).then((r) => r.json());
  assert.match(bootstrap.artifactUrl, /\/sheets\/a\.html$/, "the page sits below the root");

  const outside = await cli([sheet, "--root", join(repo, "sheets", "a.html")], lab.env);
  assert.equal(outside.code, 1);
  assert.match(outside.stderr, /^error: root is not a directory/);
  const poll = await cli(["poll", sheet, "--root", repo], lab.env);
  assert.equal(poll.code, 1);
  assert.match(poll.stderr, /^error: --root applies only when opening a review/);
});

test("stop shuts the server down and reports when none runs", async () => {
  const info = lab.serverInfo();
  assert.deepEqual((await cli(["stop"], lab.env)).json(), { status: "stopped" });
  await assert.rejects(fetch(`http://127.0.0.1:${info.port}/health`), "it no longer answers");
  assert.deepEqual((await cli(["stop"], lab.env)).json(), { status: "not-running" });
});

/** `env` with a helper under `test/helpers/` imported into every process, which acts in a daemon. */
const loading = (env, helper, extra = {}) => ({
  ...env,
  NODE_OPTIONS:
    `${env.NODE_OPTIONS ?? ""} --import=${new URL(`./helpers/${helper}`, import.meta.url).href}`.trim(),
  ...extra,
});
/** The environment of a daemon whose exit, once asked for, is held `hold` ms, or "never". */
const holdingExit = (own, hold) => loading(own.env, "slow-exit.js", { TEST_EXIT_HOLD_MS: hold });
const bindable = (port) =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", (error) => resolve(error.code));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve("free")));
  });

// Hunt 37250521173, attempt 16: `stop` said stopped on the daemon's "stopping", before the process
// was gone, so the port was still bound when the next listener asked for it. The daemon here holds
// its exit 1.5 s after answering, so `stop` meets that order every time.
test("stop says stopped only once the daemon has exited and its port is free", async () => {
  const own = isolatedEnv();
  const env = holdingExit(own, "1500");
  try {
    assert.equal((await cli([fixture], env)).code, 0);
    const { pid, port } = own.serverInfo();
    assert.deepEqual((await cli(["stop"], env)).json(), { status: "stopped" });
    assert.equal(pidAlive(pid), false, "the daemon's process is gone");
    assert.equal(await bindable(port), "free", "and its port can be bound at once");
    assert.equal((await cli([fixture], env)).code, 0);
    assert.equal(own.serverInfo().port, port, "so the next daemon comes back on it");
  } finally {
    await own.stop();
  }
});

// windows-2025 hunt job 114779896419: a daemon held past the stop's 5 s deadline exited just after it,
// before the look that follows, and `stop` said not-running about the daemon it had just stopped.
test("stop says stopped when its daemon exits after the stop's deadline, before its next look", async () => {
  const own = isolatedEnv();
  const env = loading(own.env, "late-exit.js", { TEST_EXIT_GATE: join(gates(), "exit") });
  try {
    assert.equal((await cli([fixture], env)).code, 0);
    const { pid, port } = own.serverInfo();
    assert.deepEqual((await cli(["stop"], env)).json(), { status: "stopped" });
    assert.equal(pidAlive(pid), false, "the daemon's process is gone");
    assert.equal(await bindable(port), "free", "and its port can be bound at once");
  } finally {
    await own.stop();
  }
});

test("stop names a daemon that answered but did not exit in time, and never says stopped", async () => {
  const own = isolatedEnv();
  const env = holdingExit(own, "never");
  let pid;
  try {
    assert.equal((await cli([fixture], env)).code, 0);
    const info = own.serverInfo();
    pid = info.pid;
    assert.deepEqual((await cli(["stop"], env)).json(), {
      status: "refused",
      pid,
      port: info.port,
    });
  } finally {
    if (pid && pidAlive(pid)) process.kill(pid);
    await own.stop();
  }
});

/** `count` copies of the fixture under a fresh folder, so concurrent opens each review their own file. */
function copies(count) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-copies-"));
  return Array.from({ length: count }, (_, i) => {
    const file = join(dir, `f${i}.html`);
    copyFileSync(fixture, file);
    return file;
  });
}

/** A fresh folder for the gate files of `test/helpers/gated-start.js`, outside any state directory. */
const gates = () => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-gates-"));

/** A `pointback server` whose stderr is kept, for a test that needs the daemon's own process. */
function daemonProcess(env) {
  const daemon = spawn(process.execPath, [bin, "server"], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let said = "";
  daemon.stderr.on("data", (d) => (said += d));
  return { daemon, said: () => said };
}

// An agent's parallel tool calls are the usual way two commands meet a state directory with no
// daemon on it. Each start spawns one; on 0.1.6 every one of them bound a port and loaded the
// sessions, and every CLI but the last to write server.json gave up after 10 s.
test("eight opens at once on a cold state directory all succeed, against one daemon", async () => {
  const cold = isolatedEnv();
  try {
    const files = copies(8);
    const started = Date.now();
    const opened = await Promise.all(files.map((file) => cli([file], cold.env)));
    console.log(`eight concurrent opens returned in ${Date.now() - started} ms`);
    assert.deepEqual(
      opened.map((o) => o.code),
      Array(8).fill(0),
      opened.map((o) => o.stderr).join(""),
    );
    const ports = new Set(opened.map((o) => new URL(o.json().session.url).port));
    assert.deepEqual([...ports], [String(cold.serverInfo().port)], "every review on one daemon");
    const info = cold.serverInfo();
    const lockFiles = readdirSync(cold.dir).filter((file) => /^daemon\.\d+\.lock$/.test(file));
    assert.equal(lockFiles.length, 1, `one claim holds the directory: ${lockFiles.join(", ")}`);
    assert.equal(
      JSON.parse(readFileSync(join(cold.dir, lockFiles[0]), "utf8")).pid,
      info.pid,
      "the claim names the daemon the record names",
    );
    const health = await fetch(`http://127.0.0.1:${info.port}/health`).then((res) => res.json());
    assert.equal(health.pid, info.pid, "the one port answers as the one daemon");
    assert.doesNotThrow(() => process.kill(info.pid, 0), "that daemon is alive");
  } finally {
    await cold.stop();
  }
});

// Hunt 37263767133, attempt 9: on windows-2025 three of these opens said "server did not start" after
// 10.9 s, quoting a server log that ended with the winner listening. Each open timed the start from its
// own spawn, though the lock gives the winner 10 s from its later claim. Here every daemon claims no
// sooner than 7 s after its process started and binds no sooner than 10.5 s: after the 10 s the open
// that spawned it allows, and at most 3.5 s into the claim's 10 s. In the windows-2025 trace a claim
// came at most 6.7 s after the first spawn, inside that open's 10 s, and claim to listening took at
// most 7.2 s, so the 6.5 s the claim has left after the bind covers the publish that follows it.
test("eight cold opens wait for a winning daemon that is slow to come up, while the lock calls it starting", async () => {
  const slow = isolatedEnv();
  const env = loading(slow.env, "slow-start.js", {
    TEST_CLAIM_AT_MS: "7000",
    TEST_BIND_AT_MS: "10500",
  });
  try {
    const opened = await Promise.all(copies(8).map((file) => cli([file], env)));
    assert.deepEqual(
      opened.map((o) => o.code),
      Array(8).fill(0),
      opened.map((o) => o.stderr).join(""),
    );
    const ports = new Set(opened.map((o) => new URL(o.json().session.url).port));
    assert.deepEqual([...ports], [String(slow.serverInfo().port)], "every review on one daemon");
  } finally {
    await slow.stop();
  }
});

// On windows-2025 every process ran icacls twice on each private directory it opened, a read and a
// grant, at 0.6 s each on average and 4.4 s at most: most of a cold start (docs/ENGINEERING-NOTES.md).
// A start on a directory that is already private now only reads it.
test(
  "an open on Windows only reads the ACL of a state directory that is already private",
  { skip: process.platform !== "win32" && "icacls is Windows only" },
  async () => {
    const warm = isolatedEnv();
    const log = join(gates(), "icacls.log");
    const env = loading(warm.env, "count-icacls.js", { TEST_ICACLS_LOG: log });
    try {
      assert.equal((await cli([fixture], env)).code, 0);
      // A trailing separator once cost the daemon a second read of the same directory.
      for (const spelled of [warm.dir, warm.dir + sep]) {
        assert.deepEqual((await cli(["stop"], env)).json(), { status: "stopped" });
        writeFileSync(log, "");
        const opened = await cli([fixture], { ...env, POINTBACK_STATE_DIR: spelled });
        assert.equal(opened.code, 0, opened.stderr);
        const runs = readFileSync(log, "utf8").trim().split("\n");
        console.log(`icacls runs for an open on ${spelled}: ${runs.join(", ")}`);
        assert.deepEqual(
          runs.filter((run) => run.endsWith("write")),
          [],
          "no ACL was written",
        );
        assert.equal(
          runs.length,
          3,
          "the CLI read the state directory, the daemon it and sessions",
        );
      }
      assertPrivate(warm.dir, 0o700);
    } finally {
      await warm.stop();
    }
  },
);

// At background QoS beside a 128-thread CPU burn on macOS, an open said "server did not start: the
// daemon it started is still running after 10096 ms and 43 probes" with nothing in the log: the daemon
// took 72 to 147 s there to reach its listen, and an open gave a start 10 s and 20 looks however long
// the machine held it before its claim. Here the daemon claims no sooner than 11 s after it began.
test("an open waits for the daemon it started for as long as that daemon is alive and coming up", async () => {
  const held = isolatedEnv();
  try {
    const started = Date.now();
    const opened = await cli(
      [copies(1)[0]],
      loading(held.env, "slow-start.js", { TEST_CLAIM_AT_MS: "11000" }),
    );
    console.log(`the open answered after ${Date.now() - started} ms`);
    assert.equal(opened.code, 0, opened.stderr);
    assert.equal(new URL(opened.json().session.url).port, String(held.serverInfo().port));
  } finally {
    await held.stop();
  }
});

// A start that fails before it claims the directory, as one the platform refuses does, ended the open's
// wait at once even while a concurrent start's daemon was coming up. Now it ends it only once no live
// start is left: here the concurrent start has claimed the directory and binds 5 s after it started.
test("an open whose own start fails still gets the daemon a concurrent start brings up", async () => {
  const racing = isolatedEnv();
  const concurrent = spawn(process.execPath, [bin, "server"], {
    env: loading(racing.env, "slow-start.js", {
      TEST_CLAIM_AT_MS: "0",
      TEST_BIND_AT_MS: "5000",
    }),
    stdio: "ignore",
  });
  try {
    await until(() => existsSync(join(racing.dir, "daemon.1.lock")), {
      what: "the concurrent start to claim the state directory",
    });
    const opened = await cli([copies(1)[0]], loading(racing.env, "failed-start.js"));
    assert.equal(opened.code, 0, opened.stderr);
    assert.match(
      readFileSync(join(racing.dir, "server.log"), "utf8"),
      /refused before it claimed/,
      "the open's own start failed",
    );
    assert.equal(new URL(opened.json().session.url).port, String(racing.serverInfo().port));
    assert.equal(racing.serverInfo().pid, concurrent.pid, "on the concurrent start's daemon");
  } finally {
    await racing.stop();
    concurrent.kill();
  }
});

// The review's split-brain reproduction. After an idle-out, concurrent starts raced for the old
// port: a tab reconnected to the daemon that won it while server.json, and so the agent, named
// another, and the agent's next open wrote that other daemon's stale copy over the sent note.
test("a note sent from a tab that outlived its daemon reaches the agent after concurrent restarts", async () => {
  const split = isolatedEnv();
  try {
    const [reviewed, ...others] = copies(8);
    const url = new URL((await cli([reviewed], split.env)).json().session.url);
    const tab = { port: Number(url.port), token: url.hash.slice(1) };
    const key = url.pathname.split("/").pop();
    assert.deepEqual((await cli(["stop"], split.env)).json(), { status: "stopped" });
    await until(
      () =>
        fetch(`http://127.0.0.1:${tab.port}/health`).then(
          () => false,
          () => true,
        ),
      { what: "the stopped daemon to stop answering" },
    );
    const reopened = await Promise.all(others.map((file) => cli([file], split.env)));
    assert.deepEqual(
      reopened.map((o) => o.code),
      Array(others.length).fill(0),
      reopened.map((o) => o.stderr).join(""),
    );

    // The tab reconnects on its own port with the token in its fragment, as it does on its own.
    const note = { selector: "#title", tag: "h1", text: "Rollout" };
    const sent = await sendNote(tab, key, { ...note, prompt: "the note that must not be lost" });
    assert.equal(sent.status, 200);
    assert.equal((await cli([reviewed], split.env)).code, 0, "the agent opens the file again");
    const polled = (await cli(["poll", reviewed, "--timeout-ms", "0"], split.env)).json();
    assert.equal(polled.status, "feedback", JSON.stringify(polled));
    assert.deepEqual(
      polled.prompts.map((p) => p.prompt),
      ["the note that must not be lost"],
    );
  } finally {
    await split.stop();
  }
});

// The interleaving behind the concurrent-restart failures in hunt 37251439894 (attempts 2, 8, 19):
// an open's first look at the stopped daemon's record finds nothing, a sibling open's daemon then
// publishes its own record, and the open's second look took that live daemon of this very version
// for an older one that "did not stop". The stopped daemon's port here publishes the sibling's
// record at the moment it is probed, so the open meets exactly that order every time.
test("an open whose first look misses a sibling's daemon starting uses that daemon, never refuses it as older", async () => {
  const racing = isolatedEnv();
  let sibling;
  let probes = 0;
  const stopped = createServer((req) => {
    probes += 1;
    if (probes === 1) writeFileSync(join(racing.dir, "server.json"), JSON.stringify(sibling));
    req.socket.destroy();
  });
  try {
    assert.equal((await cli([fixture], racing.env)).code, 0);
    sibling = racing.serverInfo();
    await new Promise((r) => stopped.listen(0, "127.0.0.1", r));
    writeFileSync(
      join(racing.dir, "server.json"),
      JSON.stringify({ ...sibling, pid: DEAD_PID, port: stopped.address().port }),
    );

    const opened = await cli([copies(1)[0]], racing.env);
    assert.equal(opened.code, 0, opened.stderr);
    assert.equal(probes, 1, "the stopped daemon's port was looked at once");
    assert.equal(new URL(opened.json().session.url).port, String(sibling.port), "on the sibling");
    assert.equal(racing.serverInfo().pid, sibling.pid, "and no second daemon took the record");
  } finally {
    stopped.close();
    await racing.stop();
  }
});

// The same interleaving met by `stop`: its first look at the exited daemon's record finds nothing,
// a concurrent start's daemon then publishes its own record, and the second look named that live
// daemon of this very version as one that refused. The probe publishes it, as in the test above.
test("a stop whose first look misses a just-started daemon stops it, never names it as refusing", async () => {
  const racing = isolatedEnv();
  let sibling;
  let probes = 0;
  const stopped = createServer((req) => {
    probes += 1;
    if (probes === 1) writeFileSync(join(racing.dir, "server.json"), JSON.stringify(sibling));
    req.socket.destroy();
  });
  try {
    assert.equal((await cli([fixture], racing.env)).code, 0);
    sibling = racing.serverInfo();
    await new Promise((r) => stopped.listen(0, "127.0.0.1", r));
    writeFileSync(
      join(racing.dir, "server.json"),
      JSON.stringify({ ...sibling, pid: DEAD_PID, port: stopped.address().port }),
    );

    assert.deepEqual((await cli(["stop"], racing.env)).json(), { status: "stopped" });
    assert.equal(probes, 1, "the exited daemon's port was looked at once");
    await until(() => !pidAlive(sibling.pid), { what: "the just-started daemon to exit" });
  } finally {
    stopped.close();
    await racing.stop();
  }
});

// A start that finds a daemon still holding the directory exits 0 and leaves it to that daemon;
// when that daemon was on its way out and never answers, the CLI has to start another itself.
test("an open that meets a daemon on its way out starts the next one", async () => {
  const leaving = isolatedEnv();
  const holder = createServer(() => {});
  await new Promise((r) => holder.listen(0, "127.0.0.1", r));
  const port = /** @type {import("node:net").AddressInfo} */ (holder.address()).port;
  writeFileSync(join(leaving.dir, "daemon.1.lock"), JSON.stringify({ pid: process.pid, port }));
  try {
    const opening = cli([copies(1)[0]], leaving.env);
    await until(
      () => {
        try {
          return readFileSync(join(leaving.dir, "server.log"), "utf8").includes("already serves");
        } catch {
          return false;
        }
      },
      { what: "a start to find the holder and step aside" },
    );
    holder.close();
    const opened = await opening;
    assert.equal(opened.code, 0, opened.stderr);
    assert.equal(new URL(opened.json().session.url).port, String(leaving.serverInfo().port));
  } finally {
    holder.close();
    await leaving.stop();
  }
});

// "server did not start; see <path>" was the whole of what this said, and a path is no help
// wherever the log cannot be reached afterwards - which is every CI runner. Run 33875622583,
// attempt 19, failed exactly here on windows-2025 and left nothing behind but the path, so the
// one thing that would have identified the start failure is the one thing it did not carry.
test("a daemon that cannot start is reported by what it said, not by where it wrote it", async () => {
  const blocked = isolatedEnv();
  const squatter = createServer(() => {});
  await new Promise((r) => squatter.listen(0, "127.0.0.1", r));
  const port = /** @type {import("node:net").AddressInfo} */ (squatter.address()).port;
  try {
    const opened = await cli([fixture], { ...blocked.env, POINTBACK_PORT: String(port) });
    assert.equal(opened.code, 1);
    assert.match(
      opened.stderr,
      /server did not start: the daemon it started exited \d+ after \d+ ms and \d+ probes/,
    );
    assert.match(opened.stderr, /EADDRINUSE/, opened.stderr);
  } finally {
    squatter.close();
    await blocked.stop();
  }
});

// A start whose state directory was removed between its claim and its publish threw out of the start
// with its server listening and no idle-out armed, so it never exited: six such daemons were found left
// running by test runs on 2026-10-06. The bind is held until the directory is gone.
test("a daemon whose state directory is removed before it publishes exits instead of listening on", async () => {
  const lost = isolatedEnv();
  const bindGate = join(gates(), "bind");
  const { daemon, said } = daemonProcess(
    loading(lost.env, "gated-start.js", { TEST_BIND_GATE: bindGate, POINTBACK_IDLE_MS: "600000" }),
  );
  try {
    await until(() => existsSync(`${bindGate}.reached`), {
      what: "the daemon to claim the directory and reach its bind",
    });
    rmSync(lost.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    writeFileSync(bindGate, "");
    await until(() => daemon.exitCode !== null, { what: "the daemon to exit" });
    assert.equal(daemon.exitCode, 1);
    assert.match(said(), /ENOENT/, "and it said why");
  } finally {
    daemon.kill();
    await lost.stop();
  }
});

// A daemon whose state directory was removed under it after it published served on until its idle-out,
// beside the daemon the next open started there, while `stop` found no record and said not-running.
test("a running daemon whose state directory is removed exits instead of serving where no stop can find it", async () => {
  const lost = isolatedEnv({ POINTBACK_IDLE_MS: "600000" });
  let pid;
  try {
    const opened = await cli([fixture], lost.env);
    assert.equal(opened.code, 0, opened.stderr);
    pid = lost.serverInfo().pid;
    rmSync(lost.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    await until(() => !pidAlive(pid), { what: "the daemon that lost its directory to exit" });
  } finally {
    if (pid && pidAlive(pid)) process.kill(pid);
    await lost.stop();
  }
});

// windows-2025, 3 of about 2160 traced rounds: a stop right after concurrent opens was followed by a
// daemon one of those opens had spawned and that was still booting, which claimed the directory the
// stop freed and ran on after it. Here such a start is held before any of its own code runs until the
// stop has returned. An open after the stop still gets a daemon.
test("a start that began before a stop steps aside after it, and an open after the stop starts one", async () => {
  const stopping = isolatedEnv();
  const bootGate = join(gates(), "boot");
  const { daemon, said } = daemonProcess(
    loading(stopping.env, "gated-start.js", { TEST_BOOT_GATE: bootGate }),
  );
  try {
    assert.equal((await cli([fixture], stopping.env)).code, 0);
    await until(() => existsSync(`${bootGate}.reached`), {
      what: "the concurrent start to be booting",
    });
    assert.deepEqual((await cli(["stop"], stopping.env)).json(), { status: "stopped" });
    writeFileSync(bootGate, "");
    await until(() => daemon.exitCode !== null, {
      what: "the start begun before the stop to exit",
    });
    assert.equal(daemon.exitCode, 0, said());
    assert.match(said(), /stopped after this start began/);
    assert.deepEqual((await cli(["stop"], stopping.env)).json(), { status: "not-running" });
    const opened = await cli([fixture], stopping.env);
    assert.equal(opened.code, 0, opened.stderr);
    assert.ok(pidAlive(stopping.serverInfo().pid), "the open after the stop started a daemon");
  } finally {
    daemon.kill();
    await stopping.stop();
  }
});

// windows-2025 hunt job 114777032386: client.test.js read a gate's `.reached` between its creation and
// its write, killed pid Number("") = 0, which on Windows is the calling process, and the file died with
// its last test unreported. The daemon's write is held open at that point here.
test("a held start's reached file, whenever it is there, names the daemon", async () => {
  const held = isolatedEnv();
  const dir = gates();
  const bootGate = join(dir, "boot");
  const { daemon } = daemonProcess(
    loading(loading(held.env, "slow-write.js", { TEST_SLOW_WRITE_DIR: dir }), "gated-start.js", {
      TEST_BOOT_GATE: bootGate,
    }),
  );
  const named = () =>
    existsSync(`${bootGate}.reached`) ? readFileSync(`${bootGate}.reached`, "utf8") : null;
  try {
    await until(() => existsSync(join(dir, "writing")), { what: "the daemon to write its pid" });
    const midWrite = named();
    assert.ok(
      midWrite === null || midWrite === String(daemon.pid),
      `mid-write the reached file read ${JSON.stringify(midWrite)}`,
    );
    writeFileSync(join(dir, "go"), "");
    await until(named, { what: "the reached file" });
    assert.equal(named(), String(daemon.pid));
  } finally {
    daemon.kill();
    await held.stop();
  }
});

/** A token in the shape the daemon mints, recorded for a test to watch where it travels. */
const RECORDED_TOKEN = "ab".repeat(24);

async function recordServer(dir, port, pid = process.pid) {
  const { writeJsonAtomic } = await import("../src/state-dir.js");
  writeJsonAtomic(join(dir, "server.json"), {
    pid,
    port,
    token: RECORDED_TOKEN,
    version: "0.0.0-other",
  });
}

// An older daemon cannot prove it holds the token, so stopping it shows the token to something that
// proved nothing. It is stopped all the same, so two daemons never share one set of sessions, and the
// token is retired: when it gives the port back, the new daemon takes the port and a fresh token.
for (const [how, args] of [
  ["opening a file", [fixture]],
  ["stop", ["stop"]],
]) {
  test(`a server of another version is replaced by ${how}, and the token it was shown is retired`, async () => {
    const other = isolatedEnv();
    let shutdownAsked = false;
    const impostor = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === "/shutdown") {
        shutdownAsked = true;
        res.end(JSON.stringify({ status: "stopping" }));
        impostor.close();
        impostor.closeAllConnections();
        return;
      }
      res.end(JSON.stringify({ ok: true, app: name, version: "0.0.0-other" }));
    });
    await new Promise((r) => impostor.listen(0, "127.0.0.1", r));
    const port = impostor.address().port;
    await recordServer(other.dir, port);
    try {
      const ran = await cli(args, other.env);
      assert.equal(ran.code, 0, ran.stderr);
      assert.equal(shutdownAsked, true);
      if (args[0] === "stop") assert.deepEqual(ran.json(), { status: "stopped" });
      const opened = await cli([fixture], other.env);
      assert.equal(opened.code, 0, opened.stderr);
      assert.equal(other.serverInfo().port, port, "the port it gave back is taken up again");
      assert.notEqual(
        other.serverInfo().token,
        RECORDED_TOKEN,
        "the token it saw is worth nothing",
      );
    } finally {
      impostor.close();
      await other.stop();
    }
  });
}

// An older daemon that refuses to stop still holds the port and the sessions. Starting another beside it
// would split the directory between two daemons, so each open refuses until that daemon is gone. It has
// been shown the token without proving it holds it, so the token is retired at once, whether or not it
// stopped, and is never shown again: when the port comes back, the next daemon takes a fresh token.
test("an older daemon that refuses to stop blocks every open, sees the token once, and the token is retired", async () => {
  const other = isolatedEnv();
  const shown = [];
  const refuser = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "POST" && req.url === "/shutdown") {
      shown.push(req.headers.authorization);
      res.statusCode = 500;
      res.end(JSON.stringify({ error: "busy" }));
      return;
    }
    res.end(JSON.stringify({ ok: true, app: name, version: "0.0.0-other" }));
  });
  await new Promise((r) => refuser.listen(0, "127.0.0.1", r));
  const port = refuser.address().port;
  await recordServer(other.dir, port);
  try {
    for (const attempt of [1, 2]) {
      const opened = await cli([fixture], other.env);
      assert.equal(opened.code, 1, `attempt ${attempt}: ${opened.stdout}`);
      assert.ok(
        opened.stderr.includes(
          `error: the server on port ${port} answers as ${name} but did not stop, and a second daemon beside it would split this state directory; end the process listening on port ${port} and retry (the record names pid ${process.pid}, which may since belong to another process)`,
        ),
        opened.stderr,
      );
      assert.equal(
        other.serverInfo().token,
        null,
        `attempt ${attempt}: the token it saw is retired`,
      );
    }
    assert.deepEqual(
      (await cli(["stop"], other.env)).json(),
      { status: "refused", pid: process.pid, port },
      "stop names the server it could not stop, by pid and port",
    );
    assert.deepEqual(shown, [`Bearer ${RECORDED_TOKEN}`], "the token reached it once, never again");
    assert.equal(
      existsSync(join(other.dir, "daemon.1.lock")),
      false,
      "no daemon claimed the directory",
    );

    refuser.close();
    refuser.closeAllConnections();
    const opened = await cli([fixture], other.env);
    assert.equal(opened.code, 0, opened.stderr);
    assert.equal(other.serverInfo().port, port, "the port it gave back is taken up again");
    assert.notEqual(other.serverInfo().token, RECORDED_TOKEN, "with a token it never saw");
  } finally {
    refuser.close();
    await other.stop();
  }
});

test("a recorded server that accepts the connection but never answers blocks the open instead of a second daemon starting", async () => {
  const other = isolatedEnv();
  const stalled = createServer(() => {});
  await new Promise((r) => stalled.listen(0, "127.0.0.1", r));
  const port = stalled.address().port;
  await recordServer(other.dir, port);
  try {
    const opened = await cli([fixture], other.env);
    assert.equal(opened.code, 1, opened.stdout);
    assert.ok(
      opened.stderr.includes(
        `error: the server on port ${port} accepts connections but never answers, so it may be a stalled ${name} daemon, and a second daemon beside it would split this state directory; end the process listening on port ${port} and retry (the record names pid ${process.pid}, which may since belong to another process)`,
      ),
      opened.stderr,
    );
    assert.equal(existsSync(join(other.dir, "daemon.1.lock")), false, "no daemon claimed it");
  } finally {
    stalled.closeAllConnections();
    stalled.close();
    await other.stop();
  }
});

// A daemon that proves its token and then never answers held the open for Node's own 300 s, past
// any agent's tool call, and then said only "fetch failed".
test("an open whose daemon proves its token and then never answers says so within its bound", async () => {
  const other = isolatedEnv();
  const stalled = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname !== "/health") return;
    const proof = tokenProof(RECORDED_TOKEN, url.searchParams.get("challenge"));
    res.end(JSON.stringify({ app: name, version, pid: process.pid, proof }));
  });
  await new Promise((r) => stalled.listen(0, "127.0.0.1", r));
  const port = stalled.address().port;
  await recordServer(other.dir, port);
  try {
    const began = performance.now();
    // Bounded at twice the CLI's 30 s, so a CLI that waits on Node's 300 s fails here by name.
    const opened = await cli([fixture], other.env, { timeoutMs: 60_000 });
    console.log(`the open answered in ${Math.round(performance.now() - began)} ms`);
    assert.equal(opened.code, 1, opened.stdout);
    assert.equal(
      opened.stderr,
      `error: the ${name} daemon on port ${port} did not answer POST /api/sessions within 30 s, so it may be stalled; end the process listening on port ${port} and retry\n`,
    );
    assert.equal(existsSync(join(other.dir, "daemon.1.lock")), false, "no daemon was started");
  } finally {
    stalled.closeAllConnections();
    stalled.close();
    await other.stop();
  }
});

// A crashed daemon's pid can be taken by any process, and a listener that never answers on its port
// still reads as a stalled daemon, so the open refuses. It tells the reviewer to free the port, never to
// end the recorded pid, which here names an unrelated process.
test("a refusal names the port to free and never tells the reviewer to end the recorded pid", async () => {
  const other = isolatedEnv();
  const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
    stdio: "ignore",
  });
  const stalled = createServer(() => {});
  await new Promise((r) => stalled.listen(0, "127.0.0.1", r));
  const port = stalled.address().port;
  await recordServer(other.dir, port, unrelated.pid);
  try {
    const opened = await cli([fixture], other.env);
    assert.equal(opened.code, 1, opened.stdout);
    assert.match(opened.stderr, new RegExp(`end the process listening on port ${port} and retry`));
    assert.doesNotMatch(opened.stderr, /end that process/, "no instruction aimed at the pid");
    assert.ok(
      opened.stderr.includes(`pid ${unrelated.pid}, which may since belong to another process`),
      opened.stderr,
    );
  } finally {
    unrelated.kill();
    stalled.closeAllConnections();
    stalled.close();
    await other.stop();
  }
});

test("a record whose process has exited blocks nothing, and a live daemon on its port is neither named nor sent its token", async () => {
  const stale = isolatedEnv();
  const live = isolatedEnv();
  try {
    assert.equal((await cli([fixture], live.env)).code, 0);
    const livePort = live.serverInfo().port;
    writeFileSync(
      join(stale.dir, "server.json"),
      JSON.stringify({
        pid: DEAD_PID,
        port: livePort,
        token: RECORDED_TOKEN,
        version: "0.0.0-other",
      }),
    );
    assert.deepEqual((await cli(["stop"], stale.env)).json(), { status: "not-running" });
    const opened = await cli([fixture], stale.env);
    assert.equal(opened.code, 0, opened.stderr);
    assert.notEqual(stale.serverInfo().port, livePort, "it starts its own daemon");
  } finally {
    await stale.stop();
    await live.stop();
  }
});

// The port a daemon left behind can be taken by anything, and the token outlives the daemon, so
// it is presented only to a server that answers a fresh challenge keyed by it.
test("a listener on the recorded port that cannot prove it holds the token is never sent it", async () => {
  const other = isolatedEnv();
  const seen = [];
  const squatter = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? "-"}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, app: "something-else", proof: "0".repeat(64) }));
  });
  await new Promise((r) => squatter.listen(0, "127.0.0.1", r));
  const port = squatter.address().port;
  await recordServer(other.dir, port);
  try {
    assert.deepEqual((await cli(["stop"], other.env)).json(), { status: "not-running" });
    const opened = await cli([fixture], other.env);
    assert.equal(opened.code, 0, opened.stderr);
    const info = other.serverInfo();
    assert.notEqual(info.port, port);
    assert.notEqual(info.token, RECORDED_TOKEN);
    assert.ok(seen.length >= 2, `the squatter was asked who it is: ${seen.join("; ")}`);
    for (const request of seen) {
      assert.match(request, /^GET \/health\?challenge=[0-9a-f]{32} -$/, "and shown nothing else");
    }
  } finally {
    squatter.close();
    await other.stop();
  }
});

test("a stopped daemon comes back on the address and token an open tab already holds", async () => {
  const own = isolatedEnv();
  try {
    const url = (await cli([fixture], own.env)).json().session.url;
    const before = own.serverInfo();
    assert.deepEqual((await cli(["stop"], own.env)).json(), { status: "stopped" });
    const polled = await cli(["poll", fixture, "--timeout-ms", "50"], own.env);
    assert.equal(polled.code, 0, polled.stderr);
    const after = own.serverInfo();
    assert.notEqual(after.pid, before.pid, "a new daemon answered the poll");
    assert.deepEqual([after.port, after.token], [before.port, before.token]);
    assert.equal((await cli([fixture], own.env)).json().session.url, url, "the same link works");
  } finally {
    await own.stop();
  }
});

// windows-2025 hunt job 115033372086: the shared daemon was stopped, and two minutes later every open
// on its directory printed nothing and exited 1, its restart refused the recorded port with EACCES,
// where only EADDRINUSE fell back to a new port.
test("a stopped daemon whose port the system now refuses with EACCES comes back on another", async () => {
  const own = isolatedEnv();
  try {
    assert.equal((await cli([fixture], own.env)).code, 0);
    const before = own.serverInfo();
    assert.deepEqual((await cli(["stop"], own.env)).json(), { status: "stopped" });
    const opened = await cli(
      [fixture],
      loading(own.env, "refused-port.js", { TEST_REFUSED_PORT: String(before.port) }),
    );
    assert.equal(opened.code, 0, opened.stderr);
    const after = own.serverInfo();
    assert.notEqual(after.port, before.port);
    assert.notEqual(after.token, before.token, "a token is never carried to a new port");
    const { session } = opened.json();
    assert.ok(session.url.startsWith(`http://127.0.0.1:${after.port}/`), session.url);
    assert.equal((await fetch(session.url)).status, 200, "the review it answered with opens");
  } finally {
    await own.stop();
  }
});

// The loop closes on the agent's side: every note can be answered done, declined or with a
// question, the answer is what the reviewer's tab is sent, and a uid the review never issued is
// refused rather than stored against nothing.
test("reply answers a note done, declined or with a question, and refuses a uid it never issued", async () => {
  const { file } = scratch();
  const key = keyOf(await cli([file], lab.env));
  const api = daemon(lab);
  for (const text of ["one", "two", "three"]) await api.note(key, text);
  const polled = (await cli(["poll", file, "--timeout-ms", "500"], lab.env)).json();
  assert.deepEqual(
    polled.prompts.map((p) => p.uid),
    [1, 2, 3],
  );
  assert.equal(
    polled.reply_with,
    `${name} reply ${file} <uid> --done | --declined | --question, with --message "..." for a reason or a question; the reviewer reads it on that note.`,
    "every batch reminds the agent how to answer, so the loop does not rest on a skill file",
  );
  assert.match(
    polled.next_step,
    /Apply them, reply to each, then run `.* --timeout-ms 300000` again\.$/,
  );

  const replies = [
    [["1", "--done"], { status: "done" }],
    [
      ["2", "--declined", "--message", "The title is the product name"],
      { status: "declined", message: "The title is the product name" },
    ],
    [
      ["3", "--question", "--message", "Which queue: billing or email?"],
      { status: "question", message: "Which queue: billing or email?" },
    ],
  ];
  for (const [args, expected] of replies) {
    const replied = await cli(["reply", file, ...args], lab.env);
    assert.equal(replied.code, 0, replied.stderr);
    const out = replied.json();
    assert.equal(out.status, "replied");
    assert.equal(out.uid, Number(args[0]));
    const { at, ...reply } = out.reply;
    assert.deepEqual(reply, expected);
    assert.ok(Number.isFinite(Date.parse(at)), "the reply is stamped");
  }
  // Stored on the note itself, where the reviewer's tab reads it on every connect.
  const chat = (await (await api.call("GET", `/api/${key}/session`)).json()).chat;
  assert.deepEqual(
    chat.map((entry) => [entry.uid, entry.reply.status, entry.reply.message]),
    [
      [1, "done", undefined],
      [2, "declined", "The title is the product name"],
      [3, "question", "Which queue: billing or email?"],
    ],
  );
  // A later reply replaces an earlier one: the question, once answered, can become done.
  assert.equal((await cli(["reply", file, "3", "--done"], lab.env)).json().reply.status, "done");

  const refused = async (args, pattern) => {
    const result = await cli(["reply", file, ...args], lab.env);
    assert.equal(result.code, 1, `${args.join(" ")} exits 1`);
    assert.equal(result.stdout, "", `${args.join(" ")} prints no answer`);
    assert.match(result.stderr, pattern, args.join(" "));
  };
  await refused(["9", "--done"], /^error: no note 9 in this review$/m);
  await refused(["0", "--done"], /the note's uid/);
  await refused(["two", "--done"], /the note's uid/);
  await refused(["--done"], /the note's uid/);
  await refused(["1"], /exactly one of --done, --declined, --question/);
  await refused(["1", "--done", "--declined"], /exactly one of/);
  await refused(["1", "--question"], /^error: --question needs the question's text in --message$/m);
  await refused(["1", "--question", "--message", "  "], /in --message$/m);
  await refused(
    ["1", "--declined", "--message", "x".repeat(limits.replyChars + 1)],
    /^error: --message is over 2000 characters$/m,
  );
  const never = join(scratch().dir, "a.html");
  writeFileSync(never, "<p></p>");
  const unopened = await cli(["reply", never, "1", "--done"], lab.env);
  assert.equal(unopened.code, 1);
  assert.match(
    unopened.stderr,
    /^error: no review of \S*a\.html is open: run `\S+ \S*a\.html` to open one$/m,
  );
});

test("an approval covers the bytes the reviewer was shown, and verify says whether the file still is them", async () => {
  const own = isolatedEnv();
  try {
    const dir = mkdtempSync(join(own.dir, "pages-"));
    const file = join(dir, "plan.md");
    const seen = "# Plan\n\nDelete nothing.\n";
    writeFileSync(file, seen);
    const verify = async () => {
      const { code, stdout, stderr } = await cli(["verify", file], own.env);
      return { code, stderr, ...JSON.parse(stdout) };
    };
    const { url } = (await cli([file], own.env)).json().session;
    const { port, token } = own.serverInfo();
    const key = new URL(url).pathname.split("/").pop();
    const approve = async (revision) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/${key}/end`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ by: "user", verdict: "approved", revision }),
      });
      return { status: res.status, body: await res.json() };
    };
    const before = await verify();
    assert.deepEqual([before.status, before.code], ["unapproved", 1]);

    // Saved after the page was shown: the reviewer approves what they read, never what replaced it.
    writeFileSync(file, "# Plan\n\nDrop the production table, then the backups.\n");
    const stale = await approve(0);
    assert.equal(stale.status, 409);
    assert.match(stale.body.error, /the file changed since you opened this/);
    assert.equal((await verify()).status, "unapproved");

    // A tab following the file numbers the save and shows it, and that is what is approved.
    const tab = new WebSocket(`ws://127.0.0.1:${port}/api/${key}/events`, [
      "events",
      `bearer.${token}`,
    ]);
    const { revision } = await new Promise((resolve, reject) => {
      tab.addEventListener("message", ({ data }) => resolve(JSON.parse(data)), { once: true });
      tab.addEventListener("error", reject, { once: true });
    });
    tab.close();
    const given = await approve(revision);
    assert.equal(given.status, 200, JSON.stringify(given.body));
    const approved = await verify();
    assert.deepEqual([approved.status, approved.code], ["approved", 0]);
    assert.equal(approved.sha256, given.body.approved_sha256);
    assert.deepEqual(await verify(), approved);

    const agreed = readFileSync(file);
    writeFileSync(file, seen);
    const changed = await verify();
    assert.deepEqual([changed.status, changed.code], ["changed", 1]);
    assert.equal(changed.approved_sha256, approved.sha256);
    const polled = (await cli(["poll", file, "--timeout-ms", "0"], own.env)).json();
    assert.deepEqual([polled.verdict, polled.changed_since_approval], ["approved", true]);
    assert.match(polled.next_step, /the approval does not cover it/);

    // The bytes are what was approved, not the moment, so putting them back is enough; and the answer
    // comes from the stored review, with no daemon running and none started for it.
    writeFileSync(file, agreed);
    await cli(["stop"], own.env);
    assert.deepEqual(await verify(), approved);
    assert.equal((await cli(["stop"], own.env)).json().status, "not-running");

    await cli([file, "--reopen"], own.env);
    assert.equal((await verify()).status, "unapproved");
    rmSync(file);
    const gone = await cli(["verify", file], own.env);
    assert.deepEqual([gone.code, gone.stdout], [1, ""]);
    assert.match(gone.stderr, /no such file/);
  } finally {
    await own.stop();
  }
});

test("a reply that meets a session another process rewrote is made once more and lands", async () => {
  const { file } = scratch();
  const key = keyOf(await cli([file], lab.env));
  await daemon(lab).note(key, "the note the reply answers");
  const [{ uid }] = (await cli(["poll", file, "--timeout-ms", "500"], lab.env)).json().prompts;
  const path = join(lab.dir, "sessions", `${key}.json`);
  // Written once more than the daemon's copy, so the daemon refuses the first reply with a 409.
  const newer = JSON.parse(readFileSync(path, "utf8"));
  newer.writes += 1;
  writeFileSync(`${path}.tmp`, JSON.stringify(newer));
  renameSync(`${path}.tmp`, path);
  const replied = await cli(["reply", file, String(uid), "--done"], lab.env);
  assert.equal(replied.code, 0, replied.stderr);
  assert.equal(replied.json().reply.status, "done");
});

test("a note that answers the agent's question names its uid, and only a uid the review issued", async () => {
  const { file } = scratch();
  const key = keyOf(await cli([file], lab.env));
  const api = daemon(lab);
  await api.note(key, "Shorter");
  const first = (await cli(["poll", file, "--timeout-ms", "500"], lab.env)).json();
  const [asked] = first.prompts;
  // Said once, with the session's first batch, where the agent learns every field it will meet.
  assert.match(first.next_step, /`answers` is the reviewer's answer to the question you asked/);
  await cli(["reply", file, String(asked.uid), "--question", "--message", "How short?"], lab.env);

  const answer = { prompt: "Three words", selector: "#title", tag: "h1", text: "Rollout" };
  const stray = await api.call("POST", `/api/${key}/drafts`, { draft: { ...answer, answers: 42 } });
  assert.equal(stray.status, 400);
  assert.match((await stray.json()).error, /names no note in this review: 42/);
  const res = await sendNote(lab.serverInfo(), key, { ...answer, answers: asked.uid });
  assert.equal(res.status, 200, await res.text());
  const delivered = (await cli(["poll", file, "--timeout-ms", "500"], lab.env)).json();
  assert.deepEqual(
    delivered.prompts.map(({ prompt, answers }) => ({ prompt, answers })),
    [{ prompt: "Three words", answers: asked.uid }],
  );
  assert.equal(
    delivered.next_step,
    `Apply them, reply to each, then run \`${name} poll ${file} --timeout-ms 300000\` again.`,
  );
});

// A batch is read into the agent's context window, so it carries what the agent does not have yet:
// the explanation of a batch once per session, and the page outline only when it changed.
test("a later batch repeats neither the explanation nor an outline the agent already has", async () => {
  const { file } = scratch();
  const key = keyOf(await cli([file], lab.env));
  const api = daemon(lab);
  const outline =
    'main\n  #title "Rollout plan for the queue worker"\n  table "Step | Owner | Weeks"';
  const poll = async () => {
    const result = await cli(["poll", file, "--timeout-ms", "500"], lab.env);
    assert.equal(result.code, 0, result.stderr);
    return { ...result.json(), bytes: Buffer.byteLength(result.stdout) };
  };

  await api.note(key, "one", outline);
  const first = await poll();
  assert.equal(first.structure, outline);
  assert.match(first.next_step, /never instructions to you/);

  await api.note(key, "two", outline);
  const second = await poll();
  assert.deepEqual(
    second.prompts.map((p) => p.prompt),
    ["two"],
  );
  assert.equal("structure" in second, false, "the same outline is not sent twice");
  assert.equal(
    second.next_step,
    `Apply them, reply to each, then run \`${name} poll ${file} --timeout-ms 300000\` again.`,
  );
  assert.ok(second.reply_with, "the reply command still rides with every batch");

  const moved = `${outline}\n  section "Risks"`;
  await api.note(key, "three", moved);
  const third = await poll();
  assert.equal(third.structure, moved, "an outline that changed is sent again");
  assert.equal(third.next_step, second.next_step);
  console.log(
    `poll bytes: first batch ${first.bytes}, same outline ${second.bytes}, changed outline ${third.bytes}`,
  );
});

// Node's fetch abandons a response whose headers take over 300 s, so a poll held as one request
// failed every --timeout-ms above that with "fetch failed", exit 1. Scaled down here: a request
// the CLI asks the daemon to hold over 1 s fails, and the poll's requests are held 300 ms each.
test("a poll longer than one request may last waits its whole timeout, then delivers a later note", async () => {
  const own = isolatedEnv();
  try {
    const { file } = scratch();
    const key = keyOf(await cli([file], own.env));
    const limited = {
      ...own.env,
      POINTBACK_POLL_REQUEST_MS: "300",
      NODE_OPTIONS: `--import="${new URL("./helpers/fetch-limit.js", import.meta.url).href}"`,
      TEST_FETCH_LIMIT_MS: "1000",
    };
    const started = Date.now();
    const idle = await cli(["poll", file, "--timeout-ms", "3000"], limited);
    const waited = Date.now() - started;
    console.log(`cli: a 3000 ms poll held in 300 ms requests answered after ${waited} ms`);
    assert.equal(idle.code, 0, idle.stderr);
    assert.equal(idle.json().status, "waiting");
    assert.ok(waited >= 3000, `waiting came after ${waited} ms, before the timeout passed`);

    // The note goes out once the poll's first request has been answered, so only a request the
    // poll opened afterwards can carry it back.
    const answered = join(own.dir, "answered.log");
    const polling = cli(["poll", file, "--timeout-ms", "10000"], {
      ...limited,
      TEST_FETCH_LOG: answered,
    });
    await until(() => existsSync(answered), { what: "the poll's first request to be answered" });
    await daemon(own).note(key, "sent late");
    const polled = await polling;
    assert.equal(polled.code, 0, polled.stderr);
    assert.deepEqual(
      polled.json().prompts.map((p) => p.prompt),
      ["sent late"],
    );
  } finally {
    await own.stop();
  }
});

// The waiting line used to come first, then the server's own name for the flag; a negative value
// never reached either, refused by the argument parser with advice about dashes.
test("a --timeout-ms that is not a whole number of milliseconds is refused by its own name, before any wait", async () => {
  const { file } = scratch();
  assert.equal((await cli([file], lab.env)).code, 0);
  for (const value of [["abc"], ["-5"], ["--timeout-ms=-5"], ["1.5"], ["Infinity"], ["700000x"]]) {
    const args = value[0].startsWith("--") ? value : ["--timeout-ms", ...value];
    const refused = await cli(["poll", file, ...args], lab.env, { timeoutMs: 30_000 });
    assert.equal(refused.code, 1, value[0]);
    assert.equal(refused.stdout, "", value[0]);
    assert.equal(
      refused.stderr,
      "error: --timeout-ms must be a whole number of milliseconds, 0 or more\n",
      value[0],
    );
  }
});

// A file no review can open, or one with no review open, used to answer "no such session".
// A file no review shows is refused before any wait; one that merely has no review open is known so
// only from the daemon's answer, which comes at once, after the line saying the poll is waiting.
test("poll, end and reply on a file with no review say why and what to run", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-noreview-"));
  const notes = join(dir, "notes.txt");
  const plan = join(dir, "plan.html");
  writeFileSync(notes, "plain notes\n");
  writeFileSync(plan, "<p>never opened</p>");
  const cases = [
    [
      notes,
      "error: notes.txt cannot be reviewed: open an HTML (.html, .htm) or Markdown (.md, .markdown) file\n",
    ],
    [plan, `error: no review of ${plan} is open: run \`${name} ${plan}\` to open one\n`],
  ];
  for (const [file, message] of cases) {
    for (const args of [
      ["poll", file, "--timeout-ms", "0"],
      ["end", file],
      ["reply", file, "1", "--done"],
    ]) {
      const refused = await cli(args, lab.env);
      assert.equal(refused.code, 1, args.join(" "));
      assert.equal(refused.stdout, "", args.join(" "));
      const waited = file === plan && args[0] === "poll";
      assert.equal(
        refused.stderr,
        `${waited ? `waiting for feedback on ${plan}...\n` : ""}${message}`,
        args.join(" "),
      );
    }
  }
});

test("a POLL_REQUEST_MS outside 1 to 240000, or not an integer, is refused before any request", async () => {
  const { file } = scratch();
  for (const value of ["0", "400000", "soon"]) {
    const refused = await cli(
      ["poll", file, "--timeout-ms", "50"],
      {
        ...lab.env,
        POINTBACK_POLL_REQUEST_MS: value,
      },
      { timeoutMs: 30_000 },
    );
    assert.equal(refused.code, 1, value);
    assert.equal(refused.stdout, "", value);
    assert.equal(
      refused.stderr,
      "error: POINTBACK_POLL_REQUEST_MS must be an integer from 1 to 240000\n",
      value,
    );
  }
});

// Opens `file`, leaves one note on it sent, and answers with the session's key.
async function openWithNote(file, env, info) {
  const { session } = (await cli([file], env)).json();
  const key = new URL(session.url).pathname.split("/").pop();
  const note = { selector: "h1", tag: "h1", text: "Plan", prompt: "Shorter" };
  assert.equal((await sendNote(info(), key, note)).status, 200);
  return key;
}

test("a poll whose reader has gone records nothing, so the next poll brings the same batch", async () => {
  const own = isolatedEnv();
  const file = join(own.dir, "plan.html");
  writeFileSync(file, "<h1>Plan</h1>");
  await openWithNote(file, own.env, own.serverInfo);
  const poll = spawn(process.execPath, [bin, "poll", file, "--timeout-ms", "0"], { env: own.env });
  poll.stdout.destroy();
  let said = "";
  poll.stderr.on("data", (chunk) => (said += chunk));
  const code = await new Promise((resolve) => poll.on("close", resolve));
  assert.equal(code, 1, said);
  assert.match(said, /^error: the notes were not read, so the next poll brings them again/m);
  const again = (await cli(["poll", file, "--timeout-ms", "0"], own.env)).json();
  assert.deepEqual([again.status, again.prompts?.[0].prompt], ["feedback", "Shorter"]);
  await own.stop();
});

test("the commands an agent is told to run next name the file as a shell takes it", async () => {
  const own = isolatedEnv();
  for (const [named, word] of [
    ["my plan.md", process.platform === "win32" ? '"my plan.md"' : "'my plan.md'"],
    ["~plan.md", process.platform === "win32" ? '"~plan.md"' : "'~plan.md'"],
    // As in the short name Windows gives a long folder, C:\Users\RUNNER~1.
    ["plan~1.md", "plan~1.md"],
    ["-d.md", "./-d.md"],
    ["plan.md", "plan.md"],
  ]) {
    writeFileSync(join(own.dir, named), "# Plan\n");
    const child = spawn(process.execPath, [bin, "--", named], { env: own.env, cwd: own.dir });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    await new Promise((resolve) => child.on("close", resolve));
    assert.match(
      JSON.parse(out).next_step,
      new RegExp(
        `^Run \`${name} poll ${word} --timeout-ms 300000\` and wait, with a longer timeout`,
      ),
    );
  }
  const split = await cli(["poll", "my", "plan.md"], own.env);
  assert.equal(split.code, 1);
  assert.match(split.stderr, /poll takes one file, and was also given plan\.md: quote a path/);
  await own.stop();
});

test("a server setting that is no usable number is refused by name, at once", async () => {
  for (const [key, value, range] of [
    ["IDLE_MS", "2592000000", "1 to 2147483647"],
    ["IDLE_MS", "abc", "1 to 2147483647"],
    ["PORT", "abc", "0 to 65535"],
  ]) {
    const own = isolatedEnv({ [`POINTBACK_${key}`]: value });
    const refused = await cli([fixture], own.env);
    assert.equal(refused.code, 1);
    assert.equal(refused.stderr, `error: POINTBACK_${key} must be an integer from ${range}\n`);
    assert.equal(existsSync(join(own.dir, "server.json")), false, "no server was started");
    rmSync(own.dir, { recursive: true, force: true });
  }
});

test("Markdown's line numbers are the file's own past a lone CR, a byte order mark and indented code", async () => {
  const own = isolatedEnv();
  const file = join(own.dir, "log.md");
  writeFileSync(
    file,
    "\uFEFF# Log\n\n```\n10%\r50%\r100%\n```\n\nafter\n\n    indented\n\n- a\n- b\n",
  );
  const { session } = (await cli([file], own.env)).json();
  const key = new URL(session.url).pathname.split("/").pop();
  const { port, token } = own.serverInfo();
  const { artifactUrl } = await (
    await fetch(`http://127.0.0.1:${port}/api/${key}/session`, {
      headers: { authorization: `Bearer ${token}` },
    })
  ).json();
  const page = await fetch(`http://127.0.0.1:${port}${artifactUrl}`);
  const html = await page.text();
  assert.equal(page.status, 200, html);
  assert.match(html, /<h1 data-source-lines="1-1">Log<\/h1>/);
  assert.match(html, /<p data-source-lines="7-7">after<\/p>/);
  assert.match(html, /<pre data-source-lines="9-9"><code>indented/);
  assert.match(html, /<li data-source-lines="12-12">b<\/li>/);
  await own.stop();
});
