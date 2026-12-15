// A minimal Chrome DevTools Protocol client on Node's own WebSocket: enough to open a page,
// evaluate script, and send real key and mouse events, with no browser-automation dependency.
//
// Every wait here is bounded and every failure path kills the browser it spawned. Both rules
// come from one measured incident: on run 33788793925 the launch failed at 15 s, nothing
// killed the browser, and the live child process kept Node's event loop open until the job
// hit its own 20-minute limit and was reported `cancelled`. A test may fail; it may not hang.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { env } from "../../src/identity.js";
import { ownChild, ownCleanup } from "./interrupt.js";
import { until } from "./wait.js";

/**
 * One deadline for the whole launch, reading the browser's files and opening its DevTools connection
 * included, and one attempt: a slow first launch on windows-2025 was still coming up, never wedged. Unread, Chrome's files made one
 * take 100 s (run 37341154101), and reading them took up to 82.5 s (run 37342047661). Detection is
 * a poll, so a healthy launch pays none of this and only a broken one pays all of it.
 */
const LAUNCH_MS = 150_000;
/** Between two reads of the port file; a browser that is ready is picked up within one tick. */
const STARTUP_POLL_MS = 100;
/** Enough of the browser's own output to name a failure by, without holding a session of it. */
const STDERR_KEPT = 4000;
/** No DevTools command in this suite is slow; a reply that never comes is a stall worth naming. */
const COMMAND_MS = 30_000;
/**
 * The browser answers Browser.getVersion from its own process, never a page's, so one unanswered for
 * this long after a command went unanswered says the browser itself stopped, not the page it was sent to.
 */
const PROBE_MS = 5000;
const TERMINATE_MS = 3000;
/** A page that never fires its load event is a dead navigation, not a slow one. */
const LOAD_MS = 15_000;
/** The iframe attaches within a paint or two of the page requesting it. */
const ATTACH_MS = 10_000;
const ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
/** How many of a page's document answers and console errors `describe` reports, newest last. */
const KEPT = 10;
/** One frame tree's share of `describe`: long enough for a slow runner, never a hang. */
const DESCRIBE_MS = 5000;
/**
 * How long the browser's profile directory is worth trying to remove. Windows answers EPERM
 * while any of Chromium's helper processes still holds a file in it, and the top-level process
 * exiting is not the same fact.
 */
const PROFILE_REMOVE_MS = 30_000;
/** Where in its profile the browser logs, so a launch that never starts can say how far it got. */
const LOG_FILE = "chrome_debug.log";
/** Enough of that log to show where a launch stopped. */
const LOG_LINES_KEPT = 10;
/**
 * The longest `launchBrowser` can take, its failure path included. A caller's own timeout must be
 * longer, or it abandons the launch midway and the browser it spawned outlives the suite.
 */
export const LAUNCH_BOUND_MS = LAUNCH_MS + COMMAND_MS + PROBE_MS + TERMINATE_MS + PROFILE_REMOVE_MS;

/**
 * Every path this repository knows a browser by, Google Chrome first, and the one list of
 * them: the CI workflows resolve through `findBrowser` rather than naming a path of their
 * own, so a runner image that moves Chrome is a one-line change here and not a red release.
 * CI drives Google Chrome, so a machine that has it runs the suite in what CI runs.
 */
export const KNOWN_BROWSERS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/brave-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
];

export function findBrowser(environment = process.env, installed = existsSync) {
  const configured = env("BROWSER", environment);
  if (configured) return configured === "none" ? null : configured;
  return KNOWN_BROWSERS.find((path) => installed(path)) ?? null;
}

/** SIGTERM, then SIGKILL, then done: nothing this module spawns outlives the call that spawned it. */
function terminate(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const forced = setTimeout(() => child.kill("SIGKILL"), TERMINATE_MS);
  return exited.finally(() => clearTimeout(forced));
}

/**
 * The DevTools endpoint, read from the file Chromium writes rather than the line it prints.
 * `<user-data-dir>/DevToolsActivePort` is written once the DevTools server is listening -
 * line 1 the port, line 2 the browser's websocket path - and a file is a guarantee where
 * stderr is not: on run 33823294930 a runner with no session bus printed four
 * `dbus/bus.cc:405` errors, buried the announcement, and the suite called a live browser
 * dead. Expected noise on a machine with no session bus must not read as a failure.
 *
 * The three things that go wrong here need three different fixes, so they get three
 * different sentences: no browser at all is `findBrowser` returning null before this is
 * ever called, a browser that would not start exits, and a browser that started but was
 * not detected is still running when the budget ends. That last one says how far the browser got
 * from its own log, since on windows-2025 it printed nothing before the deadline.
 */
