import test from "node:test";
import assert from "node:assert/strict";
import { resolveActivity } from "../src/activity.js";

test("resolveActivity precedence: omo_task > task > hp_sub > status label > titles > display_agent", () => {
  const full = {
    agent_status: "working",
    tokens: { omo_task: "implement graph", task: "task", hp_sub: "sub" },
    state_labels: { working: "Working" },
    title: "title",
    terminal_title_stripped: "term title",
    display_agent: "Codex",
  };
  assert.equal(resolveActivity(full), "implement graph");

  assert.equal(
    resolveActivity({ ...full, tokens: { task: "task", hp_sub: "sub" } }),
    "task"
  );
  assert.equal(
    resolveActivity({ ...full, tokens: { hp_sub: "sub", omo_task: "" } }),
    "sub"
  );
  assert.equal(
    resolveActivity({
      ...full,
      tokens: { omo_task: "   ", task: null },
    }),
    "Working"
  );
  assert.equal(
    resolveActivity({ ...full, tokens: {}, state_labels: {} }),
    "title"
  );
  assert.equal(
    resolveActivity({ ...full, tokens: {}, state_labels: {}, title: null }),
    "term title"
  );
  assert.equal(
    resolveActivity({
      ...full,
      tokens: {},
      state_labels: {},
      title: null,
      terminal_title_stripped: null,
    }),
    "Codex"
  );
  assert.equal(
    resolveActivity({
      tokens: {},
      state_labels: {},
      title: null,
      terminal_title_stripped: null,
      display_agent: null,
    }),
    "-"
  );
  assert.equal(resolveActivity(null), "-");
  assert.equal(resolveActivity({}), "-");
});
