import test from "node:test";
import { stripVTControlCharacters as plain } from "node:util";
import assert from "node:assert/strict";
import {
  clip,
  formatTokens,
  historyRates,
  historySpan,
  renderCompositionBar,
  renderScreen,
  renderGraphScreen,
  renderSparkline,
} from "../src/render.js";

const agents = [
  {
    pane_id: "pane-1",
    terminal_id: "term-1",
    workspace_id: "ws-1",
    agent: "codex",
    agent_status: "working",
    name: "worker-alpha",
    title: "alpha title",
  },
  {
    pane_id: "pane-2",
    terminal_id: "term-2",
    workspace_id: "ws-2",
    agent: "claude",
    agent_status: "blocked",
    name: null,
    terminal_title_stripped: "pending question",
    pane_id: "pane-2",
  },
  {
    pane_id: "pane-3",
    terminal_id: "term-3",
    workspace_id: "ws-1",
    agent: "aider",
    agent_status: "done",
    name: "worker-gamma",
  },
];

const workspaces = [
  { workspace_id: "ws-1", label: "main" },
  { workspace_id: "ws-2", label: "review" },
];

const records = {
  "pane-1|term-1": { key: "pane-1|term-1", status: "working", since: 1000, updates: 2 },
  "pane-2|term-2": { key: "pane-2|term-2", status: "blocked", since: 2000, updates: 1 },
  "pane-3|term-3": { key: "pane-3|term-3", status: "done", since: 3000, updates: 0 },
};

test("renderScreen contains worker name, status counts, and metadata", () => {
  const out = renderScreen({
    agents,
    workspaces,
    records,
    selected: 0,
    width: 100,
    height: 20,
    now: 5000,
    error: null,
    color: false,
  });
  assert.match(out, /WORKER TRACKING +3 workers.*\n■ blocked 1 +● working 1 +✓ done 1/);
  assert.match(out, /worker-alpha/);
  assert.match(out, /pending question/);
  assert.match(out, /worker-gamma/);
  assert.match(out, /codex/);
  assert.match(out, /review/);
  // blocked sorts first
  const blockedIdx = out.indexOf("pending question");
  const workingIdx = out.indexOf("worker-alpha");
  assert.ok(blockedIdx < workingIdx, "blocked row comes before working row");
  // elapsed values present (since elapsed from 1000/2000/3000 to 5000)
  assert.match(out, /\b4s\b/);
  assert.match(out, /\b3s\b/);
  assert.match(out, /\b2s\b/);
  // updates count present
  assert.match(out, /↑2/);
});

test("renderScreen shows empty state", () => {
  const out = renderScreen({
    agents: [],
    workspaces: [],
    records: {},
    selected: 0,
    width: 80,
    height: 10,
    now: 1000,
    color: false,
  });
  assert.match(out, /WORKER TRACKING +0 workers.*\n■ blocked 0 +● working 0 +✓ done 0/);
  assert.match(out, /No agents in this Herdr session\./);
});

test("renderScreen shows server error hint", () => {
  const out = renderScreen({
    agents: [],
    workspaces: [],
    records: {},
    selected: 0,
    width: 100,
    height: 10,
    now: 1000,
    error: "connection refused",
    color: false,
  });
  assert.match(out, /server error: connection refused/);
  assert.match(out, /No agents in this Herdr session\./);
});

test("selected marker follows selection", () => {
  const base = { agents, workspaces, records, width: 100, height: 20, now: 5000, color: false };
  const first = renderScreen({ ...base, selected: 0 });
  const second = renderScreen({ ...base, selected: 1 });
  const third = renderScreen({ ...base, selected: 2 });

  const rowLines = (s) => s.split("\n").filter((l) => /^[▸ ] [■●✓○?]/.test(l));
  const marked = (s) =>
    rowLines(s)
      .map((l, i) => (l.startsWith("▸") ? i : -1))
      .filter((i) => i >= 0);

  assert.deepEqual(marked(first), [0]);
  assert.deepEqual(marked(second), [1]);
  assert.deepEqual(marked(third), [2]);
  // blocked row is sorted first, so selection 0 is "pending question" and 1 is worker-alpha
  assert.match(rowLines(first)[0], /pending question/);
  assert.match(rowLines(second)[1], /worker-alpha/);
  assert.match(rowLines(third)[2], /worker-gamma/);
});

