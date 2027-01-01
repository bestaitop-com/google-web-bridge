import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { BRIDGE_HOME, isPidAlive, sleep, withBridgeLock } from "./lock.mjs";
import { hasActiveTabLeases, isTabLeased } from "./tab-lease.mjs";
import { isGhostBoundsSafe, isStrayUserUrlInWorker, isUserWindowBoundsAbnormal } from "./win-ghost.mjs";

export function readDaemonVersion(pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../package.json")) {
  try {
    return JSON.parse(fs.readFileSync(pkgPath, "utf8")).version || "unknown";
  } catch {
    return "unknown";
  }
}

const DAEMON_VERSION = readDaemonVersion();
const MAX_LINE_BUFFER_CHARS = 256 * 1024 * 1024; // allows large lossless WAV/PNG base64 payloads
const WS_URL_CHECK_THROTTLE_MS = 2000;
const WORKER_BUSY_CHECK_EXPR = `(() => {
  if (document.readyState !== "complete") return null;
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
})()`;

export function computeDaemonCodeFingerprint() {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const files = ["daemon.mjs", "cdp.mjs", "state.mjs", "win-ghost.mjs", "lock.mjs", "tab-lease.mjs"];
  const parts = [DAEMON_VERSION];
  for (const name of files) {
    try {
      const st = fs.statSync(path.join(dir, name));
      parts.push(`${name}:${st.size}:${Math.trunc(st.mtimeMs)}`);
    } catch {
      parts.push(`${name}:missing`);
    }
  }
  return crypto.createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
}

const LOCAL_CODE_FINGERPRINT = computeDaemonCodeFingerprint();

// Clients and the daemon must use the same browser identity without persisting its WebSocket URL.
export function browserInstanceKey(wsUrl) {
  if (typeof wsUrl !== "string" || !wsUrl) return null;
  return crypto.createHash("sha256").update(wsUrl).digest("hex").slice(0, 24);
}

export function workerLockName(browserKey, mode) {
  if (!/^[a-f0-9]{24}$/.test(browserKey) || (mode !== "worker" && mode !== "main")) {
    throw new Error("Invalid worker browser key or window mode");
  }
  return `worker-window.${browserKey}.${mode}`;
}

export function workerStatePath(browserKey, mode) {
  return path.join(BRIDGE_HOME, `${workerLockName(browserKey, mode)}.json`);
}

export function isRegisteredWorkerTarget(saved, targetId) {
  if (!saved || typeof targetId !== "string" || !targetId) return false;
  if (saved.anchorTargetId === targetId || saved.defaultTargetId === targetId || saved.targetId === targetId) return true;
  return Object.values(saved.tabs || {}).some((tab) => (typeof tab === "string" ? tab : tab?.targetId) === targetId);
}

export function getDaemonStateFile(override = null) {
  if (override || process.env.GWB_DAEMON_STATE_FILE) return override || process.env.GWB_DAEMON_STATE_FILE;
  let endpoint = process.env.GWB_CHROME_WS_URL;
  if (!endpoint && process.env.GWB_DEVTOOLS_PORT_FILE) {
    const portFile = path.resolve(process.env.GWB_DEVTOOLS_PORT_FILE);
    endpoint = process.platform === "win32" ? portFile.toLowerCase() : portFile;
  }
  return path.join(BRIDGE_HOME, endpoint ? `daemon.${browserInstanceKey(endpoint)}.json` : "daemon.json");
}

function safeTokenEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function writeLine(socket, obj) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  try {
    socket.write(JSON.stringify(obj) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

async function readDaemonState(stateFile) {
  try {
    const raw = await fsp.readFile(stateFile, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !parsed.port || !parsed.token) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeStateAtomic(stateFile, data) {
  await fsp.mkdir(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  try {
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    await fsp.chmod(tmp, 0o600).catch(() => {});
    await fsp.rename(tmp, stateFile);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export async function clearWorkerState(file) {
  // A tombstone prevents readers from falling back to the old, shared worker registration.
  const legacy = path.join(path.dirname(file), "worker-window.json");
  if (file !== legacy && fs.existsSync(legacy)) {
    await writeStateAtomic(file, null);
    return;
  }
  await fsp.rm(file, { force: true });
}

async function removeDaemonStateIfOwned(stateFile, pid, token) {
  try {
    const cur = await readDaemonState(stateFile);
    if (cur && cur.pid === pid && safeTokenEqual(cur.token, token)) {
      await fsp.rm(stateFile, { force: true }).catch(() => {});
    }
  } catch {
    // ignore cleanup error
  }
}

export function redactWsUrl(wsUrl) {
  if (!wsUrl || typeof wsUrl !== "string") return wsUrl ?? null;
  return wsUrl.replace(/(\/devtools\/(?:browser|page)\/)[^/?#]+/i, "$1<redacted>");
}

async function defaultUpstreamFactory(connectTimeoutMs = 90000) {
  const { readChromeWsUrl } = await import("./cdp.mjs");
  const info = readChromeWsUrl();
  const safeWsUrl = redactWsUrl(info.wsUrl);
  const ws = new WebSocket(info.wsUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      const err = new Error(
        `Timed out waiting for Chrome CDP (${safeWsUrl}) after ${connectTimeoutMs}ms. ` +
          `If Chrome showed "要允许远程调试吗？ / Allow remote debugging?", click Allow and retry.`
      );
      err.code = "CDP_CONNECT_TIMEOUT";
      reject(err);
    }, connectTimeoutMs);
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
    ws.addEventListener(
      "error",
      (ev) => {
        clearTimeout(timer);
        const err = new Error(
          `Failed to connect to Chrome CDP (${safeWsUrl}): ${ev?.message || "socket error or user cancelled"}`
        );
        err.code = "CDP_CONNECT_ERROR";
        reject(err);
      },
      { once: true }
    );
  });
  return { ws, wsUrl: info.wsUrl, port: info.port };
}

async function defaultGetWsUrl() {
  try {
    const { readChromeWsUrl } = await import("./cdp.mjs");
    return readChromeWsUrl().wsUrl;
  } catch {
    return null;
  }
}

/**
 * Single-instance local CDP WebSocket multiplexer (NDJSON over 127.0.0.1 loopback TCP).
 * Holds ONE upstream browser-level WebSocket to Chrome so Chrome 144+ prompts
 * "Allow remote debugging?" once per browser session across MCP, CLI, and scripts.
 */
export async function createDaemonServer({
  stateFile = getDaemonStateFile(),
  host = "127.0.0.1",
  port = 0,
  token = crypto.randomBytes(24).toString("hex"),
  upstreamFactory = null,
  getCurrentWsUrl = null,
  connectTimeoutMs = 90000,
  heartbeatMs = 30000,
  heartbeatTimeoutMs = 30000,
  heartbeatMaxMisses = 10,
  enableWindowGuard = null,
  workerStateFile = null,
  orphanGraceMs = 4000,
  orphanRecentUseCooldownMs = 90000,
  idleWorkerWindowCloseMs = 15 * 60 * 1000,
} = {}) {
  const isCustomUpstream = typeof upstreamFactory === "function";
  const openUpstream = isCustomUpstream ? upstreamFactory : defaultUpstreamFactory;
  const resolveWsUrl = typeof getCurrentWsUrl === "function" ? getCurrentWsUrl : isCustomUpstream ? () => null : defaultGetWsUrl;
  const windowGuardEnabled =
    enableWindowGuard !== null && enableWindowGuard !== undefined
      ? Boolean(enableWindowGuard)
      : !isCustomUpstream;

  const startedAt = new Date().toISOString();
  let upstream = null;
  let upstreamWsUrl = null;
  let upstreamBrowserKey = null;
  let upstreamConnecting = null;
  let upstreamConnectCount = 0;
  let totalClientsServed = 0;
  let totalCallsForwarded = 0;
  let lastConnectError = null;
  let lastConnectFailedAt = null;
  let seq = 1;
  let closing = false;
  let boundPort = port;
  let heartbeatMisses = 0;
  let heartbeatInFlight = false;

  const clients = new Set();
  const inflight = new Map(); // upstreamId -> { client, clientId, method, detachSessionId?, internalResolve?, internalReject?, timer? }
  const sessionSubscribers = new Map(); // sessionId -> Set<client> (reference-counted across concurrent clients)
  let lastWsUrlCheckAt = 0;

  // User windows are observed only. Repairs belong to the explicit worker-rescue command.
  let reapedOrphanWorkers = 0;
  let reapedEmptyIdleWorkers = 0;
  let emptyWorker = null;
  let hadNormalUserWindow = false;
  let orphanCheckTimer = null;
  let scanningUpstream = null;
  let guardScans = 0;
  const seenUserWindowIds = new Set();
  const abnormalUserWindowIds = new Set();
  const untrackedWorkerTabIds = new Set();

  function guardConnected(ws) {
    return !closing && ws === upstream && ws?.readyState === 1;
  }

  async function readWorkerStateForGuard(browserKey) {
    const file = workerStateFile || workerStatePath(browserKey, "worker");
    let raw;
    try {
      raw = await fsp.readFile(file, "utf8");
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
    const saved = JSON.parse(raw);
    if (
      (saved?.mode !== "ghost-worker" && saved?.mode !== "minimized-worker") ||
      !Number.isInteger(saved.windowId) ||
      typeof saved.anchorTargetId !== "string" ||
      !saved.anchorTargetId ||
      (saved.browserKey !== undefined && saved.browserKey !== browserKey)
    ) return null;
    return { file, raw, saved, browserKey };
  }

  function callUpstreamInternal(method, params = {}, timeoutMs = 6000, sessionId = undefined) {
    if (!upstream || upstream.readyState !== 1) {
      return Promise.reject(new Error("Upstream Chrome CDP not connected"));
    }
    const uid = seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (inflight.delete(uid)) {
          reject(new Error(`Internal CDP timeout (${timeoutMs}ms) on ${method}`));
        }
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      inflight.set(uid, {
        internalResolve: resolve,
        internalReject: reject,
        timer,
      });
      const payload = { id: uid, method, params };
      if (sessionId) payload.sessionId = sessionId;
      if (!sendUpstreamRaw(payload)) {
        clearTimeout(timer);
        inflight.delete(uid);
        reject(new Error(`Failed sending internal CDP ${method}`));
      }
    });
  }

  function observeWindow(saved, { windowId, bounds, targetId, openerId }) {
    if (!windowId) return;
    if (windowId === saved?.windowId) {
      if (!isRegisteredWorkerTarget(saved, targetId)) untrackedWorkerTabIds.add(targetId);
      return;
    }
    hadNormalUserWindow = true;
    seenUserWindowIds.add(windowId);
    if (isUserWindowBoundsAbnormal(bounds, {
      parkedBounds: saved?.mode === "ghost-worker" ? saved.parkedBounds : null,
      hasOpener: Boolean(openerId),
    })) {
      abnormalUserWindowIds.add(windowId);
    }
  }

  async function inspectPageTargetForGuard(page) {
    const ws = upstream;
    if (!guardConnected(ws) || !page.targetId) return;
    const worker = await readWorkerStateForGuard(upstreamBrowserKey);
    if (!guardConnected(ws)) return;
    const win = await callUpstreamInternal("Browser.getWindowForTarget", { targetId: page.targetId });
    if (guardConnected(ws) && win?.windowId) observeWindow(worker?.saved, { ...page, ...win });
  }

  async function listWindowPages(ws) {
    if (!guardConnected(ws)) return null;
    const response = await callUpstreamInternal("Target.getTargets");
    if (!Array.isArray(response?.targetInfos)) return null;
    const pages = [];
    for (const target of response.targetInfos) {
      if (!target?.type || typeof target.targetId !== "string" || !target.targetId || !guardConnected(ws)) return null;
      if (target.type !== "page") continue;
      const win = await callUpstreamInternal("Browser.getWindowForTarget", { targetId: target.targetId });
      if (!Number.isInteger(win?.windowId)) return null;
      pages.push({ ...target, windowId: win.windowId, bounds: win.bounds });
    }
    return guardConnected(ws) ? pages : null;
  }

  // null means ownership is uncertain. An empty array means every registered target is gone.
  function ownedWorkerPages(saved, pages) {
    const owned = [];
    for (const page of pages) {
      const registered = isRegisteredWorkerTarget(saved, page.targetId);
      if (page.windowId !== saved.windowId) {
        if (registered) return null;
        continue;
      }
      if (!registered || page.attached) return null;
      if (page.targetId === saved.anchorTargetId) {
        if (page.url !== (saved.anchorUrl || "about:blank#gwb-anchor")) return null;
        const hidden = saved.mode === "minimized-worker"
          ? page.bounds?.windowState === "minimized"
          : page.bounds && isGhostBoundsSafe(page.bounds, { parkedBounds: saved.parkedBounds });
        if (!hidden) return null;
      } else {
        const site = new URL(page.url);
        if (site.protocol !== "https:" || isStrayUserUrlInWorker(page.url)) return null;
        const tab = Object.values(saved.tabs || {}).find((info) => info?.targetId === page.targetId);
        if (tab?.url && new URL(tab.url).origin !== site.origin) return null;
      }
      owned.push(page);
    }
    if (owned.length && !owned.some((p) => p.targetId === saved.anchorTargetId)) return null;
    return owned;
  }

  async function workerTabIsIdle(ws, targetId) {
    const attached = await callUpstreamInternal("Target.attachToTarget", { targetId, flatten: true }, 3000);
    const sid = attached?.sessionId;
    if (!sid || !guardConnected(ws) || sessionSubscribers.has(sid)) return false;
    try {
      const ev = await callUpstreamInternal(
        "Runtime.evaluate",
        { expression: WORKER_BUSY_CHECK_EXPR, returnByValue: true, awaitPromise: false },
        2500,
        sid
      );
      return !ev?.exceptionDetails && ev?.result?.value === false;
    } finally {
      if (guardConnected(ws) && !sessionSubscribers.has(sid)) {
        await callUpstreamInternal("Target.detachFromTarget", { sessionId: sid }, 2000);
      }
    }
  }

  function reapReason(worker, pages, owned, allowReap) {
    if (owned.length !== 1 || emptyWorker?.raw !== worker.raw) emptyWorker = null;
    if (owned.length === 0) return "stale";
    if (!allowReap) return null;
    const now = Date.now();
    if (hadNormalUserWindow && owned.length === pages.length) {
      const recentlyUsed = Object.values(worker.saved.tabs || {}).some(
        (tab) => now - Number(tab?.lastUsedAt || 0) < orphanRecentUseCooldownMs
      );
      return recentlyUsed ? null : "orphan";
    }
    if (owned.length !== 1 || !(idleWorkerWindowCloseMs > 0)) return null;
    emptyWorker ??= { raw: worker.raw, since: now };
    return now - emptyWorker.since >= idleWorkerWindowCloseMs ? "empty" : null;
  }

  async function reapWorker(ws, worker, owned, reason, served) {
    const { saved, file, raw } = worker;
    const expected = new Map(owned.map((page) => [page.targetId, page.url]));
    const canReap = () =>
      guardConnected(ws) && totalClientsServed === served && clients.size === 0 && sessionSubscribers.size === 0;

    async function stillOwned() {
      if (!canReap()) return false;
      const pages = await listWindowPages(ws);
      if (!pages || (reason === "orphan" && pages.length !== expected.size)) return false;
      const current = ownedWorkerPages(saved, pages);
      if (!current || current.length !== expected.size || current.some((p) => expected.get(p.targetId) !== p.url)) {
        return false;
      }
      return (await fsp.readFile(file, "utf8")) === raw && canReap();
    }

    const registeredIds = new Set([saved.anchorTargetId, saved.targetId, saved.defaultTargetId]);
    for (const tab of Object.values(saved.tabs || {})) {
      registeredIds.add(typeof tab === "string" ? tab : tab?.targetId);
    }
    for (const id of registeredIds) {
      if (id && (await isTabLeased(id))) return;
    }
    if (!(await stillOwned())) return;
    if (reason !== "stale") {
      const tasks = owned.filter((p) => p.targetId !== saved.anchorTargetId);
      for (const page of tasks) {
        if (!canReap() || !(await workerTabIsIdle(ws, page.targetId))) return;
      }

      // Keep the anchor and registration until every task close is acknowledged and confirmed.
      const closeOrder = [...tasks.map((p) => p.targetId), saved.anchorTargetId];
      for (const targetId of closeOrder) {
        if ((await isTabLeased(targetId)) || !(await stillOwned())) return;
        const result = await callUpstreamInternal("Target.closeTarget", { targetId }, 3000);
        if (result?.success !== true) return;
        expected.delete(targetId);
      }
      if (!(await stillOwned())) return;
    }

    await clearWorkerState(file);
    emptyWorker = null;
    if (reason === "orphan") {
      hadNormalUserWindow = false;
      reapedOrphanWorkers++;
    } else if (reason === "empty") {
      reapedEmptyIdleWorkers++;
    }
  }

  async function scanExistingWindowsForGuard({ allowReap = false } = {}) {
    const ws = upstream;
    if (!windowGuardEnabled || scanningUpstream === ws || !guardConnected(ws)) return;
    scanningUpstream = ws;
    const served = totalClientsServed;
    try {
      const worker = await readWorkerStateForGuard(upstreamBrowserKey);
      const pages = await listWindowPages(ws);
      if (pages) {
        seenUserWindowIds.clear();
        abnormalUserWindowIds.clear();
        untrackedWorkerTabIds.clear();
        for (const page of pages) observeWindow(worker?.saved, page);
      }
      const owned = worker && pages && ownedWorkerPages(worker.saved, pages);
      if (!owned || clients.size || sessionSubscribers.size || totalClientsServed !== served) {
        emptyWorker = null;
        return;
      }
      const reason = reapReason(worker, pages, owned, allowReap);
      if (!reason) return;

      // Use the drivers' lock order, deferring cleanup while any lock is held by another process.
      const meta = { surface: "daemon", action: "reap-worker" };
      const noWait = { waitTimeoutMs: 0 };
      const reap = () => reapWorker(ws, worker, owned, reason, served);
      const withLeases = () => withBridgeLock("tab-leases", meta, reap, noWait);
      const withWorker = () => withBridgeLock(workerLockName(worker.browserKey, "worker"), meta, withLeases, noWait);
      await withBridgeLock("chrome-bridge", meta, withWorker, noWait);
    } catch {
      // A failed query, lease check or close leaves the registration intact for a later scan.
      emptyWorker = null;
    } finally {
      guardScans++;
      if (scanningUpstream === ws) scanningUpstream = null;
    }
  }

  function scheduleOrphanWorkerCheck() {
    if (!windowGuardEnabled || !hadNormalUserWindow) return;
    if (orphanCheckTimer) clearTimeout(orphanCheckTimer);
    orphanCheckTimer = setTimeout(() => {
      orphanCheckTimer = null;
      scanExistingWindowsForGuard({ allowReap: true }).catch(() => {});
    }, Math.max(50, orphanGraceMs));
    if (typeof orphanCheckTimer.unref === "function") orphanCheckTimer.unref();
  }

  function addSessionSubscriber(sid, client) {
    let set = sessionSubscribers.get(sid);
    if (!set) {
      set = new Set();
      sessionSubscribers.set(sid, set);
    }
    set.add(client);
    client.sessions.add(sid);
  }

  function removeSessionSubscriber(sid, client) {
    client.sessions.delete(sid);
    const set = sessionSubscribers.get(sid);
    if (!set) return 0;
    set.delete(client);
    if (set.size === 0) {
      sessionSubscribers.delete(sid);
      return 0;
    }
    return set.size;
  }

  function getStatus() {
    return {
      running: !closing,
      version: DAEMON_VERSION,
      codeFingerprint: LOCAL_CODE_FINGERPRINT,
      pid: process.pid,
      host,
      port: boundPort,
      startedAt,
      upstreamConnected: Boolean(upstream && upstream.readyState === 1),
      upstreamWsUrl: redactWsUrl(upstreamWsUrl),
      browserKey: upstreamBrowserKey,
      upstreamConnectCount,
      clientCount: clients.size,
      activeSessions: sessionSubscribers.size,
      totalClientsServed,
      totalCallsForwarded,
      lastConnectError,
      lastConnectFailedAt,
      stateFile,
      spawnMode: process.argv.includes("--wmi-detached") ? "wmi" : "direct",
      windowGuard: {
        enabled: windowGuardEnabled,
        scans: guardScans,
        observedUserWindows: seenUserWindowIds.size,
        abnormalUserWindows: abnormalUserWindowIds.size,
        untrackedWorkerTabs: untrackedWorkerTabIds.size,
        rescuedUserWindows: 0,
        rescuedUserTabs: 0,
        reapedOrphanWorkers,
        reapedEmptyIdleWorkers,
      },
    };
  }

  function handleUpstreamClosed(reason = "Upstream Chrome CDP closed") {
    upstream = null;
    upstreamWsUrl = null;
    upstreamBrowserKey = null;
    heartbeatMisses = 0;
    heartbeatInFlight = false;
    if (orphanCheckTimer) clearTimeout(orphanCheckTimer);
    orphanCheckTimer = null;
    seenUserWindowIds.clear();
    abnormalUserWindowIds.clear();
    untrackedWorkerTabIds.clear();
    hadNormalUserWindow = false;
    emptyWorker = null;
    for (const [uid, entry] of inflight.entries()) {
      inflight.delete(uid);
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.internalReject) {
        entry.internalReject(new Error(reason));
      } else if (entry.client) {
        writeLine(entry.client.socket, {
          type: "cdp",
          payload: {
            id: entry.clientId,
            error: { code: -32000, message: reason, bridgeCode: "CDP_CLOSED" },
          },
        });
      }
    }
    sessionSubscribers.clear();
    for (const c of clients) {
      c.sessions.clear();
    }
  }

  function sendUpstreamRaw(obj) {
    if (!upstream || upstream.readyState !== 1) return false;
    try {
      upstream.send(JSON.stringify(obj));
      return true;
    } catch {
      try { upstream.close(); } catch {}
      handleUpstreamClosed("Upstream Chrome CDP send error");
      return false;
    }
  }

  function onUpstreamMessage(rawData) {
    let msg;
    try {
      const text = typeof rawData === "string" ? rawData : rawData.toString("utf8");
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    heartbeatMisses = 0;

    if (msg.id !== undefined && inflight.has(msg.id)) {
      const entry = inflight.get(msg.id);
      inflight.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);

      if (entry.internalResolve) {
        if (msg.error) entry.internalReject(new Error(msg.error.message || "CDP error"));
        else entry.internalResolve(msg.result);
        return;
      }

      if (entry.client && !entry.client.closed) {
        if (entry.method === "Target.attachToTarget" && msg.result?.sessionId) {
          addSessionSubscriber(msg.result.sessionId, entry.client);
        } else if (entry.method === "Target.detachFromTarget" && entry.detachSessionId) {
          removeSessionSubscriber(entry.detachSessionId, entry.client);
        }
        const out = { ...msg, id: entry.clientId };
        writeLine(entry.client.socket, { type: "cdp", payload: out });
      } else if (entry.method === "Target.attachToTarget" && msg.result?.sessionId) {
        // Client disconnected before attach completed; detach only if no other active client holds this sessionId
        const remaining = sessionSubscribers.get(msg.result.sessionId)?.size || 0;
        if (remaining === 0) {
          sendUpstreamRaw({ id: seq++, method: "Target.detachFromTarget", params: { sessionId: msg.result.sessionId } });
        }
      }
      return;
    }

    if (msg.method) {
      if (msg.method === "Target.detachedFromTarget" && msg.params?.sessionId) {
        const sid = msg.params.sessionId;
        const subs = sessionSubscribers.get(sid);
        if (subs) {
          for (const sub of subs) {
            sub.sessions.delete(sid);
          }
          sessionSubscribers.delete(sid);
        }
      }
      if (windowGuardEnabled && !msg.sessionId) {
        if (
          (msg.method === "Target.targetCreated" || msg.method === "Target.targetInfoChanged") &&
          msg.params?.targetInfo?.type === "page"
        ) {
          inspectPageTargetForGuard(msg.params.targetInfo).catch(() => {});
        } else if (msg.method === "Target.targetDestroyed" && msg.params?.targetId) {
          untrackedWorkerTabIds.delete(msg.params.targetId);
          scheduleOrphanWorkerCheck();
        }
      }
      if (msg.sessionId) {
        const subs = sessionSubscribers.get(msg.sessionId);
        if (subs) {
          for (const sub of subs) {
            if (!sub.closed) {
              writeLine(sub.socket, { type: "cdp", payload: msg });
            }
          }
        }
      } else {
        const isDiscoveryChatter = msg.method === "Target.targetCreated" || msg.method === "Target.targetInfoChanged";
        for (const c of clients) {
          if (c.browserKey && c.browserKey !== upstreamBrowserKey) continue;
          if (c.authed && !c.closed && (!isDiscoveryChatter || c.wantsTargetDiscovery)) {
            writeLine(c.socket, { type: "cdp", payload: msg });
          }
        }
      }
    }
  }

  async function ensureUpstream({ forceCheck = false } = {}) {
    if (closing) {
      const err = new Error("CDP daemon is shutting down");
      err.code = "DAEMON_CLOSING";
      throw err;
    }
    if (upstream && upstream.readyState === 1) {
      const now = Date.now();
      if (!forceCheck && now - lastWsUrlCheckAt < WS_URL_CHECK_THROTTLE_MS) {
        return upstream;
      }
      lastWsUrlCheckAt = now;
      const current = upstream;
      const latestUrl = await resolveWsUrl();
      if (upstream !== current) return ensureUpstream();
      if (!latestUrl || latestUrl === upstreamWsUrl) {
        return upstream;
      }
      // Chrome restarted and DevToolsActivePort now points to a new browser WebSocket
      const old = upstream;
      upstream = null;
      try { old.close(); } catch {}
      handleUpstreamClosed("Chrome DevToolsActivePort rotated");
    }
    if (upstreamConnecting) {
      return upstreamConnecting;
    }
    upstreamConnecting = (async () => {
      try {
        const opened = await openUpstream(connectTimeoutMs);
        const ws = opened?.ws || opened;
        upstreamWsUrl = opened?.wsUrl || (await resolveWsUrl()) || "mock://upstream";
        upstreamBrowserKey = browserInstanceKey(upstreamWsUrl);
        upstream = ws;
        upstreamConnectCount++;
        lastConnectError = null;
        lastConnectFailedAt = null;
        ws.addEventListener("message", (ev) => {
          if (upstream === ws) onUpstreamMessage(ev.data);
        });
        ws.addEventListener("close", () => {
          if (upstream === ws) {
            handleUpstreamClosed("Upstream Chrome CDP closed");
          }
        });
        if (windowGuardEnabled) {
          callUpstreamInternal("Target.setDiscoverTargets", { discover: true }, 4000).catch(() => {});
          scanExistingWindowsForGuard().catch(() => {});
        }
        return ws;
      } catch (err) {
        lastConnectError = err?.message || String(err);
        lastConnectFailedAt = new Date().toISOString();
        throw err;
      } finally {
        upstreamConnecting = null;
      }
    })();
    return upstreamConnecting;
  }

  function bindClientUpstream(client, ws) {
    if (client.closed || ws !== upstream || !upstreamBrowserKey || (client.browserKey && client.browserKey !== upstreamBrowserKey)) {
      const err = new Error("Chrome browser instance changed. Reconnect the CDP client.");
      err.code = "CDP_CLOSED";
      throw err;
    }
    client.browserKey = upstreamBrowserKey;
  }

  function cleanupClient(client) {
    if (client.closed) return;
    client.closed = true;
    clients.delete(client);
    for (const [uid, entry] of inflight.entries()) {
      if (entry.client === client) {
        if (entry.method === "Target.attachToTarget") {
          entry.client = null;
          if (!entry.timer) {
            entry.timer = setTimeout(() => inflight.delete(uid), 30000);
            if (typeof entry.timer.unref === "function") entry.timer.unref();
          }
        } else {
          if (entry.timer) clearTimeout(entry.timer);
          inflight.delete(uid);
        }
      }
    }
    for (const sid of [...client.sessions]) {
      const remaining = removeSessionSubscriber(sid, client);
      if (remaining === 0) {
        sendUpstreamRaw({ id: seq++, method: "Target.detachFromTarget", params: { sessionId: sid } });
      }
    }
    client.sessions.clear();
  }

  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    const client = { socket, browserKey: null, authed: false, closed: false, wantsTargetDiscovery: false, sessions: new Set() };
    clients.add(client);
    totalClientsServed++;

    const authTimer = setTimeout(() => {
      if (!client.authed) {
        writeLine(socket, { type: "auth_err", error: "auth timeout" });
        socket.destroy();
      }
    }, 5000);
    if (typeof authTimer.unref === "function") authTimer.unref();

    const decoder = new StringDecoder("utf8");
    let buf = "";

    async function handleMessage(msg) {
      if (!msg || typeof msg !== "object") return;
    heartbeatMisses = 0;
      if (!client.authed) {
        clearTimeout(authTimer);
        if (msg.type === "auth" && safeTokenEqual(msg.token, token)) {
          client.authed = true;
          writeLine(socket, {
            type: "auth_ok",
            pid: process.pid,
            upstreamConnected: Boolean(upstream && upstream.readyState === 1),
          });
        } else {
          writeLine(socket, { type: "auth_err", error: "invalid token" });
          socket.destroy();
        }
        return;
      }

      if (msg.type === "ping") {
        writeLine(socket, { type: "pong", id: msg.id, status: getStatus() });
        return;
      }
      if (msg.type === "status") {
        writeLine(socket, { type: "status_ok", id: msg.id, status: getStatus() });
        return;
      }
      if (msg.type === "ensure") {
        try {
          const forceCheck = Boolean(
            msg.expectedBrowserKey && upstreamBrowserKey && msg.expectedBrowserKey !== upstreamBrowserKey
          );
          bindClientUpstream(client, await ensureUpstream({ forceCheck }));
          writeLine(socket, { type: "ensure_ok", id: msg.id, status: getStatus() });
        } catch (err) {
          writeLine(socket, {
            type: "ensure_err",
            id: msg.id,
            code: err?.code || "CDP_CONNECT_ERROR",
            error: err?.message || String(err),
          });
        }
        return;
      }
      if (msg.type === "shutdown") {
        writeLine(socket, { type: "shutdown_ok", id: msg.id });
        setTimeout(() => { shutdown().catch(() => {}); }, 20);
        return;
      }
      if (msg.type === "cdp" && msg.payload && typeof msg.payload === "object") {
        const p = msg.payload;
        try {
          bindClientUpstream(client, await ensureUpstream());
        } catch (err) {
          if (p.id !== undefined) {
            writeLine(socket, {
              type: "cdp",
              payload: {
                id: p.id,
                error: {
                  code: -32001,
                  message: err?.message || String(err),
                  bridgeCode: err?.code || "CDP_CONNECT_ERROR",
                },
              },
            });
          }
          if (err?.code === "CDP_CLOSED") socket.end();
          return;
        }

        if (p.method === "Target.setDiscoverTargets") {
          client.wantsTargetDiscovery = Boolean(p.params?.discover);
        }

        if (p.method === "Target.detachFromTarget" && p.params?.sessionId) {
          const sid = p.params.sessionId;
          const subs = sessionSubscribers.get(sid);
          if (subs && subs.has(client) && subs.size > 1) {
            removeSessionSubscriber(sid, client);
            if (p.id !== undefined) {
              writeLine(socket, { type: "cdp", payload: { id: p.id, result: {} } });
            }
            return;
          }
        }

        const upstreamId = seq++;
        totalCallsForwarded++;
        const forwarded = { ...p, id: upstreamId };
        if (p.id !== undefined) {
          inflight.set(upstreamId, {
            client,
            clientId: p.id,
            method: p.method,
            detachSessionId: p.method === "Target.detachFromTarget" ? p.params?.sessionId : null,
          });
        }
        if (!sendUpstreamRaw(forwarded) && p.id !== undefined) {
          inflight.delete(upstreamId);
          writeLine(socket, {
            type: "cdp",
            payload: {
              id: p.id,
              error: { code: -32000, message: "Failed writing to upstream Chrome CDP", bridgeCode: "CDP_SEND_ERROR" },
            },
          });
        }
      }
    }

    socket.on("data", (chunk) => {
      buf += decoder.write(chunk);
      if (buf.length > MAX_LINE_BUFFER_CHARS) {
        buf = "";
        socket.destroy();
        return;
      }
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        handleMessage(parsed).catch(() => {});
      }
    });

    socket.on("close", () => {
      clearTimeout(authTimer);
      cleanupClient(client);
    });
    socket.on("error", () => {
      clearTimeout(authTimer);
      cleanupClient(client);
    });
  });

  let heartbeatTimer = null;
  const maxHeartbeatMisses = Math.max(1, Number(heartbeatMaxMisses) || 10);
  const effectiveHeartbeatTimeoutMs = Math.max(20, Number(heartbeatTimeoutMs) || 30000);
  if (heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (!upstream || upstream.readyState !== 1) return;
      if (heartbeatInFlight) return;
      heartbeatInFlight = true;
      const probeWs = upstream;
      const uid = seq++;
      const timer = setTimeout(() => {
        heartbeatInFlight = false;
        if (!inflight.delete(uid)) return;
        if (upstream !== probeWs || !upstream) return;
        heartbeatMisses++;
        if (heartbeatMisses >= maxHeartbeatMisses) {
          const old = upstream;
          upstream = null;
          try { old.close(); } catch {}
          handleUpstreamClosed(`Upstream Chrome CDP heartbeat timeout (${heartbeatMisses} consecutive misses)`);
        }
      }, effectiveHeartbeatTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      inflight.set(uid, {
        internalResolve: () => {
          heartbeatInFlight = false;
          heartbeatMisses = 0;
        },
        internalReject: () => {
          heartbeatInFlight = false;
        },
        timer,
      });
      if (!sendUpstreamRaw({ id: uid, method: "Browser.getVersion", params: {} })) {
        clearTimeout(timer);
        inflight.delete(uid);
        heartbeatInFlight = false;
      }
      if (windowGuardEnabled) {
        scanExistingWindowsForGuard({ allowReap: true }).catch(() => {});
      }
    }, heartbeatMs);
    if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();
  }

  let shutdownPromise = null;
  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      closing = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      for (const c of [...clients]) {
        c.closed = true;
        try { c.socket.destroy(); } catch {}
      }
      clients.clear();
      if (upstream) {
        const old = upstream;
        upstream = null;
        try { old.close(); } catch {}
      }
      handleUpstreamClosed("CDP daemon stopped");
      await new Promise((resolve) => server.close(() => resolve()));
      if (stateFile) {
        await removeDaemonStateIfOwned(stateFile, process.pid, token);
      }
    })();
    return shutdownPromise;
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      const addr = server.address();
      boundPort = typeof addr === "object" && addr ? addr.port : port;
      resolve();
    });
  });

  if (stateFile) {
    await writeStateAtomic(stateFile, {
      version: DAEMON_VERSION,
      codeFingerprint: LOCAL_CODE_FINGERPRINT,
      pid: process.pid,
      host,
      port: boundPort,
      token,
      startedAt,
    });
  }

  return { server, host, port: boundPort, token, stateFile, getStatus, ensureUpstream, shutdown };
}

