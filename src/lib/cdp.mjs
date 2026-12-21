import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { connectDaemonTransport } from "./daemon.mjs";
import { BRIDGE_HOME, sleep } from "./lock.mjs";
import { loadConfigSync } from "./state.mjs";
import {
  cloakWorkerWindowHwnd,
  HEALTHY_WORKER_NORMAL_BOUNDS,
  isGhostBoundsSafe,
  isUserWindowBoundsAbnormal,
  isWindowCascadedNearGhost,
  isWorkerRestoredBoundsAbnormal,
  mightNeedScreenBoundsCheck,
  snapshotChromeWindows,
} from "./win-ghost.mjs";

const WORKER_STATE_FILE = path.join(BRIDGE_HOME, "worker-window.json");
const MINIMIZED_VIEWPORT = { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false };
export const DEFAULT_MAX_POOL_TABS = 24;
export const DEFAULT_IDLE_TAB_TTL_MS = 45 * 60 * 1000;
export const REUSE_IDLE_TAB_MIN_AGE_MS = 120 * 1000;
export const GWB_MAIN_TAB_MARKER_PREFIX = "about:blank#gwb-tab-";
export const GWB_MAIN_IDLE_URL = "about:blank#gwb-idle";
export const MAIN_IDLE_KEEP_SLOTS = 6;
export const MAIN_EXTENSION_GROUP_SETTLE_MS = 220;
const PASSIVE_PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const DOWNLOAD_BLOCKED_SECRET_RE = /^(?:\.env(?:$|\.|rc$)|\.(?:npmrc|pypirc|netrc|git-credentials)$|id_(?:rsa|ed25519|ecdsa))/i;

export function resolveWindowMode({ env = process.env, config = null } = {}) {
  const raw =
    env?.GWB_WINDOW_MODE !== undefined && env.GWB_WINDOW_MODE !== ""
      ? env.GWB_WINDOW_MODE
      : (config ?? loadConfigSync())?.windowMode;
  const norm = String(raw || "worker").trim().toLowerCase();
  return norm === "main" ? "main" : "worker";
}

export function resolvePersistCdp({ env = process.env, config = null } = {}) {
  if (env?.GWB_PERSIST_CDP !== undefined && env.GWB_PERSIST_CDP !== "") {
    return !["0", "false", "no", "off"].includes(String(env.GWB_PERSIST_CDP).trim().toLowerCase());
  }
  const cfgVal = (config ?? loadConfigSync())?.persistCdp;
  if (cfgVal !== undefined && cfgVal !== null && cfgVal !== "") {
    if (typeof cfgVal === "boolean") return cfgVal;
    return !["0", "false", "no", "off"].includes(String(cfgVal).trim().toLowerCase());
  }
  return false;
}

export function resolveMaxPoolTabs(override = undefined, { env = process.env, config = null } = {}) {
  const raw =
    override !== undefined && override !== null
      ? override
      : env?.GWB_MAX_POOL_TABS !== undefined && env.GWB_MAX_POOL_TABS !== ""
        ? env.GWB_MAX_POOL_TABS
        : (config ?? loadConfigSync())?.maxPoolTabs;
  if (raw !== undefined && raw !== null && raw !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 4) return Math.min(100, Math.round(n));
  }
  return DEFAULT_MAX_POOL_TABS;
}

export function resolveIdleTabTtlMs(override = undefined, { env = process.env, config = null } = {}) {
  const raw =
    override !== undefined && override !== null
      ? override
      : env?.GWB_IDLE_TAB_TTL_MS !== undefined && env.GWB_IDLE_TAB_TTL_MS !== ""
        ? env.GWB_IDLE_TAB_TTL_MS
        : (config ?? loadConfigSync())?.idleTabTtlMs;
  if (raw !== undefined && raw !== null && raw !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.round(n);
  }
  return DEFAULT_IDLE_TAB_TTL_MS;
}

export function sanitizeDownloadFilename(rawName, fallback = "artifact.bin") {
  const baseRaw = path.posix.basename(String(rawName || "").replace(/\\/g, "/"));
  const preTrim = baseRaw
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  const wasSecret = DOWNLOAD_BLOCKED_SECRET_RE.test(preTrim);
  let cleaned = preTrim.replace(/^[. ]+/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    cleaned = fallback;
  }
  if (wasSecret || WINDOWS_RESERVED_DEVICE_RE.test(cleaned) || DOWNLOAD_BLOCKED_SECRET_RE.test(cleaned)) {
    cleaned = `artifact_${cleaned.replace(/^\.+/, "")}`;
  }
  if (cleaned.length > 200) {
    const ext = path.extname(cleaned).slice(0, 24);
    const stem = cleaned.slice(0, Math.max(1, 200 - ext.length));
    cleaned = `${stem}${ext}`;
  }
  return cleaned;
}

let sharedCdpClient = null;
let sharedCdpConnecting = null;
let sharedCdpRefCount = 0;

export class BridgeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.details = details;
  }
}

export function getDevToolsActivePortCandidates({
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
} = {}) {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.win32.join(homedir, "AppData", "Local");
    return [
      path.win32.join(localAppData, "Google", "Chrome", "User Data", "DevToolsActivePort"),
      path.win32.join(localAppData, "Google", "Chrome Beta", "User Data", "DevToolsActivePort"),
      path.win32.join(localAppData, "Google", "Chrome Dev", "User Data", "DevToolsActivePort"),
      path.win32.join(localAppData, "Google", "Chrome SxS", "User Data", "DevToolsActivePort"),
      path.win32.join(localAppData, "Microsoft", "Edge", "User Data", "DevToolsActivePort"),
      path.win32.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data", "DevToolsActivePort"),
      path.win32.join(localAppData, "Chromium", "User Data", "DevToolsActivePort"),
    ];
  }
  if (platform === "darwin") {
    const appSupport = path.posix.join(homedir, "Library", "Application Support");
    return [
      path.posix.join(appSupport, "Google", "Chrome", "DevToolsActivePort"),
      path.posix.join(appSupport, "Google", "Chrome Beta", "DevToolsActivePort"),
      path.posix.join(appSupport, "Google", "Chrome Dev", "DevToolsActivePort"),
      path.posix.join(appSupport, "Google", "Chrome Canary", "DevToolsActivePort"),
      path.posix.join(appSupport, "Microsoft Edge", "DevToolsActivePort"),
      path.posix.join(appSupport, "BraveSoftware", "Brave-Browser", "DevToolsActivePort"),
      path.posix.join(appSupport, "Chromium", "DevToolsActivePort"),
    ];
  }
  const xdgConfig = env.XDG_CONFIG_HOME || path.posix.join(homedir, ".config");
  return [
    path.posix.join(xdgConfig, "google-chrome", "DevToolsActivePort"),
    path.posix.join(xdgConfig, "google-chrome-beta", "DevToolsActivePort"),
    path.posix.join(xdgConfig, "google-chrome-unstable", "DevToolsActivePort"),
    path.posix.join(xdgConfig, "chromium", "DevToolsActivePort"),
    path.posix.join(xdgConfig, "microsoft-edge", "DevToolsActivePort"),
    path.posix.join(xdgConfig, "BraveSoftware", "Brave-Browser", "DevToolsActivePort"),
    path.posix.join(homedir, "snap", "chromium", "common", "chromium", "DevToolsActivePort"),
    path.posix.join(homedir, ".var", "app", "com.google.Chrome", "config", "google-chrome", "DevToolsActivePort"),
    path.posix.join(homedir, ".var", "app", "org.chromium.Chromium", "config", "chromium", "DevToolsActivePort"),
    path.posix.join(homedir, ".var", "app", "com.brave.Browser", "config", "BraveSoftware", "Brave-Browser", "DevToolsActivePort"),
    path.posix.join(homedir, ".var", "app", "com.microsoft.Edge", "config", "microsoft-edge", "DevToolsActivePort"),
  ];
}

function resolveEffectiveConfig(options = {}) {
  if (options.config !== undefined) return options.config || {};
  // Avoid leaking host config.json into isolated unit tests that inject synthetic env
  if (options.env !== undefined) return {};
  return loadConfigSync();
}

export function resolveDevToolsActivePortPath(options = {}) {
  const env = options.env || process.env;
  if (env.GWB_DEVTOOLS_PORT_FILE) {
    return env.GWB_DEVTOOLS_PORT_FILE;
  }
  const cfg = resolveEffectiveConfig(options);
  if (cfg.devtoolsPortFile) {
    return cfg.devtoolsPortFile;
  }
  const exists = options.existsSync || fs.existsSync;
  const candidates = getDevToolsActivePortCandidates(options);
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return candidates[0];
}

export function readChromeWsUrl(options = {}) {
  const env = options.env || process.env;
  const cfg = resolveEffectiveConfig(options);
  if (env.GWB_CHROME_WS_URL) {
    return { wsUrl: env.GWB_CHROME_WS_URL, port: null, source: "env" };
  }
  if (!env.GWB_DEVTOOLS_PORT_FILE && cfg.chromeWsUrl) {
    return { wsUrl: cfg.chromeWsUrl, port: null, source: "config:chromeWsUrl" };
  }
  const dtpPath = resolveDevToolsActivePortPath(options);
  if (!fs.existsSync(dtpPath)) {
    const hasExplicitPath = Boolean(env.GWB_DEVTOOLS_PORT_FILE || cfg.devtoolsPortFile);
    const candidates = hasExplicitPath ? [dtpPath] : getDevToolsActivePortCandidates(options);
    throw new BridgeError(
      "CHROME_NOT_DEBUGGABLE",
      `DevToolsActivePort not found (checked ${candidates.length} browser path${candidates.length === 1 ? "" : "s"}, default: ${dtpPath}). Ensure your Chromium-based browser is running with remote debugging enabled (chrome://inspect/#remote-debugging on Chrome 136+, or --remote-debugging-port=9222), or run 'gwb config set devtoolsPortFile <path>' / set GWB_DEVTOOLS_PORT_FILE.`,
      { candidates }
    );
  }
  const lines = fs.readFileSync(dtpPath, "utf8").trim().split(/\r?\n/);
  if (lines.length < 2) {
    throw new BridgeError("INVALID_DEVTOOLS_PORT", `Unexpected DevToolsActivePort format in ${dtpPath}`);
  }
  const port = lines[0].trim();
  const wsPath = lines[1].trim();
  const portNum = Number(port);
  if (!/^\d+$/.test(port) || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535 || !wsPath.startsWith("/")) {
    throw new BridgeError(
      "INVALID_DEVTOOLS_PORT",
      `Invalid port or WebSocket path in DevToolsActivePort (${dtpPath}): port=${JSON.stringify(port)}`
    );
  }
  return {
    wsUrl: `ws://127.0.0.1:${portNum}${wsPath}`,
    port: portNum,
    source: dtpPath,
  };
}

