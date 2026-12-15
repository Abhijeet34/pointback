import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { env, stateDirName } from "./identity.js";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const windows = process.platform === "win32";
/** Directories whose Windows ACL this process has already reset; see `restrictDir`. */
const restrictedDirs = new Set();

/** Runs icacls and returns its output; a non-zero exit throws, which is the point. */
function icacls(args) {
  return execFileSync("icacls", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * Every ACE on the path as its principal and its permissions. icacls prints the path on the first
 * line and one `PRINCIPAL:(perms)` per line after it, marking an inherited entry `(I)`.
 */
function aces(path) {
  const entries = [];
  for (const line of icacls([path]).split(/\r?\n/)) {
    if (line.trim() === "" || line.startsWith("Successfully processed")) continue;
    const body = line.startsWith(path) ? line.slice(path.length) : line;
    const match = body.match(/^\s*(.+?):(\(.*)$/);
    if (match) entries.push({ principal: match[1], perms: match[2].trim() });
  }
  return entries;
}

/**
 * Makes a directory reachable by nothing but the user running this process, and every file
 * created inside it likewise. POSIX says that in the mode bits. Windows has no such bits, so
 * every entry is cleared and one full-control entry for this user is granted with (OI)(CI),
 * which every file created inside then inherits - including the temp file `writeJsonAtomic`
 * renames into place, because a rename carries the file's own ACL.
 *
 * Both halves are load-bearing and neither covers the other: `/inheritance:r` drops what a
 * permissive parent lends, and the removal pass drops what is written on the directory
 * itself. A directory created by an administrator carries SYSTEM and BUILTIN\Administrators
 * as its own explicit entries, not as inherited ones, which is how a first attempt at this
 * left three principals on a directory it had just been asked to restrict to one. This user
 * is never in the removal list, so there is no moment where the process cannot reach it.
 *
 * A failure throws rather than warns: the state directory holds the server token, and a
 * directory that could not be restricted is one the token must not be written into.
 *
 * Each icacls run costs 0.6 s on average and 4.4 s at most on windows-2025 (docs/ENGINEERING-NOTES.md),
 * so a directory whose ACL reads as exactly what the grant leaves, this user's one entry and nothing
 * inherited, is not written again: every start still reads it, so a loosened one is still re-tightened.
 */
function restrictDir(dir, { onceOnly = false } = {}) {
  if (!windows) {
    chmodSync(dir, DIR_MODE);
    return;
  }
  if (onceOnly && restrictedDirs.has(dir)) return;
  const me = userInfo().username;
  const mine = (p) => p.split("\\").pop().toLowerCase() === me.toLowerCase();
  const entries = aces(dir);
  const restricted =
    entries.length === 1 && mine(entries[0].principal) && entries[0].perms === "(OI)(CI)(F)";
  if (!restricted) {
    // An inherited entry needs no removing, because `/inheritance:r` drops them all.
    const foreign = entries
      .filter((e) => !e.perms.includes("(I)") && !mine(e.principal))
      .map((e) => e.principal);
    if (foreign.length > 0) icacls([dir, ...foreign.flatMap((p) => ["/remove:g", p])]);
    icacls([dir, "/inheritance:r", "/grant:r", `${me}:(OI)(CI)F`]);
  }
  restrictedDirs.add(dir);
}

/**
 * The state directory, created private to the user; the env override serves tests and isolation. It is
 * resolved, so it is the same string as the dirname of every file in it, which `restrictDir` keys by.
 */
export function stateDir(environment = process.env) {
  return privateDir(resolve(env("STATE_DIR", environment) ?? join(homedir(), stateDirName)));
}

/** Creates a directory only this user can reach, or re-tightens one that already exists. */
export function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  // mkdir honours the mode only on creation, so an older or foreign directory is re-tightened.
  restrictDir(dir);
  return dir;
}

/**
 * The errors Windows raises when another process merely has the file open. A replace-rename is
 * refused while any reader holds the destination, and this daemon's own CLI polls `server.json`
 * every 50 ms while waiting for the daemon to come up - which is how run 33877405478, attempt 6,
 * ended with the daemon exiting 1 on `rename` into `server.json` and the CLI reporting a server
 * that would not start. The collision lasts as long as one read, so it is waited out.
 */
const SHARING_ERRORS = new Set(["EPERM", "EACCES", "EBUSY"]);
const SHARING_ATTEMPTS = 10;
const SHARING_PAUSE_MS = 25;

/** A synchronous pause, because the write this guards is synchronous and its callers rely on that. */
function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Runs `action`, retrying only the errors a concurrent reader on Windows can cause and rethrowing
 * everything else at once: a directory that is genuinely not writable must fail now, not in a
 * quarter of a second.
 */
export function pastSharingViolations(
  action,
  { attempts = SHARING_ATTEMPTS, pauseMs = SHARING_PAUSE_MS } = {},
) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return action();
    } catch (error) {
      if (attempt >= attempts || !SHARING_ERRORS.has(error.code)) throw error;
      pause(pauseMs);
    }
  }
}

/** Writes through a sibling temp file and a rename, so a reader never sees a torn file. */
export function writeJsonAtomic(file, value) {
  // A new file's protection comes from a different place on each platform: on Windows it is
  // inherited from the directory, so the directory is restricted before the file exists, once
  // per process because an ACL children inherit is not something each write reapplies. On
  // POSIX it is the file's own mode, which every write sets.
  if (windows) restrictDir(dirname(file), { onceOnly: true });
  const tmp = join(dirname(file), `.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: FILE_MODE });
  if (!windows) chmodSync(tmp, FILE_MODE);
  pastSharingViolations(() => renameSync(tmp, file));
}

/** Parses a JSON file; a missing or unreadable file reads as `fallback` rather than throwing. */
export function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/** One map for every file, written until 0.1.8 and only read since. */
const SHARED_CURSORS = "poll-cursor.json";

/**
 * Each reviewed file has a cursor file of its own: in one shared map, two agents polling two files at
 * once each wrote back the map they had read, and one lost the other's entry. It sits in the state
 * directory itself, since a directory under it would cost Windows an ACL check on every batch.
 */
const cursorFile = (dir, file) =>
  join(dir, `poll-cursor-${createHash("sha256").update(file).digest("hex").slice(0, 32)}.json`);

/**
 * The highest note uid this client has received for a file, and the epoch of the session it came
 * from, so the next poll can acknowledge it and the server can stop redelivering. Keyed by the
 * canonical path, so two spellings of one file share a cursor. A session evicted and opened again
 * gets a new epoch and numbers on from this uid, and the server ignores a cursor naming an older one.
 * Client-side state: a wrong or missing cursor only costs a safe redelivery, never a lost note.
 * `outline` is the digest of the page outline last delivered, so an unchanged one is not repeated.
 */
export function readPollCursor(dir, file) {
  const value = readJson(cursorFile(dir, file)) ?? readJson(join(dir, SHARED_CURSORS))?.[file];
  if (typeof value?.uid !== "number" || typeof value.epoch !== "string") return undefined;
  const outline = typeof value.outline === "string" ? value.outline : undefined;
  return { uid: value.uid, epoch: value.epoch, outline };
}

export function writePollCursor(dir, file, cursor) {
  const { uid, epoch, outline } = cursor;
  writeJsonAtomic(cursorFile(dir, file), { file, uid, epoch, outline });
}
