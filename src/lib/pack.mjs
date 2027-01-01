import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { extractDriveId } from "../drivers/gdrive-web.mjs";
import {
  SECRET_FILENAME_PATTERNS,
  assertSafeCmdArgs,
  detectSecretContent,
  isSecretFilePath,
  parseWindowsCmdShim,
  resolveInsideDir,
  sanitizeSlug,
  validateDriveFolderPath,
} from "./safe-path.mjs";

const execFileAsync = promisify(execFile);

const DEFAULT_IGNORE_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".vite",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".venv",
  "venv",
  "target",
  "coverage",
  ".idea",
  ".vscode",
  "vendor",
  "tmp",
  "temp",
]);

const DEFAULT_IGNORE_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".svg", ".psd", ".ai",
  ".mp4", ".mov", ".mkv", ".avi", ".webm", ".mp3", ".wav", ".m4a", ".flac", ".ogg",
  ".zip", ".tar", ".gz", ".7z", ".rar", ".pdf", ".docx", ".xlsx", ".pptx",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".wasm", ".pyc", ".pyo", ".class", ".o", ".obj",
  ".sqlite", ".db", ".db-wal", ".db-shm", ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".map", ".min.js", ".min.css",
]);

const LOCKFILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "composer.lock",
  "go.sum",
]);

// Minimal pure-Node UTF-8 ZIP builder (CRC32 + raw deflate) so we have zero external zip binary deps.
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

function toDosDateTime(dateInput) {
  const d = dateInput instanceof Date && !Number.isNaN(dateInput.getTime()) ? dateInput : new Date();
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const dosDate = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  return { dosTime, dosDate };
}