/**
 * Minimal, dependency-free Chrome DevTools Protocol client over native WebSocket.
 * Attaches strictly to the user's already-running main Chrome without creating any new profile.
 */
export class CdpClient {
  constructor(ws, meta) {
    this.ws = ws;
    this.meta = meta;
    this.seq = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
    this.attachedSessions = new Map();
    this.closed = false;

    this.on("Target.targetDestroyed", (params) => {
      if (params?.targetId) this.attachedSessions.delete(params.targetId);
    });
    this.on("Target.detachedFromTarget", (params) => {
      if (params?.targetId) {
        this.attachedSessions.delete(params.targetId);
      } else if (params?.sessionId) {
        for (const [tid, sid] of this.attachedSessions.entries()) {
          if (sid === params.sessionId) this.attachedSessions.delete(tid);
        }
      }
    });

    ws.addEventListener("message", (ev) => {
      let data;
      try {
        data = JSON.parse(ev.data.toString());
      } catch {
        return;
      }
      if (data.id && this.pending.has(data.id)) {
        const h = this.pending.get(data.id);
        this.pending.delete(data.id);
        if (data.error) {
          h.reject(new BridgeError(data.error.bridgeCode || "CDP_ERROR", data.error.message || JSON.stringify(data.error), data.error));
        } else {
          h.resolve(data.result);
        }
      } else if (data.method) {
        const set = this.eventListeners.get(data.method);
        if (set) {
          for (const cb of set) {
            try {
              cb(data.params, data.sessionId);
            } catch {
              // ignore listener exceptions
            }
          }
        }
      }
    });

    ws.addEventListener("close", () => {
      this._rejectAllPending("WebSocket connection closed");
    });
  }

  _rejectAllPending(reason = "WebSocket connection closed") {
    this.closed = true;
    if (sharedCdpClient === this) sharedCdpClient = null;
    for (const [, h] of this.pending) {
      h.reject(new BridgeError("CDP_CLOSED", reason));
    }
    this.pending.clear();
  }

  static async connectDirect(timeoutMs = 90000) {
    const info = readChromeWsUrl();
    const safeWsUrl = String(info.wsUrl || "").replace(/(\/devtools\/(?:browser|page)\/)[^/?#]+/i, "$1<redacted>");
    const ws = new WebSocket(info.wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new BridgeError("CDP_CONNECT_TIMEOUT", `Timed out connecting to Chrome CDP (${safeWsUrl})`));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener("error", (ev) => {
        clearTimeout(timer);
        reject(new BridgeError("CDP_CONNECT_ERROR", `Failed to connect to Chrome CDP (${safeWsUrl}): ${ev?.message || "socket error"}`));
      }, { once: true });
    });
    return new CdpClient(ws, { ...info, viaDaemon: false });
  }

  /**
   * Connect to Chrome CDP. Routes through the single-instance local CDP daemon by default
   * so Chrome 144+ only prompts "Allow remote debugging?" once across MCP, CLI, and scripts.
   * Pass { direct: true } or set GWB_NO_DAEMON=1 / GWB_CHROME_WS_URL to connect directly.
   */
  static async connect(timeoutMs = 90000, { direct = false, stateFile = null } = {}) {
    const useDirect = direct || process.env.GWB_NO_DAEMON === "1" || Boolean(process.env.GWB_CHROME_WS_URL);
    if (useDirect) {
      return CdpClient.connectDirect(timeoutMs);
    }
    try {
      const transport = await connectDaemonTransport({ stateFile, connectTimeoutMs: timeoutMs });
      return new CdpClient(transport, transport.meta || { viaDaemon: true });
    } catch (err) {
      if (err instanceof BridgeError) throw err;
      throw new BridgeError(err?.code || "CDP_CONNECT_ERROR", err?.message || String(err));
    }
  }

  /**
   * Acquire a CDP client. Routes through the local single-instance CDP daemon by default,
   * and when GWB_PERSIST_CDP=1 / config.persistCdp=true (or inside withSharedCdp), also reuses ONE client handle in-process.
   */
  static async acquire(timeoutMs = 90000) {
    const persist = resolvePersistCdp() || sharedCdpRefCount > 0;
    if (!persist) {
      const c = await CdpClient.connect(timeoutMs);
      c._shared = false;
      return c;
    }
    if (sharedCdpClient && !sharedCdpClient.closed && sharedCdpClient.ws?.readyState === 1) {
      return sharedCdpClient;
    }
    if (sharedCdpConnecting) {
      return sharedCdpConnecting;
    }
    sharedCdpConnecting = (async () => {
      try {
        const c = await CdpClient.connect(timeoutMs);
        c._shared = true;
        sharedCdpClient = c;
        return c;
      } finally {
        sharedCdpConnecting = null;
      }
    })();
    return sharedCdpConnecting;
  }

  static async withSharedCdp(fn) {
    sharedCdpRefCount++;
    try {
      return await fn();
    } finally {
      sharedCdpRefCount = Math.max(0, sharedCdpRefCount - 1);
      if (sharedCdpRefCount === 0 && !resolvePersistCdp()) {
        await CdpClient.closeShared().catch(() => {});
      }
    }
  }

  async release() {
    if (this._shared) return;
    await this.close();
  }

  static async closeShared() {
    if (sharedCdpClient) {
      const c = sharedCdpClient;
      sharedCdpClient = null;
      await c.close();
    }
  }

  on(method, cb) {
    if (!this.eventListeners.has(method)) this.eventListeners.set(method, new Set());
    this.eventListeners.get(method).add(cb);
    return () => this.eventListeners.get(method)?.delete(cb);
  }

