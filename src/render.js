import {
  STATUSES,
  formatElapsed,
  sortWorkers,
  workerKey,
} from "./tracker.js";
import { resolveActivity } from "./activity.js";

const GLYPHS = {
  blocked: "■",
  working: "●",
  done: "✓",
  idle: "○",
  unknown: "?",
};

const COLORS = {
  blocked: "\x1b[31m",
  working: "\x1b[33m",
  done: "\x1b[32m",
  idle: "\x1b[2m",
  unknown: "\x1b[2m",
  header: "\x1b[1m",
  selected: "\x1b[1;7m",
  error: "\x1b[31m",
  reset: "\x1b[0m",
};

function normalizeStatus(raw) {
  return STATUSES.includes(raw) ? raw : "unknown";
}

function chars(str) {
  return Array.from(String(str ?? ""));
}

export function clip(str, width) {
  if (width <= 0) return "";
  const list = chars(str);
  if (list.length <= width) return list.join("");
  if (width === 1) return "…";
  return `${list.slice(0, width - 1).join("")}…`;
}

function padEnd(str, width) {
  const len = chars(str).length;
  if (len >= width) return clip(str, width);
  return str + " ".repeat(width - len);
}

export function formatTokens(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return "-";
  const value = Number(n);
  const neg = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  if (abs < 1000) return `${neg}${Math.round(abs)}`;
  const units = [
    { div: 1e9, suffix: "B" },
    { div: 1e6, suffix: "M" },
    { div: 1e3, suffix: "k" },
  ];
  for (const { div, suffix } of units) {
    if (abs >= div) return `${neg}${(abs / div).toFixed(1)}${suffix}`;
  }
  return `${neg}${Math.round(abs)}`;
}

export function formatCost(cost) {
  if (typeof cost !== "number" || !Number.isFinite(cost)) return "-";
  return `$${cost.toFixed(2)}`;
}

const SPARK_LEVELS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];

export function renderSparkline(values, width = 60) {
  const list = (Array.isArray(values) ? values : [])
    .map((v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0));
  if (list.length === 0) return "";
  const maxW = Math.max(1, Number.isFinite(width) ? Math.floor(width) : 60);
  const visible = list.length > maxW ? list.slice(list.length - maxW) : list;
  const max = Math.max(...visible);
  return visible
    .map((v) => {
      if (max <= 0) return SPARK_LEVELS[0];
      const idx = Math.min(7, Math.max(0, Math.round((v / max) * 7)));
      return SPARK_LEVELS[idx];
    })
    .join("");
}

function workspaceLabels(workspaces) {
  const map = new Map();
  for (const w of workspaces ?? []) {
    if (!w) continue;
    const id = w.workspace_id ?? w.id ?? "";
    const label = w.label ?? w.name ?? w.title ?? id;
    if (id) map.set(String(id), String(label || id));
  }
  return map;
}

/**
 * Merge live agents with tracker records into sorted, display-ready rows.
 */
export function buildWorkerRows({
  agents = [],
  workspaces = [],
  records = {},
  usageByKey = {},
  now = Date.now(),
} = {}) {
  const ws = workspaceLabels(workspaces);
  const rows = [];
  for (const a of agents ?? []) {
    if (!a) continue;
    const key = workerKey(a);
    if (!key || key === "|") continue;
    const rec = records?.[key];
    const status = normalizeStatus(a.agent_status ?? rec?.status);
    const name =
      (typeof a.name === "string" && a.name) ||
      (typeof a.terminal_title_stripped === "string" && a.terminal_title_stripped) ||
      (typeof a.title === "string" && a.title) ||
      a.pane_id ||
      "?";
    const workspaceId = a.workspace_id ?? rec?.workspace_id ?? "";
    const workspace = ws.get(String(workspaceId)) || workspaceId || "-";
    const since = typeof rec?.since === "number" ? rec.since : now;
    const usage = usageByKey?.[key] ?? null;
    const sessionRef =
      a.agent_session && typeof a.agent_session.value === "string"
        ? a.agent_session.value
        : null;
    rows.push({
      key,
      pane_id: a.pane_id ?? "",
      terminal_id: a.terminal_id ?? "",
      name,
      agent: (typeof a.agent === "string" && a.agent) || "-",
      workspace,
      workspace_id: workspaceId,
      activity: resolveActivity(a),
      status,
      elapsed: formatElapsed(now - since),
      updates: typeof rec?.updates === "number" ? rec.updates : 0,
      since,
      sessionRef,
      usage: usage ?? null,
    });
  }
  return sortWorkers(rows);
}

