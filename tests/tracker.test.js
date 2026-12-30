import test from "node:test";
import assert from "node:assert/strict";
import {
  formatElapsed,
  reduce,
  sortWorkers,
  workerKey,
} from "../src/tracker.js";

function agent(overrides = {}) {
  return {
    pane_id: "pane-1",
    terminal_id: "term-1",
    workspace_id: "ws-1",
    agent: "codex",
    agent_status: "working",
    name: "worker-a",
    display_agent: "codex",
    title: "worker-a title",
    cwd: "/tmp",
    focused: false,
    tokens: 0,
    state_change_seq: 1,
    ...overrides,
  };
}

test("new agent creates record with since/first_seen=now and 0 updates", () => {
  const now = 1000;
  const next = reduce({}, [agent()], now);
  const key = "pane-1|term-1";
  assert.deepEqual(next[key], {
    key,
    pane_id: "pane-1",
    terminal_id: "term-1",
    name: "worker-a",
    agent: "codex",
    workspace_id: "ws-1",
    status: "working",
    since: 1000,
    first_seen: 1000,
    updates: 0,
    last_seen: 1000,
  });
});

test("workerKey combines pane_id and terminal_id", () => {
  assert.equal(workerKey(agent()), "pane-1|term-1");
});

test("status change updates status, since, updates", () => {
  const first = reduce({}, [agent()], 1000);
  const second = reduce(first, [agent({ agent_status: "blocked" })], 2000);
  const rec = second["pane-1|term-1"];
  assert.equal(rec.status, "blocked");
  assert.equal(rec.since, 2000);
  assert.equal(rec.first_seen, 1000);
  assert.equal(rec.updates, 1);
  assert.equal(rec.last_seen, 2000);

  const third = reduce(second, [agent({ agent_status: "done" })], 3500);
  const rec3 = third["pane-1|term-1"];
  assert.equal(rec3.status, "done");
  assert.equal(rec3.since, 3500);
  assert.equal(rec3.updates, 2);
});

test("unchanged poll keeps since and updates, refreshes last_seen", () => {
  const first = reduce({}, [agent()], 1000);
  const second = reduce(first, [agent()], 2500);
  const rec = second["pane-1|term-1"];
  assert.equal(rec.since, 1000);
  assert.equal(rec.updates, 0);
  assert.equal(rec.first_seen, 1000);
  assert.equal(rec.last_seen, 2500);
});

test("agent metadata refreshed on every poll", () => {
  const first = reduce({}, [agent()], 1000);
  const second = reduce(
    first,
    [
      agent({
        name: "renamed-worker",
        agent: "claude",
        workspace_id: "ws-2",
        title: "new-title",
      }),
    ],
    2000
  );
  const rec = second["pane-1|term-1"];
  assert.equal(rec.name, "renamed-worker");
  assert.equal(rec.agent, "claude");
  assert.equal(rec.workspace_id, "ws-2");
  assert.equal(rec.updates, 0);
  // Same pane_id with new terminal_id is a different worker lifetime
  const third = reduce(second, [agent({ terminal_id: "term-2" })], 3000);
  assert.deepEqual(Object.keys(third).sort(), ["pane-1|term-2"]);
});

test("absent agent is pruned", () => {
  const first = reduce(
    {},
    [agent(), agent({ pane_id: "pane-2", terminal_id: "term-2", name: "worker-b" })],
    1000
  );
  assert.equal(Object.keys(first).length, 2);
  const second = reduce(first, [agent()], 2000);
  assert.deepEqual(Object.keys(second), ["pane-1|term-1"]);
});

test("input records are not mutated", () => {
  const first = reduce({}, [agent()], 1000);
  const snapshot = JSON.stringify(first);
  const second = reduce(first, [agent({ agent_status: "done" })], 5000);
  assert.equal(JSON.stringify(first), snapshot);
  assert.equal(first["pane-1|term-1"].status, "working");
  assert.equal(second["pane-1|term-1"].status, "done");
  assert.notEqual(first, second);
});

test("unknown statuses normalize to unknown", () => {
  const next = reduce({}, [agent({ agent_status: "weird" })], 1000);
  assert.equal(next["pane-1|term-1"].status, "unknown");
});

test("sortWorkers orders blocked, working, done, idle, unknown then name/pane_id", () => {
  const records = {
    a: { key: "a", pane_id: "pane-3", name: "zoe", status: "working" },
    b: { key: "b", pane_id: "pane-1", name: "amy", status: "blocked" },
    c: { key: "c", pane_id: "pane-2", name: "amy", status: "done" },
    d: { key: "d", pane_id: "pane-4", name: "bob", status: "idle" },
    e: { key: "e", pane_id: "pane-5", name: "cat", status: "unknown" },
    f: { key: "f", pane_id: "pane-0", name: "ann", status: "working" },
  };
  const sorted = sortWorkers(records).map((r) => r.key);
  assert.deepEqual(sorted, ["b", "f", "a", "c", "d", "e"]);
  // accepts an array too and does not mutate it
  const arr = Object.values(records);
  const out = sortWorkers(arr);
  assert.notEqual(out, arr);
  assert.deepEqual(out.map((r) => r.key), sorted);
});

test("formatElapsed formats seconds, minutes, hours, days", () => {
  assert.equal(formatElapsed(0), "0s");
  assert.equal(formatElapsed(-50), "0s");
  assert.equal(formatElapsed(999), "0s");
  assert.equal(formatElapsed(1000), "1s");
  assert.equal(formatElapsed(45_000), "45s");
  assert.equal(formatElapsed(60_000), "1m00s");
  assert.equal(formatElapsed(125_000), "2m05s");
  assert.equal(formatElapsed(3_600_000), "1h00m");
  assert.equal(formatElapsed(3_600_000 + 5 * 60_000), "1h05m");
  assert.equal(formatElapsed(90_000_000), "1d01h");
  assert.equal(formatElapsed(Number.NaN), "0s");
});
