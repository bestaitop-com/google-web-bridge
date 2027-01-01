import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BridgeError, CdpClient } from "../lib/cdp.mjs";
import { ensureDaemonRunning, getDaemonStatus, stopDaemon } from "../lib/daemon.mjs";
import { BRIDGE_HOME, randomJitterMs, sleep, withBridgeLock } from "../lib/lock.mjs";
import { sendDesktopNotification } from "../lib/notify.mjs";
import { activeGeminiReservations, hasActiveTabLeases, reserveGeminiJob } from "../lib/tab-lease.mjs";
import {
  clearSurfaceCooldown,
  deleteSession,
  getSession,
  getSurfaceCooldown,
  listSessions,
  loadConfigSync,
  recordSurfaceAction,
  setSurfaceCooldown,
  upsertSession,
  waitForSurfacePacing,
} from "../lib/state.mjs";

const GEMINI_APP_URL = "https://gemini.google.com/app";
const APPROVAL_LOG_FILE = path.join(BRIDGE_HOME, "approvals.jsonl");
const DEFAULT_UPLOAD_TIMEOUT_MS = 180000;
const DEFAULT_AUTO_OUT_THRESHOLD_CHARS = 12000;
const TRANSPORT_DISCONNECT_CODES = new Set([
  "CDP_CLOSED",
  "CDP_CONNECT_TIMEOUT",
  "CDP_CONNECT_ERROR",
  "CDP_SEND_ERROR",
  "DAEMON_CLOSED",
  "DAEMON_TIMEOUT",
  "DAEMON_START_TIMEOUT",
  "DAEMON_AUTH_ERROR",
  "CHROME_NOT_DEBUGGABLE",
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ERR_SOCKET_CLOSED",
]);

function isTransportDisconnectError(err) {
  const code = String(err?.code || "");
  if (TRANSPORT_DISCONNECT_CODES.has(code)) return true;
  const msg = String(err?.message || "");
  return /WebSocket is not open|socket hang up|ECONNRESET|ECONNREFUSED|CDP daemon closed|Upstream Chrome CDP closed/i.test(msg);
}

export function resolveAutoOutThreshold(override = undefined) {
  if (override !== undefined && override !== null) {
    const n = Number(override);
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_AUTO_OUT_THRESHOLD_CHARS;
  }
  const env = process.env.GWB_AUTO_OUT_THRESHOLD;
  if (env !== undefined && env !== "") {
    const n = Number(env);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  const cfgVal = loadConfigSync().autoOutThresholdChars;
  if (cfgVal !== undefined && cfgVal !== null && cfgVal !== "") {
    const n = Number(cfgVal);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return DEFAULT_AUTO_OUT_THRESHOLD_CHARS;
}

export async function maybeAutoSpillOutput({
  text = "",
  outFile = null,
  autoOutThresholdChars = undefined,
  sessionKey = null,
  prefix = "gemini-output",
  autoOutDir = null,
  previewChars = 2000,
  nowFn = Date.now,
} = {}) {
  const fullText = String(text || "");
  const threshold = resolveAutoOutThreshold(autoOutThresholdChars);
  let savedOutFile = null;
  let autoSavedOutFile = false;
  let effectiveOutFile = outFile || null;
  if (!effectiveOutFile && threshold > 0 && fullText.length > threshold) {
    const slug = String(sessionKey || prefix).replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60);
    const ts = new Date(nowFn()).toISOString().replace(/[:.]/g, "-");
    const outDir = autoOutDir || path.join(BRIDGE_HOME, "outputs");
    effectiveOutFile = path.join(outDir, `${slug}-${ts}.md`);
    autoSavedOutFile = true;
  }
  if (effectiveOutFile && fullText) {
    savedOutFile = await writeTextAtomic(effectiveOutFile, fullText);
  }
  const maxPreview = Math.max(0, Number(previewChars) || 0);
  const responsePreview = maxPreview > 0 ? fullText.slice(0, maxPreview) : "";
  const responseTruncated = savedOutFile !== null && fullText.length > responsePreview.length;
  return { savedOutFile, autoSavedOutFile, responsePreview, responseTruncated };
}

export function resolveAutoApprove(autoApprove) {
  if (autoApprove !== undefined && autoApprove !== null) {
    return Boolean(autoApprove);
  }
  const env = process.env.GWB_AUTO_APPROVE_TASK;
  if (env !== undefined && env !== "") {
    return !["0", "false", "no", "off"].includes(String(env).trim().toLowerCase());
  }
  const cfgVal = loadConfigSync().autoApproveTask;
  if (cfgVal !== undefined && cfgVal !== null && cfgVal !== "") {
    if (typeof cfgVal === "boolean") return cfgVal;
    return !["0", "false", "no", "off"].includes(String(cfgVal).trim().toLowerCase());
  }
  return true;
}

function hashFingerprint(fpRaw) {
  return crypto.createHash("sha256").update(String(fpRaw || "")).digest("hex").slice(0, 16);
}

async function appendApprovalLog(entry) {
  try {
    await fsp.mkdir(path.dirname(APPROVAL_LOG_FILE), { recursive: true });
    await fsp.appendFile(
      APPROVAL_LOG_FILE,
      JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n",
      "utf8"
    );
  } catch {
    // never fail a task because audit logging failed
  }
}

function findConfirmationCardsJs() {
  return `(() => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const isEnabled = (el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    const allowRe = /^(允许|允许一次|在此对话中允许|始终允许|确认|批准|Allow|Allow once|Allow for this chat|Always allow|Confirm|Approve)$/i;
    const denyRe = /^(不允许|暂不允许|拒绝|取消|Don['’]?t allow|Deny|Decline|Reject|Cancel)$/i;
    const allowPriority = (lbl) => {
      if (/^(始终允许|Always allow)$/i.test(lbl)) return 3;
      if (/^(在此对话中允许|Allow for this chat)$/i.test(lbl)) return 2;
      if (/^(允许一次|Allow once)$/i.test(lbl)) return 0;
      return 1;
    };
    const labelOf = (el) => (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ');
    const btns = [...document.querySelectorAll('button, [role="button"]')].filter(
      (b) => vis(b) && isEnabled(b) && !b.closest('bard-sidenav, mat-sidenav, [role="navigation"], conversations-list')
    );
    const denyBtns = btns.filter((b) => denyRe.test(labelOf(b)));
    const allowBtns = btns
      .filter((b) => allowRe.test(labelOf(b)))
      .sort((a, b) => allowPriority(labelOf(b)) - allowPriority(labelOf(a)));
    const stopTags = new Set(['BODY', 'HTML', 'MAIN', 'CHAT-WINDOW', 'INFINITE-SCROLLER', 'BARD-SIDENAV', 'MAT-SIDENAV-CONTENT']);
    const seenRoots = new Set();
    const cards = [];
    for (const allowBtn of allowBtns) {
      let cur = allowBtn.parentElement;
      let pairRoot = null;
      let denyBtn = null;
      for (let d = 0; d < 12 && cur && !stopTags.has(cur.tagName); d++) {
        const hit = denyBtns.find((db) => db !== allowBtn && cur.contains(db));
        if (hit) {
          pairRoot = cur;
          denyBtn = hit;
          break;
        }
        cur = cur.parentElement;
      }
      if (!pairRoot || !denyBtn) continue;
      if (seenRoots.has(pairRoot)) continue;
      seenRoots.add(pairRoot);
      let cardRoot = pairRoot;
      for (let d = 0; d < 4 && cardRoot.parentElement && !stopTags.has(cardRoot.parentElement.tagName); d++) {
        const txtLen = (cardRoot.textContent || '').trim().length;
        if (txtLen >= 60 || cardRoot.querySelector('pre, code')) break;
        cardRoot = cardRoot.parentElement;
      }
      const rawText = (cardRoot.innerText || cardRoot.textContent || '').trim();
      const text = rawText.slice(0, 4000);
      if (/删除对话|Delete chat|删除此对话|Delete this chat/i.test(text) && !/Cwd:|了解相关风险|Learn more|可信来源|可能敏感/i.test(text)) {
        continue;
      }
      const cwdMatch = text.match(/Cwd:\\s*([^\\n\\r]+)/i);
      const codeEl = cardRoot.querySelector('pre, code');
      const code = codeEl ? (codeEl.textContent || '').trim().slice(0, 1500) : null;
      const allowLabel = labelOf(allowBtn);
      const denyLabel = labelOf(denyBtn);
      const fpRaw = (allowLabel + '|' + denyLabel + '|' + (cwdMatch ? cwdMatch[1].trim() : '') + '|' + text.replace(/\\s+/g, ' ').slice(0, 500)).trim();
      cards.push({
        index: cards.length,
        allowLabel,
        denyLabel,
        cwd: cwdMatch ? cwdMatch[1].trim() : null,
        code,
        text,
        fpRaw,
        allowBtn,
        denyBtn,
      });
    }
    return cards;
  })()`;
}

function hydrateCards(rawCards) {
  if (!Array.isArray(rawCards)) return [];
  return rawCards.map((c, idx) => ({
    index: idx,
    allowLabel: c.allowLabel,
    denyLabel: c.denyLabel,
    cwd: c.cwd || null,
    code: c.code || null,
    text: c.text || "",
    fpRaw: c.fpRaw || "",
    fingerprint: hashFingerprint(c.fpRaw || `${idx}:${c.allowLabel}:${c.text}`),
  }));
}

function stripInternalCardFields(card) {
  return {
    index: card.index,
    allowLabel: card.allowLabel,
    denyLabel: card.denyLabel,
    cwd: card.cwd,
    fingerprint: card.fingerprint,
    snippet: (card.text || "").slice(0, 1000),
  };
}

function findSubagentsJs() {
  return `((latest, beforeCount) => {
    const resps = ${queryModelResponsesJsExpr()};
    const rows = [...document.querySelectorAll('remy-subagents-status-row')].map((r) => {
      const text = (r.textContent || '').replace(/\\s+/g, ' ').trim();
      const hasCheck = !!r.querySelector('[fonticonname="check_circle"], [data-mat-icon-name="check_circle"]');
      const done = hasCheck || /所有子智能体均已完成|All subagents?\\s+(?:have\\s+)?(?:completed|finished|done)/i.test(text);
      return { text: text.slice(0, 160), done, inLatest: Boolean(latest && latest.contains(r)) };
    });
    const waitingBanner = [...document.querySelectorAll('spark-waiting-for-user-banner')]
      .map((b) => (b.textContent || '').replace(/\\s+/g, ' ').trim())
      .filter(Boolean)
      .join(' | ')
      .slice(0, 400);
    const turnResps = resps.slice(Math.max(0, Number(beforeCount) || 0));
    const turnThinking = turnResps
      .map((mr) => (mr.querySelector('spark-thinking-steps')?.textContent || '').replace(/\\s+/g, ' ').trim())
      .join(' ');
    const latestThinking = latest
      ? (latest.querySelector('spark-thinking-steps')?.textContent || '').replace(/\\s+/g, ' ').trim()
      : '';
    const latestThinkingTail = latestThinking.slice(-120);
    const latestThinkingDone = /(?:已完成|Done|Completed)\\s*$/i.test(latestThinkingTail);
    const latestMc = latest
      ? [...latest.querySelectorAll('message-content, [data-model-response-turn-id]')].map((m) => (m.textContent || '').trim()).join(' ').trim()
      : '';
    // Hydrogen/Neon may omit <remy-subagents-status-row> while subagents run (or across the whole turn),
    // emitting a short interim dispatch reply while spark-thinking-steps stays in an active/adjusting state.
    const sawParallelInTurn = rows.length > 0 || /Running tasks in parallel|派发子(?:智能体|代理)|监控子代理状态|on hold for subagent|智能体\\s*1\\b/i.test(turnThinking);
    const thinkingActive = !latestThinkingDone && /Running tasks in parallel|on hold for subagent|派发子(?:智能体|代理)|监控子代理状态|正在处理新指示|正在根据你的说明重新调整|已了解，调整中|Listing subagent statuses/i.test(latestThinkingTail);
    const isShortDispatchMc =
      latestMc.length > 0 &&
      latestMc.length < 400 &&
      /(?:已|正在).{0,16}(?:并行)?(?:派出|派发|启动|委派).{0,24}(?:子代理|子智能体|sub-?agent)[\\s\\S]{0,60}(?:等待|异步|结果|返回|完成)|(?:dispatched|spawned|launched|waiting\\s+for).{0,40}sub-?agent/i.test(latestMc);
    const hasLatestGenFiles = Boolean(latest && latest.querySelector('generated-file, gem-icon-button.download-icon-button'));
    const isInterimProgressMc =
      sawParallelInTurn &&
      !latestThinkingDone &&
      !hasLatestGenFiles &&
      latestMc.length > 0 &&
      latestMc.length < 240 &&
      /^(?:正在|已汇总|接下来|随后|现在(?:正在|开始)|I(?:'m| am)\\s+(?:now\\s+)?(?:synthesizing|compiling|packaging|finalizing|verifying|running))[\\s\\S]{0,180}(?:随后|接着|即将|并生成|并打包|交付压缩包|压缩包|盲审|门禁|then\\s+(?:run|compile|package|generate|deliver))/i.test(latestMc);
    const running = rows.some((r) => !r.done) || thinkingActive;
    const latestIsDispatch = rows.some((r) => r.inLatest) || (sawParallelInTurn && (isShortDispatchMc || isInterimProgressMc) && !latestThinkingDone);
    return {
      count: rows.length,
      sawParallelInTurn,
      running,
      latestIsDispatch,
      latestThinkingDone,
      rows,
      waitingBanner: waitingBanner || null,
    };
  })`;
}

async function clickConfirmationButton(cdp, sessionId, { fpRaw = null, cardIndex = 0, decision = "allow" } = {}) {
  await cdp.evalJs(sessionId, dismissWellbeingDialogJsExpr(), { timeoutMs: 3000 }).catch(() => {});
  const field = decision === "deny" ? "denyBtn" : "allowBtn";
  const jsFinder = `(() => {
    const cards = ${findConfirmationCardsJs()};
    const targetFp = ${JSON.stringify(fpRaw)};
    let hit = targetFp ? cards.find((c) => c.fpRaw === targetFp) : null;
    if (!hit && cards[${Number(cardIndex) || 0}]) hit = cards[${Number(cardIndex) || 0}];
    return hit ? hit.${field} : null;
  })()`;
  const clicked = await cdp.clickElement(sessionId, jsFinder);
  if (clicked) return true;
  // Fallback to DOM click if element had transient layout changes
  return cdp.evalJs(
    sessionId,
    `(() => {
      const el = ${jsFinder};
      if (!el) return false;
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      el.click();
      return true;
    })()`
  );
}

export const GEMINI_MODEL_ALIASES = {
  fast: "hydrogen",
  thinking: "neon",
  pro: "carbon",
};

export function normalizeGeminiModel(model) {
  if (!model) return "";
  const key = String(model).trim().toLowerCase();
  return GEMINI_MODEL_ALIASES[key] || key;
}

export const MODEL_PATTERNS = {
  auto: "/^(?:自动|Auto)(?:\\b|\\s|$)|\\bAuto\\b/i",
  hydrogen: "/4\\s*Hydrogen|\\bHydrogen\\b|日常帮助|^(?:快速|Fast)(?:模式|\\b|\\s|$)|\\bFlash\\b/i",
  helium: "/4\\s*Helium|\\bHelium\\b/i",
  neon: "/4\\s*Neon|\\bNeon\\b|更深入的分析|^(?:思考|推理)(?!等级)(?:模式|\\b|\\s|$)|\\bThinking\\b(?!\\s*level)/i",
  carbon: "/4\\s*Carbon|\\bCarbon\\b|代码和复杂工作|^(?:Pro)(?:模式|\\b|\\s|$)|\\bPro\\b/i",
};

const THINKING_PATTERNS = {
  low: "/^(?:低|Low)(?:\\b|\\s|$)/i",
  medium: "/^(?:中|Medium)(?:\\b|\\s|$)/i",
  high: "/^(?:高|High)(?:\\b|\\s|$)/i",
};

const TOOL_LABELS = {
  deep_research: ["Deep Research", "深度研究"],
  canvas: ["Canvas"],
  image: ["制作图片", "Create image"],
  video: ["制作视频", "Create video"],
  music: ["制作音乐", "Create music"],
};

export const MODEL_TEST_ID_HINTS = {
  hydrogen: ["mode_category_fast"],
  helium: ["mode_category_helium", "mode_category_fast"],
  neon: ["mode_category_pro", "mode_category_thinking"],
  carbon: ["mode_category_ultra"],
};

export const TURN_HISTORY_SELECTOR = 'model-response, [data-test-id="model-response"], user-query, [data-test-id="user-query"]';
const UI_CHROME_STRIP_SELECTOR = 'button, [role="toolbar"], [data-hide-from-message-actions], mat-icon, .mat-icon, script, style';
const UI_CHROME_HIDE_CSS =
  'model-response :is(button, [role="toolbar"], [data-hide-from-message-actions], mat-icon, .mat-icon), ' +
  '[data-test-id="model-response"] :is(button, [role="toolbar"], [data-hide-from-message-actions], mat-icon, .mat-icon) ' +
  '{ display: none !important; }';

export const RATE_LIMIT_PATTERNS = [
  /reached your limit/i,
  /you'?ve reached (?:your|the) (?:current )?(?:usage )?limit/i,
  /usage limit/i,
  /limit reached/i,
  /limit resets? at/i,
  /rate limit(?: exceeded)?/i,
  /too many requests/i,
  /quota exceeded/i,
  /daily limit/i,
  /已达到上限/,
  /已达上限/,
  /已达到.*用量限额/,
  /达到.*用量限额/,
  /用量限额将于/,
  /额度将于.{0,30}重置/,
  /超出额度/,
  /额度已用尽/,
  /请求过于频繁/,
  /使用次数已达上限/,
  /暂时无法使用此模型/,
];

export const RATE_LIMIT_SOFT_WARNING_RE = /approaching|close to|nearly reached|接近|即将|快要/i;

export function isDeepResearchRateLimitBanner(text = "") {
  return /deep\s*research/i.test(String(text || ""));
}

/**
 * Parse a local reset time from a Gemini Web rate-limit banner, e.g.:
 * - "已达到上限 · 额度将于17:42重置"
 * - "Deep Research 的用量限额将于 12月16日17:42 重置"
 * - "Limit reached · Resets at 5:42 PM" / "Resets at 17:42"
 * - "Try again in 25 minutes" / "25 分钟后重置"
 */
const EN_MONTH_MAP = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function resolveHourWithMeridiem(rawHour, merRaw) {
  const hour = Number(rawHour);
  if (!Number.isInteger(hour)) return null;
  const mer = String(merRaw || "").trim().toUpperCase();
  if (!mer) {
    return hour >= 0 && hour <= 23 ? hour : null;
  }
  if (mer === "AM" || /^(?:凌晨|早上|清晨|上午)$/.test(mer)) {
    if (hour === 12) return 0;
    return hour >= 0 && hour <= 11 ? hour : null;
  }
  if (mer === "中午") {
    if (hour === 12) return 12;
    if (hour >= 1 && hour <= 11) return hour < 11 ? hour + 12 : 11;
    return null;
  }
  if (mer === "PM" || /^(?:下午|傍晚|晚上|夜间)$/.test(mer)) {
    if (hour === 12) return 12;
    if (hour >= 1 && hour <= 11) return hour + 12;
    if (hour >= 13 && hour <= 23) return hour;
    return null;
  }
  return null;
}

function buildExplicitDateReset(now, month, day, hour, minute, resetTimeText) {
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  const makeForYear = (yr) => {
    const cand = new Date(yr, month - 1, day, hour, minute, 0, 0);
    return cand.getMonth() === month - 1 && cand.getDate() === day ? cand : null;
  };
  let dt = makeForYear(now.getFullYear());
  if (!dt) dt = makeForYear(now.getFullYear() + 1);
  if (!dt) return null;

  // Cross-year forward rollover (e.g. Dec 31 23:30 -> "1月1日 00:30"), bounded to <= 60 days ahead
  if (dt.getTime() < now.getTime() - 12 * 3600000) {
    const nextYr = makeForYear(dt.getFullYear() + 1);
    if (nextYr && nextYr.getTime() - now.getTime() <= 60 * 86400000) {
      dt = nextYr;
    }
  } else if (dt.getTime() - now.getTime() > 180 * 86400000) {
    // Stale cross-year banner (e.g. "12月31日 23:55" read on Jan 1 00:05) belongs to previous year, not +365 days
    const prevYr = makeForYear(dt.getFullYear() - 1);
    if (prevYr) dt = prevYr;
  }
  const resetAtMs = dt.getTime();
  return {
    resetTimeText: String(resetTimeText || "").trim(),
    resetAtMs,
    resetAtIso: new Date(resetAtMs).toISOString(),
    waitMs: Math.max(0, resetAtMs - now.getTime()),
  };
}

export function parseRateLimitResetTime(bannerText = "", nowInput = new Date()) {
  const text = String(bannerText || "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  const now = nowInput instanceof Date ? nowInput : new Date(nowInput);
  if (Number.isNaN(now.getTime())) return null;

  // 1. Relative duration: "in 1 hour 30 minutes", "in 25 minutes", "2 小时 15 分钟后", "25 分钟后"
  const relCompoundEn = text.match(/(?:in|after)\s+(\d{1,2})\s*(?:hours?|hrs?)(?:\s*(?:and\s*)?(\d{1,2})\s*(?:minutes?|mins?))?\b/i);
  const relCompoundZh = text.match(/(\d{1,2})\s*小时(?:\s*(\d{1,2})\s*分钟?)?后/);
  if (relCompoundEn || relCompoundZh) {
    const m = relCompoundEn || relCompoundZh;
    const hrs = Number(m[1] || 0);
    const mins = Number(m[2] || 0);
    const totalMs = hrs * 3600000 + mins * 60000;
    if (totalMs > 0) {
      const resetAtMs = now.getTime() + totalMs;
      return {
        resetTimeText: m[0].trim(),
        resetAtMs,
        resetAtIso: new Date(resetAtMs).toISOString(),
        waitMs: totalMs,
      };
    }
  }
  const relMatch =
    text.match(/(?:in|after)\s+(\d{1,3})\s*(minutes?|mins?|hours?|hrs?)\b/i) ||
    text.match(/(\d{1,3})\s*(分钟|小时)后/);
  if (relMatch) {
    const qty = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    if (Number.isFinite(qty) && qty > 0) {
      const mult = unit.startsWith("h") || unit === "小时" ? 3600000 : 60000;
      const resetAtMs = now.getTime() + qty * mult;
      return {
        resetTimeText: relMatch[0].trim(),
        resetAtMs,
        resetAtIso: new Date(resetAtMs).toISOString(),
        waitMs: Math.max(0, resetAtMs - now.getTime()),
      };
    }
  }

  // 2A. Chinese month/day + optional Chinese meridiem + HH:MM (+ optional AM/PM)
  const zhDateTime = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(凌晨|早上|清晨|上午|中午|下午|傍晚|晚上|夜间)?\s*(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i);
  if (zhDateTime) {
    const month = Number(zhDateTime[1]);
    const day = Number(zhDateTime[2]);
    const hour = resolveHourWithMeridiem(zhDateTime[4], zhDateTime[3] || zhDateTime[6]);
    const minute = Number(zhDateTime[5]);
    if (hour !== null) {
      const built = buildExplicitDateReset(now, month, day, hour, minute, zhDateTime[0]);
      if (built) return built;
    }
  }

  // 2B. English Month + Day + Time ("Dec 18, 5:42 PM", "December 18 at 17:42", or "5:42 PM on Dec 18")
  const enMonthFirst = text.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(?:at\s*)?|\s+)(\d{1,2}):(\d{2})(?:\s*(AM|PM))?\b/i
  );
  if (enMonthFirst) {
    const month = EN_MONTH_MAP[enMonthFirst[1].toLowerCase().replace(/\.$/, "")];
    const day = Number(enMonthFirst[2]);
    const hour = resolveHourWithMeridiem(enMonthFirst[3], enMonthFirst[5]);
    const minute = Number(enMonthFirst[4]);
    if (month && hour !== null) {
      const built = buildExplicitDateReset(now, month, day, hour, minute, enMonthFirst[0]);
      if (built) return built;
    }
  }
  const enTimeFirst = text.match(
    /\b(\d{1,2}):(\d{2})(?:\s*(AM|PM))?\s+(?:on\s+)?(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/i
  );
  if (enTimeFirst) {
    const month = EN_MONTH_MAP[enTimeFirst[4].toLowerCase().replace(/\.$/, "")];
    const day = Number(enTimeFirst[5]);
    const hour = resolveHourWithMeridiem(enTimeFirst[1], enTimeFirst[3]);
    const minute = Number(enTimeFirst[2]);
    if (month && hour !== null) {
      const built = buildExplicitDateReset(now, month, day, hour, minute, enTimeFirst[0]);
      if (built) return built;
    }
  }

  // 2C. Explicit "tomorrow" / "明天" / "明日" + time ("tomorrow at 9:30 AM", "明天下午2:00", "明天 09:30")
  const tmrMatch =
    text.match(/\btomorrow\s*(?:at\s*)?(\d{1,2}):(\d{2})(?:\s*(AM|PM))?\b/i) ||
    text.match(/(?:明天|明日)\s*(凌晨|早上|清晨|上午|中午|下午|傍晚|晚上|夜间)?\s*(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i);
  if (tmrMatch) {
    const isZh = /^(?:明天|明日)/.test(tmrMatch[0]);
    const hour = isZh
      ? resolveHourWithMeridiem(tmrMatch[2], tmrMatch[1] || tmrMatch[4])
      : resolveHourWithMeridiem(tmrMatch[1], tmrMatch[3]);
    const minute = Number(isZh ? tmrMatch[3] : tmrMatch[2]);
    if (hour !== null && minute >= 0 && minute <= 59) {
      const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hour, minute, 0, 0);
      const resetAtMs = dt.getTime();
      return {
        resetTimeText: tmrMatch[0].trim(),
        resetAtMs,
        resetAtIso: new Date(resetAtMs).toISOString(),
        waitMs: Math.max(0, resetAtMs - now.getTime()),
      };
    }
  }

  // 3. 12-hour clock (English AM/PM or Chinese 上午/下午/晚上/凌晨): "5:42 PM", "下午5:42", "晚上 8:15"
  const zhMerMatch = text.match(/(凌晨|早上|清晨|上午|中午|下午|傍晚|晚上|夜间)\s*(\d{1,2}):(\d{2})(?!\d)/);
  const ampmMatch = text.match(/\b(\d{1,2}):(\d{2})\s*(AM|PM)\b/i);
  if (zhMerMatch || ampmMatch) {
    const hour = zhMerMatch
      ? resolveHourWithMeridiem(zhMerMatch[2], zhMerMatch[1])
      : resolveHourWithMeridiem(ampmMatch[1], ampmMatch[3]);
    const minute = Number(zhMerMatch ? zhMerMatch[3] : ampmMatch[2]);
    const label = (zhMerMatch ? zhMerMatch[0] : ampmMatch[0]).trim();
    if (hour !== null && minute >= 0 && minute <= 59) {
      const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
      if (dt.getTime() < now.getTime() - 5 * 60000) {
        dt.setDate(dt.getDate() + 1);
      }
      const resetAtMs = dt.getTime();
      return {
        resetTimeText: label,
        resetAtMs,
        resetAtIso: new Date(resetAtMs).toISOString(),
        waitMs: Math.max(0, resetAtMs - now.getTime()),
      };
    }
  }

  // 4. 24-hour clock: "17:42"
  const hmMatch = text.match(/(?:^|[^\d:])(\d{1,2}):(\d{2})(?!\d)/);
  if (hmMatch) {
    const hour = Number(hmMatch[1]);
    const minute = Number(hmMatch[2]);
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
      if (dt.getTime() < now.getTime() - 5 * 60000) {
        dt.setDate(dt.getDate() + 1);
      }
      const resetAtMs = dt.getTime();
      return {
        resetTimeText: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
        resetAtMs,
        resetAtIso: new Date(resetAtMs).toISOString(),
        waitMs: Math.max(0, resetAtMs - now.getTime()),
      };
    }
  }

  return null;
}

export function dismissWellbeingDialogJsExpr() {
  return `(() => {
    const vis = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const dialogs = [...document.querySelectorAll('mat-dialog-container, .mat-mdc-dialog-container, [role="dialog"]')].filter(vis);
    const wellbeingRe = /(?:休息一下[\\s\\S]{0,180}(?:AI|Gemini|聊了)|take a break[\\s\\S]{0,180}(?:AI|Gemini|chatting))/i;
    const okBtnRe = /^(?:知道了|好的|关闭|Got it|OK|Dismiss|Close)$/i;
    const dangerousDlgRe = /(?:删除|移除|清空|重置|退出登录|允许|不允许|Delete|Remove|Clear|Reset|Sign\s*out|Allow|Deny|Discard)/i;
    for (const dlg of dialogs) {
      const text = (dlg.innerText || dlg.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!text || text.length > 500) continue;
      if (dangerousDlgRe.test(text)) continue;
      if (!wellbeingRe.test(text)) continue;
      const btn = [...dlg.querySelectorAll('button, [role="button"]')].find(
        (b) => vis(b) && !b.disabled && b.getAttribute?.('aria-disabled') !== 'true' && okBtnRe.test((b.innerText || b.textContent || '').trim())
      );
      if (btn) {
        const label = (btn.innerText || btn.textContent || '').trim();
        btn.click();
        return { dismissed: true, label };
      }
    }
    return { dismissed: false };
  })()`;
}