test("selection clamps to available rows", () => {
  const out = renderScreen({
    agents,
    workspaces,
    records,
    selected: 99,
    width: 100,
    height: 20,
    now: 5000,
    color: false,
  });
  const rows = out.split("\n").filter((l) => /^[▸ ] [■●✓○?]/.test(l));
  assert.ok(rows[rows.length - 1].startsWith("▸"));
});

test("width is not exceeded for a long name", () => {
  const longName = "worker-" + "x".repeat(200);
  const longAgents = [
    { ...agents[0], name: longName },
    { ...agents[2], name: longName },
  ];
  for (const width of [40, 80]) {
    const out = renderScreen({
      agents: longAgents,
      workspaces,
      records,
      selected: 0,
      width,
      height: 20,
      now: 5000,
      color: false,
    });
    for (const line of out.split("\n")) {
      assert.ok(
        Array.from(line).length <= width,
        `line exceeds width ${width}: ${JSON.stringify(line)} (${Array.from(line).length})`
      );
    }
  }
});

test("renderScreen honors height", () => {
  const out = renderScreen({
    agents,
    workspaces,
    records,
    selected: 0,
    width: 80,
    height: 2,
    now: 5000,
    color: false,
  });
  assert.equal(out.split("\n").length, 2);
});

test("clip handles narrow widths and unicode safely", () => {
  assert.equal(clip("abcdef", 4), "abc…");
  assert.equal(clip("abc", 5), "abc");
  assert.equal(clip("abc", 1), "…");
  assert.equal(clip("abc", 0), "");
  assert.equal(clip("héllo→world", 6), "héllo…");
});