function sendControlCommand(info, reqObj, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: info.host || "127.0.0.1", port: Number(info.port) });
    socket.setNoDelay(true);
    const decoder = new StringDecoder("utf8");
    let buf = "";
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      const err = new Error(`CDP daemon control timeout (${timeoutMs}ms)`);
      err.code = "DAEMON_TIMEOUT";
      finish(err);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    socket.once("error", (err) => finish(err));
    socket.once("close", () => finish(new Error("CDP daemon closed connection")));
    socket.once("connect", () => {
      writeLine(socket, { type: "auth", token: info.token });
    });
    socket.on("data", (chunk) => {
      buf += decoder.write(chunk);
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type === "auth_ok") {
          writeLine(socket, reqObj);
        } else if (msg.type === "auth_err") {
          const err = new Error(msg.error || "CDP daemon auth failed");
          err.code = "DAEMON_AUTH_ERROR";
          finish(err);
        } else {
          finish(null, msg);
        }
      }
    });
  });
}

export async function getDaemonStatus({ stateFile } = {}) {
  const resolved = getDaemonStateFile(stateFile);
  const info = await readDaemonState(resolved);
  if (!info) return { running: false, stateFile: resolved };
  try {
    const res = await sendControlCommand(info, { type: "status", id: 1 }, 2000);
    if (res?.type === "status_ok" && res.status) {
      return res.status;
    }
  } catch {
    // unreachable or stale
  }
  return { running: false, stale: true, pid: info.pid, port: info.port, stateFile: resolved };
}

