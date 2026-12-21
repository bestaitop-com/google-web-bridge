import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { BRIDGE_HOME, isPidAlive, readLockStatus, sleep, withBridgeLock } from "./lock.mjs";
import {
  HEALTHY_WORKER_NORMAL_BOUNDS,
  isKnownWorkerTarget,
  isStrayUserUrlInWorker,
  isUserWindowBoundsAbnormal,
  isWindowCascadedNearGhost,
  isWorkerRestoredBoundsAbnormal,
  mightNeedScreenBoundsCheck,
} from "./win-ghost.mjs";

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
const RESCUED_WINDOW_NORMAL_BOUNDS = { left: 80, top: 60, width: 1360, height: 880, windowState: "normal" };
const WORKER_BUSY_CHECK_EXPR = `(() => {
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
  const files = ["daemon.mjs", "cdp.mjs", "state.mjs", "win-ghost.mjs"];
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

export function getDaemonStateFile(override = null) {
  return override || process.env.GWB_DAEMON_STATE_FILE || path.join(BRIDGE_HOME, "daemon.json");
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

async function writeDaemonStateAtomic(stateFile, data) {
  await fsp.mkdir(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    await fsp.chmod(tmp, 0o600).catch(() => {});
    await fsp.rename(tmp, stateFile);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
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
  enableWindowGuard = null,
  workerStateFile = path.join(BRIDGE_HOME, "worker-window.json"),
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
  let upstreamConnecting = null;
  let upstreamConnectCount = 0;
  let totalClientsServed = 0;
  let totalCallsForwarded = 0;
  let lastConnectError = null;
  let lastConnectFailedAt = null;
  let seq = 1;
  let closing = false;
  let boundPort = port;

  const clients = new Set();
  const inflight = new Map(); // upstreamId -> { client, clientId, method, detachSessionId?, internalResolve?, internalReject?, timer? }
  const sessionSubscribers = new Map(); // sessionId -> Set<client> (reference-counted across concurrent clients)
  let lastWsUrlCheckAt = 0;

  // Windows ghost-worker user-window guard state (rescues off-screen cascaded user windows,
  // rescues stray user tabs trapped in ghost-worker, and reaps orphan idle ghost-worker when user closes Chrome)
  let rescuedUserWindows = 0;
  let rescuedUserTabs = 0;
  let reapedOrphanWorkers = 0;
  let reapedEmptyIdleWorkers = 0;
  let workerEmptySince = null;
  let emptyWorkerCheckInFlight = false;
  let hadNormalUserWindow = false;
  let orphanCheckTimer = null;
  let orphanCheckInFlight = false;
  const seenUserWindowIds = new Set();
  const rescuedWindowIds = new Set();
  const rescuingTargetIds = new Set();
  const guardTimers = new Set();

  function clearGuardTimers() {
    if (orphanCheckTimer) {
      clearTimeout(orphanCheckTimer);
      orphanCheckTimer = null;
    }
    for (const t of guardTimers) clearTimeout(t);
    guardTimers.clear();
  }

  function scheduleGuardTimer(fn, delayMs) {
    const t = setTimeout(() => {
      guardTimers.delete(t);
      Promise.resolve().then(fn).catch(() => {});
    }, delayMs);
    if (typeof t.unref === "function") t.unref();
    guardTimers.add(t);
    return t;
  }

  async function readWorkerStateForGuard() {
    try {
      const raw = await fsp.readFile(workerStateFile, "utf8");
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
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

  async function rescueCascadedWindowById(windowId, targetId) {
    if (!windowId || rescuedWindowIds.has(windowId)) return false;
    rescuedWindowIds.add(windowId);
    await callUpstreamInternal("Browser.setWindowBounds", {
      windowId,
      bounds: RESCUED_WINDOW_NORMAL_BOUNDS,
    }).catch(() => {});
    await callUpstreamInternal("Browser.setWindowBounds", {
      windowId,
      bounds: { windowState: "maximized" },
    }).catch(() => {});
    if (targetId) {
      await callUpstreamInternal("Target.activateTarget", { targetId }).catch(() => {});
    }
    rescuedUserWindows++;
    return true;
  }

  async function getTargetScreenWorkAreaInternal(targetId) {
    let sid = null;
    try {
      const attached = await callUpstreamInternal("Target.attachToTarget", { targetId, flatten: true }, 2000);
      sid = attached?.sessionId || null;
      if (!sid) return null;
      const ev = await callUpstreamInternal(
        "Runtime.evaluate",
        {
          expression: `(() => ({ left: screen.availLeft, top: screen.availTop, width: screen.availWidth, height: screen.availHeight }))()`,
          returnByValue: true,
          awaitPromise: false,
        },
        2000,
        sid
      );
      const val = ev?.result?.value;
      if (
        val &&
        typeof val === "object" &&
        Number.isFinite(Number(val.width)) &&
        Number(val.width) > 0 &&
        Number.isFinite(Number(val.height)) &&
        Number(val.height) > 0
      ) {
        return {
          left: Number(val.left) || 0,
          top: Number(val.top) || 0,
          width: Number(val.width),
          height: Number(val.height),
        };
      }
      return null;
    } catch {
      return null;
    } finally {
      if (sid && (sessionSubscribers.get(sid)?.size || 0) === 0) {
        callUpstreamInternal("Target.detachFromTarget", { sessionId: sid }, 2000).catch(() => {});
      }
    }
  }

  async function sanitizeWorkerBoundsBeforeClose(windowId, mode) {
    if (mode !== "minimized-worker" || !windowId) return;
    const win = await callUpstreamInternal("Browser.getWindowBounds", { windowId }, 2000).catch(() => null);
    if (!isWorkerRestoredBoundsAbnormal(win?.bounds)) return;
    await callUpstreamInternal(
      "Browser.setWindowBounds",
      { windowId, bounds: { ...HEALTHY_WORKER_NORMAL_BOUNDS, windowState: "normal" } },
      2000
    ).catch(() => {});
    await callUpstreamInternal(
      "Browser.setWindowBounds",
      { windowId, bounds: { windowState: "minimized" } },
      2000
    ).catch(() => {});
  }

  async function shouldRescueUserWindow(bounds, targetId, { parkedBounds = null, hasOpener = false } = {}) {
    if (parkedBounds && isWindowCascadedNearGhost(bounds, parkedBounds)) return true;
    if (!mightNeedScreenBoundsCheck(bounds)) return false;
    const screenWorkArea = await getTargetScreenWorkAreaInternal(targetId);
    return isUserWindowBoundsAbnormal(bounds, { parkedBounds, screenWorkArea, hasOpener });
  }

  async function inspectPageTargetForGuard(targetInfo, { allowRecheck = true } = {}) {
    if (!windowGuardEnabled || !upstream || upstream.readyState !== 1) return;
    if (!targetInfo || targetInfo.type !== "page" || !targetInfo.targetId) return;
    const saved = await readWorkerStateForGuard();
    const tid = targetInfo.targetId;
    if (saved && isKnownWorkerTarget(saved, targetInfo)) return;

    const win = await callUpstreamInternal("Browser.getWindowForTarget", { targetId: tid }).catch(() => null);
    if (!win?.windowId) return;

    const hasTrackedWorker = Boolean(
      saved && saved.windowId && (saved.mode === "ghost-worker" || saved.mode === "minimized-worker")
    );

    // Guard 1A: universal rescue for user windows spawned clipped off-edge, tiny in bottom-right corner,
    // or cascaded from a legacy ghost-worker (even after reboot when no active worker window exists yet)
    if (!hasTrackedWorker || win.windowId !== saved.windowId) {
      hadNormalUserWindow = true;
      const isNewWindow = !seenUserWindowIds.has(win.windowId);
      seenUserWindowIds.add(win.windowId);
      if (!rescuedWindowIds.has(win.windowId)) {
        const parkedBounds = saved?.mode === "ghost-worker" ? saved.parkedBounds || null : null;
        const hasOpener = Boolean(targetInfo.openerId);
        if (await shouldRescueUserWindow(win.bounds, tid, { parkedBounds, hasOpener })) {
          await rescueCascadedWindowById(win.windowId, tid);
          return;
        }
        if (isNewWindow && allowRecheck) {
          scheduleGuardTimer(async () => {
            if (rescuedWindowIds.has(win.windowId)) return;
            const latestSaved = await readWorkerStateForGuard();
            const latestParked = latestSaved?.mode === "ghost-worker" ? latestSaved.parkedBounds || null : null;
            const latestWin = await callUpstreamInternal("Browser.getWindowBounds", { windowId: win.windowId }).catch(() => null);
            if (await shouldRescueUserWindow(latestWin?.bounds, tid, { parkedBounds: latestParked, hasOpener })) {
              await rescueCascadedWindowById(win.windowId, tid);
            }
          }, 180);
        }
      }
      return;
    }

    // Guard 1B: user-opened new-tab or external website trapped inside worker window because no normal window was open
    if (isStrayUserUrlInWorker(targetInfo.url) && !rescuingTargetIds.has(tid)) {
      rescuingTargetIds.add(tid);
      try {
        const created = await callUpstreamInternal("Target.createTarget", {
          url: targetInfo.url,
          newWindow: true,
          left: RESCUED_WINDOW_NORMAL_BOUNDS.left,
          top: RESCUED_WINDOW_NORMAL_BOUNDS.top,
          width: RESCUED_WINDOW_NORMAL_BOUNDS.width,
          height: RESCUED_WINDOW_NORMAL_BOUNDS.height,
        });
        if (created?.targetId) {
          const newWin = await callUpstreamInternal("Browser.getWindowForTarget", { targetId: created.targetId }).catch(() => null);
          if (newWin?.windowId && newWin.windowId !== saved.windowId) {
            hadNormalUserWindow = true;
            seenUserWindowIds.add(newWin.windowId);
            rescuedWindowIds.add(newWin.windowId);
            await callUpstreamInternal("Browser.setWindowBounds", {
              windowId: newWin.windowId,
              bounds: RESCUED_WINDOW_NORMAL_BOUNDS,
            }).catch(() => {});
            await callUpstreamInternal("Browser.setWindowBounds", {
              windowId: newWin.windowId,
              bounds: { windowState: "maximized" },
            }).catch(() => {});
            await callUpstreamInternal("Target.activateTarget", { targetId: created.targetId }).catch(() => {});
            await callUpstreamInternal("Target.closeTarget", { targetId: tid }).catch(() => {});
            rescuedUserTabs++;
          }
        }
      } finally {
        rescuingTargetIds.delete(tid);
      }
    }
  }

  async function scanExistingWindowsForGuard() {
    if (!windowGuardEnabled || !upstream || upstream.readyState !== 1) return;
    const saved = await readWorkerStateForGuard();
    const res = await callUpstreamInternal("Target.getTargets").catch(() => null);
    const pages = (res?.targetInfos || []).filter((t) => t.type === "page");
    const workerStillAlive = Boolean(saved && pages.some((p) => isKnownWorkerTarget(saved, p)));
    if (saved && !workerStillAlive) {
      await fsp.rm(workerStateFile, { force: true }).catch(() => {});
    }
    const activeWorkerWinId = workerStillAlive ? saved?.windowId || null : null;
    const parkedBounds = saved?.mode === "ghost-worker" ? saved.parkedBounds || null : null;
    for (const p of pages) {
      const win = await callUpstreamInternal("Browser.getWindowForTarget", { targetId: p.targetId }).catch(() => null);
      if (win?.windowId && (!activeWorkerWinId || win.windowId !== activeWorkerWinId)) {
        hadNormalUserWindow = true;
        seenUserWindowIds.add(win.windowId);
        if (
          !rescuedWindowIds.has(win.windowId) &&
          (await shouldRescueUserWindow(win.bounds, p.targetId, {
            parkedBounds,
            hasOpener: Boolean(p.openerId),
          }))
        ) {
          await rescueCascadedWindowById(win.windowId, p.targetId);
        }
      }
    }
  }

  async function isWorkerTabBusyInternal(targetId) {
    let sid = null;
    try {
      const attached = await callUpstreamInternal("Target.attachToTarget", { targetId, flatten: true }, 3000);
      sid = attached?.sessionId || null;
      if (!sid) return false;
      const ev = await callUpstreamInternal(
        "Runtime.evaluate",
        { expression: WORKER_BUSY_CHECK_EXPR, returnByValue: true, awaitPromise: false },
        2500,
        sid
      );
      return Boolean(ev?.result?.value);
    } catch {
      return false;
    } finally {
      if (sid && (sessionSubscribers.get(sid)?.size || 0) === 0) {
        callUpstreamInternal("Target.detachFromTarget", { sessionId: sid }, 2000).catch(() => {});
      }
    }
  }

  async function maybeReapOrphanIdleWorker() {
    if (!windowGuardEnabled || !hadNormalUserWindow || orphanCheckInFlight || !upstream || upstream.readyState !== 1) return;
    orphanCheckInFlight = true;
    try {
      const saved = await readWorkerStateForGuard();
      if (!saved || !saved.windowId || (saved.mode !== "ghost-worker" && saved.mode !== "minimized-worker")) return;
      if (sessionSubscribers.size > 0) return;
      const lock = await readLockStatus("chrome-bridge").catch(() => ({ locked: false }));
      if (lock?.locked && lock.alive !== false) return;

      const res = await callUpstreamInternal("Target.getTargets").catch(() => null);
      const pages = (res?.targetInfos || []).filter((t) => t.type === "page");
      const workerPages = [];
      let otherUserWindows = 0;
      for (const p of pages) {
        const win = await callUpstreamInternal("Browser.getWindowForTarget", { targetId: p.targetId }).catch(() => null);
        if (!win?.windowId) continue;
        if (win.windowId === saved.windowId) workerPages.push(p);
        else otherUserWindows++;
      }
      if (otherUserWindows > 0) {
        hadNormalUserWindow = true;
        return;
      }
      if (workerPages.length === 0) return;
      if (!workerPages.some((p) => isKnownWorkerTarget(saved, p))) return;

      const now = Date.now();
      if (orphanRecentUseCooldownMs > 0) {
        for (const info of Object.values(saved.tabs || {})) {
          const lastUsed = Number(info?.lastUsedAt || 0);
          if (lastUsed > 0 && now - lastUsed < orphanRecentUseCooldownMs) return;
        }
      }

      for (const p of workerPages) {
        if (p.targetId === saved.anchorTargetId || String(p.url || "").startsWith("about:blank")) continue;
        if (await isWorkerTabBusyInternal(p.targetId)) return;
      }

      // Re-check right before closing so a newly-opened user window or client session is never raced
      if (sessionSubscribers.size > 0) return;
      await sanitizeWorkerBoundsBeforeClose(saved.windowId, saved.mode);
      for (const p of workerPages) {
        await callUpstreamInternal("Target.closeTarget", { targetId: p.targetId }, 3000).catch(() => {});
      }
      await fsp.rm(workerStateFile, { force: true }).catch(() => {});
      hadNormalUserWindow = false;
      reapedOrphanWorkers++;
    } finally {
      orphanCheckInFlight = false;
    }
  }

  async function maybeReapEmptyIdleWorker() {
    if (
      !windowGuardEnabled ||
      !(idleWorkerWindowCloseMs > 0) ||
      emptyWorkerCheckInFlight ||
      !upstream ||
      upstream.readyState !== 1
    ) {
      return;
    }
    emptyWorkerCheckInFlight = true;
    try {
      const saved = await readWorkerStateForGuard();
      if (!saved || !saved.windowId || !saved.anchorTargetId || (saved.mode !== "ghost-worker" && saved.mode !== "minimized-worker")) {
        workerEmptySince = null;
        return;
      }
      if (sessionSubscribers.size > 0) {
        workerEmptySince = null;
        return;
      }
      const lock = await readLockStatus("chrome-bridge").catch(() => ({ locked: false }));
      if (lock?.locked && lock.alive !== false) {
        workerEmptySince = null;
        return;
      }
      const res = await callUpstreamInternal("Target.getTargets").catch(() => null);
      const pages = (res?.targetInfos || []).filter((t) => t.type === "page");
      const workerPages = [];
      for (const p of pages) {
        const win = await callUpstreamInternal("Browser.getWindowForTarget", { targetId: p.targetId }).catch(() => null);
        if (win?.windowId === saved.windowId) workerPages.push(p);
      }
      if (workerPages.length === 0) {
        workerEmptySince = null;
        return;
      }
      const hasTaskTab = workerPages.some(
        (p) => p.targetId !== saved.anchorTargetId && !String(p.url || "").startsWith("about:blank#gwb-anchor")
      );
      if (hasTaskTab) {
        workerEmptySince = null;
        return;
      }
      const now = Date.now();
      if (!workerEmptySince) {
        workerEmptySince = now;
        return;
      }
      if (now - workerEmptySince < idleWorkerWindowCloseMs) return;
      if (sessionSubscribers.size > 0) return;
      await sanitizeWorkerBoundsBeforeClose(saved.windowId, saved.mode);
      for (const p of workerPages) {
        await callUpstreamInternal("Target.closeTarget", { targetId: p.targetId }, 3000).catch(() => {});
      }
      await fsp.rm(workerStateFile, { force: true }).catch(() => {});
      workerEmptySince = null;
      reapedEmptyIdleWorkers++;
    } finally {
      emptyWorkerCheckInFlight = false;
    }
  }

  function scheduleOrphanWorkerCheck() {
    if (!windowGuardEnabled || !hadNormalUserWindow) return;
    if (orphanCheckTimer) clearTimeout(orphanCheckTimer);
    orphanCheckTimer = setTimeout(() => {
      orphanCheckTimer = null;
      maybeReapOrphanIdleWorker().catch(() => {});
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
      upstreamConnectCount,
      clientCount: clients.size,
      activeSessions: sessionSubscribers.size,
      totalClientsServed,
      totalCallsForwarded,
      lastConnectError,
      lastConnectFailedAt,
      stateFile,
      windowGuard: {
        enabled: windowGuardEnabled,
        rescuedUserWindows,
        rescuedUserTabs,
        reapedOrphanWorkers,
        reapedEmptyIdleWorkers,
      },
    };
  }

  function handleUpstreamClosed(reason = "Upstream Chrome CDP closed") {
    upstream = null;
    clearGuardTimers();
    seenUserWindowIds.clear();
    rescuedWindowIds.clear();
    rescuingTargetIds.clear();
    hadNormalUserWindow = false;
    workerEmptySince = null;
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
        if (msg.method === "Target.targetCreated" && msg.params?.targetInfo?.type === "page") {
          inspectPageTargetForGuard(msg.params.targetInfo, { allowRecheck: true }).catch(() => {});
        } else if (msg.method === "Target.targetInfoChanged" && msg.params?.targetInfo?.type === "page") {
          inspectPageTargetForGuard(msg.params.targetInfo, { allowRecheck: false }).catch(() => {});
        } else if (msg.method === "Target.targetDestroyed" && msg.params?.targetId) {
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
          if (c.authed && !c.closed && (!isDiscoveryChatter || c.wantsTargetDiscovery)) {
            writeLine(c.socket, { type: "cdp", payload: msg });
          }
        }
      }
    }
  }

  async function ensureUpstream() {
    if (closing) {
      const err = new Error("CDP daemon is shutting down");
      err.code = "DAEMON_CLOSING";
      throw err;
    }
    if (upstream && upstream.readyState === 1) {
      const now = Date.now();
      if (now - lastWsUrlCheckAt < WS_URL_CHECK_THROTTLE_MS) {
        return upstream;
      }
      lastWsUrlCheckAt = now;
      const latestUrl = await resolveWsUrl();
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
        upstream = ws;
        upstreamConnectCount++;
        lastConnectError = null;
        lastConnectFailedAt = null;
        ws.addEventListener("message", (ev) => onUpstreamMessage(ev.data));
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
    const client = { socket, authed: false, closed: false, wantsTargetDiscovery: false, sessions: new Set() };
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
          await ensureUpstream();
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
          await ensureUpstream();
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
  if (heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (!upstream || upstream.readyState !== 1) return;
      const uid = seq++;
      const timer = setTimeout(() => {
        if (inflight.delete(uid) && upstream) {
          const old = upstream;
          upstream = null;
          try { old.close(); } catch {}
          handleUpstreamClosed("Upstream Chrome CDP heartbeat timeout");
        }
      }, 8000);
      if (typeof timer.unref === "function") timer.unref();
      inflight.set(uid, {
        internalResolve: () => {},
        internalReject: () => {},
        timer,
      });
      sendUpstreamRaw({ id: uid, method: "Browser.getVersion", params: {} });
      if (windowGuardEnabled) {
        scanExistingWindowsForGuard().catch(() => {});
        maybeReapOrphanIdleWorker().catch(() => {});
        maybeReapEmptyIdleWorker().catch(() => {});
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
    await writeDaemonStateAtomic(stateFile, {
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

function isDaemonUpToDate(status) {
  if (!status || status.version !== DAEMON_VERSION) return false;
  if (status.codeFingerprint && status.codeFingerprint !== LOCAL_CODE_FINGERPRINT) return false;
  return true;
}

export async function ensureDaemonRunning({ stateFile, waitTimeoutMs = 15000, autoUpgrade = true } = {}) {
  const resolved = getDaemonStateFile(stateFile);
  const fast = await readDaemonState(resolved);
  if (fast) {
    try {
      const pong = await sendControlCommand(fast, { type: "ping", id: 1 }, 1500);
      if (pong?.type === "pong") {
        if (!autoUpgrade || isDaemonUpToDate(pong.status)) {
          return { info: fast, status: pong.status, started: false };
        }
        // Never kick other active MCP/gwb-wait clients mid-flight; defer hot-restart until idle (clientCount <= 1 means only our ping probe).
        if (Number(pong.status?.clientCount || 0) > 1) {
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
          if (Number(pong.status?.clientCount || 0) > 1) {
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
    const child = spawn(process.execPath, [scriptPath, "--serve"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, GWB_DAEMON_STATE_FILE: resolved },
    });
    child.unref();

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
              writeLine(socket, { type: "ensure", id: 1 });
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
  const stateFile = getDaemonStateFile();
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