export function findGeneratedFilesJsFn() {
  return `((latest) => {
    const vis = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const seen = new Set();
    const roots = [];
    for (const el of document.querySelectorAll('generated-file')) {
      if (vis(el) && !seen.has(el)) { seen.add(el); roots.push(el); }
    }
    if (roots.length === 0) {
      for (const btn of document.querySelectorAll('gem-icon-button.download-icon-button button, button[aria-label^="下载“"], button[aria-label^="Download "]')) {
        if (!vis(btn)) continue;
        const container = btn.closest('generated-file, .attachment-container, .chip-lr') || btn.parentElement;
        if (container && !seen.has(container)) { seen.add(container); roots.push(container); }
      }
    }
    const items = [];
    for (const root of roots) {
      const dlBtn =
        root.querySelector('gem-icon-button.download-icon-button button') ||
        [...root.querySelectorAll('button')].find((b) => vis(b) && /下载|download/i.test(b.getAttribute('aria-label') || b.textContent || ''));
      if (!dlBtn || !vis(dlBtn)) continue;
      const aria = (dlBtn.getAttribute('aria-label') || '').trim();
      const quoted = aria.match(/[“"「『]([^”"」』]+)[”"」』]/) || aria.match(/^(?:下载|Download)\\s+(.+)$/i);
      const rawName = (quoted?.[1] || root.querySelector('.file-name-lr')?.textContent || '').replace(/\\s+/g, ' ').trim();
      const cardText = (root.innerText || root.textContent || '').replace(/\\s+/g, ' ').trim();
      const typeMatch = cardText.match(/\\b(ZIP|TAR|GZ|TGZ|PDF|CSV|TSV|JSON|MD|TXT|PY|JS|TS|PATCH|DIFF|HTML|DOCX|XLSX|PPTX|PNG|JPG|MP4|WAV)\\b/i);
      const fileType = typeMatch ? typeMatch[1].toUpperCase() : null;
      const turnEl = typeof root.closest === 'function' ? root.closest('model-response, [data-test-id="model-response"]') : null;
      const inLatestTurn = Boolean(latest && turnEl && turnEl === latest);
      items.push({
        index: items.length,
        name: rawName || ('artifact-' + (items.length + 1)),
        fileType,
        downloadAria: aria || null,
        inLatestTurn,
        hasTurnAncestor: Boolean(turnEl),
      });
    }
    return items;
  })`;
}

export function buildDownloadCommandHint({ sessionKey = null, url = null, outDir = null } = {}) {
  const dirPart = outDir ? ` --out-dir ${JSON.stringify(outDir)}` : ` --out-dir "./gemini-artifacts"`;
  if (sessionKey) return `gwb gemini-download --session ${JSON.stringify(sessionKey)}${dirPart}`;
  if (url) return `gwb gemini-download --url ${JSON.stringify(url)}${dirPart}`;
  return null;
}