export async function stopDaemon({ stateFile } = {}) {
  const resolved = getDaemonStateFile(stateFile);
  const info = await readDaemonState(resolved);
  if (!info) return { stopped: false, reason: "not running" };
  try {
    await sendControlCommand(info, { type: "shutdown", id: 1 }, 3000);
    for (let i = 0; i < 20; i++) {
      if (!isPidAlive(info.pid) && !fs.existsSync(resolved)) break;
      await sleep(100);
    }
    return { stopped: true, pid: info.pid };
  } catch (err) {
    // If port refused connection or token failed, info.pid is NOT our active daemon on info.port
    // (e.g. stale daemon.json after OS reboot where PID was recycled to an unrelated user process).
    if (!isPidAlive(info.pid) || err?.code === "ECONNREFUSED" || err?.code === "DAEMON_AUTH_ERROR") {
      await removeDaemonStateIfOwned(resolved, info.pid, info.token);
      return { stopped: true, staleCleaned: true, pid: info.pid };
    }
    try {
      process.kill(info.pid);
    } catch {}
    await sleep(300);
    await removeDaemonStateIfOwned(resolved, info.pid, info.token);
    return { stopped: true, killed: true, pid: info.pid };
  }
}

function isDaemonProtocolCompatible(status) {
  return Boolean(status && Object.prototype.hasOwnProperty.call(status, "browserKey"));
}