  call(method, params = {}, sessionId = undefined, timeoutMs = 20000) {
    if (this.closed) {
      return Promise.reject(new BridgeError("CDP_CLOSED", `Cannot call ${method}: CDP closed`));
    }
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError("CDP_TIMEOUT", `CDP timeout (${timeoutMs}ms) on ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      try {
        this.ws.send(JSON.stringify(msg));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.close();
        reject(new BridgeError("CDP_SEND_ERROR", err?.message || String(err)));
      }
    });
  }

  async close() {
    if (!this.closed || this.pending.size > 0) {
      this._rejectAllPending("CDP client closed");
      try { this.ws.close(); } catch {}
    }
  }

  async listPages() {
    const { targetInfos } = await this.call("Target.getTargets");
    return targetInfos
      .filter((t) => t.type === "page")
      .map((t) => ({ targetId: t.targetId, url: t.url, title: t.title }));
  }

  async createTab(url, { background = true } = {}) {
    const { targetId } = await this.call("Target.createTarget", { url, background });
    const { sessionId } = await this.call("Target.attachToTarget", { targetId, flatten: true });
    this.attachedSessions.set(targetId, sessionId);
    // Emulate focus & keep lifecycle active so inputs & streams in background tabs run without throttling
    await this.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId).catch(() => {});
    await this.call("Page.setWebLifecycleState", { state: "active" }, sessionId).catch(() => {});
    return { targetId, sessionId };
  }

  async attachTab(targetId) {
    let sessionId = this.attachedSessions.get(targetId);
    if (sessionId) {
      const alive = await this.call("Runtime.evaluate", { expression: "1", returnByValue: true }, sessionId, 4000)
        .then(() => true)
        .catch(() => false);
      if (!alive) {
        const staleSessionId = sessionId;
        this.attachedSessions.delete(targetId);
        await this.call("Target.detachFromTarget", { sessionId: staleSessionId }, undefined, 1500).catch(() => {});
        sessionId = null;
      }
    }
    if (!sessionId) {
      const res = await this.call("Target.attachToTarget", { targetId, flatten: true });
      sessionId = res.sessionId;
      this.attachedSessions.set(targetId, sessionId);
    }
    await this.call("Page.enable", {}, sessionId).catch(() => {});
    await this.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId).catch(() => {});
    await this.call("Page.setWebLifecycleState", { state: "active" }, sessionId).catch(() => {});
    return { targetId, sessionId };
  }

  async readWorkerState() {
    try {
      return JSON.parse(await fsp.readFile(WORKER_STATE_FILE, "utf8"));
    } catch {
      return null;
    }
  }

  async writeWorkerState(state) {
    await fsp.mkdir(path.dirname(WORKER_STATE_FILE), { recursive: true });
    if (!state) {
      await fsp.unlink(WORKER_STATE_FILE).catch(() => {});
      return;
    }
    const tmp = `${WORKER_STATE_FILE}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    await fsp.rename(tmp, WORKER_STATE_FILE).catch(async () => {
      await fsp.writeFile(WORKER_STATE_FILE, JSON.stringify(state, null, 2) + "\n", "utf8");
      await fsp.rm(tmp, { force: true }).catch(() => {});
    });
  }

  /**
   * Guard against sequential windowId reuse after Chrome restarts: a saved windowId is genuinely
   * our worker window ONLY if at least one open page in that window matches our anchor URL or a
   * saved worker targetId (anchorTargetId, defaultTargetId, targetId, or tabs[*].targetId).
   */
  _hasKnownWorkerTab(saved, windowPages) {
    if (!saved || !Array.isArray(windowPages) || windowPages.length === 0) return false;
    const knownIds = new Set();
    if (saved.anchorTargetId) knownIds.add(saved.anchorTargetId);
    if (saved.defaultTargetId) knownIds.add(saved.defaultTargetId);
    if (saved.targetId) knownIds.add(saved.targetId);
    for (const val of Object.values(saved.tabs || {})) {
      const tid = typeof val === "string" ? val : val?.targetId;
      if (tid) knownIds.add(tid);
    }
    return windowPages.some(
      (p) => knownIds.has(p.targetId) || (typeof p.url === "string" && p.url.startsWith("about:blank#gwb-anchor"))
    );
  }

  async _collectOwnedWorkerPages(saved, pages) {
    if (!saved) return [];
    const anchorOrPrimary = saved.anchorTargetId || saved.targetId;
    const windowPages = [];
    for (const p of pages) {
      if (saved.windowId) {
        const w = await this.call("Browser.getWindowForTarget", { targetId: p.targetId }).catch(() => null);
        if (w?.windowId === saved.windowId) windowPages.push(p);
      } else if (anchorOrPrimary && p.targetId === anchorOrPrimary) {
        windowPages.push(p);
      }
    }
    if (windowPages.length > 0 && !this._hasKnownWorkerTab(saved, windowPages)) {
      return [];
    }
    return windowPages;
  }

  async getWorkerWindowInfo() {
    const saved = await this.readWorkerState();
    const effectiveWindowMode = resolveWindowMode();
    if (saved?.mode === "main-tabs") {
      const pages = await this.listPages();
      const pageMap = new Map(pages.map((p) => [p.targetId, p]));
      const liveKeys = [];
      const liveIds = new Set();
      for (const [k, info] of Object.entries(saved.tabs || {})) {
        const tid = typeof info === "string" ? info : info?.targetId;
        if (tid && pageMap.has(tid)) {
          liveKeys.push(k);
          liveIds.add(tid);
        }
      }
      if (saved.defaultTargetId && pageMap.has(saved.defaultTargetId)) {
        liveIds.add(saved.defaultTargetId);
      }
      return {
        active: liveIds.size > 0,
        mode: "main-tabs",
        windowMode: effectiveWindowMode,
        windowId: null,
        tabCount: liveIds.size,
        pooledTabs: liveKeys,
      };
    }
    const anchorOrPrimary = saved?.anchorTargetId || saved?.targetId;
    if (!anchorOrPrimary && !saved?.windowId) return { active: false, mode: effectiveWindowMode };
    const pages = await this.listPages();
    const windowPages = await this._collectOwnedWorkerPages(saved, pages);
    if (windowPages.length === 0) {
      return { active: false, mode: effectiveWindowMode, stale: true };
    }
    const refTab = windowPages.find((p) => p.targetId === anchorOrPrimary) || windowPages[0];
    const win = await this.call("Browser.getWindowForTarget", { targetId: refTab.targetId }).catch(() => null);
    return {
      active: true,
      mode: saved.mode || "ghost-worker",
      windowId: win?.windowId ?? saved.windowId,
      targetId: saved.defaultTargetId || saved.targetId || refTab.targetId,
      anchorTargetId: saved.anchorTargetId || null,
      tabCount: windowPages.length,
      pooledTabs: Object.keys(saved.tabs || {}),
      hwnd: saved.hwnd || null,
      url: refTab.url,
      title: refTab.title,
      bounds: win?.bounds || null,
    };
  }

  async countActiveHeavyGeminiJobs({ excludeTabKey = null, taskSessionKeys = null, drSessionKeys = null } = {}) {
    const saved = await this.readWorkerState();
    const tabs = saved?.tabs && typeof saved.tabs === "object" ? saved.tabs : {};
    const pages = await this.listPages().catch(() => []);
    const pageMap = new Map(pages.map((p) => [p.targetId, p]));
    const seenTargets = new Set();
    const items = [];
    let taskCount = 0;
    let drCount = 0;
    let unknownCount = 0;
    for (const [k, info] of Object.entries(tabs)) {
      if (!k.startsWith("gemini:")) continue;
      if (excludeTabKey && k === excludeTabKey) continue;
      const tid = typeof info === "string" ? info : info?.targetId;
      if (!tid || seenTargets.has(tid)) continue;
      const page = pageMap.get(tid);
      if (!page || !/^https:\/\/gemini\.google\.com\/app/i.test(String(page.url || ""))) continue;
      const sessionKey = k.slice("gemini:".length);
      let kind = null;
      if (taskSessionKeys instanceof Set && taskSessionKeys.has(sessionKey)) {
        kind = "task";
      } else if (drSessionKeys instanceof Set && drSessionKeys.has(sessionKey)) {
        kind = "deep_research";
      } else if (sessionKey.startsWith("adhoc-") || (!(taskSessionKeys instanceof Set) && !(drSessionKeys instanceof Set))) {
        kind = "task";
      } else {
        continue;
      }
      seenTargets.add(tid);
      const activity = await this._probeTabBusyState(tid);
      if (activity === "busy" || activity === "unknown") {
        if (kind === "deep_research") drCount++;
        else taskCount++;
        if (activity === "unknown") unknownCount++;
        items.push({
          tabKey: k,
          sessionKey,
          kind,
          targetId: tid,
          url: page.url,
          ...(activity === "unknown" ? { uncertain: true } : {}),
        });
      }
    }
    return { count: items.length, taskCount, drCount, unknownCount, items };
  }

  async countActiveGeminiTasks({ excludeTabKey = null, taskSessionKeys = null } = {}) {
    return this.countActiveHeavyGeminiJobs({ excludeTabKey, taskSessionKeys, drSessionKeys: null });
  }

  async _probeTabBusyState(targetId) {
    let tempSessionId = null;
    try {
      let esid = this.attachedSessions.get(targetId) || null;
      if (esid) {
        const alive = await this.call("Runtime.evaluate", { expression: "1", returnByValue: true }, esid, 2000)
          .then(() => true)
          .catch(() => false);
        if (!alive) {
          this.attachedSessions.delete(targetId);
          esid = null;
        }
      }
      if (!esid) {
        const res = await this.call("Target.attachToTarget", { targetId, flatten: true }, undefined, 4000);
        esid = res?.sessionId || null;
        tempSessionId = esid;
      }
      if (!esid) return "unknown";
      const val = await this.evalJs(
        esid,
        `(() => {
          const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const hasStop = [...document.querySelectorAll('button, .stop-icon')].some((b) => {
            if (!vis(b)) return false;
            if (typeof b.closest === 'function' && b.closest('bard-sidenav, mat-sidenav, [role="navigation"], conversations-list, side-navigation-content, .conversation-actions-menu-button')) return false;
            if (/stop-button|stop-icon/i.test(String(b.className || ''))) return true;
            const aria = String(b.getAttribute?.('aria-label') || '').trim();
            if (/更多选项|More options|菜单|Menu/i.test(aria)) return false;
            return /^(?:停止回答|停止生成|停止研究|停止|Stop response|Stop generating|Stop research|Stop)$/i.test(aria);
          });
          if (hasStop) return true;
          const resps = [...document.querySelectorAll('model-response, [data-test-id="model-response"]')];
          const latest = resps[resps.length - 1];
          const ts = latest?.getAttribute?.('data-turn-status') || '';
          if (ts && ts !== 'settled') return true;
          const subRows = [...document.querySelectorAll('remy-subagents-status-row, [class*="subagents-status-row"]')];
          if (subRows.some((r) => vis(r) && !/已完成|Completed|Done|All agents finished/i.test(r.innerText || ''))) return true;
          const confirmBtns = [...document.querySelectorAll('button')].filter((b) => vis(b) && /^(?:允许|Allow)$/i.test((b.textContent || '').trim()));
          if (confirmBtns.length > 0) return true;
          return false;
        })()`,
        { timeoutMs: 3500 }
      );
      return val ? "busy" : "idle";
    } catch {
      return "unknown";
    } finally {
      if (tempSessionId) {
        await this.call("Target.detachFromTarget", { sessionId: tempSessionId }, undefined, 2000).catch(() => {});
      }
    }
  }

  async _isWorkerTabBusy(targetId, { failClosed = true } = {}) {
    const state = await this._probeTabBusyState(targetId);
    if (state === "busy") return true;
    if (state === "idle") return false;
    return Boolean(failClosed);
  }

  /**
   * Cleanly close idle/completed zombie tabs inside the dedicated worker tab pool.
   * NEVER touches user's personal browser windows/tabs, NEVER closes the worker anchor tab,
   * and NEVER closes a tab that is still streaming, running cloud subagents, or awaiting confirmation.
   */
  async pruneIdleWorkerTabs({
    idleMs = undefined,
    bareAppIdleMs = 10 * 60 * 1000,
    allIdle = false,
    dryRun = false,
    excludeTabKey = null,
    nowMs = Date.now(),
  } = {}) {
    const saved = await this.readWorkerState();
    const tabs = saved?.tabs && typeof saved.tabs === "object" ? { ...saved.tabs } : {};
    const effectiveIdleMs = allIdle ? 0 : resolveIdleTabTtlMs(idleMs);
    const pages = await this.listPages();
    const pageMap = new Map(pages.map((p) => [p.targetId, p]));

    const closed = [];
    const reset = [];
    const kept = [];
    const removedStaleEntries = [];
    const isMainTabs = saved?.mode === "main-tabs";
    // Deduplicate stale alias keys pointing to the same targetId: keep only the newest lastUsedAt key per targetId
    const newestKeyByTarget = new Map();
    for (const [key, info] of Object.entries(tabs)) {
      const tid = info?.targetId;
      if (!tid) continue;
      const cur = newestKeyByTarget.get(tid);
      if (!cur || (Number(info?.lastUsedAt) || 0) >= (Number(cur.lastUsedAt) || 0)) {
        newestKeyByTarget.set(tid, { key, lastUsedAt: Number(info?.lastUsedAt) || 0 });
      }
    }
    const entries = Object.entries(tabs).sort((a, b) => (a[1]?.lastUsedAt || 0) - (b[1]?.lastUsedAt || 0));
    let remainingActiveSlots = entries.filter(([, info]) => info?.targetId && pageMap.has(info.targetId)).length;

    for (const [key, info] of entries) {
      if (excludeTabKey && key === excludeTabKey) {
        kept.push({ tabKey: key, targetId: info?.targetId || null, reason: "excluded" });
        continue;
      }
      const page = info?.targetId ? pageMap.get(info.targetId) : null;
      if (!page) {
        removedStaleEntries.push(key);
        if (!dryRun) delete tabs[key];
        continue;
      }
      if (newestKeyByTarget.get(info.targetId)?.key !== key) {
        removedStaleEntries.push(key);
        if (!dryRun) delete tabs[key];
        continue;
      }
      const ageMs = Math.max(0, nowMs - (Number(info?.lastUsedAt) || 0));
      const isBareAppUrl = String(page.url || "").trim().replace(/\/+$/, "").toLowerCase() === "https://gemini.google.com/app";
      const bareLimitMs = Number(bareAppIdleMs) > 0 ? Number(bareAppIdleMs) : effectiveIdleMs;
      const tabIdleLimitMs = isBareAppUrl && effectiveIdleMs > 0 ? Math.min(effectiveIdleMs, bareLimitMs) : effectiveIdleMs;
      const eligible = allIdle || (tabIdleLimitMs > 0 && ageMs >= tabIdleLimitMs);
      if (!eligible) {
        kept.push({
          tabKey: key,
          targetId: info.targetId,
          url: page.url,
          title: page.title || null,
          idleSec: Math.round(ageMs / 1000),
          reason: "within_ttl",
        });
        continue;
      }
      const activity = await this._probeTabBusyState(info.targetId);
      if (activity !== "idle") {
        kept.push({
          tabKey: key,
          targetId: info.targetId,
          url: page.url,
          title: page.title || null,
          idleSec: Math.round(ageMs / 1000),
          reason: activity === "unknown" ? "busy_probe_unknown" : "active_busy",
        });
        continue;
      }
      if (!dryRun) {
        if (isMainTabs && !allIdle && remainingActiveSlots <= MAIN_IDLE_KEEP_SLOTS) {
          if (!String(page.url || "").startsWith(GWB_MAIN_IDLE_URL)) {
            const { sessionId: rsid } = await this.attachTab(info.targetId);
            await this.navigateTab(rsid, GWB_MAIN_IDLE_URL).catch(() => {});
            reset.push({
              tabKey: key,
              targetId: info.targetId,
              prevUrl: page.url,
              idleSec: Math.round(ageMs / 1000),
            });
            tabs[key] = { ...info, url: GWB_MAIN_IDLE_URL, lastUsedAt: info.lastUsedAt || nowMs };
          } else {
            kept.push({
              tabKey: key,
              targetId: info.targetId,
              url: page.url,
              title: page.title || null,
              idleSec: Math.round(ageMs / 1000),
              reason: "already_blank_slot",
            });
          }
          continue;
        }
        await this.closeTab(info.targetId).catch(() => {});
        delete tabs[key];
        remainingActiveSlots = Math.max(0, remainingActiveSlots - 1);
      }
      closed.push({
        tabKey: key,
        targetId: info.targetId,
        url: page.url,
        title: page.title || null,
        idleSec: Math.round(ageMs / 1000),
      });
    }

    let closedWorkerWindow = false;
    if (!dryRun && saved) {
      saved.tabs = tabs;
      saved.lastPrunedAt = nowMs;
      const anchorId = saved.anchorTargetId || null;
      const closedSet = new Set(closed.map((c) => c.targetId));
      const hasDefaultLive = Boolean(
        saved.defaultTargetId &&
          saved.defaultTargetId !== anchorId &&
          pageMap.has(saved.defaultTargetId) &&
          !closedSet.has(saved.defaultTargetId)
      );
      let canCloseEmptyWindow =
        saved.mode !== "main-tabs" &&
        Boolean(anchorId && pageMap.has(anchorId)) &&
        kept.length === 0 &&
        Object.keys(tabs).length === 0 &&
        !hasDefaultLive;
      if (canCloseEmptyWindow && saved.windowId && typeof this.call === "function") {
        // Verify no untracked non-anchor tab is open inside the worker window before closing it
        for (const p of pages) {
          if (p.targetId === anchorId || closedSet.has(p.targetId)) continue;
          const w = await this.call("Browser.getWindowForTarget", { targetId: p.targetId }).catch(() => null);
          if (w?.windowId === saved.windowId) {
            canCloseEmptyWindow = false;
            break;
          }
        }
      }
      if (canCloseEmptyWindow) {
        if (saved.mode === "minimized-worker" && saved.windowId && typeof this.call === "function") {
          const curWin = await this.call("Browser.getWindowForTarget", { targetId: anchorId }).catch(() => null);
          await this._ensureHealthyWorkerNormalBounds(curWin?.windowId || saved.windowId, curWin?.bounds);
        }
        await this.closeTab(anchorId).catch(() => {});
        await this.writeWorkerState(null);
        closedWorkerWindow = true;
      } else {
        await this.writeWorkerState(saved);
      }
    }

    return {
      ok: true,
      dryRun: Boolean(dryRun),
      allIdle: Boolean(allIdle),
      idleMs: effectiveIdleMs,
      closedCount: closed.length,
      resetCount: reset.length,
      keptCount: kept.length,
      removedStaleEntriesCount: removedStaleEntries.length,
      remainingPoolTabs: Object.keys(tabs).length,
      closedWorkerWindow,
      ...(dryRun ? { wouldClose: closed } : { closed }),
      ...(reset.length > 0 ? { reset } : {}),
      kept,
      removedStaleEntries,
    };
  }

  async _getTargetScreenWorkArea(targetId) {
    if (!targetId) return null;
    try {
      const { sessionId } = await this.attachTab(targetId);
      const val = await this.evalJs(
        sessionId,
        `(() => ({ left: screen.availLeft, top: screen.availTop, width: screen.availWidth, height: screen.availHeight }))()`,
        { timeoutMs: 2000 }
      );
      if (val && Number.isFinite(Number(val.width)) && Number(val.width) > 0 && Number.isFinite(Number(val.height)) && Number(val.height) > 0) {
        return {
          left: Number(val.left) || 0,
          top: Number(val.top) || 0,
          width: Number(val.width),
          height: Number(val.height),
        };
      }
    } catch {
      // fallback to screenless bounds check
    }
    return null;
  }

  async _ensureHealthyWorkerNormalBounds(windowId, bounds) {
    if (!windowId || !isWorkerRestoredBoundsAbnormal(bounds)) return false;
    await this.call("Browser.setWindowBounds", {
      windowId,
      bounds: { ...HEALTHY_WORKER_NORMAL_BOUNDS, windowState: "normal" },
    }).catch(() => {});
    await this.call("Browser.setWindowBounds", {
      windowId,
      bounds: { windowState: "minimized" },
    }).catch(() => {});
    return true;
  }

  /**
   * Rescue any normal user Chrome window that spawned off-screen, clipped into a tiny bottom-right corner,
   * or cascaded from legacy ghost-worker; or open a fresh visible primary-monitor window when only worker remains.
   */
  async rescueOffscreenUserWindows({ openIfNone = true } = {}) {
    const saved = await this.readWorkerState();
    const pages = await this.listPages();
    const workerWinId = saved?.windowId && (saved.mode === "ghost-worker" || saved.mode === "minimized-worker") ? saved.windowId : null;
    const parkedBounds = saved?.mode === "ghost-worker" ? saved.parkedBounds || null : null;
    const seenUserWins = new Map();
    for (const p of pages) {
      const win = await this.call("Browser.getWindowForTarget", { targetId: p.targetId }).catch(() => null);
      if (!win?.windowId || win.windowId === workerWinId) continue;
      if (!seenUserWins.has(win.windowId)) {
        seenUserWins.set(win.windowId, { windowId: win.windowId, targetId: p.targetId, bounds: win.bounds });
      }
    }

    const rescued = [];
    for (const entry of seenUserWins.values()) {
      let shouldRescue = Boolean(parkedBounds && isWindowCascadedNearGhost(entry.bounds, parkedBounds));
      if (!shouldRescue && mightNeedScreenBoundsCheck(entry.bounds)) {
        const screenWorkArea = await this._getTargetScreenWorkArea(entry.targetId);
        shouldRescue = isUserWindowBoundsAbnormal(entry.bounds, { parkedBounds, screenWorkArea });
      }
      if (shouldRescue) {
        await this.call("Browser.setWindowBounds", {
          windowId: entry.windowId,
          bounds: { left: 80, top: 60, width: 1360, height: 880, windowState: "normal" },
        }).catch(() => {});
        await this.call("Browser.setWindowBounds", {
          windowId: entry.windowId,
          bounds: { windowState: "maximized" },
        }).catch(() => {});
        await this.call("Target.activateTarget", { targetId: entry.targetId }).catch(() => {});
        rescued.push({ windowId: entry.windowId, targetId: entry.targetId, prevBounds: entry.bounds });
      }
    }

    let opened = null;
    if (seenUserWins.size === 0 && openIfNone) {
      const { targetId } = await this.call("Target.createTarget", {
        url: "chrome://newtab/",
        newWindow: true,
        left: 80,
        top: 60,
        width: 1360,
        height: 880,
      });
      const win = await this.call("Browser.getWindowForTarget", { targetId }).catch(() => null);
      if (win?.windowId) {
        await this.call("Browser.setWindowBounds", {
          windowId: win.windowId,
          bounds: { left: 80, top: 60, width: 1360, height: 880, windowState: "normal" },
        }).catch(() => {});
        await this.call("Browser.setWindowBounds", {
          windowId: win.windowId,
          bounds: { windowState: "maximized" },
        }).catch(() => {});
      }
      await this.call("Target.activateTarget", { targetId }).catch(() => {});
      opened = { windowId: win?.windowId || null, targetId };
    }

    return {
      ok: true,
      userWindowCount: seenUserWins.size,
      rescuedCount: rescued.length,
      rescued,
      opened,
    };
  }

  async closeWorkerWindow() {
    const saved = await this.readWorkerState();
    if (saved?.mode === "main-tabs") {
      return {
        closed: false,
        mode: "main-tabs",
        closedTabs: 0,
        reason: "windowMode=main has no dedicated worker window; refusing to close user main Chrome window (use worker-prune to manage idle GWB tabs)",
      };
    }
    if (!saved?.targetId && !saved?.anchorTargetId && !saved?.windowId) {
      return { closed: false, reason: "no saved worker window" };
    }
    const pages = await this.listPages();
    const ownedPages = await this._collectOwnedWorkerPages(saved, pages);
    if (ownedPages.length === 0) {
      await this.writeWorkerState(null);
      return { closed: false, staleCleaned: true, closedTabs: 0, reason: "stale worker window state cleaned" };
    }
    if (saved.mode === "minimized-worker" && ownedPages.length > 0 && typeof this.call === "function") {
      const curWin = await this.call("Browser.getWindowForTarget", { targetId: ownedPages[0].targetId }).catch(() => null);
      await this._ensureHealthyWorkerNormalBounds(curWin?.windowId || saved.windowId, curWin?.bounds);
    }
    let closedCount = 0;
    for (const p of ownedPages) {
      await this.closeTab(p.targetId);
      closedCount++;
    }
    await this.writeWorkerState(null);
    return { closed: closedCount > 0, closedTabs: closedCount, windowId: saved.windowId || null };
  }

  async _applyMinimizedViewport(sessionId) {
    await this.call("Emulation.setDeviceMetricsOverride", MINIMIZED_VIEWPORT, sessionId).catch(() => {});
  }

  async _spawnTabInsideWindow(spawnerSessionId, windowId, url, { emulateDesktopViewport = false } = {}) {
    const beforeIds = new Set((await this.listPages()).map((p) => p.targetId));
    await this.evalJs(spawnerSessionId, `window.open('about:blank', '_blank'); void 0;`);
    // Chromium's window.open() restores a minimized worker window on Windows; re-minimize immediately
    // so minimized-worker never stays maximized over the user's desktop.
    if (emulateDesktopViewport && windowId) {
      await this.call("Browser.setWindowBounds", {
        windowId,
        bounds: { windowState: "minimized" },
      }).catch(() => {});
    }
    let newTargetId = null;
    for (let i = 0; i < 20 && !newTargetId; i++) {
      await sleep(100);
      const after = await this.listPages();
      for (const p of after) {
        if (beforeIds.has(p.targetId)) continue;
        const w = await this.call("Browser.getWindowForTarget", { targetId: p.targetId }).catch(() => null);
        if (windowId ? w?.windowId === windowId : p.url === "about:blank") {
          newTargetId = p.targetId;
          break;
        }
      }
    }
    if (!newTargetId) {
      throw new BridgeError("WORKER_SPAWN_FAILED", `Failed spawning isolated tab inside worker window ${windowId}`);
    }
    const { sessionId } = await this.attachTab(newTargetId);
    if (emulateDesktopViewport) {
      await this._applyMinimizedViewport(sessionId);
      if (windowId) {
        await this.call("Browser.setWindowBounds", {
          windowId,
          bounds: { windowState: "minimized" },
        }).catch(() => {});
      }
    }
    if (url && url !== "about:blank") {
      await this.navigateTab(sessionId, url);
    }
    return { targetId: newTargetId, sessionId };
  }

  async closeWorkerTab(targetId) {
    if (!targetId) return false;
    const saved = await this.readWorkerState();
    if (saved?.anchorTargetId && saved.anchorTargetId === targetId) {
      return false;
    }
    await this.closeTab(targetId);
    if (saved) {
      const nextTabs = { ...(saved.tabs || {}) };
      for (const [k, v] of Object.entries(nextTabs)) {
        if (v?.targetId === targetId || v === targetId) {
          delete nextTabs[k];
        }
      }
      if (saved.defaultTargetId === targetId) saved.defaultTargetId = null;
      if (saved.targetId === targetId) saved.targetId = saved.anchorTargetId || null;
      saved.tabs = nextTabs;
      await this.writeWorkerState(saved);
    }
    return true;
  }

  async _ensureGhostWindowSafe(saved, refTargetId) {
    if (!saved || saved.mode !== "ghost-worker" || !refTargetId) return saved;
    const win = await this.call("Browser.getWindowForTarget", { targetId: refTargetId }).catch(() => null);
    if (!win?.bounds || isGhostBoundsSafe(win.bounds, { parkedBounds: saved.parkedBounds || null })) return saved;

    // Ghost window drifted into maximized/fullscreen or visible monitor overlap (e.g. DPI/display change or inherited maximize).
    if (win.windowId) {
      const restoreBounds = {
        windowState: "normal",
        width: 1280,
        height: 860,
        ...(Number.isFinite(Number(saved.parkedBounds?.left)) && Number.isFinite(Number(saved.parkedBounds?.top))
          ? { left: Number(saved.parkedBounds.left), top: Number(saved.parkedBounds.top) }
          : {}),
      };
      await this.call("Browser.setWindowBounds", {
        windowId: win.windowId,
        bounds: restoreBounds,
      }).catch(() => {});
    }

    if (process.platform === "win32" && saved.hwnd) {
      const fg = snapshotChromeWindows().fg;
      const recloak = cloakWorkerWindowHwnd(saved.hwnd, fg, {
        width: 1280,
        height: 860,
        rejectIfForeground: true,
      });
      const recheck = await this.call("Browser.getWindowForTarget", { targetId: refTargetId }).catch(() => null);
      const nextParked =
        recloak.ok && recheck?.bounds && Number.isFinite(Number(recheck.bounds.left)) && Number.isFinite(Number(recheck.bounds.top))
          ? { left: Number(recheck.bounds.left), top: Number(recheck.bounds.top) }
          : saved.parkedBounds || null;
      if (recloak.ok && (!recheck?.bounds || isGhostBoundsSafe(recheck.bounds, { parkedBounds: nextParked }))) {
        saved.pos = recloak.pos || saved.pos;
        if (nextParked) saved.parkedBounds = nextParked;
        await this.writeWorkerState(saved);
        return saved;
      }
    }

    // Fail-safe downgrade to minimized-worker so an invisible window NEVER sits over user's browser tabs
    if (win.windowId) {
      await this.call("Browser.setWindowBounds", {
        windowId: win.windowId,
        bounds: { windowState: "minimized" },
      }).catch(() => {});
    }
    saved.mode = "minimized-worker";
    await this.writeWorkerState(saved);
    return saved;
  }

  /**
   * Open or reuse a tab inside the dedicated same-profile background worker window so automation NEVER
   * clutters the user's main Chrome window, NEVER pops to foreground, and avoids Windows
   * minimized-window occlusion throttling via an off-edge click-through ghost worker window.
   *
   * When `tabKey` is provided (e.g. "gemini:<sessionKey>"), allocates and reuses a dedicated tab slot
   * inside the ghost worker window so multiple conversations can stream concurrently without clobbering
   * each other. Without `tabKey`, reuses `defaultTargetId` cleanly without disturbing pooled `tabKey` tabs.
   */
  async _openMainPooledTab(
    url,
    {
      reuseIfUrlStartsWith = null,
      tabKey = null,
      maxPoolTabs = undefined,
      reuseIdleMinAgeMs = REUSE_IDLE_TAB_MIN_AGE_MS,
      settleMs = MAIN_EXTENSION_GROUP_SETTLE_MS,
    } = {}
  ) {
    const effectiveMaxPoolTabs = resolveMaxPoolTabs(maxPoolTabs);
    const pages = await this.listPages();
    const pageMap = new Map(pages.map((p) => [p.targetId, p]));
    const prevSaved = await this.readWorkerState();
    const saved =
      prevSaved?.mode === "main-tabs"
        ? { ...prevSaved }
        : {
            mode: "main-tabs",
            windowId: null,
            anchorTargetId: null,
            targetId: null,
            defaultTargetId: null,
            tabs: {},
            lastPrunedAt: 0,
            createdAt: new Date().toISOString(),
          };

    const tabs = {};
    for (const [k, val] of Object.entries(saved.tabs || {})) {
      const tid = typeof val === "string" ? val : val?.targetId;
      if (tid && pageMap.has(tid)) {
        tabs[k] = typeof val === "object" ? { ...val, targetId: tid } : { targetId: tid, url: pageMap.get(tid).url, lastUsedAt: Date.now() };
      }
    }
    const ownedIds = new Set(Object.values(tabs).map((v) => v.targetId));
    if (saved.defaultTargetId && pageMap.has(saved.defaultTargetId)) ownedIds.add(saved.defaultTargetId);

    const finalizeMainTab = async (targetId, sessionId, { reused, alreadyThere, matchReason, reusedFromTabKey = null }) => {
      if (tabKey) {
        for (const [otherKey, otherInfo] of Object.entries(tabs)) {
          if (otherKey !== tabKey && otherInfo?.targetId === targetId) {
            delete tabs[otherKey];
          }
        }
        tabs[tabKey] = {
          targetId,
          url: alreadyThere ? pageMap.get(targetId)?.url || url : url,
          lastUsedAt: Date.now(),
        };
        if (saved.defaultTargetId === targetId) saved.defaultTargetId = null;
      } else {
        saved.defaultTargetId = targetId;
        saved.targetId = targetId;
      }
      saved.tabs = tabs;
      await this.writeWorkerState(saved);
      return {
        targetId,
        sessionId,
        isWorker: true,
        reused,
        alreadyThere,
        matchReason,
        ...(reusedFromTabKey ? { reusedFromTabKey } : {}),
        windowId: null,
      };
    };

    // 1. Exact tabKey match
    if (tabKey && tabs[tabKey] && pageMap.has(tabs[tabKey].targetId)) {
      const p = pageMap.get(tabs[tabKey].targetId);
      const { targetId, sessionId } = await this.attachTab(p.targetId);
      const alreadyThere = Boolean(reuseIfUrlStartsWith && p.url && p.url.startsWith(reuseIfUrlStartsWith));
      if (!alreadyThere) await this.navigateTab(sessionId, url);
      return finalizeMainTab(targetId, sessionId, { reused: true, alreadyThere, matchReason: "tabKey" });
    }

    // 2. URL-prefix match strictly inside GWB-owned main tabs (never hijacks personal tabs)
    if (reuseIfUrlStartsWith) {
      const match = [...ownedIds]
        .map((id) => pageMap.get(id))
        .find((p) => p && p.url && p.url.startsWith(reuseIfUrlStartsWith));
      if (match) {
        const { targetId, sessionId } = await this.attachTab(match.targetId);
        return finalizeMainTab(targetId, sessionId, { reused: true, alreadyThere: true, matchReason: "urlMatch" });
      }
    }

    // 3. Callers without tabKey reuse defaultTargetId without touching pinned session tabs
    if (!tabKey) {
      const pinnedIds = new Set(Object.values(tabs).map((v) => v.targetId));
      if (saved.defaultTargetId && pageMap.has(saved.defaultTargetId) && !pinnedIds.has(saved.defaultTargetId)) {
        const { targetId, sessionId } = await this.attachTab(saved.defaultTargetId);
        await this.navigateTab(sessionId, url);
        return finalizeMainTab(targetId, sessionId, { reused: true, alreadyThere: false, matchReason: "defaultTab" });
      }
    }

    // 4. Passive idle memory reclamation (reset old idle tabs back to about:blank#gwb-idle so GWB group stays alive)
    const passiveIdleMs = resolveIdleTabTtlMs();
    const nowTs = Date.now();
    if (passiveIdleMs > 0 && nowTs - (Number(saved.lastPrunedAt) || 0) >= PASSIVE_PRUNE_INTERVAL_MS && Object.keys(tabs).length > 0) {
      for (const [idleKey, idleInfo] of Object.entries(tabs)) {
        if (tabKey && idleKey === tabKey) continue;
        const p = pageMap.get(idleInfo.targetId);
        if (!p || nowTs - (Number(idleInfo.lastUsedAt) || 0) < passiveIdleMs) continue;
        if (String(p.url || "").startsWith(GWB_MAIN_IDLE_URL)) continue;
        const activity = await this._probeTabBusyState(idleInfo.targetId);
        if (activity === "idle") {
          if (Object.keys(tabs).length > MAIN_IDLE_KEEP_SLOTS) {
            await this.closeTab(idleInfo.targetId).catch(() => {});
            delete tabs[idleKey];
          } else {
            const { sessionId: rsid } = await this.attachTab(idleInfo.targetId);
            await this.navigateTab(rsid, GWB_MAIN_IDLE_URL).catch(() => {});
            tabs[idleKey] = { ...idleInfo, url: GWB_MAIN_IDLE_URL };
            p.url = GWB_MAIN_IDLE_URL;
          }
        }
      }
      saved.lastPrunedAt = nowTs;
    }

    // 5. Reuse idle blank slots immediately, or oldest pooled tab idle >= reuseIdleMinAgeMs (fail-closed)
    const minAge = Math.max(0, Number(reuseIdleMinAgeMs) || 0);
    const reuseCandidates = Object.entries(tabs)
      .filter(([k, info]) => {
        if (tabKey && k === tabKey) return false;
        const p = pageMap.get(info.targetId);
        if (!p) return false;
        if (String(p.url || "").startsWith("about:blank#gwb-")) return true;
        return nowTs - (Number(info.lastUsedAt) || 0) >= minAge;
      })
      .sort((a, b) => {
        const aBlank = String(pageMap.get(a[1].targetId)?.url || "").startsWith("about:blank#gwb-") ? 0 : 1;
        const bBlank = String(pageMap.get(b[1].targetId)?.url || "").startsWith("about:blank#gwb-") ? 0 : 1;
        if (aBlank !== bBlank) return aBlank - bBlank;
        return (Number(a[1].lastUsedAt) || 0) - (Number(b[1].lastUsedAt) || 0);
      });
    for (const [oldKey, oldInfo] of reuseCandidates) {
      const p = pageMap.get(oldInfo.targetId);
      const isBlank = String(p?.url || "").startsWith("about:blank#gwb-");
      if (!isBlank) {
        const activity = await this._probeTabBusyState(oldInfo.targetId);
        if (activity !== "idle") continue;
      }
      const { targetId, sessionId } = await this.attachTab(oldInfo.targetId);
      await this.navigateTab(sessionId, url);
      delete tabs[oldKey];
      return finalizeMainTab(targetId, sessionId, {
        reused: true,
        alreadyThere: false,
        matchReason: isBlank ? "reusedBlankSlot" : "reusedIdleTab",
        reusedFromTabKey: oldKey,
      });
    }

    // 6. Evict oldest idle slot if pool reached maxPoolTabs
    const tabEntries = Object.entries(tabs);
    if (tabKey && tabEntries.length >= effectiveMaxPoolTabs) {
      tabEntries.sort((a, b) => (a[1].lastUsedAt || 0) - (b[1].lastUsedAt || 0));
      for (const [evictKey, evictInfo] of tabEntries) {
        if (Object.keys(tabs).length < effectiveMaxPoolTabs) break;
        const activity = await this._probeTabBusyState(evictInfo.targetId);
        if (activity === "idle") {
          await this.closeTab(evictInfo.targetId).catch(() => {});
          delete tabs[evictKey];
        }
      }
    }

    // 7. Spawn a brand-new background tab in main Chrome using #gwb-tab-* marker so optional
    // extensions/gwb-tab-group places it into a collapsed "GWB" tab group before navigating away.
    const markerUrl = `${GWB_MAIN_TAB_MARKER_PREFIX}${crypto.randomBytes(4).toString("hex")}`;
    const { targetId, sessionId } = await this.createTab(markerUrl, { background: true });
    if (settleMs > 0) {
      await sleep(settleMs);
    }
    if (url && url !== "about:blank" && url !== markerUrl) {
      await this.navigateTab(sessionId, url);
    }
    return finalizeMainTab(targetId, sessionId, { reused: false, alreadyThere: false, matchReason: "spawnedMain" });
  }

  async openWorkerTab(
    url,
    { reuseIfUrlStartsWith = null, tabKey = null, maxPoolTabs = undefined, reuseIdleMinAgeMs = REUSE_IDLE_TAB_MIN_AGE_MS } = {}
  ) {
    const effectiveMaxPoolTabs = resolveMaxPoolTabs(maxPoolTabs);
    const mode = resolveWindowMode();
    if (mode === "main") {
      return this._openMainPooledTab(url, { reuseIfUrlStartsWith, tabKey, maxPoolTabs: effectiveMaxPoolTabs, reuseIdleMinAgeMs });
    }

    const pages = await this.listPages();
    let saved = await this.readWorkerState();
    const windowPages = await this._collectOwnedWorkerPages(saved, pages);

    // Ensure dedicated worker window + permanent anchor tab exist.
    // Default across all OSes (including Windows) is native CDP `minimized-worker` with desktop viewport
    // emulation + active web lifecycle, which NEVER applies WS_EX_LAYERED to D3D11 DirectComposition Chrome
    // windows (avoiding Chromium GPU compositor hangs/blank windows) and NEVER parks windows off-screen
    // (avoiding Chromium WindowSizer off-screen cascades on newly opened user Chrome windows).
    // Legacy Win32 off-edge ghost cloaking remains opt-in via GWB_WINDOWS_GHOST_CLOAK=1.
    const enableLegacyGhostCloak =
      process.platform === "win32" &&
      ["1", "true", "yes", "on"].includes(String(process.env.GWB_WINDOWS_GHOST_CLOAK || "").trim().toLowerCase());
    let ghost = null;
    if (windowPages.length === 0) {
      const anchorUrl = "about:blank#gwb-anchor";
      const beforeHwnds = enableLegacyGhostCloak ? snapshotChromeWindows() : null;
      const { targetId: anchorTargetId } = await this.call("Target.createTarget", {
        url: anchorUrl,
        newWindow: true,
        background: true,
        left: HEALTHY_WORKER_NORMAL_BOUNDS.left,
        top: HEALTHY_WORKER_NORMAL_BOUNDS.top,
        width: HEALTHY_WORKER_NORMAL_BOUNDS.width,
        height: HEALTHY_WORKER_NORMAL_BOUNDS.height,
        windowState: "minimized",
      });
      const anchorAttached = await this.attachTab(anchorTargetId);

      ghost = { ok: false };
      if (enableLegacyGhostCloak && beforeHwnds) {
        const titleMarker = `gwb-anchor-${crypto.randomBytes(4).toString("hex")}`;
        await this.evalJs(anchorAttached.sessionId, `document.title = ${JSON.stringify(titleMarker)}; void 0;`, {
          timeoutMs: 3000,
        }).catch(() => {});

        let newHwnd = null;
        let fallbackIconicHwnd = null;
        for (let i = 0; i < 15 && !newHwnd; i++) {
          const after = snapshotChromeWindows({ titleMarker });
          if (after.matchedHwnd) {
            newHwnd = after.matchedHwnd;
            break;
          }
          for (const h of after.hwnds) {
            if (!beforeHwnds.hwnds.has(h) && after.iconicHwnds.has(h)) {
              fallbackIconicHwnd = h;
              break;
            }
          }
          if (!newHwnd) await sleep(80);
        }
        const targetHwnd = newHwnd || fallbackIconicHwnd;
        if (targetHwnd) {
          ghost = cloakWorkerWindowHwnd(targetHwnd, beforeHwnds.fg, { width: 1280, height: 860 });
        }
      }

      let win = await this.call("Browser.getWindowForTarget", { targetId: anchorTargetId }).catch(() => null);
      if (!ghost.ok && win?.windowId) {
        if (isWorkerRestoredBoundsAbnormal(win.bounds)) {
          await this._ensureHealthyWorkerNormalBounds(win.windowId, win.bounds);
          win = await this.call("Browser.getWindowForTarget", { targetId: anchorTargetId }).catch(() => win);
        } else if (String(win?.bounds?.windowState || "").toLowerCase() !== "minimized") {
          await this.call("Browser.setWindowBounds", {
            windowId: win.windowId,
            bounds: { windowState: "minimized" },
          }).catch(() => {});
          win = await this.call("Browser.getWindowForTarget", { targetId: anchorTargetId }).catch(() => win);
        }
      }
      let parkedBounds =
        ghost.ok && win?.bounds && String(win.bounds.windowState || "").toLowerCase() === "normal" &&
        Number.isFinite(Number(win.bounds.left)) && Number.isFinite(Number(win.bounds.top))
          ? { left: Number(win.bounds.left), top: Number(win.bounds.top) }
          : null;

      if (ghost.ok && win?.bounds && !isGhostBoundsSafe(win.bounds, { parkedBounds })) {
        if (win.windowId) {
          await this.call("Browser.setWindowBounds", {
            windowId: win.windowId,
            bounds: { windowState: "normal", width: 1280, height: 860 },
          }).catch(() => {});
        }
        if (process.platform === "win32" && ghost.hwnd) {
          ghost = cloakWorkerWindowHwnd(ghost.hwnd, beforeHwnds.fg, { width: 1280, height: 860 });
        }
        win = await this.call("Browser.getWindowForTarget", { targetId: anchorTargetId }).catch(() => win);
        parkedBounds =
          ghost.ok && win?.bounds && String(win.bounds.windowState || "").toLowerCase() === "normal" &&
          Number.isFinite(Number(win.bounds.left)) && Number.isFinite(Number(win.bounds.top))
            ? { left: Number(win.bounds.left), top: Number(win.bounds.top) }
            : null;
        if (!ghost.ok || (win?.bounds && !isGhostBoundsSafe(win.bounds, { parkedBounds }))) {
          if (win?.windowId) {
            await this.call("Browser.setWindowBounds", {
              windowId: win.windowId,
              bounds: { windowState: "minimized" },
            }).catch(() => {});
          }
          ghost = { ok: false, hwnd: ghost.hwnd || null, reason: "cdp-bounds-unsafe-downgraded-to-minimized" };
          parkedBounds = null;
        }
      }
      if (!ghost.ok) {
        await this._applyMinimizedViewport(anchorAttached.sessionId);
      }
      await this.evalJs(
        anchorAttached.sessionId,
        `(() => {
          document.title = 'GWB Worker (Background AI)';
          if (document.body && !document.getElementById('gwb-anchor-info')) {
            document.body.style.cssText = 'font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;';
            const d = document.createElement('div');
            d.id = 'gwb-anchor-info';
            d.style.cssText = 'max-width:480px;padding:24px 28px;border:1px solid #334155;border-radius:12px;background:#1e293b;line-height:1.6;';
            const h = document.createElement('div');
            h.textContent = 'Google Web Bridge — Background Worker';
            h.style.cssText = 'font-size:16px;font-weight:600;margin-bottom:8px;color:#f8fafc;';
            const p = document.createElement('div');
            p.textContent = 'Managed isolated window for Gemini / Drive / Flow / NotebookLM automation. Keep minimized; closes automatically when idle.';
            p.style.cssText = 'font-size:13px;color:#94a3b8;';
            d.append(h, p);
            document.body.appendChild(d);
          }
        })()`,
        { timeoutMs: 3000 }
      ).catch(() => {});

      saved = {
        mode: ghost.ok ? "ghost-worker" : "minimized-worker",
        windowId: win?.windowId || null,
        anchorTargetId,
        targetId: anchorTargetId,
        defaultTargetId: null,
        tabs: {},
        hwnd: ghost.hwnd || null,
        pos: ghost.pos || null,
        parkedBounds,
        createdAt: new Date().toISOString(),
      };
      await this.writeWorkerState(saved);
      windowPages.push({ targetId: anchorTargetId, url: anchorUrl, title: "" });
    } else if (saved?.mode === "ghost-worker") {
      const refTargetId =
        (saved.anchorTargetId && windowPages.some((p) => p.targetId === saved.anchorTargetId) ? saved.anchorTargetId : null) ||
        windowPages[0]?.targetId;
      saved = await this._ensureGhostWindowSafe(saved, refTargetId);
    } else if (saved?.mode === "minimized-worker" && saved.windowId) {
      const refTargetId =
        (saved.anchorTargetId && windowPages.some((p) => p.targetId === saved.anchorTargetId) ? saved.anchorTargetId : null) ||
        windowPages[0]?.targetId;
      if (refTargetId) {
        const win = await this.call("Browser.getWindowForTarget", { targetId: refTargetId }).catch(() => null);
        if (win?.windowId && String(win?.bounds?.windowState || "").toLowerCase() !== "minimized") {
          await this.call("Browser.setWindowBounds", {
            windowId: win.windowId,
            bounds: { windowState: "minimized" },
          }).catch(() => {});
        }
      }
    }

    const pageMap = new Map(windowPages.map((p) => [p.targetId, p]));
    const spawnerTargetId =
      (saved.anchorTargetId && pageMap.has(saved.anchorTargetId) ? saved.anchorTargetId : null) ||
      windowPages[0].targetId;

    // Normalize pooled tabs and drop stale targetIds no longer open
    const tabs = {};
    for (const [k, val] of Object.entries(saved.tabs || {})) {
      const tid = typeof val === "string" ? val : val?.targetId;
      if (tid && pageMap.has(tid)) {
        tabs[k] = typeof val === "object" ? val : { targetId: tid, url: pageMap.get(tid).url, lastUsedAt: Date.now() };
      }
    }

    let pickedPage = null;
    let pickedReason = "spawned";

    // 1. Exact tabKey match inside ghost worker window
    if (tabKey && tabs[tabKey] && pageMap.has(tabs[tabKey].targetId)) {
      pickedPage = pageMap.get(tabs[tabKey].targetId);
      pickedReason = "tabKey";
    }

    // 2. Live URL-prefix match inside ghost worker window (e.g. pollGeminiSession by conversationUrl)
    if (!pickedPage && reuseIfUrlStartsWith) {
      pickedPage = windowPages.find(
        (p) => p.targetId !== saved.anchorTargetId && p.url && p.url.startsWith(reuseIfUrlStartsWith)
      );
      if (pickedPage) pickedReason = "urlMatch";
    }

    // 3. Legacy single-tab caller (no tabKey): reuse defaultTargetId without touching pooled tabKey slots
    if (!pickedPage && !tabKey) {
      const pinnedIds = new Set(Object.values(tabs).map((v) => v.targetId));
      const candidateId =
        (saved.defaultTargetId && pageMap.has(saved.defaultTargetId) && !pinnedIds.has(saved.defaultTargetId)
          ? saved.defaultTargetId
          : null) ||
        (saved.targetId && saved.targetId !== saved.anchorTargetId && pageMap.has(saved.targetId) && !pinnedIds.has(saved.targetId)
          ? saved.targetId
          : null);
      if (candidateId) {
        pickedPage = pageMap.get(candidateId);
        pickedReason = "defaultTab";
      }
    }

    const needsViewportOverride = saved?.mode !== "ghost-worker";

    if (pickedPage) {
      const { targetId, sessionId } = await this.attachTab(pickedPage.targetId);
      if (needsViewportOverride) {
        await this._applyMinimizedViewport(sessionId);
      }
      const alreadyThere = Boolean(
        reuseIfUrlStartsWith && pickedPage.url && pickedPage.url.startsWith(reuseIfUrlStartsWith)
      );
      if (!alreadyThere) {
        await this.navigateTab(sessionId, url);
      }
      if (tabKey) {
        for (const [otherKey, otherInfo] of Object.entries(tabs)) {
          if (otherKey !== tabKey && otherInfo?.targetId === targetId) {
            delete tabs[otherKey];
          }
        }
        tabs[tabKey] = { targetId, url: alreadyThere ? pickedPage.url : url, lastUsedAt: Date.now() };
      } else {
        saved.defaultTargetId = targetId;
        saved.targetId = targetId;
      }
      saved.tabs = tabs;
      await this.writeWorkerState(saved);
      return {
        targetId,
        sessionId,
        isWorker: true,
        reused: true,
        alreadyThere,
        matchReason: pickedReason,
        windowId: saved.windowId || null,
      };
    }

    // Passive zombie-tab cleanup: at most once every 5 min, close pooled tabs idle >= idleTabTtlMs (default 45m) and confirmed not busy
    const passiveIdleMs = resolveIdleTabTtlMs();
    const nowTs = Date.now();
    if (passiveIdleMs > 0 && nowTs - (Number(saved.lastPrunedAt) || 0) >= PASSIVE_PRUNE_INTERVAL_MS && Object.keys(tabs).length > 0) {
      const newestByTarget = new Map();
      for (const [k, info] of Object.entries(tabs)) {
        if (!info?.targetId) continue;
        const cur = newestByTarget.get(info.targetId);
        if (!cur || (Number(info.lastUsedAt) || 0) >= cur.lastUsedAt) {
          newestByTarget.set(info.targetId, { key: k, lastUsedAt: Number(info.lastUsedAt) || 0 });
        }
      }
      for (const [idleKey, idleInfo] of Object.entries(tabs)) {
        if (tabKey && idleKey === tabKey) continue;
        const idlePage = pageMap.get(idleInfo.targetId);
        if (!idlePage || newestByTarget.get(idleInfo.targetId)?.key !== idleKey) {
          delete tabs[idleKey];
          continue;
        }
        if (nowTs - (Number(idleInfo.lastUsedAt) || 0) < passiveIdleMs) continue;
        const activity = await this._probeTabBusyState(idleInfo.targetId);
        if (activity === "idle") {
          await this.closeTab(idleInfo.targetId).catch(() => {});
          delete tabs[idleKey];
        }
      }
      saved.lastPrunedAt = nowTs;
    }

    // Enforce bounded pool size by evicting oldest idle pooled tab if needed
    const tabEntries = Object.entries(tabs);
    if (tabKey && tabEntries.length >= effectiveMaxPoolTabs) {
      tabEntries.sort((a, b) => (a[1].lastUsedAt || 0) - (b[1].lastUsedAt || 0));
      for (const [evictKey, evictInfo] of tabEntries) {
        if (Object.keys(tabs).length < effectiveMaxPoolTabs) break;
        const evictPage = pageMap.get(evictInfo.targetId);
        if (!evictPage) {
          delete tabs[evictKey];
          continue;
        }
        const activity = await this._probeTabBusyState(evictInfo.targetId);
        if (activity === "idle") {
          await this.closeTab(evictInfo.targetId);
          delete tabs[evictKey];
        }
      }
    }

    // Zero-flash reuse: inside minimized-worker on Windows, Chromium's window.open() temporarily restores
    // the minimized window onto the user's screen. Navigating an already-open idle pooled tab in-place
    // avoids calling window.open() completely while keeping permanent /app/<id> URLs safe in sessions.json.
    if (needsViewportOverride && saved?.mode === "minimized-worker" && Object.keys(tabs).length > 0) {
      const minAge = Math.max(0, Number(reuseIdleMinAgeMs) || 0);
      const candidates = Object.entries(tabs)
        .filter(([k, info]) => {
          if (tabKey && k === tabKey) return false;
          if (!info?.targetId || info.targetId === saved.anchorTargetId) return false;
          if (!pageMap.has(info.targetId)) return false;
          return nowTs - (Number(info.lastUsedAt) || 0) >= minAge;
        })
        .sort((a, b) => (Number(a[1].lastUsedAt) || 0) - (Number(b[1].lastUsedAt) || 0));
      for (const [oldKey, oldInfo] of candidates) {
        const activity = await this._probeTabBusyState(oldInfo.targetId);
        if (activity !== "idle") continue;
        const { targetId: reuseTargetId, sessionId: reuseSessionId } = await this.attachTab(oldInfo.targetId);
        await this._applyMinimizedViewport(reuseSessionId);
        await this.navigateTab(reuseSessionId, url);
        delete tabs[oldKey];
        for (const [otherKey, otherInfo] of Object.entries(tabs)) {
          if (otherInfo?.targetId === reuseTargetId && (!tabKey || otherKey !== tabKey)) {
            delete tabs[otherKey];
          }
        }
        if (tabKey) {
          tabs[tabKey] = { targetId: reuseTargetId, url, lastUsedAt: Date.now() };
        } else {
          saved.defaultTargetId = reuseTargetId;
          saved.targetId = reuseTargetId;
        }
        saved.tabs = tabs;
        await this.writeWorkerState(saved);
        return {
          targetId: reuseTargetId,
          sessionId: reuseSessionId,
          isWorker: true,
          reused: true,
          alreadyThere: false,
          matchReason: "reusedIdleTab",
          reusedFromTabKey: oldKey,
          windowId: saved.windowId || null,
        };
      }
    }

    const { sessionId: spawnerSessionId } = await this.attachTab(spawnerTargetId);
    const { targetId, sessionId } = await this._spawnTabInsideWindow(spawnerSessionId, saved.windowId, url, {
      emulateDesktopViewport: needsViewportOverride,
    });
    if (tabKey) {
      tabs[tabKey] = { targetId, url, lastUsedAt: Date.now() };
    } else {
      saved.defaultTargetId = targetId;
      saved.targetId = targetId;
    }
    saved.tabs = tabs;
    await this.writeWorkerState(saved);
    return {
      targetId,
      sessionId,
      isWorker: true,
      reused: false,
      alreadyThere: false,
      matchReason: "spawned",
      windowId: saved.windowId || null,
      ghost,
    };
  }

  async navigateTab(sessionId, url, { timeoutMs = 60000 } = {}) {
    await this.call("Page.enable", {}, sessionId, timeoutMs);
    // Auto-accept any beforeunload dialog (e.g. Drive post-upload or Gemini draft prompt)
    // so Page.navigate never stalls waiting for a modal confirmation in the ghost window.
    const offDialog = this.on("Page.javascriptDialogOpening", (params, sid) => {
      if (sid === sessionId && params?.type === "beforeunload") {
        this.call("Page.handleJavaScriptDialog", { accept: true }, sessionId).catch(() => {});
      }
    });
    try {
      await this.call("Page.navigate", { url }, sessionId, timeoutMs);
    } finally {
      offDialog();
    }
  }

  async closeTab(targetId) {
    if (!targetId) return;
    this.attachedSessions.delete(targetId);
    await this.call("Target.closeTarget", { targetId }).catch(() => {});
  }

  async evalJs(sessionId, expression, { timeoutMs = 30000, awaitPromise = true } = {}) {
    const res = await this.call(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise, userGesture: true },
      sessionId,
      timeoutMs
    );
    if (res?.exceptionDetails) {
      const txt =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        JSON.stringify(res.exceptionDetails);
      throw new BridgeError("JS_EVAL_ERROR", txt);
    }
    return res?.result?.value;
  }

