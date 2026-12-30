// Token usage collection from local agent session stores. Pure parsers plus a
// stateful incremental UsageCollector. All I/O is read-only and failure-tolerant.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

function num(value) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Normalize a usage accumulator into the public shape:
 * {input, output, cacheRead, cacheWrite, fresh, total, model, cost, source}.
 * `input` here is the non-cached fresh input; `fresh = input + output`;
 * `total = fresh + cacheRead + cacheWrite`.
 */
export function makeUsage({
  input = 0,
  output = 0,
  cacheRead = 0,
  cacheWrite = 0,
  model = null,
  cost = null,
  source = null,
} = {}) {
  const inp = Math.max(0, num(input));
  const out = Math.max(0, num(output));
  const cr = Math.max(0, num(cacheRead));
  const cw = Math.max(0, num(cacheWrite));
  const fresh = inp + out;
  const total = fresh + cr + cw;
  let parsedCost = null;
  if (cost !== null && cost !== undefined && cost !== "") {
    const c = typeof cost === "number" ? cost : Number(cost);
    if (Number.isFinite(c) && c >= 0) parsedCost = c;
  }
  return {
    input: inp,
    output: out,
    cacheRead: cr,
    cacheWrite: cw,
    fresh,
    total,
    model: typeof model === "string" && model ? model : null,
    cost: parsedCost,
    source: typeof source === "string" && source ? source : null,
  };
}

// ---------------------------------------------------------------------------
// Pure parsers. They accept a full text blob and return the same accumulator
// shape: {input, output, cacheRead, cacheWrite, model, seenIds?, hasDeltas?}.
// ---------------------------------------------------------------------------

function parseJsonLines(text) {
  const out = [];
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // ignore malformed/partial lines
    }
  }
  return out;
}

/**
 * Claude Code transcript: only type=="assistant" entries with message.usage.
 * Duplicate message.id entries repeat identical usage, so dedupe by id.
 */
export function parseClaudeTranscript(text) {
  const acc = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    model: null,
    seenIds: new Set(),
  };
  for (const entry of parseJsonLines(text)) {
    if (!entry || entry.type !== "assistant") continue;
    const message = entry.message;
    if (!message || typeof message !== "object") continue;
    const id = typeof message.id === "string" ? message.id : null;
    if (id) {
      if (acc.seenIds.has(id)) continue;
      acc.seenIds.add(id);
    }
    const usage = message.usage;
    if (!usage || typeof usage !== "object") continue;
    acc.input += num(usage.input_tokens);
    acc.output += num(usage.output_tokens);
    acc.cacheRead += num(usage.cache_read_input_tokens);
    acc.cacheWrite += num(usage.cache_creation_input_tokens);
    if (typeof message.model === "string" && message.model) acc.model = message.model;
  }
  return acc;
}

/**
 * Codex rollout: sum payload.usage deltas from token_usage_record lines.
 * Fallback to the last token_count total_token_usage when no deltas exist.
 */
export function parseCodexTranscript(text) {
  const acc = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    model: null,
    hasDeltas: false,
  };
  let lastTotal = null;
  for (const entry of parseJsonLines(text)) {
    if (!entry || typeof entry !== "object") continue;
    const payload = entry.payload && typeof entry.payload === "object" ? entry.payload : {};
    if (typeof payload.model === "string" && payload.model) acc.model = payload.model;
    if (entry.type === "token_usage_record") {
      const usage = payload.usage;
      if (!usage || typeof usage !== "object") continue;
      const inp = num(usage.input_tokens);
      const cached = num(usage.cached_input_tokens);
      acc.input += Math.max(0, inp - cached);
      acc.cacheRead += cached;
      acc.cacheWrite += num(usage.cache_write_input_tokens);
      acc.output += num(usage.output_tokens);
      acc.hasDeltas = true;
    } else if (
      entry.type === "event_msg" &&
      payload.type === "token_count" &&
      payload.info &&
      payload.info.total_token_usage
    ) {
      lastTotal = payload.info.total_token_usage;
    }
  }
  if (!acc.hasDeltas && lastTotal) {
    const inp = num(lastTotal.input_tokens);
    const cached = num(lastTotal.cached_input_tokens);
    acc.input = Math.max(0, inp - cached);
    acc.cacheRead = cached;
    acc.cacheWrite = num(lastTotal.cache_write_input_tokens);
    acc.output = num(lastTotal.output_tokens);
  }
  return acc;
}