function isDaemonUpToDate(status) {
  if (!isDaemonProtocolCompatible(status)) return false;
  if (status.version !== DAEMON_VERSION) return false;
  if (status.codeFingerprint && status.codeFingerprint !== LOCAL_CODE_FINGERPRINT) return false;
  return true;
}

export function shouldDeferDaemonUpgrade(status, { hasActiveLeases = false, forceUpgrade = false } = {}) {
  if (forceUpgrade) return false;
  if (!isDaemonProtocolCompatible(status)) return false;
  if (Number(status?.clientCount || 0) > 1) return true;
  if (hasActiveLeases) return true;
  // Never silently kill a daemon holding a live authorized Chrome 144+ upstream WebSocket;
  // doing so forces a fresh "Allow remote debugging?" modal popup and steals user focus.
  if (status?.upstreamConnected) return true;
  return false;
}

function quoteWinCmdArg(arg) {
  const s = String(arg ?? "");
  if (s.length > 0 && !/[\s"&|<>^()]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

export function buildWindowsWmiSpawnCommand(nodeExecPath, daemonArgs) {
  return [nodeExecPath, ...daemonArgs].map(quoteWinCmdArg).join(" ");
}

function spawnDaemonDetached({ scriptPath, resolvedStateFile, env = process.env, platform = process.platform }) {
  const daemonArgs = [scriptPath, "--serve", "--state-file", resolvedStateFile];
  if (env.GWB_DEVTOOLS_PORT_FILE) {
    daemonArgs.push("--devtools-port-file", env.GWB_DEVTOOLS_PORT_FILE);
  }
  const canUseWmi =
    platform === "win32" &&
    !env.GWB_CHROME_WS_URL &&
    !env.GWB_HOME &&
    env.GWB_DAEMON_SPAWN_MODE !== "direct";

  if (canUseWmi) {
    try {
      const wmiArgs = [...daemonArgs, "--wmi-detached"];
      const cmdLine = buildWindowsWmiSpawnCommand(process.execPath, wmiArgs);
      // Use UTF-16LE Base64 -EncodedCommand so Chinese/Unicode paths and spaces survive intact
      // and WmiPrvSE.exe launches the daemon OUTSIDE any caller Windows Job Object (KILL_ON_JOB_CLOSE).
      const cmdB64 = Buffer.from(cmdLine, "utf8").toString("base64");
      const psScript = [
        `$cmd = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${cmdB64}'))`,
        `$startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly`,
        `$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; ProcessStartupInformation = $startup }`,
        `if ($res.ReturnValue -ne 0 -or -not $res.ProcessId) { exit 2 }`,
      ].join("\n");
      const encoded = Buffer.from(psScript, "utf16le").toString("base64");
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], {
        timeout: 6000,
        windowsHide: true,
        stdio: "ignore",
      });
      return { via: "wmi" };
    } catch {
      // Fall through to standard detached spawn if WMI/CIM is unavailable
    }
  }

  const child = spawn(process.execPath, daemonArgs, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...env, GWB_DAEMON_STATE_FILE: resolvedStateFile },
  });
  child.unref();
  return { via: "direct" };
}