export const PAGE_ERROR_PATTERNS = [
  /something went wrong/i,
  /an error occurred/i,
  /unable to (?:generate|create|complete) (?:a )?response/i,
  /unable to answer/i,
  /can(?:not|'t|’t) answer/i,
  /network error/i,
  /connection (?:lost|interrupted|error)/i,
  /request (?:failed|timed out)/i,
  /server error/i,
  /出了点问题/,
  /发生了?(?:未知)?错误/,
  /无法生成回复/,
  /(?:目前|暂时)无法回答/,
  /网络连接(?:异常|已断开|中断)/,
  /响应(?:失败|中断)/,
  /服务暂时不可用/,
];

// Full-bubble standalone error notices rendered inside <message-content> rather than an external banner
// (e.g. "Gemini 目前无法回答。请稍后重试。"). Strict anchoring avoids false positives on normal LLM prose.
export const MODEL_ERROR_RESPONSE_PATTERNS = [
  /^(?:Gemini\s*)?(?:目前|暂时)无法回答[。，,.!！]*(?:\s*请稍后(?:重|再)?试[。，,.!！]*)?$/i,
  /^(?:Gemini\s*)?(?:can(?:not|'t|’t)|is unable to|isn['’]t able to)\s+answer(?:\s+(?:this|that|your request|this request))?(?:\s+(?:right now|at the moment))?[.,]*(?:\s*please try again(?:\s+later)?[.]*)?$/i,
  /^(?:出了点问题|发生了?(?:未知)?错误|无法生成回复)[。，,.!！]*(?:\s*请稍后(?:重|再)?试[。，,.!！]*)?$/i,
  /^(?:something went wrong|an error occurred)[.,]*(?:\s*please try again(?:\s+later)?[.]*)?$/i,
  /^(?:我们的)?服务器(?:已达|达到|目前处于)负载上限[。，,.!！]*(?:\s*请稍后(?:重|再)?试[。，,.!！]*)?$/i,
  /^(?:our )?servers? (?:are|is) (?:currently )?(?:at capacity|overloaded)[.,!]*(?:\s*please try again(?:\s+later)?[.]*)?$/i,
];

export const SANDBOX_FILE_SYNC_ERROR_RE =
  /File sync error:\s*failed to write a file to the sandbox filesystem|failed to sync (?:uploaded )?files? to (?:the )?sandbox/i;

export function isSandboxFileSyncErrorResponse(text = "", { hasGeneratedFiles = false } = {}) {
  const s = String(text || "").trim();
  if (!s || hasGeneratedFiles) return false;
  if (!SANDBOX_FILE_SYNC_ERROR_RE.test(s)) return false;
  // If Gemini worked around the error and emitted a substantial inline deliverable (e.g. >4000 chars), treat as completed with warning.
  return s.length < 4000;
}

export const MODEL_REFUSAL_RESPONSE_PATTERNS = [
  /^(?:抱歉[，,。.!！\s]*)?(?:身为一个|作为一个|作为)(?:大型)?(?:语言模型|人工智能|AI(?:助手|模型)?)/i,
  /^(?:抱歉[，,。.!！\s]*)?我只会(?:生成|处理|回答)文本/i,
  /^(?:抱歉[，,。.!！\s]*)?我无法(?:完成|执行|协助|提供|检索|访问)(?:此|该|这个|实时)/i,
  /^(?:sorry[,.!\s]*)?(?:i['’]m|i am)\s+(?:just\s+|only\s+)?an?\s+(?:ai|language model)/i,
  /^(?:sorry[,.!\s]*)?i can only (?:generate|produce|process) text/i,
];

export function isModelErrorResponse(text = "") {
  const s = String(text || "").trim().replace(/\s+/g, " ");
  if (!s || s.length > 120) return false;
  if (isRateLimitMessage(s)) return false;
  return MODEL_ERROR_RESPONSE_PATTERNS.some((re) => re.test(s));
}

export function isModelRefusalResponse(text = "") {
  const s = String(text || "").trim().replace(/\s+/g, " ");
  if (!s || s.length > 220) return false;
  if (isRateLimitMessage(s) || isModelErrorResponse(s)) return false;
  return MODEL_REFUSAL_RESPONSE_PATTERNS.some((re) => re.test(s));
}

export function isRateLimitMessage(text = "") {
  const s = String(text || "").trim();
  if (!s || s.length > 260) return false;
  if (RATE_LIMIT_SOFT_WARNING_RE.test(s)) return false;
  return RATE_LIMIT_PATTERNS.some((re) => re.test(s));
}

export function isPageErrorMessage(text = "") {
  const s = String(text || "").trim();
  if (!s || s.length > 260) return false;
  if (isRateLimitMessage(s)) return false;
  return PAGE_ERROR_PATTERNS.some((re) => re.test(s));
}

export const DEEP_RESEARCH_COMPLETED_RE =
  /I['’]ve completed your research|completed your research|Feel free to ask me follow-up questions|研究已完成|已完成(?:您的|你的)?研究/i;

export const DEEP_RESEARCH_ACTIVE_RE =
  /正在研究\s*\d*\s*个?网站|为报告制作图表|正在整理研究报告|正在分析研究结果|正在生成报告|我这就开始[。.]?\s*研究完成后|在我进行研究时.*你可以.*离开|Researching\s+\d*\s*websites|Creating charts|Generating (?:your )?report|I['’]ll start researching|You can leave this chat/i;

export const DEEP_RESEARCH_CHART_PHASE_RE = /为报告制作图表|Creating charts|Generating charts/i;

export function isDeepResearchChartPhaseText(text = "") {
  return DEEP_RESEARCH_CHART_PHASE_RE.test(String(text || ""));
}

export function isDeepResearchCompletedText(text = "") {
  return DEEP_RESEARCH_COMPLETED_RE.test(String(text || ""));
}

export function isDeepResearchActiveText(text = "") {
  const s = String(text || "");
  if (!s || isDeepResearchCompletedText(s)) return false;
  return DEEP_RESEARCH_ACTIVE_RE.test(s);
}

const STOP_BUTTON_EXCLUDED_CONTAINER_SELECTOR =
  'bard-sidenav, mat-sidenav, [role="navigation"], conversations-list, side-navigation-content, .conversation-actions-menu-button';

export function findStopButtonJsExpr({ includeResearchCardStop = false } = {}) {
  return `(() => {
    const vis = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    return [...document.querySelectorAll('button, .stop-icon')].find((b) => {
      if (!vis(b)) return false;
      if (typeof b.closest === 'function' && b.closest(${JSON.stringify(STOP_BUTTON_EXCLUDED_CONTAINER_SELECTOR)})) return false;
      const cls = String(b.className || '');
      if (/stop-button|stop-icon/i.test(cls)) return true;
      const aria = String(b.getAttribute?.('aria-label') || '').trim();
      if (/更多选项|More options|菜单|Menu/i.test(aria)) return false;
      if (/^(?:停止回答|停止生成|停止研究|停止|Stop response|Stop generating|Stop research|Stop)$/i.test(aria)) return true;
      ${
        includeResearchCardStop
          ? `const txt = String(b.textContent || '').trim();
      if (b.tagName === 'BUTTON' && !b.disabled && b.getAttribute?.('aria-disabled') !== 'true' && /^(?:停止研究|停止生成|取消研究|Stop research|Cancel research)$/i.test(txt)) return true;`
          : ""
      }
      return false;
    }) || null;
  })()`;
}

export function findDeepResearchPlanButtonJsFn() {
  return `((latest) => {
    if (!latest || typeof latest.querySelectorAll !== 'function') return false;
    if (latest.querySelector?.('immersive-entry-chip')) return false;
    const rawTxt = (latest.innerText || latest.textContent || '');
    if (${DEEP_RESEARCH_COMPLETED_RE}.test(rawTxt)) return false;
    const vis = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const scope = latest.querySelector?.('deep-research-confirmation-widget') || latest;
    return [...scope.querySelectorAll('button')].some((b) => {
      if (!vis(b)) return false;
      if (b.disabled || b.getAttribute?.('aria-disabled') === 'true') return false;
      return /开始研究|Start research/i.test((b.textContent || '').trim());
    });
  })`;
}

export function extractImmersiveReportJsFn() {
  return `((latest, bubbleText) => {
    const vis = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const hasChip = Boolean(latest?.querySelector?.('immersive-entry-chip'));
    const chipBtn = latest?.querySelector?.('immersive-entry-chip button:not([disabled])');
    const openBtn =
      chipBtn && vis(chipBtn) && chipBtn.getAttribute?.('aria-disabled') !== 'true'
        ? chipBtn
        : latest && typeof latest.querySelectorAll === 'function'
          ? [...latest.querySelectorAll('button')].find((b) => {
              if (!vis(b)) return false;
              if (b.disabled || b.getAttribute?.('aria-disabled') === 'true') return false;
              const txt = (b.innerText || b.textContent || '').trim();
              const aria = (b.getAttribute?.('aria-label') || '').trim();
              return (
                /^(?:打开|Open|查看报告|View report|打开报告|Open report)$/i.test(txt) ||
                /(?:在\\s*Canvas\\s*中打开|Open\\s+in\\s+Canvas|Open\\s+report|查看报告)/i.test(aria)
              );
            })
          : null;
    const hasOpenReportBtn = Boolean(openBtn);
    const hasDrCompleted = ${DEEP_RESEARCH_COMPLETED_RE}.test(bubbleText || '');
    if ((!hasOpenReportBtn && !hasChip && !hasDrCompleted) || (bubbleText || '').length >= 1200) {
      return { hasOpenReportBtn, panelText: '', panelVisible: false };
    }
    const panel = typeof document.querySelector === 'function'
      ? document.querySelector('deep-research-immersive-panel, immersive-panel')
      : null;
    if (!panel || !vis(panel)) {
      return { hasOpenReportBtn, panelText: '', panelVisible: false };
    }
    const stripSel = ${JSON.stringify(UI_CHROME_STRIP_SELECTOR)};
    const mcEl = panel.querySelector?.('message-content, [data-test-id="message-content"]');
    const extractPanelText = (root, stripExtra = false) => {
      if (!root) return '';
      const hasTable = typeof root.querySelectorAll === 'function' && root.querySelectorAll('table').length > 0;
      if (!stripExtra && !hasTable) {
        const rawInner = (root.innerText || '').trim();
        if (rawInner.length > 0) return rawInner;
      }
      const work = typeof root.cloneNode === 'function' ? root.cloneNode(true) : root;
      if (work !== root && typeof work.querySelectorAll === 'function') {
        const extraSel = stripExtra
          ? 'thinking-panel, thinking-panel-skeleton-loader, toc-menu, immersive-content-actions, collapsible-button, mat-divider, button, [role="menubar"], [role="toolbar"]'
          : '';
        for (const n of work.querySelectorAll(extraSel ? (stripSel + ', ' + extraSel) : stripSel)) {
          n.remove?.();
        }
      }
      const tableToMd = (tbl) => {
        const rows = [...(tbl.querySelectorAll?.('tr') || [])].map((tr) =>
          [...(tr.querySelectorAll?.('th, td') || [])].map((c) =>
            (c.textContent || '').replace(/\\s+/g, ' ').trim().replace(/\\|/g, '\\\\|')
          )
        ).filter((r) => r.length > 0);
        if (rows.length === 0) return '';
        const cols = Math.max(...rows.map((r) => r.length));
        const pad = (r) => {
          const out = r.slice();
          while (out.length < cols) out.push('');
          return '| ' + out.join(' | ') + ' |';
        };
        const sep = '| ' + Array(cols).fill('---').join(' | ') + ' |';
        const lines = [pad(rows[0]), sep];
        for (let i = 1; i < rows.length; i++) lines.push(pad(rows[i]));
        return lines.join('\\n');
      };
      if (hasTable && work.childNodes && work.childNodes.length > 0) {
        const blocksOut = [];
        const walk = (node) => {
          if (!node) return;
          if (node.nodeType === 3) {
            const t = (node.textContent || '').trim();
            if (t) blocksOut.push(t);
            return;
          }
          if (node.nodeType !== 1) return;
          const tag = String(node.tagName || '').toUpperCase();
          if (tag === 'TABLE') {
            const md = tableToMd(node);
            if (md) blocksOut.push(md);
            return;
          }
          if (tag === 'PRE') {
            const code = (node.textContent || '').trimEnd();
            if (code) blocksOut.push(code);
            return;
          }
          if (/^H[1-6]$/.test(tag)) {
            const level = Number(tag[1]) || 2;
            const t = (node.textContent || '').replace(/\\s+/g, ' ').trim();
            if (t) blocksOut.push('#'.repeat(level) + ' ' + t);
            return;
          }
          if (tag === 'LI') {
            const t = (node.textContent || '').replace(/\\s+/g, ' ').trim();
            if (t) blocksOut.push('- ' + t);
            return;
          }
          if (tag === 'BLOCKQUOTE') {
            const t = (node.textContent || '').replace(/\\s+/g, ' ').trim();
            if (t) blocksOut.push('> ' + t);
            return;
          }
          if (tag === 'HR') {
            blocksOut.push('---');
            return;
          }
          if (tag === 'P') {
            const t = (node.textContent || '').replace(/\\s+/g, ' ').trim();
            if (t) blocksOut.push(t);
            return;
          }
          for (const ch of [...(node.childNodes || [])]) walk(ch);
        };
        walk(work);
        if (blocksOut.length > 0) return blocksOut.join('\\n\\n');
      }
      const blocks = typeof work.querySelectorAll === 'function'
        ? [...work.querySelectorAll('h1,h2,h3,h4,p,li,pre,tr')]
        : [];
      if (blocks.length > 0) {
        return blocks.map((b) => (b.textContent || '').trim()).filter(Boolean).join('\\n');
      }
      return (work.textContent || '').trim();
    };
    const primaryText = mcEl ? extractPanelText(mcEl, false) : '';
    const panelText = primaryText.length > (bubbleText || '').length ? primaryText : extractPanelText(panel, true);
    return {
      hasOpenReportBtn,
      panelText: panelText.length > (bubbleText || '').length ? panelText : '',
      panelVisible: true,
    };
  })`;
}

async function openCollapsedImmersiveReport(cdp, sessionId) {
  await cdp.evalJs(sessionId, dismissWellbeingDialogJsExpr(), { timeoutMs: 4000 }).catch(() => {});
  const targetExpr = `(() => {
    const vis = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const resps = ${queryModelResponsesJsExpr()};
    const latest = resps[resps.length - 1];
    if (!latest) return null;
    const chipBtn = latest.querySelector?.('immersive-entry-chip button:not([disabled])');
    const btn =
      chipBtn && vis(chipBtn) && chipBtn.getAttribute?.('aria-disabled') !== 'true'
        ? chipBtn
        : [...latest.querySelectorAll('button')].find((b) => {
            if (!vis(b) || b.disabled || b.getAttribute?.('aria-disabled') === 'true') return false;
            const txt = (b.innerText || b.textContent || '').trim();
            const aria = (b.getAttribute?.('aria-label') || '').trim();
            return (
              /^(?:打开|Open|查看报告|View report|打开报告|Open report)$/i.test(txt) ||
              /(?:在\\s*Canvas\\s*中打开|Open\\s+in\\s+Canvas|Open\\s+report|查看报告)/i.test(aria)
            );
          });
    if (!btn) return null;
    try { btn.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch {}
    return btn;
  })()`;
  const clicked = await cdp.clickElement(sessionId, targetExpr).catch(() => false);
  if (!clicked) return false;
  await cdp
    .waitForCondition(
      sessionId,
      `(() => {
        const panel = document.querySelector('deep-research-immersive-panel, immersive-panel');
        if (!panel) return false;
        const r = panel.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const body = panel.querySelector?.('message-content, [data-test-id="message-content"]') || panel;
        return ((body.innerText || body.textContent || '').trim().length > 200);
      })()`,
      { timeoutMs: 6000, pollMs: 350, label: "Gemini immersive report panel mount" }
    )
    .catch(() => {});
  await sleep(400);
  return true;
}

export function queryModelResponsesJsExpr() {
  return `(() => {
    const legacy = [...document.querySelectorAll('model-response')];
    return legacy.length > 0 ? legacy : [...document.querySelectorAll('[data-test-id="model-response"]')];
  })()`;
}

export function extractResponseTextJsFn() {
  return `((latest) => {
    if (!latest) return '';
    const stripSel = ${JSON.stringify(UI_CHROME_STRIP_SELECTOR)};
    const hideCss = ${JSON.stringify(UI_CHROME_HIDE_CSS)};
    const legacyBodies = typeof latest.querySelectorAll === 'function' ? [...latest.querySelectorAll('message-content')] : [];
    const bodies = legacyBodies.length > 0
      ? legacyBodies
      : (typeof latest.querySelectorAll === 'function' ? [...latest.querySelectorAll('[data-model-response-turn-id]')] : []);
    if (bodies.length === 0) return '';
    const extractReadable = (root) => {
      // innerText can return "" in background tabs / content-visibility:auto;
      // prefer structured block textContent fallback (with UI chrome stripped) so background tabs never lose text or leak icons.
      const rawInner = (root.innerText || '').trim();
      if (rawInner.length > 0) return rawInner;
      const work = typeof root.cloneNode === 'function' ? root.cloneNode(true) : root;
      if (work !== root && typeof work.querySelectorAll === 'function') {
        for (const n of work.querySelectorAll(stripSel)) n.remove?.();
      }
      const blocks = typeof work.querySelectorAll === 'function'
        ? [...work.querySelectorAll('h1,h2,h3,h4,p,li,pre,tr')]
        : [];
      if (blocks.length > 0) {
        return blocks.map((b) => (b.textContent || '').trim()).filter(Boolean).join('\\n');
      }
      return (work.textContent || '').trim();
    };
    const host = document.head || document.documentElement;
    let styleEl = null;
    if (host && typeof document.createElement === 'function') {
      styleEl = document.createElement('style');
      styleEl.textContent = hideCss;
      host.appendChild(styleEl);
    }
    try {
      return bodies.map(extractReadable).filter(Boolean).join('\\n\\n').trim();
    } finally {
      styleEl?.remove?.();
    }
  })`;
}

function readProgressMetaJs() {
  return `((latest) => {
    const vis = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const pill = typeof document.querySelector === 'function'
      ? document.querySelector('button.remy-plan-pill, remy-plan-pill, .remy-plan-pill')
      : null;
    const planStep = pill && vis(pill)
      ? (pill.innerText || pill.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80)
      : null;
    const rawText = latest ? (latest.innerText || latest.textContent || '').replace(/\\s+/g, ' ').trim() : '';
    return {
      planStep: planStep || null,
      rawLen: rawText.length,
      rawTail: rawText.slice(-240),
    };
  })`;
}

export function resolveOrchestrationMode(config = null) {
  const raw = process.env.GWB_ORCHESTRATION_MODE !== undefined
    ? process.env.GWB_ORCHESTRATION_MODE
    : (config ?? loadConfigSync())?.orchestrationMode;
  return String(raw || "").trim().toLowerCase() === "hybrid" ? "hybrid" : "cloud-first";
}

export function buildPendingWaitInstruction({ waitCommand, outPlaceholder = "<result.md>", prefix = "", mode = null } = {}) {
  const effectiveMode = mode === "hybrid" || mode === "cloud-first" ? mode : resolveOrchestrationMode();
  const cmd = `${waitCommand} --out "${outPlaceholder}" --notify`;
  const lead = prefix ? `${prefix.trim()} ` : "";
  if (effectiveMode === "hybrid") {
    return `${lead}Wait at 0 LLM tokens by running \`${cmd}\` in a background shell command (instead of looping schedule/timer polls). Hybrid mode: parallel local work is allowed when explicitly requested, noting that local tools/subagents still consume local quota.`;
  }
  return `${lead}Launch any remaining batch items (<=4 active Task/DR total), start \`${cmd}\` in a background shell command, then END YOUR TURN immediately (0 LLM tokens while waiting). Do NOT loop schedule/timer polls, do NOT run foreground search/read/write/script grinding while waiting, and do NOT confuse local agent subagents (e.g. invoke_subagent — still burns local quota) with Gemini Web Task native cloud subagents.`;
}

export function buildWaitCommandHint({ sessionKey = null, url = null, minResponses = 1 } = {}) {
  const minPart = Number.isInteger(minResponses) && minResponses > 1 ? ` --min-responses ${minResponses}` : "";
  if (sessionKey) {
    return `gwb gemini-wait --session ${JSON.stringify(sessionKey)}${minPart}`;
  }
  if (url) {
    return `gwb gemini-wait --url ${JSON.stringify(url)}${minPart}`;
  }
  return null;
}

export function safeSessionFilename(key, idx = 0) {
  const cleaned = String(key || `session-${idx + 1}`)
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return cleaned || `session-${idx + 1}`;
}

export function buildBatchWaitCommandHint({ sessionKeys = [], waitMode = "all", outDir = null, notify = false } = {}) {
  const keys = [...new Set((sessionKeys || []).map((k) => String(k || "").trim()).filter(Boolean))];
  if (keys.length === 0) return null;
  const notifyPart = notify ? " --notify" : "";
  if (keys.length === 1) {
    const outPart = outDir ? ` --out ${JSON.stringify(path.join(outDir, `${safeSessionFilename(keys[0], 0)}.md`))}` : "";
    return `${buildWaitCommandHint({ sessionKey: keys[0] })}${outPart}${notifyPart}`;
  }
  const modePart = waitMode === "any" ? " --wait-mode any" : "";
  const dirPart = outDir ? ` --out-dir ${JSON.stringify(outDir)}` : "";
  return `gwb gemini-wait --sessions ${JSON.stringify(keys.join(","))}${modePart}${dirPart}${notifyPart}`;
}

async function sleepAbortable(ms, signal = null, baseSleepFn = sleep) {
  if (!signal) {
    await baseSleepFn(ms);
    return;
  }
  if (signal.aborted) return;
  if (baseSleepFn !== sleep) {
    let onAbort;
    const abortP = new Promise((resolve) => {
      onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([Promise.resolve(baseSleepFn(ms)), abortP]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
    return;
  }
  await new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, Number(ms) || 0));
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function computeNextWaitMs(currentMs, { changed = false, minMs = 4000, maxMs = 15000, factor = 1.5 } = {}) {
  const lo = Math.max(50, Number(minMs) || 4000);
  const hi = Math.max(lo, Number(maxMs) || 15000);
  if (changed) return lo;
  const cur = Math.max(lo, Number(currentMs) || lo);
  return Math.min(hi, Math.round(cur * factor));
}

export function waitStatusExitCode(status) {
  if (status === "completed" || status === "deep_research_plan_ready") return 0;
  if (
    status === "awaiting_confirmation" ||
    status === "rate_limited" ||
    status === "blocked_recaptcha" ||
    status === "auth_expired"
  ) {
    return 2;
  }
  if (status === "stalled" || status === "timeout") return 3;
  if (
    status === "page_error" ||
    status === "refused_response" ||
    status === "sandbox_file_sync_error" ||
    status === "browser_disconnected"
  ) {
    return 4;
  }
  return 1;
}

export function buildRecoveryGuide(
  status,
  {
    sessionKey = null,
    url = null,
    minResponses = 1,
    autoStopped = false,
    planStep = null,
    pageErrorRetries = 0,
    stallReloadAttempts = 0,
    subagentsStalled = false,
    resetTimeText = null,
    resetAtIso = null,
  } = {}
) {
  const extra = { resetTimeText, resetAtIso };
  const resumeCommand = buildWaitCommandHint({ sessionKey, url, minResponses });
  switch (status) {
    case "stalled":
      return {
        actionRequired: true,
        summary: subagentsStalled
          ? `Cloud subagent appears stuck (subagent row still marked running, but no active streaming/Stop button)${stallReloadAttempts > 0 ? ` even after ${stallReloadAttempts} silent tab reload(s)` : ""}. Please inspect or send a direct synthesis follow-up.`
          : autoStopped
            ? `Generation remained stalled${stallReloadAttempts > 0 ? ` even after ${stallReloadAttempts} silent tab reload(s)` : ""} and was automatically paused (Stop button clicked). Please inspect and choose how to proceed.`
            : `Generation remained stalled${stallReloadAttempts > 0 ? ` even after ${stallReloadAttempts} silent tab reload(s)` : ""} with no DOM progress. Please inspect and choose how to proceed.`,
        suggestedChecks: [
          `Open the Gemini tab${url ? ` (${url})` : ""} to see where it stopped${planStep ? ` (last step: ${planStep})` : ""}.`,
          subagentsStalled
            ? "Check if a background cloud subagent silently hung without returning control to the main thread."
            : "Check if a sandbox test/command hung without a timeout, a confirmation/error prompt appeared, or proxy/network dropped.",
        ],
        userChoices: subagentsStalled
          ? [
              "Send a follow-up prompt on the same sessionKey instructing Gemini NOT to spawn more subagents and to synthesize/deliver directly",
              "Inspect the tab, then retry with a smaller scope or explicit short test timeouts",
              "Stop here and keep any partial results collected so far",
            ]
          : [
              "Inspect the tab, then send a focused follow-up prompt on the same sessionKey to continue",
              "Split the task into a smaller scope or add stricter test timeouts and retry",
              "Stop here and keep any partial results collected so far",
            ],
        resumeCommand,
      };
    case "refused_response":
      return {
        actionRequired: false,
        summary: "Gemini Web returned a boilerplate false-refusal (no manual approval required).",
        suggestedChecks: [
          "Inspect the prompt wording for phrases that trigger over-cautious refusals in high-thinking Chinese chat mode.",
        ],
        userChoices: [
          "Retry in a fresh chat with thinking='medium'",
          "Shorten or reframe the prompt (or switch between Chinese and English)",
        ],
        resumeCommand,
      };
    case "sandbox_file_sync_error":
      return {
        actionRequired: false,
        summary: "Gemini Task cloud sandbox failed to mount/sync uploaded attachment(s) (`File sync error`).",
        suggestedChecks: [
          "This is an upstream Gemini Task sandbox mount fault (often affecting .zip attachments first).",
        ],
        userChoices: [
          "Retry in a fresh Task session using a flat .txt bundle instead of .zip",
          "Fall back to inline text output or retry once Google's sandbox recovers",
        ],
        resumeCommand,
      };
    case "page_error":
      return {
        actionRequired: true,
        summary:
          pageErrorRetries > 0
            ? `Gemini Web still displayed a system/network error banner after ${pageErrorRetries} automatic retry attempt(s).`
            : "Gemini Web displayed a system/network error banner and no in-page Retry button was available.",
        suggestedChecks: [
          "Check your network/proxy connection and verify gemini.google.com is responsive.",
          `Open the tab${url ? ` (${url})` : ""} to inspect the error banner.`,
        ],
        userChoices: [
          "Retry the same prompt once more on the same sessionKey after checking network/proxy",
          "Start a fresh session or switch to a lighter model tier",
          "Cancel this run for now",
        ],
        resumeCommand,
      };
    case "auth_expired":
      return {
        actionRequired: true,
        summary: "Google login session expired or redirected to Sign-In. Manual sign-in is required.",
        suggestedChecks: [
          "Sign back into your Google account inside the Chrome window.",
        ],
        userChoices: [
          "After signing in inside Chrome, re-run resumeCommand (or resend prompt on the same sessionKey)",
          "Cancel this run",
        ],
        resumeCommand,
      };
    case "blocked_recaptcha":
      return {
        actionRequired: true,
        summary: "Anti-bot / reCAPTCHA or unusual-traffic check triggered. Automation halted immediately.",
        suggestedChecks: [
          "Solve the verification manually in the visible Chrome window or switch to a clean proxy exit node (never auto-bypass).",
        ],
        userChoices: [
          "After solving verification / switching proxy in Chrome, resume via resumeCommand",
          "Pause and try again later",
        ],
        resumeCommand,
      };
    case "rate_limited": {
      const resetHint = extra?.resetTimeText
        ? ` Quota resets around ${extra.resetTimeText}${extra.resetAtIso ? ` (${extra.resetAtIso})` : ""}.`
        : "";
      return {
        actionRequired: true,
        summary: `Gemini Web reported a hard quota/rate limit.${resetHint}`,
        suggestedChecks: [
          extra?.resetTimeText
            ? `Wait until ${extra.resetTimeText} (+60s buffer) for the rolling quota window to reset, or check https://gemini.google.com/usage.`
            : "Check whether quota has refreshed at https://gemini.google.com/usage or if another model tier is available.",
        ],
        userChoices: [
          extra?.resetTimeText
            ? `Wait until ${extra.resetTimeText} (or run with --wait-for-reset to auto-sleep and resume after reset)`
            : "Wait until quota resets, then resume",
          "Switch to another model tier (e.g. model=\"thinking\" or \"fast\", with --ignore-cooldown if needed) and continue on the same sessionKey",
        ],
        resumeCommand,
        resetAt: extra?.resetAtIso || null,
        resetTimeText: extra?.resetTimeText || null,
      };
    }
    case "awaiting_confirmation":
      return {
        actionRequired: true,
        summary: "Gemini Task Mode is paused waiting for a confirmation card (Allow/Deny) that could not be auto-approved.",
        suggestedChecks: [
          "Review confirmationCards to verify what the sandbox command is asking to do.",
        ],
        userChoices: [
          "Approve via gemini_task_confirm(decision=\"allow\") and resume background waiting",
          "Deny via gemini_task_confirm(decision=\"deny\") or abort this run",
        ],
        resumeCommand,
      };
    case "browser_disconnected":
      return {
        actionRequired: true,
        summary: "Lost Chrome DevTools connection after repeated silent reconnect and daemon-recovery attempts. Any cloud Gemini Task keeps running on Google servers.",
        suggestedChecks: [
          "Make sure Chrome is running with remote debugging enabled and run `gwb doctor`.",
        ],
        userChoices: [
          "Reopen/check Chrome (click Allow once if using B1 on Chrome 144+) and re-run resumeCommand to re-attach at 0 tokens",
          "Restart the local CDP daemon (`gwb daemon restart`) and re-attach",
          "Abort waiting for now",
        ],
        resumeCommand,
      };
    case "timeout":
      return {
        actionRequired: false,
        summary: "Reached local wait timeout while Gemini Web is still actively working in the cloud.",
        suggestedChecks: ["Re-run resumeCommand to keep waiting without burning LLM turns."],
        userChoices: [],
        resumeCommand,
      };
    case "deep_research_plan_ready":
      return {
        actionRequired: false,
        summary: "Deep Research plan is ready; review it and call gemini_deep_research_confirm to start research.",
        suggestedChecks: ["Call gemini_deep_research_confirm(sessionKey, wait=false), then wait with gwb gemini-wait."],
        userChoices: [],
        resumeCommand,
      };
    default:
      return null;
  }
}

export function findPageErrorBannerJsExpr() {
  const sources = PAGE_ERROR_PATTERNS.map((r) => [r.source, r.flags]);
  const rlSources = RATE_LIMIT_PATTERNS.map((r) => [r.source, r.flags]);
  const bannerSel = 'simple-snack-bar, mat-snack-bar-container, [role="alert"], .error-message, .snackbar, [class*="toast"], [class*="error-banner"], [class*="error-container"]';
  const excludeAncestorSel = 'model-response, [data-test-id="model-response"], user-query, [data-test-id="user-query"], pre, code, rich-textarea';
  return `(() => {
    const res = ${JSON.stringify(sources)}.map(([s, f]) => new RegExp(s, f));
    const rlRes = ${JSON.stringify(rlSources)}.map(([s, f]) => new RegExp(s, f));
    const nodes = document.querySelectorAll(${JSON.stringify(bannerSel)});
    for (const el of nodes) {
      if (typeof el.closest === 'function' && el.closest(${JSON.stringify(excludeAncestorSel)})) continue;
      if (typeof el.getBoundingClientRect === 'function') {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
      }
      const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!t || t.length > 260) continue;
      if (rlRes.some((re) => re.test(t))) continue;
      if (res.some((re) => re.test(t))) return t;
    }
    return null;
  })()`;
}

export function findRateLimitBannerJsExpr() {
  const sources = RATE_LIMIT_PATTERNS.map((r) => [r.source, r.flags]);
  const soft = [RATE_LIMIT_SOFT_WARNING_RE.source, RATE_LIMIT_SOFT_WARNING_RE.flags];
  const bannerSel =
    '.inline-upgrade-banner-row, .ai-credits-input-plate-indicator, section.gem-banner-container, .gem-banner-container, simple-snack-bar, mat-snack-bar-container, [role="alert"], .error-message, .snackbar, [class*="toast"], [class*="limit"]';
  const excludeAncestorSel = 'model-response, [data-test-id="model-response"], user-query, [data-test-id="user-query"], pre, code, rich-textarea';
  return `(() => {
    const res = ${JSON.stringify(sources)}.map(([s, f]) => new RegExp(s, f));
    const softRe = new RegExp(${JSON.stringify(soft[0])}, ${JSON.stringify(soft[1])});
    const nodes = document.querySelectorAll(${JSON.stringify(bannerSel)});
    const matches = [];
    for (const el of nodes) {
      if (typeof el.closest === 'function' && el.closest(${JSON.stringify(excludeAncestorSel)})) continue;
      if (typeof el.getBoundingClientRect === 'function') {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
      }
      let t = '';
      if (typeof el.cloneNode === 'function') {
        const clone = el.cloneNode(true);
        clone.querySelectorAll?.('.cdk-visually-hidden, .sr-only, button, mat-icon, .mat-icon')?.forEach((n) => n.remove?.());
        t = (clone.textContent || '').replace(/\\s+/g, ' ').trim();
      } else {
        t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      }
      if (!t || t.length > 260) continue;
      if (softRe.test(t)) continue;
      if (res.some((re) => re.test(t))) matches.push(t);
    }
    if (matches.length === 0) return null;
    // Prefer a banner containing an explicit reset timestamp (e.g. "17:42" or "12月16日17:42")
    const withTime = matches.find((m) => /\\d{1,2}:\\d{2}|\\d+\\s*(?:分钟|小时|min|hour)/i.test(m));
    return withTime || matches[0];
  })()`;
}

const GEMINI_THREAD_URL_RE = /\/app\/[A-Za-z0-9_-]+/;
export const PICKER_PRIORITY_SELECTORS = [
  '[data-test-id="bard-mode-menu-button"]',
  'button.input-area-switch',
  'bard-mode-switcher button',
  'button[aria-label*="打开模式选择器"]',
  'button[aria-label*="Open mode picker" i]',
  'button[aria-label*="mode picker" i]',
];

function findComposerPickerJsExpr() {
  return `(() => {
    const sels = ${JSON.stringify(PICKER_PRIORITY_SELECTORS)};
    for (const s of sels) {
      for (const el of document.querySelectorAll(s)) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        if (el.closest('bard-sidenav, mat-sidenav, [role="navigation"], conversations-list')) continue;
        return el;
      }
    }
    return null;
  })()`;
}

async function waitForGeminiHydrated(cdp, sessionId, timeoutMs = 45000) {
  const expr = `(() => {
    const href = String(location.href || '');
    if (/\\/sorry\\//i.test(href) || /accounts\\.google\\.com\\/(?:ServiceLogin|v3\\/signin|InteractiveLogin|AccountChooser)/i.test(href)) {
      return { hydrated: false, blocked: true };
    }
    const ed = document.querySelector('rich-textarea [contenteditable="true"], div.ql-editor[contenteditable="true"], [role="textbox"]');
    const picker = ${findComposerPickerJsExpr()};
    if (ed && picker) return { hydrated: true, blocked: false };
    return null;
  })()`;
  const firstBudget = timeoutMs >= 20000 ? Math.floor(timeoutMs / 2) : timeoutMs;
  let state = null;
  try {
    state = await cdp.waitForCondition(sessionId, expr, {
      timeoutMs: firstBudget,
      pollMs: 500,
      label: "Gemini Web UI hydration",
    });
  } catch (err) {
    if (err?.code === "WAIT_TIMEOUT" && typeof cdp.assertNoRecaptchaOrBlock === "function") {
      await cdp.assertNoRecaptchaOrBlock(sessionId);
    }
    if (timeoutMs < 20000 || err?.code !== "WAIT_TIMEOUT") throw err;
    // Recover from occasional blank/stalled tab under heavy multi-tab load with one silent reload
    await cdp.call("Page.reload", { ignoreCache: false }, sessionId).catch(() => {});
    await sleep(1500);
    try {
      state = await cdp.waitForCondition(sessionId, expr, {
        timeoutMs: Math.max(10000, timeoutMs - firstBudget),
        pollMs: 500,
        label: "Gemini Web UI hydration (after reload)",
      });
    } catch (reloadErr) {
      if (reloadErr?.code === "WAIT_TIMEOUT" && typeof cdp.assertNoRecaptchaOrBlock === "function") {
        await cdp.assertNoRecaptchaOrBlock(sessionId);
      }
      throw reloadErr;
    }
  }
  if (state && typeof state === "object" && state.blocked && typeof cdp.assertNoRecaptchaOrBlock === "function") {
    await cdp.assertNoRecaptchaOrBlock(sessionId);
  }
  await sleep(randomJitterMs(450, 900));
}

async function selectGeminiSurfaceMode(cdp, sessionId, mode) {
  if (!mode || (mode !== "chat" && mode !== "task")) return { skipped: true };
  const targetRe = mode === "task" ? "/^任务$|^Task$/i" : "/^对话$|^Chat$/i";
  // The 对话/任务 segmented toggle mounts slightly after rich-textarea & mode picker on /app;
  // wait briefly for it to appear before concluding this is an existing thread without a toggle.
  await cdp
    .waitForCondition(
      sessionId,
      `[...document.querySelectorAll('button, [role="tab"], [role="radio"]')].some((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && (${targetRe}).test((b.textContent || '').trim());
      })`,
      { timeoutMs: 8000, pollMs: 300, label: `Gemini ${mode} mode toggle` }
    )
    .catch(() => {});

  const res = await cdp.evalJs(
    sessionId,
    `(async () => {
      const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const btn = [...document.querySelectorAll('button, [role="tab"], [role="radio"]')].find(
        (b) => vis(b) && (${targetRe}).test((b.textContent || '').trim())
      );
      if (!btn) return { ok: false, reason: 'mode toggle not present (likely continuing existing thread)' };
      const already = btn.getAttribute('aria-selected') === 'true' || btn.getAttribute('aria-pressed') === 'true' || /selected|active/i.test(btn.className || '');
      if (!already) {
        btn.click();
        await new Promise((r) => setTimeout(r, 900));
      }
      const postPressed = btn.getAttribute('aria-pressed') === 'true' || btn.getAttribute('aria-selected') === 'true';
      return { ok: true, clicked: !already, active: postPressed || already, label: (btn.textContent || '').trim() };
    })()`
  );
  return res;
}

export async function selectGeminiModelAndThinking(cdp, sessionId, model, thinking) {
  const modelKey = normalizeGeminiModel(model);
  const thinkKey = (thinking || "").toLowerCase();
  const modelRe = MODEL_PATTERNS[modelKey] || null;
  const modelTestIdHints = MODEL_TEST_ID_HINTS[modelKey] || [];
  const thinkRe = THINKING_PATTERNS[thinkKey] || null;

  return cdp.evalJs(
    sessionId,
    `(async () => {
      const out = { modelSelected: null, thinkingSelected: null, notes: [] };
      const getPicker = () => ${findComposerPickerJsExpr()};
      const openPicker = async () => {
        const btn = getPicker();
        if (!btn) return null;
        btn.click();
        await new Promise((r) => setTimeout(r, 400));
        return btn;
      };
      const closeOverlay = async () => {
        const bd = document.querySelector('.cdk-overlay-backdrop');
        if (bd) { bd.click(); await new Promise((r) => setTimeout(r, 200)); }
        else {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
          await new Promise((r) => setTimeout(r, 150));
        }
      };

      const vis = (e) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const getMenuItems = (pickerBtn) => {
        const seen = new Set();
        const items = [];
        const add = (el) => { if (el && !seen.has(el)) { seen.add(el); items.push(el); } };
        const menuItemSel = '[role="menuitem"], [role="menuitemradio"], [role="option"], .mat-mdc-menu-item, gem-menu-item, button';
        const ctrlId = pickerBtn?.getAttribute?.('aria-controls');
        const ctrlMenu = ctrlId ? document.getElementById(ctrlId) : null;
        if (ctrlMenu) {
          for (const el of ctrlMenu.querySelectorAll(menuItemSel)) add(el);
        }
        for (const el of document.querySelectorAll('.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane .mat-mdc-menu-item, .cdk-overlay-pane gem-menu-item')) {
          add(el);
        }
        for (const menu of document.querySelectorAll('[role="menu"]')) {
          if (menu.closest('bard-sidenav, mat-sidenav, [role="navigation"], conversations-list')) continue;
          for (const el of menu.querySelectorAll(menuItemSel)) add(el);
        }
        return items;
      };
      const cleanText = (e) => {
        const clone = e.cloneNode(true);
        clone.querySelectorAll('mat-icon, .mat-icon, svg').forEach((n) => n.remove());
        return (clone.textContent || '').replace(/\\s+/g, ' ').trim();
      };
      const isModelExcluded = (e, txt) => {
        const testId = (e.getAttribute?.('data-test-id') || '').toLowerCase();
        return Boolean(
          e.disabled ||
          e.getAttribute('aria-disabled') === 'true' ||
          testId.includes('upsell') ||
          /^(?:思考等级|Thinking\\s*level)|升级|\\bUpgrade\\b/i.test(txt)
        );
      };
      if (${JSON.stringify(Boolean(modelRe || modelTestIdHints.length > 0))}) {
        const btn = await openPicker();
        if (!btn) {
          out.notes.push('model picker button not found');
        } else {
          const candidates = getMenuItems(btn).filter((e) => vis(e) && !isModelExcluded(e, cleanText(e)));
          const testIdHints = ${JSON.stringify(modelTestIdHints)};
          const item =
            candidates.find((e) => (${modelRe || "/$^/"}).test(cleanText(e))) ||
            (testIdHints.length > 0
              ? candidates.find((e) => {
                  const tid = (e.getAttribute?.('data-test-id') || '').toLowerCase();
                  return testIdHints.some((h) => tid.includes(h));
                })
              : null);
          if (item) {
            if (item.getAttribute('aria-checked') !== 'true') {
              item.click();
              await new Promise((r) => setTimeout(r, 500));
            } else if (!${JSON.stringify(Boolean(thinkRe))}) {
              await closeOverlay();
            }
            out.modelSelected = cleanText(item) || (item.textContent || '').trim().replace(/\\s+/g, ' ');
          } else {
            out.notes.push('requested model option not found in menu');
            await closeOverlay();
          }
        }
      }

      if (${JSON.stringify(Boolean(thinkRe))}) {
        // Re-open picker if model click closed it
        let levelItem = getMenuItems(getPicker())
          .find((e) => vis(e) && /^思考等级|Thinking\\s*level/i.test(cleanText(e)));
        if (!levelItem) {
          const reopened = await openPicker();
          levelItem = getMenuItems(reopened)
            .find((e) => vis(e) && /^思考等级|Thinking\\s*level/i.test(cleanText(e)));
        }
        if (!levelItem) {
          out.notes.push('thinking level menu unavailable (expected in Task mode)');
          await closeOverlay();
        } else {
          levelItem.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
          levelItem.click();
          await new Promise((r) => setTimeout(r, 450));
          const sub = getMenuItems(getPicker())
            .find((e) => {
              if (!vis(e)) return false;
              const txt = (e.textContent || '').trim().replace(/^(check|done|radio_button_\\w+)\\s*/i, '');
              return (${thinkRe || "/$^/"}).test(txt);
            });
          if (sub) {
            sub.click();
            await new Promise((r) => setTimeout(r, 350));
            out.thinkingSelected = (sub.textContent || '').trim().replace(/\\s+/g, ' ');
          } else {
            out.notes.push('requested thinking level option not found');
          }
          await closeOverlay();
        }
      }

      if (document.querySelector('.cdk-overlay-backdrop') || [...document.querySelectorAll('[role="menu"]')].some(vis)) {
        await closeOverlay();
      }
      out.finalModeAria = getPicker()?.getAttribute('aria-label') || '';
      return out;
    })()`
  );
}

async function enableGeminiTool(cdp, sessionId, tool) {
  if (!tool || tool === "none") return { skipped: true };
  const labels = TOOL_LABELS[tool];
  if (!labels) return { ok: false, reason: `Unknown tool: ${tool}` };

  const itemSel =
    '.cdk-overlay-pane gem-menu-item, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="menuitemcheckbox"], .cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-pane .mat-mdc-menu-item, .cdk-overlay-pane button, toolbox-drawer button';

  const opened = await cdp.evalJs(
    sessionId,
    `(async () => {
      const plusBtn = document.querySelector('button[aria-label="上传和工具"], button[aria-label*="Upload" i], button[aria-label*="工具"]');
      if (!plusBtn) return { ok: false, reason: 'plus/tools button not found' };
      plusBtn.click();
      await new Promise((r) => setTimeout(r, 450));
      return { ok: true };
    })()`
  );
  if (!opened?.ok) return opened || { ok: false, reason: "plus/tools button not found" };

  const findItemExpr = (patterns, { includeDisabled = false } = {}) => `(() => {
    const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const targets = ${JSON.stringify(patterns)};
    const cands = [...document.querySelectorAll(${JSON.stringify(itemSel)})].filter((e) => {
      if (!vis(e)) return false;
      if (!${JSON.stringify(includeDisabled)} && (e.disabled || e.getAttribute('aria-disabled') === 'true')) return false;
      const t = (e.textContent || '').trim().replace(/\\s+/g, ' ');
      return t.length > 0 && t.length < 120 && targets.some((lbl) => t.toLowerCase().includes(lbl.toLowerCase()));
    });
    cands.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length);
    return cands[0] || null;
  })()`;

  const closeOverlay = async () => {
    await cdp
      .evalJs(
        sessionId,
        `(() => {
          document.querySelector('.cdk-overlay-backdrop')?.click();
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        })()`
      )
      .catch(() => {});
  };

  let hitText = null;
  let disabledText = null;
  let viaSubmenu = false;
  let triedSubmenu = false;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await closeOverlay();
      await sleep(400);
      const reopened = await cdp.evalJs(
        sessionId,
        `(async () => {
          const plusBtn = document.querySelector('button[aria-label="上传和工具"], button[aria-label*="Upload" i], button[aria-label*="工具"]');
          if (!plusBtn) return false;
          plusBtn.click();
          await new Promise((r) => setTimeout(r, 500));
          return true;
        })()`
      ).catch(() => false);
      if (!reopened) break;
    }

    hitText = await cdp.evalJs(sessionId, `(() => { const el = ${findItemExpr(labels)}; return el ? (el.textContent || '').trim().replace(/\\s+/g, ' ') : null; })()`);
    if (hitText) break;

    const moreRect = await cdp.evalJs(
      sessionId,
      `(() => {
        const el = ${findItemExpr(["更多工具", "More tools"])};
        if (!el) return null;
        el.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
        el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
      })()`
    );
    if (moreRect && moreRect.w > 0 && moreRect.h > 0) {
      triedSubmenu = true;
      await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: moreRect.x, y: moreRect.y }, sessionId).catch(() => {});
      await sleep(350);
      hitText = await cdp.evalJs(sessionId, `(() => { const el = ${findItemExpr(labels)}; return el ? (el.textContent || '').trim().replace(/\\s+/g, ' ') : null; })()`);
      if (!hitText) {
        await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", x: moreRect.x, y: moreRect.y, button: "left", clickCount: 1 }, sessionId).catch(() => {});
        await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: moreRect.x, y: moreRect.y, button: "left", clickCount: 1 }, sessionId).catch(() => {});
        await sleep(550);
        hitText = await cdp.evalJs(sessionId, `(() => { const el = ${findItemExpr(labels)}; return el ? (el.textContent || '').trim().replace(/\\s+/g, ' ') : null; })()`);
      }
      if (hitText) {
        viaSubmenu = true;
        break;
      }
    }

    disabledText = await cdp
      .evalJs(
        sessionId,
        `(() => {
          const el = ${findItemExpr(labels, { includeDisabled: true })};
          if (!el) return null;
          const isDis = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
          return isDis ? (el.textContent || '').trim().replace(/\\s+/g, ' ') : null;
        })()`
      )
      .catch(() => null);
    if (disabledText) break;
  }

  if (!hitText) {
    const visibleItems = await cdp
      .evalJs(
        sessionId,
        `[...new Set([...document.querySelectorAll(${JSON.stringify(itemSel)})].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).map((e) => (e.textContent || '').trim().replace(/\\s+/g, ' ')).filter((t) => t && t.length < 80))].slice(0, 25)`
      )
      .catch(() => []);
    await closeOverlay();
    return {
      ok: false,
      tool,
      triedSubmenu,
      ...(disabledText ? { disabled: true, disabledText } : {}),
      visibleItems,
      reason: disabledText
        ? `tool item "${disabledText}" is currently disabled in menu (e.g. quota limit or mode restriction)`
        : "tool item not found in menu or 更多工具 submenu (e.g. Task mode hides Deep Research/Canvas)",
    };
  }

  // Prefer DOM .click() on cascading gem-menu-item submenus: scrollIntoView/mouseMoved inside
  // cdp.clickElement can dismiss the hovered "更多工具" submenu before mousePressed lands.
  const domClicked = await cdp
    .evalJs(
      sessionId,
      `(() => {
        const el = ${findItemExpr(labels)};
        if (!el) return false;
        el.click();
        return true;
      })()`
    )
    .catch(() => false);
  if (!domClicked) {
    await cdp.clickElement(sessionId, findItemExpr(labels));
  }
  await sleep(450);
  const stillOpen = await cdp
    .evalJs(sessionId, `!!document.querySelector('.cdk-overlay-backdrop, .cdk-overlay-pane gem-menu')`)
    .catch(() => false);
  if (stillOpen) await closeOverlay();
  return { ok: true, tool, viaSubmenu, text: hitText };
}

async function attachFilesToGemini(cdp, sessionId, filePaths, { uploadTimeoutMs } = {}) {
  if (!filePaths || filePaths.length === 0) return null;
  // Open upload menu briefly only if no <uploader> file input is mounted yet
  await cdp.evalJs(
    sessionId,
    `(async () => {
      if (!document.querySelector('uploader > input[type="file"], input[type="file"]')) {
        const plusBtn = document.querySelector('button[aria-label="上传和工具"], button[aria-label*="Upload" i]');
        plusBtn?.click();
        await new Promise((r) => setTimeout(r, 450));
      }
    })()`
  );

  // IMPORTANT: Gemini mounts 3 hidden file inputs:
  //   0: <images-files-uploader> (inactive unless triggered through its menu)
  //   1: <uploader> accept="image/*,video/*"
  //   2: <uploader> accept="...,.zip" (the real active composer uploader wired to <uploader-file-preview-container>)
  // Target <uploader>'s direct non-image input first so .zip / .txt / code files actually attach!
  const allImagesOrVideos = filePaths.every((f) => /\.(png|jpe?g|webp|gif|bmp|mp4|mov|webm)$/i.test(f));
  const selectors = allImagesOrVideos
    ? [
        'uploader > input.hidden-file-input[accept*="image"]',
        'uploader > input[type="file"]',
        'input.hidden-file-input[type="file"]',
        'input[type="file"]',
      ]
    : [
        'uploader > input.hidden-file-input[accept*=".zip"]',
        'uploader > input[type="file"]:not([accept^="image/"])',
        'input[type="file"][accept*=".zip"]:not(images-files-uploader input)',
        'input.hidden-file-input[type="file"]',
        'input[type="file"]',
      ];

  const up = await cdp.uploadFiles(sessionId, filePaths, selectors, { expectedOrigin: new URL(GEMINI_APP_URL).origin });

  // Dismiss any open backdrop and wait for a real composer attachment chip (not prompt/sidebar text)
  await cdp.evalJs(
    sessionId,
    `(async () => {
      document.querySelector('.cdk-overlay-backdrop')?.click();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    })()`
  );

  const firstStem = path.basename(filePaths[0], path.extname(filePaths[0])).slice(0, 20);
  const effectiveTimeoutMs = Math.max(
    10000,
    Number(uploadTimeoutMs || process.env.GWB_UPLOAD_TIMEOUT_MS || DEFAULT_UPLOAD_TIMEOUT_MS)
  );
  const waitRes = await cdp.waitForCondition(
    sessionId,
    `(() => {
      const errNodes = [...document.querySelectorAll('simple-snack-bar, .mat-mdc-snack-bar-label, mat-snack-bar-container, uploader-file-preview [role="alert"], uploader-file-preview .error')];
      for (const n of errNodes) {
        const r = n.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const txt = (n.textContent || '').trim();
        if (/上传失败|Upload failed|无法上传|Couldn'?t upload|文件过大|File too large|不支持|unsupported/i.test(txt)) {
          return { error: txt.slice(0, 240) };
        }
      }
      const chips = [...document.querySelectorAll('uploader-file-preview, uploader-file-preview-container gem-attachment, .file-preview-chip, .attachment-chip')];
      if (chips.length === 0) return false;
      const chipText = chips.map((c) => (c.textContent || '') + ' ' + (c.getAttribute('aria-label') || '')).join(' ');
      const stillLoading = !!document.querySelector('uploader-file-preview [role="progressbar"], uploader-file-preview mat-spinner');
      return !stillLoading && (chipText.includes(${JSON.stringify(firstStem)}) || chips.length >= ${filePaths.length})
        ? { ok: true, chips: chips.length }
        : false;
    })()`,
    { timeoutMs: effectiveTimeoutMs, pollMs: 500, label: "Gemini attachment chip upload" }
  );
  if (waitRes?.error) {
    throw new BridgeError("UPLOAD_FAILED", `Gemini file upload failed: ${waitRes.error}`, {
      files: filePaths,
      error: waitRes.error,
    });
  }

  await sleep(1200);
  return { ...up, uploadTimeoutMs: effectiveTimeoutMs };
}

export function findSendButtonJsExpr() {
  return `[...document.querySelectorAll('gem-icon-button.send-button button, button')].find((b) => {
    const r = b.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
    if (typeof b.closest === 'function' && b.closest('bard-sidenav, mat-sidenav, [role="navigation"], conversations-list')) return false;
    const aria = String(b.getAttribute('aria-label') || '').trim();
    const cls = String(b.className || '');
    if (/停止|Stop/i.test(aria) || /stop-button|stop-icon/i.test(cls)) return false;
    if (b.querySelector?.('.stop-icon, mat-icon[fonticon="stop"]')) return false;
    return /发送|Send|提交|Submit/i.test(aria) || /send-button/.test(cls) || Boolean(b.closest?.('gem-icon-button.send-button'));
  })`;
}

export function computeRemainingWaitMs(timeoutMs, deadlineAtMs, { nowMs = Date.now(), minWaitMs = 0 } = {}) {
  const base = Number(timeoutMs) || 240000;
  if (!Number.isFinite(deadlineAtMs) || deadlineAtMs <= 0) return base;
  const remaining = Math.round(deadlineAtMs - nowMs);
  if (minWaitMs <= 0 && remaining < 5000) return 0;
  return Math.max(minWaitMs, Math.min(base, remaining));
}

export async function submitPromptOnly(cdp, sessionId, prompt) {
  const beforeCounts = await cdp.evalJs(
    sessionId,
    `({
      respCount: (${queryModelResponsesJsExpr()}).length,
      userQueryCount: document.querySelectorAll('user-query, [data-test-id="user-query"]').length,
    })`
  );
  const beforeCount = Number(beforeCounts?.respCount ?? beforeCounts) || 0;
  const beforeUserQueryCount =
    beforeCounts && typeof beforeCounts === "object" && beforeCounts.userQueryCount !== undefined
      ? Number(beforeCounts.userQueryCount) || 0
      : null;

  const findSendBtnJsExpr = findSendButtonJsExpr();

  const sent = await cdp.evalJs(
    sessionId,
    `(async () => {
      const bd = document.querySelector('.cdk-overlay-backdrop');
      if (bd) {
        bd.click();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await new Promise((r) => setTimeout(r, 250));
      }
      ${dismissWellbeingDialogJsExpr()};
      const ed = document.querySelector('rich-textarea div.ql-editor[contenteditable="true"], rich-textarea [contenteditable="true"], div.ql-editor[contenteditable="true"]');
      if (!ed) return { ok: false, reason: 'editor not found' };
      ed.focus();
      const text = String(${JSON.stringify(prompt)});
      // execCommand('insertText') notifies Quill + Angular ReactiveForms cleanly; fall back to DOM fragment if needed
      try {
        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, text);
      } catch {}
      if ((ed.textContent || '').trim().length === 0) {
        const lines = text.split(/\\r?\\n/);
        const frag = document.createDocumentFragment();
        for (const line of lines) {
          const p = document.createElement('p');
          if (line.length > 0) p.textContent = line;
          else p.appendChild(document.createElement('br'));
          frag.appendChild(p);
        }
        ed.replaceChildren(frag);
        ed.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
      // Wait up to 30s for Send button to become enabled (e.g. while an attached .zip/.txt finishes uploading
      // or right after Stop finishes tearing down), but fail fast (~2s) if a hard rate-limit banner is visible.
      let sendBtn = null;
      const waitStart = Date.now();
      const waitEnd = waitStart + 30000;
      let rateLimitBlocked = null;
      while (Date.now() < waitEnd) {
        sendBtn = ${findSendBtnJsExpr};
        if (sendBtn) break;
        if (Date.now() - waitStart >= 1600) {
          const rl = ${findRateLimitBannerJsExpr()};
          if (rl) {
            rateLimitBlocked = rl;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 400));
      }
      if (rateLimitBlocked) {
        return { ok: false, rateLimited: true, rateLimitBanner: rateLimitBlocked, reason: 'rate_limited' };
      }
      // Re-verify editor wasn't wiped by a late attachment chip re-render during the send-enable wait
      if ((ed.textContent || '').trim().length === 0) {
        ed.focus();
        try {
          document.execCommand('selectAll', false, null);
          document.execCommand('insertText', false, text);
        } catch {}
        if ((ed.textContent || '').trim().length === 0) {
          const lines = text.split(/\\r?\\n/);
          const frag = document.createDocumentFragment();
          for (const line of lines) {
            const p = document.createElement('p');
            if (line.length > 0) p.textContent = line;
            else p.appendChild(document.createElement('br'));
            frag.appendChild(p);
          }
          ed.replaceChildren(frag);
          ed.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        }
        await new Promise((r) => setTimeout(r, 200));
        sendBtn = ${findSendBtnJsExpr} || sendBtn;
      }
      if (sendBtn) {
        sendBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
        sendBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        sendBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }));
        sendBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
        sendBtn.click();
        await new Promise((r) => setTimeout(r, 500));
        return { ok: true, method: 'button', aria: sendBtn.getAttribute('aria-label') || '' };
      }
      ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      return { ok: true, method: 'enter' };
    })()`
  );

  if (sent?.rateLimited) {
    return { beforeCount, beforeUserQueryCount, sent, rateLimited: true, rateLimitBanner: sent.rateLimitBanner || null };
  }
  if (!sent?.ok) {
    throw new BridgeError("GEMINI_SEND_FAILED", sent?.reason || "Could not submit prompt to Gemini");
  }

  // Verify submission cleared the editor (textContent is safe in background tabs); if not, retry trusted click + trusted CDP Enter
  await sleep(450);
  const checkSubmitted = async () =>
    cdp
      .evalJs(
        sessionId,
        `(() => {
          const edText = (document.querySelector('rich-textarea div.ql-editor, rich-textarea [contenteditable="true"]')?.textContent || '').trim();
          const uq = document.querySelectorAll('user-query, [data-test-id="user-query"]').length;
          const resps = (${queryModelResponsesJsExpr()}).length;
          const stop = Boolean(${findStopButtonJsExpr()});
          return { stillInEditor: edText.length > 0, uq, resps, stop };
        })()`,
        { timeoutMs: 5000 }
      )
      .catch(() => ({
        stillInEditor: true,
        unknown: true,
        uq: beforeUserQueryCount ?? 0,
        resps: beforeCount,
        stop: false,
      }));

  let postState = await checkSubmitted();
  const didSubmit = (st) =>
    !st?.stillInEditor ||
    Boolean(st?.stop) ||
    (st?.resps || 0) > beforeCount ||
    (beforeUserQueryCount !== null && (st?.uq || 0) > beforeUserQueryCount);

  if (!didSubmit(postState)) {
    if (typeof cdp.clickElement === "function") {
      await cdp.clickElement(sessionId, findSendBtnJsExpr).catch(() => false);
      await sleep(700);
      postState = await checkSubmitted();
    }
  }
  if (!didSubmit(postState) && typeof cdp.call === "function") {
    // Trusted CDP Enter fallback when synthetic JS click & mouse click fail on minimized background tabs.
    // Guard against duplicate Enter if checkSubmitted() threw transiently after the turn already cleared the editor.
    const edFocus = await cdp
      .evalJs(
        sessionId,
        `(() => {
          const ed = document.querySelector('rich-textarea div.ql-editor, rich-textarea [contenteditable="true"]');
          const hasText = Boolean(ed && (ed.textContent || '').trim().length > 0);
          if (hasText) ed.focus();
          return { ok: Boolean(ed), hasText };
        })()`,
        { timeoutMs: 4000 }
      )
      .catch(() => ({ ok: false, hasText: false }));
    if (edFocus?.hasText === true) {
      await cdp.call("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sessionId).catch(() => {});
      await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, sessionId).catch(() => {});
      await sleep(700);
    }
  }

  return { beforeCount, beforeUserQueryCount, sent };
}

export async function waitForPromptResult(
  cdp,
  sessionId,
  beforeCount,
  {
    wait = true,
    isContinuing = false,
    beforeUserQueryCount = null,
    onUrlAssigned = null,
    submitFailedAfterMs = 25000,
    timeoutMs = 240000,
    pollMs = 2500,
    autoApprove,
    maxAutoApprovals = 30,
    sessionKey = null,
    silentReloadEmptyMs = 35000,
    silentReloadStaticMs = 90000,
    maxSilentReloads = 2,
  } = {}
) {
  const shouldAutoApprove = resolveAutoApprove(autoApprove);
  const hasBeforeUq = beforeUserQueryCount !== null && beforeUserQueryCount !== undefined && Number.isFinite(Number(beforeUserQueryCount));

  if (!wait) {
    // For brand-new chats, wait specifically for Gemini to assign a permanent /app/<id> URL
    // rather than short-circuiting the moment the Stop button appears (~0.5s before URL routing).
    // For continuing threads, NEVER short-circuit on existing /app/<id> URL — wait for an actual new turn or streaming state!
    const urlWaitExpr = isContinuing
      ? `(() => {
          const resps = ${queryModelResponsesJsExpr()};
          if (resps.length > ${Number(beforeCount) || 0}) return true;
          ${hasBeforeUq ? `const uq = document.querySelectorAll('user-query, [data-test-id="user-query"]').length; if (uq > ${Number(beforeUserQueryCount)}) return true;` : ""}
          return Boolean(${findStopButtonJsExpr()});
        })()`
      : `(/\\/app\\/[A-Za-z0-9_-]+/.test(location.href))`;
    await cdp
      .waitForCondition(sessionId, urlWaitExpr, {
        timeoutMs: isContinuing ? 25000 : 25000,
        pollMs: 600,
        label: isContinuing ? "Gemini continuing turn start" : "Gemini permanent /app/<id> URL assignment",
      })
      .catch(async () => {
        await sleep(1500);
      });
    const post = await cdp.evalJs(
      sessionId,
      `(() => {
        const stopBtn = Boolean(${findStopButtonJsExpr()});
        const resps = ${queryModelResponsesJsExpr()};
        const uq = document.querySelectorAll('user-query, [data-test-id="user-query"]').length;
        let href = location.href;
        if (!/\\/app\\/[A-Za-z0-9_-]+/.test(href)) {
          const activeNav = document.querySelector('a[href*="/app/"][aria-current="page"], .conversation.selected a[href*="/app/"]');
          if (activeNav?.href && /\\/app\\/[A-Za-z0-9_-]+/.test(activeNav.href)) {
            href = activeNav.href;
          }
        }
        return { url: href, respCount: resps.length, userQueryCount: uq, isStreaming: stopBtn };
      })()`
    );
    const url = post?.url || GEMINI_APP_URL;
    const newChatSubmitFailed =
      !isContinuing && !GEMINI_THREAD_URL_RE.test(url) && !post?.isStreaming && (post?.respCount || 0) === 0 && (post?.userQueryCount || 0) === 0;
    const continuingSubmitFailed =
      isContinuing &&
      hasBeforeUq &&
      !post?.isStreaming &&
      (post?.respCount || 0) <= (Number(beforeCount) || 0) &&
      (post?.userQueryCount || 0) <= Number(beforeUserQueryCount);
    if (newChatSubmitFailed || continuingSubmitFailed) {
      return {
        status: "submit_failed",
        url,
        responseText: "",
        responseCount: post?.respCount || 0,
        autoApprovedCards: [],
        note: isContinuing
          ? "Follow-up prompt submission did not register on Gemini Web (no new user turn, no new response, and no active streaming). Retry submission."
          : "Prompt submission did not register on Gemini Web (URL stayed at /app with 0 messages and no active streaming). Retry submission.",
      };
    }
    if (typeof onUrlAssigned === "function" && GEMINI_THREAD_URL_RE.test(url)) {
      await onUrlAssigned(url, post?.respCount ?? beforeCount).catch(() => {});
    }
    return {
      status: "submitted",
      url,
      urlPending: !GEMINI_THREAD_URL_RE.test(url),
      responseText: null,
      responseCount: post?.respCount ?? beforeCount,
      autoApprovedCards: [],
    };
  }

  const waitStartMs = Date.now();
  const deadline = waitStartMs + timeoutMs;
  let stableTicks = 0;
  let lastLen = -1;
  let lastText = "";
  const autoApprovedCards = [];
  const attemptCountByFp = new Map();
  const lastClickAtByFp = new Map();
  let subagentDispatchDoneSince = null;
  let lastSubagents = { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null };
  let triedOpenCollapsedReport = false;
  let sawStreaming = false;
  let sawAnyTurnActivity = false;
  let triedSendRecovery = false;
  let reportedThreadUrl = null;
  let idleRateLimitTicks = 0;
  let lastDomActivityAt = Date.now();
  let lastDomSig = null;
  let silentReloadCount = 0;
  let lastSilentReloadAt = 0;

  while (Date.now() < deadline) {
    await sleep(pollMs);
    await cdp.assertNoRecaptchaOrBlock(sessionId);

    const snap = await cdp.evalJs(
      sessionId,
      `(() => {
        const stopBtn = ${findStopButtonJsExpr()};
        const rawCards = (${findConfirmationCardsJs()}).map(({ allowBtn, denyBtn, ...rest }) => rest);
        const resps = ${queryModelResponsesJsExpr()};
        const uq = document.querySelectorAll('user-query, [data-test-id="user-query"]').length;
        const editorHasText = (document.querySelector('rich-textarea div.ql-editor, rich-textarea [contenteditable="true"]')?.textContent || '').trim().length > 0;
        const latest = resps[resps.length - 1];
        const hasDeepResearchPlanConfirm = (${findDeepResearchPlanButtonJsFn()})(latest);
        const turnStatus = latest?.getAttribute?.('data-turn-status') || null;
        const bubbleMc = (${extractResponseTextJsFn()})(latest);
        const immersive = (${extractImmersiveReportJsFn()})(latest, bubbleMc);
        const mc = immersive.panelText || bubbleMc;
        const rateLimitBanner = ${findRateLimitBannerJsExpr()};
        const pageErrorBanner = ${findPageErrorBannerJsExpr()};
        const subagents = (${findSubagentsJs()})(latest, ${Number(beforeCount) || 0});
        const generatedFiles = (${findGeneratedFilesJsFn()})(latest);
        return {
          url: location.href,
          respCount: resps.length,
          userQueryCount: uq,
          editorHasText,
          stopVisible: !!stopBtn,
          turnStatus,
          rateLimitBanner,
          pageErrorBanner,
          rawCards,
          subagents,
          generatedFiles,
          hasDeepResearchPlanConfirm,
          hasCollapsedReportCard: Boolean(immersive.hasOpenReportBtn && !immersive.panelText && bubbleMc.length < 1200),
          mcLen: mc.length,
          mc
        };
      })()`
    );

    if (typeof onUrlAssigned === "function" && snap?.url && GEMINI_THREAD_URL_RE.test(snap.url) && snap.url !== reportedThreadUrl) {
      reportedThreadUrl = snap.url;
      await onUrlAssigned(snap.url, snap.respCount || 0).catch(() => {});
    }

    if (snap?.subagents) {
      lastSubagents = snap.subagents;
    }

    const cards = hydrateCards(snap?.rawCards);
    if (cards.length > 0) {
      const publicCards = cards.map(stripInternalCardFields);
      const stuck = cards.find((c) => (attemptCountByFp.get(c.fingerprint) || 0) >= 3);
      if (shouldAutoApprove && !stuck && autoApprovedCards.length < maxAutoApprovals) {
        const now = Date.now();
        let clickedAny = false;
        for (const card of cards) {
          if (autoApprovedCards.length >= maxAutoApprovals) break;
          const lastAt = lastClickAtByFp.get(card.fingerprint) || 0;
          if (now - lastAt < 15000) continue;
          const clicked = await clickConfirmationButton(cdp, sessionId, {
            fpRaw: card.fpRaw,
            cardIndex: card.index,
            decision: "allow",
          });
          attemptCountByFp.set(card.fingerprint, (attemptCountByFp.get(card.fingerprint) || 0) + 1);
          lastClickAtByFp.set(card.fingerprint, Date.now());
          const record = {
            ...stripInternalCardFields(card),
            decision: "allow",
            clicked,
            approvedAt: new Date().toISOString(),
          };
          await appendApprovalLog({ mode: "auto", url: snap.url, sessionKey, ...record });
          if (clicked) {
            autoApprovedCards.push(record);
            clickedAny = true;
          }
        }
        if (clickedAny) {
          stableTicks = 0;
          await sleep(1200);
        }
        continue;
      }

      const reasonNote = !shouldAutoApprove
        ? "Gemini Task Mode paused on a confirmation card (允许/不允许) because auto-approval was explicitly disabled. Call gemini_task_confirm or omit autoApprove=false / GWB_AUTO_APPROVE_TASK=0 to auto-approve."
        : stuck
          ? `Confirmation card ${stuck.fingerprint} remained visible after 3 auto-approve clicks; pausing for manual inspection.`
          : `Reached maxAutoApprovals (${maxAutoApprovals}) for this run; pausing for manual inspection.`;
      return {
        status: "awaiting_confirmation",
        url: snap.url,
        responseText: snap.mc || "",
        confirmationCards: publicCards,
        confirmationSnippet: publicCards[0]?.snippet || null,
        autoApprovedCards,
        note: reasonNote,
      };
    }

    const hasNewResp = (snap?.respCount || 0) > beforeCount;
    const isGenerating = Boolean(snap?.stopVisible || (snap?.turnStatus && snap.turnStatus !== "settled"));
    if (isGenerating) sawStreaming = true;
    const uqIncreased = hasBeforeUq && (snap?.userQueryCount || 0) > Number(beforeUserQueryCount);
    const newChatGotUrl = !isContinuing && GEMINI_THREAD_URL_RE.test(snap?.url || "");
    if (isGenerating || hasNewResp || uqIncreased || newChatGotUrl || snap?.hasDeepResearchPlanConfirm || (snap?.rawCards?.length || 0) > 0) {
      sawAnyTurnActivity = true;
    }

    // Fast-fail (with one trusted recovery click if text is still in editor) when a prompt silently fails to submit
    // during wait=true, instead of burning 180s-360s polling a blank /app page.
    const elapsedWaitMs = Date.now() - waitStartMs;
    if (
      submitFailedAfterMs > 0 &&
      !sawAnyTurnActivity &&
      !snap?.rateLimitBanner &&
      !snap?.pageErrorBanner &&
      elapsedWaitMs >= Math.min(12000, Math.floor(submitFailedAfterMs * 0.55))
    ) {
      if (!triedSendRecovery && snap?.editorHasText && typeof cdp.clickElement === "function") {
        triedSendRecovery = true;
        await cdp
          .clickElement(sessionId, findSendButtonJsExpr())
          .catch(() => false);
        continue;
      }
      if (elapsedWaitMs >= submitFailedAfterMs) {
        return {
          status: "submit_failed",
          url: snap?.url || GEMINI_APP_URL,
          responseCount: snap?.respCount || 0,
          responseChars: 0,
          responseText: "",
          subagents: lastSubagents,
          autoApprovedCards,
          note: isContinuing
            ? `Follow-up prompt submission did not register within ${Math.round(elapsedWaitMs / 1000)}s (no new user turn or streaming detected). Retry submission.`
            : `Prompt submission did not register within ${Math.round(elapsedWaitMs / 1000)}s (URL stayed at /app with 0 messages and no active streaming). Retry submission.`,
        };
      }
    }

    const domSig = `${snap?.respCount || 0}|${snap?.mcLen || 0}|${snap?.hasDeepResearchPlanConfirm ? 1 : 0}|${snap?.rawCards?.length || 0}|${lastSubagents.running ? 1 : 0}|${snap?.turnStatus || ""}`;
    if (lastDomSig === null || domSig !== lastDomSig) {
      lastDomSig = domSig;
      lastDomActivityAt = Date.now();
    }

    // Recover background/minimized-tab SSE freezes (e.g. Deep Research plan stuck at "Gemini 说" / 0 chars
    // while Google's server already finished generating the plan card) via non-destructive Page.reload().
    if (
      isGenerating &&
      !lastSubagents.running &&
      !snap?.hasDeepResearchPlanConfirm &&
      silentReloadCount < maxSilentReloads &&
      GEMINI_THREAD_URL_RE.test(snap?.url || "") &&
      typeof cdp.call === "function"
    ) {
      const nowMs = Date.now();
      const silentMs = nowMs - Math.max(lastDomActivityAt, lastSilentReloadAt);
      const reloadThreshold = (snap?.mcLen || 0) === 0 ? silentReloadEmptyMs : silentReloadStaticMs;
      if (reloadThreshold > 0 && silentMs >= reloadThreshold) {
        silentReloadCount++;
        lastSilentReloadAt = nowMs;
        await cdp.call("Page.reload", { ignoreCache: false }, sessionId).catch(() => {});
        await sleep(1200);
        if (typeof cdp.waitForCondition === "function") {
          await waitForGeminiHydrated(cdp, sessionId, 30000).catch(() => {});
          await cdp
            .waitForCondition(
              sessionId,
              `document.querySelectorAll(${JSON.stringify(TURN_HISTORY_SELECTOR)}).length > 0`,
              { timeoutMs: 8000, pollMs: 400, label: "Gemini thread re-mount after silent reload" }
            )
            .catch(() => {});
        }
        lastDomActivityAt = Date.now();
        lastDomSig = null;
        stableTicks = 0;
        continue;
      }
    }

    // IMPORTANT: Never abort an actively running Task/Chat/Subagent dispatch just because the bottom inline quota bar
    // appeared mid-run; require 2 consecutive idle 0-char polls if streaming was already observed on this turn.
    const rlCandidate = Boolean(
      snap?.rateLimitBanner &&
      !isGenerating &&
      !lastSubagents.running &&
      !lastSubagents.latestIsDispatch &&
      (!hasNewResp || (snap?.mcLen || 0) === 0)
    );
    idleRateLimitTicks = rlCandidate ? idleRateLimitTicks + 1 : 0;
    if (rlCandidate && idleRateLimitTicks >= (sawStreaming ? 2 : 1)) {
      const resetInfo = parseRateLimitResetTime(snap.rateLimitBanner);
      if (resetInfo && resetInfo.resetAtMs > Date.now()) {
        const scope = isDeepResearchRateLimitBanner(snap.rateLimitBanner) ? "gemini-web-dr" : "gemini-web";
        await setSurfaceCooldown(scope, {
          resetAtMs: resetInfo.resetAtMs,
          resetTimeText: resetInfo.resetTimeText,
          banner: snap.rateLimitBanner,
          scope,
        }).catch(() => {});
      }
      return {
        status: "rate_limited",
        url: snap.url,
        rateLimitBanner: snap.rateLimitBanner,
        rateLimitResetAt: resetInfo?.resetAtIso || null,
        rateLimitResetText: resetInfo?.resetTimeText || null,
        retryAfterSec: resetInfo ? Math.ceil(resetInfo.waitMs / 1000) : null,
        responseCount: snap.respCount || 0,
        responseChars: lastText.length,
        responseText: lastText,
        subagents: lastSubagents,
        generatedFiles: snap.generatedFiles || [],
        autoApprovedCards,
        note: `Gemini Web displayed a rate-limit or quota banner: ${snap.rateLimitBanner}`,
      };
    }

    const curRespText = hasNewResp ? String(snap?.mc || lastText || "") : lastText;
    const effectiveModelRefusal =
      !snap?.pageErrorBanner && hasNewResp && !isGenerating && isModelRefusalResponse(curRespText)
        ? curRespText.trim()
        : null;
    if (effectiveModelRefusal && !isGenerating) {
      return {
        status: "refused_response",
        url: snap.url,
        requiresUserAction: false,
        retryHint: "Gemini returned a boilerplate refusal; try lowering thinking to 'medium', shortening/reframing the prompt, switching language (zh/en), or opening a fresh chat.",
        responseCount: snap.respCount || 0,
        responseChars: curRespText.length,
        responseText: curRespText,
        subagents: lastSubagents,
        autoApprovedCards,
        note: `Gemini Web returned a boilerplate refusal: ${effectiveModelRefusal}`,
      };
    }
    const effectiveModelError = !snap?.pageErrorBanner && hasNewResp && !isGenerating && isModelErrorResponse(curRespText) ? curRespText.trim() : null;
    const effectivePageError = snap?.pageErrorBanner || effectiveModelError;
    if (effectivePageError && !isGenerating) {
      return {
        status: "page_error",
        url: snap.url,
        pageErrorBanner: effectivePageError,
        requiresUserAction: false,
        ...(effectiveModelError
          ? { uiFlagHint: "An orange flag icon (⚑) in Gemini's sidebar marks a failed/aborted turn — it does NOT require manual approval." }
          : {}),
        responseCount: snap.respCount || 0,
        responseChars: curRespText.length,
        responseText: curRespText,
        subagents: lastSubagents,
        autoApprovedCards,
        note: effectiveModelError
          ? `Gemini Web returned a standalone error response: ${effectiveModelError}. Consider retrying in a fresh Task thread and/or splitting oversized >2MB / >100-file zip packs.`
          : `Gemini Web displayed a system/network error banner: ${snap.pageErrorBanner}`,
      };
    }

    // Gemini Task Mode emits an interim model-response containing <remy-subagents-status-row>
    // while native background subagents run, then mounts a second model-response for the final synthesis.
    if (lastSubagents.running) {
      subagentDispatchDoneSince = null;
      stableTicks = 0;
      if (hasNewResp) {
        lastLen = snap.mcLen;
        lastText = snap.mc;
      }
      continue;
    }
    if (hasNewResp && !isGenerating && lastSubagents.latestIsDispatch) {
      if (!subagentDispatchDoneSince) subagentDispatchDoneSince = Date.now();
      if (Date.now() - subagentDispatchDoneSince < 120000) {
        stableTicks = 0;
        lastLen = snap.mcLen;
        lastText = snap.mc;
        continue;
      }
    } else if (!lastSubagents.latestIsDispatch) {
      subagentDispatchDoneSince = null;
    }

    if (hasNewResp && !isGenerating && snap.hasCollapsedReportCard && !triedOpenCollapsedReport) {
      triedOpenCollapsedReport = true;
      await openCollapsedImmersiveReport(cdp, sessionId);
      stableTicks = 0;
      continue;
    }

    if (hasNewResp && !isGenerating && snap.mcLen > 0) {
      if (snap.mcLen === lastLen && snap.mc === lastText) {
        stableTicks++;
      } else {
        stableTicks = 0;
        lastLen = snap.mcLen;
        lastText = snap.mc;
      }
      // Require 3 consecutive stable polls (~7.5s) to be certain streaming finished completely
      if (stableTicks >= 3) {
        return {
          status: snap.hasDeepResearchPlanConfirm ? "deep_research_plan_ready" : "completed",
          url: snap.url,
          responseCount: snap.respCount,
          responseChars: snap.mcLen,
          responseText: snap.mc,
          subagents: lastSubagents,
          generatedFiles: snap.generatedFiles || [],
          autoApprovedCards,
        };
      }
    } else if (hasNewResp) {
      lastLen = snap.mcLen;
      lastText = snap.mc;
      stableTicks = 0;
    }
  }

  return {
    status: "timeout",
    url: await cdp.evalJs(sessionId, `location.href`).catch(() => ""),
    responseChars: lastText.length,
    responseText: lastText,
    subagents: lastSubagents,
    autoApprovedCards,
    note: `Still streaming or waiting after ${timeoutMs}ms; session URL is saved so you can poll or continue later.`,
  };
}

export async function sendPromptAndPoll(cdp, sessionId, prompt, opts = {}) {
  const { beforeCount } = await submitPromptOnly(cdp, sessionId, prompt);
  return waitForPromptResult(cdp, sessionId, beforeCount, opts);
}

/**
 * Strictly enforce Temporary Chat (incognito / no history persistence) on /app.
 * Fails fast with TEMPORARY_CHAT_UNAVAILABLE instead of silently leaking into history.
 */
async function enableTemporaryChat(cdp, sessionId) {
  await cdp
    .waitForCondition(
      sessionId,
      `[...document.querySelectorAll('button, [role="button"]')].some((b) => {
        const r = b.getBoundingClientRect();
        const a = (b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '');
        return r.width > 0 && r.height > 0 && /临时对话|Temporary chat/i.test(a);
      })`,
      { timeoutMs: 8000, pollMs: 300, label: "Temporary Chat toggle button" }
    )
    .catch(() => {});

  const toggled = await cdp.evalJs(
    sessionId,
    `(async () => {
      const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const findBtn = () => [...document.querySelectorAll('button, [role="button"]')].find((b) => {
        const a = (b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '');
        return vis(b) && /临时对话|Temporary chat/i.test(a);
      });
      const isActiveLabel = (el) => {
        if (!el) return false;
        const a = (el.getAttribute('aria-label') || '') + ' ' + (el.textContent || '');
        return el.getAttribute('aria-pressed') === 'true' || /关闭临时对话|Close temporary|Turn off temporary|Exit temporary/i.test(a);
      };
      let btn = findBtn();
      if (!btn) {
        const menuBtn = document.querySelector('button[aria-label*="主菜单"], button[aria-label*="Main menu" i], button[data-test-id="side-nav-menu-button"]');
        if (menuBtn) {
          menuBtn.click();
          await new Promise((r) => setTimeout(r, 700));
          btn = findBtn();
        }
      }
      if (!btn) return { ok: false, reason: 'Temporary Chat button not visible on page' };
      const wasActive = isActiveLabel(btn);
      if (!wasActive) {
        btn.click();
        await new Promise((r) => setTimeout(r, 900));
      }
      const post = findBtn();
      const active = isActiveLabel(post);
      return {
        ok: active,
        clicked: !wasActive,
        ariaAfter: post?.getAttribute('aria-label') || null,
        url: location.href,
      };
    })()`
  );

  if (!toggled?.ok) {
    throw new BridgeError(
      "TEMPORARY_CHAT_UNAVAILABLE",
      `Failed to verify Temporary Chat activation (${toggled?.reason || `ariaAfter=${toggled?.ariaAfter || "none"}`}). Aborted before typing prompt so no persistent history is created.`,
      toggled || {}
    );
  }
  return toggled;
}

export function parseJsonlTasks(jsonlText, defaults = {}) {
  const lines = String(jsonlText || "").split(/\r?\n/);
  const tasks = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith("#")) continue;
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch (err) {
      throw new BridgeError("INVALID_JSONL", `Invalid JSON at line ${i + 1}: ${err.message}`);
    }
    if (!obj || typeof obj !== "object" || !obj.prompt || !String(obj.prompt).trim()) {
      throw new BridgeError("INVALID_JSONL", `Line ${i + 1} is missing non-empty "prompt" field`);
    }
    tasks.push({
      id: obj.id ? String(obj.id) : `item-${String(tasks.length + 1).padStart(3, "0")}`,
      prompt: String(obj.prompt),
      mode: obj.mode || defaults.mode || "chat",
      model: obj.model || defaults.model || null,
      thinking: obj.thinking ?? defaults.thinking ?? "high",
      tool: obj.tool || defaults.tool || "none",
      temporary: obj.temporary !== undefined ? Boolean(obj.temporary) : Boolean(defaults.temporary),
      files: Array.isArray(obj.files) ? obj.files : defaults.files || [],
      timeoutMs: obj.timeoutMs ?? defaults.timeoutMs ?? 240000,
      autoApprove: obj.autoApprove !== undefined ? Boolean(obj.autoApprove) : defaults.autoApprove,
    });
  }
  return tasks;
}