/**
 * pi / omp JSONL: assistant message lines carrying message.usage
 * {input, output, cacheRead, cacheWrite}. Skip stopReason=="error".
 */
export function parsePiTranscript(text) {
  const acc = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    model: null,
  };
  for (const entry of parseJsonLines(text)) {
    if (!entry || entry.type !== "message") continue;
    const message = entry.message;
    if (!message || message.role !== "assistant") continue;
    if (message.stopReason === "error") continue;
    const usage = message.usage;
    if (!usage || typeof usage !== "object") continue;
    acc.input += num(usage.input);
    acc.output += num(usage.output);
    acc.cacheRead += num(usage.cacheRead);
    acc.cacheWrite += num(usage.cacheWrite);
    if (typeof message.model === "string" && message.model) acc.model = message.model;
  }
  return acc;
}

/**
 * Normalize an opencode session row (object or JSON string from sqlite -json).
 * Row columns: model, tokens_input, tokens_output, tokens_cache_read,
 * tokens_cache_write, cost. Returns raw accumulator fields, or null if no row.
 */
export function normalizeOpencodeRow(row) {
  let value = row;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) value = value[0];
  if (!value || typeof value !== "object") return null;
  let model = null;
  if (typeof value.model === "string" && value.model) {
    try {
      const parsed = JSON.parse(value.model);
      model = parsed?.id ?? parsed?.modelID ?? null;
      if (model !== null && typeof model !== "string") model = String(model);
    } catch {
      model = value.model;
    }
  } else if (value.model && typeof value.model === "object") {
    model = value.model.id ?? value.model.modelID ?? null;
  }
  let cost = null;
  if (value.cost !== null && value.cost !== undefined && value.cost !== "") {
    const c = Number(value.cost);
    if (Number.isFinite(c) && c >= 0) cost = c;
  }
  return {
    input: num(value.tokens_input),
    output: num(value.tokens_output),
    cacheRead: num(value.tokens_cache_read),
    cacheWrite: num(value.tokens_cache_write),
    model,
    cost,
  };
}

// ---------------------------------------------------------------------------
// Incremental file tracking shared by claude/codex/pi/omp.
// ---------------------------------------------------------------------------

function newCursorState(parser) {
  return {
    offset: 0,
    partial: "",
    size: 0,
    mtimeMs: 0,
    parser,
    acc: parser.empty(),
  };
}

function readAppended(filePath, state) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return state;
  }
  if (!stat.isFile()) return state;
  // Reset if the file was truncated/replaced or content changed underneath us.
  if (stat.size < state.offset || stat.mtimeMs < state.mtimeMs) {
    state.offset = 0;
    state.partial = "";
    state.acc = state.parser.empty();
  }
  state.size = stat.size;
  state.mtimeMs = stat.mtimeMs;
  if (stat.size <= state.offset) return state;
  let chunk = "";
  try {
    const length = stat.size - state.offset;
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(length);
      const read = fs.readSync(fd, buf, 0, length, state.offset);
      chunk = buf.subarray(0, read).toString("utf8");
      state.offset += read;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return state;
  }
  const combined = state.partial + chunk;
  const lastNewline = combined.lastIndexOf("\n");
  if (lastNewline === -1) {
    state.partial = combined;
    return state;
  }
  const complete = combined.slice(0, lastNewline + 1);
  state.partial = combined.slice(lastNewline + 1);
  state.parser.feed(state.acc, complete);
  return state;
}

function cursorUsage(state, source) {
  const acc = state.acc;
  return makeUsage({
    input: acc.input,
    output: acc.output,
    cacheRead: acc.cacheRead,
    cacheWrite: acc.cacheWrite,
    model: acc.model,
    cost: null,
    source,
  });
}

function finalizeClippedLine(state) {
  // Used by tests/edge cases: parse any trailing partial line without newline.
  if (state.partial) {
    state.parser.feed(state.acc, state.partial);
    state.partial = "";
  }
}