export async function devToolsUrl(child, executable, profile, deadline = Date.now() + LAUNCH_MS) {
  const portFile = join(profile, "DevToolsActivePort");
  let unreadable = "";
  const read = (file) => {
    try {
      return existsSync(file) ? readFileSync(file, "utf8") : "";
    } catch (error) {
      // Kept rather than swallowed: if the budget below runs out, this is the difference
      // between a browser that wrote no port and one whose port nothing could read.
      unreadable = ` The last read of it failed: ${error.message}.`;
      return "";
    }
  };
  let printed = "";
  // Never detached, unlike the listener this replaces: a piped stderr nobody reads fills
  // its buffer and stalls the browser writing to it, hours after the launch succeeded.
  child.stderr.on("data", (chunk) => {
    printed = (printed + chunk).slice(-STDERR_KEPT);
  });
  const said = () => printed.trim() || "(nothing)";

  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `${executable} would not start: it exited ${child.exitCode ?? child.signalCode} ` +
          `before opening a DevTools port. It printed: ${said()}`,
      );
    }
    // Chromium writes this file in one go, but a read that catches it half-written must
    // wait rather than parse a partial port, so both lines are checked before it is used.
    //
    // And on Windows the file can be locked while Chromium holds it, which makes the read
    // throw EBUSY rather than return a partial line. That threw out of this poll and failed
    // the whole browser suite in 5 of 20 consecutive runs on windows-2025 (run 33864656156).
    // A locked file is the same fact as an absent one - the port is not readable yet - so it
    // belongs in the loop, not in a stack trace.
    const [port, path] = read(portFile).split("\n");
    if (/^\d+$/.test(port ?? "") && path?.startsWith("/")) return `ws://127.0.0.1:${port}${path}`;
    await sleep(STARTUP_POLL_MS);
  }
  let log;
  try {
    log = readFileSync(join(profile, LOG_FILE), "utf8").trim();
  } catch {
    log = "";
  }
  throw new Error(
    `${executable} started but was not detected: it is still running and wrote no readable ` +
      `DevTools port to ${portFile} within its ${LAUNCH_MS} ms launch.${unreadable} ` +
      `It printed: ${said()}\n` +
      (log
        ? `Its log ended:\n${log.split("\n").slice(-LOG_LINES_KEPT).join("\n")}`
        : "It had written no log, so it never reached its own startup."),
  );
}

/**
 * The folder a browser this repository knows by path is installed in, or null where there is none to
 * read: a `BROWSER` that is a bare name or sits in a large folder would have that whole folder read and
 * the deadline blame the disk for it. Linux names Chrome by a link in /usr/bin into /opt/google/chrome,
 * while a distribution's chromium is a script in /usr/bin itself, a folder that is the system's.
 */
function installFolder(executable) {
  if (!KNOWN_BROWSERS.includes(executable)) return null;
  if (process.platform === "win32") return dirname(executable);
  if (process.platform !== "linux") return null;
  const folder = dirname(realpathSync(executable));
  return folder === dirname(executable) ? null : folder;
}

/**
 * Reads every file the browser is installed with, once and in order, before it is started. A fresh
 * runner serves Chrome's own page faults off a cold disk: on run 37342047661 (windows-2025) the first
 * launch took 3.9 to 64 s on 15 runners without this read and 0.53 to 0.91 s on 15 with it, and on
 * ubuntu-24.04 Chrome waited on the disk with its DevTools port already written (docs/ENGINEERING-NOTES.md).
 */
async function readInstall(executable, directory, deadline) {
  const started = Date.now();
  const buffer = Buffer.allocUnsafe(4 << 20);
  let bytes = 0;
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = await open(join(entry.parentPath, entry.name));
    try {
      let read;
      do {
        if (Date.now() >= deadline) {
          throw new Error(
            `${executable} was never started: reading the ${Math.round(bytes / 1e6)} MB of ` +
              `${directory} read so far used its whole ${LAUNCH_MS} ms launch, so this ` +
              `machine's disk, not the browser, is what is slow.`,
          );
        }
        ({ bytesRead: read } = await file.read(buffer, 0, buffer.length, null));
        bytes += read;
      } while (read > 0);
    } finally {
      await file.close();
    }
  }
  console.log(
    `browser launch: read ${Math.round(bytes / 1e6)} MB of ${directory} in ` +
      `${Date.now() - started} ms before launching`,
  );
}

/**
 * Removes the browser's profile, answering false for the errors Windows raises while a handle
 * on it is still open and throwing anything else, which is a real fault worth seeing.
 */
function removeProfile(profile) {
  try {
    rmSync(profile, { recursive: true, force: true });
    return true;
  } catch (error) {
    if (["EPERM", "EBUSY", "ENOTEMPTY"].includes(error.code)) return false;
    throw error;
  }
}