/**
 * High-level Gemini Web orchestrator:
 * - Supports Chat (/app) & Task (/gemini-spark toggle)
 * - Enforces Model (neon/carbon/hydrogen/auto) + Thinking Level (low/medium/high)
 * - Supports Tools (deep_research, canvas, image, video, music)
 * - Supports Direct CDP File Attachments (.zip for Task, .txt shards for Chat Carbon High)
 * - Supports Cross-Agent Session Handoff via sessionKey (resume same conversation URL across Codex/Antigravity/OpenCode)
 */
async function clickDeepResearchStartButton(cdp, sessionId) {
  return cdp.evalJs(
    sessionId,
    `(() => {
      ${dismissWellbeingDialogJsExpr()};
      const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const isExcluded = (e) => typeof e?.closest === 'function' && Boolean(e.closest(${JSON.stringify(STOP_BUTTON_EXCLUDED_CONTAINER_SELECTOR)}));
      const matchBtn = (b) => vis(b) && !isExcluded(b) && !b.disabled && b.getAttribute?.('aria-disabled') !== 'true' && /开始研究|Start research/i.test((b.textContent || '').trim());
      const resps = ${queryModelResponsesJsExpr()};
      const beforeRespCount = resps.length;
      const latest = resps[resps.length - 1];
      let btn = latest ? [...latest.querySelectorAll('button')].find(matchBtn) : null;
      if (!btn) {
        // Fallback across full document (e.g. when a transient fallback turn appeared after the DR plan card)
        const all = [...document.querySelectorAll('button')].filter(matchBtn);
        btn = all[all.length - 1] || null;
      }
      if (!btn) {
        const stop = ${findStopButtonJsExpr()};
        const latestText = String(latest?.innerText || '').trim();
        const isDrActive = /\\u6b63\\u5728\\u7814\\u7a76|\\u6b63\\u5728\\u521b\\u5efa\\u62a5\\u544a|\\u6b63\\u5728\\u641c\\u7d22\\u7f51\\u7ad9|\\bResearching\\b|\\bStarting research\\b|\\bCreating report\\b|\\bSearching websites\\b/i.test(latestText);
        const alreadyStarted = Boolean(stop || isDrActive);
        return {
          ok: false,
          alreadyStarted,
          hasStop: Boolean(stop),
          isDrActive,
          reason: alreadyStarted
            ? 'Deep Research is already running (Start research button hidden)'
            : 'Start research button not visible or already disabled',
          beforeRespCount,
          url: location.href,
        };
      }
      btn.click();
      return { ok: true, label: (btn.textContent || '').trim(), beforeRespCount, url: location.href };
    })()`
  );
}