export async function ensureDaemonRunning({ stateFile, waitTimeoutMs = 15000, autoUpgrade = true, forceUpgrade = false } = {}) {
  const resolved = getDaemonStateFile(stateFile);
  const fast = await readDaemonState(resolved);
  if (fast) {
    try {
      const pong = await sendControlCommand(fast, { type: "ping", id: 1 }, 1500);
      if (pong?.type === "pong") {
        if (!autoUpgrade || isDaemonUpToDate(pong.status)) {
          return { info: fast, status: pong.status, started: false };
        }
        const leasesActive = await hasActiveTabLeases();
        if (shouldDeferDaemonUpgrade(pong.status, { hasActiveLeases: leasesActive, forceUpgrade })) {
          return { info: fast, status: { ...pong.status, upgradePending: true }, started: false, upgradePending: true };
        }
      }
    } catch {
      // fall through to locked respawn
    }
  }

  const lockSuffix = crypto.createHash("sha256").update(path.resolve(resolved)).digest("hex").slice(0, 8);
  return withBridgeLock(`cdp-daemon-${lockSuffix}`, { surface: "daemon", action: "ensure" }, async () => {
    const again = await readDaemonState(resolved);
    if (again) {
      let needsRestart = false;
      try {
        const pong = await sendControlCommand(again, { type: "ping", id: 1 }, 1500);
        if (pong?.type === "pong") {
          if (!autoUpgrade || isDaemonUpToDate(pong.status)) {
            return { info: again, status: pong.status, started: false };
          }
          const leasesActive = await hasActiveTabLeases();
          if (shouldDeferDaemonUpgrade(pong.status, { hasActiveLeases: leasesActive, forceUpgrade })) {
            return { info: again, status: { ...pong.status, upgradePending: true }, started: false, upgradePending: true };
          }
          needsRestart = true;
        }
      } catch {
        // stale daemon file
      }
      if (needsRestart) {
        await stopDaemon({ stateFile: resolved }).catch(() => {});
      } else {
        await removeDaemonStateIfOwned(resolved, again.pid, again.token);
      }
    }

    const scriptPath = fileURLToPath(import.meta.url);
    spawnDaemonDetached({ scriptPath, resolvedStateFile: resolved });

    const deadline = Date.now() + waitTimeoutMs;
    while (Date.now() < deadline) {
      await sleep(120);
      const next = await readDaemonState(resolved);
      if (!next) continue;
      if (again && next.pid === again.pid && next.token === again.token) continue;
      try {
        const pong = await sendControlCommand(next, { type: "ping", id: 1 }, 1500);
        if (pong?.type === "pong") {
          return { info: next, status: pong.status, started: true };
        }
      } catch {
        // still starting
      }
    }
    const err = new Error(`Timed out starting google-web-bridge CDP daemon (${waitTimeoutMs}ms)`);
    err.code = "DAEMON_START_TIMEOUT";
    throw err;
  });
}