const CLAUDE_PARSER = {
  empty: () => ({
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    model: null,
    seenIds: new Set(),
  }),
  feed(acc, text) {
    for (const entry of parseJsonLines(text)) {
      if (!entry || entry.type !== "assistant") continue;
      const message = entry.message;
      if (!message || typeof message !== "object") continue;
      const id = typeof message.id === "string" ? message.id : null;
      if (id) {
        if (acc.seenIds.has(id)) continue;
        acc.seenIds.add(id);
      }
      const usage = message.usage;
      if (!usage || typeof usage !== "object") continue;
      acc.input += num(usage.input_tokens);
      acc.output += num(usage.output_tokens);
      acc.cacheRead += num(usage.cache_read_input_tokens);
      acc.cacheWrite += num(usage.cache_creation_input_tokens);
      if (typeof message.model === "string" && message.model) acc.model = message.model;
    }
  },
};

const CODEX_PARSER = {
  empty: () => ({
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    model: null,
    hasDeltas: false,
    lastTotal: null,
  }),
  feed(acc, text) {
    for (const entry of parseJsonLines(text)) {
      if (!entry || typeof entry !== "object") continue;
      const payload = entry.payload && typeof entry.payload === "object" ? entry.payload : {};
      if (typeof payload.model === "string" && payload.model) acc.model = payload.model;
      if (entry.type === "token_usage_record") {
        const usage = payload.usage;
        if (!usage || typeof usage !== "object") continue;
        const inp = num(usage.input_tokens);
        const cached = num(usage.cached_input_tokens);
        acc.input += Math.max(0, inp - cached);
        acc.cacheRead += cached;
        acc.cacheWrite += num(usage.cache_write_input_tokens);
        acc.output += num(usage.output_tokens);
        acc.hasDeltas = true;
      } else if (
        entry.type === "event_msg" &&
        payload.type === "token_count" &&
        payload.info &&
        payload.info.total_token_usage
      ) {
        acc.lastTotal = payload.info.total_token_usage;
      }
    }
  },
};

function codexUsage(acc, source) {
  if (!acc.hasDeltas && acc.lastTotal) {
    const inp = num(acc.lastTotal.input_tokens);
    const cached = num(acc.lastTotal.cached_input_tokens);
    return makeUsage({
      input: Math.max(0, inp - cached),
      output: num(acc.lastTotal.output_tokens),
      cacheRead: cached,
      cacheWrite: num(acc.lastTotal.cache_write_input_tokens),
      model: acc.model,
      cost: null,
      source,
    });
  }
  return cursorUsage({ acc }, source);
}

const PI_PARSER = {
  empty: () => ({
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    model: null,
  }),
  feed(acc, text) {
    for (const entry of parseJsonLines(text)) {
      if (!entry || entry.type !== "message") continue;
      const message = entry.message;
      if (!message || message.role !== "assistant") continue;
      if (message.stopReason === "error") continue;
      const usage = message.usage;
      if (!usage || typeof usage !== "object") continue;
      acc.input += num(usage.input);
      acc.output += num(usage.output);
      acc.cacheRead += num(usage.cacheRead);
      acc.cacheWrite += num(usage.cacheWrite);
      if (typeof message.model === "string" && message.model) acc.model = message.model;
    }
  },
};

// ---------------------------------------------------------------------------
// Lazy file index: basename-without-extension -> absolute path.
// ---------------------------------------------------------------------------

function buildIndex(root, suffixStrip = true) {
  const map = new Map();
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const base = suffixStrip ? entry.name.replace(/\.jsonl$/, "") : entry.name;
        // Prefer exact basename matches; suffix ids (e.g. rollout-*-<id>.jsonl)
        // are also registered by their trailing segment after the last '-'.
        map.set(entry.name, full);
        map.set(base, full);
        if (stripPrefixKey(base)) map.set(stripPrefixKey(base), full);
      }
    }
  }
  return map;
}

