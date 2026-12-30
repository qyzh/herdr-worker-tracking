import { execFile } from "node:child_process";
import { herdrBin } from "./paths.js";

export function runHerdr(args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      herdrBin(),
      args,
      {
        encoding: "utf8",
        timeout: opts.timeout ?? 10_000,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr ?? "").trim() || error.message;
          reject(new Error(detail));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

export async function fetchSnapshot() {
  const stdout = await runHerdr(["api", "snapshot"]);
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("invalid JSON from herdr api snapshot");
  }
  const snapshot = parsed?.result?.snapshot;
  if (!snapshot) throw new Error("no snapshot in herdr api response");
  return {
    agents: Array.isArray(snapshot.agents) ? snapshot.agents : [],
    workspaces: Array.isArray(snapshot.workspaces) ? snapshot.workspaces : [],
    panes: Array.isArray(snapshot.panes) ? snapshot.panes : [],
  };
}
