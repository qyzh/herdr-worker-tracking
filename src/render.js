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

const colors = {
  blocked: 210, working: 221, done: 115, idle: 145, unknown: 145,
  muted: 246, secondary: 250, rule: 239, title: 159, strong: 255,
  input: 81, output: 215, cacheRead: 141, cacheWrite: 218, cost: 115,
};

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

function clean(value) {
  return String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

// Keep combining marks and emoji sequences together. Ambiguous widths use
// the usual single-cell terminal convention.
function cellSize(g) {
  if (/^[\p{Mark}\p{Cf}]+$/u.test(g)) return 0;
  if (/[\p{Emoji_Presentation}\uFE0F]/u.test(g)) return 2;
  return /^[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1b000}-\u{1b2ff}\u{20000}-\u{3fffd}]/u.test(g) ? 2 : 1;
}

function cells(value) {
  const s = clean(value);
  if (/^[ -~]*$/.test(s)) return s.length;
  let width = 0;
  for (const { segment } of segmenter.segment(s)) width += cellSize(segment);
  return width;
}

export function clip(value, width) {
  if (width <= 0) return "";
  const s = clean(value);
  if (cells(s) <= width) return s;
  let result = "";
  for (const { segment } of segmenter.segment(s)) {
    width -= cellSize(segment);
    if (width < 1) break;
    result += segment;
  }
  return result + "…";
}

function field(value, width, right = false) {
  const text = clip(value, width);
  const pad = " ".repeat(Math.max(0, width - cells(text)));
  return right ? pad + text : text + pad;
}

// Preserve distinguishing task numbers at the end of long worker names.
function workerName(name, width) {
  const s = clean(name);
  if (cells(s) <= width || width < 10) return field(s, width);
  const suffix = Array.from(segmenter.segment(s), g => g.segment).slice(-Math.min(6, Math.floor(width / 3))).join("");
  return field(clip(s, width - cells(suffix)) + suffix, width);
}

// Fit plain spans before emitting SGR. Each span restores the selected
// background, including the spaces between columns.
function lineWriter(width, color) {
  const enabled = (color === undefined || Boolean(color)) && process.env.NO_COLOR === undefined;
  return (parts, active = false) => {
    let left = width;
    let result = "";
    for (const part of parts) {
      if (left <= 0) break;
      if (left === 1 && active && !result) return "▸";
      const [value, tone, bold] = Array.isArray(part) ? part : [part];
      const text = clip(value, left);
      const size = cells(text);
      const style = [active && "48;5;236", bold && "1", tone && "38;5;" + colors[tone]]
        .filter(Boolean).join(";");
      result += enabled && style ? "\x1b[" + style + "m" + text + "\x1b[0m" : text;
      left -= size;
    }
    return result;
  };
}

