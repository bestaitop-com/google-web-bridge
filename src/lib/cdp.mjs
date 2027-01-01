import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { browserInstanceKey, clearWorkerState, connectDaemonTransport, isRegisteredWorkerTarget, workerLockName, workerStatePath } from "./daemon.mjs";
import { BRIDGE_HOME, sleep, withBridgeLock } from "./lock.mjs";
import { isSecretFilePath } from "./safe-path.mjs";
import { loadConfigSync } from "./state.mjs";
import { isTabLeased, reserveTab } from "./tab-lease.mjs";
import {
  HEALTHY_WORKER_NORMAL_BOUNDS,
  isGhostBoundsSafe,
  isUserWindowBoundsAbnormal,
  isWindowCascadedNearGhost,
  mightNeedScreenBoundsCheck,
} from "./win-ghost.mjs";

const LEGACY_WORKER_STATE_FILE = path.join(BRIDGE_HOME, "worker-window.json");
const UPLOAD_ORIGINS = [
  "https://gemini.google.com",
  "https://notebook.google.com",
  "https://notebooklm.google.com",
  "https://flow.google.com",
  "https://drive.google.com",
];
const MINIMIZED_VIEWPORT = { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false };
export const DEFAULT_MAX_POOL_TABS = 8;
export const DEFAULT_IDLE_TAB_TTL_MS = 10 * 60 * 1000;
export const REUSE_IDLE_TAB_MIN_AGE_MS = 120 * 1000;
export const GWB_MAIN_TAB_MARKER_PREFIX = "about:blank#gwb-tab-";
export const GWB_MAIN_IDLE_URL = "about:blank#gwb-idle";
export const GWB_MAIN_CLOSE_PREFIX = "about:blank#gwb-close-";
export const MAIN_IDLE_KEEP_SLOTS = 1;
export const MAIN_EXTENSION_GROUP_SETTLE_MS = 220;
const PASSIVE_PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const DOWNLOAD_BLOCKED_SECRET_RE = /^(?:\.env(?:$|\.|rc$)|\.(?:npmrc|pypirc|netrc|git-credentials)$|id_(?:rsa|ed25519|ecdsa))/i;

export function resolveWindowMode({ env = process.env, config = null } = {}) {
  const raw =
    env?.GWB_WINDOW_MODE !== undefined && env.GWB_WINDOW_MODE !== ""
      ? env.GWB_WINDOW_MODE
      : (config ?? loadConfigSync())?.windowMode;
  return String(raw || "").trim().toLowerCase() === "worker" ? "worker" : "main";
}

export function resolveChromeProfile({ env = process.env, config = null } = {}) {
  const raw =
    env?.GWB_CHROME_PROFILE !== undefined && env.GWB_CHROME_PROFILE !== ""
      ? env.GWB_CHROME_PROFILE
      : (config ?? loadConfigSync())?.chromeProfile;
  const trimmed = String(raw || "").trim();
  if (!trimmed || /^(?:off|none)$/i.test(trimmed)) return null;
  return trimmed;
}

export function resolveLocalStateProfileSpec(profileSpec, { portFile = null, env = process.env, config = null } = {}) {
  const wanted = String(profileSpec || "").trim();
  if (!wanted) return null;
  let userDataDir;
  try {
    userDataDir = path.dirname(portFile || resolveDevToolsActivePortPath({ env, config }));
  } catch {
    return null;
  }
  const localStatePath = path.join(userDataDir, "Local State");
  let infoCache;
  try {
    const parsed = JSON.parse(fs.readFileSync(localStatePath, "utf8"));
    infoCache = parsed?.profile?.info_cache;
  } catch {
    return null;
  }
  if (!infoCache || typeof infoCache !== "object") return null;
  const low = wanted.toLowerCase();
  const entries = Object.entries(infoCache);
  const match =
    entries.find(([dir]) => dir.toLowerCase() === low) ||
    entries.find(([, v]) => String(v?.user_name || "").trim().toLowerCase() === low) ||
    entries.find(([, v]) => String(v?.name || "").trim().toLowerCase() === low) ||
    null;
  if (!match) return null;
  const [dirName, meta] = match;
  return {
    userDataDir,
    dirName,
    email: String(meta?.user_name || "").trim().toLowerCase() || null,
    displayName: String(meta?.name || "").trim() || null,
  };
}

export function pickBrowserContextByHistory(spec, contextUrls, { DatabaseSyncCtor = null } = {}) {
  if (!spec?.userDataDir || !spec?.dirName || !DatabaseSyncCtor) return null;
  const histPath = path.join(spec.userDataDir, spec.dirName, "History");
  if (!fs.existsSync(histPath)) return null;
  const tmpPath = path.join(os.tmpdir(), `gwb-hist-${process.pid}-${crypto.randomBytes(4).toString("hex")}.db`);
  let db = null;
  try {
    fs.copyFileSync(histPath, tmpPath);
    db = new DatabaseSyncCtor(tmpPath, { readOnly: true });
    const stmt = db.prepare("SELECT 1 FROM urls WHERE url = ? LIMIT 1");
    let bestCtx = null;
    let bestScore = 0;
    let tied = false;
    for (const [ctxId, urls] of contextUrls.entries()) {
      let score = 0;
      for (const u of urls) {
        if (!u || !/^https?:\/\//i.test(u)) continue;
        try {
          if (stmt.get(u)) score++;
        } catch {}
      }
      if (score > bestScore) {
        bestCtx = ctxId;
        bestScore = score;
        tied = false;
      } else if (score > 0 && score === bestScore) {
        tied = true;
      }
    }
    return bestScore > 0 && !tied ? bestCtx : null;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
    try { fs.unlinkSync(tmpPath); } catch {}
  }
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

export function resolveSilentDownload(override = undefined, { env = process.env, config = null } = {}) {
  if (override !== undefined && override !== null) {
    return Boolean(override);
  }
  if (env?.GWB_SILENT_DOWNLOAD !== undefined && env.GWB_SILENT_DOWNLOAD !== "") {
    return !["0", "false", "no", "off"].includes(String(env.GWB_SILENT_DOWNLOAD).trim().toLowerCase());
  }
  const cfgVal = (config ?? loadConfigSync())?.silentDownload;
  if (cfgVal !== undefined && cfgVal !== null) {
    return Boolean(cfgVal);
  }
  return true;
}

const MIME_TO_EXT = {
  "application/zip": ".zip",
  "application/x-zip-compressed": ".zip",
  "application/pdf": ".pdf",
  "application/json": ".json",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "text/markdown": ".md",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/wave": ".wav",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/flac": ".flac",
  "audio/ogg": ".ogg",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
};

export function parseContentDispositionFilename(headerValue) {
  const raw = String(headerValue || "");
  if (!raw) return null;
  // RFC 5987 filename*=UTF-8''...
  const starMatch = raw.match(/filename\*\s*=\s*(?:[A-Za-z0-9!#$&+\-^_`{}~]+)?''([^;\r\n]+)/i);
  if (starMatch && starMatch[1]) {
    const encoded = starMatch[1].trim().replace(/^"(.*)"$/, "$1");
    try {
      const decoded = decodeURIComponent(encoded);
      if (decoded.trim()) return decoded.trim();
    } catch {
      if (encoded.trim()) return encoded.trim();
    }
  }
  const quotedMatch = raw.match(/filename\s*=\s*"((?:\\.|[^"\\])*)"/i);
  if (quotedMatch && quotedMatch[1]) {
    const unescaped = quotedMatch[1].replace(/\\(.)/g, "$1").trim();
    if (unescaped) return unescaped;
  }
  const plainMatch = raw.match(/filename\s*=\s*([^;\r\n]+)/i);
  if (plainMatch && plainMatch[1]) {
    const val = plainMatch[1].trim().replace(/^"(.*)"$/, "$1").trim();
    if (val) return val;
  }
  return null;
}

export function resolveSilentDownloadFilename({
  suggestedFilename = "",
  contentDisposition = "",
  hintName = "",
  url = "",
  mime = "",
  fallback = "artifact.bin",
} = {}) {
  let raw = String(suggestedFilename || "").trim();
  if (!raw) raw = parseContentDispositionFilename(contentDisposition) || "";
  if (!raw) raw = String(hintName || "").trim();
  if (!raw && url && !/^data:/i.test(url)) {
    try {
      const parsed = new URL(url);
      const seg = decodeURIComponent(path.posix.basename(parsed.pathname || "")).trim();
      if (seg && seg !== "/" && !/^(?:download|dl|export|file)$/i.test(seg)) {
        raw = seg;
      }
    } catch {
      // ignore unparseable URL
    }
  }
  let clean = sanitizeDownloadFilename(raw || fallback, fallback);
  const cleanMime = String(mime || "").split(";")[0].trim().toLowerCase();
  const mappedExt = MIME_TO_EXT[cleanMime] || "";
  if (mappedExt && !path.extname(clean)) {
    clean = sanitizeDownloadFilename(`${clean}${mappedExt}`, fallback);
  }
  return clean;
}

function validateAllowedMediaUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || ""));
  } catch {
    throw new BridgeError("INVALID_MEDIA_URL", `Invalid download URL: ${rawUrl}`);
  }
  if (u.protocol !== "https:") {
    throw new BridgeError("DISALLOWED_MEDIA_SCHEME", `Only https: media downloads are allowed (got ${u.protocol})`);
  }
  const h = u.hostname.toLowerCase();
  const isGoogleFirstParty =
    h === "flow.google.com" ||
    h.endsWith(".google.com") ||
    h.endsWith(".googleusercontent.com") ||
    h.endsWith(".flowmusic.app") ||
    h.endsWith(".gstatic.com");
  const isAllowedCdn =
    isGoogleFirstParty ||
    h === "storage.googleapis.com" ||
    h.endsWith(".storage.googleapis.com") ||
    h === "storage.cloud.google.com";
  if (!isAllowedCdn) {
    throw new BridgeError("DISALLOWED_MEDIA_HOST", `Blocked media download from disallowed host: ${h}`);
  }
  return { url: u.href, includeCredentials: isGoogleFirstParty };
}

