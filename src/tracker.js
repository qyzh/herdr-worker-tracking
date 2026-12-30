// Pure domain model for worker tracking. No I/O here.

export const STATUSES = ["working", "idle", "blocked", "done", "unknown"];

const STATUS_ORDER = { blocked: 0, working: 1, done: 2, idle: 3, unknown: 4 };

export function workerKey(agent) {
  return `${agent.pane_id ?? ""}|${agent.terminal_id ?? ""}`;
}

function normalizeStatus(raw) {
  return STATUSES.includes(raw) ? raw : "unknown";
}

function pickString(value, fallback) {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

/**
 * Reduce current tracker records against a fresh agents list from Herdr.
 * Returns a brand-new records object; the input is never mutated.
 */
export function reduce(records, agents, now) {
  const previous = records ?? {};
  const next = {};
  const list = Array.isArray(agents) ? agents : [];

  for (const agent of list) {
    const key = workerKey(agent);
    if (!key || key === "|") continue;
    const status = normalizeStatus(agent.agent_status);
    const prev = previous[key];
    // Refresh metadata on every poll; name is worker name, fall back to pane title
    const name =
      pickString(agent.name, null) ??
      pickString(agent.display_name, null) ??
      pickString(agent.title, null);

    if (!prev) {
      next[key] = {
        key,
        pane_id: agent.pane_id ?? "",
        terminal_id: agent.terminal_id ?? "",
        name,
        agent: pickString(agent.agent, null),
        workspace_id: agent.workspace_id ?? "",
        status,
        since: now,
        first_seen: now,
        updates: 0,
        last_seen: now,
      };
      continue;
    }

    const statusChanged = prev.status !== status;
    next[key] = {
      ...prev,
      pane_id: agent.pane_id ?? prev.pane_id ?? "",
      terminal_id: agent.terminal_id ?? prev.terminal_id ?? "",
      name,
      agent: pickString(agent.agent, null),
      workspace_id: agent.workspace_id ?? prev.workspace_id ?? "",
      status,
      since: statusChanged ? now : prev.since,
      first_seen: prev.first_seen ?? now,
      updates: statusChanged ? (prev.updates ?? 0) + 1 : (prev.updates ?? 0),
      last_seen: now,
    };
  }

  // Prune records whose key is absent from the fresh agents list
  // (next only contains keys that are present, so absent ones simply drop out)
  return next;
}

export function sortWorkers(records) {
  const list = Array.isArray(records)
    ? records.slice()
    : Object.values(records ?? {});
  return list.sort((a, b) => {
    const sa = STATUS_ORDER[a.status] ?? STATUS_ORDER.unknown;
    const sb = STATUS_ORDER[b.status] ?? STATUS_ORDER.unknown;
    if (sa !== sb) return sa - sb;
    const na = (a.name ?? "").localeCompare(b.name ?? "");
    if (na !== 0) return na;
    return String(a.pane_id ?? "").localeCompare(String(b.pane_id ?? ""));
  });
}

export function formatElapsed(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) return `${totalMin}m${String(sec).padStart(2, "0")}s`;
  const hours = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  if (hours < 24) return `${hours}h${String(min).padStart(2, "0")}m`;
  const days = Math.floor(hours / 24);
  return `${days}d${String(hours % 24).padStart(2, "0")}h`;
}
