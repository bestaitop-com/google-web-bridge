import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { BRIDGE_HOME } from "./lock.mjs";

const BLOCKED_SEGMENTS_LOWER = new Set([".git", ".hg", ".svn", "node_modules"]);
const GIT_SHORTNAME_RE = /^(?:git|hg|svn)~\d+$/i;
const WINDOWS_RESERVED_BASENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const BLOCKED_FILENAME_PATTERNS = [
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
];

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function isOutsideRootRelative(rel) {
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || path.isAbsolute(rel);
}

function isBlockedRelPath(relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm || /[\x00-\x1f]/.test(norm)) return "empty-or-null";
  if (norm.includes(":")) return "invalid-colon-or-ads";
  const parts = norm.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") return "path-traversal";
    if (/[. ]$/.test(part)) return `trailing-dot-or-space:${part}`;
    const low = part.toLowerCase();
    if (BLOCKED_SEGMENTS_LOWER.has(low) || GIT_SHORTNAME_RE.test(low)) {
      return `protected-dir:${part}`;
    }
    if (WINDOWS_RESERVED_BASENAME_RE.test(low)) {
      return `reserved-device-name:${part}`;
    }
  }
  const base = parts[parts.length - 1].replace(/[. ]+$/, "");
  if (BLOCKED_FILENAME_PATTERNS.some((p) => p.test(base))) {
    return `protected-secret:${base}`;
  }
  return null;
}

/**
 * Pure-Node zero-dependency UTF-8 ZIP reader (supports Store method 0 and Deflate method 8).
 */
export function extractZipBuffer(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (data.length < 22) {
    throw new Error("Invalid ZIP archive: file too small (< 22 bytes)");
  }
  // Locate End of Central Directory (EOCD) signature 0x06054b50 scanning backwards
  let eocdOffset = -1;
  const minPos = Math.max(0, data.length - 65557);
  for (let i = data.length - 22; i >= minPos; i--) {
    if (data.readUInt32LE(i) === 0x06054b50) {
      const cLen = data.readUInt16LE(i + 20);
      if (i + 22 + cLen === data.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: valid EOCD signature not found");
  }

  const totalEntries = data.readUInt16LE(eocdOffset + 10);
  const cdOffset = data.readUInt32LE(eocdOffset + 16);
  const entries = [];
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > data.length) {
      throw new Error(`Invalid ZIP central directory bounds at entry ${i}`);
    }
    if (data.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory header at offset ${pos}`);
    }
    const flags = data.readUInt16LE(pos + 8);
    const method = data.readUInt16LE(pos + 10);
    const expectedCrc = data.readUInt32LE(pos + 16);
    const compSize = data.readUInt32LE(pos + 20);
    const uncompSize = data.readUInt32LE(pos + 24);
    const nameLen = data.readUInt16LE(pos + 28);
    const extraLen = data.readUInt16LE(pos + 30);
    const commentLen = data.readUInt16LE(pos + 32);
    const localOffset = data.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen > data.length) {
      throw new Error(`Invalid ZIP filename bounds at entry ${i}`);
    }
    const name = data.subarray(pos + 46, pos + 46 + nameLen).toString("utf8").replace(/\\/g, "/");
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    if (flags & 0x0001) {
      throw new Error(`Encrypted ZIP entries are not supported (${name})`);
    }

    if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local header at offset ${localOffset} for ${name}`);
    }
    const lhNameLen = data.readUInt16LE(localOffset + 26);
    const lhExtraLen = data.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lhNameLen + lhExtraLen;
    if (dataStart + compSize > data.length) {
      throw new Error(`Invalid ZIP compressed data bounds for ${name}`);
    }
    const slice = data.subarray(dataStart, dataStart + compSize);

    let raw;
    if (method === 0) {
      raw = Buffer.from(slice);
    } else if (method === 8) {
      raw = zlib.inflateRawSync(slice, { maxOutputLength: 32 * 1024 * 1024 });
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    }
    if (raw.length !== uncompSize || crc32(raw) !== expectedCrc) {
      throw new Error(`ZIP CRC32 or size mismatch for ${name}`);
    }
    entries.push({ name, data: raw });
  }
  return entries;
}

