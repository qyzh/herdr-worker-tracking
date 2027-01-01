# Worker Tracking (Herdr plugin)

[![CI](https://github.com/qyzh/herdr-worker-tracking/actions/workflows/ci.yml/badge.svg)](https://github.com/qyzh/herdr-worker-tracking/actions/workflows/ci.yml)

Tracks worker agents in a Herdr session. A small background daemon polls the
live session snapshot, records each worker's status and state-transition
history, shows what each worker is doing (activity), and collects token usage
per worker and over time. A popup dashboard shows the live list and a token
usage graph.

![Worker Tracking dashboard](assets/dashboard.png)

## Requirements

- Herdr 0.9+ (`herdr 0.9.5` tested)
- Node.js 20+ (plain ESM, no npm dependencies, no build step)
- Optional: `sqlite3` CLI for opencode/hermes token usage (without it those
  sources report no usage)

## Install

```sh
# From GitHub (optional @vX.Y.Z to pin a release)
herdr plugin install github:qyzh/herdr-worker-tracking

# Or link a local checkout for development
herdr plugin link /path/to/herdr-worker-tracking
herdr plugin list   # confirm herdr-worker-tracking appears
```

The plugin's `[[startup]]` hook launches the tracker daemon when Herdr starts.
One daemon serves all sessions. On every poll it follows the default session if
that is running, else the session that launched it, else any other running one,
so it keeps working after the launching session ends. The dashboard and
`status` always show the session they are opened in; the first line of `status`
says which session the daemon follows, or that it reaches none.

## Usage

```sh
# Open the popup dashboard (or invoke action herdr-worker-tracking.open)
herdr plugin pane open --plugin herdr-worker-tracking --entrypoint dashboard --placement popup --focus

# One-shot non-interactive status
herdr plugin action invoke herdr-worker-tracking.status
# or: node src/status.js

# Token usage graph (non-interactive)
herdr plugin action invoke herdr-worker-tracking.graph
# or: node src/status.js --graph

# Machine-readable live snapshot + usage
node src/status.js --json

# Stop the tracker daemon
herdr plugin action invoke herdr-worker-tracking.stop
# or: node src/stop.js

# Restart / ensure the daemon runs
node src/launcher.js start
```

### Activity

Each worker's activity is resolved from the first non-empty value of:
`tokens.omo_task`, `tokens.task`, `tokens.hp_sub`,
`state_labels[agent_status]`, `title`, `terminal_title_stripped`,
`display_agent`, else `-`.

### Dashboard keys

| Key | Action |
| --- | --- |
| `↑` / `k`, `↓` / `j` | Move selection |
| `Enter` | Focus the selected worker's pane (`herdr agent focus <pane_id>`) and close |
| `g` | Toggle between worker list and token usage graph |
| `r` | Force refresh |
| `q` / `Esc` / `Ctrl-C` | Quit and restore the terminal |

Rows are sorted blocked → working → done → idle → unknown, then by name and
pane id. Columns: cursor, status glyph, name (worker `name`, falling back to
the pane title or `pane_id`), agent, activity, workspace label, elapsed time
since the last status change, fresh tokens, and update count. The header shows
status counts plus live total fresh and cache tokens when any usage exists.

The graph view (`g`) shows a stacked token-composition bar per worker
(`█` input, `▓` output, `▒` cache read, `░` cache write, scaled to the
largest `total` across workers, with `·` for unused scale), plus
name/activity/workspace, right-aligned fresh and cache totals, cost when
present, and model. Above the rows it shows header totals and a breakdown
of input/output/cache-read/cache-write with the count of workers reporting
usage. Rows without usage explain why (`no session ref (agent does not report
one)` when the agent reports no session ref, else `no usage found in store`).
Below the rows, a detail line summarizes the selected (or first usage) worker:
model/agent, in/out/cache read/write, cost, and its percentage share of total
fresh and cache. The burn section plots `fresh/min` and `cache/min` (and
`output/min` when nonzero and space allows) sparklines converted from the
5-second history deltas (capped at 240 samples, 20 minutes) with peak and
average per minute, plus a clock-time axis with the window span and sample
count; an all-zero window notes `no burn in window`, and the percentages in
the detail line and burn rates are per-minute tokens.

## Token usage sources

Usage is collected only when the agent reports an `agent_session` ref
(`{agent, kind, value}`) in the Herdr snapshot. Fresh tokens are non-cached
input plus output; cache read/write tokens are reported separately.

| Source | Store | Notes |
| --- | --- | --- |
| claude | `~/.claude/projects/**/<session-id>.jsonl` | `type=="assistant"` entries with `message.usage`; deduped by `message.id`; incremental read via file offset |
| codex | `~/.codex/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl` | sums `token_usage_record` per-response deltas; falls back to last `token_count` `total_token_usage`; model from `turn_context`/`session_meta` |
| opencode | `~/.local/share/opencode/opencode.db` (`session_v2` table, recursive `parent_id` children; falls back to legacy `session` table) | read-only `sqlite3 -json`; sums the session plus child sessions; cached 2 s per session |
| pi | `~/.pi/agent/sessions/**/<id>.jsonl` | assistant `message.usage` lines; error stopReason skipped |
| omp | `~/.omp/agent/sessions/**/<id>.jsonl` | same shape as pi |
| hermes | `~/.hermes/profiles/*/state.db`, `~/.hermes/state.db` (`sessions` table) | read-only `sqlite3 -json`; first db with the row |

Normalized usage shape:
`{input, output, cacheRead, cacheWrite, fresh, total, model, cost, source}`
where `fresh = input + output`, `total = fresh + cacheRead + cacheWrite`.

Limits: usage exists only while the agent reports a session ref that matches a
local transcript/row; missing files/binaries yield `null` ("no usage data").
Cost is only available from opencode; other sources show `-`. History records
interval deltas, not absolute totals.

## Files and state

- State directory: `$HERDR_PLUGIN_STATE_DIR` (fallback
  `~/.config/herdr/plugins/config/herdr-worker-tracking/state`)
  - `tracker.json` — worker records keyed by `pane_id|terminal_id`
  - `usage.json` — `{updatedAt, byKey, history, sessions}`: per-worker usage,
    aggregate burn history samples, and per-session baselines
  - `tracker.pid` — daemon pid file
  - `daemon.json` — `{pid, session, error}`: session the daemon last polled
- Live directory: `$XDG_RUNTIME_DIR/herdr-worker-tracking/<hash of the state
  directory>`, used only when `XDG_RUNTIME_DIR` is a tmpfs owned by the user.
  To spare the disk, the daemon writes the three JSON files here on every poll.
  It saves `tracker.json` and `usage.json` to the state directory at startup,
  every 5 minutes (override with `HERDR_WORKER_TRACKING_SAVE_MS`) and when it
  is stopped, then removes the live directory. A crash followed by a reboot can
  lose up to 5 minutes of history.
- Without a live directory (macOS, for example) the daemon writes only to the
  state directory: `tracker.json` and `daemon.json` when a worker or the session
  changes, and `usage.json` once a minute, so token counts in the dashboard can
  be a minute old.
- The dashboard and `status` read the newer copy of each file, so they also work
  while the daemon is stopped.
- `herdr-plugin.toml` — manifest (startup, actions, popup pane)
- `src/tracker.js` — pure transition reducer, sorting, elapsed formatting
- `src/activity.js` — pure `resolveActivity(agent)`
- `src/usage.js` — pure transcript parsers, normalizers, incremental
  `UsageCollector` (options `{homeDir, sqlite3Bin}`)
- `src/herdr.js` — `herdr api snapshot` wrapper and the daemon's session choice
  (`HERDR_BIN_PATH`)
- `src/paths.js` — state and live directories
- `src/store.js` — atomic JSON read/write of the live and saved copies
- `src/lock.js` — pid-file singleton lock
- `src/daemon.js` — polling daemon (2000 ms; override with
  `HERDR_WORKER_TRACKING_POLL_MS`, clamped 500..60000; usage history sampled
  every 5000 ms, override `HERDR_WORKER_TRACKING_SAMPLE_MS`)
- `src/launcher.js` — detached daemon launcher
- `src/render.js` — pure screen renderers, `formatTokens`, `renderSparkline`
- `src/dashboard.js` — interactive popup TUI
- `src/status.js` — one-shot status (`--graph`, `--json`)
- `src/stop.js` — stop daemon
- `src/open.js` — opens the dashboard popup

## Tests and preview

```sh
node --test tests/*.test.js
node scripts/preview.mjs preview   # HTML + PNG (PNG needs google-chrome-stable)
```

## Known limits

- Token usage appears only when the agent reports an `agent_session` ref that
  matches a local transcript or database row; otherwise the row explains why.
- Cost is only available from opencode; other sources show `-`.
- History stores interval deltas, not absolute totals, capped at 240 samples
  (about 20 minutes at the default 5 s sample interval).

## License

MIT