export const DEFAULT_NEW_CHAT_PACING_MS = 50000;
export const DEFAULT_TASK_CONCURRENCY_WARN_AT = 3;
export const DEFAULT_MAX_CONCURRENT_TASKS = 4;

export function resolveTaskConcurrencyWarnAt(override = undefined, { env = process.env, config = null } = {}) {
  const cfg = config || loadConfigSync();
  const raw =
    override !== undefined && override !== null
      ? override
      : env?.GWB_TASK_CONCURRENCY_WARN_AT !== undefined && env.GWB_TASK_CONCURRENCY_WARN_AT !== ""
        ? env.GWB_TASK_CONCURRENCY_WARN_AT
        : cfg?.taskConcurrencyWarnAt;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0) return Math.round(n);
  return DEFAULT_TASK_CONCURRENCY_WARN_AT;
}

export function resolveMaxConcurrentTasks(override = undefined, { env = process.env, config = null } = {}) {
  const cfg = config || loadConfigSync();
  const raw =
    override !== undefined && override !== null
      ? override
      : env?.GWB_MAX_CONCURRENT_TASKS !== undefined && env.GWB_MAX_CONCURRENT_TASKS !== ""
        ? env.GWB_MAX_CONCURRENT_TASKS
        : cfg?.maxConcurrentTasks;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0) return Math.round(n);
  return DEFAULT_MAX_CONCURRENT_TASKS;
}

export function resolveNewChatPacingMs(overrideMs = undefined, { env = process.env, config = null } = {}) {
  const raw =
    overrideMs !== undefined && overrideMs !== null
      ? overrideMs
      : env?.GWB_NEW_CHAT_PACING_MS !== undefined && env.GWB_NEW_CHAT_PACING_MS !== ""
        ? env.GWB_NEW_CHAT_PACING_MS
        : (config ?? loadConfigSync())?.newChatPacingMs;
  if (raw !== undefined && raw !== null && raw !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.round(n);
  }
  return DEFAULT_NEW_CHAT_PACING_MS;
}

// Called under the cross-process submission lock. A newly submitted tab can
// look idle until Gemini mounts the first turn, so also count live reservations.
async function reserveHeavyLaunch(cdp, { tabKey, sessionKey, url, temporary, kind, allowOverConcurrency }) {
  const maxJobs = resolveMaxConcurrentTasks();
  const warnAt = resolveTaskConcurrencyWarnAt();
  const reservations = await activeGeminiReservations();
  let active;
  try {
    const sessions = await listSessions();
    const taskSessionKeys = new Set(sessions.filter((s) => s?.mode === "task").map((s) => s.key));
    const drSessionKeys = new Set(sessions.filter((s) => s?.tool === "deep_research").map((s) => s.key));
    active = await cdp.countActiveHeavyGeminiJobs({ taskSessionKeys, drSessionKeys });
    if (!Number.isSafeInteger(active?.count) || active.count < 0) throw new Error("Invalid active job count");
  } catch (err) {
    if (maxJobs > 0 && !allowOverConcurrency) {
      throw new BridgeError("CONCURRENCY_CHECK_FAILED", "Could not verify Gemini job capacity before submission", {
        reason: err.code,
      });
    }
    active = { count: 0, items: [] };
  }

  const observed = new Set((active.items || []).map((item) => item.tabKey));
  const pending = reservations.filter((item) => !observed.has(item.tabKey));
  const activeTasks = [...(active.items || []), ...pending];
  const activeTaskCount = (active.taskCount ?? active.count) + pending.filter((item) => item.kind === "task").length;
  const activeDrCount = (active.drCount ?? 0) + pending.filter((item) => item.kind === "deep_research").length;
  const activeHeavyCount = active.count + pending.length;
  const counts = { activeTaskCount, activeDrCount, activeHeavyCount };
  const breakdown = `${activeTaskCount} Task + ${activeDrCount} Deep Research`;
  const alreadyRunning = activeTasks.some((item) => item.tabKey === tabKey);
  if (alreadyRunning || (maxJobs > 0 && activeHeavyCount >= maxJobs && !allowOverConcurrency)) {
    const concurrencyWarning = alreadyRunning
      ? "A heavy job already owns this Gemini session."
      : `Global active heavy-job limit reached (${activeHeavyCount}/${maxJobs}, ${breakdown}).`;
    return {
      ok: false,
      status: "concurrency_limited",
      temporary: Boolean(temporary),
      sessionKey: temporary ? null : sessionKey,
      url,
      ...counts,
      maxConcurrentTasks: maxJobs,
      activeTasks,
      concurrencyWarning,
      note: `${concurrencyWarning} Wait for the active job to finish before retrying.`,
    };
  }

  const release = await reserveGeminiJob({ tabKey, sessionKey: sessionKey || tabKey.slice("gemini:".length), kind });
  const concurrencyWarning = warnAt > 0 && activeHeavyCount >= warnAt
    ? `${activeHeavyCount} heavy job(s) are already active (${breakdown}).`
    : null;
  return { release, ...counts, concurrencyWarning };
}

async function withGeminiSubmitLock(action, queueDeadline, submit) {
  while (true) {
    const result = await withBridgeLock("chrome-bridge", { surface: "gemini-web", action }, submit);
    if (result?.status !== "concurrency_limited") return result;
    const remaining = queueDeadline - Date.now();
    if (remaining <= 0) return result;
    // Keep the lock available for jobs that need to poll, stop or confirm.
    await sleep(Math.min(1500, remaining));
    if (Date.now() >= queueDeadline) return result;
  }
}

export async function runGeminiWeb({
  prompt,
  sessionKey = null,
  conversationUrl = null,
  newChat = false,
  temporary = false,
  mode = "chat", // "chat" | "task"
  model = null, // default: carbon for code/task, neon for research/chat
  thinking = "high", // "low" | "medium" | "high" (Chat mode)
  tool = "none", // "none" | "deep_research" | "canvas" | "image" | "video" | "music"
  files = [],
  wait = true,
  timeoutMs = 240000,
  deadlineAtMs = null,
  uploadTimeoutMs = undefined,
  autoApprove = undefined,
  autoConfirmDeepResearch = false,
  waitForReset = false,
  maxResetWaitMs = 90 * 60 * 1000,
  ignoreCooldown = false,
  allowOverConcurrency = false,
  keepTabOpen = true,
  agent = "bridge",
  _tabKey = null,
  _skipAutoSpill = false,
}) {
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new BridgeError("INVALID_ARGUMENT", "prompt must be a non-empty string");
  }
  if (temporary && conversationUrl) {
    throw new BridgeError(
      "INVALID_ARGUMENT",
      "temporary=true requires a fresh Temporary Chat and cannot be combined with conversationUrl."
    );
  }
  if (temporary && mode === "task") {
    throw new BridgeError(
      "INVALID_ARGUMENT",
      "temporary=true is only supported in chat mode; Gemini Task mode does not expose Temporary Chat."
    );
  }

  // Default model when omitted: pro/carbon for task/code, thinking/neon otherwise
  const effectiveModel = normalizeGeminiModel(model) || (mode === "task" ? "carbon" : "neon");
  const tabKey =
    _tabKey ||
    (sessionKey ? `gemini:${sessionKey}` : `gemini:adhoc-${crypto.randomBytes(4).toString("hex")}`);

  const preExistingSession = !newChat && !temporary && sessionKey ? await getSession(sessionKey) : null;
  const preTargetUrl = !newChat && !temporary ? (conversationUrl || preExistingSession?.url || GEMINI_APP_URL) : GEMINI_APP_URL;
  const isNewSessionLaunch = !(preTargetUrl !== GEMINI_APP_URL && GEMINI_THREAD_URL_RE.test(preTargetUrl));

  // Shared account-level rate-limit cooldown check (avoids opening doomed tabs & triggering /sorry/ while quota is 100%)
  const RESET_BUFFER_MS = 60000;
  let resetWaitedMs = 0;
  if (!ignoreCooldown) {
    const checkScopes = tool === "deep_research" ? ["gemini-web-dr", "gemini-web"] : ["gemini-web"];
    let activeCd = null;
    for (const sc of checkScopes) {
      const cd = await getSurfaceCooldown(sc).catch(() => null);
      if (!cd) continue;
      // Allow explicit model-tier downgrade (e.g. carbon -> fast/thinking) to proceed to live picker check
      if (sc === "gemini-web" && cd.model && model && effectiveModel !== cd.model) continue;
      if (!activeCd || cd.resetAtMs > activeCd.resetAtMs) activeCd = cd;
    }
    if (activeCd) {
      const needWaitMs = activeCd.remainingMs + RESET_BUFFER_MS;
      if (waitForReset && activeCd.remainingMs <= maxResetWaitMs) {
        await sleep(needWaitMs);
        resetWaitedMs += needWaitMs;
        await clearSurfaceCooldown(activeCd.surface).catch(() => {});
      } else {
        const retryAfterSec = Math.ceil(activeCd.remainingMs / 1000);
        const recovery = buildRecoveryGuide("rate_limited", {
          sessionKey: temporary ? null : sessionKey,
          url: preTargetUrl,
          resetTimeText: activeCd.resetTimeText,
          resetAtIso: activeCd.resetAtIso,
        });
        return {
          ok: false,
          status: "rate_limited",
          fromCachedCooldown: true,
          temporary: Boolean(temporary),
          sessionKey: temporary ? null : sessionKey,
          url: preTargetUrl,
          rateLimitBanner: activeCd.banner || `Quota limit active until ${activeCd.resetTimeText || activeCd.resetAtIso}`,
          rateLimitResetAt: activeCd.resetAtIso,
          rateLimitResetText: activeCd.resetTimeText,
          retryAfterSec,
          recovery,
          note: `Gemini Web quota cooldown is active until ${activeCd.resetTimeText || activeCd.resetAtIso} (${retryAfterSec}s remaining). Re-run after reset or pass waitForReset=true (--wait-for-reset) to auto-sleep and resume.`,
        };
      }
    }
  }

  const promptHash = crypto.createHash("sha256").update(prompt).digest("hex").slice(0, 16);
  let initialMinResponses = 0;
  let releaseHeavySlot = null;
  let concurrencyWarning = null;
  let activeTaskCount = null;
  let activeDrCount = null;
  let activeHeavyCount = null;

  // Pace brand-new Gemini Web sessions (>=50s + 0-5s jitter by default) outside chrome-bridge lock
  // so concurrent launches stagger cleanly without triggering Google /sorry/ IP reCAPTCHA or capping total concurrency.
  // Same-thread follow-ups (isContinuing) remain fast at 2s.
  let pacingWaitMs = 0;
  if (isNewSessionLaunch) {
    const baseNewGapMs = resolveNewChatPacingMs();
    const jitteredGapMs = baseNewGapMs > 0 ? baseNewGapMs + randomJitterMs(0, 5000) : 0;
    pacingWaitMs += await waitForSurfacePacing("gemini-web-new", jitteredGapMs);
  }
  pacingWaitMs += await waitForSurfacePacing("gemini-web", 2000);
  const cdp = await CdpClient.acquire();
  let targetId = null;
  let sessionId = null;
  let isWorker = true;
  let targetUrl = GEMINI_APP_URL;
  let isContinuing = false;
  let existingSession = null;
  let tempRes = null;
  let modeRes = null;
  let modelRes = null;
  let toolRes = null;
  let uploadRes = null;
  let beforeCount = 0;
  let beforeUserQueryCount = null;

  try {
    let preSubmitRateLimit = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      preSubmitRateLimit = null;
      const action = `submit-${mode}${temporary ? "-temp" : ""}`;
      const queueDeadline = wait ? Date.now() + computeRemainingWaitMs(timeoutMs, deadlineAtMs) : 0;
      const blocked = await withGeminiSubmitLock(action, queueDeadline, async () => {
        existingSession = !newChat && !temporary && sessionKey ? await getSession(sessionKey) : null;
        targetUrl = !newChat && !temporary ? (conversationUrl || existingSession?.url || GEMINI_APP_URL) : GEMINI_APP_URL;
        isContinuing = targetUrl !== GEMINI_APP_URL && GEMINI_THREAD_URL_RE.test(targetUrl);

        if (!isContinuing && (mode === "task" || tool === "deep_research")) {
          const capacity = await reserveHeavyLaunch(cdp, {
            tabKey,
            sessionKey,
            url: targetUrl,
            temporary,
            kind: mode === "task" ? "task" : "deep_research",
            allowOverConcurrency,
          });
          if (capacity.status === "concurrency_limited") return capacity;
          releaseHeavySlot = capacity.release;
          activeTaskCount = capacity.activeTaskCount;
          activeDrCount = capacity.activeDrCount;
          activeHeavyCount = capacity.activeHeavyCount;
          concurrencyWarning = capacity.concurrencyWarning;
        }

        const worker = await cdp.openWorkerTab(targetUrl, {
          tabKey,
          reuseIfUrlStartsWith: isContinuing ? targetUrl.split("?")[0] : null,
        });
        targetId = worker.targetId;
        sessionId = worker.sessionId;
        isWorker = worker.isWorker;

        if (attempt > 0) {
          await cdp.call("Page.reload", { ignoreCache: false }, sessionId).catch(() => {});
          await sleep(1500);
        }

        await waitForGeminiHydrated(cdp, sessionId, 60000);
        await cdp.assertNoRecaptchaOrBlock(sessionId);
        await cdp.evalJs(sessionId, dismissWellbeingDialogJsExpr(), { timeoutMs: 4000 }).catch(() => {});

        if (temporary) {
          tempRes = await enableTemporaryChat(cdp, sessionId);
        }

        modeRes =
          temporary || isContinuing
            ? { skipped: true, reason: temporary ? "temporary-chat" : "continuing" }
            : await selectGeminiSurfaceMode(cdp, sessionId, mode);
        if (
          !temporary &&
          !isContinuing &&
          mode === "task" &&
          !modeRes?.ok &&
          Array.isArray(files) &&
          files.some((f) => /\.zip$/i.test(String(f)))
        ) {
          throw new BridgeError(
            "TASK_MODE_UNAVAILABLE",
            "Gemini Task mode toggle is unavailable on this account/page; uploading .zip would silently fall back to plain Chat (which does not unzip archives). Pack with repo_pack(format='txt') and run mode='chat' instead.",
            { modeRes }
          );
        }
        modelRes = await selectGeminiModelAndThinking(
          cdp,
          sessionId,
          effectiveModel,
          mode === "task" ? null : thinking
        );
        toolRes = !isContinuing && mode === "chat" ? await enableGeminiTool(cdp, sessionId, tool) : { skipped: true };

        // Pre-submit rate-limit gate: check AFTER selecting model & tool (switching to a non-limited tier clears the banner)
        // and BEFORE uploading files or filling the composer so we never leave dirty drafts or burn 30s waiting for a missing Send button.
        const preRlBanner = await cdp.evalJs(sessionId, findRateLimitBannerJsExpr(), { timeoutMs: 4000 }).catch(() => null);
        if (preRlBanner) {
          const drBannerBlocked = tool === "deep_research" && isDeepResearchRateLimitBanner(preRlBanner);
          const composerBlocked = await cdp
            .evalJs(
              sessionId,
              `(() => {
                const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
                const stopBtn = Boolean(${findStopButtonJsExpr()});
                if (stopBtn) return false;
                const ed = document.querySelector('rich-textarea [contenteditable="true"], textarea');
                const sendBtn = document.querySelector('gem-icon-button.send-button button') ||
                  [...document.querySelectorAll('button')].find((b) => vis(b) && /发送|Send|提交|Submit/i.test(b.getAttribute('aria-label') || ''));
                const hasHardBanner = Boolean(document.querySelector('.inline-upgrade-banner-row, .ai-credits-input-plate-indicator, section.gem-banner-container'));
                return hasHardBanner && (!ed || !sendBtn || sendBtn.disabled || sendBtn.getAttribute('aria-disabled') === 'true');
              })()`,
              { timeoutMs: 4000 }
            )
            .catch(() => false);
          if (drBannerBlocked || composerBlocked) {
            preSubmitRateLimit = {
              banner: preRlBanner,
              url: (await cdp.evalJs(sessionId, "location.href", { timeoutMs: 3000 }).catch(() => null)) || targetUrl,
            };
            return;
          }
        }

        uploadRes = files?.length ? await attachFilesToGemini(cdp, sessionId, files, { uploadTimeoutMs }) : null;

        if (temporary) {
          tempRes = await enableTemporaryChat(cdp, sessionId);
        }

        await sleep(randomJitterMs(400, 1000));
        const sub = await submitPromptOnly(cdp, sessionId, prompt);
        beforeCount = sub.beforeCount;
        beforeUserQueryCount = sub.beforeUserQueryCount ?? null;
        if (sub.rateLimited) {
          preSubmitRateLimit = {
            banner: sub.rateLimitBanner || "Gemini Web rate limit reached",
            url: (await cdp.evalJs(sessionId, "location.href", { timeoutMs: 3000 }).catch(() => null)) || targetUrl,
          };
          return;
        }
        // Publish session metadata before another submission can probe the tab.
        initialMinResponses = (Number(beforeCount) || 0) + 1;
        if (sessionKey && !temporary) {
          await upsertSession(sessionKey, {
            surface: "gemini-web",
            url: targetUrl,
            urlPending: !GEMINI_THREAD_URL_RE.test(targetUrl),
            targetId,
            mode,
            model: effectiveModel,
            thinking: mode === "task" ? null : thinking,
            tool,
            lastRespCount: Number(beforeCount) || 0,
            expectedMinResponses: initialMinResponses,
            lastPromptHash: promptHash,
            lastPromptPreview: prompt.slice(0, 160),
            updatedBy: agent,
          }).catch(() => {});
        }
        await recordSurfaceAction("gemini-web");
        if (!isContinuing) {
          await recordSurfaceAction("gemini-web-new");
        }
        await clearSurfaceCooldown(tool === "deep_research" ? "gemini-web-dr" : "gemini-web").catch(() => {});
      });

      if (blocked) return blocked;
      if (!preSubmitRateLimit) break;
      await releaseHeavySlot?.();
      releaseHeavySlot = null;

      const resetInfo = parseRateLimitResetTime(preSubmitRateLimit.banner);
      const scope = isDeepResearchRateLimitBanner(preSubmitRateLimit.banner) ? "gemini-web-dr" : "gemini-web";
      if (resetInfo && resetInfo.resetAtMs > Date.now()) {
        await setSurfaceCooldown(scope, {
          resetAtMs: resetInfo.resetAtMs,
          resetTimeText: resetInfo.resetTimeText,
          banner: preSubmitRateLimit.banner,
          scope,
          model: scope === "gemini-web" ? effectiveModel : null,
        }).catch(() => {});
      }

      if (attempt === 0 && waitForReset && resetInfo && resetInfo.waitMs > 0 && resetInfo.waitMs <= maxResetWaitMs) {
        const sleepMs = resetInfo.waitMs + RESET_BUFFER_MS;
        await sleep(sleepMs);
        resetWaitedMs += sleepMs;
        await clearSurfaceCooldown(scope).catch(() => {});
        continue;
      }

      const retryAfterSec = resetInfo ? Math.ceil(resetInfo.waitMs / 1000) : null;
      const recovery = buildRecoveryGuide("rate_limited", {
        sessionKey: temporary ? null : sessionKey,
        url: preSubmitRateLimit.url,
        resetTimeText: resetInfo?.resetTimeText || null,
        resetAtIso: resetInfo?.resetAtIso || null,
      });
      return {
        ok: false,
        status: "rate_limited",
        temporary: Boolean(temporary),
        sessionKey: temporary ? null : sessionKey,
        targetId,
        url: preSubmitRateLimit.url,
        continuing: isContinuing,
        pacingWaitMs,
        resetWaitedMs,
        modeSelection: modeRes,
        modelSelection: modelRes,
        toolSelection: toolRes,
        rateLimitBanner: preSubmitRateLimit.banner,
        rateLimitResetAt: resetInfo?.resetAtIso || null,
        rateLimitResetText: resetInfo?.resetTimeText || null,
        retryAfterSec,
        recovery,
        note: `Gemini Web reported a hard quota/rate limit before submission: ${preSubmitRateLimit.banner}${resetInfo ? ` (resets around ${resetInfo.resetTimeText}; pass --wait-for-reset to auto-wait and resume)` : ""}.`,
      };
    }

    const onUrlAssigned =
      sessionKey && !temporary
        ? async (assignedUrl, respCount) => {
            await upsertSession(sessionKey, {
              surface: "gemini-web",
              url: assignedUrl,
              urlPending: false,
              targetId,
              lastRespCount: Math.max(Number(beforeCount) || 0, Number(respCount) || 0),
              expectedMinResponses: initialMinResponses,
              updatedBy: agent,
            });
          }
        : null;

    const shouldAutoConfirmDr = Boolean(autoConfirmDeepResearch && tool === "deep_research" && !temporary);
    const initialWaitTimeoutMs = computeRemainingWaitMs(
      shouldAutoConfirmDr && !wait ? Math.min(timeoutMs, 240000) : timeoutMs,
      deadlineAtMs
    );
    const budgetExhaustedBeforeWait = Boolean(deadlineAtMs && (wait || shouldAutoConfirmDr) && initialWaitTimeoutMs <= 0);
    let runRes = await waitForPromptResult(cdp, sessionId, beforeCount, {
      wait: budgetExhaustedBeforeWait ? false : temporary ? true : shouldAutoConfirmDr ? true : wait,
      isContinuing,
      beforeUserQueryCount,
      onUrlAssigned,
      timeoutMs: initialWaitTimeoutMs > 0 ? initialWaitTimeoutMs : 15000,
      autoApprove,
      sessionKey: temporary ? null : sessionKey,
      ...(shouldAutoConfirmDr ? { silentReloadEmptyMs: 45000, maxSilentReloads: 3 } : {}),
    });
    if (budgetExhaustedBeforeWait && runRes.status === "submitted") {
      runRes = {
        ...runRes,
        status: "timeout",
        note: "MCP sync wait budget exhausted during pacing/upload; request was submitted and remains active on Gemini Web.",
      };
    }

    let autoConfirmedDeepResearch = false;
    let effectiveMinResponses = initialMinResponses;

    if (shouldAutoConfirmDr && runRes.status === "deep_research_plan_ready") {
      const clicked = await withBridgeLock("chrome-bridge", { surface: "gemini-web", action: "confirm-deep-research" }, async () =>
        clickDeepResearchStartButton(cdp, sessionId)
      );
      if (clicked?.ok) {
        autoConfirmedDeepResearch = true;
        const drBeforeCount = Number(clicked.beforeRespCount) || Number(runRes.responseCount) || effectiveMinResponses;
        effectiveMinResponses = Math.max(2, drBeforeCount + 1);
        if (sessionKey && !temporary) {
          await upsertSession(sessionKey, {
            surface: "gemini-web",
            url: clicked.url || runRes.url || targetUrl,
            urlPending: !GEMINI_THREAD_URL_RE.test(clicked.url || runRes.url || targetUrl),
            lastRespCount: drBeforeCount,
            expectedMinResponses: effectiveMinResponses,
            updatedBy: agent,
          }).catch(() => {});
        }
        const drSyncWaitMs = computeRemainingWaitMs(timeoutMs, deadlineAtMs);
        if (!wait || (deadlineAtMs && drSyncWaitMs <= 0)) {
          runRes = {
            ...runRes,
            status: "deep_research_started",
            url: clicked.url || runRes.url,
            responseCount: drBeforeCount,
            note: !wait
              ? "Deep Research plan auto-confirmed and started."
              : "Deep Research plan auto-confirmed and started (handed off cleanly before MCP 180s RPC timeout).",
          };
        } else {
          runRes = await waitForPromptResult(cdp, sessionId, drBeforeCount, {
            wait: true,
            isContinuing: true,
            timeoutMs: drSyncWaitMs > 0 ? drSyncWaitMs : timeoutMs,
            autoApprove,
            sessionKey: temporary ? null : sessionKey,
          });
        }
      }
    }

    const rawFinalUrl = runRes.url || targetUrl;
    const hasPermanentThreadUrl = GEMINI_THREAD_URL_RE.test(rawFinalUrl);
    const existingHasPermanentUrl = Boolean(existingSession?.url && GEMINI_THREAD_URL_RE.test(existingSession.url));
    const finalUrl = hasPermanentThreadUrl
      ? rawFinalUrl
      : existingHasPermanentUrl && !newChat && !temporary
        ? existingSession.url
        : rawFinalUrl;
    const urlPending = !GEMINI_THREAD_URL_RE.test(finalUrl);
    const minResponses = effectiveMinResponses;
    const isPending = runRes.status === "submitted" || runRes.status === "timeout" || runRes.status === "deep_research_started";
    const shouldSaveSession = Boolean(
      sessionKey &&
        !temporary &&
        runRes.status !== "submit_failed" &&
        runRes.status !== "rate_limited" &&
        (hasPermanentThreadUrl || existingHasPermanentUrl || isPending)
    );
    if (!shouldSaveSession && sessionKey && !temporary && !existingSession) {
      await deleteSession(sessionKey).catch(() => {});
    }
    const savedSession = shouldSaveSession
      ? await upsertSession(sessionKey, {
            surface: "gemini-web",
            url: finalUrl,
            urlPending,
            targetId,
            mode,
            model: effectiveModel,
            thinking: mode === "task" ? null : thinking,
            tool,
            turns: (existingSession?.turns || 0) + 1,
            lastRespCount: Math.max(Number(beforeCount) || 0, Number(runRes.responseCount) || 0),
            expectedMinResponses: minResponses,
            lastPromptHash: promptHash,
            lastPromptPreview: prompt.slice(0, 160),
            lastResponsePreview: (runRes.responseText || "").slice(0, 280),
            updatedBy: agent,
          })
        : null;

    if (savedSession) {
      savedSession.key = savedSession.key || sessionKey;
    }
    const waitCommand = isPending
      ? buildWaitCommandHint({ sessionKey: temporary ? null : sessionKey, url: finalUrl, minResponses })
      : null;
    const orchestrationMode = resolveOrchestrationMode();
    const pendingNote =
      isPending && waitCommand
        ? buildPendingWaitInstruction({ waitCommand, outPlaceholder: "<result.md>", prefix: runRes.note || "", mode: orchestrationMode })
        : runRes.note || null;
    const fullText = runRes.responseText ?? "";
    const spill = !_skipAutoSpill
      ? await maybeAutoSpillOutput({ text: fullText, sessionKey: temporary ? null : sessionKey })
      : { savedOutFile: null, autoSavedOutFile: false, responsePreview: "", responseTruncated: false };

    return {
      ok:
        runRes.status === "completed" ||
        runRes.status === "submitted" ||
        runRes.status === "deep_research_plan_ready" ||
        runRes.status === "deep_research_started",
      status: runRes.status,
      temporary: Boolean(temporary),
      temporaryToggle: tempRes,
      sessionKey: temporary ? null : sessionKey,
      targetId,
      url: finalUrl,
      continuing: isContinuing,
      beforeCount: Number(beforeCount) || 0,
      minResponses,
      waitCommand,
      ...(isPending ? { orchestrationMode } : {}),
      autoConfirmedDeepResearch,
      pacingWaitMs,
      resetWaitedMs,
      ...(activeTaskCount !== null ? { activeTaskCount } : {}),
      ...(activeDrCount !== null ? { activeDrCount } : {}),
      ...(activeHeavyCount !== null ? { activeHeavyCount } : {}),
      ...(concurrencyWarning ? { concurrencyWarning } : {}),
      modeSelection: modeRes,
      modelSelection: modelRes,
      toolSelection: toolRes,
      upload: uploadRes,
      responseChars: runRes.responseChars ?? fullText.length,
      ...(spill.savedOutFile
        ? {
            outFile: spill.savedOutFile,
            autoSavedOutFile: spill.autoSavedOutFile,
            responsePreview: spill.responsePreview,
            responseTruncated: spill.responseTruncated,
          }
        : { responseText: fullText }),
      subagents: runRes.subagents || { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null },
      generatedFiles: runRes.generatedFiles || [],
      downloadCommand:
        (runRes.generatedFiles || []).length > 0
          ? buildDownloadCommandHint({ sessionKey: temporary ? null : sessionKey, url: finalUrl })
          : null,
      confirmationCards: runRes.confirmationCards || [],
      confirmationSnippet: runRes.confirmationSnippet || null,
      autoApprovedCards: runRes.autoApprovedCards || [],
      rateLimitBanner: runRes.rateLimitBanner || null,
      rateLimitResetAt: runRes.rateLimitResetAt || null,
      rateLimitResetText: runRes.rateLimitResetText || null,
      retryAfterSec: runRes.retryAfterSec ?? null,
      pageErrorBanner: runRes.pageErrorBanner || null,
      note: pendingNote,
      savedSession: savedSession ? { key: savedSession.key, url: savedSession.url, turns: savedSession.turns } : null,
    };
  } finally {
    if ((!keepTabOpen || temporary) && targetId) {
      await withBridgeLock("chrome-bridge", { surface: "gemini-web", action: "close-tab" }, async () => {
        if (isWorker) await cdp.closeWorkerTab(targetId);
        else await cdp.closeTab(targetId);
      }).catch(() => {});
    }
    try {
      await releaseHeavySlot?.();
    } finally {
      await cdp.release();
    }
  }
}

