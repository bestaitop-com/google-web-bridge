import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { flowExportAsset, flowGenerateImage, flowGenerateVideo, flowRemoveBackground, flowRunQuickTool, inspectFlow } from "./drivers/flow.mjs";
import { flowMusicDownloadExisting, flowMusicGenerate, getFlowMusicCredits } from "./drivers/flowmusic.mjs";
import { listDriveFolderWeb, pullFromDriveWeb, resolveEffectiveDriveFolderPath, uploadFilesToDriveWeb } from "./drivers/gdrive-web.mjs";
import { uploadFilesViaRclone } from "./drivers/rclone-gdrive.mjs";
import { confirmDeepResearchPlan, confirmGeminiTaskCard, downloadGeminiArtifacts, pollGeminiSession, resolveAutoApprove, resolveOrchestrationMode, runGeminiBatch, runGeminiWeb } from "./drivers/gemini-web.mjs";
import { askNotebook, exportNotebookStudioArtifacts, generateNotebookStudioArtifacts, inspectNotebook, inspectNotebookStudio, setNotebookInstructions, uploadNotebookSources } from "./drivers/notebook.mjs";
import { applyChangesToRepo } from "./lib/apply.mjs";
import { CdpClient, readChromeWsUrl, resolvePersistCdp, resolveWindowMode } from "./lib/cdp.mjs";
import { getDaemonStatus } from "./lib/daemon.mjs";
import { isNodeVersionSupported } from "./lib/doctor.mjs";
import { readLockStatus, withBridgeLock } from "./lib/lock.mjs";
import { capMcpWaitArgs, withMcpTimeoutHandoff } from "./lib/mcp-wait.mjs";
import { runAudioMaster, runStandeeCutout } from "./lib/media.mjs";
import { packRepository, syncPackedFilesToGdrive } from "./lib/pack.mjs";
import { deleteSession, getStatePaths, getSurfaceCooldown, listSessions, loadConfigSync, redactConfigForDisplay } from "./lib/state.mjs";

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(SRC_DIR, "../package.json"), "utf8")).version || "unknown";
  } catch {
    return "unknown";
  }
})();
const MCP_STARTED_AT = new Date().toISOString();

function computeSrcCodeFingerprint() {
  const parts = [PKG_VERSION];
  for (const sub of ["", "lib", "drivers"]) {
    const dir = sub ? path.join(SRC_DIR, sub) : SRC_DIR;
    try {
      const names = fs.readdirSync(dir).filter((n) => n.endsWith(".mjs")).sort();
      for (const n of names) {
        try {
          const st = fs.statSync(path.join(dir, n));
          parts.push(`${sub}/${n}:${st.size}:${Math.trunc(st.mtimeMs)}`);
        } catch {}
      }
    } catch {}
  }
  return crypto.createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
}

const STARTUP_CODE_FINGERPRINT = computeSrcCodeFingerprint();

function getMcpStaleness() {
  const current = computeSrcCodeFingerprint();
  const stale = current !== STARTUP_CODE_FINGERPRINT;
  return {
    staleMcpProcess: stale,
    mcpVersion: PKG_VERSION,
    mcpStartedAt: MCP_STARTED_AT,
    ...(stale
      ? {
          staleMcpWarning:
            "Local google-web-bridge source files changed after this MCP process started; reload the MCP server in your AI client to pick up the latest changes.",
        }
      : {}),
  };
}

// Keep ONE persistent CDP WebSocket inside long-lived MCP processes by default so Chrome 144+ does NOT
// flash "Allow remote debugging?" on every tool call (unless explicitly overridden in env or config.json).
if (process.env.GWB_PERSIST_CDP === undefined && loadConfigSync().persistCdp === undefined) {
  process.env.GWB_PERSIST_CDP = "1";
}
process.on("SIGINT", async () => { await CdpClient.closeShared().catch(() => {}); process.exit(0); });
process.on("SIGTERM", async () => { await CdpClient.closeShared().catch(() => {}); process.exit(0); });

const server = new McpServer({
  name: "google-web-bridge",
  version: PKG_VERSION,
});

