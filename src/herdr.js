import { execFile } from "node:child_process";
import { herdrBin } from "./paths.js";

export function runHerdr(args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      herdrBin(),
      args,
      {
        encoding: "utf8",
        env: opts.env ?? process.env,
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

/**
 * Choose the session the daemon follows: the default one, else the one that
 * launched the daemon, else any other running one. The launching session can
 * end while the daemon lives on, so this is asked again on every poll.
 * Without a socketPath the environment inherited at launch is used.
 */
export async function selectSession() {
  let sessions;
  try {
    ({ sessions } = JSON.parse(await runHerdr(["session", "list", "--json"])));
    if (!Array.isArray(sessions)) throw new Error("no sessions in herdr output");
  } catch {
    return { label: "launching session (session list failed)" };
  }
  const running = sessions.filter((s) => s?.running && s.socket_path);
  const chosen =
    running.find((s) => s.default) ?? running.find(isLaunching) ?? running[0];
  // A server on a custom HERDR_SOCKET_PATH is not listed, so still try it.
  if (!chosen) return { label: "launching session (not listed)" };
  return { label: `session "${chosen.name}"`, socketPath: chosen.socket_path };
}

function isLaunching(session) {
  return (
    session.socket_path === process.env.HERDR_SOCKET_PATH ||
    session.name === process.env.HERDR_SESSION
  );
}

/** Snapshot of the given socket, or of the session this process runs in. */
export async function fetchSnapshot({ socketPath } = {}) {
  const env = socketPath
    ? { ...process.env, HERDR_SOCKET_PATH: socketPath }
    : process.env;
  const stdout = await runHerdr(["api", "snapshot"], { env });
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