  /**
   * Perform a trusted CDP mouse click at the center of an element found by jsFinder.
   * Needed for Radix UI popovers (e.g. Google Flow 设置触发器) that ignore synthetic el.click().
   */
  async clickElement(sessionId, jsFinder) {
    const rect = await this.evalJs(
      sessionId,
      `(() => {
        const el = (${jsFinder});
        if (!el) return null;
        el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
      })()`
    );
    if (!rect || rect.w <= 0 || rect.h <= 0) return false;
    await this.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y }, sessionId);
    await this.call("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 }, sessionId);
    await this.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 }, sessionId);
    return true;
  }

  async waitForCondition(sessionId, jsPredicateExpr, { timeoutMs = 45000, pollMs = 500, label = "page ready" } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const val = await this.evalJs(sessionId, jsPredicateExpr, { timeoutMs: 12000 });
        if (val) return val;
      } catch {
        // page may be navigating/hydrating
      }
      await sleep(pollMs);
    }
    throw new BridgeError("WAIT_TIMEOUT", `Timed out waiting for ${label} (${timeoutMs}ms)`);
  }

  /**
   * Hard compliance guard: detects reCAPTCHA/WAF/unusual-activity prompts and halts immediately.
   * Never attempts to solve, click through, or bypass any anti-bot verification.
   */
  async assertNoRecaptchaOrBlock(sessionId) {
    const check = await this.evalJs(
      sessionId,
      `(() => {
        const patterns = [
          /无法连接到\\s*reCAPTCHA/i,
          /couldn'?t connect to reCAPTCHA/i,
          /verify you are human/i,
          /unusual traffic/i,
          /异常流量/,
          /请完成安全验证/,
          /i'?m not a robot/i
        ];
        const recaptchaFrame = [...document.querySelectorAll('iframe[src*="recaptcha/api2/bframe"], iframe[title*="recaptcha challenge" i]')].some((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 120 && r.height > 120;
        });
        const isSorry = /\\/sorry\\//i.test(location.href);
        const isAuthRedirect = /accounts\\.google\\.com\\/(?:ServiceLogin|v3\\/signin|InteractiveLogin|AccountChooser)/i.test(location.href);
        const isSorryOrAuth = isSorry || isAuthRedirect;
        const hasHealthyShell = !!(
          document.querySelector('rich-textarea, model-response, [data-test-id="model-response"], [data-testid="create-artifact-tile"], .quick-action-card, button[aria-label*="设置触发器"], button[aria-label*="Settings" i]')
        );
        // Check visible modal/alert dialogs always, and full body text whenever the app shell isn't healthy (or on /sorry/)
        const modalText = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')]
          .map((d) => d.textContent || '')
          .join(' ')
          .slice(0, 4000);
        let hit = patterns.find((p) => p.test(modalText));
        if (!hit && (!hasHealthyShell || isSorryOrAuth)) {
          const clone = document.body ? document.body.cloneNode(true) : null;
          if (clone) {
            for (const el of clone.querySelectorAll('script, style, noscript, model-response, [data-test-id="model-response"], user-query, [data-test-id="user-query"], bard-sidenav, mat-sidenav, [role="navigation"], conversations-list, rich-textarea, pre, code')) {
              el.remove();
            }
          }
          const bodyText = (clone ? (clone.textContent || '') : (document.body?.innerText || '')).slice(0, 6000);
          hit = patterns.find((p) => p.test(bodyText));
        }
        return { hit: hit ? hit.toString() : null, recaptchaFrame, isSorry, isAuthRedirect, isSorryOrAuth, hasHealthyShell, url: location.href };
      })()`,
      { timeoutMs: 20000 }
    );
    if (check?.isAuthRedirect && !check?.hit && !check?.recaptchaFrame && !check?.isSorry) {
      throw new BridgeError(
        "AUTH_EXPIRED",
        `Stopped immediately: Google session expired or sign-in required on ${check.url}. Please sign in to Google in the Chrome window and retry.`,
        check
      );
    }
    if (check?.hit || check?.recaptchaFrame || check?.isSorry) {
      throw new BridgeError(
        "BLOCKED_RECAPTCHA",
        `Stopped immediately: anti-bot/reCAPTCHA/auth gate detected on ${check.url} (${check.hit || (check.recaptchaFrame ? "visible challenge frame" : "sorry redirect")}). Please check proxy rules or resolve manually in the visible Chrome window.`,
        check
      );
    }
  }

  /**
   * Direct CDP file injection via DOM.setFileInputFiles (bypasses OS dialog & workspace restrictions).
   */
  async uploadFiles(
    sessionId,
    filePaths,
    selectors = [
      'input.hidden-local-file-upload-button[type="file"]',
      'input.hidden-file-input[type="file"]',
      'input[type="file"]:not([accept*="image"])',
      'input[type="file"]',
    ]
  ) {
    const absFiles = filePaths.map((p) => {
      const abs = path.resolve(p);
      if (!fs.existsSync(abs)) {
        throw new BridgeError("FILE_NOT_FOUND", `Upload file does not exist: ${abs}`);
      }
      return abs;
    });

    await this.call("DOM.enable", {}, sessionId);
    const { root } = await this.call("DOM.getDocument", { depth: -1, pierce: true }, sessionId);

    let nodeId = 0;
    let matchedSelector = null;
    for (const sel of selectors) {
      try {
        const res = await this.call("DOM.querySelector", { nodeId: root.nodeId, selector: sel }, sessionId);
        if (res?.nodeId > 0) {
          nodeId = res.nodeId;
          matchedSelector = sel;
          break;
        }
      } catch {
        // try next selector
      }
    }

    if (!nodeId) {
      throw new BridgeError("FILE_INPUT_NOT_FOUND", `No matching <input type="file"> found (tried: ${selectors.join(", ")})`);
    }
    await this.call("DOM.setFileInputFiles", { nodeId, files: absFiles }, sessionId);
    return { ok: true, matchedSelector, files: absFiles };
  }

  /**
   * Fetch same-origin authenticated binary media from inside the browser page and write directly to disk.
   */
  async downloadSameOriginToFile(sessionId, url, destPath, { timeoutMs = 120000 } = {}) {
    const payload = await this.evalJs(
      sessionId,
      `(async () => {
        const resp = await fetch(${JSON.stringify(url)}, { credentials: 'include' });
        if (!resp.ok) return { ok: false, status: resp.status };
        const buf = await resp.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return {
          ok: true,
          mime: resp.headers.get('content-type') || 'application/octet-stream',
          size: bytes.length,
          b64: btoa(bin)
        };
      })()`,
      { timeoutMs }
    );
    if (!payload?.ok || !payload.b64) {
      throw new BridgeError("MEDIA_FETCH_FAILED", `Failed fetching ${url} (HTTP ${payload?.status ?? "?"})`);
    }
    const raw = Buffer.from(payload.b64, "base64");
    await fsp.mkdir(path.dirname(path.resolve(destPath)), { recursive: true });
    await fsp.writeFile(destPath, raw);
    return { path: path.resolve(destPath), mime: payload.mime, bytes: raw.length };
  }

  /**
   * Intercept a browser-triggered download strictly scoped to a single tab (sessionId)
   * using per-tab Page.setDownloadBehavior + an isolated ephemeral staging directory inside
   * downloadDir (never uses Browser.setDownloadBehavior, never touches user downloads in other tabs,
   * never hangs when overwriting existing filenames, and sanitizes filenames before atomic move).
   */
  async capturePageDownload(
    sessionId,
    downloadDir,
    triggerFn,
    { timeoutMs = 120000, expectedExts = null, avoidNames = null } = {}
  ) {
    const absDir = path.resolve(downloadDir);
    await fsp.mkdir(absDir, { recursive: true });
    const stageDir = path.join(absDir, `.gwb-dl-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
    await fsp.mkdir(stageDir, { recursive: true });

    await this.call("Page.enable", {}, sessionId);
    await this.call(
      "Page.setDownloadBehavior",
      { behavior: "allow", downloadPath: stageDir },
      sessionId
    );

    const extSet = expectedExts ? new Set(expectedExts.map((e) => e.toLowerCase())) : null;
    const isTempDownload = (name) =>
      name.endsWith(".crdownload") || name.endsWith(".tmp") || name.endsWith(".part") || name.endsWith(".com.google.Chrome");
    const isWanted = (name) => {
      if (isTempDownload(name)) return false;
      if (extSet) return extSet.has(path.extname(name).toLowerCase());
      return true;
    };

    try {
      await triggerFn();
      const deadline = Date.now() + timeoutMs;
      let candidate = null;
      let stableSize = -1;
      let stableTicks = 0;

      while (Date.now() < deadline) {
        await sleep(500);
        const curFiles = fs.existsSync(stageDir) ? fs.readdirSync(stageDir) : [];
        const downloading = curFiles.some(isTempDownload);
        const ready = curFiles.filter(isWanted);
        if (ready.length > 0 && !downloading) {
          const picked = path.join(stageDir, ready[ready.length - 1]);
          const st = await fsp.stat(picked).catch(() => null);
          if (st && st.size > 0) {
            if (candidate === picked && st.size === stableSize) {
              stableTicks++;
            } else {
              stableSize = st.size;
              stableTicks = 0;
              candidate = picked;
            }
            if (stableTicks >= 2) {
              let safeName = sanitizeDownloadFilename(path.basename(candidate));
              if (avoidNames instanceof Set) {
                const ext = path.extname(safeName);
                const stem = safeName.slice(0, safeName.length - ext.length) || "artifact";
                let suffix = 2;
                while (avoidNames.has(safeName.toLowerCase())) {
                  safeName = `${stem}-${suffix++}${ext}`;
                }
                avoidNames.add(safeName.toLowerCase());
              }
              const finalPath = path.resolve(absDir, safeName);
              const relCheck = path.relative(absDir, finalPath);
              if (relCheck === ".." || relCheck.startsWith("../") || relCheck.startsWith("..\\") || path.isAbsolute(relCheck)) {
                throw new BridgeError("DOWNLOAD_PATH_UNSAFE", `Blocked unsafe download path: ${safeName}`);
              }
              await fsp.rename(candidate, finalPath).catch(async () => {
                await fsp.copyFile(candidate, finalPath);
                await fsp.rm(candidate, { force: true }).catch(() => {});
              });
              return {
                path: finalPath,
                filename: safeName,
                bytes: st.size,
              };
            }
          }
        }
      }
      throw new BridgeError("DOWNLOAD_TIMEOUT", `Timed out waiting for page download in ${absDir} (${timeoutMs}ms)`);
    } finally {
      await this.call("Page.setDownloadBehavior", { behavior: "default" }, sessionId).catch(() => {});
      await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