function okJson(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function errJson(err) {
  const payload = {
    ok: false,
    code: err?.code || "BRIDGE_ERROR",
    error: err?.message || String(err),
    details: err?.details || undefined,
  };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

function registerSafe(name, description, schema, handler) {
  server.tool(name, description, schema, async (args) => {
    try {
      if (!isNodeVersionSupported()) {
        const err = new Error(
          `Node.js ${process.version} is older than required >=22.4.0 (native WebSocket required). Configure your MCP client to launch Node >=22.4.0 via its full absolute path (e.g. 'which node').`
        );
        err.code = "UNSUPPORTED_NODE_VERSION";
        throw err;
      }
      const res = await handler(args);
      if (res && typeof res === "object" && !Array.isArray(res) && name !== "bridge_status") {
        const staleness = getMcpStaleness();
        if (staleness.staleMcpProcess) {
          return okJson({ ...res, staleMcpProcess: true, staleMcpWarning: staleness.staleMcpWarning });
        }
      }
      return okJson(res);
    } catch (err) {
      return errJson(err);
    }
  });
}

// 1. Health & State
registerSafe(
  "bridge_status",
  "Inspect live Chrome DevToolsActivePort connectivity, dedicated background worker window status, active quota cooldowns, open Google tabs, cross-process lock status, and saved cross-agent sessions.",
  {},
  async () => {
    const wsInfo = readChromeWsUrl();
    const lock = await readLockStatus("chrome-bridge");
    const sessions = await listSessions();
    const cdp = await CdpClient.acquire();
    try {
      const pages = await cdp.listPages();
      const workerWindow = await cdp.getWorkerWindowInfo();
      const [geminiCooldown, drCooldown] = await Promise.all([
        getSurfaceCooldown("gemini-web").catch(() => null),
        getSurfaceCooldown("gemini-web-dr").catch(() => null),
      ]);
      const activeCooldowns = {};
      if (geminiCooldown) activeCooldowns["gemini-web"] = geminiCooldown;
      if (drCooldown) activeCooldowns["gemini-web-dr"] = drCooldown;
      const googlePages = pages.filter((p) =>
        /(gemini\.google\.com|notebooklm\.google\.com|notebook\.google\.com|flow\.google\.com|flowmusic\.app|drive\.google\.com)/i.test(p.url)
      );
      return {
        ok: true,
        ...getMcpStaleness(),
        nodeVersion: process.version,
        chromePort: wsInfo.port,
        viaDaemon: Boolean(cdp.meta?.viaDaemon),
        daemon: await getDaemonStatus().catch(() => null),
        persistCdp: resolvePersistCdp(),
        autoApproveDefault: resolveAutoApprove(),
        windowMode: resolveWindowMode(),
        orchestrationMode: resolveOrchestrationMode(),
        config: redactConfigForDisplay(loadConfigSync()),
        activeCooldowns,
        workerWindow,
        totalOpenTabs: pages.length,
        googleTabs: googlePages,
        lock,
        savedSessionCount: sessions.length,
        statePaths: getStatePaths(),
      };
    } finally {
      await cdp.release();
    }
  }
);

registerSafe(
  "bridge_close_worker",
  "Cleanly close the dedicated same-profile background worker Chrome window (does not touch your main Chrome window).",
  {},
  async () =>
    withBridgeLock("chrome-bridge", { surface: "bridge", action: "close-worker" }, async () => {
      const cdp = await CdpClient.acquire();
      try {
        return { ok: true, ...(await cdp.closeWorkerWindow()) };
      } finally {
        await cdp.release();
      }
    })
);

registerSafe(
  "session_list",
  "List saved cross-agent session handoff entries (Antigravity / Codex / OpenCode can resume the exact same Gemini, Notebook, Flow, or FlowMusic URL by sessionKey).",
  {
    surface: z.enum(["gemini-web", "notebook", "flow", "flowmusic"]).optional(),
    prefix: z.string().optional(),
  },
  async ({ surface, prefix }) => ({
    ok: true,
    sessions: await listSessions({ surface, prefix }),
  })
);

registerSafe(
  "session_delete",
  "Remove a saved sessionKey from ~/.google-web-bridge/sessions.json.",
  { sessionKey: z.string().min(1) },
  async ({ sessionKey }) => ({ ok: true, deleted: await deleteSession(sessionKey) })
);

// 2. Repository Packing & Google Drive Bridge
registerSafe(
  "repo_pack",
  "Pack a local repository or folder into clean .zip (for Gemini Task mode Linux sandbox) and/or module-sharded .txt files (for Gemini Chat Carbon High & Notebook, bypassing .zip 0/229 limit), automatically excluding secrets/lockfiles/binaries, with optional gdrive upload.",
  {
    repoPath: z.string().min(1),
    outDir: z.string().optional(),
    projectName: z.string().optional(),
    format: z.enum(["zip", "txt", "both"]).default("both"),
    maxShardBytes: z.number().int().min(50000).max(5000000).default(850000),
    maxFileBytes: z.number().int().min(10240).max(20 * 1024 * 1024).default(2 * 1024 * 1024),
    maxTxtFileBytes: z.number().int().min(10240).max(5 * 1024 * 1024).optional(),
    includeExts: z.array(z.string()).optional(),
    extraIgnoreDirs: z
      .array(z.string())
      .optional()
      .describe('Extra directories to skip. Prefix with "/" for root-only (e.g. "/data"); bare names like "data" match any depth.'),
    useGitignore: z.boolean().default(true).describe("When inside a Git repo, use git ls-files + .gitignore so tracked source dirs are never swallowed."),
    gitTrackedOnly: z.boolean().default(false).describe("Include only Git-tracked files (excludes all untracked files)."),
    syncToGdrive: z.boolean().default(false),
    gdriveFolder: z.string().optional(),
  },
  async (args) => ({ ok: true, ...(await packRepository(args)) })
);

registerSafe(
  "gdrive_upload",
  "Upload local files (e.g. packed repo .zip / .txt shards) to a Google Drive folder (e.g. ai-collab/<project>). When folderUrl is given without folderPath, uploads directly into folderUrl (no nested ai-collab subfolder). Sync wait is capped cleanly before MCP's 180s RPC timeout.",
  {
    files: z.array(z.string().min(1)).min(1),
    folderPath: z.string().optional(),
    folderUrl: z.string().optional(),
    channel: z.enum(["auto", "rclone", "cli", "web"]).default("auto"),
    timeoutMs: z.number().int().min(10000).max(300000).default(125000),
  },
  async ({ files, folderPath, folderUrl, channel, timeoutMs }) => {
    const effectiveFolderPath = resolveEffectiveDriveFolderPath({ folderPath, folderUrl });
    const cap = capMcpWaitArgs({ timeoutMs, wait: true }, { forceCap: true });
    const uploadOpts = {
      files,
      folderPath: effectiveFolderPath,
      folderUrl,
      timeoutMs: cap.effectiveArgs.timeoutMs,
      deadlineAtMs: cap.deadlineAtMs,
    };
    if (channel === "rclone") {
      const rcloneRes = await uploadFilesViaRclone(uploadOpts);
      if (!rcloneRes?.ok) {
        const err = new Error(rcloneRes?.error || "rclone Drive upload failed");
        err.code = rcloneRes?.code || "RCLONE_UPLOAD_FAILED";
        throw err;
      }
      return rcloneRes;
    }
    if (channel === "web") {
      return uploadFilesToDriveWeb(uploadOpts);
    }
    if (channel === "cli") {
      return syncPackedFilesToGdrive(files, effectiveFolderPath, {
        folderUrl,
        timeoutMs: cap.effectiveArgs.timeoutMs,
        deadlineAtMs: cap.deadlineAtMs,
      });
    }
    const rcloneRes = await uploadFilesViaRclone(uploadOpts);
    if (rcloneRes?.ok) return rcloneRes;
    if (
      rcloneRes?.code === "SECRET_FILE_BLOCKED" ||
      rcloneRes?.code === "INVALID_ARGUMENT" ||
      rcloneRes?.code === "FILE_NOT_FOUND"
    ) {
      const err = new Error(rcloneRes.error || "Drive upload rejected");
      err.code = rcloneRes.code;
      throw err;
    }
    const cliDeadline = Math.min(cap.deadlineAtMs, Date.now() + 25000);
    const cliRes = await syncPackedFilesToGdrive(files, effectiveFolderPath, {
      folderUrl,
      timeoutMs: 25000,
      deadlineAtMs: cliDeadline,
    });
    if (cliRes?.ok) return { ...cliRes, channel: "gdrive-cli", rcloneFallbackError: rcloneRes?.error || null };
    if (cliRes?.code === "SECRET_FILE_BLOCKED" || cliRes?.code === "INVALID_ARGUMENT" || cliRes?.code === "FILE_NOT_FOUND") {
      const err = new Error(cliRes.error || "Drive upload rejected");
      err.code = cliRes.code;
      throw err;
    }
    const webRes = await uploadFilesToDriveWeb(uploadOpts);
    return { ...webRes, rcloneFallbackError: rcloneRes?.error || null, cliFallbackError: cliRes?.error || null };
  }
);

registerSafe(
  "gdrive_list",
  "List files and subfolders inside a Google Drive folder (by folderUrl or My Drive folderPath such as ai-collab/<project>) to inspect Gemini Task Mode's cloud edits.",
  {
    folderUrl: z.string().optional(),
    folderPath: z.string().optional(),
  },
  async (args) => listDriveFolderWeb(args)
);

registerSafe(
  "gdrive_pull",
  "Download modified file(s) or a whole folder archive (.zip) from Google Drive back to a local staging directory for safe diff preview and repo apply.",
  {
    driveUrlOrId: z.string().min(1),
    fileName: z.string().optional(),
    outDir: z.string().optional(),
    timeoutMs: z.number().int().min(10000).max(300000).default(180000),
  },
  async (args) => pullFromDriveWeb(args)
);

registerSafe(
  "repo_apply_changes",
  "Safely preview (dryRun=true default) or apply modified files from a pulled Google Drive / Gemini Task Mode .zip or folder back into a local/SMB repository, with automatic pre-write backup and secret/path-traversal protection.",
  {
    sourcePath: z.string().min(1),
    targetRepoPath: z.string().min(1),
    dryRun: z.boolean().default(true),
    backupDir: z.string().optional(),
    stripPrefix: z.boolean().default(true),
    onlyPaths: z.array(z.string()).optional(),
  },
  async (args) => applyChangesToRepo(args)
);

// Return a fresh Zod schema per field so zod-to-json-schema emits inline enums rather than `$ref` pointers.
const GEMINI_MODELS = ["auto", "fast", "thinking", "pro", "hydrogen", "helium", "neon", "carbon"];
const NOTEBOOK_MODELS = ["auto", "fast", "thinking", "pro", "hydrogen", "helium", "neon", "carbon"];
const geminiModelEnum = () => z.enum(GEMINI_MODELS);
const notebookModelEnum = () => z.enum(NOTEBOOK_MODELS);

// 3. Gemini Web (Chat / Task / Deep Research / Canvas)
registerSafe(
  "gemini_web_run",
  "Send a prompt to Gemini Web using the already-logged-in main Chrome (zero new profile). Supports Chat (/app) with thinking level (low/medium/high), Task mode (remote Linux sandbox), Deep Research (set autoConfirmDeepResearch=true + wait=false to auto-click 'Start research' and get waitCommand in one call), Canvas, direct CDP file uploads (.zip/.txt), and cross-agent sessionKey handoff. For long-running Task, Deep Research, Carbon/Pro High, or large-attachment jobs (>2 min), pass wait=false and launch `gwb gemini-wait --session <key>` (or `--sessions k1,k2 --wait-mode all|any` for batches) in a background shell command instead of looping schedule/timer polls.",
  {
    prompt: z.string().min(1),
    sessionKey: z.string().optional(),
    conversationUrl: z.string().optional(),
    newChat: z.boolean().default(false),
    temporary: z.boolean().default(false),
    mode: z.enum(["chat", "task"]).default("chat"),
    model: geminiModelEnum().optional(),
    thinking: z.enum(["low", "medium", "high"]).default("high"),
    tool: z.enum(["none", "deep_research", "canvas", "image", "video", "music"]).default("none"),
    files: z.array(z.string()).default([]),
    wait: z.boolean().default(true),
    timeoutMs: z.number().int().min(5000).max(600000).default(240000),
    uploadTimeoutMs: z.number().int().min(10000).max(600000).optional(),
    autoApprove: z.boolean().optional(),
    autoConfirmDeepResearch: z.boolean().default(false).describe("When tool='deep_research', automatically wait for the research plan and click 'Start research / 开始研究'. Combine with wait=false to return immediately with status='deep_research_started' and waitCommand in one tool call."),
    waitForReset: z.boolean().default(false).describe("When a hard quota/rate limit banner with a known reset time (<= maxResetWaitMs) is active, automatically sleep until reset + 60s buffer and retry submission."),
    maxResetWaitMs: z.number().int().min(5000).max(24 * 60 * 60 * 1000).default(90 * 60 * 1000).describe("Maximum duration in milliseconds to auto-sleep waiting for quota reset when waitForReset=true (default 90 minutes)."),
    ignoreCooldown: z.boolean().default(false).describe("Bypass the cached account-level rate-limit cooldown check in pacing.json (e.g. when explicitly switching to a non-limited model tier)."),
    allowOverConcurrency: z.boolean().default(false).describe("Bypass the global cross-chat maxConcurrentTasks heavy-job limit (counts active Task + Deep Research tabs; default 4, warn at 3) for this launch."),
    keepTabOpen: z.boolean().default(true),
    agent: z.string().default("mcp"),
  },
  async (args) => {
    const cap = capMcpWaitArgs(args, {
      forceCap: Boolean(args.autoConfirmDeepResearch && args.tool === "deep_research" && !args.temporary),
    });
    const runArgs = cap.capped ? { ...cap.effectiveArgs, deadlineAtMs: cap.deadlineAtMs } : cap.effectiveArgs;
    const res = await runGeminiWeb(runArgs);
    return withMcpTimeoutHandoff(cap, res);
  }
);

registerSafe(
  "gemini_web_download",
  "Download generated file cards (.zip patches, reports, scripts rendered as <generated-file> cards in Gemini Task Mode) directly from an existing Gemini tab to a local directory using per-tab CDP download scoping (never alters your personal Chrome downloads).",
  {
    sessionKey: z.string().optional(),
    conversationUrl: z.string().optional(),
    outDir: z.string().optional(),
    fileName: z.string().optional().describe("Optional case-insensitive filename substring filter (omit to download all matched cards)."),
    latestTurnOnly: z.boolean().default(false).describe("Restrict downloads to generated file cards in the latest assistant turn."),
    timeoutMs: z.number().int().min(10000).max(300000).default(180000),
  },
  async (args) => downloadGeminiArtifacts(args)
);

registerSafe(
  "gemini_web_poll",
  "One-shot snapshot of the latest streaming state, planStep, confirmation cards, and full response text of an existing Gemini Web conversation by sessionKey or conversationUrl. Auto-clicks confirmation cards by default unless autoApprove is false or GWB_AUTO_APPROVE_TASK=0. Do NOT loop this tool via schedule/timer; for waiting until completion, run `gwb gemini-wait --session <key>` in a background shell command for zero-token reactive wakeup.",
  {
    sessionKey: z.string().optional(),
    conversationUrl: z.string().optional(),
    autoApprove: z.boolean().optional(),
    autoSpill: z.boolean().default(true),
  },
  async (args) => pollGeminiSession(args)
);

registerSafe(
  "gemini_task_confirm",
  "Explicitly click '允许/Allow' or '不允许/Deny' on a visible Gemini Task confirmation card, optionally matching expectedText to guard against clicking the wrong card.",
  {
    sessionKey: z.string().optional(),
    conversationUrl: z.string().optional(),
    decision: z.enum(["allow", "deny"]).default("allow"),
    expectedText: z.string().optional(),
    cardIndex: z.number().int().min(0).default(0),
    wait: z.boolean().default(false),
    timeoutMs: z.number().int().min(5000).max(600000).default(240000),
  },
  async (args) => {
    const cap = capMcpWaitArgs(args);
    const runArgs = cap.capped ? { ...cap.effectiveArgs, deadlineAtMs: cap.deadlineAtMs } : cap.effectiveArgs;
    return withMcpTimeoutHandoff(cap, await confirmGeminiTaskCard(runArgs));
  }
);

registerSafe(
  "gemini_deep_research_confirm",
  "Click '开始研究 / Start research' on a prepared Gemini Deep Research plan page and wait for the finished report.",
  {
    sessionKey: z.string().optional(),
    conversationUrl: z.string().optional(),
    wait: z.boolean().default(true),
    timeoutMs: z.number().int().min(10000).max(600000).default(420000),
  },
  async (args) => {
    const cap = capMcpWaitArgs(args);
    const runArgs = cap.capped ? { ...cap.effectiveArgs, deadlineAtMs: cap.deadlineAtMs } : cap.effectiveArgs;
    return withMcpTimeoutHandoff(cap, await confirmDeepResearchPlan(runArgs));
  }
);

registerSafe(
  "gemini_batch",
  "Execute a JSONL file or task array concurrently across isolated ghost-worker tabs (up to 6 parallel tabs) and save per-item Markdown + manifest.json.",
  {
    jsonlPath: z.string().optional(),
    tasks: z.array(z.object({
      id: z.string().optional(),
      prompt: z.string().min(1),
      mode: z.enum(["chat", "task"]).optional(),
      model: geminiModelEnum().optional(),
      thinking: z.enum(["low", "medium", "high"]).optional(),
      tool: z.enum(["none", "deep_research", "canvas", "image", "video", "music"]).optional(),
      temporary: z.boolean().optional(),
      files: z.array(z.string()).optional(),
      timeoutMs: z.number().int().min(5000).max(600000).optional(),
    })).optional(),
    outDir: z.string().optional(),
    concurrency: z.number().int().min(1).max(6).default(2),
    mode: z.enum(["chat", "task"]).default("chat"),
    model: geminiModelEnum().default("neon"),
    thinking: z.enum(["low", "medium", "high"]).default("high"),
    temporary: z.boolean().default(false),
    timeoutMs: z.number().int().min(5000).max(600000).default(240000),
    autoApprove: z.boolean().optional(),
    closeTabsOnComplete: z.boolean().default(true),
    agent: z.string().default("mcp"),
  },
  async (args) => runGeminiBatch(args)
);

// 4. Gemini Notebook
registerSafe(
  "notebook_inspect",
  "Inspect a Gemini Notebook page (title, source list, active model, and paired NotebookLM URL).",
  {
    notebookUrl: z.string().optional(),
    sessionKey: z.string().optional(),
  },
  async (args) => inspectNotebook(args)
);

registerSafe(
  "notebook_upload_sources",
  "Upload local documents/reports/text files into a Gemini Notebook (<=600 flat sources; use repo_pack txt shards or static specs rather than raw Git trees).",
  {
    files: z.array(z.string().min(1)).min(1),
    notebookUrl: z.string().optional(),
    sessionKey: z.string().optional(),
  },
  async (args) => uploadNotebookSources(args)
);

registerSafe(
  "notebook_set_instructions",
  "Update a Gemini Notebook's custom global instructions (笔记本设置).",
  {
    instructions: z.string().min(1),
    notebookUrl: z.string().optional(),
    sessionKey: z.string().optional(),
  },
  async (args) => setNotebookInstructions(args)
);

registerSafe(
  "notebook_ask",
  "Ask a grounded question inside a Gemini Notebook with model/thinking selection and cross-agent sessionKey tracking.",
  {
    prompt: z.string().min(1),
    notebookUrl: z.string().optional(),
    sessionKey: z.string().optional(),
    model: notebookModelEnum().default("neon"),
    thinking: z.enum(["low", "medium", "high"]).default("high"),
    wait: z.boolean().default(true),
    timeoutMs: z.number().int().min(5000).max(600000).default(240000),
    agent: z.string().default("mcp"),
  },
  async (args) => {
    const cap = capMcpWaitArgs(args);
    const runArgs = cap.capped ? { ...cap.effectiveArgs, deadlineAtMs: cap.deadlineAtMs } : cap.effectiveArgs;
    return withMcpTimeoutHandoff(cap, await askNotebook(runArgs), { surface: "Gemini Notebook" });
  }
);

registerSafe(
  "notebook_studio_inspect",
  "Inspect NotebookLM / Gemini Notebook Studio panel (available generation tiles and generated/in-progress Studio artifacts).",
  {
    notebookUrl: z.string().optional(),
    sessionKey: z.string().optional(),
  },
  async (args) => inspectNotebookStudio(args)
);

registerSafe(
  "notebook_studio_generate",
  "Trigger one or more NotebookLM Studio artifacts (audio_overview, video_overview, slide_deck, infographic, report, mind_map, flashcards, quiz, comic) with optional custom focus prompt.",
  {
    notebookUrl: z.string().optional(),
    sessionKey: z.string().optional(),
    types: z.array(z.enum(["audio_overview", "report", "video_overview", "infographic", "slide_deck", "comic", "mind_map", "flashcards", "quiz"])).min(1).default(["audio_overview"]),
    prompt: z.string().optional(),
    wait: z.boolean().default(false),
    timeoutMs: z.number().int().min(10000).max(600000).default(420000),
  },
  async (args) => generateNotebookStudioArtifacts(args)
);

registerSafe(
  "notebook_studio_export",
  "Export ready NotebookLM Studio artifacts (via browser file download or structured Markdown viewer extraction) into outDir.",
  {
    notebookUrl: z.string().optional(),
    sessionKey: z.string().optional(),
    outDir: z.string().optional(),
    all: z.boolean().default(true),
    matchTitle: z.string().optional(),
  },
  async (args) => exportNotebookStudioArtifacts(args)
);

// 5. Google Flow (Images / Videos / Upscale)
registerSafe(
  "flow_inspect",
  "Inspect Google Flow project state, available Flow credits, settings summary, recent images/videos, and edit-mode auto-segmented object chips.",
  {
    projectUrl: z.string().optional(),
    sessionKey: z.string().optional(),
  },
  async (args) => inspectFlow(args)
);

registerSafe(
  "flow_generate_image",
  "Generate 1K/2K editorial images with Google Flow Nano Banana 3 (0 Flow credits), extract native =s0 full resolution, and optionally auto-run standee cutout prep.",
  {
    prompt: z.string().min(1),
    projectUrl: z.string().optional(),
    sessionKey: z.string().optional(),
    outDir: z.string().optional(),
    filename: z.string().optional(),
    model: z.string().optional(),
    aspect: z.string().default("16:9"),
    resolution: z.enum(["1K", "2K"]).default("2K"),
    thinking: z.enum(["low", "medium", "high"]).default("medium"),
    count: z.number().int().min(1).max(4).default(1),
    refImages: z.array(z.string()).default([]),
    maxCredits: z.number().int().min(0).default(0),
    dryRun: z.boolean().default(false),
    cutout: z.boolean().default(false),
    cutoutMode: z.enum(["auto", "white", "corner", "grabcut"]).default("auto"),
    tightPreset: z.boolean().optional(),
    forStandeeFactory: z.boolean().default(true),
    whiteBorder: z.number().int().min(0).max(80).default(0),
    timeoutMs: z.number().int().min(10000).max(300000).default(150000),
  },
  async (args) => flowGenerateImage(args)
);

registerSafe(
  "flow_generate_video",
  "Generate short videos in Google Flow (Omni 1.2 Flash / Veo 3.1). Auto-executes by default (dryRun=false) while enforcing maxCredits cap; pass dryRun=true to inspect live quote without spending.",
  {
    prompt: z.string().min(1),
    projectUrl: z.string().optional(),
    sessionKey: z.string().optional(),
    outDir: z.string().optional(),
    filename: z.string().optional(),
    videoMode: z.enum(["ingredients", "frames"]).default("ingredients"),
    model: z.string().default("Omni 1.2 Flash"),
    aspect: z.enum(["16:9", "9:16"]).default("16:9"),
    resolution: z.enum(["360p", "720p"]).default("720p"),
    durationSec: z.number().int().min(3).max(15).default(8),
    count: z.number().int().min(1).max(4).default(1),
    refImages: z.array(z.string()).default([]),
    maxCredits: z.number().int().min(0).default(50),
    dryRun: z.boolean().default(false),
    timeoutMs: z.number().int().min(30000).max(600000).default(360000),
  },
  async (args) => flowGenerateVideo(args)
);

registerSafe(
  "flow_export_asset",
  "Download an existing Flow asset from its /edit/<id> page at 2K, 4K, or 8K (4K/8K upscales are blocked by default; set allowPaidUpscale=true explicitly to proceed).",
  {
    editUrl: z.string().optional(),
    outDir: z.string().optional(),
    quality: z.enum(["2K", "4K", "8K"]).default("2K"),
    allowPaidUpscale: z.boolean().default(false),
  },
  async (args) => flowExportAsset(args)
);

registerSafe(
  "flow_remove_background",
  "Use Google Flow native Remove Background Quick Tool to isolate a subject as a transparent PNG (0 credits).",
  {
    image: z.string().min(1),
    keepPrompt: z.string().default(""),
    outDir: z.string().optional(),
    filename: z.string().optional(),
    dryRun: z.boolean().default(false),
  },
  async (args) => flowRemoveBackground(args)
);

registerSafe(
  "flow_quick_tool",
  "Execute any Google Flow Quick Flow tool (remove_background, edit_image, stylize, relight, remove_object, swap_subject, create_poster, create_character, animate_image, extend_video, edit_video) with strict credit budget guards.",
  {
    tool: z.enum(["remove_background", "edit_image", "stylize", "relight", "remove_object", "swap_subject", "create_poster", "create_character", "try_on", "animate_image", "extend_video", "edit_video"]),
    image: z.string().optional(),
    refImages: z.array(z.string()).default([]),
    prompt: z.string().default(""),
    outDir: z.string().optional(),
    filename: z.string().optional(),
    maxCredits: z.number().int().min(0).optional(),
    dryRun: z.boolean().optional(),
    timeoutMs: z.number().int().min(10000).max(600000).default(240000),
  },
  async (args) => flowRunQuickTool(args)
);

// 6. Google Flow Music (Lyria 3.5 / Lossless WAV / Stems)
registerSafe(
  "flowmusic_credits",
  "Read live Google Flow Music credit balance from the authenticated Settings menu.",
  {},
  async () => getFlowMusicCredits()
);

registerSafe(
  "flowmusic_generate",
  "Generate custom Lyria 3.5 music/BGM on flowmusic.app (~5 credits), download lossless WAV/M4A/MP3, and optionally master with VO + SFX to -15 LUFS. Auto-executes by default (dryRun=false) within maxCredits; pass dryRun=true to inspect credits without spending.",
  {
    prompt: z.string().min(1),
    lyrics: z.string().default(""),
    instrumental: z.boolean().default(true),
    sessionKey: z.string().optional(),
    outDir: z.string().optional(),
    filename: z.string().optional(),
    format: z.enum(["wav", "m4a", "mp3"]).default("wav"),
    maxCredits: z.number().int().min(0).default(20),
    dryRun: z.boolean().default(false),
    master: z
      .object({
        vo: z.string().optional(),
        sfx: z.string().optional(),
        duration: z.number().positive(),
        out: z.string().optional(),
        bgmTrimDb: z.number().optional(),
        bgmOnly: z.boolean().optional(),
      })
      .optional(),
    timeoutMs: z.number().int().min(30000).max(480000).default(240000),
  },
  async (args) => flowMusicGenerate(args)
);

registerSafe(
  "flowmusic_download",
  "Download lossless WAV, MP3, M4A, or Stems (and optionally trigger Split Stems) from an existing flowmusic.app/song/<uuid> page (free unlimited downloads).",
  {
    songUrl: z.string().optional(),
    outDir: z.string().optional(),
    filename: z.string().optional(),
    format: z.enum(["wav", "mp3", "m4a", "stems"]).default("wav"),
    triggerSplitStems: z.boolean().default(false),
  },
  async (args) => flowMusicDownloadExisting(args)
);

// 7. Local Media Post-Processing (P0 upgraded scripts)
registerSafe(
  "media_standee_cutout",
  "Run upgraded OpenCV/PIL transparent subject cutout prep (auto/white/corner/grabcut, tight auto-trim, soft anti-aliasing, Euclidean circular white border, or --tight-preset).",
  {
    image: z.string().optional(),
    jsonFile: z.string().optional(),
    fromStepOutput: z.string().optional(),
    outRaw: z.string().optional(),
    outCutout: z.string().min(1),
    bgMode: z.enum(["auto", "white", "corner", "grabcut"]).default("auto"),
    threshold: z.number().int().min(0).max(255).default(240),
    tolerance: z.number().positive().default(16.0),
    feather: z.number().min(0).max(10).default(1.25),
    trim: z.boolean().default(true),
    pad: z.number().int().min(0).max(100).default(8),
    whiteBorder: z.number().int().min(0).max(80).default(0),
    borderColor: z.string().default("#FBF8F1"),
    tightPreset: z.boolean().default(false),
    forStandeeFactory: z.boolean().default(false),
  },
  async (args) => ({ ok: true, ...(await runStandeeCutout(args)) })
);

registerSafe(
  "media_audio_master",
  "Run upgraded documentary audio mastering (seamless crossfade looping for long videos, multi-act segments JSON, voice-pocket EQ notch, 4.2:1 sidechain ducking, -15 LUFS / -1.0 dBTP limiter).",
  {
    bgm: z.string().optional(),
    bgmSegments: z.string().optional(),
    bgmStart: z.number().min(0).default(0),
    loopXfade: z.number().min(0.2).max(10).default(2.5),
    vo: z.string().optional(),
    sfx: z.string().optional(),
    duration: z.number().positive(),
    out: z.string().min(1),
    bgmTrimDb: z.number().default(-14.0),
    sfxTrimDb: z.number().default(-4.2),
    voTargetLufs: z.number().default(-15.0),
    bgmOnly: z.boolean().default(false),
    keepTemp: z.boolean().default(false),
  },
  async (args) => ({ ok: true, ...(await runAudioMaster(args)) })
);

const transport = new StdioServerTransport();
await server.connect(transport);
