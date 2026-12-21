import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { BRIDGE_HOME, sleep, withBridgeLock } from "./lock.mjs";

const STATE_FILE = path.join(BRIDGE_HOME, "sessions.json");
const PACING_FILE = path.join(BRIDGE_HOME, "pacing.json");
const CONFIG_FILE = path.join(BRIDGE_HOME, "config.json");
export const MAX_COOLDOWN_HORIZON_MS = 14 * 24 * 60 * 60 * 1000;

export const ALLOWED_CONFIG_KEYS = new Set([
  "devtoolsPortFile",
  "chromeWsUrl",
  "autoApproveTask",
  "pythonBin",
  "windowMode",
  "persistCdp",
  "autoOutThresholdChars",
  "newChatPacingMs",
  "maxPoolTabs",
  "idleTabTtlMs",
  "taskConcurrencyWarnAt",
  "maxConcurrentTasks",
  "orchestrationMode",
]);

function normalizeAndValidateConfigValue(key, val) {
  if (val === undefined || val === null || val === "") return undefined;
  if (key === "autoApproveTask" || key === "persistCdp") {
    if (typeof val === "boolean") return val;
    const low = String(val).trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(low)) return true;
    if (["false", "0", "no", "off"].includes(low)) return false;
    throw new Error(`Invalid boolean value for config key "${key}": ${JSON.stringify(val)}`);
  }
  if (key === "windowMode") {
    const mode = String(val).trim().toLowerCase();
    if (mode !== "worker" && mode !== "main") {
      throw new Error(`Invalid windowMode "${val}". Allowed values: "worker", "main"`);
    }
    return mode;
  }
  if (key === "orchestrationMode") {
    const mode = String(val).trim().toLowerCase();
    if (mode !== "cloud-first" && mode !== "hybrid") {
      throw new Error(`Invalid orchestrationMode "${val}". Allowed values: "cloud-first", "hybrid"`);
    }
    return mode;
  }
  if (key === "maxPoolTabs") {
    const n = Number(val);
    if (!Number.isFinite(n) || n < 4 || n > 100) {
      throw new Error(`Invalid maxPoolTabs "${val}". Expected a number between 4 and 100.`);
    }
    return Math.round(n);
  }
  if (
    key === "autoOutThresholdChars" ||
    key === "newChatPacingMs" ||
    key === "idleTabTtlMs" ||
    key === "taskConcurrencyWarnAt" ||
    key === "maxConcurrentTasks"
  ) {
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) {
      throw new Error(`Invalid numeric value for config key "${key}": ${JSON.stringify(val)} (expected >= 0)`);
    }
    return Math.round(n);
  }
  return String(val);
}