test("color output wraps with ANSI escapes when color=true", () => {
  const out = renderScreen({
    agents,
    workspaces,
    records,
    selected: 0,
    width: 80,
    height: 20,
    now: 5000,
    color: true,
  });
  if (process.env.NO_COLOR === undefined) assert.match(out, /\x1b\[/);
  else assert.equal(out, plain(out));
});

test("formatTokens formats k/M/B with one decimal", () => {
  assert.equal(formatTokens(0), "0");
  assert.equal(formatTokens(999), "999");
  assert.equal(formatTokens(1000), "1.0k");
  assert.equal(formatTokens(12345), "12.3k");
  assert.equal(formatTokens(1_234_567), "1.2M");
  assert.equal(formatTokens(2_500_000_000), "2.5B");
  assert.equal(formatTokens(null), "-");
  assert.equal(formatTokens(undefined), "-");
  assert.equal(formatTokens(Number.NaN), "-");
});

test("renderSparkline maps values to block levels and fits width", () => {
  assert.equal(renderSparkline([], 10), "");
  const spark = renderSparkline([0, 1, 2, 100], 10);
  assert.equal(Array.from(spark).length, 4);
  assert.equal(Array.from(spark)[0], "▁");
  assert.equal(Array.from(spark)[3], "█");
  assert.match(spark, /^[▁▂▃▄▅▆▇█]+$/);
  // width limits visible samples to the last N
  const limited = renderSparkline([1, 2, 3, 4, 5], 3);
  assert.equal(Array.from(limited).length, 3);
  // all zeros does not divide by zero
  assert.equal(renderSparkline([0, 0, 0], 10), "▁▁▁");
});

test("renderScreen shows activity, usage tokens, and header totals", () => {
  const usageAgents = [
    {
      ...agents[0],
      tokens: { omo_task: "fix login bug" },
    },
    {
      ...agents[1],
      state_labels: { blocked: "needs approval" },
    },
    agents[2],
  ];
  const usageByKey = {
    "pane-1|term-1": {
      input: 2000,
      output: 500,
      cacheRead: 10000,
      cacheWrite: 500,
      fresh: 2500,
      total: 13000,
      model: "gpt-6",
      cost: null,
      source: "codex",
    },
  };
  const out = renderScreen({
    agents: usageAgents,
    workspaces,
    records,
    usageByKey,
    selected: 0,
    width: 120,
    height: 20,
    now: 5000,
    color: false,
  });
  assert.match(out, /^WORKER TRACKING +3 workers +fresh 2\.5k +cache 10\.5k/);
  assert.match(out, /fix login bug/);
  assert.match(out, /needs approval/);
  assert.match(out, /2\.5k/);
  assert.match(out, /g graph/);
  // sorted first row is blocked ("needs approval")
  const lines = out.split("\n").filter((l) => /^[▸ ] [■●✓○?]/.test(l));
  assert.match(lines[0], /needs approval/);
  assert.match(lines[1], /fix login bug/);
});

test("renderScreen truncates long activity and stays within width/height", () => {
  const longActivity = "activity-" + "y".repeat(300);
  const longAgents = [
    { ...agents[0], tokens: { omo_task: longActivity } },
    { ...agents[1], tokens: { task: longActivity } },
  ];
  for (const width of [40, 80]) {
    const out = renderScreen({
      agents: longAgents,
      workspaces,
      records,
      selected: 0,
      width,
      height: 10,
      now: 5000,
      color: false,
    });
    for (const line of out.split("\n")) {
      assert.ok(
        Array.from(line).length <= width,
        `line exceeds width ${width}: ${JSON.stringify(line)} (${Array.from(line).length})`
      );
    }
  }
  const graphOut = renderGraphScreen({
    agents: longAgents,
    workspaces,
    records,
    usageByKey: {},
    history: [],
    selected: 0,
    width: 42,
    height: 8,
    now: 5000,
    color: false,
  });
  for (const line of graphOut.split("\n")) {
    assert.ok(Array.from(line).length <= 42, `graph line exceeds width: ${JSON.stringify(line)}`);
  }
  assert.ok(graphOut.split("\n").length <= 8);
});

test("historyRates converts interval deltas into per-minute rates", () => {
  const rates = historyRates([
    { t: 10000, fresh: 10, output: 5, cache: 100, cost: null },
    { t: 15000, fresh: 20, output: 1, cache: 50, cost: null },
    { t: 20000, fresh: 30, output: 2, cache: 0, cost: null },
  ]);
  assert.equal(rates.length, 3);
  // First sample has no predecessor -> default 5000ms window, x12 per minute.
  assert.equal(rates[0].freshRate, 120);
  assert.equal(rates[0].outputRate, 60);
  assert.equal(rates[0].cacheRate, 1200);
  // 5s samples scale deltas by 12.
  assert.equal(rates[1].freshRate, 240);
  assert.equal(rates[1].outputRate, 12);
  assert.equal(rates[1].cacheRate, 600);
  assert.equal(rates[2].freshRate, 360);
  // t is preserved
  assert.deepEqual(rates.map((r) => r.t), [10000, 15000, 20000]);
});

test("historyRates handles irregular dt and clamps tiny/negative dt", () => {
  const rates = historyRates([
    { t: 1000, fresh: 5, output: 0, cache: 0, cost: null },
    { t: 11000, fresh: 10, output: 4, cache: 20, cost: null }, // 10s -> x6
    { t: 10750, fresh: 3, output: 1, cache: 6, cost: null }, // negative dt -> 5000ms -> x12
    { t: 10900, fresh: 10, output: 0, cache: 0, cost: null }, // 150ms dt -> clamped 1000ms -> x60
  ]);
  assert.equal(rates[1].freshRate, 60);
  assert.equal(rates[1].outputRate, 24);
  assert.equal(rates[1].cacheRate, 120);
  assert.equal(rates[2].freshRate, 36);
  assert.equal(rates[2].outputRate, 12);
  assert.equal(rates[3].freshRate, 600);
  assert.equal(rates[0].freshRate, 60);
});

test("historySpan returns first-to-last span", () => {
  assert.equal(historySpan([]), 0);
  assert.equal(
    historySpan([{ t: 1000 }, { t: 3000 }, { t: 11000 }]),
    10000
  );
});

test("renderCompositionBar stacks exact-width segments scaled by maxTotal", () => {
  const usage = { input: 4000, output: 1000, cacheRead: 2000, cacheWrite: 1000, total: 8000 };
  const full = renderCompositionBar(usage, 8000, 10);
  assert.equal(Array.from(full).length, 10);
  assert.equal(full, "█████▓▒▒▒░"); // 5 input, 1 output, 3 cache read, 1 cache write
  assert.ok(!full.includes("·"));
  // exact char counts
  assert.equal(Array.from(full).filter((c) => c === "█").length, 5);
  assert.equal(Array.from(full).filter((c) => c === "▓").length, 1);
  assert.equal(Array.from(full).filter((c) => c === "▒").length, 3);
  assert.equal(Array.from(full).filter((c) => c === "░").length, 1);

  // Scaling by maxTotal: half the total fills about half the bar.
  const half = renderCompositionBar(usage, 16000, 10);
  assert.equal(Array.from(half).length, 10);
  assert.equal(Array.from(half).filter((c) => c === "·").length, 5);
  assert.ok(half.startsWith("██▓▒░"));

  // Whole bar shorter than width leaves empty dots.
  const small = renderCompositionBar({ input: 5, output: 0, cacheRead: 0, cacheWrite: 0, total: 5 }, 100, 20);
  assert.equal(Array.from(small).length, 20);
  assert.equal(Array.from(small).filter((c) => c === "·").length, 19);
  assert.equal(small[0], "█");

  // Zero usage / invalid inputs.
  assert.equal(renderCompositionBar({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, 100, 12), "·".repeat(12));
  assert.equal(renderCompositionBar(null, 100, 8), "·".repeat(8));
  assert.equal(renderCompositionBar(usage, 0, 8), "·".repeat(8));
  assert.equal(renderCompositionBar(usage, 8000, 0), "");
});

test("renderGraphScreen shows composition, breakdown, legend, detail, burn rates and limits", () => {
  const usageByKey = {
    "pane-1|term-1": {
      input: 4000,
      output: 1000,
      cacheRead: 2000,
      cacheWrite: 0,
      fresh: 5000,
      total: 7000,
      model: "gpt-6",
      cost: 0.42,
      source: "codex",
    },
    "pane-3|term-3": {
      input: 1000,
      output: 0,
      cacheRead: 500,
      cacheWrite: 0,
      fresh: 1000,
      total: 1500,
      model: "claude-x",
      cost: null,
      source: "claude",
    },
  };
  const history = [
    { t: 1000, fresh: 0, output: 0, cache: 10, cost: null },
    { t: 6000, fresh: 200, output: 20, cache: 60000, cost: null },
    { t: 11000, fresh: 1000, output: 100, cache: 2000, cost: null },
  ];
  const graphAgents = [
    { ...agents[0], tokens: { omo_task: "build graph" }, agent_session: { value: "sess-1" } },
    agents[1],
    agents[2],
  ];
  const out = renderGraphScreen({
    agents: graphAgents,
    workspaces,
    records,
    usageByKey,
    history,
    selected: 1,
    width: 120,
    height: 20,
    now: 5000,
    error: null,
    color: false,
  });
  const lines = out.split("\n");
  assert.match(lines[0], /^TOKEN USAGE +3 workers +fresh 6\.0k +cache 2\.5k +cost \$0\.42 +\d\d:\d\d:\d\d/);
  // Breakdown totals across usageByKey.
  assert.match(out, /█ input 5\.0k +▓ output 1\.0k +▒ cache read 2\.5k +░ cache write 0 +2\/3 workers with usage/);
  // Legend
  assert.match(out, /MAX 7\.0k/);
  // Worker rows include workspace and composition segments.
  assert.match(out, /build graph/);
  assert.match(out, /gpt-6/);
  assert.match(out, /main/);
  assert.match(out, /review/);
  assert.match(out, /[█▓▒░]/);
  assert.match(out, /\$0\.42/);
  // Blocked row has no agent_session -> explicit session ref reason.
  assert.match(out, /pending question .*no session ref/);
  // Selected row (index 1 = worker-alpha) has cursor and detail percentages.
  const body = lines.filter((l) => /^[▸ ] [■●✓○?]/.test(l));
  assert.ok(body[1].startsWith("▸"), "selected row has cursor");
  assert.match(out, /Detail +worker-alpha +gpt-6 +cost \$0\.42\nin 4\.0k +out 1\.0k +read 2\.0k +write 0 +83% fresh +80% cache/);
  // Per-minute burn lines with peak/avg and sparklines.
  assert.match(out, /fresh\/min +[▁▂▃▄▅▆▇█]{3} +peak +12\.0k +avg +4\.8k/);
  assert.match(out, /cache\/min +[▁▂▃▄▅▆▇█]{3} +peak +720\.0k +avg +248\.0k/);
  assert.match(out, /output\/min +[▁▂▃▄▅▆▇█]{3} +peak +1\.2k +avg +480/);
  // Axis with clock time, span, sample count.
  assert.match(out, /BURN +10s +\d\d:\d\d +\d\d:\d\d +3 samples/);
  assert.match(out, /g workers/);
  for (const line of lines) {
    assert.ok(Array.from(line).length <= 120, `line exceeds width 120: ${JSON.stringify(line)}`);
  }
  assert.ok(lines.length <= 20);

  // No-session-ref vs usage-not-found row reasons in one graph.
  const mixed = renderGraphScreen({
    agents: [
      { ...agents[0], agent_session: { value: "sess-1" } },
      { ...agents[2], agent_session: { value: "sess-missing" } },
    ],
    workspaces,
    records,
    usageByKey: { "pane-1|term-1": usageByKey["pane-1|term-1"] },
    history: [],
    selected: -1,
    width: 120,
    height: 12,
    now: 5000,
    color: false,
  });
  assert.match(mixed, /no usage found in store/);
  assert.match(mixed, /collecting usage history\.\.\./);

  // All-zero history shows no burn hint.
  const zero = renderGraphScreen({
    agents: [graphAgents[0]],
    workspaces,
    records,
    usageByKey,
    history: [
      { t: 1000, fresh: 0, output: 0, cache: 0, cost: null },
      { t: 6000, fresh: 0, output: 0, cache: 0, cost: null },
    ],
    selected: 0,
    width: 120,
    height: 12,
    now: 5000,
    color: false,
  });
  assert.match(zero, /no burn in window/);
  assert.match(zero, /2 samples/);

  // Empty history message
  const empty = renderGraphScreen({
    agents: [agents[0]],
    workspaces,
    records,
    usageByKey: {},
    history: [],
    selected: 0,
    width: 120,
    height: 10,
    now: 5000,
    color: false,
  });
  assert.match(empty, /collecting usage history\.\.\./);
  assert.match(empty, /0\/1 worker with usage/);
  assert.match(empty, /Detail +worker-alpha +no session ref/);

  // Height limit
  const short = renderGraphScreen({
    agents,
    workspaces,
    records,
    usageByKey,
    history,
    selected: 0,
    width: 80,
    height: 4,
    now: 5000,
    color: false,
  });
  assert.equal(short.split("\n").length, 4);
  for (const line of short.split("\n")) {
    assert.ok(Array.from(line).length <= 80, `short graph line exceeds width: ${JSON.stringify(line)}`);
  }

  // Error suffix
  const errored = renderGraphScreen({
    agents: [],
    workspaces: [],
    records: {},
    usageByKey: {},
    history: [],
    selected: 0,
    width: 100,
    height: 10,
    now: 5000,
    error: "connection refused",
    color: false,
  });
  assert.match(errored, /server error: connection refused/);
  assert.match(errored, /No agents in this Herdr session\. \(server unreachable\)/);
});

test("renderGraphScreen stays within width/height across sizes", () => {
  const usageByKey = {
    "pane-1|term-1": {
      input: 4000,
      output: 1000,
      cacheRead: 2000,
      cacheWrite: 500,
      fresh: 5000,
      total: 7500,
      model: "gpt-6-extremely-long-model-name",
      cost: 0.42,
    },
  };
  const history = [
    { t: 1000, fresh: 100, output: 10, cache: 200, cost: null },
    { t: 6000, fresh: 200, output: 20, cache: 400, cost: null },
  ];
  for (const width of [42, 60, 80, 100, 120]) {
    for (const height of [4, 8, 12, 24]) {
      const out = renderGraphScreen({
        agents: [
          { ...agents[0], tokens: { omo_task: "z".repeat(200) }, agent_session: { value: "s" } },
          agents[2],
        ],
        workspaces,
        records,
        usageByKey,
        history,
        selected: 0,
        width,
        height,
        now: 5000,
        color: false,
      });
      const lines = out.split("\n");
      assert.ok(lines.length <= height, `lines ${lines.length} > height ${height} at width ${width}`);
      for (const line of lines) {
        assert.ok(
          Array.from(line).length <= width,
          `line exceeds width ${width}: ${JSON.stringify(line)} (${Array.from(line).length})`
        );
      }
    }
  }
});

test("clip measures wide glyphs and preserves whole graphemes", () => {
  assert.equal(clip("東京駅", 4), "東…");
  assert.equal(clip("e\u0301abc", 2), "e\u0301…");
  assert.equal(clip("👩‍💻abcd", 3), "👩‍💻…");
  assert.equal(clip("a\nb", 3), "a b");
});

test("both views scroll to selection even with one cell or one line", () => {
  const many = Array.from({ length: 26 }, (_, i) => ({
    ...agents[0], pane_id: String(i), name: "worker-" + String(i).padStart(2, "0"),
  }));
  for (const render of [renderScreen, renderGraphScreen]) {
    for (const width of [1, 9, 80, 110, 150]) {
      for (const height of [1, 2, 4, 7, 11, 24, 40]) {
        const output = plain(render({ agents: many, selected: 25, width, height, color: true }));
        const lines = output.split("\n");
        assert.ok(lines.length <= height);
        assert.ok(lines.every(l => Array.from(l).length <= width));
        const current = lines.filter(l => l.startsWith("▸"));
        assert.equal(current.length, 1);
        if (width >= 80) assert.match(current[0], /worker-25/);
      }
    }
    const status = render({ agents: many, width: 100, selected: -1,
      height: many.length + (render === renderScreen ? 3 : 11), color: false });
    assert.doesNotMatch(status, /▸|quit|\x1b/);
    for (const agent of many) assert.ok(status.includes(agent.name));
  }
});

test("colored segments preserve plain output and long names retain the task id", () => {
  const previous = process.env.NO_COLOR;
  const options = {
    agents: [{ ...agents[0], name: "hpc-herdr-worker-tracking-t-0002" }],
    usageByKey: { "pane-1|term-1": {
      input: 1500, output: 1500, cacheRead: 1500, cacheWrite: 1500,
      total: 6000, fresh: 3000, cost: 12.34, model: "deepseek-v4.1-flash",
    } },
    width: 110, height: 24, history: [{ t: 1000, fresh: 10, cache: 20, output: 5 }],
  };
  try {
    delete process.env.NO_COLOR;
    for (const render of [renderScreen, renderGraphScreen]) {
      const raw = render({ ...options, color: true });
      const text = render({ ...options, color: false });
      assert.equal(plain(raw), text);
      assert.match(raw, /\x1b\[48;5;/);
      assert.match(text, /^▸ .*t-0002/m);
      if (render === renderGraphScreen) {
        assert.match(text, /Detail .*deepseek-v4.1-flash +cost \$12\.34\n.*100% fresh +100% cache/);
        const row = raw.split("\n").find(l => plain(l).startsWith("▸"));
        for (const glyph of "█▓▒░") assert.ok(row.includes(glyph));
        assert.match(row, /█\x1b\[0m\x1b\[[\d;]+m▓/);
        assert.match(raw, /38;5;\d+m█ +\x1b/);
      }
      process.env.NO_COLOR = "1";
      assert.equal(render({ ...options, color: true }), text);
      delete process.env.NO_COLOR;
    }
  } finally {
    if (previous === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previous;
  }
});
