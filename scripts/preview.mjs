import fs from "node:fs";

const now = new Date(2026, 11, 30, 14, 35, 0).getTime();
const agents = [
  { pane_id: "pane-1", terminal_id: "t1", workspace_id: "ws-1", agent: "claude", agent_status: "blocked", title: "waiting for review", agent_session: { agent: "claude", kind: "session", value: "s1" }, tokens: { omo_task: "Fix auth middleware" } },
  { pane_id: "pane-2", terminal_id: "t2", workspace_id: "ws-1", agent: "opencode", agent_status: "working", name: "hpc-herdr-worker-tracking-t-0002", agent_session: { agent: "opencode", kind: "session", value: "s2" }, tokens: { task: "Refactor billing module" } },
  { pane_id: "pane-3", terminal_id: "t3", workspace_id: "ws-2", agent: "codex", agent_status: "working", name: "ui-worker", agent_session: { agent: "codex", kind: "session", value: "s3" }, tokens: { task: "Dashboard layout" } },
  { pane_id: "pane-4", terminal_id: "t4", workspace_id: "ws-2", agent: "pi", agent_status: "done", name: "docs-worker", tokens: { task: "Write README" } },
  { pane_id: "pane-5", terminal_id: "t5", workspace_id: "ws-3", agent: "hermes", agent_status: "idle", name: "research-bot", agent_session: { agent: "hermes", kind: "session", value: "s5" }, tokens: { task: "Summarize papers" } },
];
const workspaces = [
  { workspace_id: "ws-1", label: "api" },
  { workspace_id: "ws-2", label: "frontend" },
  { workspace_id: "ws-3", label: "docs" },
];
const records = {
  "pane-1|t1": { key: "pane-1|t1", status: "blocked", since: now - 62_000, updates: 3 },
  "pane-2|t2": { key: "pane-2|t2", status: "working", since: now - 340_000, updates: 5 },
  "pane-3|t3": { key: "pane-3|t3", status: "working", since: now - 128_000, updates: 2 },
  "pane-4|t4": { key: "pane-4|t4", status: "done", since: now - 900_000, updates: 4 },
  "pane-5|t5": { key: "pane-5|t5", status: "idle", since: now - 1_800_000, updates: 1 },
};
const usageByKey = {
  "pane-1|t1": { input: 412000, output: 18500, cacheRead: 2100000, cacheWrite: 92000, fresh: 430500, total: 2622500, model: "claude-opus-5-6", cost: 2.14, source: "claude" },
  "pane-2|t2": { input: 128000, output: 22000, cacheRead: 640000, cacheWrite: 31000, fresh: 150000, total: 821000, model: "deepseek-v4.1-flash", cost: 0.31, source: "opencode" },
  "pane-3|t3": { input: 86000, output: 9100, cacheRead: 300000, cacheWrite: 12000, fresh: 95100, total: 407100, model: "gpt-6.2-sol", cost: null, source: "codex" },
};
const history = [];
for (let i = 99; i >= 0; i--) {
  const t = now - i * 5000;
  history.push({ t, fresh: Math.round(400 + 2500 * Math.abs(Math.sin(i / 5))), output: Math.round(200 + 900 * Math.abs(Math.sin(i / 4))), cache: Math.round(2000 + 9000 * Math.abs(Math.cos(i / 6))), cost: 0.01 });
}

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as current from "../src/render.js";

delete process.env.NO_COLOR;
const dir = resolve(process.argv[2] || "preview");
fs.mkdirSync(dir, {recursive:true});
const versions = { after: current };
if (process.argv[3]) versions.before = await import(pathToFileURL(resolve(process.argv[3])));

function rgb(n) {
  if (n >= 232) return "rgb(" + Array(3).fill(8 + (n-232)*10).join(",") + ")";
  const cube = [0,95,135,175,215,255];
  return "rgb(" + [36,6,1].map(k => cube[Math.floor((n-16)/k)%6]).join(",") + ")";
}

function html(text) {
  return text.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;")
    .replace(/\x1b\[([\d;]+)m/g, (_, seq) => {
      if (seq === "0") return "</span>";
      const codes = seq.split(";").map(Number);
      const styles = [];
      while (codes.length) {
        const c = codes.shift();
        if (c === 38 || c === 48) {
          codes.shift();
          styles.push((c === 38 ? "color:" : "background:") + rgb(codes.shift()));
        } else styles.push(({1:"font-weight:bold",2:"color:#8996ac",7:"color:#101620;background:#dae2ec",
          31:"color:#ff7777",32:"color:#86dfae",33:"color:#f6cd73"})[c]);
      }
      return '<span style="' + styles.join(";") + '">';
    });
}

const links = [];
for (const width of [80,110,150]) for (const height of [24,40]) {
  for (const [label, version] of Object.entries(versions)) {
    const options = {agents, workspaces, records, usageByKey, history, selected:1, width, height, now, color:true};
    const name = label + "-" + width + "x" + height;
    const file = resolve(dir, name + ".html");
    const blocks = [version.renderScreen, version.renderGraphScreen].map(fn => html(fn(options)));
    fs.writeFileSync(file, `<!doctype html><meta charset="utf-8"><title>${name}</title>
<style>body{margin:20px;background:#0b1019;color:#dae2ec;font:14px/21px monospace}
pre{background:#121a26;padding:16px;border:1px solid #273348;border-radius:8px;font:inherit}
header{color:#95aec7;letter-spacing:1px}</style>
<header>HERDR  /  ${label.toUpperCase()}  /  ${width} × ${height}</header>
<pre>${blocks.join("</pre><pre>")}</pre>`);
    links.push('<a href="' + name + '.html">' + name + '</a>');
    if (process.env.HTML_ONLY) continue;
    const result = spawnSync("/usr/bin/google-chrome-stable", ["--headless","--disable-gpu","--no-sandbox",
      "--window-size=" + (width*9+90) + ",870", "--screenshot=" + resolve(dir,name+".png"), pathToFileURL(file).href]);
    if (result.status !== 0) throw result.error || new Error(result.stderr.toString());
  }
}
fs.writeFileSync(resolve(dir,"index.html"), '<!doctype html><title>Worker tracking</title><h1>Worker tracking</h1>' + links.join("<br>"));