function hasValidMediaMagic(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true; // PNG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && (buf.subarray(8, 12).toString("ascii") === "WEBP" || buf.subarray(8, 12).toString("ascii") === "WAVE")) return true; // WEBP/WAV
  if (buf.subarray(0, 4).toString("ascii") === "GIF8") return true; // GIF
  if (buf.subarray(4, 8).toString("ascii") === "ftyp") return true; // MP4/M4A/MOV
  if (buf.subarray(0, 3).toString("ascii") === "ID3" || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return true; // MP3
  if (buf.subarray(0, 4).toString("ascii") === "OggS" || buf.subarray(0, 4).toString("ascii") === "fLaC") return true; // OGG/FLAC
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true; // WebM/MKV
  return false;
}

function headerLookupCaseInsensitive(headers, targetKey) {
  if (!headers || typeof headers !== "object") return "";
  const lower = targetKey.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? v.join(", ") : String(v ?? "");
  }
  return "";
}

function finalizeStagedDownloadSync(absDir, candidatePath, rawFilename, avoidNames) {
  let safeName = sanitizeDownloadFilename(rawFilename);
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
  return { safeName, finalPath, candidatePath };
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

/** Validate the complete batch before allowing a page to receive any local files. */
export function validateUploadFiles(filePaths) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    throw new BridgeError("INVALID_ARGUMENT", "At least one upload file path is required");
  }
  return filePaths.map((file) => {
    if (typeof file !== "string" || !file.trim() || file.includes("\0")) {
      throw new BridgeError("INVALID_ARGUMENT", "Expected a non-empty upload file path");
    }
    const abs = path.resolve(file);
    let real;
    let stat;
    try {
      real = (fs.realpathSync.native || fs.realpathSync)(abs);
      stat = fs.statSync(real);
    } catch (err) {
      const code = ["ENOENT", "ENOTDIR"].includes(err.code) ? "FILE_NOT_FOUND" : "FILE_READ_ERROR";
      throw new BridgeError(code, `Cannot access upload file: ${path.basename(abs)}`, { reason: err.code });
    }
    if (!stat.isFile()) {
      throw new BridgeError("NOT_A_FILE", `Expected a regular upload file: ${path.basename(abs)}`);
    }
    if (isSecretFilePath(abs) || isSecretFilePath(real)) {
      throw new BridgeError("SECRET_FILE_BLOCKED", `Refusing to upload a sensitive file: ${path.basename(abs)}`);
    }
    return real;
  });
}

/** Bind uploads to the expected top-level page in the requesting CDP session. */
export async function assertUploadFrame(cdp, sessionId, expectedOrigin = UPLOAD_ORIGINS, frameId = null) {
  if (!sessionId) throw new BridgeError("UPLOAD_SESSION_MISMATCH", "Upload requires a page session");
  const { frameTree } = await cdp.call("Page.getFrameTree", {}, sessionId);
  const frame = frameTree?.frame;
  if (!frame?.id || (frameId !== null && frame.id !== frameId)) {
    throw new BridgeError("UPLOAD_FRAME_MISMATCH", "Upload frame changed or could not be verified");
  }
  const allowed = Array.isArray(expectedOrigin) ? expectedOrigin : [expectedOrigin];
  let origin;
  try {
    const page = new URL(frame.url);
    if (page.protocol === "https:") origin = page.origin;
  } catch {}
  if (!UPLOAD_ORIGINS.includes(origin) || !allowed.includes(origin)) {
    throw new BridgeError("UPLOAD_ORIGIN_MISMATCH", "Upload page is outside the expected site");
  }
  return frame.id;
}

function stateMatchesMode(saved, mode) {
  if (mode === "main") return saved?.mode === "main-tabs";
  // Very old dedicated-window records predate the mode field.
  return Boolean(saved?.windowId && (!saved.mode || ["worker", "minimized-worker", "ghost-worker"].includes(saved.mode)));
}

function normalizedTabs(saved) {
  const tabs = {};
  for (const [key, entry] of Object.entries(saved?.tabs || {})) {
    const tab = typeof entry === "string" ? { targetId: entry, lastUsedAt: Date.now() } : entry;
    if (tab?.targetId) tabs[key] = tab;
  }
  return tabs;
}