/**
 * Click the "开始研究 / Start research" button on a Deep Research plan page and wait for the report.
 */
export async function confirmDeepResearchPlan({ sessionKey, conversationUrl, wait = true, timeoutMs = 420000, deadlineAtMs = null }) {
  const existing = sessionKey ? await getSession(sessionKey) : null;
  const url = conversationUrl || existing?.url;
  if (!url) throw new BridgeError("INVALID_ARGUMENT", "Provide conversationUrl or a saved sessionKey");
  const tabKey = sessionKey ? `gemini:${sessionKey}` : null;

  const cdp = await CdpClient.acquire();
  try {
    let sessionId = null;
    const clicked = await withBridgeLock("chrome-bridge", { surface: "gemini-web", action: "confirm-deep-research" }, async () => {
      const worker = await cdp.openWorkerTab(url, {
        tabKey,
        reuseIfUrlStartsWith: url.split("?")[0],
      });
      sessionId = worker.sessionId;
      if (!worker.alreadyThere) {
        await waitForGeminiHydrated(cdp, sessionId, 45000);
        if (GEMINI_THREAD_URL_RE.test(url)) {
          await cdp
            .waitForCondition(
              sessionId,
              `(() => {
                if (document.querySelectorAll(${JSON.stringify(TURN_HISTORY_SELECTOR)}).length > 0) return true;
                return [...document.querySelectorAll('button')].some((b) => {
                  const r = b.getBoundingClientRect();
                  return r.width > 0 && r.height > 0 && /开始研究|Start research/i.test((b.textContent || '').trim());
                });
              })()`,
              { timeoutMs: 12000, pollMs: 400, label: "Gemini Deep Research plan mount" }
            )
            .catch(() => {});
          await sleep(500);
        }
      }
      await cdp.assertNoRecaptchaOrBlock(sessionId);

      return clickDeepResearchStartButton(cdp, sessionId);
    });
    if (!clicked?.ok && !clicked?.alreadyStarted) {
      return { ok: false, status: "button_not_found", url, reason: clicked?.reason };
    }
    const wasAlreadyStarted = Boolean(!clicked?.ok && clicked?.alreadyStarted);
    const finalUrl = clicked.url || url;
    const beforeRespCount = Number(clicked.beforeRespCount) || 0;
    const minResponses = wasAlreadyStarted ? Math.max(1, beforeRespCount) : Math.max(2, beforeRespCount + 1);
    const waitCommand = buildWaitCommandHint({ sessionKey, url: finalUrl, minResponses });
    if (sessionKey) {
      await upsertSession(sessionKey, {
        surface: "gemini-web",
        url: finalUrl,
        lastRespCount: beforeRespCount,
        expectedMinResponses: minResponses,
      });
    }
    if (!wait) {
      const orchestrationMode = resolveOrchestrationMode();
      return {
        ok: true,
        status: wasAlreadyStarted ? "already_started" : "started",
        url: finalUrl,
        beforeRespCount,
        minResponses,
        waitCommand,
        orchestrationMode,
        note: buildPendingWaitInstruction({
          waitCommand,
          outPlaceholder: "<report.md>",
          prefix: wasAlreadyStarted ? "Deep Research was already running." : "Deep Research started.",
          mode: orchestrationMode,
        }),
      };
    }
    const remainingDrWaitMs = computeRemainingWaitMs(timeoutMs, deadlineAtMs);
    if (wait && deadlineAtMs && remainingDrWaitMs <= 0) {
      const orchestrationMode = resolveOrchestrationMode();
      return {
        ok: true,
        status: "started",
        url: finalUrl,
        beforeRespCount,
        minResponses,
        waitCommand,
        orchestrationMode,
        note: buildPendingWaitInstruction({
          waitCommand,
          outPlaceholder: "<report.md>",
          prefix: "Deep Research started (MCP sync wait budget exhausted before polling).",
          mode: orchestrationMode,
        }),
      };
    }
    const deadline = Date.now() + (remainingDrWaitMs > 0 ? remainingDrWaitMs : timeoutMs);
    let drIdleRlTicks = 0;
    while (Date.now() < deadline) {
      await sleep(5000);
      await cdp.assertNoRecaptchaOrBlock(sessionId);
      const snap = await cdp.evalJs(
        sessionId,
        `(() => {
          const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const stop = ${findStopButtonJsExpr()};
          const resps = ${queryModelResponsesJsExpr()};
          const latest = resps[resps.length - 1];
          const turnStatus = latest?.getAttribute?.('data-turn-status') || null;
          const mc = (${extractResponseTextJsFn()})(latest);
          const rateLimitBanner = ${findRateLimitBannerJsExpr()};
          const exportBtn = [...document.querySelectorAll('button')].some((b) => vis(b) && /导出|Export/i.test((b.textContent || b.getAttribute('aria-label') || '')));
          return { stopVisible: !!stop, turnStatus, rateLimitBanner, exportBtn, mcLen: mc.length, mc, url: location.href };
        })()`
      );
      const isGenerating = Boolean(snap?.stopVisible || (snap?.turnStatus && snap.turnStatus !== "settled"));
      const rlHit = Boolean(snap?.rateLimitBanner && !isGenerating && (snap?.mcLen || 0) === 0);
      drIdleRlTicks = rlHit ? drIdleRlTicks + 1 : 0;
      if (rlHit && drIdleRlTicks >= 2) {
        return {
          ok: false,
          status: "rate_limited",
          url: snap.url,
          rateLimitBanner: snap.rateLimitBanner,
          note: `Gemini Web displayed a rate-limit or quota banner: ${snap.rateLimitBanner}`,
        };
      }
      if (!isGenerating && snap.mcLen > 500 && snap.exportBtn) {
        if (sessionKey) {
          await upsertSession(sessionKey, { url: snap.url, lastResponsePreview: snap.mc.slice(0, 280) });
        }
        return { ok: true, status: "completed", url: snap.url, responseChars: snap.mcLen, responseText: snap.mc };
      }
    }
    return { ok: false, status: "timeout", url, note: "Deep Research still running; re-poll later." };
  } finally {
    await cdp.release();
  }
}

/**
 * Read the latest response from an already-started Gemini conversation (for async/long-running tasks).
 * Extracts full confirmation card metadata and optionally clicks "允许/Allow" when autoApprove is enabled.
 */
export async function pollGeminiSession({
  sessionKey,
  conversationUrl,
  autoApprove = undefined,
  autoSpill = false,
  autoOutThresholdChars = undefined,
}) {
  const existing = sessionKey ? await getSession(sessionKey) : null;
  const url = conversationUrl || existing?.url;
  if (!url) throw new BridgeError("INVALID_ARGUMENT", "Provide conversationUrl or a saved sessionKey");
  const tabKey = sessionKey ? `gemini:${sessionKey}` : null;
  const shouldAutoApprove = resolveAutoApprove(autoApprove);

  const cdp = await CdpClient.acquire();
  try {
    const worker = await withBridgeLock("chrome-bridge", { surface: "gemini-web", action: "poll-attach" }, async () => {
      const hasPermanent = GEMINI_THREAD_URL_RE.test(url);
      return cdp.openWorkerTab(url, {
        tabKey,
        reuseIfUrlStartsWith: hasPermanent ? url.split("?")[0] : GEMINI_APP_URL,
      });
    });
    const { sessionId } = worker;
    if (!worker.alreadyThere) {
      await waitForGeminiHydrated(cdp, sessionId, 45000);
      if (/\/app\/[A-Za-z0-9_-]+/.test(url)) {
        await cdp
          .waitForCondition(
            sessionId,
            `document.querySelectorAll(${JSON.stringify(TURN_HISTORY_SELECTOR)}).length > 0`,
            { timeoutMs: 15000, pollMs: 400, label: "Gemini conversation history mount" }
          )
          .catch(() => {});
        await sleep(800);
      }
    }
    await cdp.assertNoRecaptchaOrBlock(sessionId);

    const readSnap = () =>
      cdp.evalJs(
        sessionId,
        `(() => {
          const stopBtn = ${findStopButtonJsExpr()};
          const rawCards = (${findConfirmationCardsJs()}).map(({ allowBtn, denyBtn, ...rest }) => rest);
          const resps = ${queryModelResponsesJsExpr()};
          const latest = resps[resps.length - 1];
          const hasDeepResearchPlanConfirm = (${findDeepResearchPlanButtonJsFn()})(latest);
          const turnStatus = latest?.getAttribute?.('data-turn-status') || null;
          const isTurnStreaming = Boolean(turnStatus && turnStatus !== 'settled');
          const bubbleMc = (${extractResponseTextJsFn()})(latest);
          const immersive = (${extractImmersiveReportJsFn()})(latest, bubbleMc);
          const mc = immersive.panelText || bubbleMc;
          const progressMeta = (${readProgressMetaJs()})(latest);
          const isDeepResearchActive =
            !${DEEP_RESEARCH_COMPLETED_RE}.test(bubbleMc) &&
            (${DEEP_RESEARCH_ACTIVE_RE}.test(bubbleMc) || ${DEEP_RESEARCH_ACTIVE_RE}.test(progressMeta.rawTail || ''));
          const rateLimitBanner = ${findRateLimitBannerJsExpr()};
          const pageErrorBanner = ${findPageErrorBannerJsExpr()};
          const subagents = (${findSubagentsJs()})(latest, Math.max(0, resps.length - 3));
          const generatedFiles = (${findGeneratedFilesJsFn()})(latest);
          return {
            url: location.href,
            title: document.title,
            respCount: resps.length,
            isStreaming: Boolean(stopBtn || isTurnStreaming),
            isDeepResearchActive,
            turnStatus,
            planStep: progressMeta.planStep,
            rawLen: progressMeta.rawLen,
            rawTail: progressMeta.rawTail,
            hasDeepResearchPlanConfirm,
            hasCollapsedReportCard: Boolean(immersive.hasOpenReportBtn && !immersive.panelText && bubbleMc.length < 1200),
            rateLimitBanner,
            pageErrorBanner,
            rawCards,
            subagents,
            generatedFiles,
            responseChars: mc.length,
            responseText: mc
          };
        })()`
      );

    let snap = await readSnap();
    if (snap && !snap.isStreaming && snap.hasCollapsedReportCard) {
      const opened = await openCollapsedImmersiveReport(cdp, sessionId);
      if (opened) {
        snap = await readSnap();
      }
    }
    if (sessionKey && snap?.url && GEMINI_THREAD_URL_RE.test(snap.url) && (!existing?.url || !GEMINI_THREAD_URL_RE.test(existing.url) || existing.urlPending)) {
      await upsertSession(sessionKey, { url: snap.url, urlPending: false }).catch(() => {});
    }
    let cards = hydrateCards(snap?.rawCards);
    const autoApprovedCards = [];

    if (shouldAutoApprove && cards.length > 0) {
      for (const card of cards.slice(0, 10)) {
        const clicked = await clickConfirmationButton(cdp, sessionId, {
          fpRaw: card.fpRaw,
          cardIndex: card.index,
          decision: "allow",
        });
        const record = {
          ...stripInternalCardFields(card),
          decision: "allow",
          clicked,
          approvedAt: new Date().toISOString(),
        };
        await appendApprovalLog({ mode: "auto-poll", url: snap.url, sessionKey: sessionKey || null, ...record });
        if (clicked) autoApprovedCards.push(record);
      }
      if (autoApprovedCards.length > 0) {
        await sleep(1200);
        snap = await readSnap();
        cards = hydrateCards(snap?.rawCards);
      }
    }

    const { rawCards: _ignore, rawLen, rawTail, ...restSnap } = snap;
    const publicCards = cards.map(stripInternalCardFields);
    const subSig = (snap.subagents?.rows || []).map((r) => `${r.done ? 1 : 0}:${r.text}`).join(";");
    const activityHash = hashFingerprint(
      `${snap.respCount}|${snap.turnStatus || ""}|${snap.planStep || ""}|${snap.responseChars}|${rawLen || 0}|${rawTail || ""}|${snap.subagents?.running ? 1 : 0}|${subSig}`
    );
    const activitySnippet = snap.responseChars === 0 && rawTail ? String(rawTail).slice(-180) : null;
    const spill = autoSpill
      ? await maybeAutoSpillOutput({ text: restSnap.responseText || "", sessionKey, autoOutThresholdChars })
      : { savedOutFile: null, autoSavedOutFile: false, responsePreview: "", responseTruncated: false };
    const { responseText: fullResponseText, ...snapWithoutText } = restSnap;
    const rateLimitReset = snap.rateLimitBanner ? parseRateLimitResetTime(snap.rateLimitBanner) : null;
    // NOTE: pollGeminiSession is read-only and may inspect an unrefreshed historical tab whose old
    // HH:MM banner already expired hours ago; never write shared global cooldown from passive polls.
    const generatedFiles = Array.isArray(snap.generatedFiles) ? snap.generatedFiles : [];
    return {
      ok: true,
      ...snapWithoutText,
      ...(spill.savedOutFile
        ? {
            outFile: spill.savedOutFile,
            autoSavedOutFile: spill.autoSavedOutFile,
            responsePreview: spill.responsePreview,
            responseTruncated: spill.responseTruncated,
          }
        : { responseText: fullResponseText }),
      generatedFiles,
      downloadCommand:
        generatedFiles.length > 0 ? buildDownloadCommandHint({ sessionKey: sessionKey || null, url: snap.url }) : null,
      rateLimitResetAt: rateLimitReset?.resetAtIso || null,
      rateLimitResetText: rateLimitReset?.resetTimeText || null,
      retryAfterSec: rateLimitReset ? Math.ceil(rateLimitReset.waitMs / 1000) : null,
      activityHash,
      activitySnippet,
      awaitingConfirmation: publicCards.length > 0,
      confirmationCards: publicCards,
      confirmationSnippet: publicCards[0]?.snippet || null,
      autoApprovedCards,
      resumedAfterApproval: autoApprovedCards.length > 0,
    };
  } finally {
    await cdp.release();
  }
}

async function writeTextAtomic(filePath, content) {
  const abs = path.resolve(filePath);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, content, "utf8");
  await fsp.rename(tmp, abs);
  return abs;
}

/**
 * Click the visible Retry / Regenerate button on an errored Gemini conversation to self-heal transient page errors.
 */
export async function retryGeminiGeneration({ sessionKey = null, conversationUrl = null } = {}) {
  const existing = sessionKey ? await getSession(sessionKey) : null;
  const url = conversationUrl || existing?.url;
  if (!url) throw new BridgeError("INVALID_ARGUMENT", "Provide conversationUrl or a saved sessionKey");
  const tabKey = sessionKey ? `gemini:${sessionKey}` : null;

  const cdp = await CdpClient.acquire();
  try {
    return await withBridgeLock("chrome-bridge", { surface: "gemini-web", action: "retry-generation" }, async () => {
      const worker = await cdp.openWorkerTab(url, {
        tabKey,
        reuseIfUrlStartsWith: url.split("?")[0],
      });
      const { sessionId } = worker;
      if (!worker.alreadyThere) {
        await waitForGeminiHydrated(cdp, sessionId, 30000).catch(() => {});
      }
      const clickRes = await cdp.evalJs(
        sessionId,
        `(() => {
          const vis = (el) => {
            if (!el || typeof el.getBoundingClientRect !== 'function') return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const isEnabled = (el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
          const cleanLabel = (el) => {
            const clone = el.cloneNode(true);
            clone.querySelectorAll('mat-icon, .mat-icon, svg').forEach((n) => n.remove());
            return (clone.textContent || '').trim().replace(/\\s+/g, ' ');
          };
          const retryRe = /^(重试|再试一次|重新生成|重试此回复|Retry|Try again|Regenerate|Regenerate response)$/i;
          const btns = [...document.querySelectorAll('button, [role="button"]')].filter(
            (b) => vis(b) && isEnabled(b) && !b.closest('bard-sidenav, mat-sidenav, [role="navigation"], conversations-list')
          );
          const match = btns.find((b) => {
            const label = cleanLabel(b);
            const aria = (b.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ');
            return retryRe.test(label) || retryRe.test(aria);
          });
          if (!match) return { retried: false, reason: 'Retry button not visible', url: location.href };
          const label = cleanLabel(match) || (match.getAttribute('aria-label') || 'Retry').trim().replace(/\\s+/g, ' ');
          match.click();
          return { retried: true, label, url: location.href };
        })()`,
        { timeoutMs: 10000 }
      );
      if (clickRes?.retried) {
        await sleep(1200);
      }
      return { ok: true, ...clickRes };
    });
  } finally {
    await cdp.release();
  }
}

/**
 * Gently reload an active Gemini tab to recover from frontend SSE/DOM freezes without interrupting cloud Task execution.
 */
export async function reloadGeminiTab({ sessionKey = null, conversationUrl = null } = {}) {
  const existing = sessionKey ? await getSession(sessionKey) : null;
  const url = conversationUrl || existing?.url;
  if (!url) throw new BridgeError("INVALID_ARGUMENT", "Provide conversationUrl or a saved sessionKey");
  const tabKey = sessionKey ? `gemini:${sessionKey}` : null;

  const cdp = await CdpClient.acquire();
  try {
    return await withBridgeLock("chrome-bridge", { surface: "gemini-web", action: "reload-tab" }, async () => {
      const worker = await cdp.openWorkerTab(url, {
        tabKey,
        reuseIfUrlStartsWith: url.split("?")[0],
      });
      const { sessionId } = worker;
      await cdp.call("Page.reload", { ignoreCache: false }, sessionId);
      await waitForGeminiHydrated(cdp, sessionId, 45000).catch((err) => {
        if (err?.code === "BLOCKED_RECAPTCHA" || err?.code === "AUTH_EXPIRED") throw err;
      });
      await cdp.assertNoRecaptchaOrBlock(sessionId);
      if (/\/app\/[A-Za-z0-9_-]+/.test(url)) {
        await cdp
          .waitForCondition(
            sessionId,
            `document.querySelectorAll(${JSON.stringify(TURN_HISTORY_SELECTOR)}).length > 0`,
            { timeoutMs: 15000, pollMs: 400, label: "Gemini conversation reload mount" }
          )
          .catch(() => {});
        await sleep(800);
      }
      return { ok: true, reloaded: true, url };
    });
  } finally {
    await cdp.release();
  }
}

export function confirmCancelDeepResearchJsExpr() {
  return `(() => {
    const vis = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const dlgs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], mat-dialog-container, .cdk-overlay-pane')].filter(vis);
    const dlg = dlgs.find((d) => /要取消研究|取消这项研究|Cancel (?:this )?research/i.test(d.innerText || d.textContent || ''));
    if (!dlg) return { confirmed: false };
    const btn = [...dlg.querySelectorAll('button')].find((b) => {
      if (!vis(b) || b.disabled || b.getAttribute?.('aria-disabled') === 'true') return false;
      const t = (b.innerText || b.textContent || '').trim();
      return /^(?:是[，,]?\\s*取消|确认取消|取消研究|Yes,?\\s*cancel|Cancel research)$/i.test(t);
    });
    if (!btn) return { confirmed: false };
    const label = (btn.innerText || btn.textContent || '').trim();
    btn.click();
    return { confirmed: true, label };
  })()`;
}

/**
 * Click the visible Stop / 停止 button on an active Gemini conversation to pause a stalled generation safely.
 */
export async function stopGeminiGeneration({ sessionKey = null, conversationUrl = null, closeTab = false } = {}) {
  const existing = sessionKey ? await getSession(sessionKey) : null;
  const url = conversationUrl || existing?.url;
  if (!url) throw new BridgeError("INVALID_ARGUMENT", "Provide conversationUrl or a saved sessionKey");
  const tabKey = sessionKey ? `gemini:${sessionKey}` : null;

  const cdp = await CdpClient.acquire();
  try {
    return await withBridgeLock("chrome-bridge", { surface: "gemini-web", action: "stop-generation" }, async () => {
      const worker = await cdp.openWorkerTab(url, {
        tabKey,
        reuseIfUrlStartsWith: url.split("?")[0],
      });
      const { sessionId, targetId } = worker;
      if (!worker.alreadyThere) {
        await waitForGeminiHydrated(cdp, sessionId, 30000).catch(() => {});
      }
      const clickRes = await cdp.evalJs(
        sessionId,
        `(() => {
          const stopBtn = ${findStopButtonJsExpr({ includeResearchCardStop: true })};
          if (!stopBtn) return { stopped: false, reason: 'Stop button not visible', url: location.href };
          const target = stopBtn.closest?.('button') || stopBtn;
          const label = (target.getAttribute?.('aria-label') || target.textContent || '').trim();
          target.click();
          return { stopped: true, label: label || 'Stop', url: location.href };
        })()`,
        { timeoutMs: 10000 }
      );
      let confirmedCancelResearch = false;
      if (clickRes?.stopped) {
        // Deep Research pops a secondary "要取消研究吗？ / Cancel research?" confirmation modal after clicking Stop.
        await sleep(350);
        const cancelConfirm = await cdp.evalJs(sessionId, confirmCancelDeepResearchJsExpr(), { timeoutMs: 5000 }).catch(() => null);
        confirmedCancelResearch = Boolean(cancelConfirm?.confirmed);
        // Wait for the Stop button to finish tearing down so an immediate follow-up `gwb gemini` hits a clean composer
        await cdp
          .waitForCondition(
            sessionId,
            `!Boolean(${findStopButtonJsExpr({ includeResearchCardStop: true })})`,
            { timeoutMs: 8000, pollMs: 300, label: "Gemini Stop button teardown" }
          )
          .catch(() => {});
        await sleep(500);
      }
      let tabClosed = false;
      if (closeTab && targetId) {
        tabClosed = await cdp.closeWorkerTab(targetId).catch(() => false);
      }
      return {
        ok: true,
        ...clickRes,
        ...(confirmedCancelResearch ? { confirmedCancelResearch: true } : {}),
        ...(closeTab ? { tabClosed } : {}),
      };
    });
  } finally {
    await cdp.release();
  }
}

/**
 * Download generated file cards (<generated-file>, e.g. Task Mode .zip patches, reports, scripts)
 * directly from a Gemini Web conversation tab using per-tab CDP Page.setDownloadBehavior
 * (never alters the user's personal Chrome download folder or active tabs).
 */
export async function downloadGeminiArtifacts({
  sessionKey = null,
  conversationUrl = null,
  outDir = null,
  fileName = null,
  latestTurnOnly = false,
  timeoutMs = 180000,
} = {}) {
  const existing = sessionKey ? await getSession(sessionKey) : null;
  const url = conversationUrl || existing?.url;
  if (!url) throw new BridgeError("INVALID_ARGUMENT", "Provide conversationUrl or a saved sessionKey");
  const tabKey = sessionKey ? `gemini:${sessionKey}` : null;
  const resolvedOutDir = path.resolve(
    outDir || path.join(os.tmpdir(), "google-web-bridge-artifacts", safeSessionFilename(sessionKey || "gemini"))
  );
  await fsp.mkdir(resolvedOutDir, { recursive: true });

  const cdp = await CdpClient.acquire();
  try {
    const res = await withBridgeLock("chrome-bridge", { surface: "gemini-web", action: "download-artifacts" }, async () => {
      const worker = await cdp.openWorkerTab(url, {
        tabKey,
        reuseIfUrlStartsWith: url.split("?")[0],
      });
      const { sessionId } = worker;
      if (!worker.alreadyThere) {
        await waitForGeminiHydrated(cdp, sessionId, 45000);
        if (GEMINI_THREAD_URL_RE.test(url)) {
          await cdp
            .waitForCondition(
              sessionId,
              `document.querySelectorAll(${JSON.stringify(TURN_HISTORY_SELECTOR)}).length > 0`,
              { timeoutMs: 15000, pollMs: 400, label: "Gemini conversation history mount" }
            )
            .catch(() => {});
          await sleep(800);
        }
      }
      await cdp.assertNoRecaptchaOrBlock(sessionId);
      await cdp.evalJs(sessionId, dismissWellbeingDialogJsExpr(), { timeoutMs: 4000 }).catch(() => {});

      const availableFiles =
        (await cdp.evalJs(
          sessionId,
          `(() => {
            const resps = ${queryModelResponsesJsExpr()};
            const latest = resps[resps.length - 1];
            return (${findGeneratedFilesJsFn()})(latest);
          })()`,
          { timeoutMs: 10000 }
        )) || [];

      const needle = fileName ? String(fileName).trim().toLowerCase() : null;
      let targets = availableFiles;
      if (latestTurnOnly) {
        const hasTurnBoundaries = targets.some((f) => f.hasTurnAncestor !== false);
        targets = hasTurnBoundaries ? targets.filter((f) => f.inLatestTurn) : targets;
      }
      if (needle) {
        targets = targets.filter((f) => {
          const hay = `${f.name || ""} ${f.fileType || ""} ${f.downloadAria || ""}`.toLowerCase();
          return hay.includes(needle);
        });
      }

      const downloaded = [];
      const errors = [];
      const avoidNames = new Set();
      for (const item of targets) {
        try {
          const dl = await cdp.capturePageDownload(
            sessionId,
            resolvedOutDir,
            async () => {
              const clicked = await cdp.evalJs(
                sessionId,
                `(() => {
                  ${dismissWellbeingDialogJsExpr()};
                  const resps = ${queryModelResponsesJsExpr()};
                  const latest = resps[resps.length - 1];
                  const cards = (${findGeneratedFilesJsFn()})(latest);
                  const vis = (el) => {
                    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                  };
                  const seen = new Set();
                  const roots = [];
                  for (const el of document.querySelectorAll('generated-file')) {
                    if (vis(el) && !seen.has(el)) { seen.add(el); roots.push(el); }
                  }
                  if (roots.length === 0) {
                    for (const btn of document.querySelectorAll('gem-icon-button.download-icon-button button, button[aria-label^="下载“"], button[aria-label^="Download "]')) {
                      if (!vis(btn)) continue;
                      const container = btn.closest('generated-file, .attachment-container, .chip-lr') || btn.parentElement;
                      if (container && !seen.has(container)) { seen.add(container); roots.push(container); }
                    }
                  }
                  const wantAria = ${JSON.stringify(item.downloadAria || null)};
                  const wantName = ${JSON.stringify(item.name || null)};
                  const wantLatest = ${JSON.stringify(Boolean(item.inLatestTurn))};
                  let matchCard = cards.find((c, i) => i === ${Number(item.index)} && (!wantName || c.name === wantName));
                  if (!matchCard) {
                    matchCard =
                      cards.find((c) => c.inLatestTurn === wantLatest && ((wantAria && c.downloadAria === wantAria) || (wantName && c.name === wantName))) ||
                      cards.find((c) => (wantAria && c.downloadAria === wantAria) || (wantName && c.name === wantName)) ||
                      null;
                  }
                  const root = matchCard ? roots[matchCard.index] : roots[${Number(item.index)}];
                  if (!root) return { ok: false, reason: 'card index out of range' };
                  const dlBtn =
                    root.querySelector('gem-icon-button.download-icon-button button') ||
                    [...root.querySelectorAll('button')].find((b) => vis(b) && /下载|download/i.test(b.getAttribute('aria-label') || b.textContent || ''));
                  if (!dlBtn) return { ok: false, reason: 'download button not found' };
                  dlBtn.scrollIntoView({ block: 'center', behavior: 'instant' });
                  dlBtn.click();
                  return { ok: true, aria: dlBtn.getAttribute('aria-label') || '' };
                })()`,
                { timeoutMs: 10000 }
              );
              if (!clicked?.ok) {
                throw new BridgeError("ARTIFACT_CLICK_FAILED", clicked?.reason || `Failed to click download button for ${item.name}`);
              }
            },
            { timeoutMs, avoidNames }
          );
          downloaded.push({
            index: item.index,
            name: item.name,
            fileType: item.fileType,
            ...dl,
          });
          await sleep(500);
        } catch (err) {
          errors.push({
            index: item.index,
            name: item.name,
            error: err?.message || String(err),
          });
        }
      }

      return {
        ok: downloaded.length > 0 && errors.length === 0,
        partialOk: downloaded.length > 0 && errors.length > 0,
        sessionKey: sessionKey || null,
        url: (await cdp.evalJs(sessionId, "location.href", { timeoutMs: 4000 }).catch(() => null)) || url,
        outDir: resolvedOutDir,
        matchedCount: targets.length,
        downloadedCount: downloaded.length,
        downloaded,
        errors,
        availableFiles,
      };
    });

    if (sessionKey && res.downloaded.length > 0) {
      await upsertSession(sessionKey, {
        artifacts: res.downloaded.map((d) => d.path),
      }).catch(() => {});
    }
    return res;
  } finally {
    await cdp.release();
  }
}

