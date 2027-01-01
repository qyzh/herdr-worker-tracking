// One-shot non-interactive status: live snapshot merged with tracker state.
// --graph renders the token usage graph; --json prints machine-readable JSON.
import { fetchSnapshot } from "./herdr.js";
import { livePid } from "./lock.js";
import { herdrBin } from "./paths.js";
import { renderScreen, renderGraphScreen } from "./render.js";
import { readDaemonStatus, readState, readUsage } from "./store.js";

const args = process.argv.slice(2);
const wantGraph = args.includes("--graph");
const wantJson = args.includes("--json");

function daemonLine() {
  const pid = livePid();
  if (pid === null) return "Tracker daemon is not running.";
  const daemon = `Tracker daemon (pid ${pid})`;
  const status = readDaemonStatus();
  // The file of an earlier daemon says nothing about this one.
  if (status?.pid !== pid) return `${daemon} has not reported a session yet.`;
  if (status.error) {
    return `${daemon} reaches no Herdr session; tried ${status.session}: ${status.error}`;
  }
  return `${daemon} follows ${status.session}.`;
}

async function main() {
  const records = readState();
  const usageDoc = readUsage();
  let agents = [];
  let workspaces = [];
  let error = null;

  try {
    const snap = await fetchSnapshot();
    agents = snap.agents;
    workspaces = snap.workspaces;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  if (wantJson) {
    process.stdout.write(
      `${JSON.stringify(
        {
          updatedAt: usageDoc.updatedAt,
          byKey: usageDoc.byKey,
          history: usageDoc.history,
          agents,
        },
        null,
        2
      )}\n`
    );
    return;
  }

  process.stdout.write(`${daemonLine()}\n`);

  const usageByKey = usageDoc.byKey ?? {};
  const viewAgents = error
    ? Object.values(records).map((r) => ({
        pane_id: r.pane_id,
        terminal_id: r.terminal_id,
        name: r.name,
        agent: r.agent,
        workspace_id: r.workspace_id,
        agent_status: r.status,
      }))
    : agents;

  if (error) {
    process.stdout.write(
      `Herdr server is not reachable (${herdrBin()}): ${error}\n`
    );
    const fallbackAgents = Object.values(records);
    if (fallbackAgents.length === 0) {
      process.stdout.write("No tracked worker state yet.\n");
      return;
    }
    process.stdout.write("Showing last saved tracker state:\n");
  }

  const width = process.stdout.columns || 100;
  const height = wantGraph
    ? Math.max(9, viewAgents.length + 11)
    : Math.max(4, viewAgents.length + 3);

  const screen = wantGraph
    ? renderGraphScreen({
        agents: viewAgents,
        workspaces,
        records,
        usageByKey,
        history: usageDoc.history ?? [],
        selected: -1,
        width,
        height,
        now: Date.now(),
        error: null,
        color: process.stdout.isTTY ? undefined : false,
      })
    : renderScreen({
        agents: viewAgents,
        workspaces,
        records,
        usageByKey,
        selected: -1,
        width,
        height,
        now: Date.now(),
        error: null,
        color: process.stdout.isTTY ? undefined : false,
      });

  process.stdout.write(`${screen}\n`);
}

main().then(
  () => process.exit(0),
  (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stdout.write(`worker tracking status unavailable: ${msg}\n`);
    process.exit(0);
  }
);
