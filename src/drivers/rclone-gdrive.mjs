import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { isSecretFilePath, validateDriveFolderPath } from "../lib/safe-path.mjs";
import { extractDriveId, resolveDriveUploadWaitBudget, resolveEffectiveDriveFolderPath } from "./gdrive-web.mjs";

const execFileAsync = promisify(execFile);

export function findRcloneBinary() {
  if (process.env.RCLONE_BIN && fs.existsSync(process.env.RCLONE_BIN)) {
    return process.env.RCLONE_BIN;
  }
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const wingetLink = path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "rclone.exe");
    if (fs.existsSync(wingetLink)) {
      return wingetLink;
    }
  }
  return "rclone";
}

export function normalizeRcloneRemote(remote) {
  const s = String(remote || "").trim();
  if (!s) return "";
  return s.endsWith(":") ? s : `${s}:`;
}

export function resolveRcloneDriveRemote(remotesStdout = "", preferred = null) {
  const remotes = String(remotesStdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && line.endsWith(":"));

  const wanted = normalizeRcloneRemote(preferred || process.env.GWB_RCLONE_REMOTE || "");
  if (wanted) {
    return remotes.includes(wanted) ? wanted : null;
  }
  if (remotes.includes("gdrive:")) return "gdrive:";
  return null;
}

export function buildRcloneTargetDir({ remote, folderPath = "" } = {}) {
  const r = normalizeRcloneRemote(remote);
  if (!r) {
    const err = new Error("Missing rclone remote name");
    err.code = "INVALID_ARGUMENT";
    throw err;
  }
  const cleanPath = String(folderPath || "").trim();
  if (!cleanPath) return r;
  const safePath = validateDriveFolderPath(cleanPath);
  return `${r}${safePath}`;
}

export function buildRcloneUploadArgs({ absFile, remote, folderId = null, folderPath = "" } = {}) {
  const targetDir = buildRcloneTargetDir({ remote, folderPath });
  const baseName = path.basename(absFile);
  const sep = targetDir.endsWith(":") ? "" : "/";
  const args = ["copyto", "--retries", "2", "--low-level-retries", "3"];
  if (folderId) {
    args.push("--drive-root-folder-id", String(folderId));
  }
  args.push(absFile, `${targetDir}${sep}${baseName}`);
  return args;
}

export function buildRcloneListArgs({ remote, folderId = null, folderPath = "" } = {}) {
  const targetDir = buildRcloneTargetDir({ remote, folderPath });
  const args = ["lsjson", "--files-only", "--max-depth", "1"];
  if (folderId) {
    args.push("--drive-root-folder-id", String(folderId));
  }
  args.push(targetDir);
  return args;
}

export function matchRcloneUploadedItems(lsjsonEntries = [], expectedNames = []) {
  const byName = new Map();
  for (const entry of Array.isArray(lsjsonEntries) ? lsjsonEntries : []) {
    const name = entry?.Name || (entry?.Path ? path.posix.basename(String(entry.Path)) : "");
    if (name) byName.set(name, entry);
  }
  return expectedNames.map((name) => {
    const hit = byName.get(name);
    if (!hit) {
      return { file: name, fileId: null, url: null, size: null, ok: true, verifyWarning: "not returned by lsjson" };
    }
    const id = hit.ID || hit.Id || null;
    return {
      file: name,
      fileId: id,
      url: id ? `https://drive.google.com/file/d/${id}/view` : null,
      size: typeof hit.Size === "number" ? hit.Size : null,
      ok: true,
    };
  });
}

