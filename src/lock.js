import fs from "node:fs";
import path from "node:path";
import { pluginStateDir } from "./paths.js";

export function pidFilePath() {
  return path.join(pluginStateDir(), "tracker.pid");
}

function readPid() {
  try {
    const raw = fs.readFileSync(pidFilePath(), "utf8").trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function livePid() {
  const pid = readPid();
  return pid !== null && isRunning(pid) ? pid : null;
}

export function acquireLock() {
  const existing = livePid();
  if (existing !== null && existing !== process.pid) return false;
  fs.mkdirSync(pluginStateDir(), { recursive: true });
  fs.writeFileSync(pidFilePath(), String(process.pid));
  return true;
}

export function releaseLock() {
  const pid = readPid();
  if (pid === process.pid) {
    try {
      fs.unlinkSync(pidFilePath());
    } catch {
      // already gone
    }
  }
}

export function stopDaemon() {
  const pid = livePid();
  if (pid === null) return null;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // already gone
  }
  return pid;
}
