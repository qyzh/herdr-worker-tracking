import { stopDaemon } from "./lock.js";

const pid = stopDaemon();
if (pid === null) {
  console.log("worker tracking daemon is not running");
} else {
  console.log(`stopped worker tracking daemon (pid ${pid})`);
}