export function countStatuses(agents = []) {
  const counts = { working: 0, blocked: 0, done: 0, idle: 0, unknown: 0 };
  for (const a of agents ?? []) {
    if (!a) continue;
    counts[normalizeStatus(a.agent_status)] += 1;
  }
  return counts;
}

export function computeTotals(usageByKey = {}) {
  let fresh = 0;
  let cache = 0;
  let cost = 0;
  let hasCost = false;
  let count = 0;
  for (const usage of Object.values(usageByKey ?? {})) {
    if (!usage) continue;
    count += 1;
    fresh += Number(usage.fresh) || 0;
    cache += (Number(usage.cacheRead) || 0) + (Number(usage.cacheWrite) || 0);
    if (typeof usage.cost === "number" && Number.isFinite(usage.cost)) {
      cost += usage.cost;
      hasCost = true;
    }
  }
  return { fresh, cache, cost: hasCost ? cost : null, count };
}

export function renderScreen({
  agents = [],
  workspaces = [],
  records = {},
  usageByKey = {},
  totals = undefined,
  selected = 0,
  width = 80,
  height = 24,
  now = Date.now(),
  error = null,
  color = undefined,
} = {}) {
  const w = Math.max(10, Number.isFinite(width) ? Math.floor(width) : 80);
  const h = Math.max(1, Number.isFinite(height) ? Math.floor(height) : 24);
  const useColor =
    color !== undefined ? Boolean(color) : process.env.NO_COLOR === undefined;

  const paint = (text, code) =>
    useColor && code ? `${code}${text}${COLORS.reset}` : text;

  const rows = buildWorkerRows({ agents, workspaces, records, usageByKey, now });
  const counts = countStatuses(agents);
  const total = agents.filter(Boolean).length;
  const totalsView = totals ?? computeTotals(usageByKey);
  const hasUsage =
    totalsView.count > 0 ||
    totalsView.fresh > 0 ||
    totalsView.cache > 0 ||
    rows.some((r) => r.usage !== null);

  // Selection: negative/null means no cursor (one-shot status output)
  const showCursor = typeof selected === "number" && selected >= 0;
  let sel = showCursor ? Math.min(selected, Math.max(0, rows.length - 1)) : -1;
  if (!showCursor) sel = -1;

  const lines = [];

  // Header
  let header = `worker tracking · ${total} workers · working ${counts.working} · blocked ${counts.blocked} · done ${counts.done}`;
  if (hasUsage) {
    header += ` · fresh ${formatTokens(totalsView.fresh)} · cache ${formatTokens(totalsView.cache)}`;
  }
  if (error) {
    const msg = String(error).split("\n")[0];
    header += ` · server error: ${msg}`;
  }
  const headerLine = clip(header, w);
  lines.push(paint(headerLine, COLORS.header));

  // Column widths
  const maxLen = (values, cap) => {
    const m = values.reduce((acc, v) => Math.max(acc, chars(v).length), 0);
    return Math.min(m, cap);
  };

  const agentW = Math.max(3, maxLen(rows.map((r) => r.agent), 10));
  const wsW = Math.max(3, maxLen(rows.map((r) => r.workspace), 12));
  const elapsedW = Math.max(3, maxLen(rows.map((r) => r.elapsed), 8));
  const tokenValues = rows.map((r) => (r.usage ? formatTokens(r.usage.fresh) : "-"));
  const tokensW = Math.max(2, maxLen(tokenValues, 6));
  const updatesW = Math.max(2, maxLen(rows.map((r) => `↑${r.updates}`), 5));
  const fixedBase = 2 + 1 + 1 + 1 + agentW + 1 + wsW + 1 + elapsedW + 1 + tokensW + 1 + updatesW;
  const maxNameLen = Math.max(3, maxLen(rows.map((r) => r.name), 24));
  const maxActLen = Math.max(3, maxLen(rows.map((r) => r.activity), 40));

  let avail = w - fixedBase;
  // Split remaining width between name and activity; guarantee name >= 8 and
  // activity >= 8 when there is room, otherwise shrink the smaller columns.
  const minTotal = 3 + 1 + 3; // name + sep + activity
  if (avail < minTotal) {
    avail = minTotal;
  }
  let nameW = Math.min(maxNameLen, Math.max(3, Math.floor((avail - 1) * 0.45)));
  if (nameW < 8 && avail - 1 - 8 >= 3) nameW = 8;
  let activityW = Math.max(3, avail - 1 - nameW);
  if (activityW > maxActLen && nameW < maxNameLen) {
    const give = Math.min(maxNameLen - nameW, activityW - maxActLen);
    nameW += give;
    activityW -= give;
  }

  // Ensure the whole line fits; if fixed columns overflow narrow terminals,
  // clip the final rendered line to width anyway.
  const bodyHeight = Math.max(0, h - 2);
  const visibleRows = rows.length === 0 ? 1 : Math.min(rows.length, Math.max(1, bodyHeight));

  // Scroll window keeps selection visible
  let start = 0;
  if (rows.length > 0 && bodyHeight > 0 && !showCursor) start = 0;
  else if (rows.length > 0 && bodyHeight > 0 && sel >= 0) {
    if (sel >= bodyHeight) start = sel - bodyHeight + 1;
    if (start > rows.length - visibleRows) start = Math.max(0, rows.length - visibleRows);
  }
  const end = Math.min(rows.length, start + visibleRows);

  if (rows.length === 0) {
    if (bodyHeight > 0) {
      lines.push(
        error
          ? clip("No agents in this Herdr session. (server unreachable)", w)
          : clip("No agents in this Herdr session.", w)
      );
    }
  } else {
    for (let i = start; i < end; i++) {
      const r = rows[i];
      const cursor = showCursor && i === sel ? "▸ " : "  ";
      const glyph = GLYPHS[r.status] ?? GLYPHS.unknown;
      const nameCol = padEnd(clip(r.name, Math.max(1, nameW)), nameW);
      const agentCol = padEnd(clip(r.agent, agentW), agentW);
      const actCol = padEnd(clip(r.activity, Math.max(1, activityW)), activityW);
      const wsCol = padEnd(clip(r.workspace, wsW), wsW);
      const elapsedCol = padEnd(clip(r.elapsed, elapsedW), elapsedW);
      const tokStr = r.usage ? formatTokens(r.usage.fresh) : "-";
      const tokensCol = padEnd(clip(tokStr, tokensW), tokensW);
      const updatesCol = padEnd(clip(`↑${r.updates}`, updatesW), updatesW);
      let line = `${cursor}${glyph} ${nameCol} ${agentCol} ${actCol} ${wsCol} ${elapsedCol} ${tokensCol} ${updatesCol}`;
      line = clip(line, w);
      if (showCursor && i === sel) line = paint(line, COLORS.selected);
      else line = paint(line, COLORS[r.status]);
      lines.push(line);
    }
  }

  // Footer hint (only when height allows)
  if (h >= 3) {
    lines.push(
      paint(
        clip(
          "↑/k up · ↓/j down · enter focus · g graph · r refresh · q quit",
          w
        ),
        COLORS.idle
      )
    );
  }

  // Clip to terminal height
  return lines.slice(0, h).join("\n");
}