export function loadConfigSync(configFile = CONFIG_FILE) {
  try {
    const raw = fs.readFileSync(configFile, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export async function loadConfig(configFile = CONFIG_FILE) {
  const parsed = await readJsonSafe(configFile, {});
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

export function redactConfigForDisplay(cfg) {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return {};
  const out = { ...cfg };
  if (typeof out.chromeWsUrl === "string" && out.chromeWsUrl) {
    out.chromeWsUrl = out.chromeWsUrl.replace(/(\/devtools\/(?:browser|page)\/)[^/?#\s]+/gi, "$1<redacted>");
  }
  return out;
}

export async function updateConfig(patch, { configFile = CONFIG_FILE } = {}) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("Config patch must be a plain object");
  }
  return withBridgeLock("state-db", { surface: "config", action: "update" }, async () => {
    const cur = await loadConfig(configFile);
    const next = { ...cur };
    const hasPortPatch = Object.prototype.hasOwnProperty.call(patch, "devtoolsPortFile");
    const hasWsPatch = Object.prototype.hasOwnProperty.call(patch, "chromeWsUrl");
    for (const [k, v] of Object.entries(patch)) {
      if (!ALLOWED_CONFIG_KEYS.has(k)) {
        throw new Error(`Unknown config key "${k}". Allowed keys: ${[...ALLOWED_CONFIG_KEYS].join(", ")}`);
      }
      const normalized = normalizeAndValidateConfigValue(k, v);
      if (normalized === undefined) {
        delete next[k];
      } else {
        next[k] = normalized;
      }
    }
    // Keep mutually exclusive endpoint selectors in sync so a stale chromeWsUrl never silently overrides a fresh devtoolsPortFile
    if (hasPortPatch && next.devtoolsPortFile && !hasWsPatch) {
      delete next.chromeWsUrl;
    } else if (hasWsPatch && next.chromeWsUrl && !hasPortPatch) {
      delete next.devtoolsPortFile;
    }
    await writeJsonAtomic(configFile, next);
    return next;
  });
}

export async function unsetConfigKey(key, { configFile = CONFIG_FILE } = {}) {
  return updateConfig({ [key]: null }, { configFile });
}

async function readJsonSafe(filePath, fallback, { strictCorrupt = false } = {}) {
  for (let i = 0; i < 3; i++) {
    try {
      const raw = await fsp.readFile(filePath, "utf8");
      return JSON.parse(raw);
    } catch (err) {
      if (err?.code === "ENOENT") return fallback;
      if ((err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES") && i < 2) {
        await sleep(25 * (i + 1));
        continue;
      }
      if (!strictCorrupt) return fallback;
      // Back up corrupt state rather than silently overwriting user sessions
      const bak = `${filePath}.corrupt.${Date.now()}`;
      await fsp.copyFile(filePath, bak).catch(() => {});
      throw new Error(`State file ${filePath} is unreadable or corrupt (backed up to ${bak}): ${err.message}`);
    }
  }
  return fallback;
}

async function writeJsonAtomic(filePath, data) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  for (let i = 0; i < 5; i++) {
    try {
      await fsp.rename(tmp, filePath);
      return;
    } catch (err) {
      if (i === 4 || (err?.code !== "EPERM" && err?.code !== "EBUSY" && err?.code !== "EACCES")) {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
      await sleep(20 * (i + 1));
    }
  }
}

export async function loadSessions() {
  return readJsonSafe(STATE_FILE, { version: 1, sessions: {} });
}

export async function getSession(sessionKey) {
  if (!sessionKey) return null;
  const db = await loadSessions();
  return db.sessions[sessionKey] || null;
}

export async function upsertSession(sessionKey, patch) {
  if (!sessionKey) return null;
  return withBridgeLock("state-db", { surface: "state", action: "upsert" }, async () => {
    const db = await readJsonSafe(STATE_FILE, { version: 1, sessions: {} }, { strictCorrupt: true });
    const prev = db.sessions[sessionKey] || {
      key: sessionKey,
      createdAt: new Date().toISOString(),
      turns: 0,
      artifacts: [],
    };
    const mergedArtifacts = Array.isArray(patch.artifacts)
      ? Array.from(new Set([...(prev.artifacts || []), ...patch.artifacts]))
      : prev.artifacts || [];
    const safePatch = { ...patch };
    const geminiThreadRe = /\/app\/[A-Za-z0-9_-]+/;
    if (
      (safePatch.surface || prev.surface) === "gemini-web" &&
      prev.url &&
      geminiThreadRe.test(prev.url) &&
      safePatch.url &&
      !geminiThreadRe.test(safePatch.url) &&
      !safePatch.forceResetUrl
    ) {
      safePatch.url = prev.url;
      if (safePatch.urlPending === true) safePatch.urlPending = false;
    }
    delete safePatch.forceResetUrl;
    const next = {
      ...prev,
      ...safePatch,
      key: sessionKey,
      artifacts: mergedArtifacts,
      updatedAt: new Date().toISOString(),
    };
    db.sessions[sessionKey] = next;
    await writeJsonAtomic(STATE_FILE, db);
    return next;
  });
}

export async function listSessions({ surface, prefix } = {}) {
  const db = await loadSessions();
  let items = Object.values(db.sessions);
  if (surface) items = items.filter((s) => s.surface === surface);
  if (prefix) items = items.filter((s) => s.key.startsWith(prefix));
  items.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  return items;
}

export async function deleteSession(sessionKey) {
  return withBridgeLock("state-db", { surface: "state", action: "delete" }, async () => {
    const db = await loadSessions();
    if (!(sessionKey in db.sessions)) return false;
    delete db.sessions[sessionKey];
    await writeJsonAtomic(STATE_FILE, db);
    return true;
  });
}

export async function pruneBareGeminiSessions({ dryRun = true } = {}) {
  const isBare = (entry) =>
    entry &&
    typeof entry === "object" &&
    entry.surface === "gemini-web" &&
    String(entry.url || "").trim().replace(/\/+$/, "").toLowerCase() === "https://gemini.google.com/app";
  if (dryRun) {
    const db = await loadSessions();
    const matched = Object.keys(db.sessions).filter((k) => isBare(db.sessions[k]));
    return { dryRun: true, count: matched.length, keys: matched };
  }
  return withBridgeLock("state-db", { surface: "state", action: "prune-bare" }, async () => {
    const db = await loadSessions();
    const matched = Object.keys(db.sessions).filter((k) => isBare(db.sessions[k]));
    for (const k of matched) delete db.sessions[k];
    if (matched.length > 0) {
      await writeJsonAtomic(STATE_FILE, db);
    }
    return { dryRun: false, count: matched.length, keys: matched };
  });
}

/**
 * Gentle human-like pacing between consecutive generation requests on the same surface
 * using atomic slot reservation so concurrent callers stagger cleanly instead of bursting.
 */
export async function waitForSurfacePacing(surface, minGapMs = 0) {
  if (!minGapMs || minGapMs <= 0) return 0;
  const sleepMs = await withBridgeLock("state-db", { surface, action: "pacing" }, async () => {
    const pacing = await readJsonSafe(PACING_FILE, {});
    const now = Date.now();
    const lastTs = Number(pacing[surface] || 0);
    const scheduledTs = lastTs > 0 ? Math.max(now, lastTs + minGapMs) : now;
    pacing[surface] = scheduledTs;
    await writeJsonAtomic(PACING_FILE, pacing);
    return Math.max(0, scheduledTs - now);
  });
  if (sleepMs > 0) {
    await sleep(sleepMs);
  }
  return sleepMs;
}

export async function recordSurfaceAction(surface) {
  return withBridgeLock("state-db", { surface, action: "record" }, async () => {
    const pacing = await readJsonSafe(PACING_FILE, {});
    const now = Date.now();
    pacing[surface] = Math.max(now, Number(pacing[surface] || 0));
    await writeJsonAtomic(PACING_FILE, pacing);
  });
}

export async function getSurfaceCooldown(surface, { nowMs = Date.now(), pacingFile = PACING_FILE } = {}) {
  if (!surface) return null;
  const pacing = await readJsonSafe(pacingFile, {});
  const entry = pacing[`cooldown:${surface}`];
  if (!entry || typeof entry !== "object") return null;
  const resetAtMs = Number(entry.resetAtMs || 0);
  if (!Number.isFinite(resetAtMs) || resetAtMs <= nowMs || resetAtMs - nowMs > MAX_COOLDOWN_HORIZON_MS) return null;
  return {
    active: true,
    surface,
    resetAtMs,
    resetAtIso: new Date(resetAtMs).toISOString(),
    remainingMs: Math.max(0, resetAtMs - nowMs),
    resetTimeText: entry.resetTimeText || null,
    banner: entry.banner || null,
    scope: entry.scope || null,
    model: entry.model || null,
    recordedAt: entry.recordedAt || null,
  };
}

export async function setSurfaceCooldown(
  surface,
  { resetAtMs, resetTimeText = null, banner = null, scope = null, model = null, nowMs = Date.now(), pacingFile = PACING_FILE } = {}
) {
  const numReset = Number(resetAtMs);
  if (!surface || !Number.isFinite(numReset) || numReset <= nowMs || numReset - nowMs > MAX_COOLDOWN_HORIZON_MS) {
    return null;
  }
  const normalizedReset = Math.round(numReset);
  return withBridgeLock("state-db", { surface, action: "set-cooldown" }, async () => {
    const pacing = await readJsonSafe(pacingFile, {});
    const key = `cooldown:${surface}`;
    const prev = pacing[key];
    const prevReset = Number(prev?.resetAtMs || 0);
    const prevValid = Number.isFinite(prevReset) && prevReset > nowMs && prevReset - nowMs <= MAX_COOLDOWN_HORIZON_MS;
    const keepPrev = prevValid && prevReset > normalizedReset && (!model || !prev?.model || prev.model === model);
    const nextReset = keepPrev ? prevReset : normalizedReset;
    const entry = {
      resetAtMs: nextReset,
      resetAtIso: new Date(nextReset).toISOString(),
      resetTimeText: (keepPrev ? prev?.resetTimeText : resetTimeText) || resetTimeText || prev?.resetTimeText || null,
      banner: (keepPrev ? prev?.banner : banner) || banner || prev?.banner || null,
      scope: scope || prev?.scope || null,
      model: (keepPrev ? prev?.model : model) || model || null,
      recordedAt: new Date(nowMs).toISOString(),
    };
    pacing[key] = entry;
    await writeJsonAtomic(pacingFile, pacing);
    return entry;
  });
}

export async function clearSurfaceCooldown(surface, { pacingFile = PACING_FILE } = {}) {
  if (!surface) return false;
  return withBridgeLock("state-db", { surface, action: "clear-cooldown" }, async () => {
    const pacing = await readJsonSafe(pacingFile, {});
    const key = `cooldown:${surface}`;
    if (!(key in pacing)) return false;
    delete pacing[key];
    await writeJsonAtomic(pacingFile, pacing);
    return true;
  });
}

export function getStatePaths() {
  return {
    home: BRIDGE_HOME,
    sessionsFile: STATE_FILE,
    pacingFile: PACING_FILE,
    configFile: CONFIG_FILE,
    sessionsExists: fs.existsSync(STATE_FILE),
    configExists: fs.existsSync(CONFIG_FILE),
  };
}
