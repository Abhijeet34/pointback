import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { EventStreams } from "../src/events.js";
import { SessionStore } from "../src/session-store.js";
import { until } from "./helpers/wait.js";
import { watchAvailable } from "./helpers/watch.js";

/** fs.watch has no ready event, so a tab's watcher gets a moment before the file changes. */
const armed = () => sleep(150);

function lab() {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-events-"));
  const artifact = join(dir, "plan.html");
  writeFileSync(artifact, "<p>one</p>");
  const store = new SessionStore(dir);
  const { key } = store.open(artifact);
  return { dir, artifact, store, key, streams: new EventStreams(store) };
}

/** A tab: the lines it received, and the detach its connection close would run. */
function tab(streams, key) {
  const lines = [];
  const detach = streams.open(key, (event) => lines.push(event));
  return { lines, detach, types: () => lines.map((line) => line.type) };
}

/**
 * The event types a tab may see that are not the subject of the test asking. Where fs.watch
 * cannot run, every stream carries a `reload-off`; where it can, nothing else is allowed in,
 * so a stray one still fails the assertion it would otherwise hide.
 */
const noise = async () => ((await watchAvailable()) ? [] : ["reload-off"]);
const only = (types, allowed) => types.filter((type) => !allowed.includes(type));

test("a tab is greeted with the state it must match, and a saved file reloads it", async () => {
  const watching = await watchAvailable();
  const { artifact, key, store, streams } = lab();
  const one = tab(streams, key);
  assert.deepEqual(one.lines[0], {
    type: "hello",
    artifactUrl: `/artifact/${key}/${store.get(key).assetToken}/plan.html`,
    revision: 0,
    chat: [],
    presence: { state: "waiting" },
    ended: null,
    baseline: [],
    gone: false,
    drafts: [],
    outside: [],
    liveReload: true,
  });
  await armed();
  writeFileSync(artifact, "<p>two</p>");
  // Waited for rather than slept past: how fast the platform's file watcher delivers is the
  // runner's business, and DEBOUNCE_MS * 4 was this assertion depending on it. Either line
  // ends the wait: where fs.watch cannot run, `reload-off` is the second line the tab sees.
  await until(() => one.lines.length > 1, {
    what: "the saved file to reach the tab",
    timeoutMs: 10_000,
  });
  assert.deepEqual(
    one.lines.at(-1),
    watching ? { type: "reload", revision: 1, outside: [] } : { type: "reload-off" },
    watching
      ? "a saved file reloads the tab"
      : "no watching here, so the tab is told live reload is off rather than left waiting on it",
  );
  one.detach();
  assert.equal(streams.size, 0);
});

test("a second tab takes the review, and closing it hands the review back", () => {
  const { key, streams, store } = lab();
  assert.equal(streams.live(key), false, "no tab yet, so opening the file opens one");
  const one = tab(streams, key);
  const two = tab(streams, key);
  assert.equal(streams.size, 2);
  assert.equal(streams.live(key), true, "a tab shows the review, so opening the file opens none");
  assert.deepEqual(one.types(), ["hello", "superseded"], "the first tab is told at once");
  assert.deepEqual(two.types(), ["hello"]);
  store.fileChanged(key);
  assert.deepEqual(
    one.lines.at(-1),
    { type: "reload", revision: 1, outside: [] },
    "both tabs stay informed",
  );
  assert.deepEqual(two.lines.at(-1), { type: "reload", revision: 1, outside: [] });
  two.detach();
  assert.deepEqual(one.lines.at(-1), {
    type: "current",
    artifactUrl: `/artifact/${key}/${store.get(key).assetToken}/plan.html`,
    revision: 1,
    chat: [],
    presence: { state: "waiting" },
    ended: null,
    baseline: [],
    gone: false,
    drafts: [],
    outside: [],
    liveReload: true,
  });
  // A tab that was never current leaves without disturbing the one that is.
  const three = tab(streams, key);
  three.detach();
  assert.deepEqual(one.lines.at(-1).type, "current");
  one.detach();
  assert.equal(streams.size, 0);
  assert.equal(streams.live(key), false, "the last tab gone, the next open opens one again");
});

test("a save made while no tab follows the review reaches the next tab that opens, numbered", () => {
  const { artifact, key, streams } = lab();
  // Saved after the open and before the first stream, as when a tab's first connect is refused.
  writeFileSync(artifact, "<p>two, saved before any tab followed</p>");
  const first = tab(streams, key);
  assert.equal(first.lines[0].revision, 1, "the save before the first stream is numbered");
  // A reload: the old stream closes, the save lands, and only then does the new stream open.
  first.detach();
  writeFileSync(artifact, "<p>three, saved while the page reloaded</p>");
  const reloaded = tab(streams, key);
  assert.equal(reloaded.lines[0].revision, 2, "the save between two streams is numbered");
  reloaded.detach();
  assert.equal(tab(streams, key).lines[0].revision, 2, "an unchanged file is not numbered again");
});

test("a save made while no daemon ran reaches the next daemon's first tab, numbered", () => {
  const { dir, artifact, key, streams } = lab();
  tab(streams, key);
  // The daemon stopped, the agent saved, and its next command started a daemon on the same state.
  streams.closeAll();
  writeFileSync(artifact, "<p>two, saved while no daemon ran</p>");
  const restarted = new SessionStore(dir);
  const first = tab(new EventStreams(restarted), key);
  assert.equal(first.lines[0].revision, 1, "the save made while no daemon ran is numbered");
  first.detach();
  const again = tab(new EventStreams(new SessionStore(dir)), key);
  assert.equal(
    again.lines[0].revision,
    1,
    "a daemon started over an unchanged file numbers nothing",
  );
});