async function collectEntriesFromSource(sourcePath) {
  const abs = path.resolve(sourcePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Source path does not exist: ${abs}`);
  }
  const st = await fsp.stat(abs);
  if (st.isFile()) {
    if (!abs.toLowerCase().endsWith(".zip")) {
      throw new Error(`Expected a .zip archive or directory, got file: ${abs}`);
    }
    const buf = await fsp.readFile(abs);
    return extractZipBuffer(buf);
  }

  const out = [];
  async function walk(cur) {
    const ents = await fsp.readdir(cur, { withFileTypes: true });
    for (const ent of ents) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (BLOCKED_SEGMENTS_LOWER.has(ent.name.toLowerCase())) continue;
        await walk(full);
      } else if (ent.isFile()) {
        const rel = path.relative(abs, full).replace(/\\/g, "/");
        out.push({ name: rel, data: await fsp.readFile(full) });
      }
    }
  }
  await walk(abs);
  return out;
}

function maybeStripCommonPrefix(entries, absTarget) {
  if (entries.length === 0) return { entries, strippedPrefix: null };
  const firstSegs = new Set(entries.map((e) => e.name.replace(/^\/+/, "").split("/")[0]));
  const allHaveSubpath = entries.every((e) => e.name.replace(/^\/+/, "").includes("/"));
  if (firstSegs.size === 1 && allHaveSubpath) {
    const seg = [...firstSegs][0];
    // Never strip real repository subdirectories like "src/" (or protected dirs like ".git"/".GIT") when archive is a partial patch
    if (BLOCKED_SEGMENTS_LOWER.has(seg.toLowerCase()) || GIT_SHORTNAME_RE.test(seg)) {
      return { entries, strippedPrefix: null };
    }
    if (absTarget && seg !== path.basename(absTarget) && fs.existsSync(path.join(absTarget, seg))) {
      return { entries, strippedPrefix: null };
    }
    const prefix = `${seg}/`;
    return {
      strippedPrefix: prefix,
      entries: entries.map((e) => ({
        name: e.name.replace(/^\/+/, "").slice(prefix.length),
        data: e.data,
      })),
    };
  }
  return { entries, strippedPrefix: null };
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function countLines(buf) {
  if (!buf || buf.length === 0) return 0;
  let n = 1;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++;
  return n;
}

async function hasSymlinkEscape(absTarget, realRoot, rel) {
  const parts = rel.split("/");
  let cur = absTarget;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    const st = await fsp.lstat(cur).catch(() => null);
    if (!st) break;
    if (st.isSymbolicLink()) return "symlink-blocked";
    if (i < parts.length - 1 && !st.isDirectory()) return "ancestor-is-file";
  }
  // Check deepest existing ancestor realpath stays strictly inside realRoot
  let checkDir = path.dirname(path.resolve(absTarget, rel));
  while (checkDir) {
    const relToTarget = path.relative(absTarget, checkDir);
    if (isOutsideRootRelative(relToTarget)) break;
    if (fs.existsSync(checkDir)) {
      const realAnc = await fsp.realpath(checkDir);
      const rCheck = path.relative(realRoot, realAnc);
      if (isOutsideRootRelative(rCheck)) return "symlink-ancestor-escape";
      break;
    }
    const parent = path.dirname(checkDir);
    if (parent === checkDir) break;
    checkDir = parent;
  }
  return null;
}

/**
 * Safely preview (dryRun=true default) or apply modified files pulled from Google Drive / Gemini Task Mode
 * back into a local (or SMB) repository, with path-traversal/secret protection and automatic backup.
 */
export async function applyChangesToRepo({
  sourcePath,
  targetRepoPath,
  dryRun = true,
  backupDir = null,
  stripPrefix = true,
  onlyPaths = null,
}) {
  const absTarget = path.resolve(targetRepoPath);
  if (!fs.existsSync(absTarget)) {
    throw new Error(`Target repository path does not exist: ${absTarget}`);
  }
  const realRoot = await fsp.realpath(absTarget);

  let entries = await collectEntriesFromSource(sourcePath);
  let strippedPrefix = null;
  if (stripPrefix) {
    ({ entries, strippedPrefix } = maybeStripCommonPrefix(entries, absTarget));
  }

  const filterSet = Array.isArray(onlyPaths) && onlyPaths.length > 0
    ? new Set(onlyPaths.map((p) => String(p).replace(/\\/g, "/").replace(/^\/+/, "")))
    : null;

  const added = [];
  const modified = [];
  const unchanged = [];
  const blocked = [];

  for (const entry of entries) {
    const rel = entry.name.replace(/\\/g, "/").replace(/^\/+/, "");
    if (filterSet && !filterSet.has(rel)) continue;

    const blockReason = isBlockedRelPath(rel);
    if (blockReason) {
      blocked.push({ path: rel, reason: blockReason });
      continue;
    }

    const dest = path.resolve(absTarget, rel);
    const relCheck = path.relative(absTarget, dest);
    if (isOutsideRootRelative(relCheck)) {
      blocked.push({ path: rel, reason: "outside-target-root" });
      continue;
    }
    const symErr = await hasSymlinkEscape(absTarget, realRoot, rel);
    if (symErr) {
      blocked.push({ path: rel, reason: symErr });
      continue;
    }

    const destStat = await fsp.lstat(dest).catch(() => null);
    if (!destStat) {
      added.push({ path: rel, newBytes: entry.data.length, newLines: countLines(entry.data), data: entry.data, dest });
      continue;
    }
    if (destStat.isDirectory()) {
      blocked.push({ path: rel, reason: "target-is-directory" });
      continue;
    }

    const oldBuf = await fsp.readFile(dest);
    if (sha256(oldBuf) === sha256(entry.data)) {
      unchanged.push(rel);
    } else {
      modified.push({
        path: rel,
        oldBytes: oldBuf.length,
        newBytes: entry.data.length,
        lineDelta: countLines(entry.data) - countLines(oldBuf),
        oldBuf,
        data: entry.data,
        dest,
      });
    }
  }

  let resolvedBackupDir = null;
  if (!dryRun && (added.length > 0 || modified.length > 0)) {
    const slug = path.basename(absTarget).replace(/[<>:"/\\|?*\s]+/g, "-");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    resolvedBackupDir = path.resolve(backupDir || path.join(BRIDGE_HOME, "backups", `${slug}-${stamp}`));

    for (const item of modified) {
      const bakDest = path.join(resolvedBackupDir, item.path);
      await fsp.mkdir(path.dirname(bakDest), { recursive: true });
      await fsp.writeFile(bakDest, item.oldBuf);
    }
    for (const item of [...modified, ...added]) {
      await fsp.mkdir(path.dirname(item.dest), { recursive: true });
      await fsp.writeFile(item.dest, item.data);
    }
  }

  return {
    ok: true,
    dryRun,
    applied: !dryRun,
    sourcePath: path.resolve(sourcePath),
    targetRepoPath: absTarget,
    strippedPrefix,
    backupDir: resolvedBackupDir,
    summary: {
      totalSourceFiles: entries.length,
      addedCount: added.length,
      modifiedCount: modified.length,
      unchangedCount: unchanged.length,
      blockedCount: blocked.length,
    },
    added: added.map(({ path: p, newBytes, newLines }) => ({ path: p, newBytes, newLines })),
    modified: modified.map(({ path: p, oldBytes, newBytes, lineDelta }) => ({ path: p, oldBytes, newBytes, lineDelta })),
    blocked,
  };
}