// Codex files are named rollout-<timestamp>-<uuid>.jsonl; the session id is the
// trailing 36-char uuid. pi/omp files are <timestamp>_<uuid>.jsonl.
function stripPrefixKey(base) {
  const m = String(base).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return m ? m[1] : null;
}

function findInIndex(root, id, cacheRoot) {
  if (!id) return null;
  if (!cacheRoot.map) cacheRoot.map = buildIndex(root);
  let hit = cacheRoot.map.get(id) ?? cacheRoot.map.get(`${id}.jsonl`);
  if (hit && fs.existsSync(hit)) return hit;
  // Rebuild once on miss (new sessions appear over time).
  cacheRoot.map = buildIndex(root);
  hit = cacheRoot.map.get(id) ?? cacheRoot.map.get(`${id}.jsonl`);
  if (hit && fs.existsSync(hit)) return hit;
  return null;
}

// ---------------------------------------------------------------------------
// sqlite helpers (opencode / hermes)
// ---------------------------------------------------------------------------

function runSqliteJson(sqlite3Bin, dbPath, sql) {
  try {
    const out = execFileSync(
      sqlite3Bin,
      ["-readonly", "-json", dbPath, sql],
      { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }
    );
    const text = (out ?? "").trim();
    if (!text) return [];
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return null;
  }
}

function safeId(value) {
  return typeof value === "string" && /^[A-Za-z0-9._:-]+$/.test(value) ? value : null;
}

function normalizeHermesRow(row) {
  let value = row;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) value = value[0];
  if (!value || typeof value !== "object") return null;
  return {
    input: num(value.input_tokens),
    output: num(value.output_tokens),
    cacheRead: num(value.cache_read_tokens),
    cacheWrite: num(value.cache_write_tokens),
    model: typeof value.model === "string" && value.model ? value.model : null,
    cost: null,
  };
}

// ---------------------------------------------------------------------------
// UsageCollector
// ---------------------------------------------------------------------------

export class UsageCollector {
  constructor(options = {}) {
    this.homeDir = options.homeDir ?? os.homedir();
    this.sqlite3Bin = options.sqlite3Bin ?? "sqlite3";
    this.fileStates = new Map(); // filePath -> cursor state
    this.sessionCache = new Map(); // source:value -> {at, usage}
    this.sqliteCacheMs = options.sqliteCacheMs ?? 2000;
    this.roots = {
      claude: path.join(this.homeDir, ".claude", "projects"),
      codex: path.join(this.homeDir, ".codex", "sessions"),
      pi: path.join(this.homeDir, ".pi", "agent", "sessions"),
      omp: path.join(this.homeDir, ".omp", "agent", "sessions"),
    };
    this.indexes = {
      claude: {},
      codex: {},
      pi: {},
      omp: {},
    };
    this.hermesDbs = null;
    // Source registry: each entry resolves agent_session -> usage|null.
    this.sources = {
      claude: (session) => this.collectJsonlSource("claude", session, {
        parser: CLAUDE_PARSER,
        usage: (state) => cursorUsage(state, "claude"),
      }),
      codex: (session) => this.collectJsonlSource("codex", session, {
        parser: CODEX_PARSER,
        usage: (state) => codexUsage(state.acc, "codex"),
      }),
      pi: (session) => this.collectJsonlSource("pi", session, {
        parser: PI_PARSER,
        usage: (state) => cursorUsage(state, "pi"),
      }),
      omp: (session) => this.collectJsonlSource("omp", session, {
        parser: PI_PARSER,
        usage: (state) => cursorUsage(state, "omp"),
      }),
      opencode: (session) => this.collectOpencode(session),
      hermes: (session) => this.collectHermes(session),
    };
  }

  resolveJsonlPath(kind, session) {
    if (!session || typeof session !== "object") return null;
    const value = typeof session.value === "string" ? session.value : null;
    if (!value) return null;
    if (session.kind === "path") {
      // Explicit path: only accept it as-is (callers report a real transcript path).
      return value;
    }
    if (session.kind === "id") {
      const root = this.roots[kind];
      if (!root) return null;
      return findInIndex(root, value, this.indexes[kind]);
    }
    return null;
  }