/**
 * Connect to the local CDP multiplexer daemon and return a WebSocket-compatible adapter
 * (readyState, send, close, addEventListener, removeEventListener) for CdpClient.
 */
export async function connectDaemonTransport({
  stateFile,
  connectTimeoutMs = 90000,
  ensureUpstream = true,
  tokenOverride = null,
  expectedBrowserKey = null,
} = {}) {
  const { info, started } = await ensureDaemonRunning({ stateFile: getDaemonStateFile(stateFile) });
  const authToken = tokenOverride ?? info.token;

  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: info.host || "127.0.0.1", port: Number(info.port) });
    socket.setNoDelay(true);
    const decoder = new StringDecoder("utf8");
    const listeners = new Map();
    let buf = "";
    let ready = false;
    let settled = false;

    const emit = (type, eventObj = {}) => {
      const set = listeners.get(type);
      if (!set) return;
      for (const entry of [...set]) {
        if (entry.once) set.delete(entry);
        try {
          entry.fn(eventObj);
        } catch {
          // ignore listener errors
        }
      }
    };

    const adapter = {
      readyState: 0, // CONNECTING
      meta: null,
      addEventListener(type, fn, opts = {}) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add({ fn, once: Boolean(opts?.once) });
      },
      removeEventListener(type, fn) {
        const set = listeners.get(type);
        if (!set) return;
        for (const entry of set) {
          if (entry.fn === fn) set.delete(entry);
        }
      },
      send(rawJson) {
        if (adapter.readyState !== 1 || socket.destroyed) {
          throw new Error("CDP daemon transport is not open");
        }
        const payload = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
        socket.write(JSON.stringify({ type: "cdp", payload }) + "\n", "utf8");
      },
      close() {
        if (adapter.readyState === 3) return;
        adapter.readyState = 3;
        try { socket.end(); } catch {}
        try { socket.destroy(); } catch {}
      },
    };

    const failInit = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      adapter.close();
      reject(err);
    };

    const timer = setTimeout(() => {
      const err = new Error(`Timed out connecting through CDP daemon (${connectTimeoutMs}ms)`);
      err.code = "CDP_CONNECT_TIMEOUT";
      failInit(err);
    }, connectTimeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    socket.once("connect", () => {
      writeLine(socket, { type: "auth", token: authToken });
    });

    socket.on("data", (chunk) => {
      buf += decoder.write(chunk);
      if (buf.length > MAX_LINE_BUFFER_CHARS) {
        buf = "";
        socket.destroy();
        return;
      }
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }

        if (!ready) {
          if (msg.type === "auth_err") {
            const err = new Error(msg.error || "CDP daemon auth rejected");
            err.code = "DAEMON_AUTH_ERROR";
            failInit(err);
            return;
          }
          if (msg.type === "auth_ok") {
            if (ensureUpstream) {
              writeLine(socket, {
                type: "ensure",
                id: 1,
                ...(expectedBrowserKey ? { expectedBrowserKey } : {}),
              });
            } else {
              ready = true;
              settled = true;
              clearTimeout(timer);
              adapter.readyState = 1;
              adapter.meta = {
                viaDaemon: true,
                daemonStarted: started,
                daemonPid: info.pid,
                daemonPort: info.port,
              };
              resolve(adapter);
            }
            return;
          }
          if (msg.type === "ensure_ok") {
            ready = true;
            settled = true;
            clearTimeout(timer);
            adapter.readyState = 1;
            adapter.meta = {
              viaDaemon: true,
              daemonStarted: started,
              daemonPid: info.pid,
              daemonPort: info.port,
              wsUrl: msg.status?.upstreamWsUrl || null,
              browserKey: msg.status?.browserKey || null,
              upstreamConnectCount: msg.status?.upstreamConnectCount ?? null,
            };
            resolve(adapter);
            return;
          }
          if (msg.type === "ensure_err") {
            const err = new Error(msg.error || "Upstream Chrome CDP connection failed");
            err.code = msg.code || "CDP_CONNECT_ERROR";
            failInit(err);
            return;
          }
        } else if (msg.type === "cdp" && msg.payload) {
          emit("message", { data: JSON.stringify(msg.payload) });
        }
      }
    });

    socket.on("error", (err) => {
      if (!settled) {
        failInit(err);
      } else {
        emit("error", err);
      }
    });

    socket.on("close", () => {
      if (!settled) {
        failInit(new Error("CDP daemon closed connection during handshake"));
      }
      if (adapter.readyState !== 3) {
        adapter.readyState = 3;
      }
      emit("close", {});
    });
  });
}

