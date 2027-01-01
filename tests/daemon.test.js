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

// The daemon keeps live files only on a tmpfs, which macOS does not have.
const TMPFS = "/dev/shm";
const hasTmpfs = fs.existsSync(TMPFS);

function setup(t, { launchedBy = "uitest", live = hasTmpfs, env = {}, ...world }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-tracking-"));
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir);
  const runtimeDir = live ? fs.mkdtempSync(path.join(TMPFS, "worker-tracking-")) : null;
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
    ...(runtimeDir && { XDG_RUNTIME_DIR: runtimeDir }),
    ...env,
  });
  const setWorld = (next) => {
    const file = path.join(dir, "world.json");
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(next));
    fs.renameSync(`${file}.tmp`, file);
  };
  const readFrom = (from, name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(from, name), "utf8"));
    } catch {
      return {};
    }
  };
  const liveDirs = () => {
    try {
      const root = path.join(runtimeDir, "herdr-worker-tracking");
      return fs.readdirSync(root).map((id) => path.join(root, id));
    } catch {
      return [];
    }
  };
  // What the daemon wrote last: the live copy if there can be one.
  const read = (name) => readFrom(live ? (liveDirs()[0] ?? "") : stateDir, name);

  setWorld(world);
  let daemon = null;
  const end = async (signal) => {
    if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return;
    daemon.kill(signal);
    await once(daemon, "exit");
  };
  t.after(async () => {
    await end("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
    if (runtimeDir) fs.rmSync(runtimeDir, { recursive: true, force: true });
  });

  return {
    setWorld,
    end,
    stateDir,
    liveDirs,
    saved: (name) => readFrom(stateDir, name),
    // Inode and mtime of the dir and its files: any write changes one of them.
    stateDirStamp: () =>
      [".", ...fs.readdirSync(stateDir).sort()].map((name) => {
        const { ino, mtimeMs } = fs.statSync(path.join(stateDir, name));
        return `${name} ${ino} ${mtimeMs}`;
      }),
    start() {
      daemon = spawn(process.execPath, [src("daemon.js")], {
        env: envOf(launchedBy),
        stdio: "ignore",
      });
    },
    runtimeDir,
    record: () => Object.values(read("tracker.json"))[0] ?? {},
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

// Poll until the live history is `count` samples longer than the saved one.
const samplesAhead = (h, count) =>
  waitFor(`${count} unsaved samples`, () => {
    const saved = h.saved("usage.json").history?.length;
    return saved > 0 && (h.usage().history?.length ?? 0) >= saved + count;
  });

describe("saving to the state dir", { concurrency: true }, () => {
  const sessions = [session("default")];
  const needsTmpfs = { skip: hasTmpfs ? false : "no tmpfs" };

  for (const signal of ["SIGTERM", "SIGINT"]) {
    test(`saves on ${signal} and restores on start`, needsTmpfs, async (t) => {
      const h = setup(t, { sessions });
      // As written by earlier versions: indented, in the state dir only.
      const old = [{ t: 1000, fresh: 7, output: 3, cache: 5, cost: null }];
      fs.writeFileSync(
        path.join(h.stateDir, "usage.json"),
        JSON.stringify({ updatedAt: 1000, byKey: {}, history: old, sessions: {} }, null, 2)
      );
      h.start();
      await samplesAhead(h, 2);
      const before = h.usage().history;
      const since = h.record().since;
      await h.end(signal);

      const saved = h.saved("usage.json");
      assert.deepEqual(saved.history.slice(0, before.length), before);
      assert.deepEqual(saved.history[0], old[0]);
      assert.deepEqual(h.liveDirs(), []);
      assert.ok(!fs.existsSync(path.join(h.stateDir, "tracker.pid")));
      assert.deepEqual(JSON.parse(h.status("default", "--json")).history, saved.history);

      h.start();
      await waitFor("new samples", () => h.usage().history?.length > saved.history.length);
      assert.deepEqual(h.usage().history.slice(0, saved.history.length), saved.history);
      assert.equal(h.record().since, since);
    });
  }

  test("does not write to the state dir between saves", needsTmpfs, async (t) => {
    const h = setup(t, { sessions });
    h.start();
    await samplesAhead(h, 1);
    const stamp = h.stateDirStamp();
    // A status change and a lost session are live data too.
    const idle = session("default");
    idle.agents[0].agent_status = "idle";
    h.setWorld({ sessions: [idle] });
    await waitFor("status change", () => h.record().status === "idle");
    await samplesAhead(h, 4);
    h.setWorld({ sessions: [session("default", false)] });
    await waitFor("no session", () => h.status("default").includes("reaches no Herdr"));
    assert.deepEqual(h.stateDirStamp(), stamp);
  });

  test("saves again after the interval", needsTmpfs, async (t) => {
    const h = setup(t, { sessions, env: { HERDR_WORKER_TRACKING_SAVE_MS: "1000" } });
    h.start();
    await waitFor("first save", () => h.saved("usage.json").updatedAt);
    const first = h.saved("usage.json").updatedAt;
    await waitFor("second save", () => h.saved("usage.json").updatedAt > first);
  });

  test("continues from the last save after SIGKILL and a reboot", needsTmpfs, async (t) => {
    const h = setup(t, { sessions });
    h.start();
    await samplesAhead(h, 2);
    await h.end("SIGKILL");
    for (const dir of h.liveDirs()) fs.rmSync(dir, { recursive: true });
    const { history } = h.saved("usage.json");
    assert.deepEqual(JSON.parse(h.status("default", "--json")).history, history);

    h.start();
    await waitFor("new samples", () => h.usage().history?.length > history.length);
    assert.deepEqual(h.usage().history.slice(0, history.length), history);
  });

  test("readers and the next start use the newer copy after SIGKILL", needsTmpfs, async (t) => {
    const h = setup(t, { sessions });
    h.start();
    await samplesAhead(h, 2);
    await h.end("SIGKILL");
    const shown = () => JSON.parse(h.status("default", "--json")).history;
    const { history } = h.usage();
    assert.deepEqual(shown(), history);

    h.start();
    await waitFor("new samples", () => h.usage().history?.length > history.length);
    assert.deepEqual(h.usage().history.slice(0, history.length), history);
    await h.end("SIGKILL");

    // For example an older version that ran since and knows no live copy.
    const newer = { ...h.usage(), history: [{ t: 1, fresh: 1, output: 1, cache: 1, cost: null }] };
    fs.writeFileSync(path.join(h.stateDir, "usage.json"), JSON.stringify(newer));
    assert.deepEqual(shown(), newer.history);
  });

  test("keeps state dirs apart in one runtime dir", needsTmpfs, async (t) => {
    const a = setup(t, { sessions });
    const env = { XDG_RUNTIME_DIR: a.runtimeDir };
    const b = setup(t, { sessions: [session("default"), session("b")], env });
    a.start();
    await a.tracked("default");
    b.start();
    await waitFor("two live dirs", () => a.liveDirs().length === 2);
    await b.end("SIGTERM");
    assert.equal(a.liveDirs().length, 1);
    await a.tracked("default");
  });

  test("without a runtime dir writes workers on change and usage rarely", async (t) => {
    const h = setup(t, { live: false, sessions });
    h.start();
    await waitFor("first save", () => h.saved("usage.json").updatedAt);
    const stamp = h.stateDirStamp();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual(h.stateDirStamp(), stamp);

    const { updatedAt } = h.saved("usage.json");
    const idle = session("default");
    idle.agents[0].agent_status = "idle";
    h.setWorld({ sessions: [idle] });
    await waitFor("status change", () => h.record().status === "idle");
    assert.equal(h.saved("usage.json").updatedAt, updatedAt);
    await h.end("SIGTERM");
    assert.ok(h.saved("usage.json").updatedAt > updatedAt);
  });
});
