// State files. While the daemon runs, the current copy is in memory (liveDir)
// and the state dir holds a copy that is saved now and then.
import fs from "node:fs";
import path from "node:path";
import { liveDir, pluginStateDir } from "./paths.js";

const TRACKER = "tracker.json";
const USAGE = "usage.json";
const DAEMON = "daemon.json";

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function mtimeOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** The newest readable copy of a file, live or saved, or null. */
function readJson(name) {
  const copies = [liveDir(), pluginStateDir()]
    .filter(Boolean)
    .map((dir) => ({ file: path.join(dir, name), mtime: mtimeOf(path.join(dir, name)) }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const { file } of copies) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (isObject(parsed)) return parsed;
    } catch {
      // try the other copy
    }
  }
  return null;
}

function writeJson(dir, name, value) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, name);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, target);
}

/** Write the live copy. False when there is no usable memory-backed dir. */
function writeLive(name, value) {
  const dir = liveDir();
  if (!dir) return false;
  try {
    writeJson(dir, name, value);
    return true;
  } catch {
    return false;
  }
}

const lastWritten = new Map();

/** Live copy, else the state dir, but there only when the content changed. */
function writeLiveOrChanged(name, value) {
  if (writeLive(name, value)) {
    lastWritten.delete(name);
    return;
  }
  // last_seen differs on every poll and nothing displays it.
  const text = JSON.stringify(value, (k, v) => (k === "last_seen" ? undefined : v));
  if (lastWritten.get(name) === text) return;
  writeJson(pluginStateDir(), name, value);
  lastWritten.set(name, text);
}

export function readState() {
  return readJson(TRACKER) ?? {};
}

export function writeState(records) {
  writeLiveOrChanged(TRACKER, records);
}

/** Last poll result of the daemon: `{pid, session, error}`, or null. */
export function readDaemonStatus() {
  return readJson(DAEMON);
}

export function writeDaemonStatus(session, error) {
  writeLiveOrChanged(DAEMON, { pid: process.pid, session, error });
}

export function readUsage() {
  const parsed = readJson(USAGE) ?? {};
  return {
    updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    byKey: isObject(parsed.byKey) ? parsed.byKey : {},
    history: Array.isArray(parsed.history) ? parsed.history : [],
    sessions: isObject(parsed.sessions) ? parsed.sessions : {},
  };
}

function usageFields({ updatedAt, byKey, history, sessions }) {
  return { updatedAt, byKey, history, sessions };
}

/** False when usage has no live copy, so readers depend on the saved one. */
export function writeUsage(doc) {
  return writeLive(USAGE, usageFields(doc));
}

/** Save what must survive a restart to the state dir. */
export function saveAll(records, usageDoc) {
  writeJson(pluginStateDir(), TRACKER, records);
  writeJson(pluginStateDir(), USAGE, usageFields(usageDoc));
}

/** Only after saveAll: the live copy may be the newer one. */
export function removeLive() {
  const dir = liveDir();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
}
