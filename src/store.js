import fs from "node:fs";
import path from "node:path";
import { pluginStateDir } from "./paths.js";

export function stateFile() {
  return path.join(pluginStateDir(), "tracker.json");
}

export function readState() {
  try {
    const raw = fs.readFileSync(stateFile(), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed;
  } catch {
    return {};
  }
}

export function writeState(records) {
  const dir = pluginStateDir();
  fs.mkdirSync(dir, { recursive: true });
  const target = stateFile();
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(records ?? {}, null, 2));
  fs.renameSync(tmp, target);
}

function emptyUsageDoc() {
  return { updatedAt: 0, byKey: {}, history: [], sessions: {} };
}

export function usageFile() {
  return path.join(pluginStateDir(), "usage.json");
}

export function readUsage() {
  try {
    const raw = fs.readFileSync(usageFile(), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return emptyUsageDoc();
    }
    return {
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      byKey:
        parsed.byKey && typeof parsed.byKey === "object" && !Array.isArray(parsed.byKey)
          ? parsed.byKey
          : {},
      history: Array.isArray(parsed.history) ? parsed.history : [],
      sessions:
        parsed.sessions && typeof parsed.sessions === "object" && !Array.isArray(parsed.sessions)
          ? parsed.sessions
          : {},
    };
  } catch {
    return emptyUsageDoc();
  }
}

export function writeUsage(doc) {
  const dir = pluginStateDir();
  fs.mkdirSync(dir, { recursive: true });
  const target = usageFile();
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const payload = {
    updatedAt: doc?.updatedAt ?? 0,
    byKey: doc?.byKey ?? {},
    history: Array.isArray(doc?.history) ? doc.history : [],
    sessions: doc?.sessions ?? {},
  };
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
  fs.renameSync(tmp, target);
}
