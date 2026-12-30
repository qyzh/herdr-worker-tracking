import os from "node:os";
import path from "node:path";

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