export async function launchBrowser(executable, { width = 1200, height = 800 } = {}) {
  const deadline = Date.now() + LAUNCH_MS;
  const folder = installFolder(executable);
  if (folder) await readInstall(executable, folder, deadline);
  const profile = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-browser-"));
  const child = spawn(
    executable,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      `--window-size=${width},${height}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      // A throwaway profile still reads its cookie key from the login keychain on macOS, and a
      // binary the keychain does not know asks the developer for their password mid-suite.
      // These keep that key in memory on macOS and out of gnome-keyring or KWallet on Linux.
      "--use-mock-keychain",
      "--password-store=basic",
      // A CI runner gives /dev/shm 64 MB where a desktop gives it half of RAM, and
      // Chromium's default shared-memory backing store takes a renderer down when it
      // runs out. On a machine with a real /dev/shm this only moves those pages to
      // a temporary file.
      "--disable-dev-shm-usage",
      "--enable-logging",
      `--log-file=${join(profile, LOG_FILE)}`,
      // DevTools on fds 3 and 4 as well as the port, never spoken on: the browser shuts down when
      // fd 3 closes, which the kernel does when this process dies however it dies, so a run that is
      // killed takes its browser with it (`terminate` covers only an exit this process lives to see).
      "--remote-debugging-pipe",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] },
  );
  // Drained like stderr, so a reply the browser ever writes there cannot fill the pipe and stall it.
  child.stdio[4].resume();
  ownChild(child);
  // Removed if this file is interrupted, after the browser is killed (helpers/interrupt.js).
  const interrupted = ownCleanup(() => removeProfile(profile));
  const discard = async () => {
    await terminate(child);
    // The child exiting is not every handle on this directory being released: Chromium's
    // helper processes outlive it, and Windows answers EPERM to the removal until the last
    // of them has gone. rmSync's own retries were set at 20 x 100 ms and run 33874545761,
    // attempt 9, still came back EPERM out of `after()` - failing a file in which every test
    // had passed. Removing a temporary directory is cleanup, not an assertion: try for a real
    // budget, then say what was left behind rather than reddening a green file over a handle
    // the runner had not let go of yet.
    const gone = await until(() => removeProfile(profile), {
      what: `the browser profile ${profile} to become removable`,
      timeoutMs: PROFILE_REMOVE_MS,
      everyMs: 250,
      minAttempts: 10,
    }).catch(() => false);
    interrupted();
    if (!gone) {
      console.warn(
        `the browser profile ${profile} was still locked after ${PROFILE_REMOVE_MS} ms; ` +
          `leaving it for the runner to reclaim`,
      );
    }
  };
  let browser;
  /** What the launch itself left open, which `release` keeps. */
  let launched;
  try {
    browser = await connect(await devToolsUrl(child, executable, profile, deadline), deadline);
    // Every renderer that crashes, with the address it held, for `describe` to name.
    const urls = new Map();
    browser.crashes = [];
    browser.listeners.push(({ method, params }) => {
      if (method === "Target.targetCreated" || method === "Target.targetInfoChanged")
        urls.set(params.targetInfo.targetId, params.targetInfo.url);
      else if (method === "Target.targetCrashed")
        browser.crashes.push(`${urls.get(params.targetId) ?? params.targetId} (${params.status})`);
    });
    await browser.send("Target.setDiscoverTargets", { discover: true });
    ({ product: browser.product } = await browser.send("Browser.getVersion"));
    launched = {
      listeners: browser.listeners.length,
      tabs: new Set((await browser.send("Target.getTargets")).targetInfos.map((t) => t.targetId)),
    };
  } catch (error) {
    // The one line the incident turned on: a browser nobody kills keeps the suite alive
    // long after it has a verdict, and the verdict never gets printed.
    await discard();
    throw error;
  }
  return {
    pid: child.pid,
    /** The build the browser reports, `Chrome/155.0.8059.40` for Brave 1.97.56: the path names no build. */
    product: browser.product,
    /** A tab at the launch size, or at `viewport` for a case about one width. */
    async page(url, viewport = { width, height }, loadMs = LOAD_MS) {
      const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await browser.send("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      const page = new Page(browser, sessionId, targetId);
      try {
        await page.send("Page.enable");
        await page.watch();
        await page.send("Emulation.setDeviceMetricsOverride", {
          ...viewport,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await page.navigate(url, loadMs);
      } catch (error) {
        // Nobody else holds this tab yet, so a failed first load would leave it open for good.
        await page.close().catch(() => {});
        throw error;
      }
      return page;
    },
    /**
     * Closes what a test opened and left open, as one that fails before its own close does: every tab
     * but the launch's, the browser-wide request interception, and every listener added since the
     * launch. Run after every test, so none of it runs on into the next one.
     */
    async release() {
      const left = async () =>
        (await browser.send("Target.getTargets")).targetInfos.filter(
          ({ targetId, type }) => type === "page" && !launched.tabs.has(targetId),
        );
      for (const { targetId } of await left()) {
        // A tab a test closed itself can still be listed, and is gone by the time it is closed here.
        await browser.send("Target.closeTarget", { targetId }).catch((error) => {
          if (!/No target with given id/.test(error.message)) throw error;
        });
      }
      // Target.closeTarget answers before its tab is gone: the next test listed one still closing in
      // 5 of 20 windows-2025 jobs of hunt 38369282851.
      await until(async () => (await left()).length === 0, {
        what: "the tabs a test left to close",
      });
      await browser.send("Fetch.disable");
      browser.listeners.length = launched.listeners;
    },
    async close() {
      // The reply to Browser.close races the browser's own exit, so the request is sent
      // and never waited on; the signals in discard() are what actually end it.
      browser.send("Browser.close").catch(() => {});
      browser.socket.close();
      await discard();
    },
  };
}

/**
 * The DevTools connection, on what is left of the launch's deadline: a browser that has written its
 * port can still be paging itself in off a cold disk before it answers.
 *
 * A command left unanswered for its `ms` (COMMAND_MS unless a test of that wait shortens it for one
 * command) is followed by one Browser.getVersion, which tells the two stalls apart. A page whose script
 * is busy, or whose awaited promise never settles, leaves the browser answering; a browser that stopped
 * answering everything (once, locally, at 52e25a1: every test after the first waited its own 30 s on
 * Target.createTarget) fails every later command at once with that name. A command whose own reply
 * comes while that probe is out was slow, not stalled, and its reply is returned.
 */
export function connect(url, deadline) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    const listeners = [];
    let nextId = 1;
    let stopped = null;
    let probing = null;
    const left = Math.max(0, deadline - Date.now());
    const timer = setTimeout(() => {
      // Rejected before the close, which fires "error" at once and would report this as a refusal.
      reject(
        new Error(
          `the browser opened no DevTools connection on ${url} in the ${left} ms left of its launch`,
        ),
      );
      socket.close();
    }, left);
    const exchange = (method, params, sessionId) => {
      const id = nextId++;
      socket.send(JSON.stringify({ id, method, params, sessionId }));
      return { id, reply: new Promise((res, rej) => pending.set(id, { res, rej })) };
    };
    const late = Symbol("late");
    /** The reply, or `late` once `ms` pass without one. */
    const within = (reply, ms) => {
      let timer;
      // Unref'd: while the socket is open it holds the loop and this still fires, and
      // once the socket is gone there is no caller left for it to keep waiting for.
      const waited = new Promise((res) => (timer = setTimeout(res, ms, late).unref()));
      return Promise.race([reply, waited]).finally(() => clearTimeout(timer));
    };
    // Shared, so the commands that time out together cost one probe between them.
    const answers = () =>
      (probing ??= (async () => {
        const { id, reply } = exchange("Browser.getVersion", {});
        // An error reply is an answer too: the browser read the probe and replied.
        const answer = await within(
          reply.catch(() => true),
          PROBE_MS,
        );
        if (answer !== late) return true;
        pending.delete(id);
        return false;
      })().finally(() => (probing = null)));
    socket.addEventListener("open", () => {
      clearTimeout(timer);
      resolve({
        socket,
        listeners,
        async send(method, params = {}, sessionId, ms = COMMAND_MS) {
          if (stopped) throw stopped;
          const { id, reply } = exchange(method, params, sessionId);
          const early = await within(reply, ms);
          if (early !== late) return early;
          // The browser answers its own commands in the order it read them, so a slow one's reply
          // beats the probe's (docs/ENGINEERING-NOTES.md, hunt 38291498209).
          const first = await Promise.race([
            reply.then((value) => ({ value })),
            answers().then((alive) => ({ alive })),
          ]);
          if ("value" in first) return first.value;
          pending.delete(id);
          if (stopped) throw stopped;
          const unanswered = `the browser sent no reply to ${method} within ${ms} ms`;
          if (first.alive) {
            throw new Error(
              `${unanswered}, yet it answered Browser.getVersion at once: what stalled is ` +
                `${sessionId ? "the page it was sent to, its script busy or an awaited promise never settled" : "this one command"}, not the browser`,
            );
          }
          stopped ??= new Error(
            `the browser stopped answering DevTools: no reply to ${method} within ${ms} ms, ` +
              `nor to Browser.getVersion within ${PROBE_MS} ms after it, so every later command fails with this`,
          );
          for (const waiter of pending.values()) waiter.rej(stopped);
          pending.clear();
          throw stopped;
        },
      });
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`cannot connect to ${url}`));
    });
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id !== undefined) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (!waiter) return; // its deadline already passed and its caller has moved on
        if (message.error) waiter.rej(new Error(message.error.message));
        else waiter.res(message.result);
      } else {
        for (const listener of listeners) listener(message);
      }
    });
  });
}

class Page {
  constructor(browser, sessionId, targetId) {
    this.browser = browser;
    this.sessionId = sessionId;
    this.targetId = targetId;
  }

  /** Chromium starves a background tab's queued tasks, so a test drives the tab a reviewer sees. */
  front() {
    return this.send("Page.bringToFront");
  }

  /** Resolves once the browser says the tab is destroyed, which comes after the close's own answer. */
  async close() {
    for (const listener of this.listeners ?? []) {
      const index = this.browser.listeners.indexOf(listener);
      if (index !== -1) this.browser.listeners.splice(index, 1);
    }
    this.listeners = [];
    let gone = false;
    const listener = (message) => {
      if (message.method === "Target.targetDestroyed" && message.params.targetId === this.targetId)
        gone = true;
    };
    this.browser.listeners.push(listener);
    try {
      await this.browser.send("Target.closeTarget", { targetId: this.targetId });
      await until(() => gone, { what: `the browser to destroy the tab ${this.targetId}` });
    } finally {
      this.browser.listeners.splice(this.browser.listeners.indexOf(listener), 1);
    }
  }

  /** Hands `listener` every message on the connection until this tab is closed. */
  listen(listener) {
    (this.listeners ??= []).push(listener);
    this.browser.listeners.push(listener);
  }

  /** `ms` shortens the wait for this one command's reply, for a test of that wait. */
  send(method, params, ms) {
    return this.browser.send(method, params, this.sessionId, ms);
  }

  /**
   * Waits on the load and the command together: Chromium answers Page.navigate only once the
   * document does, so a load that times out first would otherwise reject with nobody listening.
   * `ms` shortens the wait for the load, for a test of that wait.
   */
  async navigate(url, ms) {
    await this.explained(Promise.all([this.loaded(ms), this.send("Page.navigate", { url })]));
  }

  /** A real reload, since navigating to the same URL with a different fragment loads nothing. */
  async reload() {
    await this.explained(Promise.all([this.loaded(), this.send("Page.reload")]));
  }

  loaded(ms = LOAD_MS) {
    return new Promise((resolve, reject) => {
      const settle = (fn, value) => {
        clearTimeout(timer);
        // Already gone when `release` took it after its test: splicing at -1 would take another's.
        const at = this.browser.listeners.indexOf(listener);
        if (at !== -1) this.browser.listeners.splice(at, 1);
        fn(value);
      };
      const listener = (message) => {
        if (message.sessionId === this.sessionId && message.method === "Page.loadEventFired") {
          settle(resolve);
        }
      };
      const timer = setTimeout(
        () => settle(reject, new Error(`waited ${ms} ms for the page to fire its load event`)),
        ms,
      );
      this.browser.listeners.push(listener);
    });
  }

  /** Evaluates an expression in the page's own (top) context and returns its JSON value. */
  async eval(expression, contextId) {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      contextId,
    });
    if (exceptionDetails)
      throw new Error(exceptionDetails.exception?.description ?? "evaluation failed");
    return result.value;
  }

  /** The DOM root of this page's document, for DOM and CSS domain queries. */
  async document() {
    return (await this.send("DOM.getDocument")).root;
  }

  /**
   * Polls an expression until it is truthy; the returned value is what made it so. Bounded
   * by attempts as well as by the clock, because each poll is a DevTools round trip and
   * `until` in helpers/wait.js carries the measurement of what one of those can cost.
   */
  waitFor(expression, options = {}) {
    return this.explained(until(() => this.eval(expression), { what: expression, ...options }));
  }

  /**
   * A wait on a watched tab, or on the page under review in one, that fails says what the tab showed
   * instead (`describe`); one already explained by a wait inside it is passed on as it is.
   */
  explained(waited) {
    const tab = this.documents ? this : this.tab;
    if (!tab) return waited;
    return waited.catch(async (error) => {
      if (error.explained) throw error;
      const described = new Error(`${error.message}\n  ${await tab.describe()}`, { cause: error });
      throw Object.assign(described, { explained: true });
    });
  }

  async click(x, y) {
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    }
  }

  /**
   * The page under review. The chrome frames pointback's wrapper, served under the other loopback
   * name, and the wrapper frames the page, which is sandboxed and so goes to a process of its own:
   * an auto-attached target whose root frame is the page. A browser that keeps the page in its
   * parent's process makes it a child frame instead, reached by its frame id and the execution
   * context its document gets; that is found too. Input still goes to the chrome page, in its
   * coordinates.
   *
   * Resolves once the page's own document is there, never a frame's initial blank one, and after a
   * reload with the new document's frame, so a caller asks for it after the navigation it awaits.
   * A tab's first show is one of those: a first load that never announces itself is shown once more,
   * so the page is looked for only once the chrome has heard one announce itself. A handle on the
   * document the chrome replaces is answered "Inspected target navigated or closed" mid-wait, as on
   * windows-2025, run 37299968339, attempt 7, and 2 of 900 local runs of its sdk.js test at 0d46b08.
   *
   * It also waits for the page to have a viewport. The frame the wrapper creates can finish loading
   * before it is given its size, and until then nothing in it is laid out: every rect reads 0x0, so
   * a point measured from one aims at the frame's rounded corner, which hit-tests to the chrome.
   * Measured on windows-2025, run 37089815210: 8 of 20 attempts read innerWidth 0 at "complete".
   */
  async frame() {
    await this.watch();
    await this.waitFor("document.body?.dataset.ready === '1'", { timeoutMs: ATTACH_MS });
    const artifact = await this.explained(
      until(() => this.#findArtifact(), {
        what: "the page under review to load in its frame",
        timeoutMs: ATTACH_MS,
      }),
    );
    artifact.tab = this;
    await artifact.waitFor("innerWidth > 0 && innerHeight > 0", { timeoutMs: ATTACH_MS });
    return artifact;
  }

  /**
   * Tracks this page's iframe targets and their contexts, and keeps what `describe` reports. A tab
   * is watched from its creation, so a page that never gets ready can say why on its first load.
   */
  async watch() {
    if (this.children) return;
    this.children = new Map();
    this.contexts = new Map();
    this.documents = [];
    this.errors = [];
    this.failed = [];
    this.requests = new Map();
    this.listen((message) => this.#track(message));
    // Enabled again so the contexts this page already has are announced to the tracker too.
    await this.send("Runtime.disable");
    for (const command of ["Runtime.enable", "Network.enable", "Log.enable"])
      await this.send(command);
    await this.send("Target.setAutoAttach", ATTACH);
  }

  /**
   * What a wait that failed on this page cannot see for itself: what the chrome shows and where its
   * focus is, with its event stream's state, every frame's address, the answers its documents got,
   * the loads that got none, its last console errors, and any renderer that crashed. On run
   * 37247968168, attempt 20, a reloaded review never got ready in 10 s while the browser answered
   * every 31 ms, and the timeout was all it said.
   */
  async describe() {
    // `presence` reads `lost` or `gone` while the event stream is down, the agent's state while up.
    // Begun with the frame trees below: a tab that answers neither costs one DESCRIBE_MS, not two.
    const showing = Promise.race([
      this.eval(`JSON.stringify({
        status: document.getElementById("status")?.textContent,
        notice: document.getElementById("notice")?.hidden === false
          ? document.getElementById("noticeText").textContent : null,
        stream: document.getElementById("presence")?.dataset.state,
        focus: document.activeElement?.id || document.activeElement?.className || document.activeElement?.tagName,
        body: { ...document.body?.dataset },
      })`),
      sleep(DESCRIBE_MS, "no answer", { ref: false }),
    ]).catch((error) => `unreadable: ${error.message}`);
    const frames = [];
    const walk = (node) => {
      const { url, unreachableUrl } = node.frame;
      frames.push(unreachableUrl ? `${url} in place of ${unreachableUrl}` : url);
      for (const child of node.childFrames ?? []) walk(child);
    };
    // A crashed frame's session never answers, so every tree is asked at once and given DESCRIBE_MS.
    const trees = await Promise.all(
      [this.sessionId, ...this.children.keys()].map((session) =>
        Promise.race([
          this.browser.send("Page.getFrameTree", {}, session).then(
            (answer) => answer.frameTree,
            () => null,
          ),
          sleep(DESCRIBE_MS, null, { ref: false }),
        ]),
      ),
    );
    for (const tree of trees) if (tree) walk(tree);
    const shown = await showing;
    const list = (items) =>
      items.length ? items.map((item) => `\n    ${item}`).join("") : " none";
    return (
      `the chrome shows ${shown}\n  committed: ${this.committed ?? "none"}` +
      `\n  frames:${list(frames)}\n  documents answered:${list(this.documents)}` +
      `\n  loads failed:${list(this.failed)}\n  console errors:${list(this.errors)}` +
      `\n  crashed renderers:${list(this.browser.crashes)}`
    );
  }

  /** Every iframe target under this page, and the default execution context of each frame in them. */
  #track({ method, params, sessionId }) {
    const ours = sessionId === this.sessionId || this.children.has(sessionId);
    if (!ours) return;
    const keep = (items, item) => items.push(item) > KEPT && items.shift();
    const where = sessionId === this.sessionId ? "chrome" : "frame";
    if (method === "Target.attachedToTarget" && params.targetInfo.type === "iframe") {
      this.children.set(params.sessionId, sessionId);
      // A target's own iframes attach only when its own session asks for them.
      for (const command of ["Runtime.enable", "Page.enable", "Network.enable", "Log.enable"])
        this.browser.send(command, {}, params.sessionId).catch(() => {});
      this.browser.send("Target.setAutoAttach", ATTACH, params.sessionId).catch(() => {});
    } else if (method === "Page.frameNavigated" && where === "chrome" && !params.frame.parentId) {
      // A tab answers nothing while a navigation is in flight, so only this tells a document
      // answered and never committed from a renderer that stopped after it committed.
      this.committed = params.frame.url;
    } else if (method === "Network.responseReceived" && params.type === "Document") {
      keep(this.documents, `${params.response.status} ${params.response.url}`);
    } else if (method === "Network.requestWillBeSent") {
      this.requests.set(`${sessionId} ${params.requestId}`, params.request.url);
    } else if (method === "Network.loadingFinished") {
      this.requests.delete(`${sessionId} ${params.requestId}`);
    } else if (method === "Network.loadingFailed") {
      // A load that never got an answer has no response to list above, and the console names only
      // some of them: a frame's own document that failed shows as an error page and nothing else.
      const request = `${sessionId} ${params.requestId}`;
      const url = this.requests.get(request) ?? "sent before its frame was watched";
      this.requests.delete(request);
      const how = `${params.errorText}${params.canceled ? " (canceled)" : ""}`;
      keep(this.failed, `${where}: ${how} ${params.type} ${url}`);
    } else if (method === "Runtime.exceptionThrown") {
      const { exception, text } = params.exceptionDetails;
      keep(this.errors, `${where}: ${exception?.description ?? text}`);
    } else if (method === "Runtime.consoleAPICalled" && params.type === "error") {
      const text = params.args.map((arg) => arg.value ?? arg.description ?? arg.type).join(" ");
      keep(this.errors, `${where}: console.error ${text}`);
    } else if (method === "Log.entryAdded" && params.entry.level === "error") {
      keep(this.errors, `${where}: ${params.entry.text} ${params.entry.url ?? ""}`.trim());
    } else if (method === "Target.detachedFromTarget") {
      this.children.delete(params.sessionId);
    } else if (method === "Runtime.executionContextCreated") {
      const { id, auxData } = params.context;
      if (auxData?.isDefault) this.contexts.set(`${sessionId} ${auxData.frameId}`, id);
    } else if (method === "Runtime.executionContextDestroyed") {
      for (const [key, id] of this.contexts)
        if (id === params.executionContextId) this.contexts.delete(key);
    } else if (method === "Runtime.executionContextsCleared") {
      for (const key of this.contexts.keys())
        if (key.startsWith(`${sessionId} `)) this.contexts.delete(key);
    }
  }

  async #findArtifact() {
    const trees = new Map();
    for (const session of [this.sessionId, ...this.children.keys()]) {
      const tree = await this.browser
        .send("Page.getFrameTree", {}, session)
        .then((answer) => answer.frameTree)
        .catch(() => null);
      if (tree) trees.set(session, tree);
    }
    const isPage = (url) => /\/artifact\//.test(url);
    for (const [session, tree] of trees) {
      if (session !== this.sessionId && isPage(tree.frame.url))
        return new Page(this.browser, session);
    }
    // The outermost frame at a page's address; the page's own frames are below it.
    const outermost = (node) =>
      isPage(node.frame.url) ? node.frame : (node.childFrames ?? []).map(outermost).find(Boolean);
    for (const [session, tree] of trees) {
      const frame = outermost(tree);
      if (frame && frame !== tree.frame) {
        return new ArtifactFrame(this.browser, session, frame.id, () =>
          this.contexts.get(`${session} ${frame.id}`),
        );
      }
    }
    return null;
  }

  /**
   * Input is routed by the browser's hit-test data, and for an out-of-process frame that
   * data lands some time after the frame has painted; until it does, a press aimed at the
   * frame is delivered to the page instead and selects nothing. Move the pointer until the
   * frame says it saw it, and every later event routes there too.
   *
   * Counted in moves, not only in milliseconds. On run 33874545761, attempt 8, this failed
   * having dispatched exactly one move in 5000 ms: a single DevTools round trip on that
   * runner cost about five seconds, so the whole budget bought one look. The wait now makes
   * at least `attempts` moves whatever they cost, which is what "waited" was meant to mean.
   *
   * Returns the moves it took and the milliseconds they cost, so a caller can report what
   * this ran into on a given runner without asserting the runner's speed.
   */
  async pointerInto(frame, point, { attempts = 40, timeoutMs = 5000 } = {}) {
    // Armed inside the loop rather than once in front of it. The flag this polls lives in
    // the frame's document, and a document replaced under the wait takes the listener with
    // it: a one-time arming then leaves the poll reading a value nothing will ever set
    // again, so the only outcome left is the full budget and a timeout. The guard is per
    // document, so this registers once per document and never stacks listeners.
    const armAndRead = `(() => {
      if (!globalThis.watchingPointer) {
        globalThis.watchingPointer = true;
        globalThis.sawPointer = false;
        document.addEventListener("mousemove", () => { globalThis.sawPointer = true; });
      }
      return globalThis.sawPointer;
    })()`;
    // A second call to a point the pointer already reached must verify that point rather
    // than read the first call's answer, so the flag starts each call false; arming here
    // as well is what lets the first move below be the one that lands.
    await frame.eval("globalThis.sawPointer = false");
    await frame.eval(armAndRead);
    let moves = 0;
    const started = Date.now();
    try {
      await until(
        async () => {
          moves += 1;
          await this.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: point.x,
            y: point.y,
            button: "none",
            buttons: 0,
          });
          return frame.eval(armAndRead);
        },
        { what: "the frame to see the pointer", timeoutMs, everyMs: 25, minAttempts: attempts },
      );
      return { moves, ms: Date.now() - started };
    } catch {
      // fall through to the diagnosis below, which is worth more than `until`'s own message
    }
    // Three different things end up here and they need three different fixes, so the
    // message separates them rather than leaving the next reader a coordinate to guess
    // from: the page naming something other than the frame at that point is geometry
    // measured too early, the frame having lost the flag set two lines above is a
    // document replaced under the test, and neither of those is input that was routed
    // to the page and never handed on.
    const at = await this.eval(
      `(() => { const e = document.elementFromPoint(${point.x}, ${point.y}); return e ? e.id || e.tagName : "nothing"; })()`,
    );
    const watching = await frame.eval("typeof globalThis.sawPointer");
    throw new Error(
      `the pointer never reached the frame at ${point.x},${point.y}: ${moves} moves over ` +
        `${Date.now() - started} ms, the page has "${at}" at that point, and the frame's own flag is ` +
        `${watching}${watching === "undefined" ? " (its document was replaced under the test)" : ""}` +
        (this.documents ? `\n  ${await this.describe()}` : ""),
    );
  }

  /**
   * A press, a path and a release: what makes the browser build a real text selection.
   * `pressed` runs while the button is held, before the first move.
   */
  async drag(from, to, { pressed } = {}) {
    const steps = 8;
    const move = (type, x, y, buttons) =>
      this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons, clickCount: 1 });
    // A real pointer is somewhere before it presses, and Chromium hit-tests the press
    // against where it last saw the cursor; without this the press can land on nothing.
    await move("mouseMoved", from.x, from.y, 0);
    await move("mousePressed", from.x, from.y, 1);
    await pressed?.();
    for (let step = 1; step <= steps; step += 1) {
      const at = (a, b) => a + ((b - a) * step) / steps;
      await move("mouseMoved", at(from.x, to.x), at(from.y, to.y), 1);
    }
    await move("mouseReleased", to.x, to.y, 0);
  }

  /**
   * `native: false` leaves out the native key code, without which headless Chromium on macOS does not
   * send a key nothing handles back to the focus again and again (`docs/ENGINEERING-NOTES.md`).
   * `held` runs between the keyDown and the keyUp: Chromium never acknowledges a keyUp sent into a
   * frame its own keyDown had removed, so a key that takes its frame out waits there for the focus to
   * land somewhere live (`docs/ENGINEERING-NOTES.md`).
   * @param {string} key
   * @param {{ code?: string, keyCode?: number, text?: string, modifiers?: number, native?: boolean,
   *   held?: () => Promise<unknown> }} [options]
   */
  async key(key, { code = key, keyCode, text, modifiers = 0, native = true, held } = {}) {
    const base = {
      key,
      code,
      modifiers,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: native ? keyCode : undefined,
    };
    await this.send("Input.dispatchKeyEvent", {
      type: text ? "keyDown" : "rawKeyDown",
      text,
      ...base,
    });
    await held?.();
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }

  tab() {
    return this.key("Tab", { keyCode: 9 });
  }

  enter() {
    return this.key("Enter", { keyCode: 13, text: "\r" });
  }

  /** Shift is modifier bit 8; the SDK reads shiftKey to grow the selection a word at a time. */
  shiftArrow(direction) {
    const right = direction === "right";
    return this.key(right ? "ArrowRight" : "ArrowLeft", { keyCode: right ? 39 : 37, modifiers: 8 });
  }

  type(text) {
    return this.send("Input.insertText", { text });
  }
}

