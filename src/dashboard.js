import { fetchSnapshot, runHerdr } from "./herdr.js";
import { readState, readUsage } from "./store.js";
import { buildWorkerRows, renderScreen, renderGraphScreen } from "./render.js";

let agents = [];
let workspaces = [];
let records = {};
let usageDoc = { updatedAt: 0, byKey: {}, history: [] };
let error = null;
let selected = 0;
let selectedGraph = 0;
let view = "list"; // "list" | "graph"
let timer = null;
let exiting = false;

function rows() {
  return buildWorkerRows({
    agents,
    workspaces,
    records,
    usageByKey: usageDoc.byKey ?? {},
    now: Date.now(),
  });
}

function clampSelection() {
  const list = rows();
  if (list.length === 0) {
    selected = 0;
    selectedGraph = 0;
  } else {
    if (selected >= list.length) selected = list.length - 1;
    if (selectedGraph >= list.length) selectedGraph = list.length - 1;
  }
  if (selected < 0) selected = 0;
  if (selectedGraph < 0) selectedGraph = 0;
}

async function load() {
  records = readState();
  usageDoc = readUsage();
  try {
    const snap = await fetchSnapshot();
    agents = snap.agents;
    workspaces = snap.workspaces;
    error = null;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  clampSelection();
}

function draw() {
  if (exiting) return;
  const width = process.stdout.columns || 80;
  const height = process.stdout.rows || 24;
  const usageByKey = usageDoc.byKey ?? {};
  const screen =
    view === "graph"
      ? renderGraphScreen({
          agents,
          workspaces,
          records,
          usageByKey,
          history: usageDoc.history ?? [],
          selected: selectedGraph,
          width,
          height,
          now: Date.now(),
          error,
        })
      : renderScreen({
          agents,
          workspaces,
          records,
          usageByKey,
          selected,
          width,
          height,
          now: Date.now(),
          error,
        });
  process.stdout.write(`\x1b[2J\x1b[H${screen}`);
}

function restore() {
  if (process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(false);
    } catch {
      // ignore
    }
  }
  process.stdout.write("\x1b[0m\x1b[?25h\x1b[?1049l");
}

function quit(code = 0) {
  if (exiting) return;
  exiting = true;
  if (timer) clearInterval(timer);
  process.stdout.off("resize", draw);
  process.stdin.off("data", onData);
  restore();
  process.exit(code);
}

function move(delta) {
  const list = rows();
  if (list.length === 0) return;
  if (view === "graph") {
    selectedGraph = Math.min(list.length - 1, Math.max(0, selectedGraph + delta));
  } else {
    selected = Math.min(list.length - 1, Math.max(0, selected + delta));
  }
  draw();
}

async function focusSelected() {
  const list = rows();
  const idx = view === "graph" ? selectedGraph : selected;
  const row = list[idx];
  if (!row || !row.pane_id) return quit(0);
  exiting = true;
  if (timer) clearInterval(timer);
  restore();
  try {
    await runHerdr(["agent", "focus", row.pane_id], { timeout: 10_000 });
  } catch (err) {
    process.stderr.write(
      `failed to focus pane ${row.pane_id}: ${
        err instanceof Error ? err.message : String(err)
      }\n`
    );
    process.exit(1);
  }
  process.exit(0);
}

async function refresh() {
  await load();
  draw();
}

function toggleView() {
  view = view === "graph" ? "list" : "graph";
  clampSelection();
  draw();
}

function onData(chunk) {
  const s = chunk.toString("utf8");
  if (s === "\x03" || s === "\x1b") return quit(0);
  if (s === "q") return quit(0);
  if (s === "\x1b[A" || s === "k") return move(-1);
  if (s === "\x1b[B" || s === "j") return move(1);
  if (s === "\r" || s === "\n") {
    focusSelected();
    return;
  }
  if (s === "g") {
    toggleView();
    return;
  }
  if (s === "r") {
    refresh();
  }
}

async function main() {
  await load();

  // Non-interactive fallback: print one frame and exit
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    const usageByKey = usageDoc.byKey ?? {};
    process.stdout.write(
      `${
        view === "graph"
          ? renderGraphScreen({
              agents,
              workspaces,
              records,
              usageByKey,
              history: usageDoc.history ?? [],
              selected: -1,
              width: process.stdout.columns || 100,
              height: process.stdout.rows || 40,
              now: Date.now(),
              error,
            })
          : renderScreen({
              agents,
              workspaces,
              records,
              usageByKey,
              selected: -1,
              width: process.stdout.columns || 100,
              height: process.stdout.rows || 40,
              now: Date.now(),
              error,
            })
      }\n`
    );
    return;
  }

  process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", onData);
  process.stdout.on("resize", draw);

  draw();
  timer = setInterval(async () => {
    if (exiting) return;
    await load();
    draw();
  }, 1000);
}

process.on("SIGTERM", () => quit(0));
process.on("SIGINT", () => quit(0));

main().catch((err) => {
  restore();
  console.error(err);
  process.exit(1);
});
