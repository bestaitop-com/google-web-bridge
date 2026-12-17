import { resolveAutoApprove, runGeminiWeb } from "../drivers/gemini-web.mjs";
import { CdpClient, readChromeWsUrl, resolveDevToolsActivePortPath } from "./cdp.mjs";
import { getDaemonStatus, redactWsUrl } from "./daemon.mjs";
import { readLockStatus } from "./lock.mjs";
import { getStatePaths, listSessions } from "./state.mjs";

const MIN_NODE_VERSION = [22, 4, 0];

export function isNodeVersionSupported(version = process.version, min = MIN_NODE_VERSION) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version || ""));
  if (!m) return false;
  const cur = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i++) {
    if (cur[i] !== min[i]) return cur[i] > min[i];
  }
  return true;
}

export function redactWsUrlsInText(text) {
  if (typeof text !== "string" || !text) return text;
  return text.replace(/ws:\/\/[^\s)"'<>]+/gi, (match) => redactWsUrl(match));
}

/**
 * 3-step onboarding & connectivity diagnostic (optionally running an incognito
 * temporary-chat smoke prompt "Reply with exactly: OK").
 */
export async function runDoctor({
  smoke = false,
  model = "fast",
  thinking = "low",
  timeoutMs = 90000,
  deps = {},
} = {}) {
  const nodeVersion = deps.nodeVersion ?? process.version;
  const readWs = deps.readChromeWsUrl || readChromeWsUrl;
  const resolvePortPath = deps.resolveDevToolsActivePortPath || resolveDevToolsActivePortPath;
  const daemonStatusFn = deps.getDaemonStatus || getDaemonStatus;
  const acquireCdp = deps.acquireCdp || (() => CdpClient.acquire());
  const lockStatusFn = deps.readLockStatus || readLockStatus;
  const listSessionsFn = deps.listSessions || listSessions;
  const statePathsFn = deps.getStatePaths || getStatePaths;
  const autoApproveFn = deps.resolveAutoApprove || resolveAutoApprove;
  const runGeminiFn = deps.runGeminiWeb || runGeminiWeb;
  const nowFn = deps.now || Date.now;

  const nodeOk = isNodeVersionSupported(nodeVersion);
  const steps = [];
  const nextSteps = [];

  // Step 1: Node runtime & Chromium DevToolsActivePort discovery
  let wsInfo = null;
  let step1Ok = false;
  let step1Detail = {};
  const nodeError = !nodeOk
    ? `Node.js ${nodeVersion} is older than required >=22.4.0 (native WebSocket required).`
    : null;
  if (nodeError) {
    step1Detail = {
      nodeError,
      error: nodeError,
    };
    nextSteps.push("Upgrade Node.js to >=22.4.0.");
  }
  try {
    wsInfo = readWs();
    step1Ok = nodeOk;
    step1Detail = {
      ...step1Detail,
      port: wsInfo.port,
      source: wsInfo.source === "env" ? "env:GWB_CHROME_WS_URL" : wsInfo.source,
      wsUrl: redactWsUrl(wsInfo.wsUrl),
    };
  } catch (err) {
    step1Ok = false;
    const browserError = redactWsUrlsInText(err?.message || String(err));
    step1Detail = {
      ...step1Detail,
      code: err?.code || "CHROME_NOT_DEBUGGABLE",
      checkedDefaultPath: resolvePortPath(),
      browserError,
      error: nodeError ? `${nodeError} Also: ${browserError}` : browserError,
    };
    nextSteps.push(
      "Enable remote debugging in Chrome (chrome://inspect/#remote-debugging on Chrome 136+, or launch an isolated profile with --user-data-dir=... --remote-debugging-port=9222)."
    );
  }
  steps.push({
    step: 1,
    id: "runtime_and_browser",
    title: "Node runtime & Chromium debug endpoint",
    ok: step1Ok,
    skipped: false,
    ...step1Detail,
  });

  // Step 2: CDP multiplexer daemon & live browser connection
  let step2Ok = false;
  let step2Detail = {};
  if (!wsInfo || !nodeOk) {
    step2Detail = { skipped: true, reason: "Skipped because Step 1 failed." };
  } else {
    let daemon = await daemonStatusFn().catch(() => null);
    const lock = await lockStatusFn("chrome-bridge").catch(() => null);
    const sessions = await listSessionsFn().catch(() => []);
    let cdp = null;
    try {
      cdp = await acquireCdp();
      if (!daemon?.running && cdp?.meta?.viaDaemon) {
        daemon = await daemonStatusFn().catch(() => daemon);
      }
      const pages = await cdp.listPages();
      const workerWindow = await cdp.getWorkerWindowInfo();
      const geminiTabCount = pages.filter((p) => /gemini\.google\.com/i.test(p.url || "")).length;
      step2Ok = true;
      const daemonRunning = Boolean(daemon?.running || cdp?.meta?.viaDaemon);
      step2Detail = {
        skipped: false,
        viaDaemon: Boolean(cdp.meta?.viaDaemon),
        daemonRunning,
        chromePort: wsInfo.port,
        autoApproveDefault: autoApproveFn(),
        workerWindowMode: workerWindow?.mode || null,
        totalOpenTabs: pages.length,
        openGeminiTabs: geminiTabCount,
        lockHeld: Boolean(lock?.locked),
        savedSessionCount: sessions.length,
        stateDir: statePathsFn()?.home || statePathsFn()?.bridgeHome || null,
      };
      if (!daemonRunning) {
        nextSteps.push("Optional: run 'gwb daemon start' to reuse one upstream CDP socket and avoid repeated Chrome 144+ Allow popups.");
      }
    } catch (err) {
      step2Ok = false;
      step2Detail = {
        skipped: false,
        code: err?.code || "CDP_CONNECT_FAILED",
        daemonRunning: Boolean(daemon?.running),
        error: redactWsUrlsInText(err?.message || String(err)),
      };
      nextSteps.push("If Chrome 144+ prompted 'Allow remote debugging?', click Allow once and rerun 'gwb doctor'.");
    } finally {
      await cdp?.release?.().catch(() => {});
    }
  }
  steps.push({
    step: 2,
    id: "cdp_and_daemon",
    title: "CDP daemon & browser connection",
    ok: step2Ok,
    ...step2Detail,
  });

  // Step 3: Optional incognito Gemini Web smoke test
  let smokeResult = null;
  let step3;
  if (!smoke) {
    step3 = {
      step: 3,
      id: "gemini_smoke",
      title: "Gemini Web end-to-end smoke test",
      ok: true,
      skipped: true,
      reason: "Pass --smoke to send 'Reply with exactly: OK' in a fresh Temporary Chat (does not pollute history).",
    };
    if (step1Ok && step2Ok) {
      nextSteps.push("Run 'gwb doctor --smoke' to verify your Gemini Web login and DOM response end-to-end without saving chat history.");
    }
  } else if (!step1Ok || !step2Ok) {
    step3 = {
      step: 3,
      id: "gemini_smoke",
      title: "Gemini Web end-to-end smoke test",
      ok: false,
      skipped: true,
      reason: "Skipped because Chrome/CDP is not ready.",
    };
  } else {
    const t0 = nowFn();
    try {
      const res = await runGeminiFn({
        prompt: "Please reply with OK to confirm this connection works.",
        temporary: true,
        mode: "chat",
        model,
        thinking,
        timeoutMs,
        wait: true,
        keepTabOpen: false,
        agent: "doctor",
      });
      const elapsedMs = Math.max(0, nowFn() - t0);
      const preview = String(res?.responseText || "").trim().slice(0, 120);
      const matched = /\bok\b/i.test(preview);
      const smokeOk = Boolean(res?.ok && matched);
      smokeResult = {
        ok: smokeOk,
        status: res?.status || "unknown",
        matched,
        elapsedMs,
        modelRequested: model,
        modelSelected: res?.modelSelection?.modelSelected || null,
        thinkingSelected: res?.modelSelection?.thinkingSelected || null,
        temporary: Boolean(res?.temporary),
        rateLimitBanner: res?.rateLimitBanner || null,
        responsePreview: preview,
        note: res?.note || null,
      };
      if (res?.status === "rate_limited") {
        nextSteps.push("Gemini Web reported a rate/quota limit. Wait for quota reset or switch to a lower tier (e.g. --model fast).");
      } else if (!smokeOk) {
        nextSteps.push("Confirm you are signed into https://gemini.google.com/app in the connected Chrome window and retry 'gwb doctor --smoke'.");
      }
      step3 = {
        step: 3,
        id: "gemini_smoke",
        title: "Gemini Web end-to-end smoke test",
        ok: smokeOk,
        skipped: false,
        ...smokeResult,
      };
    } catch (err) {
      const elapsedMs = Math.max(0, nowFn() - t0);
      smokeResult = {
        ok: false,
        status: err?.code || "SMOKE_ERROR",
        matched: false,
        elapsedMs,
        error: redactWsUrlsInText(err?.message || String(err)),
      };
      nextSteps.push("Inspect the error above (e.g. sign into https://gemini.google.com/app or complete any visible CAPTCHA in Chrome) and retry.");
      step3 = {
        step: 3,
        id: "gemini_smoke",
        title: "Gemini Web end-to-end smoke test",
        ok: false,
        skipped: false,
        ...smokeResult,
      };
    }
  }
  steps.push(step3);

  return {
    ok: Boolean(step1Ok && step2Ok && step3.ok),
    node: { version: nodeVersion, ok: nodeOk, required: ">=22.4.0" },
    steps,
    smoke: smokeResult,
    nextSteps,
  };
}
