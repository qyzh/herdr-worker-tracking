import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  makeUsage,
  normalizeOpencodeRow,
  parseClaudeTranscript,
  parseCodexTranscript,
  parsePiTranscript,
  UsageCollector,
} from "../src/usage.js";

test("makeUsage computes fresh/total and clamps negatives", () => {
  const u = makeUsage({
    input: 100,
    output: 50,
    cacheRead: 1000,
    cacheWrite: 200,
    model: "claude-x",
    cost: 0.25,
    source: "claude",
  });
  assert.deepEqual(u, {
    input: 100,
    output: 50,
    cacheRead: 1000,
    cacheWrite: 200,
    fresh: 150,
    total: 1350,
    model: "claude-x",
    cost: 0.25,
    source: "claude",
  });
  const clamped = makeUsage({
    input: -5,
    output: -1,
    cacheRead: -2,
    cacheWrite: -3,
    cost: "bad",
  });
  assert.equal(clamped.input, 0);
  assert.equal(clamped.output, 0);
  assert.equal(clamped.cacheRead, 0);
  assert.equal(clamped.cacheWrite, 0);
  assert.equal(clamped.fresh, 0);
  assert.equal(clamped.total, 0);
  assert.equal(clamped.cost, null);
  assert.equal(clamped.model, null);
  assert.equal(clamped.source, null);
});

test("parseClaudeTranscript dedupes message ids and sums usage", () => {
  const lines = [
    JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }),
    JSON.stringify({
      type: "assistant",
      message: {
        id: "msg_1",
        model: "claude-a",
        usage: {
          input_tokens: 10,
          output_tokens: 20,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 50,
        },
      },
    }),
    // duplicate id with identical usage must be ignored
    JSON.stringify({
      type: "assistant",
      message: {
        id: "msg_1",
        model: "claude-a",
        usage: {
          input_tokens: 10,
          output_tokens: 20,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 50,
        },
      },
    }),
    JSON.stringify({
      type: "assistant",
      message: {
        id: "msg_2",
        model: "claude-b",
        usage: {
          input_tokens: 5,
          output_tokens: 7,
          cache_read_input_tokens: 30,
          cache_creation_input_tokens: 4,
        },
      },
    }),
  ].join("\n");
  const acc = parseClaudeTranscript(lines);
  assert.equal(acc.input, 15);
  assert.equal(acc.output, 27);
  assert.equal(acc.cacheRead, 130);
  assert.equal(acc.cacheWrite, 54);
  assert.equal(acc.model, "claude-b");
  assert.equal(acc.seenIds.has("msg_1"), true);
  assert.equal(acc.seenIds.has("msg_2"), true);
});

test("parseCodexTranscript sums token_usage_record deltas", () => {
  const lines = [
    JSON.stringify({
      type: "turn_context",
      payload: { model: "gpt-6-luna" },
    }),
    JSON.stringify({
      type: "token_usage_record",
      payload: {
        usage: {
          input_tokens: 1000,
          cached_input_tokens: 400,
          cache_write_input_tokens: 50,
          output_tokens: 200,
          reasoning_output_tokens: 10,
          total_tokens: 1250,
        },
      },
    }),
    JSON.stringify({
      type: "token_usage_record",
      payload: {
        usage: {
          input_tokens: 500,
          cached_input_tokens: 100,
          cache_write_input_tokens: 0,
          output_tokens: 80,
        },
      },
    }),
    // a token_count line alongside deltas must not replace the delta sum
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { total_token_usage: { input_tokens: 9999, cached_input_tokens: 1, output_tokens: 999 } },
      },
    }),
  ].join("\n");
  const acc = parseCodexTranscript(lines);
  // fresh input = (1000-400) + (500-100) = 1000
  assert.equal(acc.input, 1000);
  assert.equal(acc.cacheRead, 500);
  assert.equal(acc.cacheWrite, 50);
  assert.equal(acc.output, 280);
  assert.equal(acc.model, "gpt-6-luna");
  assert.equal(acc.hasDeltas, true);
});

test("parseCodexTranscript falls back to last token_count total", () => {
  const lines = [
    JSON.stringify({ type: "session_meta", payload: { model: "gpt-x" } }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 2000,
            cached_input_tokens: 800,
            cache_write_input_tokens: 10,
            output_tokens: 300,
          },
        },
      },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 3000,
            cached_input_tokens: 1000,
            cache_write_input_tokens: 20,
            output_tokens: 450,
          },
        },
      },
    }),
  ].join("\n");
  const acc = parseCodexTranscript(lines);
  assert.equal(acc.input, 2000);
  assert.equal(acc.cacheRead, 1000);
  assert.equal(acc.cacheWrite, 20);
  assert.equal(acc.output, 450);
  assert.equal(acc.model, "gpt-x");
});