/**
 * Zero-LLM-token background waiter for an in-flight Gemini Web conversation (Task / Deep Research / Chat).
 * Uses adaptive local polling (4s -> 15s, resetting to 4s on activity), never holds the bridge lock while sleeping,
 * auto-approves confirmation cards within seconds (with retry/cooldown caps), tracks live planStep/activityHash
 * to detect true stalls (optionally clicking Stop to auto-pause stalled turns), fails fast on page errors / auth expiry /
 * rate limits / CAPTCHAs, auto-spills huge outputs to disk to protect AI context tokens, and emits one final JSON summary
 * on exit so background-task-aware agents (e.g. Antigravity run_command) wake up automatically.
 */
export async function waitForGeminiSession({
  sessionKey = null,
  conversationUrl = null,
  minResponses = undefined,
  timeoutMs = 3600000,
  pollMs = 4000,
  maxPollMs = 15000,
  stallTimeoutMs = 900000,
  taskZeroCharStallMs = 9 * 60 * 1000,
  drHardStallMs = 45 * 60 * 1000,
  drEmptyStallMs = 20 * 60 * 1000,
  drChartStallMs = 25 * 60 * 1000,
  stallReloadMs = undefined,
  stallRecheckMs = 60000,
  maxStallReloadRetries = undefined,
  autoStopOnStall = true,
  maxPageErrorRetries = 1,
  maxConsecutiveErrors = 5,
  stableTicksRequired = 3,
  autoApprove = undefined,
  autoConfirmDeepResearch = false,
  maxAutoApprovals = 30,
  outFile = null,
  downloadDir = null,
  autoOutThresholdChars = 12000,
  previewChars = 2000,
  notify = false,
  closeTabOnComplete = true,
  signal = null,
  onProgress = null,
  deps = {},
} = {}) {
  const pollFn = deps.pollFn || pollGeminiSession;
  const confirmFn = deps.confirmFn || confirmGeminiTaskCard;
  const confirmDrFn = deps.confirmDrFn || (!deps.pollFn ? confirmDeepResearchPlan : null);
  const stopFn = deps.stopFn || (!deps.pollFn ? stopGeminiGeneration : null);
  const retryFn = deps.retryFn || (!deps.pollFn ? retryGeminiGeneration : null);
  const reloadFn = deps.reloadFn || (!deps.pollFn ? reloadGeminiTab : null);
  const downloadFn = deps.downloadFn || (!deps.pollFn ? downloadGeminiArtifacts : null);
  const closeTabFn =
    deps.closeTabFn ||
    (!deps.pollFn && !deps.skipPersist && sessionKey
      ? async () => {
          const c = holdCdp && !holdCdp.closed ? holdCdp : await CdpClient.acquire().catch(() => null);
          if (!c) return false;
          try {
            return await c.closeWorkerTabByKey(`gemini:${sessionKey}`).catch(() => false);
          } finally {
            if (c !== holdCdp) await c.release().catch(() => {});
          }
        }
      : null);
  const restartDaemonFn =
    deps.restartDaemonFn ||
    (!deps.pollFn && !deps.skipPersist
      ? async () => {
          // Never tear down a healthy daemon with a live Chrome 144+ upstream WS or active sibling tasks;
          // doing so re-triggers Chrome's "Allow remote debugging?" modal popup and steals focus.
          const st = await getDaemonStatus().catch(() => null);
          if (st?.running && (st?.upstreamConnected || Number(st?.clientCount || 0) > 1 || (await hasActiveTabLeases()))) {
            return;
          }
          await stopDaemon().catch(() => {});
          await ensureDaemonRunning({ autoUpgrade: false }).catch(() => {});
        }
      : null);
  const sleepFn = deps.sleepFn || sleep;
  const nowFn = deps.nowFn || Date.now;
  const notifyFn = deps.notifyFn || sendDesktopNotification;
  const shouldAutoApprove = resolveAutoApprove(autoApprove);
  let resolvedMinResp = minResponses;
  if ((resolvedMinResp === undefined || resolvedMinResp === null) && sessionKey && !deps.pollFn) {
    const saved = await getSession(sessionKey).catch(() => null);
    if (saved?.expectedMinResponses && Number(saved.expectedMinResponses) >= 1) {
      resolvedMinResp = Number(saved.expectedMinResponses);
    }
  }
  let minResp = Math.max(1, Number(resolvedMinResp) || 1);
  const stableTarget = Math.max(1, Number(stableTicksRequired) || 3);
  const maxErrs = Math.max(1, Number(maxConsecutiveErrors) || 5);
  const maxPageRetries = Math.max(0, Number(maxPageErrorRetries) ?? 1);
  const autoOutLimit = resolveAutoOutThreshold(autoOutThresholdChars);
  const startMs = nowFn();
  const deadline = startMs + Math.max(5000, Number(timeoutMs) || 3600000);
  const stallLimit = Number(stallTimeoutMs) || 0;
  const taskZeroCharLimit = taskZeroCharStallMs === 0 ? 0 : Math.max(0, Number(taskZeroCharStallMs) || 9 * 60 * 1000);
  const drHardLimit = drHardStallMs === 0 ? 0 : Math.max(0, Number(drHardStallMs) || 45 * 60 * 1000);
  const drEmptyLimit = drEmptyStallMs === 0 ? 0 : Math.max(0, Number(drEmptyStallMs) || 20 * 60 * 1000);
  const drChartLimit = drChartStallMs === 0 ? 0 : Math.max(0, Number(drChartStallMs) || 25 * 60 * 1000);
  const earlyReloadLimit =
    stallReloadMs !== undefined && stallReloadMs !== null
      ? Math.max(0, Number(stallReloadMs) || 0)
      : stallLimit >= 300000
        ? 240000
        : 0;
  const maxStallReloads =
    maxStallReloadRetries !== undefined && maxStallReloadRetries !== null
      ? Math.max(0, Number(maxStallReloadRetries))
      : earlyReloadLimit > 0
        ? 2
        : 1;
  const stallRecheck = stallLimit > 0 ? Math.min(stallLimit, Math.max(50, Number(stallRecheckMs) || 60000)) : 0;
  const minInterval = Math.max(50, Number(pollMs) || 4000);
  const maxInterval = Math.max(minInterval, Number(maxPollMs) || 15000);

  let holdCdp = null;
  const prevPersist = process.env.GWB_PERSIST_CDP;
  if (!deps.pollFn && !deps.skipPersist) {
    process.env.GWB_PERSIST_CDP = "1";
    holdCdp = await CdpClient.acquire().catch(() => null);
  }

  const autoApprovedCards = [];
  const attemptCountByFp = new Map();
  const lastClickAtByFp = new Map();
  let lastActivityAt = startMs;
  let lastActivityHash = null;
  let lastStructuralSig = null;
  let lastProgressSig = null;
  let autoConfirmedDr = false;
  let lastText = "";
  let lastLen = -1;
  let stableTicks = 0;
  let currentInterval = minInterval;
  let subagentDispatchDoneSince = null;
  let consecutiveErrors = 0;
  let pageErrorRetries = 0;
  let stallReloadAttempts = 0;
  let stallReloadedAt = null;
  let lastEarlyReloadAt = null;
  let ignoreNextActivityChange = false;
  let daemonRestartAttempted = false;
  let pollCount = 0;
  let lastSnap = null;
  let sawStreaming = false;
  let baselineRespHash = null;
  let idleRateLimitTicks = 0;

  const finalize = async (status, extra = {}) => {
    const elapsedMs = Math.max(0, nowFn() - startMs);
    const fullText = extra.responseText ?? lastSnap?.responseText ?? lastText ?? "";
    const url = extra.url ?? lastSnap?.url ?? conversationUrl ?? null;
    const spill = await maybeAutoSpillOutput({
      text: fullText,
      outFile,
      autoOutThresholdChars: autoOutLimit,
      sessionKey,
      autoOutDir: deps.autoOutDir || null,
      previewChars,
      nowFn,
    });
    const { savedOutFile, autoSavedOutFile, responsePreview, responseTruncated: truncated } = spill;
    let generatedFiles = Array.isArray(lastSnap?.generatedFiles) ? lastSnap.generatedFiles : [];
    let hasLatestTurnFiles = generatedFiles.some((f) => f.inLatestTurn || f.hasTurnAncestor === false);
    // Generated file cards can finish mounting 1-2s after the final text token settles; re-poll once if text mentions artifacts.
    if (
      status === "completed" &&
      downloadDir &&
      !hasLatestTurnFiles &&
      !deps.pollFn &&
      /\.(?:zip|docx|pdf|csv|xlsx|json|tar\.gz)\b/i.test(fullText)
    ) {
      await sleepAbortable(2000, signal, sleepFn);
      const freshSnap = await pollFn({ sessionKey, conversationUrl: url, autoApprove: false }).catch(() => null);
      if (freshSnap && Array.isArray(freshSnap.generatedFiles) && freshSnap.generatedFiles.length > 0) {
        lastSnap = freshSnap;
        generatedFiles = freshSnap.generatedFiles;
        hasLatestTurnFiles = generatedFiles.some((f) => f.inLatestTurn || f.hasTurnAncestor === false);
      }
    }
    const sandboxSyncErrorDetected = SANDBOX_FILE_SYNC_ERROR_RE.test(fullText);
    if (status === "completed" && isSandboxFileSyncErrorResponse(fullText, { hasGeneratedFiles: hasLatestTurnFiles })) {
      status = "sandbox_file_sync_error";
      extra = {
        ...extra,
        requiresUserAction: false,
        note: extra.note || "Gemini Task cloud sandbox returned a File sync error and produced no artifact.",
      };
    }
    const exitCode = waitStatusExitCode(status);
    const ok = exitCode === 0;
    const rlBanner = extra.rateLimitBanner || lastSnap?.rateLimitBanner || null;
    const rlReset = rlBanner ? parseRateLimitResetTime(rlBanner, new Date(nowFn())) : null;
    let downloadedFiles = [];
    let downloadError = null;
    if (status === "completed" && downloadDir && hasLatestTurnFiles && typeof downloadFn === "function") {
      try {
        const dlRes = await downloadFn({
          sessionKey,
          conversationUrl: url,
          outDir: downloadDir,
          latestTurnOnly: true,
        });
        downloadedFiles = Array.isArray(dlRes?.downloaded) ? dlRes.downloaded : [];
        if (Array.isArray(dlRes?.errors) && dlRes.errors.length > 0) {
          downloadError = dlRes.errors.map((e) => `${e.name}: ${e.error}`).join("; ");
        }
      } catch (err) {
        downloadError = err?.message || String(err);
      }
    }
    let tabClosed = false;
    if (
      closeTabOnComplete &&
      status === "completed" &&
      !downloadError &&
      typeof closeTabFn === "function"
    ) {
      tabClosed = Boolean(await closeTabFn().catch(() => false));
    }
    const recovery = buildRecoveryGuide(status, {
      sessionKey,
      url,
      minResponses: minResp,
      autoStopped: Boolean(extra.autoStopped),
      planStep: lastSnap?.planStep || null,
      pageErrorRetries,
      stallReloadAttempts,
      subagentsStalled: Boolean(extra.subagentsStalled),
      resetTimeText: rlReset?.resetTimeText || null,
      resetAtIso: rlReset?.resetAtIso || null,
    });
    // Quiet-by-default notification policy: only notify when work is ready (completed/plan_ready)
    // OR when all silent retries are exhausted and user intervention is genuinely required (actionRequired=true).
    const shouldNotify = Boolean(notify) && (ok || Boolean(recovery?.actionRequired));
    let notification = null;
    if (shouldNotify) {
      const label = sessionKey || lastSnap?.title || "Gemini session";
      const body =
        status === "completed"
          ? `${label} finished (${fullText.length} chars, ${Math.round(elapsedMs / 1000)}s).`
          : status === "deep_research_plan_ready"
            ? `${label}: Deep Research plan ready to confirm.`
            : status === "stalled"
              ? `${label}: stalled${extra.autoStopped ? " (auto-paused via Stop)" : ""} after ${Math.round(elapsedMs / 1000)}s — please inspect and choose next step.`
              : status === "auth_expired"
                ? `${label}: Google login expired — please sign in inside Chrome.`
                : status === "blocked_recaptcha"
                  ? `${label}: CAPTCHA/security check — please solve in Chrome.`
                  : status === "page_error"
                    ? `${label}: Gemini page error persisted${pageErrorRetries > 0 ? ` after ${pageErrorRetries} retry` : ""} (${extra.pageErrorBanner || "error banner"}).`
                    : status === "browser_disconnected"
                      ? `${label}: lost Chrome connection after ${maxErrs} silent retries — please check Chrome & re-attach.`
                      : status === "awaiting_confirmation"
                        ? `${label}: confirmation card needs attention${extra.confirmationCards?.[0]?.snippet ? ` (${extra.confirmationCards[0].snippet.slice(0, 60)})` : ""}.`
                        : `${label}: ${status} (${Math.round(elapsedMs / 1000)}s).`;
      notification = await notifyFn({ title: `gwb: ${status}`, body });
    }
    return {
      ok,
      status,
      exitCode,
      actionRequired: Boolean(recovery?.actionRequired),
      sessionKey: sessionKey || null,
      url,
      title: lastSnap?.title || null,
      elapsedMs,
      elapsedSec: Math.round(elapsedMs / 1000),
      pollCount,
      respCount: lastSnap?.respCount || 0,
      planStep: lastSnap?.planStep || null,
      activitySnippet: lastSnap?.activitySnippet || null,
      responseChars: fullText.length,
      ...(savedOutFile
        ? { outFile: savedOutFile, autoSavedOutFile, responsePreview, responseTruncated: truncated }
        : { responseText: fullText }),
      subagents: lastSnap?.subagents || { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null },
      generatedFiles,
      downloadedFiles,
      ...(downloadError ? { downloadError } : {}),
      downloadCommand:
        generatedFiles.length > 0 ? buildDownloadCommandHint({ sessionKey: sessionKey || null, url }) : null,
      confirmationCards: extra.confirmationCards || [],
      confirmationSnippet: extra.confirmationCards?.[0]?.snippet || null,
      autoApprovedCards,
      autoStopped: Boolean(extra.autoStopped),
      ...(tabClosed ? { tabClosed: true } : {}),
      ...(sandboxSyncErrorDetected ? { sandboxFileSyncError: true } : {}),
      ...(extra.drStuck ? { drStuck: true, drChartPhase: Boolean(extra.drChartPhase) } : {}),
      ...(extra.requiresUserAction !== undefined ? { requiresUserAction: Boolean(extra.requiresUserAction) } : {}),
      ...(extra.retryHint ? { retryHint: extra.retryHint } : {}),
      ...(extra.uiFlagHint ? { uiFlagHint: extra.uiFlagHint } : {}),
      pageErrorRetries,
      stallReloadAttempts,
      rateLimitBanner: rlBanner,
      rateLimitResetAt: rlReset?.resetAtIso || null,
      rateLimitResetText: rlReset?.resetTimeText || null,
      retryAfterSec: rlReset ? Math.ceil(rlReset.waitMs / 1000) : null,
      pageErrorBanner: extra.pageErrorBanner || lastSnap?.pageErrorBanner || null,
      errorCode: extra.errorCode || null,
      note: extra.note || null,
      recovery,
      notification,
    };
  };

  const makeAbortedResult = () => {
    const elapsedMs = Math.max(0, nowFn() - startMs);
    return {
      ok: true,
      status: "aborted",
      aborted: true,
      exitCode: 0,
      actionRequired: false,
      sessionKey: sessionKey || null,
      url: lastSnap?.url || conversationUrl || null,
      title: lastSnap?.title || null,
      elapsedMs,
      elapsedSec: Math.round(elapsedMs / 1000),
      pollCount,
      respCount: lastSnap?.respCount || 0,
      planStep: lastSnap?.planStep || null,
      responseChars: Number(lastSnap?.responseChars) || 0,
    };
  };

  try {
    while (nowFn() <= deadline) {
      if (signal?.aborted) return makeAbortedResult();
      pollCount++;
      let snap;
      try {
        snap = await pollFn({ sessionKey, conversationUrl, autoApprove: false });
        consecutiveErrors = 0;
      } catch (err) {
        if (signal?.aborted) return makeAbortedResult();
        if (err?.code === "INVALID_ARGUMENT") {
          throw err;
        }
        if (err?.code === "BLOCKED_RECAPTCHA") {
          return finalize("blocked_recaptcha", {
            errorCode: err.code,
            note: err.message || "Anti-bot / reCAPTCHA verification detected; paused immediately.",
          });
        }
        if (err?.code === "AUTH_EXPIRED") {
          return finalize("auth_expired", {
            errorCode: err.code,
            note: err.message || "Google sign-in session expired; please log in inside Chrome.",
          });
        }
        // Foreground Flow/FlowMusic/Notebook operations may briefly hold the bridge lock; never treat lock contention as a disconnect or kill daemon.
        if (err?.code === "LOCK_TIMEOUT") {
          await sleepAbortable(minInterval, signal, sleepFn);
          continue;
        }
        const transportDisconnect = isTransportDisconnectError(err);
        consecutiveErrors++;
        if (consecutiveErrors > maxErrs) {
          return finalize("browser_disconnected", {
            errorCode: err?.code || "CONNECTION_LOST",
            note: `Lost connection to Chrome after ${consecutiveErrors} consecutive attempts (${err?.message || String(err)}). Any cloud Gemini Task keeps running; check Chrome / run \`gwb doctor\` then re-attach.`,
          });
        }
        if (typeof onProgress === "function") {
          onProgress({
            elapsedSec: Math.round((nowFn() - startMs) / 1000),
            state: "reconnecting",
            attempt: consecutiveErrors,
            maxAttempts: maxErrs,
            error: err?.message || String(err),
          });
        }
        if (transportDisconnect && !daemonRestartAttempted && consecutiveErrors >= Math.ceil(maxErrs / 2) && typeof restartDaemonFn === "function") {
          daemonRestartAttempted = true;
          await restartDaemonFn().catch(() => {});
        }
        if (transportDisconnect && !deps.pollFn && !deps.skipPersist) {
          await holdCdp?.release?.().catch(() => {});
          await CdpClient.closeShared().catch(() => {});
          holdCdp = await CdpClient.acquire().catch(() => null);
        }
        await sleepAbortable(Math.min(maxInterval, minInterval * consecutiveErrors), signal, sleepFn);
        continue;
      }

      if (signal?.aborted) return makeAbortedResult();

      daemonRestartAttempted = false;
      lastSnap = snap;
      const now = nowFn();
      const subSigNow = (snap.subagents?.rows || []).map((r) => `${r.done ? 1 : 0}:${r.text}`).join(";");
      const structuralSig = `${snap.respCount || 0}|${snap.turnStatus || ""}|${snap.planStep || ""}|${Number(snap.responseChars) || 0}|${snap.subagents?.running ? 1 : 0}|${subSigNow}|${Array.isArray(snap.generatedFiles) ? snap.generatedFiles.length : 0}|${snap.hasDeepResearchPlanConfirm ? 1 : 0}|${snap.isDeepResearchActive ? 1 : 0}`;
      const actHash =
        snap.activityHash ||
        hashFingerprint(
          `${snap.respCount || 0}|${snap.turnStatus || ""}|${snap.planStep || ""}|${snap.responseChars || 0}|${snap.isStreaming ? 1 : 0}|${snap.subagents?.running ? 1 : 0}`
        );
      let activityChanged = false;
      if (ignoreNextActivityChange) {
        // Re-baseline cosmetic rawLen/rawTail after Page.reload(), BUT never swallow genuine
        // structural progress revealed by the reload (e.g. new respCount, responseChars, planStep,
        // or running subagents appearing after a background-tab SSE freeze).
        ignoreNextActivityChange = false;
        lastActivityHash = actHash;
        if (lastStructuralSig !== null && structuralSig !== lastStructuralSig) {
          activityChanged = true;
          lastActivityAt = now;
          lastEarlyReloadAt = null;
          if (stallReloadedAt !== null) {
            stallReloadedAt = null;
          }
        }
        lastStructuralSig = structuralSig;
      } else {
        activityChanged = lastActivityHash === null || actHash !== lastActivityHash;
        lastStructuralSig = structuralSig;
        if (activityChanged) {
          lastActivityHash = actHash;
          lastActivityAt = now;
          lastEarlyReloadAt = null;
          if (stallReloadedAt !== null) {
            stallReloadedAt = null;
          }
        }
      }

      const cards = Array.isArray(snap.confirmationCards) ? snap.confirmationCards : [];
      const subagents = snap.subagents || { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null };
      const progressSig = `${snap.isStreaming ? "stream" : "idle"}|r=${snap.respCount || 0}|p=${snap.planStep || ""}|c=${snap.responseChars || 0}|sub=${subagents.running ? "run" : subagents.latestIsDispatch ? "disp" : subagents.count}|cards=${cards.length}|app=${autoApprovedCards.length}`;
      if (typeof onProgress === "function" && progressSig !== lastProgressSig) {
        lastProgressSig = progressSig;
        onProgress({
          elapsedSec: Math.round((now - startMs) / 1000),
          state: cards.length > 0 ? "confirmation" : snap.isStreaming ? "streaming" : "idle",
          respCount: snap.respCount || 0,
          planStep: snap.planStep || null,
          responseChars: snap.responseChars || 0,
          subagentsRunning: Boolean(subagents.running),
          pendingCards: cards.length,
          autoApproved: autoApprovedCards.length,
          activitySnippet: snap.activitySnippet ? snap.activitySnippet.slice(-80) : null,
        });
      }

      if (cards.length > 0) {
        const stuck = cards.find((c) => (attemptCountByFp.get(c.fingerprint) || 0) >= 3);
        if (shouldAutoApprove && !stuck && autoApprovedCards.length < maxAutoApprovals) {
          let clickedAny = false;
          for (let i = 0; i < cards.length; i++) {
            if (autoApprovedCards.length >= maxAutoApprovals) break;
            const card = cards[i];
            const fp = card.fingerprint || `idx-${i}`;
            const lastAt = lastClickAtByFp.get(fp);
            if (lastAt !== undefined && now - lastAt < 15000) continue;
            const res = await confirmFn({
              sessionKey,
              conversationUrl: snap.url || conversationUrl,
              decision: "allow",
              cardIndex: typeof card.index === "number" ? card.index : i,
              wait: false,
            }).catch((e) => ({ ok: false, error: e?.message || String(e) }));
            attemptCountByFp.set(fp, (attemptCountByFp.get(fp) || 0) + 1);
            lastClickAtByFp.set(fp, nowFn());
            if (res?.ok) {
              autoApprovedCards.push({
                fingerprint: fp,
                snippet: card.snippet || null,
                approvedAt: new Date(nowFn()).toISOString(),
              });
              clickedAny = true;
            }
          }
          if (clickedAny) {
            lastActivityAt = nowFn();
            stableTicks = 0;
            currentInterval = minInterval;
          }
        } else {
          const reasonNote = !shouldAutoApprove
            ? "Paused on confirmation card because autoApprove is disabled. Call gemini_task_confirm or rerun without --no-auto-approve."
            : stuck
              ? `Confirmation card ${stuck.fingerprint} remained visible after 3 auto-approve attempts.`
              : `Reached maxAutoApprovals (${maxAutoApprovals}); pausing for manual inspection.`;
          return finalize("awaiting_confirmation", { confirmationCards: cards, note: reasonNote });
        }
        await sleepAbortable(Math.min(minInterval, 2000), signal, sleepFn);
        continue;
      }

      const isGenerating = Boolean(snap.isStreaming);
      const respLen = Number(snap.responseChars) || 0;
      const respText = String(snap.responseText || "");
      const drActive = Boolean(
        snap.isDeepResearchActive || isDeepResearchActiveText(respText) || isDeepResearchActiveText(snap.activitySnippet || "")
      );
      const curRespHash = hashFingerprint(`${respLen}:${respText.slice(0, 256)}:${respText.slice(-256)}`);
      if (baselineRespHash === null) {
        baselineRespHash = curRespHash;
      }
      if (isGenerating) {
        sawStreaming = true;
      }
      // Handle Gemini Web reusing the last <model-response> slot in-place after an interrupted/stuck subagent turn:
      // if we observed live streaming and then settled with materially new response text at minResp - 1, accept it.
      const inPlaceUpdated =
        minResp > 1 &&
        (snap.respCount || 0) === minResp - 1 &&
        sawStreaming &&
        !isGenerating &&
        !subagents.running &&
        !subagents.latestIsDispatch &&
        respLen > 0 &&
        curRespHash !== baselineRespHash;
      const hasNewResp = (snap.respCount || 0) >= minResp || inPlaceUpdated;

      // Never abort an actively running Task/Chat/Subagent dispatch when the bottom inline quota bar appears mid-run;
      // if live streaming or a Task planStep was already observed, require 2 consecutive idle 0-char polls.
      const rlCandidate = Boolean(
        snap.rateLimitBanner &&
        !isGenerating &&
        !subagents.running &&
        !subagents.latestIsDispatch &&
        (!hasNewResp || respLen === 0)
      );
      idleRateLimitTicks = rlCandidate ? idleRateLimitTicks + 1 : 0;
      if (rlCandidate && idleRateLimitTicks >= (sawStreaming || Boolean(snap.planStep) ? 2 : 1)) {
        const resetInfo = parseRateLimitResetTime(snap.rateLimitBanner, new Date(now));
        if (!deps.pollFn && resetInfo && resetInfo.resetAtMs > now) {
          const scope = isDeepResearchRateLimitBanner(snap.rateLimitBanner) ? "gemini-web-dr" : "gemini-web";
          await setSurfaceCooldown(scope, {
            resetAtMs: resetInfo.resetAtMs,
            resetTimeText: resetInfo.resetTimeText,
            banner: snap.rateLimitBanner,
            scope,
          }).catch(() => {});
        }
        return finalize("rate_limited", {
          rateLimitBanner: snap.rateLimitBanner,
          note: `Gemini Web displayed a rate-limit or quota banner: ${snap.rateLimitBanner}`,
        });
      }

      const effectiveModelRefusal =
        !snap.pageErrorBanner && hasNewResp && !isGenerating && !subagents.running && isModelRefusalResponse(respText)
          ? respText.trim()
          : null;
      if (effectiveModelRefusal && !isGenerating) {
        return finalize("refused_response", {
          requiresUserAction: false,
          retryHint: "Gemini returned a boilerplate refusal; try lowering thinking to 'medium', shortening/reframing the prompt, switching language (zh/en), or opening a fresh chat.",
          responseText: respText,
          note: `Gemini Web returned a boilerplate refusal: ${effectiveModelRefusal}`,
        });
      }

      const effectiveModelError =
        !snap.pageErrorBanner && hasNewResp && !isGenerating && !subagents.running && isModelErrorResponse(respText)
          ? respText.trim()
          : null;
      const effectivePageError = snap.pageErrorBanner || effectiveModelError;
      if (effectivePageError && !isGenerating) {
        if (pageErrorRetries < maxPageRetries && typeof retryFn === "function") {
          const retryRes = await retryFn({
            sessionKey,
            conversationUrl: snap.url || conversationUrl,
          }).catch(() => null);
          if (retryRes?.retried) {
            pageErrorRetries++;
            lastActivityAt = nowFn();
            stableTicks = 0;
            currentInterval = minInterval;
            if (typeof onProgress === "function") {
              onProgress({
                elapsedSec: Math.round((nowFn() - startMs) / 1000),
                state: "retrying_page_error",
                attempt: pageErrorRetries,
                maxAttempts: maxPageRetries,
                error: effectivePageError,
              });
            }
            await sleepAbortable(minInterval, signal, sleepFn);
            continue;
          }
        }
        const retryAdvice = effectiveModelError
          ? " Consider retrying in a fresh Task thread and/or splitting oversized >2MB / >100-file zip packs."
          : "";
        return finalize("page_error", {
          pageErrorBanner: effectivePageError,
          requiresUserAction: false,
          ...(effectiveModelError
            ? { uiFlagHint: "An orange flag icon (⚑) in Gemini's sidebar marks a failed/aborted turn — it does NOT require manual approval." }
            : {}),
          note:
            pageErrorRetries > 0
              ? `Gemini Web still returned an error after ${pageErrorRetries} automatic retry attempt(s): ${effectivePageError}.${retryAdvice}`
              : effectiveModelError
                ? `Gemini Web returned a standalone error response: ${effectiveModelError}.${retryAdvice}`
                : `Gemini Web displayed a system/network error banner: ${snap.pageErrorBanner}`,
        });
      }

      if (subagents.running) {
        subagentDispatchDoneSince = null;
        stableTicks = 0;
      } else if (drActive) {
        // Never falsely finalize or close a tab while Deep Research is still researching/charting
        // even if Gemini temporarily hides the Stop button after a reconnect/reload.
        subagentDispatchDoneSince = null;
        stableTicks = 0;
      } else if (hasNewResp && !isGenerating && subagents.latestIsDispatch) {
        if (subagentDispatchDoneSince === null) subagentDispatchDoneSince = now;
        if (now - subagentDispatchDoneSince < 120000) {
          stableTicks = 0;
        } else if (respLen > 0) {
          stableTicks++;
          if (stableTicks >= stableTarget) {
            return finalize(snap.hasDeepResearchPlanConfirm ? "deep_research_plan_ready" : "completed", {
              responseText: respText,
            });
          }
        }
      } else {
        subagentDispatchDoneSince = null;
        if (hasNewResp && !isGenerating && respLen > 0) {
          if (respLen === lastLen && respText === lastText) {
            stableTicks++;
          } else {
            stableTicks = 1;
            lastLen = respLen;
            lastText = respText;
          }
          if (stableTicks >= stableTarget) {
            if (snap.hasDeepResearchPlanConfirm && autoConfirmDeepResearch && !autoConfirmedDr && typeof confirmDrFn === "function") {
              const drRes = await confirmDrFn({
                sessionKey,
                conversationUrl: snap.url || conversationUrl,
                wait: false,
              }).catch(() => null);
              if (drRes?.ok) {
                autoConfirmedDr = true;
                minResp = Math.max(minResp, Number(drRes.minResponses) || (Number(snap.respCount) || 1) + 1);
                stableTicks = 0;
                lastActivityAt = nowFn();
                stallReloadedAt = null;
                lastEarlyReloadAt = null;
                currentInterval = minInterval;
                if (typeof onProgress === "function") {
                  onProgress({
                    elapsedSec: Math.round((nowFn() - startMs) / 1000),
                    state: "deep_research_auto_confirmed",
                    respCount: snap.respCount || 0,
                  });
                }
                await sleepAbortable(minInterval, signal, sleepFn);
                continue;
              }
            }
            return finalize(snap.hasDeepResearchPlanConfirm ? "deep_research_plan_ready" : "completed", {
              responseText: respText,
            });
          }
        } else {
          stableTicks = 0;
          if (hasNewResp) {
            lastLen = respLen;
            lastText = respText;
          }
        }
      }

      const subagentsRunning = Boolean(subagents?.running);
      const silentElapsedSinceReload = now - Math.max(lastActivityAt, lastEarlyReloadAt || 0);
      const effectiveEarlyReloadLimit =
        (drActive || subagentsRunning) && (stallReloadMs === undefined || stallReloadMs === null)
          ? Math.max(earlyReloadLimit, 600000)
          : earlyReloadLimit;
      const effectiveMaxEarlyReloads = drActive ? Math.max(maxStallReloads, 3) : maxStallReloads;

      const isStuckAtZeroChars =
        !drActive &&
        !subagentsRunning &&
        isGenerating &&
        respLen === 0 &&
        (!snap.planStep || /^(?:开始使用|Getting started)$/i.test(String(snap.planStep || "").trim()));
      const effectiveStallLimit =
        stallLimit > 0 && isStuckAtZeroChars && taskZeroCharLimit > 0
          ? Math.min(stallLimit, taskZeroCharLimit)
          : stallLimit;

      // Non-destructive early SSE refresh: recover background-tab DOM freezes (e.g. chars=0 while cloud finished)
      // in ~4 minutes for Chat/Task (or ~10 minutes for active Deep Research / running subagents) without arming auto-Stop.
      const shouldEarlyReload =
        effectiveEarlyReloadLimit > 0 &&
        stallReloadedAt === null &&
        typeof reloadFn === "function" &&
        isGenerating &&
        silentElapsedSinceReload >= effectiveEarlyReloadLimit &&
        stallReloadAttempts < effectiveMaxEarlyReloads &&
        (drActive || effectiveStallLimit <= 0 || now - lastActivityAt < effectiveStallLimit);

      if (shouldEarlyReload) {
        let reloadErr = null;
        const reloadRes = await reloadFn({
          sessionKey,
          conversationUrl: snap.url || conversationUrl,
        }).catch((e) => {
          reloadErr = e;
          return null;
        });
        if (reloadErr?.code === "BLOCKED_RECAPTCHA") {
          return finalize("blocked_recaptcha", {
            errorCode: reloadErr.code,
            note: reloadErr.message || "Anti-bot / reCAPTCHA verification detected after reload; paused immediately.",
          });
        }
        if (reloadErr?.code === "AUTH_EXPIRED") {
          return finalize("auth_expired", {
            errorCode: reloadErr.code,
            note: reloadErr.message || "Google sign-in session expired after reload; please log in inside Chrome.",
          });
        }
        if (reloadRes?.reloaded) {
          stallReloadAttempts++;
          lastEarlyReloadAt = nowFn();
          ignoreNextActivityChange = true;
          currentInterval = minInterval;
          if (typeof onProgress === "function") {
            onProgress({
              elapsedSec: Math.round((nowFn() - startMs) / 1000),
              state: "reloading_stalled_tab",
              attempt: stallReloadAttempts,
              maxAttempts: effectiveMaxEarlyReloads,
            });
          }
          await sleepAbortable(minInterval, signal, sleepFn);
          continue;
        }
      }

      const stallWaitExceeded =
        effectiveStallLimit > 0 &&
        !drActive &&
        (stallReloadedAt !== null
          ? now - stallReloadedAt >= stallRecheck
          : now - lastActivityAt >= effectiveStallLimit);

      const drInChartPhase = Boolean(
        drActive &&
          (isDeepResearchChartPhaseText(respText) ||
            isDeepResearchChartPhaseText(snap.activitySnippet || "") ||
            isDeepResearchChartPhaseText(snap.planStep || ""))
      );
      const drLooksEmpty = drActive && !drInChartPhase && respLen < 200;
      const baseDrLimit = drInChartPhase
        ? drChartLimit > 0 && drHardLimit > 0
          ? Math.min(drChartLimit, drHardLimit)
          : drChartLimit || drHardLimit
        : drHardLimit;
      const effectiveDrStallLimit =
        drLooksEmpty && drEmptyLimit > 0 && baseDrLimit > 0
          ? Math.min(baseDrLimit, drEmptyLimit)
          : baseDrLimit;
      const drHardStallExceeded = Boolean(
        drActive &&
          effectiveDrStallLimit > 0 &&
          stallReloadAttempts >= effectiveMaxEarlyReloads &&
          now - lastActivityAt >= effectiveDrStallLimit
      );

      if (drHardStallExceeded) {
        return finalize("stalled", {
          autoStopped: false,
          drStuck: true,
          drChartPhase: drInChartPhase,
          note: `Deep Research showed no progress for ${Math.round((now - lastActivityAt) / 1000)}s${drInChartPhase ? " during chart generation" : ""} even after ${stallReloadAttempts} silent tab reload(s). Auto-Stop was skipped to protect legitimate slow research; inspect the conversation and stop/restart if frozen.`,
        });
      }

      if (stallWaitExceeded) {
        if (stallReloadedAt === null && stallReloadAttempts < maxStallReloads && typeof reloadFn === "function") {
          let reloadErr = null;
          const reloadRes = await reloadFn({
            sessionKey,
            conversationUrl: snap.url || conversationUrl,
          }).catch((e) => {
            reloadErr = e;
            return null;
          });
          if (reloadErr?.code === "BLOCKED_RECAPTCHA") {
            return finalize("blocked_recaptcha", {
              errorCode: reloadErr.code,
              note: reloadErr.message || "Anti-bot / reCAPTCHA verification detected after reload; paused immediately.",
            });
          }
          if (reloadErr?.code === "AUTH_EXPIRED") {
            return finalize("auth_expired", {
              errorCode: reloadErr.code,
              note: reloadErr.message || "Google sign-in session expired after reload; please log in inside Chrome.",
            });
          }
          if (reloadRes?.reloaded) {
            stallReloadAttempts++;
            stallReloadedAt = nowFn();
            ignoreNextActivityChange = true;
            currentInterval = minInterval;
            if (typeof onProgress === "function") {
              onProgress({
                elapsedSec: Math.round((nowFn() - startMs) / 1000),
                state: "reloading_stalled_tab",
                attempt: stallReloadAttempts,
                maxAttempts: maxStallReloads,
              });
            }
            await sleepAbortable(minInterval, signal, sleepFn);
            continue;
          }
        }
        let autoStopped = false;
        if (autoStopOnStall && isGenerating && typeof stopFn === "function") {
          const stopRes = await stopFn({
            sessionKey,
            conversationUrl: snap.url || conversationUrl,
          }).catch(() => null);
          autoStopped = Boolean(stopRes?.stopped);
        }
        return finalize("stalled", {
          autoStopped,
          subagentsStalled: Boolean(subagents.running && !isGenerating),
          note: `No DOM progress detected for ${Math.round((now - lastActivityAt) / 1000)}s (planStep=${snap.planStep || "none"}, responseChars=${respLen})${stallReloadAttempts > 0 ? ` even after ${stallReloadAttempts} silent tab reload(s)` : ""}${autoStopped ? "; clicked Stop to pause the stalled turn" : ""}${subagents.running && !isGenerating ? "; cloud subagent row still marked running with no active Stop button" : ""}. Please inspect the conversation and choose how to proceed.`,
        });
      }

      if (now >= deadline) break;

      const nearDone = hasNewResp && !isGenerating && respLen > 0;
      const changed = activityChanged || nearDone || respLen !== lastLen;
      currentInterval = computeNextWaitMs(currentInterval, { changed, minMs: minInterval, maxMs: maxInterval });
      const remaining = deadline - nowFn();
      if (remaining <= 0) break;
      await sleepAbortable(Math.min(currentInterval, remaining), signal, sleepFn);
    }

    if (signal?.aborted) return makeAbortedResult();

    const resumeCmd = buildWaitCommandHint({ sessionKey, url: lastSnap?.url || conversationUrl, minResponses: minResp }) || "gwb gemini-wait";
    return finalize("timeout", {
      note: buildPendingWaitInstruction({
        waitCommand: resumeCmd,
        outPlaceholder: "<result.md>",
        prefix: `Still running after ${Math.round((nowFn() - startMs) / 1000)}s; session remains active on Gemini Web.`,
      }),
    });
  } finally {
    if (holdCdp) {
      await holdCdp.release().catch(() => {});
    }
    if (!deps.pollFn && !deps.skipPersist) {
      await CdpClient.closeShared().catch(() => {});
      if (prevPersist === undefined) delete process.env.GWB_PERSIST_CDP;
      else process.env.GWB_PERSIST_CDP = prevPersist;
    }
  }
}

