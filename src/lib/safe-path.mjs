import fs from "node:fs";
import path from "node:path";

export const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
export const CMD_META_RE = /[&|<>^%!()"\r\n\0]/;
export const DRIVE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export const SECRET_FILENAME_PATTERNS = [
  /^\.env($|\.|rc$)/i,
  /^\.(npmrc|pypirc|netrc|git-credentials)$/i,
  /^id_(rsa|ed25519|ecdsa)/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.(jks|keystore)$/i,
  /credentials.*\.json$/i,
  /(client_secret|service[-_]?account|refresh[-_]?token|oauth[-_]?token).*\.(json|ya?ml|txt)$/i,
  /secrets?\.(json|ya?ml|toml|txt)$/i,
  /^daemon\.json$/i,
];

const SECRET_DIR_SEGMENTS_LOWER = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".google-web-bridge",
]);

const CONTENT_SECRET_RULES = [
  {
    kind: "private_key",
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
  },
  {
    kind: "github_token",
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/,
  },
  {
    kind: "github_pat",
    re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  },
  {
    kind: "aws_access_key",
    re: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    kind: "google_api_key",
    re: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    kind: "slack_token",
    re: /\bxox[baprs]-[0-9]{10,}-[A-Za-z0-9-]{10,}\b/,
  },
  {
    kind: "api_secret_key",
    re: /\bsk-(?:proj-|ant-|live-)?[A-Za-z0-9_-]{24,}\b/,
    ignoreRe: /^sk-(?:proj-|ant-|live-)?(?:x+|0+|test|demo|fake|dummy|sample|example|placeholder|your[_-])/i,
  },
];

function makePathError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Validate and sanitize a caller-supplied filename stem (no directory traversal or path separators).
 */
export function sanitizeFileStem(rawName, fallback, stripExtRe = null) {
  if (rawName === null || rawName === undefined || String(rawName).trim() === "") {
    return fallback;
  }
  const str = String(rawName).trim();
  if (/[\x00-\x1f\x7f]/.test(str)) {
    throw makePathError("INVALID_FILENAME", "Filename contains control characters");
  }
  if (str.includes("/") || str.includes("\\") || str.includes(":")) {
    throw makePathError(
      "INVALID_FILENAME",
      `Filename must be a plain basename without path separators or drive letters: ${JSON.stringify(str)}`
    );
  }
  if (str === "." || str === ".." || str.includes("..")) {
    throw makePathError("INVALID_FILENAME", `Filename contains disallowed traversal sequence: ${JSON.stringify(str)}`);
  }
  let stem = stripExtRe ? str.replace(stripExtRe, "") : str;
  stem = stem.replace(/[<>:"|?*]+/g, "_").replace(/[. ]+$/g, "").trim();
  if (!stem || stem === "." || stem === "..") {
    throw makePathError("INVALID_FILENAME", `Filename resolved to an empty or invalid name: ${JSON.stringify(str)}`);
  }
  if (WINDOWS_RESERVED_NAME_RE.test(stem)) {
    throw makePathError("INVALID_FILENAME", `Filename uses a reserved Windows device name: ${JSON.stringify(str)}`);
  }
  if (stem.length > 180) {
    stem = stem.slice(0, 180).replace(/[. ]+$/g, "");
  }
  return stem;
}

/**
 * Resolve a single basename strictly inside baseDir and assert containment via path.relative().
 */
export function resolveInsideDir(baseDir, fileName) {
  const absBase = path.resolve(baseDir);
  const name = String(fileName || "").trim();
  if (!name || /[\x00-\x1f\x7f]/.test(name)) {
    throw makePathError("INVALID_FILENAME", "Output filename is empty or contains control characters");
  }
  if (name.includes("/") || name.includes("\\") || name.includes(":") || path.basename(name) !== name) {
    throw makePathError("INVALID_FILENAME", `Output filename must be a plain basename: ${JSON.stringify(name)}`);
  }
  if (name === "." || name === ".." || name.includes("..") || /[. ]$/.test(name)) {
    throw makePathError("INVALID_FILENAME", `Output filename is invalid or contains traversal: ${JSON.stringify(name)}`);
  }
  if (WINDOWS_RESERVED_NAME_RE.test(name)) {
    throw makePathError("INVALID_FILENAME", `Output filename uses a reserved device name: ${JSON.stringify(name)}`);
  }
  const target = path.resolve(absBase, name);
  const rel = path.relative(absBase, target);
  if (
    !rel ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    path.isAbsolute(rel)
  ) {
    throw makePathError("INVALID_FILENAME", `Output path escapes target directory: ${JSON.stringify(name)}`);
  }
  return target;
}

/**
 * Normalize a project/bundle slug strictly to shell-safe ASCII [A-Za-z0-9._-]+.
 */
export function sanitizeSlug(raw, fallback = "project") {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.includes("..") || WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    return fallback;
  }
  return cleaned.slice(0, 120);
}

/**
 * Strictly validate a Google Drive folder path for CLI invocation (segments must match ^[A-Za-z0-9._-]+$).
 */
export function validateDriveFolderPath(folderPath) {
  const raw = String(folderPath ?? "").trim();
  if (!raw) {
    throw makePathError("INVALID_ARGUMENT", "Google Drive folderPath must not be empty");
  }
  if (/[\x00-\x1f\x7f\\]/.test(raw)) {
    throw makePathError("INVALID_ARGUMENT", `Google Drive folderPath contains invalid characters: ${JSON.stringify(raw)}`);
  }
  const parts = raw.split("/").filter(Boolean);
  if (parts.length === 0) {
    throw makePathError("INVALID_ARGUMENT", "Google Drive folderPath has no valid folder segments");
  }
  for (const seg of parts) {
    if (
      seg === "." ||
      seg === ".." ||
      seg.startsWith("-") ||
      seg.length > 128 ||
      !DRIVE_SEGMENT_RE.test(seg)
    ) {
      throw makePathError(
        "INVALID_ARGUMENT",
        `Invalid Google Drive folder segment ${JSON.stringify(seg)}: only [A-Za-z0-9._-] without leading '-' or '..' are allowed`
      );
    }
  }
  return parts.join("/");
}

/**
 * Parse a standard Antigravity/npm-style Windows .cmd shim so we can spawn the underlying executable
 * directly via execFile without invoking cmd.exe /c.
 */
export function parseWindowsCmdShim(content) {
  const lines = String(content || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^@?(?:rem\b|::)/i.test(l));
  const env = {};
  let execLine = null;
  for (const line of lines) {
    if (/^@?(?:setlocal|endlocal|echo\s+off)$/i.test(line)) continue;
    const setQuoted = line.match(/^@?set\s+"([A-Za-z_][A-Za-z0-9_]*)=(.*)"$/i);
    if (setQuoted) {
      env[setQuoted[1]] = setQuoted[2];
      continue;
    }
    const setPlain = line.match(/^@?set\s+([A-Za-z_][A-Za-z0-9_]*)=(.+)$/i);
    if (setPlain && !CMD_META_RE.test(setPlain[2])) {
      env[setPlain[1]] = setPlain[2];
      continue;
    }
    const cmdMatch = line.match(/^@?"([^"]+)"\s+(.*?)\s*%\*$/);
    if (cmdMatch) {
      if (execLine) return null; // unexpected multi-command batch script
      const exe = cmdMatch[1];
      const rawPrefix = cmdMatch[2].trim();
      const prefixArgs = [];
      if (rawPrefix) {
        const tokRe = /"([^"]*)"|(\S+)/g;
        let m;
        while ((m = tokRe.exec(rawPrefix)) !== null) {
          const tok = m[1] !== undefined ? m[1] : m[2];
          if (/[%&|<>^!()]/.test(tok)) return null;
          prefixArgs.push(tok);
        }
      }
      execLine = { exe, prefixArgs, env };
      continue;
    }
    return null;
  }
  return execLine;
}