function normalizeStatus(raw) {
  return STATUSES.includes(raw) ? raw : "unknown";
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
  const barLen = Array.from(bar).length;
  if (barLen > filled) bar = Array.from(bar).slice(0, filled).join("");
  else if (barLen < filled) bar += "·".repeat(filled - barLen);
  return `${bar}${"·".repeat(Math.max(0, w - filled))}`;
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

const components = Object.keys(COMPOSITION_CHARS);
const labels = ["input", "output", "cache read", "cache write"];
const cache = u => (Number(u.cacheRead) || 0) + (Number(u.cacheWrite) || 0);
const reason = row => row.sessionRef === null ? "no session ref" : "no usage found in store";

function summary(graph, rows, totals, now, w, line, usageByKey) {
  const title = graph ? "TOKEN USAGE" : "WORKER TRACKING";
  const first = [[title, "title", true], ["   " + rows.length + (rows.length === 1 ? " worker" : " workers"), "secondary"]];
  if (graph || totals.count || totals.fresh || totals.cache || rows.some(r => r.usage)) {
    first.push("   fresh ", [formatTokens(totals.fresh), "input", true],
      "   cache ", [formatTokens(totals.cache), "cacheRead", true],
      "   cost ", [formatCost(totals.cost), "cost", true]);
  }
  const clock = formatClock(now);
  const gap = w - cells(clock) - first.reduce((n, v) => n + cells(Array.isArray(v) ? v[0] : v), 0);
  if (gap >= 2) first.push([" ".repeat(gap) + clock, "muted"]);
  if (!graph) {
    const counts = countStatuses(rows.map(r => ({ agent_status: r.status })));
    return [line(first), line(Object.keys(GLYPHS).flatMap(status => [
      [GLYPHS[status] + " " + status + " " + counts[status], status], "   ",
    ]))];
  }
  const used = rows.filter(r => r.usage);
  const usages = Object.values(usageByKey ?? {});
  const breakdown = components.flatMap((key, i) => {
    const amount = usages.reduce((n, u) => n + (Number(u?.[key]) || 0), 0);
    const label = w < 100 ? ["in", "out", "read", "write"][i] : labels[i];
    return [[COMPOSITION_CHARS[key] + " " + label + " " + formatTokens(amount), key], "   "];
  });
  breakdown.push([used.length + "/" + rows.length + (w < 100 ? " tracked" : rows.length === 1 ? " worker with usage" : " workers with usage"), "muted"]);
  return [line(first), line(breakdown)];
}

function table(rows, graph, w, line) {
  const gap = " ".repeat(w >= (graph ? 120 : 95) ? 2 : 1);
  const status = !graph && w >= 95;
  const prefix = status ? 13 : 4;
  const maxTotal = rows.reduce((m, r) => Math.max(m, Number(r.usage?.total) || 0), 0);
  const widest = (get, min, max) => Math.min(max, rows.reduce((n, r) => Math.max(n, cells(get(r))), min));
  const agent = graph ? 0 : widest(r => r.agent, 5, 10);
  const ws = widest(r => r.workspace, 5, w >= 110 ? 14 : 9);
  const elapsed = graph ? 0 : widest(r => r.elapsed, 5, 9);
  const updates = graph ? 0 : widest(r => "↑" + r.updates, 3, 7);
  const fresh = widest(r => formatTokens(r.usage?.fresh), 6, 9);
  const cached = graph ? widest(r => r.usage && formatTokens(cache(r.usage)), 6, 9) : 0;
  const cost = graph ? widest(r => formatCost(r.usage?.cost), 6, 12) : 0;
  const model = graph && w >= 94 ? widest(r => r.usage?.model || r.agent, 8, w >= 130 ? 22 : 14) : 0;
  const fixed = [agent, ws, elapsed, updates, fresh, cached, cost, model]
    .reduce((n, size) => n + (size ? size + gap.length : 0), prefix);
  const free = w - fixed - gap.length * (graph ? 2 : 1);
  const bar = graph ? Math.max(8, Math.floor(free * 0.32)) : 0;
  const name = Math.max(8, Math.min(widest(r => r.name, 14, 44),
    Math.round((free - bar) * (graph ? 0.55 : 0.60))));
  const activity = Math.max(4, free - bar - name);

  return (r, active = false) => {
    const spans = r ? [[active ? "▸ " : "  ", "title", true],
      [field(GLYPHS[r.status] + (status ? " " + r.status : ""), prefix - 2), r.status, true]]
      : [[field(status ? "  STATUS" : "", prefix), "muted"]];
    spans.push([r ? workerName(r.name, name) : field("WORKER", name), r ? "strong" : "muted", !!r]);
    function column(label, value, size, tone, right = false) {
      if (size) spans.push(gap, [field(r ? value : label, size, right), r ? tone : "muted", !!r && tone === "input"]);
    }
    column("AGENT", r?.agent, agent, "secondary");
    column("ACTIVITY", r?.activity, activity);
    column(ws >= 9 ? "WORKSPACE" : "SPACE", r?.workspace, ws, "secondary");
    column("SINCE", r?.elapsed, elapsed, "secondary", true);
    const u = r?.usage;
    if (graph && r && !u) {
      spans.push(gap, [reason(r), "muted"]);
    } else {
      if (graph && r) {
        spans.push(gap);
        const meter = renderCompositionBar(u, maxTotal, bar);
        for (const run of meter.match(/(.)\1*/gu)) {
          spans.push([run, components.find(k => COMPOSITION_CHARS[k] === run[0]) || "rule"]);
        }
      } else if (graph) {
        column(bar >= 12 ? "MAX " + formatTokens(maxTotal) : "VS MAX", "", bar);
      }
      column("FRESH", formatTokens(u?.fresh), fresh, "input", true);
      column("CACHE", u && formatTokens(cache(u)), cached, "cacheRead", true);
      column("COST", formatCost(u?.cost), cost, "cost", true);
      column("MODEL", u?.model || r?.agent, model, "secondary");
      column("Δ", "↑" + r?.updates, updates, "muted", true);
    }
    return line(spans, active);
  };
}

function details(row, totals, w, line) {
  if (!row) return [];
  const u = row.usage;
  const title = ["Detail  ", "title", true];
  if (!u) return [line([title, workerName(row.name, Math.min(36, Math.max(8, w - 34))), "  ", reason(row)])];
  const share = (v, total) => (total ? Math.round(v * 100 / total) : 0) + "%";
  const cost = "cost " + formatCost(u.cost);
  const model = u.model || row.agent;
  const available = Math.max(12, w - 12 - cells(cost));
  const nameW = Math.min(cells(row.name), Math.max(Math.floor(available / 2), available - cells(model)));
  return [
    line([title, [workerName(row.name, nameW), "strong", true], "  ",
      [field(model, available - nameW), "secondary"], "  ", [cost, "cost", true]]),
    line([...components.flatMap((key, i) => [
      [["in", "out", "read", "write"][i] + " " + formatTokens(u[key]), key], "  ",
    ]), [share(u.fresh, totals.fresh) + " fresh", "input"], "  ",
      [share(cache(u), totals.cache) + " cache", "cacheRead"]]),
  ];
}

function burnHistory(history, w, line) {
  const rates = historyRates(history);
  if (!rates.length) return [line([["collecting usage history...", "muted"]])];
  const result = [];
  const size = Math.max(1, w - 40);
  const series = [["fresh", "input"], ["cache", "cacheRead"], ["output", "output"]];
  for (const [key, tone] of series) {
    const values = rates.map(r => r[key + "Rate"]);
    const peak = Math.max(...values);
    const avg = values.reduce((a, b) => a + b, 0) / values.length;
    // Retain spikes when the window contains more samples than columns.
    const buckets = Array(Math.min(size, values.length)).fill(0);
    values.forEach((v, i) => {
      const bucket = Math.floor(i * buckets.length / values.length);
      buckets[bucket] = Math.max(buckets[bucket], v);
    });
    const spark = renderSparkline(buckets, size);
    result.push(line([[field(key + "/min", 12), tone], [field(spark, size), tone],
      ["  peak ", "muted"], [field(formatTokens(peak), 8, true), tone, true],
      ["  avg ", "muted"], field(formatTokens(avg), 7, true)]));
  }
  const start = formatClockShort(rates[0].t);
  const end = formatClockShort(rates.at(-1).t);
  const quiet = rates.every(r => !r.freshRate && !r.cacheRate && !r.outputRate);
  const hint = rates.length + " samples" + (quiet ? "  no burn in window" : "");
  const axisWidth = Math.max(12, Math.min(size, w - 14 - hint.length));
  const axis = start + " ".repeat(Math.max(2, Math.min(rates.length, axisWidth) - 10)) + end;
  result.push(line([["BURN  " + field(compactSpan(historySpan(history)), 6) +
    field(axis, axisWidth) + "  " + hint, "muted"]]));
  return result;
}

function screen({
  agents = [], workspaces, records, usageByKey = {}, totals,
  history, selected = 0, width = 80, height = 24, now = Date.now(), error, color,
}, graph) {
  const w = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 80;
  const h = Number.isFinite(height) ? Math.max(0, Math.floor(height)) : 24;
  if (!w || !h) return "";
  const line = lineWriter(w, color);
  const rows = buildWorkerRows({ agents, workspaces, records, usageByKey, now });
  const sel = typeof selected === "number" && selected >= 0
    ? Math.min(Math.floor(selected), rows.length - 1) : -1;
  const renderRow = table(rows, graph, w, line);
  totals ??= computeTotals(usageByKey);
  const head = summary(graph, rows, totals, now, w, line, usageByKey);
  if (error) head.unshift(line([["server error: " + String(error).split("\n")[0], "blocked", true]]));
  const detail = graph ? details(rows[sel] ?? rows.find(r => r.usage) ?? rows[0], totals, w, line) : [];
  const burn = graph ? burnHistory(history, w, line) : [];
  const footer = line([["↑/k ↓/j", "title"], " move   ", ["enter", "title"], " focus   ",
    ["g", "title"], graph ? " workers   " : " graph   ", ["r", "title"], " refresh   ", ["q", "title"], " quit"]);
  // Reserve the selected worker first. One-shot output has no navigation.
  let space = h - 1;
  function reserve(lines) {
    if (lines.length > space) return [];
    space -= lines.length;
    return lines;
  }
  const top = reserve(head.slice(0, space));
  const columns = rows.length && space ? reserve([renderRow(null)]) : [];
  const navigation = selected >= 0 && selected !== null ? reserve([footer]) : [];
  const sections = [reserve(detail), reserve(burn), navigation].filter(group => group.length);
  // Spend spare lines on spacing only after all workers fit.
  let extra = space + 1 - Math.max(1, rows.length);
  if (columns.length && extra > 0) {
    top.push("");
    extra--;
  }
  top.push(...columns);
  const bottom = [];
  for (const group of sections) {
    if (extra > 0) {
      bottom.push("");
      extra--;
    }
    bottom.push(...group);
  }
  const count = h - top.length - bottom.length;
  const start = Math.max(0, sel - count + 1);
  const body = rows.slice(start, start + count).map((r, i) => renderRow(r, start + i === sel));
  if (!rows.length) body.push(clip("No agents in this Herdr session." + (error ? " (server unreachable)" : ""), w));
  return [...top, ...body, ...bottom].join("\n");
}

export function renderScreen(options = {}) {
  return screen(options, false);
}

export function renderGraphScreen(options = {}) {
  return screen(options, true);
}