export function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, "/"), "utf8");
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const compBuf = zlib.deflateRawSync(rawBuf, { level: 6 });
    const crc = crc32(rawBuf);
    const { dosTime, dosDate } = toDosDateTime(entry.mtime);

    // Local file header (30 bytes + name)
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4); // version needed
    lh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lh.writeUInt16LE(8, 8); // deflate
    lh.writeUInt16LE(dosTime, 10);
    lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compBuf.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);

    localParts.push(lh, nameBuf, compBuf);

    // Central directory header (46 bytes + name)
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(dosTime, 12);
    ch.writeUInt16LE(dosDate, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(compBuf.length, 20);
    ch.writeUInt32LE(rawBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);

    centralParts.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function isLikelyBinary(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MB default for .zip Task sandboxes (covers i18n JSON, OpenAPI specs, etc.)
const DEFAULT_MAX_TXT_FILE_BYTES = 512 * 1024; // 512 KB default per-file cap inside .txt Chat/Notebook shards
const ALWAYS_IGNORE_TRACKED_DIRS = new Set([".git", ".hg", ".svn", "node_modules"]);
const MAX_SKIPPED_LIST_ENTRIES = 200;
const SOURCE_TREE_PREFIX_RE = /^(?:src|lib|app|pkg|packages|internal|cmd|tests?|spec|core|modules?)\//i;

function parseExtraIgnoreDirs(extraIgnoreDirs = []) {
  const extraBasenames = new Set();
  const rootAnchoredIgnores = new Set();
  const relPathIgnores = new Set();
  for (const rawPat of extraIgnoreDirs || []) {
    const p = String(rawPat || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (!p) continue;
    if (p.startsWith("/")) rootAnchoredIgnores.add(p.slice(1));
    else if (p.includes("/")) relPathIgnores.add(p);
    else extraBasenames.add(p);
  }
  return { extraBasenames, rootAnchoredIgnores, relPathIgnores };
}

function matchIgnoredDirForRelPath(relFile, { extraBasenames, rootAnchoredIgnores, relPathIgnores }, defaultBasenames = null) {
  const segs = relFile.split("/");
  if (segs.length <= 1) return null;
  let prefix = "";
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i];
    prefix = prefix ? `${prefix}/${seg}` : seg;
    if (rootAnchoredIgnores.has(prefix) || relPathIgnores.has(prefix) || extraBasenames.has(seg)) {
      return { dir: prefix, reason: "extraIgnoreDirs" };
    }
    if (defaultBasenames && defaultBasenames.has(seg)) {
      return { dir: prefix, reason: "defaultIgnoreDirs" };
    }
  }
  return null;
}

async function listGitRepoFiles(rootDir, { gitTrackedOnly = false } = {}) {
  try {
    const inside = await execFileAsync("git", ["-C", rootDir, "rev-parse", "--is-inside-work-tree"], {
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    if (String(inside.stdout || "").trim() !== "true") return null;
    const trackedRes = await execFileAsync("git", ["-C", rootDir, "ls-files", "-z", "--cached"], {
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    });
    const trackedList = String(trackedRes.stdout || "").split("\0").filter(Boolean);
    const trackedSet = new Set(trackedList);
    if (gitTrackedOnly) {
      return { files: trackedList, trackedSet };
    }
    const othersRes = await execFileAsync(
      "git",
      ["-C", rootDir, "ls-files", "-z", "--others", "--exclude-standard"],
      { maxBuffer: 32 * 1024 * 1024, windowsHide: true }
    );
    const othersList = String(othersRes.stdout || "").split("\0").filter(Boolean);
    const merged = Array.from(new Set([...trackedList, ...othersList])).sort((a, b) => a.localeCompare(b));
    return { files: merged, trackedSet };
  } catch {
    return null;
  }
}

async function collectRepoFiles(
  rootDir,
  {
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    includeExts = null,
    extraIgnoreDirs = [],
    useGitignore = true,
    gitTrackedOnly = false,
  } = {}
) {
  const normIncludeExts = Array.isArray(includeExts) && includeExts.length > 0
    ? includeExts.map((e) => {
        const s = String(e || "").toLowerCase().trim();
        return s.startsWith(".") ? s : `.${s}`;
      })
    : null;
  const extraMatchers = parseExtraIgnoreDirs(extraIgnoreDirs);
  const results = [];
  const skipped = { ignoredDir: 0, secret: 0, secretContent: 0, lockfile: 0, binaryOrExt: 0, tooLarge: 0 };
  const skippedTooLarge = [];
  const skippedSecretContent = [];
  const skippedIgnoredDirs = new Set();
  const sourceTreeIgnoredDirs = new Set();
  const trackedIgnoredDirs = new Set();

  const recordIgnoredDir = (relDir, { isTracked = false } = {}) => {
    if (!skippedIgnoredDirs.has(relDir)) {
      skipped.ignoredDir++;
      if (skippedIgnoredDirs.size < MAX_SKIPPED_LIST_ENTRIES) {
        skippedIgnoredDirs.add(relDir);
      }
    }
    if (SOURCE_TREE_PREFIX_RE.test(`${relDir}/`) || SOURCE_TREE_PREFIX_RE.test(relDir)) {
      sourceTreeIgnoredDirs.add(relDir);
    }
    if (isTracked) {
      trackedIgnoredDirs.add(relDir);
    }
  };

  async function inspectCandidateFile(rel, full) {
    const base = path.basename(rel);
    if (SECRET_FILENAME_PATTERNS.some((p) => p.test(base))) {
      skipped.secret++;
      return;
    }
    if (LOCKFILES.has(base)) {
      skipped.lockfile++;
      return;
    }
    const low = base.toLowerCase();
    const ext = path.extname(low);
    if (low.endsWith(".min.js") || low.endsWith(".min.css") || DEFAULT_IGNORE_EXTS.has(ext)) {
      skipped.binaryOrExt++;
      return;
    }
    if (normIncludeExts && !normIncludeExts.includes(ext)) {
      skipped.binaryOrExt++;
      return;
    }
    const st = await fsp.lstat(full).catch(() => null);
    if (!st || !st.isFile()) return;
    if (st.size > maxFileBytes) {
      skipped.tooLarge++;
      if (skippedTooLarge.length < MAX_SKIPPED_LIST_ENTRIES) {
        skippedTooLarge.push({ path: rel, bytes: st.size });
      }
      return;
    }
    const raw = await fsp.readFile(full);
    if (isLikelyBinary(raw)) {
      skipped.binaryOrExt++;
      return;
    }
    const secretHit = detectSecretContent(raw.toString("utf8"));
    if (secretHit.matched) {
      skipped.secretContent++;
      if (skippedSecretContent.length < MAX_SKIPPED_LIST_ENTRIES) {
        skippedSecretContent.push({ path: rel, kind: secretHit.kind });
      }
      return;
    }
    results.push({ rel, full, bytes: raw.length, raw, mtime: st.mtime });
  }

  let discoveryMode = "walk";
  const gitListing = useGitignore || gitTrackedOnly ? await listGitRepoFiles(rootDir, { gitTrackedOnly }) : null;
  if (gitListing) {
    discoveryMode = gitTrackedOnly ? "git-tracked" : "git-gitignore";
    for (const rawRel of gitListing.files) {
      const rel = rawRel.replace(/\\/g, "/");
      const isTracked = gitListing.trackedSet.has(rawRel);
      // Git-tracked files (e.g. src/quantcore/data/* or src/pkg/build/*) are NEVER swallowed by DEFAULT_IGNORE_DIRS.
      // Only untracked files still obey DEFAULT_IGNORE_DIRS (in case node_modules/.venv wasn't gitignored).
      const dirHit = matchIgnoredDirForRelPath(rel, extraMatchers, isTracked ? ALWAYS_IGNORE_TRACKED_DIRS : DEFAULT_IGNORE_DIRS);
      if (dirHit) {
        recordIgnoredDir(dirHit.dir, { isTracked });
        continue;
      }
      const full = path.join(rootDir, rel);
      await inspectCandidateFile(rel, full);
    }
  } else {
    const ignoreBasenames = new Set([...DEFAULT_IGNORE_DIRS, ...extraMatchers.extraBasenames]);
    async function walk(curDir) {
      const entries = await fsp.readdir(curDir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        const full = path.join(curDir, ent.name);
        if (ent.isDirectory()) {
          const relDir = path.relative(rootDir, full).replace(/\\/g, "/");
          if (
            ignoreBasenames.has(ent.name) ||
            extraMatchers.rootAnchoredIgnores.has(relDir) ||
            extraMatchers.relPathIgnores.has(relDir)
          ) {
            recordIgnoredDir(relDir);
            continue;
          }
          await walk(full);
          continue;
        }
        if (!ent.isFile()) continue;
        const rel = path.relative(rootDir, full).replace(/\\/g, "/");
        await inspectCandidateFile(rel, full);
      }
    }
    await walk(rootDir);
  }

  return {
    files: results,
    discoveryMode,
    skipped,
    skippedFiles: {
      tooLarge: skippedTooLarge,
      tooLargeTruncated: skipped.tooLarge > skippedTooLarge.length,
      secretContent: skippedSecretContent,
      secretContentTruncated: skipped.secretContent > skippedSecretContent.length,
      ignoredDirs: [...skippedIgnoredDirs],
      ignoredDirsTruncated: skipped.ignoredDir > skippedIgnoredDirs.size,
      sourceTreeIgnoredDirs: [...sourceTreeIgnoredDirs],
      trackedIgnoredDirs: [...trackedIgnoredDirs],
    },
  };
}

/**
 * Pack a local repository or folder into:
 *   1) Clean `.zip` (ideal for Gemini Task Mode remote Linux sandbox)
 *   2) Module-ordered `.txt` shards (ideal for Gemini Chat Carbon High / Notebook, bypassing .zip 0/229 limit)
 *   3) SHA-256 manifest for incremental diff & cross-agent handoff
 *   4) Optional Google Drive upload via authenticated `gdrive` CLI
 */
export async function packRepository({
  repoPath,
  outDir,
  projectName,
  format = "both", // "zip" | "txt" | "both"
  maxShardBytes = 850_000,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxTxtFileBytes = null,
  includeExts = null,
  extraIgnoreDirs = [],
  useGitignore = true,
  gitTrackedOnly = false,
  syncToGdrive = false,
  gdriveFolder = null,
}) {
  const absRepo = path.resolve(repoPath);
  if (!fs.existsSync(absRepo)) {
    throw new Error(`Repository path does not exist: ${absRepo}`);
  }
  const slug = sanitizeSlug(projectName || path.basename(absRepo), "project");
  const absOut = path.resolve(outDir || path.join(os.homedir(), ".google-web-bridge", "packs", slug));
  await fsp.mkdir(absOut, { recursive: true });

  const effectiveMaxFileBytes = Math.max(1024, Number(maxFileBytes) || DEFAULT_MAX_FILE_BYTES);
  const effectiveMaxTxtFileBytes =
    maxTxtFileBytes !== null && maxTxtFileBytes !== undefined
      ? Math.max(1024, Number(maxTxtFileBytes) || DEFAULT_MAX_TXT_FILE_BYTES)
      : Math.min(DEFAULT_MAX_TXT_FILE_BYTES, effectiveMaxFileBytes);

  const { files, discoveryMode, skipped, skippedFiles } = await collectRepoFiles(absRepo, {
    maxFileBytes: effectiveMaxFileBytes,
    includeExts,
    extraIgnoreDirs,
    useGitignore,
    gitTrackedOnly,
  });
  const hash = crypto.createHash("sha256");
  for (const f of files) {
    hash.update(f.rel + "\n");
    hash.update(f.raw);
  }
  const bundleSha256 = hash.digest("hex");

  const treeText = files.map((f) => `${f.rel} (${f.bytes} B)`).join("\n");
  let zipPath = null;
  const txtShards = [];
  const txtOmitted = [];

  if (format === "zip" || format === "both") {
    zipPath = resolveInsideDir(absOut, `${slug}.zip`);
    const zipEntries = files.map((f) => ({ name: `${slug}/${f.rel}`, data: f.raw, mtime: f.mtime }));
    await fsp.writeFile(zipPath, buildZipBuffer(zipEntries));
  }

  if (format === "txt" || format === "both") {
    // Group by top-level directory so related modules stay together in the same shard
    const sorted = [...files].sort((a, b) => a.rel.localeCompare(b.rel));
    let shardIdx = 1;
    let curChunks = [`# Project: ${slug}\n# Bundle SHA-256: ${bundleSha256}\n# File Count: ${files.length}\n\n## File Index\n${treeText}\n\n`];
    let curBytes = Buffer.byteLength(curChunks[0], "utf8");
    let filesInShard = 0;

    const flushShard = async () => {
      if (curChunks.length === 0) return;
      const p = resolveInsideDir(absOut, `${slug}-part-${shardIdx}.txt`);
      await fsp.writeFile(p, curChunks.join(""), "utf8");
      txtShards.push({ path: p, bytes: curBytes });
      shardIdx++;
      curChunks = [];
      curBytes = 0;
      filesInShard = 0;
    };

    for (const f of sorted) {
      let block;
      if (f.bytes > effectiveMaxTxtFileBytes) {
        if (txtOmitted.length < MAX_SKIPPED_LIST_ENTRIES) {
          txtOmitted.push({ path: f.rel, bytes: f.bytes });
        }
        block = `\n==================== FILE: ${f.rel} (${f.bytes} B) ====================\n[OMITTED FROM TXT SHARD: file exceeds maxTxtFileBytes (${effectiveMaxTxtFileBytes} B); full file is included in ${slug}.zip if packed with format="zip"|"both"]\n`;
      } else {
        const text = f.raw.toString("utf8");
        block = `\n==================== FILE: ${f.rel} (${f.bytes} B) ====================\n${text}\n`;
      }
      const bLen = Buffer.byteLength(block, "utf8");
      if (filesInShard > 0 && curBytes + bLen > maxShardBytes) {
        await flushShard();
        const hdr = `# Project: ${slug} (Part ${shardIdx}, SHA-256: ${bundleSha256})\n\n`;
        curChunks.push(hdr);
        curBytes = Buffer.byteLength(hdr, "utf8");
      }
      curChunks.push(block);
      curBytes += bLen;
      filesInShard++;
    }
    await flushShard();
  }

  const fullSkippedFiles = {
    ...skippedFiles,
    txtOmitted,
  };
  const warnings = [];
  if (skipped.tooLarge > 0) {
    const sample = skippedFiles.tooLarge.slice(0, 8).map((f) => `${f.path} (${Math.round(f.bytes / 1024)} KB)`).join(", ");
    warnings.push(
      `${skipped.tooLarge} file(s) exceeded maxFileBytes (${Math.round(effectiveMaxFileBytes / 1024)} KB) and were omitted: ${sample}${skipped.tooLarge > 8 ? ", ..." : ""}. Increase maxFileBytes if sandbox tests require them.`
    );
  }
  if (txtOmitted.length > 0) {
    warnings.push(
      `${txtOmitted.length} large text file(s) (> ${Math.round(effectiveMaxTxtFileBytes / 1024)} KB) were kept in .zip but replaced with stubs in .txt shards to avoid shard bloat.`
    );
  }

  if (skipped.secretContent > 0) {
    const sample = skippedFiles.secretContent.slice(0, 8).map((f) => `${f.path} (${f.kind})`).join(", ");
    warnings.push(
      `${skipped.secretContent} file(s) matched high-confidence secret/key content patterns and were excluded: ${sample}${skipped.secretContent > 8 ? ", ..." : ""}.`
    );
  }
  if (skippedFiles.sourceTreeIgnoredDirs?.length > 0) {
    warnings.push(
      `Ignored directory inside source/test tree: ${skippedFiles.sourceTreeIgnoredDirs.slice(0, 8).join(", ")}. Prefix root-only ignores with "/" (e.g. "/data") so nested source folders are not dropped.`
    );
  }
  if (skippedFiles.trackedIgnoredDirs?.length > 0) {
    warnings.push(
      `Git-tracked files were excluded by extraIgnoreDirs under: ${skippedFiles.trackedIgnoredDirs.slice(0, 8).join(", ")}. Prefix with "/" (e.g. "/data") to ignore root-only directories.`
    );
  }

  const manifestPath = path.join(absOut, "manifest.json");
  const manifest = {
    project: slug,
    repoPath: absRepo,
    discoveryMode,
    bundleSha256,
    fileCount: files.length,
    totalSourceBytes: files.reduce((s, f) => s + f.bytes, 0),
    limits: {
      maxFileBytes: effectiveMaxFileBytes,
      maxTxtFileBytes: effectiveMaxTxtFileBytes,
      maxShardBytes,
    },
    skipped,
    skippedFiles: fullSkippedFiles,
    warnings,
    zipPath,
    txtShards,
    createdAt: new Date().toISOString(),
  };
  await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  let gdriveSync = null;
  if (syncToGdrive) {
    const syncFiles = [zipPath, ...txtShards.map((s) => s.path)].filter(Boolean);
    const destFolder = gdriveFolder || `ai-collab/${slug}`;
    const { uploadFilesViaRclone } = await import("../drivers/rclone-gdrive.mjs");
    gdriveSync = await uploadFilesViaRclone({ files: syncFiles, folderPath: destFolder });
    if (!gdriveSync?.ok && gdriveSync?.code !== "SECRET_FILE_BLOCKED" && gdriveSync?.code !== "INVALID_ARGUMENT") {
      const rcloneErr = gdriveSync?.error || null;
      const cliRes = await syncPackedFilesToGdrive(syncFiles, destFolder);
      if (cliRes?.ok) {
        gdriveSync = { ...cliRes, channel: "gdrive-cli", rcloneFallbackError: rcloneErr };
      } else {
        // Final fallback to authenticated Chrome Drive Web inside ghost worker window
        const { uploadFilesToDriveWeb } = await import("../drivers/gdrive-web.mjs");
        const webRes = await uploadFilesToDriveWeb({ files: syncFiles, folderPath: destFolder }).catch((e) => ({
          ok: false,
          channel: "drive-web",
          error: e?.message || String(e),
        }));
        gdriveSync = webRes?.ok
          ? { ...webRes, rcloneFallbackError: rcloneErr, cliFallbackError: cliRes?.error || null }
          : { ok: false, rcloneError: rcloneErr, cliError: cliRes?.error || null, webError: webRes?.error || null };
      }
    }
  }

  return { ...manifest, manifestPath, gdriveSync };
}

function findGdriveCli() {
  if (process.env.GDRIVE_BIN && fs.existsSync(process.env.GDRIVE_BIN)) {
    return process.env.GDRIVE_BIN;
  }
  const shimsRoot = path.join(os.homedir(), ".gemini", "antigravity", "plugin_cli_shims");
  if (fs.existsSync(shimsRoot)) {
    const cands = [];
    for (const dir of fs.readdirSync(shimsRoot)) {
      const cand = path.join(shimsRoot, dir, process.platform === "win32" ? "gdrive.CMD" : "gdrive");
      if (fs.existsSync(cand)) {
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(cand).mtimeMs;
        } catch {}
        cands.push({ cand, mtimeMs });
      }
    }
    cands.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (cands.length > 0) return cands[0].cand;
  }
  return "gdrive";
}

export function resolveGdriveInvocation(bin, args, { platform = process.platform } = {}) {
  const safeArgs = args.map((a) => String(a ?? ""));
  assertSafeCmdArgs(bin, safeArgs, { viaCmd: false });
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(bin)) {
    let shimText = null;
    try {
      shimText = fs.readFileSync(bin, "utf8");
    } catch {}
    const parsed = shimText ? parseWindowsCmdShim(shimText) : null;
    if (parsed && fs.existsSync(parsed.exe)) {
      return {
        command: parsed.exe,
        args: [...parsed.prefixArgs, ...safeArgs],
        env: { ...process.env, ...parsed.env },
        viaCmd: false,
      };
    }
    // Fail closed if any argument contains cmd.exe metacharacters rather than allowing injection
    assertSafeCmdArgs(bin, safeArgs, { viaCmd: true });
    return {
      command: "cmd.exe",
      args: ["/d", "/s", "/c", bin, ...safeArgs],
      env: process.env,
      viaCmd: true,
    };
  }
  return {
    command: bin,
    args: safeArgs,
    env: process.env,
    viaCmd: false,
  };
}

async function runGdrive(args, { timeoutMs = 45000 } = {}) {
  const bin = findGdriveCli();
  const inv = resolveGdriveInvocation(bin, args);
  return execFileAsync(inv.command, inv.args, {
    env: inv.env,
    timeout: Math.max(5000, Number(timeoutMs) || 45000),
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
}

function parseGdriveFirstId(stdout) {
  try {
    const parsed = JSON.parse(stdout || "{}");
    const arr = Array.isArray(parsed) ? parsed : parsed.files || parsed.items || (parsed.id ? [parsed] : []);
    return arr[0]?.id || null;
  } catch {
    const m = String(stdout || "").match(/\b([A-Za-z0-9_-]{20,})\b/);
    return m ? m[1] : null;
  }
}

export async function syncPackedFilesToGdrive(
  filePaths,
  folderPath,
  { folderUrl = null, folderId = null, timeoutMs = 120000, deadlineAtMs = null, deps = {} } = {}
) {
  const results = [];
  const execGdrive = deps.runCmd || ((args, opts) => runGdrive(args, opts));
  const stepBudget = (capMs = 45000) => {
    const requested = Math.max(5000, Number(timeoutMs) || 120000);
    const remaining = deadlineAtMs ? Math.max(5000, deadlineAtMs - Date.now()) : requested;
    return Math.min(capMs, requested, remaining);
  };
  try {
    const extracted = folderUrl ? extractDriveId(folderUrl) : { id: null };
    if (folderUrl && !extracted.id) {
      const err = new Error(`Could not extract Drive folder ID from URL: ${folderUrl}`);
      err.code = "INVALID_ARGUMENT";
      throw err;
    }
    const rootFolderId = folderId || extracted.id || null;
    const rawFolderPath = folderPath === undefined || folderPath === null ? "" : String(folderPath).trim();
    const safeFolderPath = rawFolderPath
      ? validateDriveFolderPath(rawFolderPath)
      : rootFolderId
        ? ""
        : validateDriveFolderPath(folderPath);
    const absFiles = [];
    for (const rawFp of filePaths || []) {
      const abs = path.resolve(String(rawFp || ""));
      if (!fs.existsSync(abs)) {
        const err = new Error(`File does not exist: ${abs}`);
        err.code = "FILE_NOT_FOUND";
        throw err;
      }
      if (isSecretFilePath(abs)) {
        const err = new Error(`Refusing to upload sensitive/credential file to Google Drive: ${path.basename(abs)}`);
        err.code = "SECRET_FILE_BLOCKED";
        throw err;
      }
      absFiles.push(abs);
    }

    // Ensure nested folders exist step by step (`ai-collab` -> `slug`) starting at rootFolderId (if given) or My Drive.
    const parts = safeFolderPath ? safeFolderPath.split("/").filter(Boolean) : [];
    let parentId = rootFolderId;
    for (const name of parts) {
      const searchArgs = ["readonly", "search", "--name-exact", name, "--type", "folder", "--json"];
      if (parentId) searchArgs.push("--parent-id", parentId);
      const { stdout } = await execGdrive(searchArgs, { timeoutMs: stepBudget(20000) }).catch(() => ({ stdout: "" }));
      let foundId = parseGdriveFirstId(stdout);
      if (!foundId) {
        const mkArgs = ["mutate", "mkdir", name, "--json"];
        if (parentId) mkArgs.push("--parent", parentId);
        const mk = await execGdrive(mkArgs, { timeoutMs: stepBudget(25000) });
        foundId = parseGdriveFirstId(mk.stdout);
      }
      parentId = foundId;
    }

    for (const fp of absFiles) {
      const base = path.basename(fp);
      let existingId = null;
      if (parentId) {
        const findRes = await execGdrive(
          ["readonly", "search", "--name-exact", base, "--parent-id", parentId, "--json"],
          { timeoutMs: stepBudget(20000) }
        ).catch(() => ({ stdout: "" }));
        existingId = parseGdriveFirstId(findRes.stdout);
      }

      if (existingId) {
        const { stdout } = await execGdrive(["mutate", "update", existingId, fp, "--json"], {
          timeoutMs: stepBudget(60000),
        });
        results.push({ file: base, action: "updated", fileId: existingId, ok: true, output: stdout.trim().slice(0, 400) });
      } else {
        const upArgs = ["mutate", "upload", fp, "--json"];
        if (parentId) upArgs.push("--parent", parentId);
        const { stdout } = await execGdrive(upArgs, { timeoutMs: stepBudget(60000) });
        results.push({ file: base, action: "uploaded", fileId: parseGdriveFirstId(stdout), ok: true, output: stdout.trim().slice(0, 400) });
      }
    }
    return {
      ok: true,
      channel: "gdrive-cli",
      folderPath: safeFolderPath,
      folderId: parentId,
      folderUrl: parentId ? `https://drive.google.com/drive/folders/${parentId}` : folderUrl || null,
      parentId,
      uploaded: results,
    };
  } catch (err) {
    return {
      ok: false,
      code: err?.code || undefined,
      folderPath,
      ...(folderUrl ? { folderUrl } : {}),
      error: err?.stderr || err?.message || String(err),
      uploaded: results,
    };
  }
}