function forgetTarget(saved, targetId) {
  for (const [key, entry] of Object.entries(saved.tabs || {})) {
    if ((typeof entry === "string" ? entry : entry?.targetId) === targetId) delete saved.tabs[key];
  }
  if (saved.anchorTargetId === targetId) saved.anchorTargetId = null;
  if (saved.defaultTargetId === targetId) saved.defaultTargetId = null;
  if (saved.targetId === targetId) saved.targetId = saved.anchorTargetId || null;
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
 * Decide whether CdpClient.connect should bypass the local CDP multiplexer daemon.
 * Never bypass the daemon just because GWB_CHROME_WS_URL mirrors the local DevToolsActivePort
 * endpoint — doing so forces Chrome 144+ to pop up "Allow remote debugging?" and steal focus
 * on every single CLI call. Explicit GWB_NO_DAEMON=1 or direct=true still bypasses.
 */
export function shouldBypassDaemonForWsUrl({
  env = process.env,
  direct = false,
  readLocalWsUrl = null,
} = {}) {
  if (direct || env?.GWB_NO_DAEMON === "1") return true;
  const envWsUrl = String(env?.GWB_CHROME_WS_URL || "").trim();
  if (!envWsUrl) return false;
  try {
    const localWsUrl =
      typeof readLocalWsUrl === "function"
        ? String(readLocalWsUrl() || "").trim()
        : String(readChromeWsUrl({ env: { ...env, GWB_CHROME_WS_URL: "" } }).wsUrl || "").trim();
    if (localWsUrl && localWsUrl === envWsUrl) {
      return false;
    }
  } catch {
    // Local DevToolsActivePort unavailable — treat GWB_CHROME_WS_URL as a custom/remote endpoint
  }
  return true;
}

/**
 * Minimal, dependency-free Chrome DevTools Protocol client over native WebSocket.
 * Attaches strictly to the user's already-running main Chrome without creating any new profile.
 */
export class CdpClient {
  constructor(ws, meta) {
    this.ws = ws;
    this.meta = meta;
    this.browserKey = meta?.browserKey || (meta?.viaDaemon ? null : browserInstanceKey(meta?.wsUrl || ws.url));
    this.seq = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
    this.attachedSessions = new Map();
    this._dialogGuardedSessions = new Set();
    this.closed = false;

    this.on("Target.targetDestroyed", (params) => {
      if (params?.targetId) {
        const sid = this.attachedSessions.get(params.targetId);
        if (sid) this._dialogGuardedSessions.delete(sid);
        this.attachedSessions.delete(params.targetId);
      }
    });
    this.on("Target.detachedFromTarget", (params) => {
      if (params?.sessionId) this._dialogGuardedSessions.delete(params.sessionId);
      if (params?.targetId) {
        const sid = this.attachedSessions.get(params.targetId);
        if (sid) this._dialogGuardedSessions.delete(sid);
        this.attachedSessions.delete(params.targetId);
      } else if (params?.sessionId) {
        for (const [tid, sid] of this.attachedSessions.entries()) {
          if (sid === params.sessionId) this.attachedSessions.delete(tid);
        }
      }
    });
    // Auto-handle unexpected JS modal dialogs on GWB-owned attached tabs so they never
    // freeze Runtime.evaluate or pull Chrome to the foreground.
    this.on("Page.javascriptDialogOpening", (params, sid) => {
      if (!sid || !this._dialogGuardedSessions.has(sid)) return;
      const accept = params?.type === "beforeunload";
      this.call("Page.handleJavaScriptDialog", { accept }, sid, 3000).catch(() => {});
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
    this._dialogGuardedSessions?.clear?.();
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
    const useDirect = shouldBypassDaemonForWsUrl({ direct });
    if (useDirect) {
      return CdpClient.connectDirect(timeoutMs);
    }
    try {
      const expectedKey = stateFile ? null : browserInstanceKey(readChromeWsUrl().wsUrl);
      const transport = await connectDaemonTransport({
        stateFile,
        connectTimeoutMs: timeoutMs,
        expectedBrowserKey: expectedKey,
      });
      if (!transport.meta?.browserKey || (expectedKey && expectedKey !== transport.meta.browserKey)) {
        transport.close();
        throw new BridgeError("CDP_BROWSER_MISMATCH", "The CDP daemon is attached to another browser instance. Reconnect to retry.");
      }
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
    const expectedKey = browserInstanceKey(readChromeWsUrl().wsUrl);
    if (sharedCdpClient && !sharedCdpClient.closed && sharedCdpClient.ws?.readyState === 1) {
      if (sharedCdpClient.browserKey === expectedKey) {
        return sharedCdpClient;
      }
      await CdpClient.closeShared().catch(() => {});
    }
    if (sharedCdpConnecting) {
      const client = await sharedCdpConnecting;
      if (client.browserKey === expectedKey) {
        return client;
      }
      await CdpClient.closeShared().catch(() => {});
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
      .map((t) => ({
        targetId: t.targetId,
        url: t.url,
        title: t.title,
        browserContextId: t.browserContextId || null,
      }));
  }

  async _probeTabAccountEmails(targetId) {
    let tempSessionId = null;
    try {
      let sid = this.attachedSessions.get(targetId) || null;
      if (!sid) {
        const res = await this.call("Target.attachToTarget", { targetId, flatten: true }, undefined, 3000);
        sid = res.sessionId;
        tempSessionId = sid;
      }
      const ev = await this.call(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const re = /[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}/gi;
            const out = new Set();
            const els = document.querySelectorAll('a[aria-label*="@"], button[aria-label*="@"], a[href*="SignOutOptions"], img[alt*="@"], [data-email]');
            for (const el of els) {
              for (const attr of ['aria-label', 'title', 'alt', 'data-email']) {
                const v = el.getAttribute?.(attr) || '';
                const m = v.match(re);
                if (m) for (const e of m) out.add(e.toLowerCase());
              }
            }
            return [...out];
          })()`,
          returnByValue: true,
        },
        sid,
        3500
      );
      return Array.isArray(ev?.result?.value) ? ev.result.value : [];
    } catch {
      return [];
    } finally {
      if (tempSessionId) {
        await this.call("Target.detachFromTarget", { sessionId: tempSessionId }, undefined, 1500).catch(() => {});
      }
    }
  }

  async resolveConfiguredBrowserContextId(pages = null, { env = process.env, config = null } = {}) {
    const profileSpec = resolveChromeProfile({ env, config });
    if (!profileSpec) return null;
    const spec = resolveLocalStateProfileSpec(profileSpec, { env, config });
    if (!spec) {
      throw new BridgeError(
        "CHROME_PROFILE_NOT_FOUND",
        `Configured chromeProfile "${profileSpec}" was not found in Chrome Local State.`,
        { chromeProfile: profileSpec }
      );
    }
    const livePages = pages || (await this.listPages());
    const cacheKey = `${this.browserKey || "direct"}::${spec.dirName}`;
    if (
      this._resolvedProfileCtx?.key === cacheKey &&
      livePages.some((p) => p.browserContextId && p.browserContextId === this._resolvedProfileCtx.browserContextId)
    ) {
      return this._resolvedProfileCtx.browserContextId;
    }

    const byCtx = new Map();
    for (const p of livePages) {
      if (!p.browserContextId) continue;
      if (!byCtx.has(p.browserContextId)) byCtx.set(p.browserContextId, []);
      byCtx.get(p.browserContextId).push(p);
    }
    const excluded = new Set();
    const matchedByEmail = [];
    if (spec.email) {
      for (const [ctxId, ctxPages] of byCtx.entries()) {
        const googlePages = ctxPages.filter((p) => /^https:\/\/([a-z0-9-]+\.)?google\.com\//i.test(String(p.url || "")));
        let foundEmails = new Set();
        for (const gp of googlePages.slice(0, 3)) {
          for (const em of await this._probeTabAccountEmails(gp.targetId)) foundEmails.add(em);
          if (foundEmails.has(spec.email)) break;
        }
        if (foundEmails.has(spec.email)) {
          matchedByEmail.push(ctxId);
        } else if (foundEmails.size > 0) {
          excluded.add(ctxId);
        }
      }
    }
    let resolved = matchedByEmail.length === 1 ? matchedByEmail[0] : null;
    if (!resolved) {
      const remaining = new Map();
      for (const [ctxId, ctxPages] of byCtx.entries()) {
        if (excluded.has(ctxId)) continue;
        remaining.set(ctxId, ctxPages.map((p) => p.url));
      }
      if (remaining.size > 0) {
        let DatabaseSyncCtor = null;
        try {
          ({ DatabaseSync: DatabaseSyncCtor } = await import("node:sqlite"));
        } catch {}
        resolved = pickBrowserContextByHistory(spec, remaining, { DatabaseSyncCtor });
      }
    }
    if (!resolved) {
      const maskedEmail = spec.email
        ? String(spec.email).replace(/^([^@])[^@]*(@.*)$/, "$1***$2")
        : "";
      throw new BridgeError(
        "CHROME_PROFILE_NOT_OPEN",
        `Chrome profile "${spec.dirName}" (${maskedEmail || spec.displayName || profileSpec}) could not be matched to any open browser context. Open a window for "${spec.dirName}" (e.g. a Google tab) and retry.`,
        { chromeProfile: profileSpec, dirName: spec.dirName, emailHint: maskedEmail || null, contextsSeen: byCtx.size, excluded: excluded.size }
      );
    }
    this._resolvedProfileCtx = { key: cacheKey, browserContextId: resolved, spec };
    return resolved;
  }

  async createTab(url, { browserContextId = null } = {}) {
    const params = { url, background: true };
    if (browserContextId) params.browserContextId = browserContextId;
    const { targetId } = await this.call("Target.createTarget", params);
    const { sessionId } = await this.call("Target.attachToTarget", { targetId, flatten: true });
    this.attachedSessions.set(targetId, sessionId);
    (this._dialogGuardedSessions ??= new Set()).add(sessionId);
    await this.call("Page.enable", {}, sessionId).catch(() => {});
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
        this._dialogGuardedSessions?.delete(staleSessionId);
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
    (this._dialogGuardedSessions ??= new Set()).add(sessionId);
    await this.call("Page.enable", {}, sessionId).catch(() => {});
    await this.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId).catch(() => {});
    await this.call("Page.setWebLifecycleState", { state: "active" }, sessionId).catch(() => {});
    return { targetId, sessionId };
  }

  _withPoolLock(mode, action, fn) {
    // A caller-provided in-memory transport can manage its own state. Persisted state
    // always requires a verified browser key, including for direct CDP connections.
    const name = this.browserKey ? workerLockName(this.browserKey, mode) : `worker-window.${mode}`;
    return withBridgeLock(name, { surface: "cdp", action }, fn);
  }

  async readWorkerState(mode = resolveWindowMode()) {
    const scoped = workerStatePath(this.browserKey, mode);
    for (const file of [scoped, LEGACY_WORKER_STATE_FILE]) {
      let saved;
      try {
        saved = JSON.parse(await fsp.readFile(file, "utf8"));
      } catch (err) {
        if (err.code === "ENOENT") continue;
        throw new BridgeError("WORKER_STATE_UNREADABLE", "Unable to read the registered tab pool", { reason: err.code });
      }
      if (!saved) return null;
      if (!stateMatchesMode(saved, mode) || (saved.browserKey && saved.browserKey !== this.browserKey)) {
        if (file === LEGACY_WORKER_STATE_FILE) return null;
        throw new BridgeError("WORKER_STATE_MISMATCH", "The tab pool belongs to another browser or window mode");
      }
      return saved;
    }
    return null;
  }

  async writeWorkerState(state, mode = resolveWindowMode()) {
    const file = workerStatePath(this.browserKey, mode);
    if (state && !stateMatchesMode(state, mode)) {
      throw new BridgeError("WORKER_STATE_MISMATCH", "Cannot write a tab pool for another window mode");
    }
    if (!state) return clearWorkerState(file);
    const data = { ...state, browserKey: this.browserKey };
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    try {
      await fsp.writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      await fsp.rename(tmp, file);
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  async _collectOwnedWorkerPages(saved, pages) {
    if (!stateMatchesMode(saved, "worker")) return [];
    const owned = [];
    for (const page of pages) {
      if (!isRegisteredWorkerTarget(saved, page.targetId)) continue;
      if (page.targetId === saved.anchorTargetId && page.url !== (saved.anchorUrl || "about:blank#gwb-anchor")) {
        throw new BridgeError("WORKER_ANCHOR_MISMATCH", "The worker anchor has changed; refusing to manage this window");
      }
      const win = await this.call("Browser.getWindowForTarget", { targetId: page.targetId });
      if (win?.windowId !== saved.windowId) {
        throw new BridgeError("WORKER_WINDOW_MISMATCH", "A registered worker tab has changed windows or cannot be verified");
      }
      owned.push(page);
    }
    return owned;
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
    const pages = await this.listPages();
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
      const lastUsedAt = typeof info === "object" ? Number(info?.lastUsedAt || 0) : 0;
      const ageMs = lastUsedAt > 0 ? Math.max(0, Date.now() - lastUsedAt) : 0;
      // Do not let hours-old unleased unresponsive zombie tabs permanently starve concurrency slots.
      if (activity === "unknown" && ageMs > 30 * 60 * 1000 && !(await isTabLeased(tid))) {
        continue;
      }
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
          if (!document.body || document.readyState === 'loading') return null;
          const host = String(location.hostname || '').toLowerCase();
          if (host === 'drive.google.com') {
            // Google Drive always renders a static storage-quota progressbar & "% used" text in the sidebar.
            // Only mark busy when an active upload/zip-download progress tray is running (not completed).
            const busyTray = [...document.querySelectorAll('[role="dialog"], [role="region"], [role="status"], [aria-live]')].some((el) => {
              if (!vis(el)) return false;
              if (el.closest('nav, [role="navigation"]')) return false;
              const txt = (el.innerText || el.textContent || '').trim();
              if (!txt || /已完成\\s*\\d+\\s*项上传|\\d+\\s+uploads?\\s+complete|已上传\\s*\\d+\\s*项/i.test(txt)) return false;
              return /正在上传\\s*\\d+\\s*项|Uploading\\s+\\d+\\s+item|正在压缩|Zipping\\s+\\d+|正在准备下载|Preparing\\s+download/i.test(txt);
            });
            return busyTray;
          }
          if (host !== 'gemini.google.com') {
            const nonNavProgress = [...document.querySelectorAll('[role="progressbar"], mat-progress-bar, mat-spinner, [aria-busy="true"]')].some((el) => {
              if (!vis(el)) return false;
              if (el.closest('nav, [role="navigation"], [role="slider"], audio, video')) return false;
              const aria = String(el.getAttribute?.('aria-label') || '');
              if (/存储|storage|quota|volume|音量|播放进度|seek/i.test(aria)) return false;
              return true;
            });
            if (nonNavProgress) return true;
            if (/正在思考|正在生成|正在上传|正在渲染|\\b(?:generating|rendering|uploading)\\b/i.test(document.body.innerText || '')) return true;
          }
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
          const latestTxt = String(latest?.innerText || '').trim();
          // A visible rate-limit / overload / standalone error turn without an active Stop button is finished (idle), not busy.
          const hasTerminalBanner = [...document.querySelectorAll('[role="alert"], [role="status"], .error-banner, .rate-limit-banner, mat-snack-bar-container')].some((el) => {
            if (!vis(el)) return false;
            const t = (el.innerText || el.textContent || '').trim();
            return /已达到上限|已达负载上限|reached (?:your|the) (?:current )?(?:usage )?limit|limit reached|at capacity|出了点问题|something went wrong/i.test(t);
          }) || (latestTxt.length > 0 && latestTxt.length <= 240 && /已达到上限|已达负载上限|reached (?:your|the) (?:current )?(?:usage )?limit|limit reached|at capacity|(?:目前|暂时)无法回答|File sync error:/i.test(latestTxt));
          if (hasTerminalBanner) return false;
          const ts = String(latest?.getAttribute?.('data-turn-status') || '').trim().toLowerCase();
          if (ts && /^(?:streaming|running|pending|in[_-]?progress|loading|generating)$/.test(ts)) return true;
          const subRows = [...document.querySelectorAll('remy-subagents-status-row, [class*="subagents-status-row"]')];
          if (subRows.some((r) => {
            if (!vis(r)) return false;
            const rt = (r.innerText || '').trim();
            if (/已完成|已停止|已取消|已中止|失败|Completed|Done|Stopped|Cancelled|Canceled|Failed|Error|All agents finished/i.test(rt)) return false;
            const hasSpin = Boolean(r.querySelector('[role="progressbar"], mat-progress-bar, mat-spinner, [aria-busy="true"]'));
            return hasSpin || /正在|运行中|搜索|分析|Running|Working|In progress|Searching|Thinking/i.test(rt);
          })) return true;
          const confirmBtns = [...document.querySelectorAll('button')].filter((b) => vis(b) && /^(?:允许|Allow)$/i.test((b.textContent || '').trim()));
          if (confirmBtns.length > 0) return true;
          return false;
        })()`,
        { timeoutMs: 3500 }
      );
      if (val === true) return "busy";
      return val === false ? "idle" : "unknown";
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
  async pruneIdleWorkerTabs(options = {}) {
    const mode = resolveWindowMode();
    return this._withPoolLock(mode, "prune", () => this._pruneIdleWorkerTabs(mode, options));
  }

  async _pruneIdleWorkerTabs(mode, {
    idleMs = undefined,
    bareAppIdleMs = 10 * 60 * 1000,
    allIdle = false,
    forceStaleMs = 0,
    sessionKeys = null,
    closeLastMainSlot = false,
    dryRun = false,
    excludeTabKey = null,
    nowMs = Date.now(),
  } = {}) {
    const saved = await this.readWorkerState(mode);
    if (saved && !stateMatchesMode(saved, mode)) {
      throw new BridgeError("WORKER_STATE_MISMATCH", "Cannot prune a pool from another window mode");
    }
    const tabs = normalizedTabs(saved);
    const effectiveIdleMs = allIdle ? 0 : resolveIdleTabTtlMs(idleMs);
    const effectiveForceStaleMs = Number(forceStaleMs) > 0 ? Number(forceStaleMs) : 0;
    const filterKeys =
      Array.isArray(sessionKeys) && sessionKeys.length > 0
        ? new Set(
            sessionKeys.flatMap((raw) => {
              const s = String(raw || "").trim();
              if (!s) return [];
              return s.includes(":") ? [s] : [s, `gemini:${s}`];
            })
          )
        : null;
    const pages = await this.listPages();
    if (mode === "worker") await this._collectOwnedWorkerPages(saved, pages);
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
    const liveSlotTargets = new Set();
    for (const [tid] of newestKeyByTarget.entries()) {
      if (pageMap.has(tid)) liveSlotTargets.add(tid);
    }
    let remainingActiveSlots = liveSlotTargets.size;

    for (const [key, info] of entries) {
      if (filterKeys && !filterKeys.has(key)) {
        kept.push({ tabKey: key, targetId: info?.targetId || null, reason: "filtered_out" });
        continue;
      }
      if ((excludeTabKey && key === excludeTabKey) || (info?.targetId && info.targetId === saved?.anchorTargetId)) {
        kept.push({ tabKey: key, targetId: info?.targetId || null, reason: "excluded" });
        continue;
      }
      if (await isTabLeased(info.targetId)) {
        kept.push({ tabKey: key, targetId: info.targetId, reason: "leased" });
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
      const forceEligible = effectiveForceStaleMs > 0 && ageMs >= effectiveForceStaleMs;
      const eligible = Boolean(filterKeys) || allIdle || forceEligible || (tabIdleLimitMs > 0 && ageMs >= tabIdleLimitMs);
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
      const forcedZombie = activity !== "idle" && forceEligible;
      if (activity !== "idle" && !forcedZombie) {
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
        if (isMainTabs && !closeLastMainSlot && remainingActiveSlots <= MAIN_IDLE_KEEP_SLOTS) {
          if (!String(page.url || "").startsWith(GWB_MAIN_IDLE_URL)) {
            try {
              const { sessionId: rsid } = await this.attachTab(info.targetId);
              await this.navigateTab(rsid, GWB_MAIN_IDLE_URL);
            } catch {
              kept.push({ tabKey: key, targetId: info.targetId, reason: "reset_failed" });
              continue;
            }
            reset.push({
              tabKey: key,
              targetId: info.targetId,
              prevUrl: page.url,
              idleSec: Math.round(ageMs / 1000),
            });
            delete tabs[key];
            tabs["main:idle"] = { targetId: info.targetId, url: GWB_MAIN_IDLE_URL, lastUsedAt: info.lastUsedAt || nowMs };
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
        const closeFn = isMainTabs && remainingActiveSlots <= 1 ? (id) => this.closeTabCleanly(id) : (id) => this.closeTab(id);
        if ((await closeFn(info.targetId).catch(() => false)) === false) {
          kept.push({ tabKey: key, targetId: info.targetId, reason: "close_failed" });
          continue;
        }
        forgetTarget(saved, info.targetId);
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
        !(await isTabLeased(anchorId)) &&
        kept.length === 0 &&
        Object.keys(tabs).length === 0 &&
        !hasDefaultLive;
      if (canCloseEmptyWindow && saved.windowId && typeof this.call === "function") {
        // Verify no untracked non-anchor tab is open inside the worker window before closing it
        for (const p of pages) {
          if (p.targetId === anchorId || closedSet.has(p.targetId)) continue;
          const w = await this.call("Browser.getWindowForTarget", { targetId: p.targetId }).catch(() => null);
          if (!w?.windowId || w.windowId === saved.windowId) {
            canCloseEmptyWindow = false;
            break;
          }
        }
      }
      if (canCloseEmptyWindow && (await this.closeTab(anchorId).catch(() => false)) !== false) {
        await this.writeWorkerState(null, mode);
        closedWorkerWindow = true;
      } else {
        if (canCloseEmptyWindow) kept.push({ targetId: anchorId, reason: "close_failed" });
        await this.writeWorkerState(saved, mode);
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

  /**
   * Rescue any normal user Chrome window that spawned off-screen, clipped into a tiny bottom-right corner,
   * or cascaded from legacy ghost-worker; or open a fresh visible primary-monitor window when only worker remains.
   */
  async rescueOffscreenUserWindows({ openIfNone = true } = {}) {
    const saved = await this.readWorkerState("worker");
    const pages = await this.listPages();
    const owned = await this._collectOwnedWorkerPages(saved, pages);
    const workerWinId = owned.length > 0 ? saved.windowId : null;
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
    const mode = resolveWindowMode();
    return this._withPoolLock(mode, "close-window", async () => {
      const saved = await this.readWorkerState(mode);
      if (mode === "main" || saved?.mode === "main-tabs") {
        return {
          closed: false,
          mode: "main-tabs",
          closedTabs: 0,
          reason: "Use worker-prune to manage the main window's GWB tabs",
        };
      }
      if (!stateMatchesMode(saved, "worker")) {
        return { closed: false, closedTabs: 0, reason: "no saved worker window" };
      }
      const pages = await this.listPages();
      const owned = await this._collectOwnedWorkerPages(saved, pages);
      if (owned.length === 0) {
        await this.writeWorkerState(null, mode);
        return { closed: false, staleCleaned: true, closedTabs: 0, reason: "stale worker window state cleaned" };
      }

      // Close the anchor last. A failed or uncertain page keeps both its record and the anchor.
      const kept = [];
      let closedTabs = 0;
      const anchorId = saved.anchorTargetId;
      const ordered = owned.sort((a, b) => Number(a.targetId === anchorId) - Number(b.targetId === anchorId));
      for (const { targetId } of ordered) {
        if (targetId === anchorId && kept.length) break;
        if (await isTabLeased(targetId)) {
          kept.push({ targetId, reason: "leased" });
          continue;
        }
        if (targetId !== anchorId) {
          const activity = await this._probeTabBusyState(targetId);
          if (activity !== "idle") {
            kept.push({ targetId, reason: activity === "unknown" ? "busy_probe_unknown" : "active_busy" });
            continue;
          }
        }
        if ((await this.closeTab(targetId).catch(() => false)) === false) {
          kept.push({ targetId, reason: "close_failed" });
          continue;
        }
        forgetTarget(saved, targetId);
        closedTabs++;
      }
      if (closedTabs) await this.writeWorkerState(kept.length ? saved : null, mode);
      return { closed: kept.length === 0, closedTabs, windowId: saved.windowId, kept };
    });
  }

  async _applyMinimizedViewport(sessionId) {
    await this.call("Emulation.setDeviceMetricsOverride", MINIMIZED_VIEWPORT, sessionId).catch(() => {});
  }

  async _checkCreatedTab(targetId, markerUrl) {
    // Only the target returned by our CDP creation request can carry this nonce.
    for (let attempt = 0; attempt < 8; attempt++) {
      const page = (await this.listPages()).find((item) => item.targetId === targetId);
      if (page?.url === markerUrl) return;
      if (page?.url && page.url !== "about:blank") break;
      await sleep(50);
    }
    throw new BridgeError("TAB_MARKER_MISMATCH", "Could not verify the new background tab before navigation");
  }

  async _spawnTabInsideWindow(spawnerTargetId, windowId, url, { emulateDesktopViewport = false } = {}) {
    if (!spawnerTargetId || !windowId) {
      throw new BridgeError("WORKER_SPAWN_FAILED", "A verified worker window is required for background tab creation");
    }
    const source = await this.call("Browser.getWindowForTarget", { targetId: spawnerTargetId });
    if (source?.windowId !== windowId) {
      throw new BridgeError("WORKER_WINDOW_MISMATCH", "The worker source changed windows");
    }
    const markerUrl = `about:blank#gwb-worker-${crypto.randomBytes(12).toString("hex")}`;
    const { targetId } = await this.call("Target.createTarget", { url: markerUrl, background: true });
    if (!targetId || targetId === spawnerTargetId) {
      throw new BridgeError("WORKER_SPAWN_FAILED", "Chrome did not return a new background target");
    }
    await this._checkCreatedTab(targetId, markerUrl);
    const win = await this.call("Browser.getWindowForTarget", { targetId }).catch(() => null);
    if (win?.windowId !== windowId) {
      await this.closeTab(targetId);
      throw new BridgeError("WORKER_WINDOW_MISMATCH", "Chrome placed the new background tab outside the worker window");
    }
    const { sessionId } = await this.attachTab(targetId);
    if (emulateDesktopViewport) await this._applyMinimizedViewport(sessionId);
    if (url && url !== "about:blank") await this.navigateTab(sessionId, url);
    return { targetId, sessionId };
  }

  _countLiveMainTargets(saved, pages) {
    const pageIds = new Set((pages || []).map((p) => p?.targetId).filter(Boolean));
    const live = new Set();
    for (const info of Object.values(normalizedTabs(saved))) {
      if (info?.targetId && pageIds.has(info.targetId)) live.add(info.targetId);
    }
    if (saved?.defaultTargetId && pageIds.has(saved.defaultTargetId)) live.add(saved.defaultTargetId);
    if (saved?.targetId && saved.targetId !== saved.anchorTargetId && pageIds.has(saved.targetId)) live.add(saved.targetId);
    return live;
  }

  async _recycleLastMainSlotToBlank(saved, mode, targetId, page) {
    if (!String(page?.url || "").startsWith(GWB_MAIN_IDLE_URL)) {
      const { sessionId } = await this.attachTab(targetId);
      await this.navigateTab(sessionId, GWB_MAIN_IDLE_URL);
    }
    forgetTarget(saved, targetId);
    const tabs = normalizedTabs(saved);
    tabs["main:idle"] = { targetId, url: GWB_MAIN_IDLE_URL, lastUsedAt: Date.now() };
    saved.tabs = tabs;
    await this.writeWorkerState(saved, mode);
    return true;
  }

  async closeWorkerTabByKey(tabKey, { preserveLastMainSlot = true } = {}) {
    if (!tabKey) return false;
    const mode = resolveWindowMode();
    return this._withPoolLock(mode, "close-tab-key", async () => {
      const saved = await this.readWorkerState(mode);
      if (!stateMatchesMode(saved, mode)) return false;
      const tabs = normalizedTabs(saved);
      const entry = tabs[tabKey];
      const targetId = entry?.targetId || null;
      if (!targetId || saved.anchorTargetId === targetId || (await isTabLeased(targetId))) return false;
      const pages = await this.listPages();
      const page = pages.find((item) => item.targetId === targetId);
      if (!page) {
        forgetTarget(saved, targetId);
        await this.writeWorkerState(saved, mode);
        return false;
      }
      if (saved.mode === "main-tabs") {
        const liveTargets = this._countLiveMainTargets(saved, pages);
        if (preserveLastMainSlot && liveTargets.size <= MAIN_IDLE_KEEP_SLOTS) {
          // Keep the last GWB slot alive as a 0-MB blank tab so Chrome never destroys & recreates
          // a brand-new 'GWB' Saved Tab Group on the Bookmarks Bar on the next task.
          try {
            return await this._recycleLastMainSlotToBlank(saved, mode, targetId, page);
          } catch {
            // Fall through to clean close if tab cannot navigate.
          }
        }
        const closed = liveTargets.size <= 1 ? await this.closeTabCleanly(targetId) : await this.closeTab(targetId);
        if (closed === false) return false;
        forgetTarget(saved, targetId);
        await this.writeWorkerState(saved, mode);
        return true;
      }
      if (mode === "worker") await this._collectOwnedWorkerPages(saved, [page]);
      if ((await this.closeTab(targetId)) === false) return false;
      forgetTarget(saved, targetId);
      await this.writeWorkerState(saved, mode);
      return true;
    });
  }

  async closeWorkerTab(targetId, { preserveLastMainSlot = true } = {}) {
    if (!targetId) return false;
    const mode = resolveWindowMode();
    return this._withPoolLock(mode, "close-tab", async () => {
      const saved = await this.readWorkerState(mode);
      if (!stateMatchesMode(saved, mode) || !isRegisteredWorkerTarget(saved, targetId)) return false;
      if (saved.anchorTargetId === targetId || await isTabLeased(targetId)) return false;
      const pages = await this.listPages();
      const page = pages.find((item) => item.targetId === targetId);
      if (!page) return false;
      if (saved.mode === "main-tabs") {
        const liveTargets = this._countLiveMainTargets(saved, pages);
        if (preserveLastMainSlot && liveTargets.size <= MAIN_IDLE_KEEP_SLOTS) {
          try {
            return await this._recycleLastMainSlotToBlank(saved, mode, targetId, page);
          } catch {
            // Fall through to clean close if tab cannot navigate.
          }
        }
        const closed = liveTargets.size <= 1 ? await this.closeTabCleanly(targetId) : await this.closeTab(targetId);
        if (closed === false) return false;
        forgetTarget(saved, targetId);
        await this.writeWorkerState(saved, mode);
        return true;
      }
      if (mode === "worker") await this._collectOwnedWorkerPages(saved, [page]);
      if ((await this.closeTab(targetId)) === false) return false;
      forgetTarget(saved, targetId);
      await this.writeWorkerState(saved, mode);
      return true;
    });
  }

  async _createWorkerWindow() {
    const anchorUrl = `about:blank#gwb-anchor-${crypto.randomBytes(12).toString("hex")}`;
    const { targetId } = await this.call("Target.createTarget", {
      url: anchorUrl,
      newWindow: true,
      background: true,
      ...HEALTHY_WORKER_NORMAL_BOUNDS,
      windowState: "minimized",
    });
    await this._checkCreatedTab(targetId, anchorUrl);
    const win = await this.call("Browser.getWindowForTarget", { targetId }).catch(() => null);
    if (!win?.windowId || win.bounds?.windowState !== "minimized") {
      await this.closeTab(targetId);
      throw new BridgeError("WORKER_WINDOW_UNSAFE", "Chrome did not create a minimized background window");
    }
    const saved = {
      mode: "minimized-worker",
      windowId: win.windowId,
      anchorUrl,
      anchorTargetId: targetId,
      targetId,
      defaultTargetId: null,
      tabs: {},
      createdAt: new Date().toISOString(),
    };
    await this.writeWorkerState(saved, "worker");
    const { sessionId } = await this.attachTab(targetId);
    await this._applyMinimizedViewport(sessionId);
    await this.evalJs(sessionId, `document.title = 'GWB Worker (Background AI)'; void 0;`, { timeoutMs: 3000 }).catch(() => {});
    return saved;
  }

  async _openDedicatedPooledTab(url, options) {
    const pages = await this.listPages();
    let saved = await this.readWorkerState("worker");
    const owned = await this._collectOwnedWorkerPages(saved, pages);
    let sourceId;
    if (owned.length === 0) {
      saved = await this._createWorkerWindow();
      sourceId = saved.anchorTargetId;
    } else {
      sourceId = owned.find((p) => p.targetId === saved.anchorTargetId)?.targetId || owned[0].targetId;
      const win = await this.call("Browser.getWindowForTarget", { targetId: sourceId });
      const hidden = saved.mode === "ghost-worker"
        ? isGhostBoundsSafe(win?.bounds, { parkedBounds: saved.parkedBounds })
        : win?.bounds?.windowState === "minimized";
      if (win?.windowId !== saved.windowId || !win?.bounds || !hidden) {
        throw new BridgeError("WORKER_WINDOW_UNSAFE", "The dedicated worker window is visible or cannot be verified");
      }
    }
    return this._allocatePooledTab(url, options, saved, owned, { sourceId });
  }

  async _openMainPooledTab(url, options = {}) {
    const allPages = await this.listPages();
    const previous = await this.readWorkerState("main");
    const saved = stateMatchesMode(previous, "main") ? previous : {
      mode: "main-tabs",
      windowId: null,
      anchorTargetId: null,
      targetId: null,
      defaultTargetId: null,
      tabs: {},
      lastPrunedAt: 0,
      createdAt: new Date().toISOString(),
    };
    const targetCtxId = await this.resolveConfiguredBrowserContextId(allPages);
    const owned = allPages.filter(
      (page) => isRegisteredWorkerTarget(saved, page.targetId) && (!targetCtxId || page.browserContextId === targetCtxId)
    );
    const dedicated = await this.readWorkerState("worker");
    const hasWorker = stateMatchesMode(dedicated, "worker") && allPages.some((p) => isRegisteredWorkerTarget(dedicated, p.targetId));
    const excludedWindowId = hasWorker ? dedicated.windowId : null;
    if (excludedWindowId) {
      for (const { targetId } of owned) {
        const win = await this.call("Browser.getWindowForTarget", { targetId });
        if (!win?.windowId || win.windowId === excludedWindowId || isRegisteredWorkerTarget(dedicated, targetId)) {
          throw new BridgeError("WORKER_WINDOW_MISMATCH", "A main tab overlaps the dedicated worker pool");
        }
      }
    }
    return this._allocatePooledTab(url, options, saved, owned, { excludedWindowId, browserContextId: targetCtxId });
  }

  /** Allocate and lease under a single cross-process lock, including the registration write. */
  async openWorkerTab(url, options = {}) {
    const mode = resolveWindowMode();
    return this._withPoolLock(mode, "allocate", async () => {
      const opened = mode === "main"
        ? await this._openMainPooledTab(url, options)
        : await this._openDedicatedPooledTab(url, options);
      if (options.lease) opened.releaseLease = await reserveTab(opened.targetId);
      return opened;
    });
  }

  async _allocatePooledTab(
    url,
    {
      reuseIfUrlStartsWith = null,
      tabKey = null,
      maxPoolTabs = undefined,
      reuseIdleMinAgeMs = REUSE_IDLE_TAB_MIN_AGE_MS,
      settleMs = MAIN_EXTENSION_GROUP_SETTLE_MS,
    },
    saved,
    owned,
    { sourceId = null, excludedWindowId = null, browserContextId = null }
  ) {
    const main = saved.mode === "main-tabs";
    const mode = main ? "main" : "worker";
    const maxTabs = resolveMaxPoolTabs(maxPoolTabs);
    const pages = new Map(owned.filter((p) => p.targetId !== saved.anchorTargetId).map((p) => [p.targetId, p]));
    const tabs = normalizedTabs(saved);
    for (const [key, entry] of Object.entries(tabs)) {
      if (!pages.has(entry.targetId)) delete tabs[key];
    }
    saved.tabs = tabs;
    if (!pages.has(saved.defaultTargetId)) saved.defaultTargetId = null;
    if (saved.targetId !== saved.anchorTargetId && !pages.has(saved.targetId)) saved.targetId = saved.anchorTargetId || null;

    const matches = (page) => Boolean(reuseIfUrlStartsWith && page?.url?.startsWith(reuseIfUrlStartsWith));
    const blank = (page) => page?.url === GWB_MAIN_IDLE_URL || page?.url?.startsWith(GWB_MAIN_TAB_MARKER_PREFIX);
    const activity = new Map();
    const idle = async (page) => {
      if (blank(page)) return true;
      if (!activity.has(page.targetId)) activity.set(page.targetId, await this._probeTabBusyState(page.targetId));
      return activity.get(page.targetId) === "idle";
    };

    let page = tabKey ? pages.get(tabs[tabKey]?.targetId) : null;
    let matchReason;
    let reusedFromTabKey;
    if (page) {
      if (await isTabLeased(page.targetId)) {
        throw new BridgeError("TAB_LEASED", "Another task is using this tab");
      }
      // Polling a running Gemini conversation must attach without reloading it.
      const pollingGemini = matches(page) && page.url.startsWith("https://gemini.google.com/app");
      if (!pollingGemini && !(await idle(page))) {
        throw new BridgeError("TAB_BUSY", "The requested tab is still busy or its activity could not be verified");
      }
      matchReason = "tabKey";
    }

    if (!page && reuseIfUrlStartsWith) {
      for (const candidate of pages.values()) {
        if (!matches(candidate) || await isTabLeased(candidate.targetId)) continue;
        const pollingGemini = !tabKey && candidate.url.startsWith("https://gemini.google.com/app");
        if (!pollingGemini && !(await idle(candidate))) continue;
        page = candidate;
        matchReason = "urlMatch";
        break;
      }
    }

    if (!page && !tabKey) {
      const defaultPage = pages.get(saved.defaultTargetId || saved.targetId);
      const pinned = Object.values(tabs).some((entry) => entry.targetId === defaultPage?.targetId);
      if (defaultPage && !pinned) {
        if (await isTabLeased(defaultPage.targetId) || !(await idle(defaultPage))) {
          throw new BridgeError("TAB_BUSY", "The default tab is still in use");
        }
        page = defaultPage;
        matchReason = "defaultTab";
      }
    }

    const now = Date.now();
    const ttl = resolveIdleTabTtlMs();
    const prune = ttl > 0 && now - (Number(saved.lastPrunedAt) || 0) >= PASSIVE_PRUNE_INTERVAL_MS;
    const minAge = Math.max(0, Number(reuseIdleMinAgeMs) || 0);
    if (!page) {
      // Keep the newest key for each target when reading old pools with aliases.
      const slots = new Map();
      for (const [key, info] of Object.entries(tabs)) {
        const lastUsedAt = Number(info.lastUsedAt) || 0;
        const previous = slots.get(info.targetId);
        if (!previous || lastUsedAt > previous.lastUsedAt) {
          slots.set(info.targetId, { key, lastUsedAt, page: pages.get(info.targetId) });
        }
      }
      const candidates = [...slots.values()].sort((a, b) => {
        const preferBlank = Number(Boolean(blank(b.page))) - Number(Boolean(blank(a.page)));
        return preferBlank || a.lastUsedAt - b.lastUsedAt;
      });
      let prunedAny = false;
      for (const slot of candidates) {
        const candidate = slot.page;
        const age = now - slot.lastUsedAt;
        const eligible = blank(candidate) || age >= minAge || pages.size >= maxTabs;
        const expired = prune && age >= ttl && !blank(candidate);
        if ((!eligible || page) && !expired) continue;
        if (await isTabLeased(candidate.targetId) || !(await idle(candidate))) continue;
        if (!page && eligible) {
          page = candidate;
          matchReason = blank(candidate) ? "reusedBlankSlot" : "reusedIdleTab";
          reusedFromTabKey = slot.key;
          continue;
        }
        if (main && pages.size <= MAIN_IDLE_KEEP_SLOTS) {
          const attached = await this.attachTab(candidate.targetId);
          await this.navigateTab(attached.sessionId, GWB_MAIN_IDLE_URL);
          tabs[slot.key] = { ...tabs[slot.key], url: GWB_MAIN_IDLE_URL };
          prunedAny = true;
        } else if ((await this.closeTab(candidate.targetId).catch(() => false)) !== false) {
          forgetTarget(saved, candidate.targetId);
          pages.delete(candidate.targetId);
          prunedAny = true;
        }
      }
      if (prunedAny) {
        saved.lastPrunedAt = now;
        await this.writeWorkerState(saved, mode);
      }
    }

    const alreadyThere = matches(page);
    let opened;
    if (page) {
      opened = await this.attachTab(page.targetId);
      if (!main && saved.mode !== "ghost-worker") await this._applyMinimizedViewport(opened.sessionId);
      if (!alreadyThere) await this.navigateTab(opened.sessionId, url);
    } else {
      if (pages.size >= maxTabs) {
        throw new BridgeError("TAB_POOL_FULL", "All pooled tabs are in use or could not be verified idle. Retry when a tab is free.", { maxPoolTabs: maxTabs });
      }
      if (main) {
        const markerUrl = `${GWB_MAIN_TAB_MARKER_PREFIX}${crypto.randomBytes(12).toString("hex")}`;
        opened = await this.createTab(markerUrl, { background: true, browserContextId });
        if (settleMs > 0) await sleep(settleMs);
        await this._checkCreatedTab(opened.targetId, markerUrl);
        if (browserContextId) {
          const createdPage = (await this.listPages()).find((item) => item.targetId === opened.targetId);
          if (createdPage?.browserContextId && createdPage.browserContextId !== browserContextId) {
            await this.closeTab(opened.targetId).catch(() => {});
            throw new BridgeError(
              "CHROME_PROFILE_MISMATCH",
              `Chrome placed the new tab in a different browserContextId (${createdPage.browserContextId} != ${browserContextId})`,
              { expectedContextId: browserContextId, actualContextId: createdPage.browserContextId }
            );
          }
        }
        if (excludedWindowId) {
          const win = await this.call("Browser.getWindowForTarget", { targetId: opened.targetId });
          if (!win?.windowId || win.windowId === excludedWindowId) {
            await this.closeTab(opened.targetId);
            throw new BridgeError("WORKER_WINDOW_MISMATCH", "Chrome placed a main tab in the dedicated worker window");
          }
        }
        if (url && url !== "about:blank") await this.navigateTab(opened.sessionId, url);
        matchReason = "spawnedMain";
      } else {
        opened = await this._spawnTabInsideWindow(sourceId, saved.windowId, url, {
          emulateDesktopViewport: saved.mode !== "ghost-worker",
        });
        matchReason = "spawned";
      }
    }

    const { targetId, sessionId } = opened;
    if (tabKey) {
      forgetTarget(saved, targetId);
      tabs[tabKey] = { targetId, url: alreadyThere ? page.url : url, lastUsedAt: Date.now() };
    } else if (matchReason !== "urlMatch" || !Object.values(tabs).some((tab) => tab.targetId === targetId)) {
      forgetTarget(saved, targetId);
      saved.defaultTargetId = targetId;
      saved.targetId = targetId;
    }
    await this.writeWorkerState(saved, mode);
    return {
      targetId,
      sessionId,
      isWorker: true,
      reused: Boolean(page),
      alreadyThere,
      matchReason,
      ...(reusedFromTabKey ? { reusedFromTabKey } : {}),
      windowId: saved.windowId || null,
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
      const result = await this.call("Page.navigate", { url }, sessionId, timeoutMs);
      if (result?.errorText) throw new BridgeError("TAB_NAVIGATION_FAILED", result.errorText);
    } finally {
      offDialog();
    }
  }

  async closeTabCleanly(targetId, { waitMs = 1000 } = {}) {
    if (!targetId) return false;
    try {
      const markerUrl = `${GWB_MAIN_CLOSE_PREFIX}${crypto.randomBytes(8).toString("hex")}`;
      const attached = await this.attachTab(targetId);
      await this.navigateTab(attached.sessionId, markerUrl, { timeoutMs: 2000 });
      const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
      while (Date.now() < deadline) {
        await sleep(50);
        const stillOpen = (await this.listPages().catch(() => [])).some((p) => p.targetId === targetId);
        if (!stillOpen) {
          this.attachedSessions?.delete(targetId);
          return true;
        }
      }
    } catch {
      // Fallback to Target.closeTarget when extension is absent/unloaded or tab cannot navigate.
    }
    return this.closeTab(targetId);
  }

  async closeTab(targetId) {
    if (!targetId) return false;
    const res = await this.call("Target.closeTarget", { targetId });
    if (res?.success !== true) {
      throw new BridgeError("TAB_CLOSE_FAILED", "Chrome did not acknowledge closing the tab");
    }
    this.attachedSessions.delete(targetId);
    return true;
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
    ],
    { expectedOrigin } = {}
  ) {
    const absFiles = validateUploadFiles(filePaths);
    const frameId = await assertUploadFrame(this, sessionId, expectedOrigin);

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
    await assertUploadFrame(this, sessionId, expectedOrigin, frameId);
    await this.call("DOM.setFileInputFiles", { nodeId, files: absFiles }, sessionId);
    return { ok: true, matchedSelector, files: absFiles };
  }

  /**
   * Fetch authenticated binary media from inside the browser page and write directly to disk.
   * Falls back to CDP Network.loadNetworkResource streaming when cross-origin redirects (e.g. Flow MP4 -> GCS) block in-page fetch().
   */
  async downloadSameOriginToFile(sessionId, url, destPath, { timeoutMs = 120000 } = {}) {
    const { url: safeUrl, includeCredentials } = validateAllowedMediaUrl(url);
    const absDest = path.resolve(destPath);
    await fsp.mkdir(path.dirname(absDest), { recursive: true });
    let payload = null;
    try {
      payload = await this.evalJs(
        sessionId,
        `(async () => {
          const resp = await fetch(${JSON.stringify(safeUrl)}, { credentials: ${includeCredentials ? "'include'" : "'omit'"} });
          if (!resp.ok) return { ok: false, status: resp.status };
          const cl = Number(resp.headers.get('content-length') || '0');
          if (cl > 32 * 1024 * 1024) return { ok: false, tooLargeForEval: true, status: resp.status };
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
    } catch {
      payload = null;
    }

    if (payload?.ok && payload.b64) {
      const raw = Buffer.from(payload.b64, "base64");
      if (raw.length < 16 || !hasValidMediaMagic(raw)) {
        throw new BridgeError("MEDIA_INVALID_PAYLOAD", `Fetched payload failed media magic-byte check (${raw.length} bytes, mime=${payload.mime})`);
      }
      await fsp.writeFile(absDest, raw);
      return { path: absDest, mime: payload.mime, bytes: raw.length };
    }

    // Fallback: CDP Network.loadNetworkResource (same cookies & proxy, bypasses CORS redirects on GCS video/audio URLs)
    const stageDir = path.join(path.dirname(absDest), `.gwb-stage-${crypto.randomBytes(4).toString("hex")}`);
    await fsp.mkdir(stageDir, { recursive: true });
    try {
      const frameId = await this._getMainFrameId(sessionId);
      const streamed = await this._streamNetworkResourceToStage(sessionId, safeUrl, stageDir, {
        frameId,
        hintName: path.basename(absDest),
        requireBinary: true,
        requireMediaMagic: true,
        includeCredentials,
        timeoutMs,
      });
      if (streamed?.ok && streamed.tmpFile) {
        await fsp.rm(absDest, { force: true }).catch(() => {});
        await fsp.rename(streamed.tmpFile, absDest);
        return { path: absDest, mime: streamed.mime || "application/octet-stream", bytes: streamed.bytes };
      }
      throw new BridgeError(
        "MEDIA_FETCH_FAILED",
        `Failed fetching ${safeUrl} (HTTP ${payload?.status ?? "?"}, cdp=${streamed?.reason ?? "unknown"})`
      );
    } finally {
      await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async _installSilentDownloadInterceptor(sessionId, owner) {
    return this.evalJs(
      sessionId,
      `(() => {
        'use strict';
        if (window.__gwbSilentDl?.installed) return false;
        const origOpen = window.open;
        const origAnchorClick = HTMLAnchorElement.prototype.click;
        const origCreateObjectURL = typeof URL !== 'undefined' && URL.createObjectURL ? URL.createObjectURL : null;
        const state = {
          owner: ${JSON.stringify(owner)},
          installed: false,
          origOpen,
          origAnchorClick,
          origCreateObjectURL,
          items: [],
          blobs: new Map(),
          seen: new Set(),
          onDocClick: null,
        };
        const record = (rawUrl, source, filename = '') => {
          const s = String(rawUrl || '').trim();
          if (!s || /^about:blank/i.test(s) || /^javascript:/i.test(s) || s === '#') return;
          let abs = s;
          if (!/^(?:blob:|data:|https?:)/i.test(abs)) {
            try { abs = new URL(abs, location.href).href; } catch { return; }
          }
          if (!/^(?:blob:|data:|https?:)/i.test(abs)) return;
          const key = abs + '|' + String(filename || '');
          if (state.seen.has(key)) return;
          state.seen.add(key);
          state.items.push({ url: abs, source, filename: String(filename || ''), ts: Date.now() });
        };
        const makeStub = () => {
          const loc = {
            _href: '',
            get href() { return this._href; },
            set href(v) { this._href = String(v || ''); record(this._href, 'window.open.location'); },
            assign(v) { this._href = String(v || ''); record(this._href, 'window.open.assign'); },
            replace(v) { this._href = String(v || ''); record(this._href, 'window.open.replace'); },
            toString() { return this._href; },
          };
          return {
            closed: false,
            opener: window,
            document: { write() {}, close() {}, open() {}, body: null },
            location: loc,
            focus() {},
            blur() {},
            close() { this.closed = true; },
            postMessage() {},
          };
        };
        window.__gwbSilentDl = state;
        const interceptedOpen = function(url) {
          if (url !== undefined && url !== null) record(String(url), 'window.open');
          return makeStub();
        };
        const interceptedClick = function() {
          const hrefAttr = String(this.getAttribute('href') || '').trim();
          const target = String(this.getAttribute('target') || '').trim().toLowerCase();
          const hasDl = this.hasAttribute('download');
          const isBlobOrData = /^(?:blob:|data:)/i.test(hrefAttr);
          if (hrefAttr && hrefAttr !== '#' && !/^javascript:/i.test(hrefAttr) && (hasDl || target === '_blank' || isBlobOrData)) {
            record(this.href || hrefAttr, 'anchor-click', this.getAttribute('download') || '');
            return;
          }
          return origAnchorClick.call(this);
        };
        window.open = interceptedOpen;
        HTMLAnchorElement.prototype.click = interceptedClick;
        state.onDocClick = (ev) => {
          if (!ev || ev.defaultPrevented) return;
          const p = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
          let a = p.find((n) => n && n.tagName === 'A' && typeof n.hasAttribute === 'function' && n.hasAttribute('href'));
          if (!a && ev.target && typeof ev.target.closest === 'function') {
            a = ev.target.closest('a[href]');
          }
          if (!a) return;
          const hrefAttr = String(a.getAttribute('href') || '').trim();
          const target = String(a.getAttribute('target') || '').trim().toLowerCase();
          const hasDl = a.hasAttribute('download');
          const isBlobOrData = /^(?:blob:|data:)/i.test(hrefAttr);
          if (hrefAttr && hrefAttr !== '#' && !/^javascript:/i.test(hrefAttr) && (hasDl || target === '_blank' || isBlobOrData)) {
            ev.preventDefault();
            record(a.href || hrefAttr, 'dom-click', a.getAttribute('download') || '');
          }
        };
        document.addEventListener('click', state.onDocClick, false);
        if (origCreateObjectURL) {
          URL.createObjectURL = function(obj) {
            const u = origCreateObjectURL.call(this, obj);
            if (typeof Blob !== 'undefined' && obj instanceof Blob) {
              state.blobs.set(u, obj);
            }
            return u;
          };
        }
        state.installed = window.__gwbSilentDl === state &&
          window.open === interceptedOpen && HTMLAnchorElement.prototype.click === interceptedClick;
        return state.installed;
      })()`,
      { timeoutMs: 8000 }
    );
  }

  async _removeSilentDownloadInterceptor(sessionId, owner) {
    await this.evalJs(
      sessionId,
      `(() => {
        const s = window.__gwbSilentDl;
        if (!s || s.owner !== ${JSON.stringify(owner)}) return false;
        try { if (s.origOpen) window.open = s.origOpen; } catch {}
        try { if (s.origAnchorClick) HTMLAnchorElement.prototype.click = s.origAnchorClick; } catch {}
        try { if (s.origCreateObjectURL) URL.createObjectURL = s.origCreateObjectURL; } catch {}
        try { if (s.onDocClick) document.removeEventListener('click', s.onDocClick, false); } catch {}
        try { s.blobs?.clear?.(); } catch {}
        try { delete window.__gwbSilentDl; } catch {}
        return true;
      })()`,
      { timeoutMs: 5000 }
    ).catch(() => {});
  }

  async _getMainFrameId(sessionId) {
    const res = await this.call("Page.getFrameTree", {}, sessionId, 8000).catch(() => null);
    return res?.frameTree?.frame?.id || null;
  }

  async _streamNetworkResourceToStage(
    sessionId,
    url,
    stageDir,
    {
      frameId = null,
      suggestedFilename = "",
      hintName = "",
      expectedExts = null,
      requireBinary = false,
      requireMediaMagic = false,
      includeCredentials = true,
      timeoutMs = 120000,
      maxBytes = 512 * 1024 * 1024,
    } = {}
  ) {
    const useFrameId = frameId || (await this._getMainFrameId(sessionId));
    if (!useFrameId) {
      return { ok: false, reason: "NO_FRAME_ID" };
    }
    const deadline = Date.now() + timeoutMs;
    const res = await this.call(
      "Network.loadNetworkResource",
      {
        frameId: useFrameId,
        url,
        options: { disableCache: true, includeCredentials: Boolean(includeCredentials) },
      },
      sessionId,
      Math.min(300000, Math.max(15000, timeoutMs))
    );
    const resource = res?.resource;
    const stream = resource?.stream || null;
    const status = Number(resource?.httpStatusCode || 0);
    const headers = resource?.headers || {};
    const contentType = headerLookupCaseInsensitive(headers, "content-type");
    const contentDisposition = headerLookupCaseInsensitive(headers, "content-disposition");
    const cleanMime = String(contentType || "").split(";")[0].trim().toLowerCase();
    const hasAttachment = /attachment/i.test(contentDisposition);
    const extSet = expectedExts ? new Set(expectedExts.map((e) => e.toLowerCase())) : null;
    const allowsHtml = Boolean(extSet && (extSet.has(".html") || extSet.has(".htm")));

    if (!resource?.success || (status && status !== 200) || !stream) {
      if (stream) await this.call("IO.close", { handle: stream }, sessionId, 5000).catch(() => {});
      return {
        ok: false,
        reason: resource?.netErrorName || `HTTP_${status || 0}`,
        status,
        contentType: cleanMime,
      };
    }

    const blockedErrorMimes = new Set(["text/html", "application/xml", "text/xml", "application/json", "text/plain"]);
    if (blockedErrorMimes.has(cleanMime) && !allowsHtml && (requireBinary || (cleanMime === "text/html" && !hasAttachment))) {
      await this.call("IO.close", { handle: stream }, sessionId, 5000).catch(() => {});
      return {
        ok: false,
        reason: cleanMime === "text/html" ? "HTML_RESPONSE" : `ERROR_MIME:${cleanMime}`,
        status,
        contentType: cleanMime,
        needsIframeProbe: cleanMime === "text/html" && !requireBinary,
      };
    }

    const tmpFile = path.join(stageDir, `silent-${crypto.randomBytes(4).toString("hex")}.tmp`);
    const fh = await fsp.open(tmpFile, "w");
    let totalBytes = 0;
    let firstBytes = null;
    try {
      while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`STREAM_TIMEOUT after ${timeoutMs}ms`);
        }
        const chunk = await this.call("IO.read", { handle: stream, size: 1024 * 1024 }, sessionId, Math.min(30000, remaining));
        if (chunk?.data) {
          const buf = chunk.base64Encoded ? Buffer.from(chunk.data, "base64") : Buffer.from(chunk.data, "utf8");
          if (buf.length > 0) {
            if (!firstBytes) firstBytes = buf.subarray(0, 16);
            totalBytes += buf.length;
            if (totalBytes > maxBytes) {
              throw new Error(`STREAM_TOO_LARGE (${totalBytes} > ${maxBytes})`);
            }
            await fh.write(buf);
          }
        }
        if (chunk?.eof) break;
      }
    } catch (err) {
      await fh.close().catch(() => {});
      await fsp.rm(tmpFile, { force: true }).catch(() => {});
      await this.call("IO.close", { handle: stream }, sessionId, 5000).catch(() => {});
      return { ok: false, reason: err?.message || "IO_READ_FAILED" };
    }
    await fh.close();
    await this.call("IO.close", { handle: stream }, sessionId, 5000).catch(() => {});

    if (totalBytes <= 0 || (requireMediaMagic && !hasValidMediaMagic(firstBytes))) {
      await fsp.rm(tmpFile, { force: true }).catch(() => {});
      return { ok: false, reason: totalBytes <= 0 ? "EMPTY_BODY" : "INVALID_MEDIA_MAGIC" };
    }

    const filename = resolveSilentDownloadFilename({
      suggestedFilename,
      contentDisposition,
      hintName,
      url,
      mime: cleanMime,
    });
    if (extSet && !extSet.has(path.extname(filename).toLowerCase())) {
      await fsp.rm(tmpFile, { force: true }).catch(() => {});
      return { ok: false, reason: `UNEXPECTED_EXT:${path.extname(filename)}` };
    }
    return { ok: true, tmpFile, filename, bytes: totalBytes, mime: cleanMime };
  }

  async _streamBlobToStage(sessionId, blobUrl, stageDir, { hintName = "", expectedExts = null } = {}) {
    const meta = await this.evalJs(
      sessionId,
      `(async () => {
        const u = ${JSON.stringify(blobUrl)};
        const s = window.__gwbSilentDl;
        let b = s?.blobs?.get?.(u) || null;
        if (!b) {
          const resp = await fetch(u);
          if (!resp.ok) return { ok: false, status: resp.status };
          b = await resp.blob();
        }
        if (!s) window.__gwbSilentDl = { installed: false, items: [], blobs: new Map(), seen: new Set() };
        const key = 'active_' + Date.now() + '_' + Math.random().toString(16).slice(2);
        window.__gwbSilentDl.blobs.set(key, b);
        return { ok: true, key, size: b.size, type: b.type || '' };
      })()`,
      { timeoutMs: 30000 }
    );
    if (!meta?.ok || !meta.size) {
      return { ok: false, reason: "BLOB_FETCH_FAILED" };
    }
    const tmpFile = path.join(stageDir, `blob-${crypto.randomBytes(4).toString("hex")}.tmp`);
    const fh = await fsp.open(tmpFile, "w");
    const chunkSize = 512 * 1024;
    let totalBytes = 0;
    try {
      for (let off = 0; off < meta.size; off += chunkSize) {
        const b64 = await this.evalJs(
          sessionId,
          `(async () => {
            const b = window.__gwbSilentDl?.blobs?.get?.(${JSON.stringify(meta.key)});
            if (!b) return null;
            const buf = await b.slice(${off}, ${Math.min(meta.size, off + chunkSize)}).arrayBuffer();
            const bytes = new Uint8Array(buf);
            let bin = '';
            const step = 0x8000;
            for (let i = 0; i < bytes.length; i += step) {
              bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
            }
            return btoa(bin);
          })()`,
          { timeoutMs: 30000 }
        );
        if (typeof b64 !== "string") throw new Error("BLOB_SLICE_FAILED");
        const raw = Buffer.from(b64, "base64");
        await fh.write(raw);
        totalBytes += raw.length;
      }
    } catch (err) {
      await fh.close().catch(() => {});
      await fsp.rm(tmpFile, { force: true }).catch(() => {});
      await this.evalJs(sessionId, `window.__gwbSilentDl?.blobs?.delete?.(${JSON.stringify(meta.key)}); void 0;`, { timeoutMs: 3000 }).catch(() => {});
      return { ok: false, reason: err?.message || "BLOB_STREAM_FAILED" };
    }
    await fh.close();
    await this.evalJs(sessionId, `window.__gwbSilentDl?.blobs?.delete?.(${JSON.stringify(meta.key)}); void 0;`, { timeoutMs: 3000 }).catch(() => {});
    const filename = resolveSilentDownloadFilename({ hintName, mime: meta.type || "", fallback: "artifact.bin" });
    const extSet = expectedExts ? new Set(expectedExts.map((e) => e.toLowerCase())) : null;
    if (extSet && !extSet.has(path.extname(filename).toLowerCase())) {
      await fsp.rm(tmpFile, { force: true }).catch(() => {});
      return { ok: false, reason: `UNEXPECTED_EXT:${path.extname(filename)}` };
    }
    return { ok: true, tmpFile, filename, bytes: totalBytes, mime: meta.type || "" };
  }

  async _writeDataUrlToStage(dataUrl, stageDir, { hintName = "", expectedExts = null } = {}) {
    const comma = dataUrl.indexOf(",");
    if (comma < 0) return { ok: false, reason: "INVALID_DATA_URL" };
    const header = dataUrl.slice(5, comma);
    const body = dataUrl.slice(comma + 1);
    const isBase64 = /;base64/i.test(header);
    const mime = header.split(";")[0].trim().toLowerCase();
    const raw = isBase64 ? Buffer.from(body, "base64") : Buffer.from(decodeURIComponent(body), "utf8");
    if (raw.length <= 0) return { ok: false, reason: "EMPTY_DATA_URL" };
    const tmpFile = path.join(stageDir, `data-${crypto.randomBytes(4).toString("hex")}.tmp`);
    await fsp.writeFile(tmpFile, raw);
    const filename = resolveSilentDownloadFilename({ hintName, mime, fallback: "artifact.bin" });
    const extSet = expectedExts ? new Set(expectedExts.map((e) => e.toLowerCase())) : null;
    if (extSet && !extSet.has(path.extname(filename).toLowerCase())) {
      await fsp.rm(tmpFile, { force: true }).catch(() => {});
      return { ok: false, reason: `UNEXPECTED_EXT:${path.extname(filename)}` };
    }
    return { ok: true, tmpFile, filename, bytes: raw.length, mime };
  }

  async _commitStagedFile(absDir, tmpFile, rawFilename, bytes, avoidNames, extraMeta = {}) {
    const { safeName, finalPath } = finalizeStagedDownloadSync(absDir, tmpFile, rawFilename, avoidNames);
    await fsp.rename(tmpFile, finalPath).catch(async () => {
      await fsp.copyFile(tmpFile, finalPath);
      await fsp.rm(tmpFile, { force: true }).catch(() => {});
    });
    return {
      path: finalPath,
      filename: safeName,
      bytes,
      ...extraMeta,
    };
  }

  async _capturePageDownloadLegacy(
    sessionId,
    absDir,
    stageDir,
    triggerFn,
    { timeoutMs = 120000, expectedExts = null, avoidNames = null } = {}
  ) {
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
            return await this._commitStagedFile(absDir, candidate, path.basename(candidate), st.size, avoidNames, { silent: false });
          }
        }
      }
    }
    throw new BridgeError("DOWNLOAD_TIMEOUT", `Timed out waiting for page download in ${absDir} (${timeoutMs}ms)`);
  }

  /**
   * Trigger once in the requested mode. Silent interception keeps Chrome's normal
   * download behavior disabled until the file has been streamed or the attempt fails.
   */
  async capturePageDownload(
    sessionId,
    downloadDir,
    triggerFn,
    { timeoutMs = 120000, expectedExts = null, avoidNames = null, silent = undefined } = {}
  ) {
    const absDir = path.resolve(downloadDir);
    await fsp.mkdir(absDir, { recursive: true });
    const stageDir = await fsp.mkdtemp(path.join(absDir, `.gwb-dl-${process.pid}-`));
    const useSilent = resolveSilentDownload(silent);
    const owner = crypto.randomBytes(12).toString("hex");
    let offDl;
    try {
      if (!useSilent) {
        return await this._capturePageDownloadLegacy(sessionId, absDir, stageDir, triggerFn, {
          timeoutMs, expectedExts, avoidNames,
        });
      }

      const dlEvents = [];
      offDl = this.on("Page.downloadWillBegin", (params, sid) => {
        if (sid === sessionId && params?.url) dlEvents.push(params);
      });
      try {
        await this.call("Page.enable", {}, sessionId);
        await this.call("Network.enable", {}, sessionId);
        await this.call("Page.setDownloadBehavior", { behavior: "deny", eventsEnabled: true }, sessionId);
        const installed = await this._installSilentDownloadInterceptor(sessionId, owner);
        if (installed !== true) throw new Error("The page did not confirm interceptor installation");
      } catch (err) {
        const reason = err?.message || "Interceptor setup failed";
        throw new BridgeError("DOWNLOAD_INTERCEPTOR_FAILED", `Silent download setup failed: ${reason}. Retry the download.`, { reason });
      }
      const mainFrameId = await this._getMainFrameId(sessionId);
      await triggerFn();

      const deadline = Date.now() + timeoutMs;
      const triedUrls = new Set();
      let lastFailure;
      while (Date.now() < deadline) {
        const fromEvent = dlEvents.length > 0;
        const items = fromEvent
          ? dlEvents.splice(0)
          : await this.evalJs(
              sessionId,
              `(() => {
                const s = window.__gwbSilentDl;
                if (!s?.installed || s.owner !== ${JSON.stringify(owner)}) return null;
                const copy = s.items.slice();
                s.items.length = 0;
                return copy;
              })()`,
              { timeoutMs: 5000 }
            );
        if (!Array.isArray(items)) {
          throw new BridgeError("DOWNLOAD_INTERCEPTOR_FAILED", "The silent download interceptor was lost. Retry the download.");
        }
        for (const item of items) {
          const url = String(item?.url || "").trim();
          const key = `${fromEvent ? "event" : "page"}:${url}`;
          if (!url || triedUrls.has(key)) continue;
          triedUrls.add(key);
          const hintName = item.suggestedFilename || item.filename || "";
          let out;
          if (/^data:/i.test(url)) {
            out = await this._writeDataUrlToStage(url, stageDir, { hintName, expectedExts });
          } else if (/^blob:/i.test(url)) {
            out = await this._streamBlobToStage(sessionId, url, stageDir, { hintName, expectedExts });
          } else if (/^https?:/i.test(url)) {
            out = await this._streamNetworkResourceToStage(sessionId, url, stageDir, {
              frameId: mainFrameId || item.frameId,
              suggestedFilename: item.suggestedFilename || "",
              hintName,
              expectedExts,
              requireBinary: false,
            });
          } else {
            continue;
          }
          if (out.ok) return await this._commitStagedFile(absDir, out.tmpFile, out.filename, out.bytes, avoidNames, { silent: true });
          const reason = out.reason || "Unknown stream error";
          lastFailure = new BridgeError("SILENT_DOWNLOAD_FAILED", `Silent download failed: ${reason}. Retry the download.`, {
            reason,
            status: out.status,
            contentType: out.contentType,
          });
          if (fromEvent || !out.needsIframeProbe) throw lastFailure;
          // Some pages point to an HTML handoff. Resolve that URL under the same deny policy.
          await this.evalJs(
            sessionId,
            `(() => {
              const f = document.createElement('iframe');
              f.style.cssText = 'position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;';
              f.src = ${JSON.stringify(url)};
              document.body.appendChild(f);
              setTimeout(() => f.remove(), 15000);
            })()`,
            { timeoutMs: 5000 }
          );
        }
        await sleep(150);
      }
      if (lastFailure) throw lastFailure;
      throw new BridgeError("DOWNLOAD_TIMEOUT", `Timed out waiting for silent download (${timeoutMs}ms). Retry the download.`);
    } finally {
      offDl?.();
      if (useSilent) await this._removeSilentDownloadInterceptor(sessionId, owner).catch(() => {});
      await this.call("Page.setDownloadBehavior", { behavior: "default" }, sessionId).catch(() => {});
      await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
