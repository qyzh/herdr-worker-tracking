import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMPFS_MAGIC = 0x01021994;

export function herdrBin() {
  return process.env.HERDR_BIN_PATH ?? "herdr";
}

export function pluginStateDir() {
  return (
    process.env.HERDR_PLUGIN_STATE_DIR ??
    path.join(
      os.homedir(),
      ".config",
      "herdr",
      "plugins",
      "config",
      "herdr-worker-tracking",
      "state"
    )
  );
}

/**
 * Memory-backed directory for the live copy of this state dir, or null when
 * XDG_RUNTIME_DIR is missing, belongs to another user or is on a disk. Checked
 * on every use: the runtime dir disappears when the user logs out.
 */
export function liveDir() {
  const base = process.env.XDG_RUNTIME_DIR;
  if (!base || !path.isAbsolute(base)) return null;
  try {
    if (fs.statfsSync(base).type !== TMPFS_MAGIC) return null;
    if (fs.statSync(base).uid !== process.getuid()) return null;
  } catch {
    return null;
  }
  const id = createHash("sha256")
    .update(path.resolve(pluginStateDir()))
    .digest("hex")
    .slice(0, 16);
  return path.join(base, "herdr-worker-tracking", id);
}
