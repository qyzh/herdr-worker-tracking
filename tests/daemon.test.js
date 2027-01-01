// Runs the real daemon against a fake herdr binary, one temp dir per case.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const src = (name) => fileURLToPath(new URL(`../src/${name}`, import.meta.url));

// Serves world.json: {listFails, sessions: [{name, running, agents}]}.
const FAKE_HERDR = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const world = JSON.parse(fs.readFileSync(path.join(__dirname, "world.json"), "utf8"));
const socketOf = (s) => path.join(__dirname, s.name + ".sock");
const fail = (message) => { console.error(message); process.exit(1); };
const command = process.argv.slice(2).join(" ");
if (command === "session list --json") {
  if (world.listFails) fail("unknown command");
  console.log(JSON.stringify({ sessions: world.sessions.map((s) => ({
    name: s.name, default: s.name === "default", running: s.running,
    socket_path: socketOf(s), session_dir: __dirname,
  })) }));
} else if (command === "api snapshot") {
  const session = world.sessions.find((s) => socketOf(s) === process.env.HERDR_SOCKET_PATH);
  if (!session?.running) fail("server is not running");
  console.log(JSON.stringify({ result: { snapshot: { agents: session.agents, workspaces: [] } } }));
} else fail("unexpected command: " + command);
`;

// Pane ids repeat across real sessions; terminal ids do not.
function session(name, running = true) {
  const agent = {
    pane_id: "w1:p1",
    terminal_id: `term_${name}`,
    agent: "claude",
    agent_status: "working",
    agent_session: { agent: "claude", kind: "id", value: `claude-${name}` },
  };
  return { name, running, agents: [agent] };
}

const keyOf = (name) => `w1:p1|term_${name}`;

async function waitFor(what, check) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}

function setup(t, { launchedBy = "uitest", ...world }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-tracking-"));
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir);
  const bin = path.join(dir, "herdr");
  fs.writeFileSync(bin, FAKE_HERDR, { mode: 0o755 });

  const transcripts = path.join(dir, ".claude", "projects", "p");
  fs.mkdirSync(transcripts, { recursive: true });
  for (const { name } of world.sessions) {
    const usage = { input_tokens: 100, output_tokens: 10 };
    fs.writeFileSync(
      path.join(transcripts, `claude-${name}.jsonl`),
      `${JSON.stringify({ type: "assistant", message: { id: name, usage } })}\n`
    );
  }

  const envOf = (name) => ({
    PATH: process.env.PATH,
    HOME: dir,
    HERDR_BIN_PATH: bin,
    HERDR_PLUGIN_STATE_DIR: stateDir,
    HERDR_SESSION: name,
    HERDR_SOCKET_PATH: path.join(dir, `${name}.sock`),
    HERDR_WORKER_TRACKING_POLL_MS: "500",
    HERDR_WORKER_TRACKING_SAMPLE_MS: "100",
  });
  const setWorld = (next) => {
    const file = path.join(dir, "world.json");
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(next));
    fs.renameSync(`${file}.tmp`, file);
  };
  const read = (name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(stateDir, name), "utf8"));
    } catch {
      return {};
    }
  };

  setWorld(world);
  let daemon = null;
  t.after(async () => {
    if (daemon && daemon.exitCode === null) {
      daemon.kill("SIGKILL");
      await once(daemon, "exit");
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return {
    setWorld,
    start() {
      daemon = spawn(process.execPath, [src("daemon.js")], {
        env: envOf(launchedBy),
        stdio: "ignore",
      });
    },
    workers: () => Object.keys(read("tracker.json")),
    usage: () => read("usage.json"),
    tracked: (name) =>
      waitFor(`only the workers of ${name}`, () => {
        const keys = Object.keys(read("tracker.json"));
        return keys.length === 1 && keys[0] === keyOf(name);
      }),
    status: (from, ...args) =>
      execFileSync(process.execPath, [src("status.js"), ...args], {
        env: envOf(from),
        encoding: "utf8",
      }),
  };
}

describe("daemon session choice", { concurrency: true }, () => {
  test("follows the default session after the launching one ends", async (t) => {
    const h = setup(t, { sessions: [session("default", false), session("uitest")] });
    h.start();
    await h.tracked("uitest");
    await waitFor("usage of uitest", () => h.usage().byKey?.[keyOf("uitest")]);
    const before = h.usage().history;

    h.setWorld({ sessions: [session("default"), session("uitest", false)] });
    await h.tracked("default");
    await waitFor("usage of default", () => h.usage().byKey?.[keyOf("default")]);

    const usage = h.usage();
    assert.deepEqual(Object.keys(usage.byKey), [keyOf("default")]);
    assert.ok(before.length > 0);
    assert.deepEqual(usage.history.slice(0, before.length), before);
    assert.ok(usage.history.every((sample) => sample.fresh === 0));
    assert.match(h.status("default"), /^Tracker daemon \(pid \d+\) follows session "default"\.$/m);
  });

  test("picks up a session that appears after startup", async (t) => {
    const h = setup(t, {
      sessions: [session("default", false), session("uitest", false)],
    });
    h.start();
    await waitFor("no session reached", () =>
      h.status("uitest").includes("reaches no Herdr session")
    );
    assert.deepEqual(h.workers(), []);

    h.setWorld({ sessions: [session("default", false), session("other")] });
    await h.tracked("other");
  });

  test("tracks the default session when two run at once", async (t) => {
    const h = setup(t, { sessions: [session("default"), session("uitest")] });
    h.start();
    await h.tracked("default");

    // status keeps reading the session it is opened in.
    const json = JSON.parse(h.status("uitest", "--json"));
    assert.deepEqual(Object.keys(json), ["updatedAt", "byKey", "history", "agents"]);
    assert.deepEqual(json.agents.map((a) => a.terminal_id), ["term_uitest"]);
  });

  test("prefers the launching session over another running one", async (t) => {
    const h = setup(t, {
      sessions: [session("default", false), session("another"), session("uitest")],
    });
    h.start();
    await h.tracked("uitest");
  });

  test("uses the inherited session when session list fails", async (t) => {
    const h = setup(t, {
      listFails: true,
      sessions: [session("default"), session("uitest")],
    });
    h.start();
    await h.tracked("uitest");
  });

  test("keeps saved state when every session stops", async (t) => {
    const h = setup(t, { sessions: [session("default"), session("uitest")] });
    assert.match(h.status("default"), /^Tracker daemon is not running\.$/m);
    h.start();
    await h.tracked("default");
    await waitFor("usage of default", () => h.usage().byKey?.[keyOf("default")]);

    h.setWorld({ sessions: [session("default", false), session("uitest", false)] });
    await waitFor("no session reached", () =>
      h.status("default").includes("reaches no Herdr session")
    );
    const usage = h.usage();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual(h.workers(), [keyOf("default")]);
    assert.ok(usage.byKey[keyOf("default")]);
    assert.deepEqual(h.usage(), usage);
  });
});
