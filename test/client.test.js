import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureServer, health, refusingServer, stopServer } from "../src/client.js";
import { tokenProof } from "../src/http-guard.js";
import { name } from "../src/identity.js";
import { DEAD_PID, closedPort, stallNextTick, stallOnConnect } from "./helpers/stall.js";
import { until } from "./helpers/wait.js";

// A daemon that crashed leaves its record; once its pid belongs to another process, only the port
// can tell. A start stalled past the probe's 1.5 s timeout comes back to the port's refusal and an
// expired timer at once, and the refusal is the answer, or the start names a daemon that is not there.
test("a start stalled past the probe's timeout does not take a closed port for a daemon that refused to stop", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-client-"));
  const record = { port: await closedPort(), pid: process.pid, token: "a".repeat(64) };
  writeFileSync(join(dir, "server.json"), JSON.stringify(record));
  stallNextTick(2_000);
  assert.equal(await refusingServer(dir), null);
});

test("a daemon that cannot be spawned is reported with the reason, where it ended the CLI", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-client-"));
  const { execPath } = process;
  process.execPath = join(dir, "no-such-node");
  try {
    await assert.rejects(
      ensureServer(dir, process.env, 10_000),
      /server did not start: .* says: spawn .*no-such-node ENOENT/,
    );
  } finally {
    process.execPath = execPath;
  }
});

test("a health probe stalled past its timeout still reads a server that proves its token", async () => {
  const token = "b".repeat(64);
  const server = createServer((req, res) => {
    const challenge = new URL(req.url, "http://127.0.0.1").searchParams.get("challenge");
    res.end(JSON.stringify({ app: name, pid: process.pid, proof: tokenProof(token, challenge) }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    stallNextTick(2_000);
    const status = await health({ port: server.address().port, token });
    assert.equal(status?.proven, true);
  } finally {
    server.close();
  }
});

// The stop probe's deadline is STOP_TIMEOUT_MS (5 s), so this stall spans it.
test("a stop whose refusal is read after a stall past its deadline reports the daemon stopped", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-client-"));
  let stalled;
  const server = createServer((req, res) => {
    res.end("{}");
    server.close();
    stalled = stallOnConnect(5_500);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const info = { port: server.address().port, token: "c".repeat(64), pid: process.pid };
  try {
    assert.equal(await stopServer(dir, info, { proven: true, pid: process.pid }), true);
    assert.equal(stalled.attempted(), true, "the stall landed on the stop probe's connect");
  } finally {
    stalled?.disarm();
  }
});

test("a stop whose daemon never goes is given up at its wall backstop, though starvation spends no running time", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-client-"));
  const server = createServer((req, res) => res.end("{}"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const info = { port: server.address().port, token: "c".repeat(64), pid: process.pid };
  const started = Date.now();
  let finished = false;
  const stopping = stopServer(dir, info, { proven: true, pid: process.pid }, 300).finally(() => {
    finished = true;
  });
  for (let turn = 0; !finished && turn < 200; turn += 1) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    await new Promise((resolve) => setImmediate(resolve));
  }
  server.close();
  assert.equal(finished, true, "the stop returned");
  assert.equal(await stopping, false);
  assert.ok(Date.now() - started < 5_000, "given up before the 5 s deadline");
});

test(
  "a stop whose daemon never answers the shutdown is given up at the shutdown request's budget",
  { timeout: 15_000 },
  async () => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-client-"));
    const server = createServer(() => {});
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const info = { port: server.address().port, token: "c".repeat(64), pid: process.pid };
    const started = Date.now();
    try {
      assert.equal(await stopServer(dir, info, { proven: true, pid: process.pid }, 300), false);
      assert.ok(Date.now() - started < 5_000, "given up before the 5 s deadline");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  },
);

/**
 * Times this process's calls to child_process.spawn. A spawn blocks the process until the system has
 * created the child, so no timer cuts one short: on a windows-2025 runner an open's spawn and the
 * log's open before it took 3.3 s (docs/ENGINEERING-NOTES.md).
 */
function timeSpawns() {
  const spawn = childProcess.spawn;
  let ms = 0;
  childProcess.spawn = function (...args) {
    const began = performance.now();
    try {
      return spawn.apply(this, args);
    } finally {
      ms += performance.now() - began;
    }
  };
  // client.js imports spawn by name, which sees the patch only once it is synced.
  syncBuiltinESMExports();
  return {
    ms: () => ms,
    restore() {
      childProcess.spawn = spawn;
      syncBuiltinESMExports();
    },
  };
}

// Every look an open takes at a start in progress can be held by starvation up to a probe's 20 s wall
// ceiling, so an open had no bound on the whole. Here the record names a port that accepts and never
// answers, the daemon the open starts is held before its own code runs for good, and this process gets
// about 50 ms of every 150: the open still answers at its wall bound, 2 s here, past whatever the spawn
// of its daemon took, which the bound does not cover.
test("an open answers at its whole-start wall bound though every look is held and starvation spends no running time", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-client-"));
  const bootGate = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pb-gates-")), "boot");
  const silent = createServer(() => {});
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const record = { port: silent.address().port, pid: DEAD_PID, token: "d".repeat(48) };
  writeFileSync(join(dir, "server.json"), JSON.stringify(record));
  const environment = {
    ...process.env,
    POINTBACK_STATE_DIR: dir,
    NODE_OPTIONS: `--import=${new URL("./helpers/gated-start.js", import.meta.url).href}`,
    TEST_BOOT_GATE: bootGate,
  };
  const spawns = timeSpawns();
  const started = performance.now();
  let answered;
  ensureServer(dir, environment, 2_000).then(
    () => (answered = "a server"),
    (error) => (answered = error),
  );
  try {
    for (let turn = 0; answered === undefined && turn < 200; turn += 1) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const elapsed = performance.now() - started;
    const spawning = spawns.ms();
    console.log(
      `the open answered after ${Math.round(elapsed)} ms, ${Math.round(spawning)} ms of it spawning its daemon`,
    );
    assert.ok(answered instanceof Error, `the open answered with ${answered}`);
    assert.match(answered.message, /server did not start: the daemon it started is still/);
    assert.ok(
      elapsed - spawning < 5_000,
      `answered ${Math.round(elapsed - spawning)} ms in beside its spawn, past its 2 s bound`,
    );
  } finally {
    spawns.restore();
    silent.closeAllConnections();
    silent.close();
    // An open that answered otherwise left no daemon held, and a wait for one would replace the
    // assertion's own message with a boot timeout (hunt job 114831631729).
    if (!(answered instanceof Error) || /is still starting/.test(answered.message)) {
      await until(() => existsSync(`${bootGate}.reached`), { what: "the held daemon to boot" });
      process.kill(Number(readFileSync(`${bootGate}.reached`, "utf8")));
    }
  }
});
