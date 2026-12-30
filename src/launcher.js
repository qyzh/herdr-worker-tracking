import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { livePid } from "./lock.js";

const here = path.dirname(fileURLToPath(import.meta.url));

const existing = livePid();
if (existing !== null) {
  console.log(`worker tracking daemon already running (pid ${existing})`);
  process.exit(0);
}

const child = spawn(process.execPath, [path.join(here, "daemon.js")], {
  detached: true,
  stdio: "ignore",
  env: process.env,
});
child.unref();

console.log(`worker tracking daemon launched (pid ${child.pid ?? "?"})`);