/**
 * Reject control characters on all platforms and cmd.exe shell metacharacters whenever cmd.exe is involved.
 */
export function assertSafeCmdArgs(bin, args = [], { viaCmd = false } = {}) {
  const values = [bin, ...args].map((v) => String(v ?? ""));
  for (const val of values) {
    if (/[\r\n\0]/.test(val)) {
      throw makePathError("UNSAFE_COMMAND_ARG", "Command argument contains disallowed newline or null byte");
    }
    if (viaCmd && CMD_META_RE.test(val)) {
      throw makePathError(
        "UNSAFE_COMMAND_ARG",
        `Refusing to pass shell metacharacters to cmd.exe: ${JSON.stringify(val.slice(0, 80))}`
      );
    }
  }
}

/**
 * Return true when a local file path (or its realpath symlink target) looks like a credential/secret file.
 */
export function isSecretFilePath(filePath) {
  const candidates = [path.resolve(String(filePath || ""))];
  try {
    const real = fs.realpathSync(candidates[0]);
    if (real !== candidates[0]) candidates.push(real);
  } catch {}
  for (const cand of candidates) {
    const base = path.basename(cand);
    if (SECRET_FILENAME_PATTERNS.some((re) => re.test(base))) return true;
    const segs = cand.replace(/\\/g, "/").split("/").filter(Boolean);
    // Check parent directories for sensitive vaults (.ssh, .aws, .gnupg, .kube, .google-web-bridge)
    for (let i = 0; i < segs.length - 1; i++) {
      const low = segs[i].toLowerCase();
      if (SECRET_DIR_SEGMENTS_LOWER.has(low)) {
        // Allow packed bundles and tool outputs under ~/.google-web-bridge/{packs,outputs}/
        if (low === ".google-web-bridge") {
          const next = (segs[i + 1] || "").toLowerCase();
          if (next === "packs" || next === "outputs") continue;
        }
        return true;
      }
    }
  }
  return false;
}

/**
 * Scan text content for high-confidence live secret tokens or private key blocks.
 * Never returns the matched secret value.
 */
export function detectSecretContent(text) {
  const src = String(text || "");
  if (!src) return { matched: false, kind: null };
  for (const rule of CONTENT_SECRET_RULES) {
    const m = rule.re.exec(src);
    if (!m) continue;
    if (rule.ignoreRe && rule.ignoreRe.test(m[0])) continue;
    return { matched: true, kind: rule.kind };
  }
  return { matched: false, kind: null };
}