  collectJsonlSource(kind, session, { parser, usage }) {
    const filePath = this.resolveJsonlPath(kind, session);
    if (!filePath) return null;
    try {
      if (!fs.statSync(filePath).isFile()) return null;
    } catch {
      return null;
    }
    let state = this.fileStates.get(filePath);
    if (!state || state.parser !== parser) {
      state = { ...newCursorState(parser), parser };
      this.fileStates.set(filePath, state);
    }
    readAppended(filePath, state);
    // A file may not end in a newline yet; parse only complete lines so an
    // incremental read never double counts. Usage reflects complete lines.
    return usage(state);
  }

  collectOpencode(session) {
    if (!session || session.kind !== "id") return null;
    const id = safeId(session.value);
    if (!id) return null;
    const cacheKey = `opencode:${id}`;
    const cached = this.sessionCache.get(cacheKey);
    const now = Date.now();
    if (cached && now - cached.at < this.sqliteCacheMs) return cached.usage;
    const dbPath = path.join(this.homeDir, ".local", "share", "opencode", "opencode.db");
    let rows = runSqliteJson(
      this.sqlite3Bin,
      dbPath,
      `with recursive tree(id) as (select id from session_v2 where id='${id}' union all select s.id from session_v2 s join tree t on s.parent_id = t.id) select max(model) as model,sum(tokens_input) as tokens_input,sum(tokens_output) as tokens_output,sum(tokens_cache_read) as tokens_cache_read,sum(tokens_cache_write) as tokens_cache_write,sum(cost) as cost from session_v2 where id in (select id from tree)`
    );
    if (!rows || rows.length === 0 || rows[0]?.tokens_input === null) {
      // Older OpenCode stores use the session table without child sessions.
      rows = runSqliteJson(
        this.sqlite3Bin,
        dbPath,
        `select model,tokens_input,tokens_output,tokens_cache_read,tokens_cache_write,cost from session where id='${id}'`
      );
    }
    let usage = null;
    if (rows && rows.length > 0) {
      const raw = normalizeOpencodeRow(rows[0]);
      if (raw) usage = makeUsage({ ...raw, source: "opencode" });
    }
    this.sessionCache.set(cacheKey, { at: now, usage });
    return usage;
  }

  discoverHermesDbs() {
    if (this.hermesDbs) return this.hermesDbs;
    const dbs = [];
    const profilesDir = path.join(this.homeDir, ".hermes", "profiles");
    try {
      for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const db = path.join(profilesDir, entry.name, "state.db");
        if (fs.existsSync(db)) dbs.push(db);
      }
    } catch {
      // no profiles dir
    }
    const rootDb = path.join(this.homeDir, ".hermes", "state.db");
    if (fs.existsSync(rootDb)) dbs.push(rootDb);
    this.hermesDbs = dbs;
    return dbs;
  }

  collectHermes(session) {
    if (!session || session.kind !== "id") return null;
    const id = safeId(session.value);
    if (!id) return null;
    const cacheKey = `hermes:${id}`;
    const cached = this.sessionCache.get(cacheKey);
    const now = Date.now();
    if (cached && now - cached.at < this.sqliteCacheMs) return cached.usage;
    let usage = null;
    for (const db of this.discoverHermesDbs()) {
      const rows = runSqliteJson(
        this.sqlite3Bin,
        db,
        `select model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens from sessions where id='${id}'`
      );
      if (rows && rows.length > 0) {
        const raw = normalizeHermesRow(rows[0]);
        if (raw) usage = makeUsage({ ...raw, source: "hermes" });
        break;
      }
    }
    this.sessionCache.set(cacheKey, { at: now, usage });
    return usage;
  }

  /**
   * Collect usage for one agent_session. Dispatches through the source
   * registry keyed by agent kind. Never throws; returns null when unavailable.
   */
  collect(agentSession) {
    try {
      if (!agentSession || typeof agentSession !== "object") return null;
      const kind = typeof agentSession.agent === "string" ? agentSession.agent.toLowerCase() : "";
      const handler = this.sources[kind];
      if (!handler) return null;
      const usage = handler(agentSession);
      return usage ?? null;
    } catch {
      return null;
    }
  }
}

export { finalizeClippedLine };
