import { fetchSnapshot, selectSession } from "./herdr.js";
import { acquireLock, releaseLock } from "./lock.js";
import {
  readState,
  readUsage,
  removeLive,
  saveAll,
  writeDaemonStatus,
  writeState,
  writeUsage,
} from "./store.js";
import { reduce, workerKey } from "./tracker.js";
import { UsageCollector } from "./usage.js";

const DEFAULT_SAMPLE_MS = 5000;
const HISTORY_MAX = 240;
const DEFAULT_SAVE_MS = 300_000;
// Without a live copy the dashboard reads usage from the saved one.
const NO_LIVE_SAVE_MS = 60_000;

function sampleMs() {
  const raw = Number.parseInt(process.env.HERDR_WORKER_TRACKING_SAMPLE_MS ?? "", 10);
  if (!Number.isFinite(raw)) return DEFAULT_SAMPLE_MS;
  return Math.max(100, raw);
}

function saveMs(live) {
  const raw = Number.parseInt(process.env.HERDR_WORKER_TRACKING_SAVE_MS ?? "", 10);
  const ms = Number.isFinite(raw) ? Math.max(100, raw) : DEFAULT_SAVE_MS;
  return live ? ms : Math.min(ms, NO_LIVE_SAVE_MS);
}

function pollMs() {
  const raw = Number.parseInt(process.env.HERDR_WORKER_TRACKING_POLL_MS ?? "", 10);
  if (!Number.isFinite(raw)) return 2000;
  return Math.min(60_000, Math.max(500, raw));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sessionKeyOf(agent) {
  const s = agent?.agent_session;
  if (!s || typeof s !== "object") return null;
  const value = typeof s.value === "string" ? s.value : null;
  if (!value) return null;
  return `${s.agent ?? ""}:${s.kind ?? ""}:${value}`;
}

function aggregateFor(agents, collector) {
  const usageByKey = {};
  const perSession = {};
  let totalCost = 0;
  let hasCost = false;
  for (const agent of agents ?? []) {
    if (!agent) continue;
    const key = workerKey(agent);
    if (!key || key === "|") continue;
    if (!agent.agent_session) continue;
    let usage = null;
    try {
      usage = collector.collect(agent.agent_session);
    } catch {
      usage = null;
    }
    if (!usage) continue;
    usageByKey[key] = usage;
    const sk = sessionKeyOf(agent) ?? key;
    perSession[sk] = {
      fresh: Number(usage.fresh) || 0,
      output: Number(usage.output) || 0,
      cache: (Number(usage.cacheRead) || 0) + (Number(usage.cacheWrite) || 0),
    };
    if (typeof usage.cost === "number" && Number.isFinite(usage.cost)) {
      totalCost += usage.cost;
      hasCost = true;
    }
  }
  return { usageByKey, perSession, cost: hasCost ? totalCost : null };
}

// The status file is only informative; a failed write must not stop tracking.
function reportSession(session, error) {
  try {
    writeDaemonStatus(session, error);
  } catch {
    // ignore
  }
}

async function main() {
  if (!acquireLock()) {
    console.log("worker tracking daemon already running; exiting");
    return;
  }

  let records = readState();
  let usageDoc = readUsage();

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    try {
      saveAll(records, usageDoc);
      removeLive();
    } catch {
      // The live copy stays and is newer, so the next start reads it.
    }
    releaseLock();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  console.log(`worker tracking daemon started (pid ${process.pid})`);

  const collector = new UsageCollector();
  const interval = pollMs();
  let live = false;
  let unsaved = false;
  let savedAt = -Infinity; // monotonic: a clock change must not delay a save

  while (!stopping) {
    try {
      const target = await selectSession();
      const snapshot = await fetchSnapshot(target).catch((err) => {
        reportSession(target.label, err.message);
        throw err;
      });
      reportSession(target.label, null);
      const now = Date.now();
      records = reduce(records, snapshot.agents, now);
      unsaved = true;
      writeState(records);

      // Usage collection is best-effort; a failure must not stop tracking.
      try {
        const { usageByKey, perSession, cost } = aggregateFor(snapshot.agents, collector);
        const priorBaseline = usageDoc.sessions ?? {};
        const history = Array.isArray(usageDoc.history) ? usageDoc.history.slice() : [];
        let lastSampleAt =
          typeof usageDoc.lastSampleAt === "number"
            ? usageDoc.lastSampleAt
            : history.length > 0
              ? Number(history[history.length - 1]?.t) || 0
              : 0;
        let sessionsBaseline = priorBaseline;
        if (now - lastSampleAt >= sampleMs()) {
          let dFresh = 0;
          let dOutput = 0;
          let dCache = 0;
          for (const [sk, cur] of Object.entries(perSession)) {
            const prev = priorBaseline[sk];
            if (!prev) continue; // first sighting: baseline only, no delta
            dFresh += Math.max(0, cur.fresh - (Number(prev.fresh) || 0));
            dOutput += Math.max(0, cur.output - (Number(prev.output) || 0));
            dCache += Math.max(0, cur.cache - (Number(prev.cache) || 0));
          }
          history.push({ t: now, fresh: dFresh, output: dOutput, cache: dCache, cost });
          // Baseline only includes sessions still present in this snapshot.
          sessionsBaseline = perSession;
          lastSampleAt = now;
          while (history.length > HISTORY_MAX) history.shift();
        }

        usageDoc = {
          updatedAt: now,
          byKey: usageByKey,
          history,
          sessions: sessionsBaseline,
          lastSampleAt,
        };
        live = writeUsage(usageDoc);
      } catch {
        // ignore usage errors
      }
    } catch {
      // Keep last known state; retry on next tick. Do not prune or wipe.
    }
    if (unsaved && performance.now() - savedAt >= saveMs(live)) {
      savedAt = performance.now();
      try {
        saveAll(records, usageDoc);
        unsaved = false;
      } catch {
        // retry after the next interval
      }
    }
    if (stopping) break;
    await sleep(interval);
  }
}

main().catch((err) => {
  console.error(err);
  releaseLock();
  process.exit(1);
});