test("an open under another root moves an open tab to the page's new address, and only then", async () => {
  const { dir, artifact, key, streams, store } = lab();
  const one = tab(streams, key);
  store.open(artifact);
  store.open(artifact, dirname(dir));
  assert.deepEqual(only(one.types(), await noise()), ["hello", "rerooted"]);
  assert.deepEqual(
    one.lines.find((line) => line.type === "rerooted"),
    {
      type: "rerooted",
      artifactUrl: `/artifact/${key}/${store.get(key).assetToken}/${basename(dir)}/plan.html`,
      // What the page loads from outside the new root, which the tab tells the reviewer.
      outside: [],
    },
  );
  one.detach();
});

test("a tab that connects after an open under a narrower root is told what its page goes without", () => {
  const { dir, store, streams } = lab();
  mkdirSync(join(dir, "sheets"));
  writeFileSync(join(dir, "house.css"), "p { color: red }");
  const page = join(dir, "sheets", "actions.html");
  writeFileSync(page, '<link rel="stylesheet" href="../house.css"><p>one</p>');
  const { key } = store.open(page, dir);
  const before = tab(streams, key);
  assert.deepEqual(before.lines[0].outside, [], "the wider root serves the sheet");
  // Opened again without the root while the tab's stream is down, so the reroot reaches no tab.
  before.detach();
  store.open(page);
  const after = tab(streams, key);
  assert.deepEqual(after.lines[0].outside, ["../house.css"]);
  after.detach();
});

test("presence, unsent notes, the end and a reopen all reach every tab; feedback does not", async () => {
  const { key, streams, store } = lab();
  const one = tab(streams, key);
  const poll = store.waitForFeedback(key, 30);
  await poll;
  // The tab sees the agent as away only once the poll's grace has passed with no poll after it.
  await until(() => store.presence(key).state === "waiting", { what: "the poll's grace to pass" });
  store.addDraft(key, { prompt: "x", selector: "p", tag: "p", text: "one" });
  store.send(key);
  store.end(key, "user");
  store.reopen(key);
  assert.deepEqual(only(one.types(), await noise()), [
    "hello",
    "presence",
    "presence",
    "drafts",
    "drafts",
    "ended",
    "reopened",
  ]);
  const drafts = one.lines.filter((line) => line.type === "drafts").map((line) => line.drafts);
  assert.deepEqual(
    drafts.map((list) => list.map((d) => d.prompt)),
    [["x"], []],
    "a tab sees the note arrive and leave with Send",
  );
  one.detach();
});

test("a file the agent's poll finds gone comes back to every tab, even unchanged inside the debounce", async () => {
  const watching = await watchAvailable();
  const { artifact, key, store, streams } = lab();
  const one = tab(streams, key);
  await armed();
  // Moved away and straight back around the poll, so the watcher's debounce first runs with the
  // file present at the size and mtime it started with: it never saw the file leave, the tab did.
  renameSync(artifact, `${artifact}.away`);
  assert.equal((await store.waitForFeedback(key, 0)).status, "gone");
  renameSync(`${artifact}.away`, artifact);
  if (!watching) {
    // A negative: nothing but the greeting and the poll's news may reach a tab that cannot watch.
    await sleep(200);
    assert.deepEqual(only(one.types(), ["reload-off"]), ["hello", "gone"], "no watching here");
    one.detach();
    return;
  }
  await until(() => one.types().includes("reload"), {
    what: "the file's return to reach a tab the poll told it was gone",
    timeoutMs: 10_000,
  });
  assert.deepEqual(one.types(), ["hello", "gone", "reload"]);
  one.detach();
});

test("a deleted file is gone rather than a revision, its return reloads, and closeAll leaves nothing watching", async () => {
  const watching = await watchAvailable();
  const { dir, artifact, key, streams } = lab();
  const one = tab(streams, key);
  await armed();
  rmSync(artifact);
  if (watching) {
    await until(() => one.types().includes("gone"), {
      what: "the deletion to reach the tab",
      timeoutMs: 10_000,
    });
    writeFileSync(artifact, "<p>back again</p>");
    await until(() => one.types().includes("reload"), {
      what: "the file's return to reach the tab",
      timeoutMs: 10_000,
    });
    assert.deepEqual(one.types(), ["hello", "gone", "reload"]);
  } else {
    // A negative: a tab that cannot watch hears nothing past its greeting and the failure.
    await sleep(200);
    assert.deepEqual(one.types(), ["hello", "reload-off"], "no watching here, so nothing more");
  }
  // A tab connecting while the file is away learns it from its greeting.
  rmSync(artifact, { force: true });
  const two = tab(streams, key);
  assert.equal(two.lines[0].gone, true);
  rmSync(dir, { recursive: true, force: true });
  // A negative: the vanished directory's watcher must not throw before the hub closes.
  await sleep(200);
  streams.closeAll();
  assert.equal(streams.size, 0);
  // Detaching after the hub was closed is the ordinary shutdown race, not an error.
  one.detach();
  two.detach();
});