function formatClock(t) {
  if (!Number.isFinite(Number(t)) || Number(t) <= 0) return "-";
  const d = new Date(Number(t));
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatClockShort(t) {
  if (!Number.isFinite(Number(t)) || Number(t) <= 0) return "-";
  const d = new Date(Number(t));
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * Convert raw per-interval history deltas into per-minute rates.
 * Delta amounts are already per-interval, so rate = delta * 60000 / dtMs.
 */
export function historyRates(history) {
  const samples = Array.isArray(history) ? history : [];
  const out = [];
  for (let i = 0; i < samples.length; i++) {
    const cur = samples[i] ?? {};
    const prev = i > 0 ? samples[i - 1] : null;
    const t = Number(cur.t);
    let dt = prev ? t - Number(prev.t) : 5000;
    if (!Number.isFinite(dt) || dt <= 0) dt = 5000;
    if (dt < 1000) dt = 1000;
    const factor = 60000 / dt;
    out.push({
      t,
      fresh: Number(cur.fresh) || 0,
      output: Number(cur.output) || 0,
      cache: Number(cur.cache) || 0,
      cost: cur.cost ?? null,
      freshRate: (Number(cur.fresh) || 0) * factor,
      outputRate: (Number(cur.output) || 0) * factor,
      cacheRate: (Number(cur.cache) || 0) * factor,
    });
  }
  return out;
}

export function historySpan(history, fallbackMs = 5000) {
  const samples = Array.isArray(history) ? history : [];
  if (samples.length < 2) return 0;
  const first = Number(samples[0]?.t);
  const last = Number(samples[samples.length - 1]?.t);
  const span = last - first;
  return Number.isFinite(span) && span > 0 ? span : fallbackMs;
}

const COMPOSITION_CHARS = {
  input: "█",
  output: "▓",
  cacheRead: "▒",
  cacheWrite: "░",
};

/**
 * Stacked composition bar showing token composition of usage.total.
 * Segments are scaled to maxTotal so bars across rows are comparable.
 * Length is exactly `width` when width > 0.
 */
export function renderCompositionBar(usage, maxTotal, width) {
  const w = Number.isFinite(width) ? Math.floor(width) : 0;
  if (w <= 0) return "";
  const empty = "·".repeat(w);
  if (!usage || typeof usage !== "object") return empty;
  const total = Number(usage.total) || 0;
  const max = Number(maxTotal) || 0;
  if (total <= 0 || max <= 0) return empty;
  const filled = Math.max(0, Math.min(w, Math.round((total / max) * w)));
  if (filled <= 0) return empty;

  const parts = [
    ["input", Math.max(0, Number(usage.input) || 0)],
    ["output", Math.max(0, Number(usage.output) || 0)],
    ["cacheRead", Math.max(0, Number(usage.cacheRead) || 0)],
    ["cacheWrite", Math.max(0, Number(usage.cacheWrite) || 0)],
  ];
  const partTotal = parts.reduce((acc, [, v]) => acc + v, 0);
  if (partTotal <= 0) return empty;

  const nonZero = parts.filter(([, v]) => v > 0);
  const counts = parts.map(([, v]) =>
    v > 0 ? Math.min(filled, Math.floor((v / partTotal) * filled)) : 0
  );
  let used = counts.reduce((a, b) => a + b, 0);

  // Guarantee at least one char per nonzero component when there is room.
  if (filled >= nonZero.length) {
    for (let i = 0; i < parts.length; i++) {
      if (parts[i][1] > 0 && counts[i] === 0) {
        counts[i] = 1;
        used += 1;
      }
    }
  }

  // Distribute remaining chars to largest fractional remainders.
  const remainders = parts.map(([, v], i) => {
    const exact = (v / partTotal) * filled;
    return { i, frac: exact - Math.floor(exact) };
  });
  remainders.sort((a, b) => b.frac - a.frac || a.i - b.i);
  let idx = 0;
  while (used < filled) {
    counts[remainders[idx % remainders.length].i] += 1;
    used += 1;
    idx += 1;
  }
  while (used > filled) {
    // Remove from the largest removable segment, never dropping nonzero below 1
    // unless forced.
    let target = -1;
    for (let i = 0; i < counts.length; i++) {
      const floor = filled >= nonZero.length && parts[i][1] > 0 ? 1 : 0;
      if (counts[i] > floor && (target === -1 || counts[i] > counts[target])) {
        target = i;
      }
    }
    if (target === -1) {
      for (let i = 0; i < counts.length; i++) {
        if (counts[i] > 0) {
          target = i;
          break;
        }
      }
    }
    if (target === -1) break;
    counts[target] -= 1;
    used -= 1;
  }

  let bar = "";
  for (let i = 0; i < parts.length; i++) {
    bar += COMPOSITION_CHARS[parts[i][0]].repeat(counts[i]);
  }
  // Rounding can drift by one; trim or pad to exact filled length.
  const barLen = chars(bar).length;
  if (barLen > filled) bar = chars(bar).slice(0, filled).join("");
  else if (barLen < filled) bar += "·".repeat(filled - barLen);
  return `${bar}${"·".repeat(Math.max(0, w - filled))}`;
}

function formatRate(n) {
  if (!Number.isFinite(Number(n))) return "-";
  return `${formatTokens(Math.round(Number(n)))}/m`;
}

function compactSpan(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  if (hours < 24) return min > 0 ? `${hours}h${String(min).padStart(2, "0")}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d${String(hours % 24).padStart(2, "0")}h`;
}

function rightPad(str, width) {
  const list = chars(str);
  if (list.length >= width) return clip(str, width);
  return " ".repeat(width - list.length) + list.join("");
}

export function renderGraphScreen({
  agents = [],
  workspaces = [],
  records = {},
  usageByKey = {},
  history = [],
  selected = 0,
  width = 80,
  height = 24,
  now = Date.now(),
  error = null,
  color = undefined,
} = {}) {
  const w = Math.max(10, Number.isFinite(width) ? Math.floor(width) : 80);
  const h = Math.max(1, Number.isFinite(height) ? Math.floor(height) : 24);
  const useColor =
    color !== undefined ? Boolean(color) : process.env.NO_COLOR === undefined;
  const paint = (text, code) =>
    useColor && code ? `${code}${text}${COLORS.reset}` : text;

  const rows = buildWorkerRows({ agents, workspaces, records, usageByKey, now });
  const totals = computeTotals(usageByKey);
  const showCursor = typeof selected === "number" && selected >= 0;
  const sel = showCursor ? Math.min(selected, Math.max(0, rows.length - 1)) : -1;

  // Aggregate component totals across usageByKey
  let totalIn = 0;
  let totalOut = 0;
  let totalRead = 0;
  let totalWrite = 0;
  for (const usage of Object.values(usageByKey ?? {})) {
    if (!usage) continue;
    totalIn += Number(usage.input) || 0;
    totalOut += Number(usage.output) || 0;
    totalRead += Number(usage.cacheRead) || 0;
    totalWrite += Number(usage.cacheWrite) || 0;
  }
  const usageRows = rows.filter((r) => r.usage !== null);
  const totalWorkers = agents.filter(Boolean).length;
  const hasAnyUsage = rows.some((r) => r.usage !== null);
  const hasAnyCost = rows.some(
    (r) => r.usage && typeof r.usage.cost === "number" && Number.isFinite(r.usage.cost)
  );
  const maxTotal = rows.reduce(
    (m, r) => Math.max(m, r.usage ? Number(r.usage.total) || 0 : 0),
    0
  );

  // Header (always first)
  let header = `token usage · generated ${formatClock(now)} · fresh ${formatTokens(totals.fresh)} · cache ${formatTokens(totals.cache)} · cost ${formatCost(totals.cost)}`;
  if (error) {
    const msg = String(error).split("\n")[0];
    header += ` · server error: ${msg}`;
  }

  // Burn section content (computed before height budgeting so we know its size)
  const samples = Array.isArray(history) ? history : [];
  const rates = historyRates(samples);
  const burnLines = [];
  let allRatesZero = true;
  if (samples.length === 0) {
    burnLines.push(paint(clip("collecting usage history...", w), COLORS.idle));
  } else {
    for (const r of rates) {
      if (r.freshRate > 0 || r.cacheRate > 0 || r.outputRate > 0) {
        allRatesZero = false;
        break;
      }
    }
    const renderRateLine = (label, values) => {
      const peak = values.length ? Math.max(...values) : 0;
      const avg = values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
      const prefix = `${label} peak ${formatRate(peak)} │ `;
      const suffix = ` │ avg ${formatRate(avg)}`;
      const available = Math.max(8, w - chars(prefix).length - chars(suffix).length);
      const spark = renderSparkline(values, available);
      return `${prefix}${spark}${suffix}`;
    };
    burnLines.push(clip(renderRateLine("fresh/min", rates.map((r) => r.freshRate)), w));
    burnLines.push(clip(renderRateLine("cache/min", rates.map((r) => r.cacheRate)), w));

    // Axis line
    const firstT = Number(rates[0].t);
    const lastT = Number(rates[rates.length - 1].t);
    const spanMs = historySpan(samples);
    const axisStart = formatClockShort(firstT);
    const axisEnd = formatClockShort(lastT);
    const endWithSpan = `${axisEnd} (${compactSpan(spanMs)})`;
    const tailHint = allRatesZero ? " · no burn in window" : "";
    const sampleHint = ` · ${samples.length} samples`;
    let axisFixed = `${axisStart} `;
    let axisRight = ` ${endWithSpan}${tailHint}${sampleHint}`;
    let ruleLen = w - chars(axisFixed).length - chars(axisRight).length;
    if (ruleLen < 1) {
      axisRight = ` ${endWithSpan}${tailHint}`;
      ruleLen = w - chars(axisFixed).length - chars(axisRight).length;
    }
    if (ruleLen < 1) {
      axisRight = ` ${endWithSpan}`;
      ruleLen = w - chars(axisFixed).length - chars(axisRight).length;
    }
    if (ruleLen < 1) ruleLen = Math.max(0, w - chars(axisFixed).length);
    burnLines.push(clip(`${axisFixed}${"─".repeat(Math.max(0, ruleLen))}${axisRight}`, w));

    const hasOutput = rates.some((r) => r.outputRate > 0);
    if (hasOutput) {
      burnLines.push(clip(renderRateLine("output/min", rates.map((r) => r.outputRate)), w));
    }
  }

  // Detail line content
  let detailRow = null;
  if (sel >= 0 && rows[sel]) detailRow = rows[sel];
  else if (usageRows.length > 0) detailRow = usageRows[0];
  else if (rows.length > 0) detailRow = rows[0];
  let detailText = null;
  if (detailRow) {
    if (detailRow.usage) {
      const u = detailRow.usage;
      const fresh = Number(u.fresh) || 0;
      const cacheRead = Number(u.cacheRead) || 0;
      const cacheWrite = Number(u.cacheWrite) || 0;
      const cache = cacheRead + cacheWrite;
      const freshPct = totals.fresh > 0 ? Math.round((fresh / totals.fresh) * 100) : 0;
      const cachePct = totals.cache > 0 ? Math.round((cache / totals.cache) * 100) : 0;
      const costStr =
        typeof u.cost === "number" && Number.isFinite(u.cost) ? formatCost(u.cost) : "-";
      detailText = `▸ detail ${detailRow.name} · ${u.model || detailRow.agent || "-"} · in ${formatTokens(u.input)} · out ${formatTokens(u.output)} · cache read ${formatTokens(u.cacheRead)} · write ${formatTokens(u.cacheWrite)} · cost ${costStr} · ${freshPct}% fresh · ${cachePct}% cache`;
    } else {
      const reason = detailRow.sessionRef === null ? "no session ref" : "no usage in store";
      detailText = `detail ${detailRow.name} · ${reason}`;
    }
  }

  // Height budget: header(1) always; reserve footer(1) only when h>=3;
  // detail(1), legend(1 if usage), burn up to burnLines.length.
  const footerH = h >= 3 ? 1 : 0;
  // Breakdown is the second header line when height permits.
  const hasScreenBody = h - 1 - footerH;
  const wantBreakdown = hasScreenBody >= 1;
  let remaining = Math.max(0, h - 1 - footerH - (wantBreakdown ? 1 : 0));

  const wantDetail = detailText !== null && remaining >= 1;
  const wantLegend = hasAnyUsage && remaining >= 1;
  // Reserve at least one row for workers when there are rows.
  const needRows = 1;

  // Decide burn/detail/legend/worker split: workers get priority for at least
  // `needRows` (or 1 empty message), then burn (up to 4), then detail, legend,
  // then more worker rows. On small heights drop detail then legend then burn.
  let burnCount = rows.length === 0 ? Math.min(burnLines.length, 3) : Math.min(burnLines.length, 4);
  let detailShown = wantDetail;
  let legendShown = wantLegend;

  // Fixed non-row extras: burn + detail + legend
  const extrasNeed = () => burnCount + (detailShown ? 1 : 0) + (legendShown ? 1 : 0);
  while (remaining < needRows + extrasNeed() && (detailShown || legendShown || burnCount > 0)) {
    if (detailShown) {
      detailShown = false;
    } else if (legendShown) {
      legendShown = false;
    } else if (burnCount > 0) {
      burnCount -= 1;
    }
  }
  const workerBodyH = Math.max(0, remaining - extrasNeed());

  // Layout: cursor(2) glyph(1) sp name(W) sp activity(W) sp workspace(W) sp bar(W) sp fresh(7) sp cache(7) [sp cost(7)] sp model
  const maxLen = (values, cap) => {
    const m = values.reduce((acc, v) => Math.max(acc, chars(v).length), 0);
    return Math.min(m, cap);
  };
  const nameW = Math.min(
    16,
    Math.max(8, maxLen(rows.map((r) => r.name), 16))
  );
  const actW = Math.min(22, Math.max(4, maxLen(rows.map((r) => r.activity), 22)));
  const wsW = Math.min(12, Math.max(3, maxLen(rows.map((r) => r.workspace), 12)));
  const freshW = 7;
  const cacheW = 7;
  const costW = hasAnyCost ? 7 : 0;

  // Fit row columns within total width. Priority: cursor/glyph/name/activity/
  // workspace and numeric columns stay; bar (10..24) is dropped first when the
  // terminal is narrow; model gets remaining width (cap 14) and is dropped at
  // the very end if nothing is left.
  const fixedWithoutModel =
    2 + 1 + 1 + nameW + 1 + actW + 1 + wsW + 1 + freshW + 1 + cacheW +
    (hasAnyCost ? 1 + costW : 0);
  const minBar = 10;
  let barW = 0;
  if (hasAnyUsage) {
    const availableAfterFixed = w - fixedWithoutModel - 1; // one separating space
    if (availableAfterFixed >= minBar) {
      // Model gets up to 14 chars plus a space when room permits; the bar
      // takes the rest, capped at 24 and floored at 10.
      barW = Math.min(24, Math.max(minBar, availableAfterFixed - 1 - 14));
    }
  }
  const barSegmentW = barW > 0 ? 1 + barW : 0;
  let modelW = w - fixedWithoutModel - barSegmentW - 1;
  if (modelW < 0) modelW = 0;
  const modelCapW = Math.min(14, modelW);

  // If even without bar/model the fixed columns overflow, shrink activity and
  // workspace so core columns remain visible, then clip as a final safeguard.
  let effActW = actW;
  let effWsW = wsW;
  const overflow = fixedWithoutModel - w;
  if (overflow > 0) {
    const shrinkAct = Math.min(overflow, Math.max(0, effActW - 4));
    effActW -= shrinkAct;
    const remain = overflow - shrinkAct;
    if (remain > 0) effWsW = Math.max(3, effWsW - remain);
  }
  const actWidth = effActW;
  const wsWidth = effWsW;

  const frag = [];
  frag.push(paint(clip(header, w), COLORS.header));

  // Breakdown line
  if (wantBreakdown) {
    let breakdown;
    if (usageRows.length === 0) {
      breakdown = `fresh ${formatTokens(totalIn)} in + ${formatTokens(totalOut)} out · cache ${formatTokens(totalRead)} read + ${formatTokens(totalWrite)} write · 0/${totalWorkers} workers with usage (agents report no session ref)`;
    } else {
      breakdown = `fresh ${formatTokens(totalIn)} in + ${formatTokens(totalOut)} out · cache ${formatTokens(totalRead)} read + ${formatTokens(totalWrite)} write · ${usageRows.length}/${totalWorkers} workers with usage`;
    }
    frag.push(paint(clip(breakdown, w), COLORS.idle));
  }

  if (legendShown) {
    frag.push(
      paint(
        clip("bar █ input ▓ output ▒ cache read ░ cache write · scale = largest total", w),
        COLORS.idle
      )
    );
  }

  // Worker rows
  if (workerBodyH > 0) {
    if (rows.length === 0) {
      frag.push(
        clip(
          error
            ? "No agents in this Herdr session. (server unreachable)"
            : "No agents in this Herdr session.",
          w
        )
      );
    } else {
      const visibleRows = Math.min(rows.length, Math.max(1, workerBodyH));
      let start = 0;
      if (sel >= 0) {
        if (sel >= visibleRows) start = sel - visibleRows + 1;
        if (start > rows.length - visibleRows) start = Math.max(0, rows.length - visibleRows);
      }
      const end = Math.min(rows.length, start + visibleRows);
      for (let i = start; i < end; i++) {
        const r = rows[i];
        const cursor = showCursor && i === sel ? "▸ " : "  ";
        const glyph = GLYPHS[r.status] ?? GLYPHS.unknown;
        const nameCol = padEnd(clip(r.name, Math.max(1, nameW)), nameW);
        const actCol = padEnd(clip(r.activity, Math.max(1, actWidth)), actWidth);
        const wsCol = padEnd(clip(r.workspace, Math.max(1, wsWidth)), wsWidth);
        let line;
        if (!r.usage) {
          const prefix = `${cursor}${glyph} ${nameCol} ${actCol} ${wsCol} `;
          const reason =
            r.sessionRef === null
              ? "no session ref (agent does not report one)"
              : "no usage found in store";
          line = `${prefix}${reason}`;
        } else {
          const u = r.usage;
          const model = u.model || r.agent || "-";
          const freshStr = formatTokens(u.fresh);
          const cacheStr = formatTokens(
            (Number(u.cacheRead) || 0) + (Number(u.cacheWrite) || 0)
          );
          const costStr =
            typeof u.cost === "number" && Number.isFinite(u.cost)
              ? formatCost(u.cost)
              : "-";
          let seg = `${cursor}${glyph} ${nameCol} ${actCol} ${wsCol}`;
          if (barW > 0) {
            seg += ` ${renderCompositionBar(u, maxTotal, barW)}`;
          }
          seg += ` ${rightPad(freshStr, freshW)} ${rightPad(cacheStr, cacheW)}`;
          if (hasAnyCost) seg += ` ${rightPad(costStr, costW)}`;
          if (modelCapW > 0) seg += ` ${padEnd(clip(model, modelCapW), modelCapW)}`;
          line = seg;
        }
        line = clip(line, w);
        if (showCursor && i === sel) line = paint(line, COLORS.selected);
        else line = paint(line, COLORS[r.status]);
        frag.push(line);
      }
    }
  }

  if (detailShown && detailText) {
    frag.push(paint(clip(detailText, w), COLORS.idle));
  }

  for (let i = 0; i < Math.min(burnCount, burnLines.length); i++) {
    frag.push(burnLines[i]);
  }

  if (footerH > 0) {
    frag.push(
      paint(clip("↑/k up · ↓/j down · enter focus · g workers · q quit", w), COLORS.idle)
    );
  }

  // Final safeguard: total lines never exceed height; every line was already
  // clipped to width before color codes were applied (clipping painted text
  // would corrupt ANSI sequences).
  return frag.slice(0, h).join("\n");
}