/**
 * The page under review as a child frame of the wrapper's target: its expressions run in the
 * default context of its current document, which a reload replaces, and its DOM is the content
 * document of its frame. Accessibility queries name the frame with `frameId`.
 */
class ArtifactFrame extends Page {
  constructor(browser, sessionId, frameId, context) {
    super(browser, sessionId);
    this.frameId = frameId;
    this.context = context;
  }

  async eval(expression) {
    // A navigation replaces the document between finding its context and using it; the context
    // a reload leaves behind is gone, and the next one is the one to ask.
    for (let attempt = 1; ; attempt += 1) {
      const id = await this.explained(
        until(() => this.context(), {
          what: "the page under review to have a document to evaluate in",
          timeoutMs: ATTACH_MS,
        }),
      );
      try {
        return await super.eval(expression, id);
      } catch (error) {
        if (attempt >= 5 || !/context/i.test(error.message)) throw error;
      }
    }
  }

  async document() {
    const { root } = await this.send("DOM.getDocument", { depth: -1, pierce: true });
    const find = (node) =>
      node.frameId === this.frameId && node.contentDocument
        ? node.contentDocument
        : [...(node.children ?? []), ...(node.contentDocument ? [node.contentDocument] : [])]
            .map(find)
            .find(Boolean);
    return find(root);
  }
}