async function defaultRunRclone(bin, args, timeoutMs) {
  return execFileAsync(bin, args, {
    timeout: Math.max(5000, timeoutMs || 120000),
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
}

/**
 * Upload one or more local files to Google Drive via local `rclone` (bypasses Chrome DOM virtualization
 * and Antigravity plugin CLI IPv6 502 tunnel issues).
 */
export async function uploadFilesViaRclone({
  files = [],
  folderPath = undefined,
  folderUrl = null,
  remote = null,
  timeoutMs = 180000,
  deadlineAtMs = null,
  deps = {},
} = {}) {
  const runCmd = deps.runCmd || defaultRunRclone;
  const bin = deps.bin || findRcloneBinary();

  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, code: "INVALID_ARGUMENT", error: "At least one file path is required", uploaded: [] };
  }

  const effectiveFolderPath = resolveEffectiveDriveFolderPath({ folderPath, folderUrl });
  let safeFolderPath = "";
  try {
    safeFolderPath = effectiveFolderPath ? validateDriveFolderPath(effectiveFolderPath) : "";
  } catch (err) {
    return { ok: false, code: err?.code || "INVALID_ARGUMENT", error: err?.message || String(err), uploaded: [] };
  }

  const { id: folderId } = extractDriveId(folderUrl);
  if (folderUrl && !folderId) {
    return { ok: false, code: "INVALID_ARGUMENT", error: `Could not extract Drive folder ID from URL: ${folderUrl}`, uploaded: [] };
  }

  const absFiles = [];
  for (const rawFp of files) {
    const abs = path.resolve(String(rawFp || ""));
    if (!fs.existsSync(abs)) {
      return { ok: false, code: "FILE_NOT_FOUND", error: `File does not exist: ${abs}`, uploaded: [] };
    }
    if (isSecretFilePath(abs)) {
      return {
        ok: false,
        code: "SECRET_FILE_BLOCKED",
        error: `Refusing to upload sensitive/credential file to Google Drive: ${path.basename(abs)}`,
        uploaded: [],
      };
    }
    absFiles.push(abs);
  }

  let selectedRemote = null;
  try {
    const budget = Math.min(15000, resolveDriveUploadWaitBudget(timeoutMs, deadlineAtMs) || 15000);
    const { stdout } = await runCmd(bin, ["listremotes"], budget);
    selectedRemote = resolveRcloneDriveRemote(stdout, remote);
  } catch (err) {
    return {
      ok: false,
      code: "RCLONE_UNAVAILABLE",
      error: `rclone unavailable: ${err?.stderr || err?.message || String(err)}`,
      uploaded: [],
    };
  }

  if (!selectedRemote) {
    return {
      ok: false,
      code: "RCLONE_REMOTE_NOT_CONFIGURED",
      error: "No configured rclone Drive remote found (expected 'gdrive:' or GWB_RCLONE_REMOTE)",
      uploaded: [],
    };
  }

  const uploadedNames = [];
  try {
    for (const abs of absFiles) {
      const remainingMs = resolveDriveUploadWaitBudget(timeoutMs, deadlineAtMs);
      if (deadlineAtMs !== null && remainingMs < 5000) {
        return {
          ok: false,
          code: "DRIVE_UPLOAD_TIMEOUT",
          channel: "rclone",
          error: "Sync wait budget exhausted during rclone upload",
          uploaded: uploadedNames.map((file) => ({ file, ok: true, fileId: null })),
        };
      }
      const args = buildRcloneUploadArgs({ absFile: abs, remote: selectedRemote, folderId, folderPath: safeFolderPath });
      await runCmd(bin, args, remainingMs || timeoutMs);
      uploadedNames.push(path.basename(abs));
    }
  } catch (err) {
    return {
      ok: false,
      code: "RCLONE_UPLOAD_FAILED",
      channel: "rclone",
      remote: selectedRemote,
      error: String(err?.stderr || err?.message || err).trim(),
      uploaded: uploadedNames.map((file) => ({ file, ok: true, fileId: null })),
    };
  }

  let entries = [];
  let verifyError = null;
  try {
    const remainingMs = Math.min(30000, resolveDriveUploadWaitBudget(timeoutMs, deadlineAtMs) || 30000);
    const listArgs = buildRcloneListArgs({ remote: selectedRemote, folderId, folderPath: safeFolderPath });
    const { stdout } = await runCmd(bin, listArgs, remainingMs);
    entries = JSON.parse(stdout || "[]");
  } catch (err) {
    verifyError = String(err?.stderr || err?.message || err).trim();
  }

  const matched = matchRcloneUploadedItems(entries, uploadedNames);
  const resolvedFolderUrl = folderUrl || (folderId ? `https://drive.google.com/drive/folders/${folderId}` : null);
  return {
    ok: true,
    channel: "rclone",
    remote: selectedRemote,
    folderId: folderId || null,
    folderUrl: resolvedFolderUrl,
    folderPath: safeFolderPath,
    requestedFiles: absFiles.map((f) => path.basename(f)),
    uploaded: matched,
    ...(verifyError ? { verifyWarning: verifyError } : {}),
  };
}