const GLOBAL_BLOCKER_STATUSES = new Set(["auth_expired", "blocked_recaptcha", "browser_disconnected"]);

/**
 * Single-process multi-session zero-LLM-token background waiter.
 * Watches multiple Gemini Web sessions (Task / Deep Research / Chat) over one shared CDP connection:
 * - waitMode="all" (default): saves each completed output to disk silently and wakes the AI ONCE when all finish
 *   (or immediately if a session hits actionRequired and stopOnActionRequired is true).
 * - waitMode="any": wakes as soon as ANY session finishes (or hits actionRequired), leaving the other cloud sessions
 *   running untouched and returning remainingWaitCommand to resume watching the pending ones.
 */
export async function waitForGeminiSessions({
  sessionKeys = [],
  waitMode = "all",
  stopOnActionRequired = true,
  outDir = null,
  notify = false,
  staggerMs = 400,
  onProgress = null,
  deps = {},
  ...perSessionOpts
} = {}) {
  const keys = [...new Set((sessionKeys || []).map((k) => String(k || "").trim()).filter(Boolean))];
  if (keys.length === 0) {
    throw new BridgeError("INVALID_ARGUMENT", "sessionKeys must contain at least one non-empty sessionKey");
  }
  const normalizedMode = String(waitMode || "all").toLowerCase();
  if (normalizedMode !== "all" && normalizedMode !== "any") {
    throw new BridgeError("INVALID_ARGUMENT", `waitMode must be "all" or "any" (got ${JSON.stringify(waitMode)})`);
  }

  const nowFn = deps.nowFn || Date.now;
  const notifyFn = deps.notifyFn || sendDesktopNotification;
  const startMs = nowFn();
  const resolvedOutDir = outDir ? path.resolve(outDir) : null;

  let holdCdp = null;
  const prevPersist = process.env.GWB_PERSIST_CDP;
  if (!deps.pollFn && !deps.skipPersist) {
    process.env.GWB_PERSIST_CDP = "1";
    holdCdp = await CdpClient.acquire().catch(() => null);
  }

  const abortController = new AbortController();
  const settledByKey = new Map();
  let settledDoneCount = 0;
  const usedFilenames = new Set();
  const perKeyOutFiles = new Map();
  if (resolvedOutDir) {
    keys.forEach((key, idx) => {
      const base = safeSessionFilename(key, idx);
      let name = base;
      let suffix = 2;
      while (usedFilenames.has(name.toLowerCase())) {
        name = `${base}-${suffix++}`;
      }
      usedFilenames.add(name.toLowerCase());
      perKeyOutFiles.set(key, path.join(resolvedOutDir, `${name}.md`));
    });
  }

  try {
    const runners = keys.map(async (key, idx) => {
      if (idx > 0 && staggerMs > 0 && !deps.sleepFn) {
        await sleepAbortable(idx * staggerMs, abortController.signal);
        if (abortController.signal.aborted) {
          settledByKey.set(key, {
            ok: true,
            status: "aborted",
            aborted: true,
            exitCode: 0,
            actionRequired: false,
            sessionKey: key,
            url: null,
            elapsedMs: Math.max(0, nowFn() - startMs),
            elapsedSec: Math.round(Math.max(0, nowFn() - startMs) / 1000),
            pollCount: 0,
          });
          return;
        }
      }

      const outFile = perKeyOutFiles.get(key) || null;
      const perKeyDownloadDir = perSessionOpts.downloadDir
        ? path.join(path.resolve(perSessionOpts.downloadDir), safeSessionFilename(key, idx))
        : null;
      const res = await waitForGeminiSession({
        ...perSessionOpts,
        downloadDir: perKeyDownloadDir,
        sessionKey: key,
        conversationUrl: null,
        outFile,
        notify: false,
        signal: abortController.signal,
        onProgress:
          typeof onProgress === "function"
            ? (ev) => onProgress({ ...ev, sessionKey: key })
            : null,
        deps: { ...deps, skipPersist: true },
      });

      settledByKey.set(key, res);
      if (res.aborted || res.status === "aborted") return;

      settledDoneCount++;
      if (typeof onProgress === "function") {
        onProgress({
          elapsedSec: Math.round(Math.max(0, nowFn() - startMs) / 1000),
          sessionKey: key,
          state: `settled:${res.status}`,
          responseChars: res.responseChars || 0,
          outFile: res.outFile || null,
          settledCount: settledDoneCount,
          totalCount: keys.length,
        });
      }

      const isSuccess = res.status === "completed" || res.status === "deep_research_plan_ready";
      if (normalizedMode === "any" && isSuccess && !abortController.signal.aborted) {
        abortController.abort("first_completed");
      } else if (
        res.actionRequired &&
        (GLOBAL_BLOCKER_STATUSES.has(res.status) || stopOnActionRequired) &&
        !abortController.signal.aborted
      ) {
        abortController.abort("action_required");
      }
    });

    await Promise.all(runners);
  } finally {
    if (holdCdp) {
      await holdCdp.release().catch(() => {});
    }
    if (!deps.pollFn && !deps.skipPersist) {
      await CdpClient.closeShared().catch(() => {});
      if (prevPersist === undefined) delete process.env.GWB_PERSIST_CDP;
      else process.env.GWB_PERSIST_CDP = prevPersist;
    }
  }

  const completed = [];
  const pending = [];
  const failed = [];
  const results = {};

  for (const key of keys) {
    const res = settledByKey.get(key) || {
      ok: true,
      status: "aborted",
      aborted: true,
      sessionKey: key,
      actionRequired: false,
    };
    results[key] = res;
    if (res.aborted || res.status === "aborted") {
      pending.push(key);
    } else if (res.status === "completed" || res.status === "deep_research_plan_ready") {
      completed.push({
        sessionKey: key,
        status: res.status,
        url: res.url || null,
        title: res.title || null,
        elapsedSec: res.elapsedSec || 0,
        responseChars: res.responseChars || 0,
        ...(res.outFile
          ? { outFile: res.outFile, autoSavedOutFile: Boolean(res.autoSavedOutFile), responsePreview: res.responsePreview || "" }
          : { responseText: res.responseText || "" }),
        ...(Array.isArray(res.generatedFiles) && res.generatedFiles.length > 0
          ? { generatedFiles: res.generatedFiles, downloadCommand: res.downloadCommand || null }
          : {}),
        ...(Array.isArray(res.downloadedFiles) && res.downloadedFiles.length > 0
          ? { downloadedFiles: res.downloadedFiles }
          : {}),
      });
    } else {
      failed.push({
        sessionKey: key,
        status: res.status,
        actionRequired: Boolean(res.actionRequired),
        url: res.url || null,
        elapsedSec: res.elapsedSec || 0,
        errorCode: res.errorCode || null,
        note: res.note || null,
        recovery: res.recovery || null,
      });
    }
  }

  const actionRequiredItems = failed.filter((f) => f.actionRequired);
  let status;
  let exitCode;
  let ok;
  let actionRequired = false;

  if (actionRequiredItems.length > 0) {
    status = "action_required";
    actionRequired = true;
    exitCode = waitStatusExitCode(actionRequiredItems[0].status);
    ok = false;
  } else if (pending.length === 0 && failed.length === 0) {
    status = "completed";
    exitCode = 0;
    ok = true;
  } else if (normalizedMode === "any" && completed.length > 0 && failed.length === 0) {
    status = "partial_completed";
    exitCode = 0;
    ok = true;
  } else if (failed.length > 0 && failed.every((f) => f.status === "timeout")) {
    status = "timeout";
    exitCode = 3;
    ok = false;
  } else {
    status = failed[0]?.status || "timeout";
    exitCode = waitStatusExitCode(status);
    ok = false;
  }

  const remainingKeys = [...pending, ...failed.filter((f) => f.status === "timeout").map((f) => f.sessionKey)];
  const remainingWaitCommand = buildBatchWaitCommandHint({
    sessionKeys: remainingKeys,
    waitMode: normalizedMode,
    outDir: outDir || null,
    notify,
  });

  const elapsedMs = Math.max(0, nowFn() - startMs);
  const elapsedSec = Math.round(elapsedMs / 1000);
  let notification = null;
  if (notify && (ok || actionRequired)) {
    const body =
      status === "completed"
        ? `All ${completed.length}/${keys.length} Gemini sessions finished (${elapsedSec}s).`
        : status === "partial_completed"
          ? `${completed.map((c) => c.sessionKey).join(", ")} ready (${completed.length}/${keys.length}); ${pending.length} still running.`
          : `${actionRequiredItems.map((f) => `${f.sessionKey}:${f.status}`).join(", ")} needs attention (${completed.length} already saved).`;
    notification = await notifyFn({ title: `gwb: ${status}`, body });
  }

  return {
    ok,
    status,
    waitMode: normalizedMode,
    exitCode,
    actionRequired,
    elapsedMs,
    elapsedSec,
    totalCount: keys.length,
    completedCount: completed.length,
    pendingCount: pending.length,
    failedCount: failed.length,
    outDir: resolvedOutDir,
    completed,
    pending,
    failed,
    remainingWaitCommand,
    results,
    notification,
  };
}

/**
 * Explicitly allow or deny a visible Gemini Task confirmation card (允许/不允许),
 * optionally matching expectedText to guard against clicking the wrong card.
 */
export async function confirmGeminiTaskCard({
  sessionKey = null,
  conversationUrl = null,
  decision = "allow",
  expectedText = null,
  cardIndex = 0,
  wait = false,
  timeoutMs = 240000,
  deadlineAtMs = null,
  autoApprove = undefined,
} = {}) {
  const normDecision = String(decision || "allow").toLowerCase();
  if (normDecision !== "allow" && normDecision !== "deny") {
    throw new BridgeError("INVALID_ARGUMENT", `decision must be "allow" or "deny" (got "${decision}")`);
  }
  const existing = sessionKey ? await getSession(sessionKey) : null;
  const url = conversationUrl || existing?.url;
  if (!url) throw new BridgeError("INVALID_ARGUMENT", "Provide conversationUrl or a saved sessionKey");
  const tabKey = sessionKey ? `gemini:${sessionKey}` : null;

  const cdp = await CdpClient.acquire();
  try {
    let sessionId = null;
    let beforeCount = 0;
    const outcome = await withBridgeLock("chrome-bridge", { surface: "gemini-web", action: `task-confirm-${normDecision}` }, async () => {
      const worker = await cdp.openWorkerTab(url, {
        tabKey,
        reuseIfUrlStartsWith: url.split("?")[0],
      });
      sessionId = worker.sessionId;
      if (!worker.alreadyThere) {
        await waitForGeminiHydrated(cdp, sessionId, 45000);
      }
      await cdp.assertNoRecaptchaOrBlock(sessionId);

      const snap = await cdp.evalJs(
        sessionId,
        `(() => ({
          url: location.href,
          respCount: (${queryModelResponsesJsExpr()}).length,
          rawCards: (${findConfirmationCardsJs()}).map(({ allowBtn, denyBtn, ...rest }) => rest),
        }))()`
      );
      beforeCount = Math.max(0, (snap?.respCount || 0) - 1);
      const cards = hydrateCards(snap?.rawCards);
      if (cards.length === 0) {
        return { ok: false, status: "no_confirmation_card", url: snap?.url || url, confirmationCards: [] };
      }

      let target = null;
      if (expectedText && String(expectedText).trim()) {
        const needle = String(expectedText).trim().toLowerCase();
        target = cards.find((c) => `${c.text}\n${c.cwd || ""}`.toLowerCase().includes(needle)) || null;
        if (!target) {
          return {
            ok: false,
            status: "card_mismatch",
            url: snap?.url || url,
            expectedText,
            confirmationCards: cards.map(stripInternalCardFields),
          };
        }
      } else {
        target = cards[Number(cardIndex) || 0] || null;
        if (!target) {
          return {
            ok: false,
            status: "card_index_out_of_range",
            url: snap?.url || url,
            cardIndex,
            confirmationCards: cards.map(stripInternalCardFields),
          };
        }
      }

      const clicked = await clickConfirmationButton(cdp, sessionId, {
        fpRaw: target.fpRaw,
        cardIndex: target.index,
        decision: normDecision,
      });
      const record = {
        ...stripInternalCardFields(target),
        decision: normDecision,
        clicked,
        approvedAt: new Date().toISOString(),
      };
      await appendApprovalLog({ mode: "manual", url: snap?.url || url, sessionKey: sessionKey || null, ...record });
      await sleep(800);
      return { ok: clicked, status: clicked ? (normDecision === "allow" ? "allowed" : "denied") : "click_failed", url: snap?.url || url, card: record };
    });

    if (!outcome.ok || !wait || normDecision !== "allow") {
      return outcome;
    }
    const remainingConfirmWaitMs = computeRemainingWaitMs(timeoutMs, deadlineAtMs);
    if (deadlineAtMs && remainingConfirmWaitMs <= 0) {
      return {
        ...outcome,
        waitResult: {
          status: "timeout",
          url: outcome.url,
          responseText: "",
          note: "MCP sync wait budget exhausted after confirming Task card; Task continues running on Gemini Web.",
        },
      };
    }
    const runRes = await waitForPromptResult(cdp, sessionId, beforeCount, {
      wait: true,
      timeoutMs: remainingConfirmWaitMs > 0 ? remainingConfirmWaitMs : timeoutMs,
      autoApprove,
      sessionKey: sessionKey || null,
    });
    return { ...outcome, waitResult: runRes };
  } finally {
    await cdp.release();
  }
}

/**
 * Execute a JSONL file or inline list of prompts concurrently across isolated ghost-worker tabs
 * and persist each response as a clean Markdown file + manifest.json.
 */
export async function runGeminiBatch({
  jsonlPath = null,
  tasks = null,
  outDir = null,
  concurrency = 2,
  mode = "chat",
  model = "neon",
  thinking = "high",
  temporary = false,
  timeoutMs = 240000,
  autoApprove = undefined,
  closeTabsOnComplete = true,
  agent = "batch",
} = {}) {
  const defaults = { mode, model, thinking, temporary, timeoutMs, autoApprove };
  let items = [];
  if (jsonlPath) {
    const absJsonl = path.resolve(jsonlPath);
    if (!fs.existsSync(absJsonl)) {
      throw new BridgeError("FILE_NOT_FOUND", `Batch JSONL file not found: ${absJsonl}`);
    }
    const raw = await fsp.readFile(absJsonl, "utf8");
    items = parseJsonlTasks(raw, defaults);
  } else if (Array.isArray(tasks) && tasks.length > 0) {
    items = tasks.map((obj, idx) => ({
      id: obj?.id ? String(obj.id) : `item-${String(idx + 1).padStart(3, "0")}`,
      prompt: String(obj?.prompt || ""),
      mode: obj?.mode || mode,
      model: obj?.model || model,
      thinking: obj?.thinking ?? thinking,
      tool: obj?.tool || "none",
      temporary: obj?.temporary !== undefined ? Boolean(obj.temporary) : Boolean(temporary),
      files: Array.isArray(obj?.files) ? obj.files : [],
      timeoutMs: obj?.timeoutMs ?? timeoutMs,
      autoApprove: obj?.autoApprove !== undefined ? Boolean(obj.autoApprove) : autoApprove,
    }));
  }
  if (items.length === 0) {
    throw new BridgeError("INVALID_ARGUMENT", "Provide non-empty jsonlPath or tasks array");
  }
  for (const it of items) {
    if (!it.prompt.trim()) throw new BridgeError("INVALID_ARGUMENT", `Batch item ${it.id} has empty prompt`);
  }

  const runId = `${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
  const absOut = path.resolve(outDir || path.join(os.homedir(), ".google-web-bridge", "outputs", "gemini-batch", runId));
  await fsp.mkdir(absOut, { recursive: true });
  const workers = Math.max(1, Math.min(6, Number(concurrency) || 2, items.length));

  const results = new Array(items.length);
  let cursor = 0;
  let writeChain = Promise.resolve();
  const persistManifest = () => {
    writeChain = writeChain.then(() =>
      fsp.writeFile(
        path.join(absOut, "manifest.json"),
        JSON.stringify(
          {
            runId,
            outDir: absOut,
            total: items.length,
            concurrency: workers,
            completed: results.filter(Boolean).length,
            succeeded: results.filter((r) => r?.ok).length,
            failed: results.filter((r) => r && !r.ok).length,
            results: results.map((r, i) => r || { id: items[i].id, status: "pending" }),
          },
          null,
          2
        ) + "\n",
        "utf8"
      )
    );
    return writeChain;
  };

  async function workerLoop() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      const item = items[idx];
      const safeId = `${String(idx + 1).padStart(3, "0")}_${item.id.replace(/[^\p{L}\p{N}.-]+/gu, "_").slice(0, 48)}`;
      const mdPath = path.join(absOut, `${safeId}.md`);
      const t0 = Date.now();
      try {
        const res = await runGeminiWeb({
          prompt: item.prompt,
          mode: item.mode,
          model: item.model,
          thinking: item.thinking,
          tool: item.tool,
          temporary: item.temporary,
          files: item.files,
          wait: true,
          timeoutMs: item.timeoutMs,
          autoApprove: item.autoApprove,
          keepTabOpen: !closeTabsOnComplete,
          agent,
          _tabKey: `batch:${runId}:${safeId}`,
          _skipAutoSpill: true,
        });
        const mdBody = [
          `<!-- gwb-batch id=${item.id} status=${res.status} temporary=${res.temporary} model=${item.model || "auto"} durationMs=${Date.now() - t0} url=${res.url} -->`,
          "",
          res.responseText || "",
          "",
        ].join("\n");
        await fsp.writeFile(mdPath, mdBody, "utf8");
        results[idx] = {
          id: item.id,
          ok: res.ok,
          status: res.status,
          temporary: res.temporary,
          url: res.url,
          responseChars: res.responseChars,
          autoApprovedCount: (res.autoApprovedCards || []).length,
          confirmationCards: res.confirmationCards?.length ? res.confirmationCards : undefined,
          rateLimitBanner: res.rateLimitBanner || undefined,
          outFile: mdPath,
          durationMs: Date.now() - t0,
        };
      } catch (err) {
        results[idx] = {
          id: item.id,
          ok: false,
          status: err?.code || "ERROR",
          error: err?.message || String(err),
          durationMs: Date.now() - t0,
        };
      }
      await persistManifest();
    }
  }

  await CdpClient.withSharedCdp(async () => {
    await Promise.all(Array.from({ length: workers }, () => workerLoop()));
  });
  await writeChain;

  const succeeded = results.filter((r) => r?.ok).length;
  return {
    ok: succeeded > 0 && succeeded === results.length,
    partialOk: succeeded > 0,
    runId,
    outDir: absOut,
    manifestPath: path.join(absOut, "manifest.json"),
    total: items.length,
    concurrency: workers,
    succeeded,
    failed: items.length - succeeded,
    results,
  };
}