// Standalone daemon entrypoint: `node src/lib/daemon.mjs --serve`
const isMain = (() => {
  if (!process.argv[1]) return false;
  const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  try {
    return norm(fs.realpathSync(process.argv[1])) === norm(fs.realpathSync(fileURLToPath(import.meta.url)));
  } catch {
    return norm(path.resolve(process.argv[1])) === norm(path.resolve(fileURLToPath(import.meta.url)));
  }
})();
if (isMain && process.argv.includes("--serve")) {
  const cliArgValue = (flag) => {
    const idx = process.argv.indexOf(flag);
    return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null;
  };
  const cliDevtoolsPortFile = cliArgValue("--devtools-port-file");
  if (cliDevtoolsPortFile) process.env.GWB_DEVTOOLS_PORT_FILE = cliDevtoolsPortFile;
  const stateFile = getDaemonStateFile(cliArgValue("--state-file"));
  createDaemonServer({ stateFile })
    .then((d) => {
      const exitClean = async () => {
        await d.shutdown().catch(() => {});
        process.exit(0);
      };
      process.on("SIGINT", exitClean);
      process.on("SIGTERM", exitClean);
      process.on("uncaughtException", async () => {
        await d.shutdown().catch(() => {});
        process.exit(1);
      });
    })
    .catch(() => {
      process.exit(1);
    });
}