test("parsePiTranscript sums assistant usage and skips errors", () => {
  const lines = [
    JSON.stringify({ type: "session", id: "s1" }),
    JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        model: "m1",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        stopReason: "error",
      },
    }),
    JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        model: "m1",
        usage: { input: 120, output: 30, cacheRead: 1000, cacheWrite: 40, totalTokens: 1190 },
        stopReason: "stop",
      },
    }),
    JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: "ignored",
      },
    }),
    JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        model: "m2",
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
        stopReason: "stop",
      },
    }),
  ].join("\n");
  const acc = parsePiTranscript(lines);
  assert.equal(acc.input, 130);
  assert.equal(acc.output, 35);
  assert.equal(acc.cacheRead, 1000);
  assert.equal(acc.cacheWrite, 40);
  assert.equal(acc.model, "m2");
});

test("normalizeOpencodeRow parses sqlite json row and model JSON", () => {
  const row = {
    model: '{"id":"deepseek-v4.1-flash","providerID":"opencode","variant":"max"}',
    tokens_input: 1255524,
    tokens_output: 103637,
    tokens_cache_read: 19427456,
    tokens_cache_write: 0,
    cost: 0.42,
  };
  const jsonText = JSON.stringify([row]);
  const out = normalizeOpencodeRow(jsonText);
  assert.equal(out.input, 1255524);
  assert.equal(out.output, 103637);
  assert.equal(out.cacheRead, 19427456);
  assert.equal(out.cacheWrite, 0);
  assert.equal(out.model, "deepseek-v4.1-flash");
  assert.equal(out.cost, 0.42);
  // array input, empty, and invalid
  assert.equal(normalizeOpencodeRow([row]).model, "deepseek-v4.1-flash");
  assert.equal(normalizeOpencodeRow("[]"), null);
  assert.equal(normalizeOpencodeRow("not json"), null);
  assert.equal(normalizeOpencodeRow(null), null);
});

test("UsageCollector incrementally reads appended claude transcript chunks without double counting", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-usage-"));
  const projectDir = path.join(homeDir, ".claude", "projects", "-tmp-project");
  fs.mkdirSync(projectDir, { recursive: true });
  const sessionId = "11111111-2222-3333-4444-555555555555";
  const file = path.join(projectDir, `${sessionId}.jsonl`);

  const entry1 = JSON.stringify({
    type: "assistant",
    message: {
      id: "msg_a",
      model: "claude-test",
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 20,
      },
    },
  });
  const entry2 = JSON.stringify({
    type: "assistant",
    message: {
      id: "msg_b",
      model: "claude-test",
      usage: {
        input_tokens: 7,
        output_tokens: 3,
        cache_read_input_tokens: 50,
        cache_creation_input_tokens: 0,
      },
    },
  });
  const dupA = entry1;

  // First chunk: entry1 complete plus a partial second line.
  fs.writeFileSync(file, `${entry1}\n${entry2.slice(0, 10)}`);
  const collector = new UsageCollector({ homeDir });
  const session = { agent: "claude", kind: "id", value: sessionId };
  const first = collector.collect(session);
  assert.deepEqual(
    { ...first },
    {
      input: 10,
      output: 5,
      cacheRead: 100,
      cacheWrite: 20,
      fresh: 15,
      total: 135,
      model: "claude-test",
      cost: null,
      source: "claude",
    }
  );

  // Second chunk: finish the partial line, append duplicate msg_a, add msg_c.
  const entry3 = JSON.stringify({
    type: "assistant",
    message: {
      id: "msg_c",
      model: "claude-test-2",
      usage: {
        input_tokens: 1,
        output_tokens: 2,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 4,
      },
    },
  });
  fs.appendFileSync(file, `${entry2.slice(10)}\n${dupA}\n${entry3}\n`);
  const second = collector.collect(session);
  assert.equal(second.input, 10 + 7 + 1);
  assert.equal(second.output, 5 + 3 + 2);
  assert.equal(second.cacheRead, 100 + 50 + 3);
  assert.equal(second.cacheWrite, 20 + 0 + 4);
  assert.equal(second.fresh, second.input + second.output);
  assert.equal(second.model, "claude-test-2");

  // A third collect with no change must not double count.
  const third = collector.collect(session);
  assert.deepEqual(third, second);

  // Truncating/replacing the file resets the cursor.
  fs.writeFileSync(file, `${entry3}\n`);
  const fourth = collector.collect(session);
  assert.equal(fourth.input, 1);
  assert.equal(fourth.output, 2);

  fs.rmSync(homeDir, { recursive: true, force: true });
});

test("UsageCollector returns null on unknown or absent sessions and never throws", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-usage-none-"));
  const collector = new UsageCollector({ homeDir, sqlite3Bin: "/nonexistent/sqlite3" });
  assert.equal(collector.collect(null), null);
  assert.equal(collector.collect(undefined), null);
  assert.equal(collector.collect({ agent: "unknown-kind", kind: "id", value: "x" }), null);
  assert.equal(collector.collect({ agent: "claude", kind: "id", value: "missing-id" }), null);
  assert.equal(collector.collect({ agent: "claude", kind: "path", value: "/nope/file.jsonl" }), null);
  assert.equal(collector.collect({ agent: "opencode", kind: "id", value: "ses_x" }), null);
  assert.equal(collector.collect({ agent: "hermes", kind: "id", value: "local-x" }), null);
  fs.rmSync(homeDir, { recursive: true, force: true });
});
