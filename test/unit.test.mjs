import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { applyChangesToRepo, extractZipBuffer } from "../src/lib/apply.mjs";
import { FLOW_QUICK_TOOLS, flowExportAsset, flowGenerateImage, flowGenerateVideo, flowRunQuickTool } from "../src/drivers/flow.mjs";
import { buildProducerInstruction, flowMusicDownloadExisting, flowMusicGenerate, validateFlowMusicClipUrl } from "../src/drivers/flowmusic.mjs";
import { matchDriveUploadedItems, resolveDriveUploadWaitBudget, resolveEffectiveDriveFolderPath, uploadFilesToDriveWeb } from "../src/drivers/gdrive-web.mjs";
import { resolveGdriveInvocation, syncPackedFilesToGdrive } from "../src/lib/pack.mjs";
import {
  assertSafeCmdArgs,
  detectSecretContent,
  isSecretFilePath,
  parseWindowsCmdShim,
  resolveInsideDir,
  sanitizeFileStem,
  sanitizeSlug,
  validateDriveFolderPath,
} from "../src/lib/safe-path.mjs";
import {
  MODEL_PATTERNS,
  MODEL_TEST_ID_HINTS,
  PICKER_PRIORITY_SELECTORS,
  buildBatchWaitCommandHint,
  buildDownloadCommandHint,
  buildRecoveryGuide,
  buildWaitCommandHint,
  computeNextWaitMs,
  computeRemainingWaitMs,
  confirmCancelDeepResearchJsExpr,
  confirmGeminiTaskCard,
  dismissWellbeingDialogJsExpr,
  extractImmersiveReportJsFn,
  extractResponseTextJsFn,
  findDeepResearchPlanButtonJsFn,
  findGeneratedFilesJsFn,
  findPageErrorBannerJsExpr,
  findRateLimitBannerJsExpr,
  findSendButtonJsExpr,
  findStopButtonJsExpr,
  isDeepResearchActiveText,
  isDeepResearchChartPhaseText,
  isDeepResearchCompletedText,
  isDeepResearchRateLimitBanner,
  isModelErrorResponse,
  isModelRefusalResponse,
  isPageErrorMessage,
  isRateLimitMessage,
  normalizeGeminiModel,
  parseJsonlTasks,
  parseRateLimitResetTime,
  queryModelResponsesJsExpr,
  resolveAutoApprove,
  resolveMaxConcurrentTasks,
  resolveNewChatPacingMs,
  resolveTaskConcurrencyWarnAt,
  runGeminiBatch,
  runGeminiWeb,
  selectGeminiModelAndThinking,
  submitPromptOnly,
  waitForGeminiSession,
  waitForGeminiSessions,
  waitForPromptResult,
  waitStatusExitCode,
} from "../src/drivers/gemini-web.mjs";
import { STUDIO_ARTIFACT_TYPES, generateNotebookStudioArtifacts } from "../src/drivers/notebook.mjs";
import { CdpClient, GWB_MAIN_IDLE_URL, GWB_MAIN_TAB_MARKER_PREFIX, getDevToolsActivePortCandidates, MAIN_IDLE_KEEP_SLOTS, readChromeWsUrl, resolveDevToolsActivePortPath, resolveIdleTabTtlMs, resolveMaxPoolTabs, resolvePersistCdp, resolveWindowMode, sanitizeDownloadFilename } from "../src/lib/cdp.mjs";
import {
  HEALTHY_WORKER_NORMAL_BOUNDS,
  isGhostBoundsSafe,
  isKnownWorkerTarget,
  isStrayUserUrlInWorker,
  isUserWindowBoundsAbnormal,
  isWindowCascadedNearGhost,
  isWorkerRestoredBoundsAbnormal,
  validateWinHwndInput,
} from "../src/lib/win-ghost.mjs";
import { connectDaemonTransport, createDaemonServer, getDaemonStatus, readDaemonVersion, redactWsUrl, stopDaemon } from "../src/lib/daemon.mjs";
import { capMcpWaitArgs, DEFAULT_MCP_MAX_SYNC_WAIT_MS, withMcpTimeoutHandoff } from "../src/lib/mcp-wait.mjs";
import { isNodeVersionSupported, redactWsUrlsInText, runDoctor } from "../src/lib/doctor.mjs";
import { withBridgeLock } from "../src/lib/lock.mjs";
import { buildZipBuffer, packRepository } from "../src/lib/pack.mjs";
import { asPathList, parseArgs, resolvePromptOption } from "../src/lib/cli-args.mjs";
import { clearSurfaceCooldown, deleteSession, getSession, getSurfaceCooldown, listSessions, loadConfigSync, pruneBareGeminiSessions, setSurfaceCooldown, unsetConfigKey, updateConfig, upsertSession } from "../src/lib/state.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
// Isolate unit tests from the operator's personal ~/.google-web-bridge/config.json windowMode preference.
process.env.GWB_WINDOW_MODE = "worker";

test("lock serializes concurrent callers cleanly", async () => {
  const order = [];
  await Promise.all([
    withBridgeLock("unit-test-lock", { surface: "test", action: "a" }, async () => {
      order.push("a-start");
      await new Promise((r) => setTimeout(r, 120));
      order.push("a-end");
    }),
    (async () => {
      await new Promise((r) => setTimeout(r, 20));
      await withBridgeLock("unit-test-lock", { surface: "test", action: "b" }, async () => {
        order.push("b-start");
        order.push("b-end");
      });
    })(),
  ]);
  assert.deepEqual(order, ["a-start", "a-end", "b-start", "b-end"]);
});

test("state upsert/get/list/delete persists cleanly", async () => {
  const key = `unit-test-${Date.now()}`;
  const saved = await upsertSession(key, {
    surface: "gemini-web",
    url: "https://gemini.google.com/app/test123",
    mode: "task",
    model: "carbon",
    turns: 1,
    artifacts: ["a.txt"],
  });
  assert.equal(saved.key, key);
  const fetched = await getSession(key);
  assert.equal(fetched.url, "https://gemini.google.com/app/test123");
  const all = await listSessions({ surface: "gemini-web", prefix: key });
  assert.equal(all.length, 1);
  assert.equal(await deleteSession(key), true);
  assert.equal(await getSession(key), null);
});

test("packRepository excludes secrets/node_modules/binaries and creates valid zip + txt shards", async () => {
  const tmpRepo = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-repo-"));
  const tmpOut = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-out-"));
  try {
    await fsp.mkdir(path.join(tmpRepo, "src"), { recursive: true });
    await fsp.mkdir(path.join(tmpRepo, "node_modules", "pkg"), { recursive: true });
    await fsp.writeFile(path.join(tmpRepo, "src", "app.js"), "export const x = 42;\n".repeat(100), "utf8");
    await fsp.writeFile(path.join(tmpRepo, "README.md"), "# Hello\n", "utf8");
    await fsp.writeFile(path.join(tmpRepo, ".env"), "SECRET_KEY=topsecret\n", "utf8");
    await fsp.writeFile(path.join(tmpRepo, "package-lock.json"), "{}\n", "utf8");
    await fsp.writeFile(path.join(tmpRepo, "node_modules", "pkg", "index.js"), "ignored\n", "utf8");
    await fsp.writeFile(path.join(tmpRepo, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));

    const res = await packRepository({
      repoPath: tmpRepo,
      outDir: tmpOut,
      projectName: "sample-proj",
      format: "both",
      maxShardBytes: 1500,
    });

    assert.equal(res.fileCount, 2);
    assert.equal(res.skipped.secret, 1);
    assert.equal(res.skipped.lockfile, 1);
    assert.equal(res.skipped.ignoredDir, 1);
    assert.equal(res.skipped.binaryOrExt, 1);
    assert.ok(fs.existsSync(res.zipPath));
    assert.ok(res.txtShards.length >= 2);
    const shardAll = (await Promise.all(res.txtShards.map((s) => fsp.readFile(s.path, "utf8")))).join("\n");
    assert.ok(shardAll.includes("export const x = 42;"));
    assert.ok(!shardAll.includes("topsecret"));

    // Verify ZIP magic bytes and archive contents via built-in Node parser (no Python required);
    // cross-check with Python zipfile when available.
    const zipBuf = await fsp.readFile(res.zipPath);
    assert.equal(zipBuf.readUInt32LE(0), 0x04034b50);
    const extractedNames = extractZipBuffer(zipBuf).map((e) => e.name).sort();
    assert.deepEqual(extractedNames, ["sample-proj/README.md", "sample-proj/src/app.js"]);
    const pythonExe = process.env.GWB_PYTHON_BIN || (process.platform === "win32" ? "python" : "python3");
    try {
      const { stdout } = await execFileAsync(pythonExe, [
        "-c",
        `import zipfile, sys; z = zipfile.ZipFile(sys.argv[1]); print(','.join(sorted(z.namelist())))`,
        res.zipPath,
      ]);
      assert.equal(stdout.trim(), "sample-proj/README.md,sample-proj/src/app.js");
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  } finally {
    await fsp.rm(tmpRepo, { recursive: true, force: true });
    await fsp.rm(tmpOut, { recursive: true, force: true });
  }
});

test("buildZipBuffer + extractZipBuffer round-trip handles UTF-8 paths", () => {
  const buf = buildZipBuffer([
    { name: "中文/测试.txt", data: "你好世界" },
    { name: "src/index.ts", data: "export const v = 1;\n" },
  ]);
  assert.equal(buf.readUInt32LE(0), 0x04034b50);
  const entries = extractZipBuffer(buf);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].name, "中文/测试.txt");
  assert.equal(entries[0].data.toString("utf8"), "你好世界");
  assert.equal(entries[1].data.toString("utf8"), "export const v = 1;\n");
});

test("applyChangesToRepo previews diffs, blocks secrets/traversal, backs up, and applies edits safely", async () => {
  const tmpTarget = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-apply-tgt-"));
  const tmpWork = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-apply-src-"));
  try {
    await fsp.mkdir(path.join(tmpTarget, "src"), { recursive: true });
    await fsp.writeFile(path.join(tmpTarget, "src", "a.ts"), "const x = 1;\n", "utf8");
    await fsp.writeFile(path.join(tmpTarget, "src", "same.ts"), "same\n", "utf8");
    await fsp.writeFile(path.join(tmpTarget, ".env"), "KEEP=original\n", "utf8");

    const zipPath = path.join(tmpWork, "edited.zip");
    const zipBuf = buildZipBuffer([
      { name: "my-proj/src/a.ts", data: "const x = 2;\nconst y = 3;\n" },
      { name: "my-proj/src/same.ts", data: "same\n" },
      { name: "my-proj/src/new.ts", data: "export const added = true;\n" },
      { name: "my-proj/.env", data: "HACKED=1\n" },
      { name: "my-proj/../escape.txt", data: "bad\n" },
    ]);
    await fsp.writeFile(zipPath, zipBuf);

    // Dry run first: zero writes
    const preview = await applyChangesToRepo({ sourcePath: zipPath, targetRepoPath: tmpTarget, dryRun: true });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.strippedPrefix, "my-proj/");
    assert.equal(preview.summary.modifiedCount, 1);
    assert.equal(preview.summary.addedCount, 1);
    assert.equal(preview.summary.unchangedCount, 1);
    assert.equal(preview.summary.blockedCount, 2);
    assert.equal(await fsp.readFile(path.join(tmpTarget, "src", "a.ts"), "utf8"), "const x = 1;\n");

    // Apply with backup
    const bakDir = path.join(tmpWork, "backup");
    const applied = await applyChangesToRepo({
      sourcePath: zipPath,
      targetRepoPath: tmpTarget,
      dryRun: false,
      backupDir: bakDir,
    });
    assert.equal(applied.applied, true);
    assert.equal(await fsp.readFile(path.join(tmpTarget, "src", "a.ts"), "utf8"), "const x = 2;\nconst y = 3;\n");
    assert.equal(await fsp.readFile(path.join(tmpTarget, "src", "new.ts"), "utf8"), "export const added = true;\n");
    assert.equal(await fsp.readFile(path.join(tmpTarget, ".env"), "utf8"), "KEEP=original\n");
    assert.equal(await fsp.readFile(path.join(bakDir, "src", "a.ts"), "utf8"), "const x = 1;\n");
  } finally {
    await fsp.rm(tmpTarget, { recursive: true, force: true });
    await fsp.rm(tmpWork, { recursive: true, force: true });
  }
});

test("MCP server initializes and lists all 33 tools over stdio JSON-RPC", async () => {
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [path.join(ROOT, "src", "index.mjs")], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  const responses = [];
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString("utf8");
    let nl;
    while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "unit-test", version: "1.0" } },
  });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !responses.some((r) => r.id === 2)) {
    await new Promise((r) => setTimeout(r, 80));
  }
  child.kill();

  const initRes = responses.find((r) => r.id === 1);
  const listRes = responses.find((r) => r.id === 2);
  assert.ok(initRes?.result?.serverInfo?.name === "google-web-bridge");
  const tools = listRes?.result?.tools || [];
  const names = tools.map((t) => t.name);
  assert.equal(names.length, 33);
  assert.ok(names.includes("gemini_web_download"), "missing gemini_web_download tool");
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  for (const alias of ["auto", "fast", "thinking", "pro", "hydrogen", "neon", "carbon"]) {
    assert.ok(byName.gemini_web_run.inputSchema.properties.model.enum.includes(alias), `gemini_web_run missing model ${alias}`);
    assert.ok(byName.gemini_batch.inputSchema.properties.model.enum.includes(alias), `gemini_batch missing model ${alias}`);
    assert.ok(byName.gemini_batch.inputSchema.properties.tasks.items.properties.model.enum.includes(alias), `gemini_batch task missing model ${alias}`);
  }
  for (const alias of ["fast", "thinking", "pro", "hydrogen", "neon", "carbon"]) {
    assert.ok(byName.notebook_ask.inputSchema.properties.model.enum.includes(alias), `notebook_ask missing model ${alias}`);
  }
  assert.equal(byName.gemini_web_run.inputSchema.properties.maxResetWaitMs.default, 5400000);
  assert.equal(byName.flow_generate_video.inputSchema.properties.dryRun.default, false);
  assert.equal(byName.flow_export_asset.inputSchema.properties.allowPaidUpscale.default, true);
  assert.equal(byName.flowmusic_generate.inputSchema.properties.dryRun.default, false);
  for (const required of [
    "bridge_status",
    "bridge_close_worker",
    "repo_pack",
    "gdrive_upload",
    "gdrive_list",
    "gdrive_pull",
    "repo_apply_changes",
    "gemini_web_run",
    "gemini_task_confirm",
    "gemini_batch",
    "notebook_inspect",
    "notebook_studio_inspect",
    "notebook_studio_generate",
    "notebook_studio_export",
    "flow_generate_image",
    "flow_generate_video",
    "flow_remove_background",
    "flow_quick_tool",
    "flowmusic_generate",
    "flowmusic_download",
    "media_standee_cutout",
    "media_audio_master",
  ]) {
    assert.ok(names.includes(required), `missing tool ${required}`);
  }
});

test("parseJsonlTasks parses defaults, skips comments, and rejects malformed lines", () => {
  const tasks = parseJsonlTasks(
    `# comment\n\n{"prompt":"hello"}\n{"id":"t2","prompt":"world","temporary":true,"model":"carbon"}\n`,
    { model: "neon", thinking: "high" }
  );
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].id, "item-001");
  assert.equal(tasks[0].model, "neon");
  assert.equal(tasks[0].temporary, false);
  assert.equal(tasks[1].id, "t2");
  assert.equal(tasks[1].model, "carbon");
  assert.equal(tasks[1].temporary, true);

  assert.throws(() => parseJsonlTasks(`{"id":"bad"}`), /missing non-empty "prompt"/i);
  assert.throws(() => parseJsonlTasks(`{broken`), /Invalid JSON/i);
});

test("temporary chat, batch, studio, and flow safety guards fail fast offline", async () => {
  await assert.rejects(
    () => runGeminiWeb({ prompt: "hi", temporary: true, conversationUrl: "https://gemini.google.com/app/abc" }),
    /cannot be combined with conversationUrl/i
  );
  await assert.rejects(
    () => runGeminiWeb({ prompt: "hi", temporary: true, mode: "task" }),
    /only supported in chat mode/i
  );
  await assert.rejects(() => runGeminiBatch({ tasks: [] }), /Provide non-empty jsonlPath or tasks/i);
  await assert.rejects(
    () => generateNotebookStudioArtifacts({ types: ["nonexistent_type"] }),
    /Unknown Studio artifact type/i
  );
  await assert.rejects(
    () => flowRunQuickTool({ tool: "bad_flow_tool" }),
    /Unknown Flow tool/i
  );
  await assert.rejects(
    () => flowExportAsset({ quality: "4K", allowPaidUpscale: false }),
    /allowPaidUpscale=true/i
  );
  assert.ok(STUDIO_ARTIFACT_TYPES.audio_overview?.dataType === "1");
  assert.ok(FLOW_QUICK_TOOLS.remove_background?.defaultCredits === 0);
});

test("applyChangesToRepo blocks symlink directory escapes and keeps matching repo subdirs", async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-sym-"));
  const repoDir = path.join(tmpRoot, "repo");
  const outsideDir = path.join(tmpRoot, "outside");
  await fsp.mkdir(path.join(repoDir, "src"), { recursive: true });
  await fsp.mkdir(outsideDir, { recursive: true });
  await fsp.writeFile(path.join(outsideDir, "victim.txt"), "SAFE\n", "utf8");
  try {
    // Patch containing only "src/file.ts" must NOT strip "src/" when repo/src exists
    const patchZip = path.join(tmpRoot, "patch.zip");
    await fsp.writeFile(patchZip, buildZipBuffer([{ name: "src/kept.ts", data: "export const k = 1;\n" }]));
    const res = await applyChangesToRepo({ sourcePath: patchZip, targetRepoPath: repoDir, dryRun: false });
    assert.equal(res.strippedPrefix, null);
    assert.ok(fs.existsSync(path.join(repoDir, "src", "kept.ts")));

    // Symlink escape check (skip gracefully only if OS lacks symlink privilege)
    let linked = false;
    try {
      await fsp.symlink(outsideDir, path.join(repoDir, "linked_out"), process.platform === "win32" ? "junction" : "dir");
      linked = true;
    } catch {}
    if (linked) {
      const symZip = path.join(tmpRoot, "sym.zip");
      await fsp.writeFile(symZip, buildZipBuffer([{ name: "repo/linked_out/victim.txt", data: "PWNED\n" }]));
      const symRes = await applyChangesToRepo({ sourcePath: symZip, targetRepoPath: repoDir, dryRun: false });
      assert.equal(symRes.summary.blockedCount, 1);
      assert.equal(await fsp.readFile(path.join(outsideDir, "victim.txt"), "utf8"), "SAFE\n");
    }
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("resolveAutoApprove defaults true, honors env opt-out, and respects explicit overrides", async () => {
  const prev = process.env.GWB_AUTO_APPROVE_TASK;
  try {
    delete process.env.GWB_AUTO_APPROVE_TASK;
    assert.equal(resolveAutoApprove(undefined), true);
    assert.equal(resolveAutoApprove(false), false);
    process.env.GWB_AUTO_APPROVE_TASK = "0";
    assert.equal(resolveAutoApprove(undefined), false);
    assert.equal(resolveAutoApprove(true), true);
    process.env.GWB_AUTO_APPROVE_TASK = "false";
    assert.equal(resolveAutoApprove(undefined), false);
    process.env.GWB_AUTO_APPROVE_TASK = "1";
    assert.equal(resolveAutoApprove(undefined), true);
  } finally {
    if (prev === undefined) delete process.env.GWB_AUTO_APPROVE_TASK;
    else process.env.GWB_AUTO_APPROVE_TASK = prev;
  }
  await assert.rejects(() => confirmGeminiTaskCard({ decision: "maybe", conversationUrl: "https://gemini.google.com/app/x" }), /decision must be/i);
  await assert.rejects(() => confirmGeminiTaskCard({ decision: "allow" }), /Provide conversationUrl or a saved sessionKey/i);
});

test("waitForPromptResult waits through interim subagent dispatch response until final synthesis settles", async () => {
  const snaps = [
    // 1) Interim dispatch while subagents still running (even if stop button is hidden)
    { url: "https://gemini.google.com/app/x", respCount: 1, stopVisible: false, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 20, mc: "Dispatched 3 agents", subagents: { count: 1, running: true, latestIsDispatch: true, rows: [{ text: "Running", done: false, inLatest: true }], waitingBanner: null } },
    { url: "https://gemini.google.com/app/x", respCount: 1, stopVisible: false, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 20, mc: "Dispatched 3 agents", subagents: { count: 1, running: true, latestIsDispatch: true, rows: [{ text: "Running", done: false, inLatest: true }], waitingBanner: null } },
    // 2) Subagents finished, still on interim dispatch turn before synthesis mounts
    { url: "https://gemini.google.com/app/x", respCount: 1, stopVisible: false, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 20, mc: "Dispatched 3 agents", subagents: { count: 1, running: false, latestIsDispatch: true, rows: [{ text: "All subagents done", done: true, inLatest: true }], waitingBanner: null } },
    { url: "https://gemini.google.com/app/x", respCount: 1, stopVisible: false, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 20, mc: "Dispatched 3 agents", subagents: { count: 1, running: false, latestIsDispatch: true, rows: [{ text: "All subagents done", done: true, inLatest: true }], waitingBanner: null } },
    // 3) Final synthesis response #2 mounts and stabilizes across 3 ticks
    { url: "https://gemini.google.com/app/x", respCount: 2, stopVisible: true, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 5, mc: "Final", subagents: { count: 1, running: false, latestIsDispatch: false, rows: [{ text: "All subagents done", done: true, inLatest: false }], waitingBanner: null } },
    { url: "https://gemini.google.com/app/x", respCount: 2, stopVisible: false, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 22, mc: "Final synthesis report", subagents: { count: 1, running: false, latestIsDispatch: false, rows: [{ text: "All subagents done", done: true, inLatest: false }], waitingBanner: null } },
    { url: "https://gemini.google.com/app/x", respCount: 2, stopVisible: false, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 22, mc: "Final synthesis report", subagents: { count: 1, running: false, latestIsDispatch: false, rows: [{ text: "All subagents done", done: true, inLatest: false }], waitingBanner: null } },
    { url: "https://gemini.google.com/app/x", respCount: 2, stopVisible: false, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 22, mc: "Final synthesis report", subagents: { count: 1, running: false, latestIsDispatch: false, rows: [{ text: "All subagents done", done: true, inLatest: false }], waitingBanner: null } },
    { url: "https://gemini.google.com/app/x", respCount: 2, stopVisible: false, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 22, mc: "Final synthesis report", subagents: { count: 1, running: false, latestIsDispatch: false, rows: [{ text: "All subagents done", done: true, inLatest: false }], waitingBanner: null } },
  ];
  let idx = 0;
  const fakeCdp = {
    async assertNoRecaptchaOrBlock() {},
    async evalJs() {
      return snaps[Math.min(idx++, snaps.length - 1)];
    },
  };
  const res = await waitForPromptResult(fakeCdp, "sid-mock", 0, { wait: true, pollMs: 5, timeoutMs: 5000 });
  assert.equal(res.status, "completed");
  assert.equal(res.responseCount, 2);
  assert.equal(res.responseText, "Final synthesis report");
  assert.equal(res.subagents.count, 1);
  assert.equal(res.subagents.running, false);
  assert.equal(res.subagents.latestIsDispatch, false);
});

test("waitForPromptResult waits through Hydrogen-style subagent dispatch without remy-subagents-status-row", async () => {
  const snaps = [
    { url: "https://gemini.google.com/app/h", respCount: 2, stopVisible: false, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 30, mc: "已并行派出 2 个原生子代理，正在等待结果。", subagents: { count: 0, sawParallelInTurn: true, running: true, latestIsDispatch: true, latestThinkingDone: false, rows: [], waitingBanner: null } },
    { url: "https://gemini.google.com/app/h", respCount: 2, stopVisible: false, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 30, mc: "已并行派出 2 个原生子代理，正在等待结果。", subagents: { count: 0, sawParallelInTurn: true, running: false, latestIsDispatch: true, latestThinkingDone: false, rows: [], waitingBanner: null } },
    { url: "https://gemini.google.com/app/h", respCount: 3, stopVisible: false, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 26, mc: "SUB_A_OK 391 / SUB_B_OK 551", subagents: { count: 0, sawParallelInTurn: true, running: false, latestIsDispatch: false, latestThinkingDone: true, rows: [], waitingBanner: null } },
    { url: "https://gemini.google.com/app/h", respCount: 3, stopVisible: false, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 26, mc: "SUB_A_OK 391 / SUB_B_OK 551", subagents: { count: 0, sawParallelInTurn: true, running: false, latestIsDispatch: false, latestThinkingDone: true, rows: [], waitingBanner: null } },
    { url: "https://gemini.google.com/app/h", respCount: 3, stopVisible: false, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 26, mc: "SUB_A_OK 391 / SUB_B_OK 551", subagents: { count: 0, sawParallelInTurn: true, running: false, latestIsDispatch: false, latestThinkingDone: true, rows: [], waitingBanner: null } },
    { url: "https://gemini.google.com/app/h", respCount: 3, stopVisible: false, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 26, mc: "SUB_A_OK 391 / SUB_B_OK 551", subagents: { count: 0, sawParallelInTurn: true, running: false, latestIsDispatch: false, latestThinkingDone: true, rows: [], waitingBanner: null } },
  ];
  let idx = 0;
  const fakeCdp = { async assertNoRecaptchaOrBlock() {}, async evalJs() { return snaps[Math.min(idx++, snaps.length - 1)]; } };
  const res = await waitForPromptResult(fakeCdp, "sid-h", 0, { wait: true, pollMs: 5, timeoutMs: 5000 });
  assert.equal(res.status, "completed");
  assert.equal(res.responseCount, 3);
  assert.equal(res.responseText, "SUB_A_OK 391 / SUB_B_OK 551");
});

test("CDP daemon multiplexes concurrent clients over one upstream socket, routes session events, and rejects bad tokens", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-daemon-"));
  const stateFile = path.join(tmpDir, "daemon.json");
  let upstreamOpens = 0;
  let upstreamClosed = false;
  let nextSid = 1;
  const detachedSids = [];
  let mockWs = null;

  function makeMockWs() {
    const et = new EventTarget();
    const ws = {
      readyState: 1,
      addEventListener: (t, fn, o) => et.addEventListener(t, fn, o),
      removeEventListener: (t, fn) => et.removeEventListener(t, fn),
      emitMessage(obj) {
        const ev = new Event("message");
        ev.data = JSON.stringify(obj);
        et.dispatchEvent(ev);
      },
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.method === "Target.attachToTarget") {
          const sid = `sid-${nextSid++}`;
          setTimeout(() => ws.emitMessage({ id: msg.id, result: { sessionId: sid } }), 10);
        } else if (msg.method === "Target.detachFromTarget") {
          detachedSids.push(msg.params?.sessionId);
          ws.emitMessage({ id: msg.id, result: {} });
        } else if (msg.method === "Echo.test") {
          const delay = msg.params?.delayMs || 5;
          setTimeout(() => ws.emitMessage({ id: msg.id, result: { tag: msg.params?.tag, seenId: msg.id } }), delay);
        } else {
          ws.emitMessage({ id: msg.id, result: { ok: true } });
        }
      },
      close() {
        if (ws.readyState === 3) return;
        ws.readyState = 3;
        upstreamClosed = true;
        et.dispatchEvent(new Event("close"));
      },
    };
    return ws;
  }

  const daemon = await createDaemonServer({
    stateFile,
    port: 0,
    heartbeatMs: 0,
    upstreamFactory: async () => {
      upstreamOpens++;
      mockWs = makeMockWs();
      return { ws: mockWs, wsUrl: "ws://127.0.0.1:0/devtools/browser/mock" };
    },
  });

  try {
    // Reject wrong token
    await assert.rejects(
      () => connectDaemonTransport({ stateFile, tokenOverride: "deadbeef", connectTimeoutMs: 3000 }),
      /invalid token/i
    );

    // Connect two clients concurrently; upstream must open strictly once
    const [c1, c2] = await Promise.all([
      CdpClient.connect(5000, { stateFile }),
      CdpClient.connect(5000, { stateFile }),
    ]);
    assert.equal(upstreamOpens, 1);
    assert.equal(c1.meta.viaDaemon, true);

    // Overlapping local id=1 requests returning out of order must not collide
    const [r1, r2] = await Promise.all([
      c1.call("Echo.test", { tag: "slow-c1", delayMs: 40 }),
      c2.call("Echo.test", { tag: "fast-c2", delayMs: 5 }),
    ]);
    assert.equal(r1.tag, "slow-c1");
    assert.equal(r2.tag, "fast-c2");

    // Session-scoped events route only to owning client
    const a1 = await c1.call("Target.attachToTarget", { targetId: "T1", flatten: true });
    const a2 = await c2.call("Target.attachToTarget", { targetId: "T2", flatten: true });
    const c1Events = [];
    const c2Events = [];
    c1.on("Page.javascriptDialogOpening", (p, sid) => c1Events.push({ p, sid }));
    c2.on("Page.javascriptDialogOpening", (p, sid) => c2Events.push({ p, sid }));
    mockWs.emitMessage({ method: "Page.javascriptDialogOpening", sessionId: a1.sessionId, params: { type: "beforeunload" } });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(c1Events.length, 1);
    assert.equal(c1Events[0].sid, a1.sessionId);
    assert.equal(c2Events.length, 0);

    // Closing c1 detaches c1's session but keeps upstream alive for c2
    await c1.close();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(upstreamClosed, false);
    assert.ok(detachedSids.includes(a1.sessionId));
    assert.ok(!detachedSids.includes(a2.sessionId));
    const afterClose = await c2.call("Echo.test", { tag: "still-alive" });
    assert.equal(afterClose.tag, "still-alive");
    assert.equal(upstreamOpens, 1);

    // Status omits secret token
    const st = await getDaemonStatus({ stateFile });
    assert.equal(st.running, true);
    assert.equal(st.upstreamConnectCount, 1);
    assert.equal("token" in st, false);
    await c2.close();
  } finally {
    await daemon.shutdown();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("normalizeGeminiModel maps fast/thinking/pro aliases and MODEL_PATTERNS matches EN/ZH tiers safely", () => {
  assert.equal(normalizeGeminiModel("fast"), "hydrogen");
  assert.equal(normalizeGeminiModel("Thinking"), "neon");
  assert.equal(normalizeGeminiModel(" PRO "), "carbon");
  assert.equal(normalizeGeminiModel("auto"), "auto");
  assert.equal(normalizeGeminiModel("carbon"), "carbon");
  assert.equal(normalizeGeminiModel(""), "");

  const toRe = (lit) => {
    const m = /^\/(.*)\/([a-z]*)$/.exec(lit);
    assert.ok(m, `Invalid regex literal: ${lit}`);
    return new RegExp(m[1], m[2]);
  };
  const reAuto = toRe(MODEL_PATTERNS.auto);
  const reFast = toRe(MODEL_PATTERNS.hydrogen);
  const reThink = toRe(MODEL_PATTERNS.neon);
  const rePro = toRe(MODEL_PATTERNS.carbon);
  const excluded = /^(?:思考等级|Thinking\s*level)|升级|\bUpgrade\b/i;

  assert.equal(reAuto.test("自动 为每项任务选择最佳模型"), true);
  assert.equal(reAuto.test("Auto Chooses the best model"), true);
  assert.equal(reFast.test("4 Hydrogen 日常帮助"), true);
  assert.equal(reFast.test("Fast Answers quickly"), true);
  assert.equal(reFast.test("快速模式 日常帮助"), true);
  assert.equal(reFast.test("2.5 Flash"), true);
  assert.equal(reFast.test("Thinking Fast reasoning"), false);

  assert.equal(reThink.test("4 Neon 更深入的分析"), true);
  assert.equal(reThink.test("Thinking Solves complex problems"), true);
  assert.equal(reThink.test("思考模式 解决复杂问题"), true);
  assert.equal(reThink.test("Thinking level High"), false);
  assert.equal(reThink.test("思考等级 高"), false);

  assert.equal(rePro.test("4 Carbon 代码和复杂工作"), true);
  assert.equal(rePro.test("Pro Advanced math and code"), true);
  assert.equal(rePro.test("3.1 Pro"), true);
  assert.equal(rePro.test("Thinking Solves complex problems"), false);
  assert.equal(excluded.test("Upgrade to Google AI Pro"), true);
  assert.equal(excluded.test("升级到 Google AI Pro"), true);
  assert.equal(excluded.test("Thinking level High"), true);
});

test("resolveDevToolsActivePortPath discovers multi-channel browsers across OSes and honors env override", () => {
  const winCandidates = getDevToolsActivePortCandidates({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
    homedir: "C:\\Users\\demo",
  });
  assert.ok(winCandidates[0].endsWith("Google\\Chrome\\User Data\\DevToolsActivePort"));
  assert.ok(winCandidates.some((p) => p.includes("Chrome Beta")));
  assert.ok(winCandidates.some((p) => p.includes("Chrome SxS")));
  assert.ok(winCandidates.some((p) => p.includes("Microsoft\\Edge")));
  assert.ok(winCandidates.some((p) => p.includes("Brave-Browser")));

  const betaWin = winCandidates.find((p) => p.includes("Chrome Beta"));
  assert.equal(
    resolveDevToolsActivePortPath({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
      existsSync: (p) => p === betaWin,
    }),
    betaWin
  );
  // Falls back to default Chrome Stable path when none exist
  assert.equal(
    resolveDevToolsActivePortPath({
      platform: "darwin",
      env: {},
      homedir: "/Users/demo",
      existsSync: () => false,
    }),
    "/Users/demo/Library/Application Support/Google/Chrome/DevToolsActivePort"
  );
  // Picks Brave on macOS when present
  const braveMac = "/Users/demo/Library/Application Support/BraveSoftware/Brave-Browser/DevToolsActivePort";
  assert.equal(
    resolveDevToolsActivePortPath({
      platform: "darwin",
      env: {},
      homedir: "/Users/demo",
      existsSync: (p) => p === braveMac,
    }),
    braveMac
  );
  // Honors XDG_CONFIG_HOME on Linux
  assert.equal(
    resolveDevToolsActivePortPath({
      platform: "linux",
      env: { XDG_CONFIG_HOME: "/xdg" },
      homedir: "/home/demo",
      existsSync: (p) => p === "/xdg/chromium/DevToolsActivePort",
    }),
    "/xdg/chromium/DevToolsActivePort"
  );
  // Honors explicit GWB_DEVTOOLS_PORT_FILE override
  assert.equal(
    resolveDevToolsActivePortPath({
      platform: "linux",
      env: { GWB_DEVTOOLS_PORT_FILE: "/custom/DevToolsActivePort" },
      existsSync: () => false,
    }),
    "/custom/DevToolsActivePort"
  );
});

test("openWorkerTab applies desktop viewport override on minimized-worker tabs before navigate, not on ghost-worker", async () => {
  async function runScenario(mode) {
    const mockWs = new EventTarget();
    mockWs.readyState = 1;
    mockWs.send = () => {};
    mockWs.close = () => {};
    const client = new CdpClient(mockWs, {});
    const events = [];
    const pages = [{ targetId: "anchor-1", url: "about:blank#gwb-anchor", title: "" }];
    client.readWorkerState = async () => ({
      mode,
      windowId: 77,
      anchorTargetId: "anchor-1",
      targetId: "anchor-1",
      defaultTargetId: null,
      tabs: {},
    });
    client.writeWorkerState = async () => {};
    client.listPages = async () => [...pages];
    client.attachTab = async (tid) => {
      events.push(`attach:${tid}`);
      return { targetId: tid, sessionId: `sid-${tid}` };
    };
    client.evalJs = async () => {
      pages.push({ targetId: "tab-2", url: "about:blank", title: "" });
    };
    client.navigateTab = async (sid, url) => {
      events.push(`navigate:${sid}:${url}`);
    };
    client.call = async (method, params, sid) => {
      if (method === "Browser.getWindowForTarget") return { windowId: 77 };
      if (method === "Emulation.setDeviceMetricsOverride") {
        events.push(`viewport:${sid}:${params.width}x${params.height}`);
        return {};
      }
      return {};
    };
    await client.openWorkerTab("https://gemini.google.com/app", { tabKey: "k1" });
    return events;
  }

  const minEvents = await runScenario("minimized-worker");
  const vpIdx = minEvents.indexOf("viewport:sid-tab-2:1440x900");
  const navIdx = minEvents.indexOf("navigate:sid-tab-2:https://gemini.google.com/app");
  assert.ok(vpIdx !== -1, `expected viewport override, got ${JSON.stringify(minEvents)}`);
  assert.ok(vpIdx < navIdx, `expected viewport override before navigate, got ${JSON.stringify(minEvents)}`);

  const ghostEvents = await runScenario("ghost-worker");
  assert.equal(ghostEvents.some((e) => e.startsWith("viewport:")), false);
});

test("buildProducerInstruction handles instrumental, vocal+lyrics, and inline fallback", () => {
  const inst = buildProducerInstruction("Warm cello", { instrumental: true, styleAttached: true });
  assert.match(inst, /instrumental/i);
  assert.match(inst, /no vocals/i);
  assert.match(inst, /attached style/i);

  const vocalAttached = buildProducerInstruction("Indie pop", {
    instrumental: false,
    lyrics: "[Verse 1]\nHello",
    styleAttached: true,
    lyricsAttached: true,
  });
  assert.match(vocalAttached, /attached style and lyrics/i);

  const fallback = buildProducerInstruction("Indie pop", {
    instrumental: false,
    lyrics: "[Verse 1]\nHello",
    styleAttached: false,
    lyricsAttached: false,
  });
  assert.match(fallback, /Indie pop/);
  assert.match(fallback, /\[Verse 1\]/);
});

test("flowMusicGenerate opt-in dryRun=true opens root URL with wantComposer and skips submit/pacing", async () => {
  const origAcquire = CdpClient.acquire;
  let evalCount = 0;
  let released = false;
  let openedUrl = null;
  let openedOpts = null;
  CdpClient.acquire = async () => ({
    async openWorkerTab(url, opts) {
      openedUrl = url;
      openedOpts = opts;
      return { targetId: "fm-1", sessionId: "sid-fm" };
    },
    async waitForCondition() {},
    async assertNoRecaptchaOrBlock() {},
    async evalJs() {
      evalCount++;
      if (evalCount === 1) return 100; // creditsBefore
      return { ok: true, uiMode: "producer", inlinePrompt: true, canGenerate: true, textareaCount: 1 }; // prep
    },
    async release() { released = true; },
  });
  try {
    const res = await flowMusicGenerate({ prompt: "Warm minimalist cello", dryRun: true });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.equal(res.creditsBefore, 100);
    assert.equal(res.prep.uiMode, "producer");
    assert.equal(openedUrl, "https://www.flowmusic.app/");
    assert.equal(openedOpts?.reuseIfUrlStartsWith, "https://www.flowmusic.app/session");
    assert.match(res.note, /0 credits spent/i);
    assert.equal(evalCount, 2, "must not execute beforeSongs/submit evalJs during opt-in dryRun");
    assert.equal(released, true);
  } finally {
    CdpClient.acquire = origAcquire;
  }
});

test("redactWsUrl masks CDP browser/page GUIDs while preserving host and port", () => {
  assert.equal(
    redactWsUrl("ws://127.0.0.1:9222/devtools/browser/7163cc35-996c-4098-8303-a8ce1ae1f00f"),
    "ws://127.0.0.1:9222/devtools/browser/<redacted>"
  );
  assert.equal(
    redactWsUrl("ws://127.0.0.1:9222/devtools/page/ABCDEF123456"),
    "ws://127.0.0.1:9222/devtools/page/<redacted>"
  );
  assert.equal(redactWsUrl(null), null);
});

test("queryModelResponsesJsExpr and extractResponseTextJsFn support legacy and redesigned Gemini DOM while hiding UI chrome", () => {
  const makeStyleHost = () => {
    const appended = [];
    return {
      appended,
      appendChild(el) {
        el.removed = false;
        el.remove = () => { el.removed = true; };
        appended.push(el);
      },
    };
  };

  const runExpr = (expr, doc) => new Function("document", `return (${expr});`)(doc);

  // 1) Legacy preferred when present (avoids double-counting nested data-test-id)
  const legacyNode = { id: "legacy-1" };
  const nestedNewNode = { id: "nested-1" };
  const docLegacy = {
    querySelectorAll: (sel) => (sel === "model-response" ? [legacyNode] : sel === '[data-test-id="model-response"]' ? [nestedNewNode] : []),
  };
  assert.deepEqual(runExpr(queryModelResponsesJsExpr(), docLegacy), [legacyNode]);

  // 2) Redesigned fallback when legacy is absent
  const docNew = {
    querySelectorAll: (sel) => (sel === '[data-test-id="model-response"]' ? [nestedNewNode] : []),
  };
  assert.deepEqual(runExpr(queryModelResponsesJsExpr(), docNew), [nestedNewNode]);

  // 3) Redesigned response extracts only [data-model-response-turn-id] and removes temp <style>
  const head = makeStyleHost();
  const docExtract = {
    head,
    createElement: (tag) => ({ tag, textContent: "" }),
  };
  const bodyEl = { innerText: "  Hello world  " };
  const redesignedResp = {
    querySelectorAll: (sel) => (sel === "[data-model-response-turn-id]" ? [bodyEl] : []),
  };
  const extractor = runExpr(extractResponseTextJsFn(), docExtract);
  assert.equal(extractor(redesignedResp), "Hello world");
  assert.equal(head.appended.length, 1);
  assert.equal(head.appended[0].removed, true);
  assert.match(head.appended[0].textContent, /display:\s*none !important/);

  // 4) Redesigned turn with only a thinking card (no body yet) yields empty string
  const thinkingOnlyResp = { querySelectorAll: () => [] };
  assert.equal(extractor(thinkingOnlyResp), "");

  // 5) Background tab empty innerText falls back to cloned textContent with button/icon chrome stripped
  let chromeRemoved = 0;
  const cloneNode = {
    querySelectorAll: (sel) => {
      if (sel.includes("mat-icon")) return [{ remove: () => { chromeRemoved++; } }];
      return [{ textContent: "const x = 1;" }];
    },
    textContent: "const x = 1;",
  };
  const bgBody = { innerText: "", cloneNode: () => cloneNode };
  const legacyResp = {
    querySelectorAll: (sel) => (sel === "message-content" ? [bgBody] : []),
  };
  assert.equal(extractor(legacyResp), "const x = 1;");
  assert.equal(chromeRemoved, 1);

  // 6) Temp style is still removed when innerText getter throws
  const headThrow = makeStyleHost();
  const throwExtractor = runExpr(extractResponseTextJsFn(), { head: headThrow, createElement: () => ({ textContent: "" }) });
  const badBody = { get innerText() { throw new Error("boom"); } };
  assert.throws(() => throwExtractor({ querySelectorAll: (sel) => (sel === "message-content" ? [badBody] : []) }), /boom/);
  assert.equal(headThrow.appended[0].removed, true);
});

test("findRateLimitBannerJsExpr matches visible EN/ZH banners and ignores soft warnings, hidden nodes, and chat text", () => {
  assert.equal(isRateLimitMessage("You have reached your limit for today."), true);
  assert.equal(isRateLimitMessage("您的使用次数已达上限，请稍后再试"), true);
  assert.equal(isRateLimitMessage("You are close to your usage limit"), false);
  assert.equal(isRateLimitMessage("即将达到上限，请注意额度"), false);
  assert.equal(isRateLimitMessage("x".repeat(261)), false);

  const mkEl = (text, { visible = true, insideChat = false } = {}) => ({
    innerText: text,
    getBoundingClientRect: () => (visible ? { width: 200, height: 40 } : { width: 0, height: 0 }),
    closest: () => (insideChat ? {} : null),
  });
  const evalBanner = (nodes) => new Function("document", `return (${findRateLimitBannerJsExpr()});`)({ querySelectorAll: () => nodes });

  assert.equal(evalBanner([mkEl("You reached your limit", { insideChat: true })]), null);
  assert.equal(evalBanner([mkEl("You reached your limit", { visible: false })]), null);
  assert.equal(evalBanner([mkEl("Approaching usage limit")]), null);
  assert.equal(evalBanner([mkEl("额度已用尽，请明天再试")]), "额度已用尽，请明天再试");
});

test("waitForPromptResult honors redesigned data-turn-status and fails fast on rateLimitBanner", async () => {
  // 1) Waits while turnStatus is streaming even when stopVisible is false, then completes on settled
  const streamSnaps = [
    { url: "https://gemini.google.com/app/n", respCount: 1, stopVisible: false, turnStatus: "pending", rateLimitBanner: null, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 0, mc: "", subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null } },
    { url: "https://gemini.google.com/app/n", respCount: 1, stopVisible: false, turnStatus: "streaming", rateLimitBanner: null, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 5, mc: "Hello", subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null } },
    { url: "https://gemini.google.com/app/n", respCount: 1, stopVisible: false, turnStatus: "streaming", rateLimitBanner: null, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 5, mc: "Hello", subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null } },
    { url: "https://gemini.google.com/app/n", respCount: 1, stopVisible: false, turnStatus: "streaming", rateLimitBanner: null, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 5, mc: "Hello", subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null } },
    { url: "https://gemini.google.com/app/n", respCount: 1, stopVisible: false, turnStatus: "streaming", rateLimitBanner: null, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 5, mc: "Hello", subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null } },
    { url: "https://gemini.google.com/app/n", respCount: 1, stopVisible: false, turnStatus: "settled", rateLimitBanner: null, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 11, mc: "Hello world", subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null } },
    { url: "https://gemini.google.com/app/n", respCount: 1, stopVisible: false, turnStatus: "settled", rateLimitBanner: null, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 11, mc: "Hello world", subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null } },
    { url: "https://gemini.google.com/app/n", respCount: 1, stopVisible: false, turnStatus: "settled", rateLimitBanner: null, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 11, mc: "Hello world", subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null } },
    { url: "https://gemini.google.com/app/n", respCount: 1, stopVisible: false, turnStatus: "settled", rateLimitBanner: null, rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 11, mc: "Hello world", subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null } },
  ];
  let idx = 0;
  const fakeCdp = { async assertNoRecaptchaOrBlock() {}, async evalJs() { return streamSnaps[Math.min(idx++, streamSnaps.length - 1)]; } };
  const res = await waitForPromptResult(fakeCdp, "sid-new", 0, { wait: true, pollMs: 5, timeoutMs: 5000 });
  assert.equal(res.status, "completed");
  assert.equal(res.responseText, "Hello world");

  // 2) Fails fast immediately on rateLimitBanner when no response arrived
  let polls = 0;
  const rlCdp = {
    async assertNoRecaptchaOrBlock() {},
    async evalJs() {
      polls++;
      return { url: "https://gemini.google.com/app/rl", respCount: 1, stopVisible: false, turnStatus: null, rateLimitBanner: "Usage limit exceeded", rawCards: [], hasDeepResearchPlanConfirm: false, mcLen: 0, mc: "", subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null } };
    },
  };
  const rlRes = await waitForPromptResult(rlCdp, "sid-rl", 1, { wait: true, pollMs: 5, timeoutMs: 5000 });
  assert.equal(rlRes.status, "rate_limited");
  assert.equal(rlRes.rateLimitBanner, "Usage limit exceeded");
  assert.equal(polls, 1);
});

test("selectGeminiModelAndThinking prioritizes bard-mode-menu-button, skips upsell, and falls back to data-test-id hints", async () => {
  assert.equal(PICKER_PRIORITY_SELECTORS[0], '[data-test-id="bard-mode-menu-button"]');
  assert.deepEqual(MODEL_TEST_ID_HINTS.carbon, ["mode_category_ultra"]);

  let clickedId = null;
  let pickerOpen = false;
  const mkItem = (id, testId, text) => ({
    textContent: text,
    disabled: false,
    getAttribute: (k) => (k === "data-test-id" ? testId : k === "aria-checked" ? "false" : null),
    getBoundingClientRect: () => (pickerOpen ? { width: 120, height: 32 } : { width: 0, height: 0 }),
    cloneNode: () => ({ textContent: text, querySelectorAll: () => [] }),
    click: () => { clickedId = id; pickerOpen = false; },
  });
  const upsell = mkItem("upsell", "mode_category_ultra_upsell", "モードA");
  const realUltra = mkItem("ultra", "mode_category_ultra", "モードB");
  const picker = {
    getAttribute: (k) => (k === "aria-controls" ? "mode-menu-1" : k === "aria-label" ? "モード選択" : null),
    getBoundingClientRect: () => ({ width: 80, height: 30 }),
    closest: () => null,
    click: () => { pickerOpen = true; },
  };
  const fakeDoc = {
    getElementById: (id) => (id === "mode-menu-1" ? { querySelectorAll: () => [upsell, realUltra] } : null),
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '[data-test-id="bard-mode-menu-button"]' ? [picker] : []),
    dispatchEvent: () => {},
  };
  const fakeCdp = {
    async evalJs(_sid, code) {
      return new Function("document", "KeyboardEvent", "MouseEvent", `return (${code});`)(
        fakeDoc,
        class { constructor(t, o) { this.type = t; Object.assign(this, o); } },
        class { constructor(t, o) { this.type = t; Object.assign(this, o); } }
      );
    },
  };
  const res = await selectGeminiModelAndThinking(fakeCdp, "sid-m", "pro", null);
  assert.equal(clickedId, "ultra");
  assert.equal(res.modelSelected, "モードB");
});

test("runDoctor reports 3-step status, redacts wsUrl GUIDs, and handles smoke pass/fail cleanly", async () => {
  assert.equal(isNodeVersionSupported("v22.4.0"), true);
  assert.equal(isNodeVersionSupported("v26.13.0"), true);
  assert.equal(isNodeVersionSupported("v22.3.9"), false);
  assert.equal(isNodeVersionSupported("v20.18.0"), false);
  assert.equal(
    redactWsUrlsInText("Failed ws://127.0.0.1:9222/devtools/browser/11111111-2222-3333-4444-555555555555 now"),
    "Failed ws://127.0.0.1:9222/devtools/browser/<redacted> now"
  );

  // 1) Read-only pass
  const baseDeps = {
    nodeVersion: "v24.0.0",
    readChromeWsUrl: () => ({ wsUrl: "ws://127.0.0.1:9222/devtools/browser/abcdef-1234", port: 9222, source: "/tmp/DTP" }),
    getDaemonStatus: async () => ({ running: true }),
    readLockStatus: async () => ({ locked: false }),
    listSessions: async () => [{ key: "s1" }],
    getStatePaths: () => ({ home: "/tmp/.gwb" }),
    resolveAutoApprove: () => true,
    acquireCdp: async () => ({
      meta: { viaDaemon: true },
      listPages: async () => [{ url: "https://gemini.google.com/app/1" }],
      getWorkerWindowInfo: async () => ({ mode: "ghost-worker" }),
      release: async () => {},
    }),
  };
  const dry = await runDoctor({ smoke: false, deps: baseDeps });
  assert.equal(dry.ok, true);
  assert.equal(dry.steps.length, 3);
  assert.equal(dry.steps[0].wsUrl, "ws://127.0.0.1:9222/devtools/browser/<redacted>");
  assert.equal(dry.steps[1].openGeminiTabs, 1);
  assert.equal(dry.steps[1].stateDir, "/tmp/.gwb");
  assert.equal(dry.steps[2].skipped, true);
  assert.equal(dry.smoke, null);

  // 2) Missing DevToolsActivePort fails Step 1 and skips Steps 2-3
  const missing = await runDoctor({
    smoke: true,
    deps: {
      ...baseDeps,
      readChromeWsUrl: () => { throw Object.assign(new Error("no port ws://127.0.0.1:9222/devtools/browser/secret"), { code: "CHROME_NOT_DEBUGGABLE" }); },
      resolveDevToolsActivePortPath: () => "/tmp/missing",
    },
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.steps[0].ok, false);
  assert.ok(!missing.steps[0].error.includes("secret"));
  assert.equal(missing.steps[1].skipped, true);
  assert.equal(missing.steps[2].skipped, true);

  // 3) Smoke pass with incognito temporary chat
  let tick = 1000;
  const smokeOk = await runDoctor({
    smoke: true,
    deps: {
      ...baseDeps,
      now: () => (tick += 120),
      runGeminiWeb: async (opts) => {
        assert.equal(opts.temporary, true);
        assert.equal(opts.prompt, "Please reply with OK to confirm this connection works.");
        return { ok: true, status: "completed", temporary: true, responseText: "OK", modelSelection: { modelSelected: "Fast" } };
      },
    },
  });
  assert.equal(smokeOk.ok, true);
  assert.equal(smokeOk.smoke.matched, true);
  assert.equal(smokeOk.smoke.elapsedMs, 120);

  // 4) Smoke rate-limited
  const smokeRl = await runDoctor({
    smoke: true,
    deps: {
      ...baseDeps,
      runGeminiWeb: async () => ({ ok: false, status: "rate_limited", rateLimitBanner: "已达上限", responseText: "" }),
    },
  });
  assert.equal(smokeRl.ok, false);
  assert.equal(smokeRl.smoke.status, "rate_limited");
  assert.equal(smokeRl.smoke.rateLimitBanner, "已达上限");
});

test("computeNextWaitMs, buildWaitCommandHint, and waitStatusExitCode behave deterministically", () => {
  assert.equal(computeNextWaitMs(4000, { changed: false, minMs: 4000, maxMs: 15000 }), 6000);
  assert.equal(computeNextWaitMs(6000, { changed: false, minMs: 4000, maxMs: 15000 }), 9000);
  assert.equal(computeNextWaitMs(9000, { changed: false, minMs: 4000, maxMs: 15000 }), 13500);
  assert.equal(computeNextWaitMs(13500, { changed: false, minMs: 4000, maxMs: 15000 }), 15000);
  assert.equal(computeNextWaitMs(15000, { changed: true, minMs: 4000, maxMs: 15000 }), 4000);

  assert.equal(buildWaitCommandHint({ sessionKey: "my-audit", minResponses: 1 }), 'gwb gemini-wait --session "my-audit"');
  assert.equal(buildWaitCommandHint({ sessionKey: "my-audit", minResponses: 6 }), 'gwb gemini-wait --session "my-audit" --min-responses 6');
  assert.equal(buildWaitCommandHint({ url: "https://gemini.google.com/app/abc", minResponses: 1 }), 'gwb gemini-wait --url "https://gemini.google.com/app/abc"');

  assert.equal(waitStatusExitCode("completed"), 0);
  assert.equal(waitStatusExitCode("deep_research_plan_ready"), 0);
  assert.equal(waitStatusExitCode("awaiting_confirmation"), 2);
  assert.equal(waitStatusExitCode("rate_limited"), 2);
  assert.equal(waitStatusExitCode("stalled"), 3);
  assert.equal(waitStatusExitCode("timeout"), 3);
});

test("waitForGeminiSession completes cleanly, saves outFile, notifies, and emits change-only progress", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-wait-"));
  const outFile = path.join(tmpDir, "result.md");
  const fullBody = "Final report: " + "X".repeat(250);
  let clock = 0;
  let idx = 0;
  const snaps = [
    { ok: true, url: "https://gemini.google.com/app/w1", title: "Audit", respCount: 1, isStreaming: true, planStep: "1/3 步", activityHash: "h1", responseChars: 0, responseText: "", confirmationCards: [], subagents: { count: 0, running: false, latestIsDispatch: false, rows: [] } },
    { ok: true, url: "https://gemini.google.com/app/w1", title: "Audit", respCount: 1, isStreaming: true, planStep: "1/3 步", activityHash: "h1", responseChars: 0, responseText: "", confirmationCards: [], subagents: { count: 0, running: false, latestIsDispatch: false, rows: [] } },
    { ok: true, url: "https://gemini.google.com/app/w1", title: "Audit", respCount: 1, isStreaming: true, planStep: "2/3 步", activityHash: "h2", responseChars: 0, responseText: "", confirmationCards: [], subagents: { count: 1, running: true, latestIsDispatch: false, rows: [] } },
    { ok: true, url: "https://gemini.google.com/app/w1", title: "Audit", respCount: 2, isStreaming: false, planStep: "3/3 步", activityHash: "h3", responseChars: fullBody.length, responseText: fullBody, confirmationCards: [], subagents: { count: 1, running: false, latestIsDispatch: false, rows: [] } },
    { ok: true, url: "https://gemini.google.com/app/w1", title: "Audit", respCount: 2, isStreaming: false, planStep: "3/3 步", activityHash: "h3", responseChars: fullBody.length, responseText: fullBody, confirmationCards: [], subagents: { count: 1, running: false, latestIsDispatch: false, rows: [] } },
  ];
  const progress = [];
  const sleeps = [];
  const notifications = [];
  const res = await waitForGeminiSession({
    sessionKey: "w1",
    pollMs: 1000,
    maxPollMs: 4000,
    stallTimeoutMs: 60000,
    stableTicksRequired: 2,
    outFile,
    previewChars: 50,
    notify: true,
    onProgress: (ev) => progress.push(ev),
    deps: {
      nowFn: () => clock,
      sleepFn: async (ms) => { sleeps.push(ms); clock += ms; },
      pollFn: async () => snaps[Math.min(idx++, snaps.length - 1)],
      notifyFn: async (n) => { notifications.push(n); return { ok: true, channel: "mock" }; },
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, "completed");
  assert.equal(res.exitCode, 0);
  assert.equal(res.outFile, outFile);
  assert.equal(res.responsePreview.length, 50);
  assert.equal(res.responseTruncated, true);
  assert.equal(res.responseText, undefined);
  assert.equal(await fsp.readFile(outFile, "utf8"), fullBody);
  assert.equal(notifications.length, 1);
  assert.equal(progress.length, 3); // duplicate poll #2 and stable #5 suppressed
  assert.equal(progress[1].planStep, "2/3 步");
  assert.deepEqual(sleeps, [1000, 1500, 1000, 1000]); // backed off on unchanged #2, reset on #3
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

test("waitForGeminiSession auto-approves cards, pauses when stuck/disabled, detects stalls, and fails fast on rate limit", async () => {
  // 1) Auto-approve succeeds then completes
  let clock = 0;
  let calls = 0;
  const approved = [];
  const r1 = await waitForGeminiSession({
    sessionKey: "c1",
    pollMs: 500,
    stableTicksRequired: 1,
    autoApprove: true,
    deps: {
      nowFn: () => clock,
      sleepFn: async (ms) => { clock += ms; },
      pollFn: async () => {
        calls++;
        if (calls === 1) {
          return { ok: true, url: "https://gemini.google.com/app/c1", respCount: 1, isStreaming: false, activityHash: "a", responseChars: 0, responseText: "", confirmationCards: [{ fingerprint: "fp1", index: 0, snippet: "run pytest" }] };
        }
        return { ok: true, url: "https://gemini.google.com/app/c1", respCount: 1, isStreaming: false, activityHash: "b", responseChars: 4, responseText: "Done", confirmationCards: [] };
      },
      confirmFn: async (args) => { approved.push(args); return { ok: true }; },
    },
  });
  assert.equal(r1.status, "completed");
  assert.equal(approved.length, 1);
  assert.equal(r1.autoApprovedCards.length, 1);

  // 2) autoApprove=false exits with awaiting_confirmation (exitCode 2)
  const r2 = await waitForGeminiSession({
    sessionKey: "c2",
    autoApprove: false,
    deps: {
      nowFn: () => 0,
      sleepFn: async () => {},
      pollFn: async () => ({ ok: true, url: "https://gemini.google.com/app/c2", respCount: 1, isStreaming: false, responseChars: 0, responseText: "", confirmationCards: [{ fingerprint: "fp2", index: 0, snippet: "rm" }] }),
    },
  });
  assert.equal(r2.status, "awaiting_confirmation");
  assert.equal(r2.exitCode, 2);

  // 3) Rate limit fail-fast (exitCode 2)
  const r3 = await waitForGeminiSession({
    sessionKey: "c3",
    deps: {
      nowFn: () => 0,
      sleepFn: async () => {},
      pollFn: async () => ({ ok: true, url: "https://gemini.google.com/app/c3", respCount: 1, isStreaming: false, responseChars: 0, responseText: "", rateLimitBanner: "已达到上限", confirmationCards: [] }),
    },
  });
  assert.equal(r3.status, "rate_limited");
  assert.equal(r3.exitCode, 2);

  // 4) Stalled detection when activityHash never changes (exitCode 3)
  let sClock = 0;
  const r4 = await waitForGeminiSession({
    sessionKey: "c4",
    pollMs: 1000,
    maxPollMs: 1000,
    stallTimeoutMs: 2500,
    timeoutMs: 60000,
    deps: {
      nowFn: () => sClock,
      sleepFn: async (ms) => { sClock += ms; },
      pollFn: async () => ({ ok: true, url: "https://gemini.google.com/app/c4", respCount: 1, isStreaming: true, activityHash: "same", planStep: "1/5 步", responseChars: 0, responseText: "", confirmationCards: [] }),
    },
  });
  assert.equal(r4.status, "stalled");
  assert.equal(r4.exitCode, 3);
  assert.equal(r4.planStep, "1/5 步");

  // 5) minResponses prevents exiting early on old completed turn before new turn mounts
  let mClock = 0;
  let mCalls = 0;
  const r5 = await waitForGeminiSession({
    sessionKey: "c5",
    minResponses: 3,
    pollMs: 500,
    stableTicksRequired: 1,
    deps: {
      nowFn: () => mClock,
      sleepFn: async (ms) => { mClock += ms; },
      pollFn: async () => {
        mCalls++;
        if (mCalls < 3) {
          return { ok: true, url: "https://gemini.google.com/app/c5", respCount: 2, isStreaming: false, activityHash: `old${mCalls}`, responseChars: 10, responseText: "old answer", confirmationCards: [] };
        }
        return { ok: true, url: "https://gemini.google.com/app/c5", respCount: 3, isStreaming: false, activityHash: "new", responseChars: 10, responseText: "new answer", confirmationCards: [] };
      },
    },
  });
  assert.equal(r5.status, "completed");
  assert.equal(r5.responseText, "new answer");

  // 6) Deep Research plan ready exits with exitCode 0
  const r6 = await waitForGeminiSession({
    sessionKey: "c6",
    stableTicksRequired: 1,
    deps: {
      nowFn: () => 100,
      sleepFn: async () => {},
      pollFn: async () => ({ ok: true, url: "https://gemini.google.com/app/c6", respCount: 1, isStreaming: false, hasDeepResearchPlanConfirm: true, responseChars: 20, responseText: "Research plan ready.", confirmationCards: [] }),
    },
  });
  assert.equal(r6.status, "deep_research_plan_ready");
  assert.equal(r6.exitCode, 0);

  // 7) Stuck confirmation card pauses after 3 auto-approve attempts (exitCode 2)
  let kClock = 1000;
  let kConfirm = 0;
  const r7 = await waitForGeminiSession({
    sessionKey: "c7",
    pollMs: 20000,
    stableTicksRequired: 1,
    autoApprove: true,
    deps: {
      nowFn: () => kClock,
      sleepFn: async () => { kClock += 20000; },
      pollFn: async () => ({ ok: true, url: "https://gemini.google.com/app/c7", respCount: 1, isStreaming: false, responseChars: 0, responseText: "", confirmationCards: [{ fingerprint: "stuck1", index: 0, snippet: "cmd" }] }),
      confirmFn: async () => { kConfirm++; return { ok: false }; },
    },
  });
  assert.equal(kConfirm, 3);
  assert.equal(r7.status, "awaiting_confirmation");
  assert.equal(r7.exitCode, 2);
});

test("packRepository raises zip default limit to 2MB, stubs large files in txt shards, and reports skippedFiles.tooLarge + warnings", async () => {
  const tmpRepo = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-pack-large-"));
  const tmpOut = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-pack-large-out-"));
  try {
    await fsp.mkdir(path.join(tmpRepo, "locales"), { recursive: true });
    await fsp.writeFile(path.join(tmpRepo, "index.js"), "export const ok = true;\n", "utf8");
    // 700 KB JSON locale file: should be INCLUDED in .zip (<=2MB) and STUBBED in .txt shards (>512KB)
    const localeBody = JSON.stringify({ big: "a".repeat(700 * 1024) });
    await fsp.writeFile(path.join(tmpRepo, "locales", "zh.json"), localeBody, "utf8");
    // 2.3 MB file: exceeds default 2 MB maxFileBytes -> skipped and explicitly reported in skippedFiles.tooLarge + warnings
    const hugeBody = "b".repeat(2300 * 1024);
    await fsp.writeFile(path.join(tmpRepo, "huge.json"), hugeBody, "utf8");

    const res = await packRepository({ repoPath: tmpRepo, outDir: tmpOut, projectName: "i18n-test", format: "both" });
    assert.equal(res.fileCount, 2); // index.js + locales/zh.json
    assert.equal(res.skipped.tooLarge, 1);
    assert.equal(res.skippedFiles.tooLarge.length, 1);
    assert.equal(res.skippedFiles.tooLarge[0].path, "huge.json");
    assert.equal(res.skippedFiles.tooLarge[0].bytes, hugeBody.length);
    assert.equal(res.skippedFiles.txtOmitted.length, 1);
    assert.equal(res.skippedFiles.txtOmitted[0].path, "locales/zh.json");
    assert.equal(res.warnings.length, 2);
    assert.match(res.warnings[0], /huge\.json/);

    // Verify locales/zh.json IS inside .zip with full content
    const zipEntries = extractZipBuffer(await fsp.readFile(res.zipPath));
    const zipNames = zipEntries.map((e) => e.name);
    assert.ok(zipNames.includes("i18n-test/locales/zh.json"));
    assert.ok(!zipNames.includes("i18n-test/huge.json"));

    // Verify .txt shard uses concise stub instead of bloating with 700KB locale JSON
    const shardText = await fsp.readFile(res.txtShards[0].path, "utf8");
    assert.match(shardText, /OMITTED FROM TXT SHARD/);
    assert.ok(shardText.length < 10000);

    // Custom maxFileBytes override includes huge.json too
    const res2 = await packRepository({
      repoPath: tmpRepo,
      outDir: tmpOut,
      projectName: "i18n-test-big",
      format: "zip",
      maxFileBytes: 3 * 1024 * 1024,
    });
    assert.equal(res2.fileCount, 3);
    assert.equal(res2.skipped.tooLarge, 0);
    assert.equal(res2.skippedFiles.tooLarge.length, 0);
    assert.equal(res2.warnings.length, 0);
  } finally {
    await fsp.rm(tmpRepo, { recursive: true, force: true });
    await fsp.rm(tmpOut, { recursive: true, force: true });
  }
});

test("findPageErrorBannerJsExpr detects EN/ZH page errors and ignores chat content and rate limits", () => {
  assert.equal(isPageErrorMessage("Something went wrong. Please try again."), true);
  assert.equal(isPageErrorMessage("出了点问题，请稍后重试"), true);
  assert.equal(isPageErrorMessage("Usage limit exceeded"), false);
  assert.equal(isPageErrorMessage("x".repeat(261)), false);

  const mkEl = (text, { visible = true, insideChat = false } = {}) => ({
    innerText: text,
    getBoundingClientRect: () => (visible ? { width: 200, height: 40 } : { width: 0, height: 0 }),
    closest: () => (insideChat ? {} : null),
  });
  const evalErr = (nodes) => new Function("document", `return (${findPageErrorBannerJsExpr()});`)({ querySelectorAll: () => nodes });
  assert.equal(evalErr([mkEl("Something went wrong", { insideChat: true })]), null);
  assert.equal(evalErr([mkEl("Something went wrong", { visible: false })]), null);
  assert.equal(evalErr([mkEl("You reached your limit")]), null);
  assert.equal(evalErr([mkEl("出了点问题，无法生成回复")]), "出了点问题，无法生成回复");
});

test("waitForGeminiSession auto-pauses on stall, fails fast on page_error/auth_expired/blocked_recaptcha/disconnect, and auto-spills huge output", async () => {
  assert.equal(waitStatusExitCode("auth_expired"), 2);
  assert.equal(waitStatusExitCode("blocked_recaptcha"), 2);
  assert.equal(waitStatusExitCode("page_error"), 4);
  assert.equal(waitStatusExitCode("browser_disconnected"), 4);

  // 1) Stall auto-pause clicks stopFn and populates recovery + notification
  let clock = 0;
  let stopCalls = 0;
  const stallNotifs = [];
  const stalled = await waitForGeminiSession({
    sessionKey: "stall-1",
    pollMs: 1000,
    maxPollMs: 1000,
    stallTimeoutMs: 2500,
    autoStopOnStall: true,
    notify: true,
    deps: {
      nowFn: () => clock,
      sleepFn: async (ms) => { clock += ms; },
      pollFn: async () => ({ ok: true, url: "https://gemini.google.com/app/s1", respCount: 1, isStreaming: true, activityHash: "frozen", planStep: "2/4 步", responseChars: 0, responseText: "", confirmationCards: [] }),
      stopFn: async () => { stopCalls++; return { ok: true, stopped: true }; },
      notifyFn: async (n) => { stallNotifs.push(n); return { ok: true }; },
    },
  });
  assert.equal(stalled.status, "stalled");
  assert.equal(stalled.exitCode, 3);
  assert.equal(stopCalls, 1);
  assert.equal(stalled.autoStopped, true);
  assert.equal(stalled.actionRequired, true);
  assert.ok(stalled.recovery?.suggestedChecks?.length >= 2);
  assert.match(stallNotifs[0].body, /auto-paused via Stop/);

  // 2) page_error fails fast immediately (exitCode 4)
  const pe = await waitForGeminiSession({
    sessionKey: "pe-1",
    deps: {
      nowFn: () => 0,
      sleepFn: async () => {},
      pollFn: async () => ({ ok: true, url: "https://gemini.google.com/app/pe", respCount: 0, isStreaming: false, responseChars: 0, responseText: "", pageErrorBanner: "出了点问题", confirmationCards: [] }),
    },
  });
  assert.equal(pe.status, "page_error");
  assert.equal(pe.exitCode, 4);
  assert.equal(pe.pageErrorBanner, "出了点问题");
  assert.equal(pe.actionRequired, true);

  // 3) AUTH_EXPIRED & BLOCKED_RECAPTCHA return graceful JSON + notify instead of crashing
  const authNotifs = [];
  const authRes = await waitForGeminiSession({
    sessionKey: "auth-1",
    notify: true,
    deps: {
      nowFn: () => 0,
      sleepFn: async () => {},
      pollFn: async () => { throw Object.assign(new Error("Sign in required"), { code: "AUTH_EXPIRED" }); },
      notifyFn: async (n) => { authNotifs.push(n); return { ok: true }; },
    },
  });
  assert.equal(authRes.status, "auth_expired");
  assert.equal(authRes.exitCode, 2);
  assert.equal(authRes.actionRequired, true);
  assert.equal(authNotifs.length, 1);

  const capRes = await waitForGeminiSession({
    sessionKey: "cap-1",
    deps: {
      nowFn: () => 0,
      sleepFn: async () => {},
      pollFn: async () => { throw Object.assign(new Error("CAPTCHA"), { code: "BLOCKED_RECAPTCHA" }); },
    },
  });
  assert.equal(capRes.status, "blocked_recaptcha");
  assert.equal(capRes.exitCode, 2);
  assert.equal(capRes.actionRequired, true);

  // 4) Persistent disconnect retries maxConsecutiveErrors then exits gracefully as browser_disconnected (exitCode 4)
  let errTries = 0;
  const discRes = await waitForGeminiSession({
    sessionKey: "disc-1",
    maxConsecutiveErrors: 2,
    pollMs: 50,
    deps: {
      nowFn: () => 0,
      sleepFn: async () => {},
      pollFn: async () => { errTries++; throw new Error("socket closed"); },
    },
  });
  assert.equal(errTries, 3);
  assert.equal(discRes.status, "browser_disconnected");
  assert.equal(discRes.exitCode, 4);
  assert.match(discRes.recovery.summary, /keeps running/i);

  // 5) Huge response auto-spills to disk to protect AI context tokens even when --out is omitted
  const spillDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-spill-"));
  try {
    const bigText = "Report:\n" + "Z".repeat(500);
    const spillRes = await waitForGeminiSession({
      sessionKey: "spill-1",
      stableTicksRequired: 1,
      autoOutThresholdChars: 200,
      previewChars: 60,
      deps: {
        autoOutDir: spillDir,
        nowFn: () => 1700000000000,
        sleepFn: async () => {},
        pollFn: async () => ({ ok: true, url: "https://gemini.google.com/app/sp", respCount: 1, isStreaming: false, responseChars: bigText.length, responseText: bigText, confirmationCards: [] }),
      },
    });
    assert.equal(spillRes.status, "completed");
    assert.equal(spillRes.autoSavedOutFile, true);
    assert.ok(spillRes.outFile.startsWith(spillDir));
    assert.equal(spillRes.responsePreview.length, 60);
    assert.equal(spillRes.responseText, undefined);
    assert.equal(await fsp.readFile(spillRes.outFile, "utf8"), bigText);
  } finally {
    await fsp.rm(spillDir, { recursive: true, force: true });
  }
  assert.equal(buildRecoveryGuide("completed"), null);
});

test("waitForGeminiSession silently retries page_error once, reloads stalled tab once, restarts daemon on disconnect, and keeps timeout quiet", async () => {
  // 1) page_error succeeds after 1 silent auto-retry -> completes cleanly with pageErrorRetries=1
  let pCalls = 0;
  let retryCalls = 0;
  const rOk = await waitForGeminiSession({
    sessionKey: "pe-ok",
    pollMs: 20,
    stableTicksRequired: 1,
    deps: {
      nowFn: () => 0,
      sleepFn: async () => {},
      pollFn: async () => {
        pCalls++;
        if (pCalls === 1) {
          return { ok: true, url: "https://gemini.google.com/app/peok", respCount: 0, isStreaming: false, responseChars: 0, responseText: "", pageErrorBanner: "Something went wrong", confirmationCards: [] };
        }
        return { ok: true, url: "https://gemini.google.com/app/peok", respCount: 1, isStreaming: false, responseChars: 9, responseText: "Recovered", confirmationCards: [] };
      },
      retryFn: async () => { retryCalls++; return { ok: true, retried: true, label: "Retry" }; },
    },
  });
  assert.equal(rOk.status, "completed");
  assert.equal(retryCalls, 1);
  assert.equal(rOk.pageErrorRetries, 1);
  assert.equal(rOk.responseText, "Recovered");

  // 2) page_error persists after 1 silent retry -> notifies user and returns userChoices
  let retryFailCalls = 0;
  const peNotifs = [];
  const rFail = await waitForGeminiSession({
    sessionKey: "pe-fail",
    pollMs: 20,
    notify: true,
    deps: {
      nowFn: () => 0,
      sleepFn: async () => {},
      pollFn: async () => ({ ok: true, url: "https://gemini.google.com/app/pef", respCount: 0, isStreaming: false, responseChars: 0, responseText: "", pageErrorBanner: "出了点问题", confirmationCards: [] }),
      retryFn: async () => { retryFailCalls++; return { ok: true, retried: true, label: "重试" }; },
      notifyFn: async (n) => { peNotifs.push(n); return { ok: true }; },
    },
  });
  assert.equal(retryFailCalls, 1);
  assert.equal(rFail.status, "page_error");
  assert.equal(rFail.pageErrorRetries, 1);
  assert.equal(peNotifs.length, 1);
  assert.ok(rFail.recovery.userChoices.length >= 2);

  // 3) Stalled tab silently reloads once and recovers without stopping or notifying failure
  let stClock = 0;
  let reloadCount = 0;
  let stopCount = 0;
  const stRec = await waitForGeminiSession({
    sessionKey: "st-rec",
    pollMs: 500,
    maxPollMs: 500,
    stallTimeoutMs: 1200,
    stallRecheckMs: 800,
    stableTicksRequired: 1,
    deps: {
      nowFn: () => stClock,
      sleepFn: async (ms) => { stClock += ms; },
      pollFn: async () => {
        if (reloadCount === 0) {
          return { ok: true, url: "https://gemini.google.com/app/str", respCount: 1, isStreaming: true, activityHash: "frozen", responseChars: 0, responseText: "", confirmationCards: [] };
        }
        return { ok: true, url: "https://gemini.google.com/app/str", respCount: 1, isStreaming: false, activityHash: "done", responseChars: 12, responseText: "After reload", confirmationCards: [] };
      },
      reloadFn: async () => { reloadCount++; return { ok: true, reloaded: true }; },
      stopFn: async () => { stopCount++; return { ok: true, stopped: true }; },
    },
  });
  assert.equal(reloadCount, 1);
  assert.equal(stopCount, 0);
  assert.equal(stRec.status, "completed");
  assert.equal(stRec.responseText, "After reload");

  // 4) Stalled tab stays frozen after reload -> stops, notifies, and gives userChoices
  let st2Clock = 0;
  let reload2 = 0;
  let stop2 = 0;
  const st2Notifs = [];
  const st2 = await waitForGeminiSession({
    sessionKey: "st-fail",
    pollMs: 500,
    maxPollMs: 500,
    stallTimeoutMs: 1000,
    stallRecheckMs: 1000,
    notify: true,
    deps: {
      nowFn: () => st2Clock,
      sleepFn: async (ms) => { st2Clock += ms; },
      pollFn: async () => ({ ok: true, url: "https://gemini.google.com/app/stf", respCount: 1, isStreaming: true, activityHash: "still-frozen", responseChars: 0, responseText: "", confirmationCards: [] }),
      reloadFn: async () => { reload2++; return { ok: true, reloaded: true }; },
      stopFn: async () => { stop2++; return { ok: true, stopped: true }; },
      notifyFn: async (n) => { st2Notifs.push(n); return { ok: true }; },
    },
  });
  assert.equal(reload2, 1);
  assert.equal(stop2, 1);
  assert.equal(st2.status, "stalled");
  assert.equal(st2.stallReloadAttempts, 1);
  assert.equal(st2.autoStopped, true);
  assert.equal(st2Notifs.length, 1);
  assert.ok(st2.recovery.userChoices.length >= 2);

  // 5) Disconnect restarts daemon silently midway and recovers cleanly without notifying failure
  let dCalls = 0;
  let daemonRestarts = 0;
  const dNotifs = [];
  const dRec = await waitForGeminiSession({
    sessionKey: "d-rec",
    pollMs: 20,
    maxConsecutiveErrors: 4,
    stableTicksRequired: 1,
    notify: true,
    deps: {
      nowFn: () => 0,
      sleepFn: async () => {},
      pollFn: async () => {
        dCalls++;
        if (dCalls <= 2) throw new Error("ECONNRESET");
        return { ok: true, url: "https://gemini.google.com/app/dr", respCount: 1, isStreaming: false, responseChars: 2, responseText: "OK", confirmationCards: [] };
      },
      restartDaemonFn: async () => { daemonRestarts++; },
      notifyFn: async (n) => { dNotifs.push(n); return { ok: true }; },
    },
  });
  assert.equal(daemonRestarts, 1);
  assert.equal(dRec.status, "completed");
  assert.equal(dNotifs.length, 1); // only notified on completion

  // 6) Local timeout does NOT spam user with desktop toast (actionRequired=false)
  let tClock = 0;
  const tNotifs = [];
  const tRes = await waitForGeminiSession({
    sessionKey: "t-quiet",
    pollMs: 2000,
    maxPollMs: 2000,
    timeoutMs: 5000,
    stallTimeoutMs: 60000,
    notify: true,
    deps: {
      nowFn: () => tClock,
      sleepFn: async (ms) => { tClock += ms; },
      pollFn: async () => ({ ok: true, url: "https://gemini.google.com/app/tq", respCount: 1, isStreaming: true, activityHash: `h-${tClock}`, responseChars: 0, responseText: "", confirmationCards: [] }),
      notifyFn: async (n) => { tNotifs.push(n); return { ok: true }; },
    },
  });
  assert.equal(tRes.status, "timeout");
  assert.equal(tRes.actionRequired, false);
  assert.equal(tNotifs.length, 0);
  assert.equal(tRes.notification, null);
});

test("regression B0-2/B0-3/B1-2: mid-stream page_error, post-reload hydration delta, and LOCK_TIMEOUT safety", async () => {
  // B0-2: partial response followed by page_error banner must NOT be misclassified as completed
  let retries = 0;
  const midErr = await waitForGeminiSession({
    sessionKey: "b0-2-mid",
    pollMs: 20,
    maxPageErrorRetries: 1,
    stableTicksRequired: 1,
    deps: {
      nowFn: () => 0,
      sleepFn: async () => {},
      pollFn: async () => ({
        ok: true,
        url: "https://gemini.google.com/app/miderr",
        respCount: 1,
        isStreaming: false,
        responseChars: 120,
        responseText: "Half-streamed output before network crash...",
        pageErrorBanner: "Something went wrong",
        confirmationCards: [],
      }),
      retryFn: async () => {
        retries++;
        return { ok: true, retried: true, label: "Retry" };
      },
    },
  });
  assert.equal(retries, 1);
  assert.equal(midErr.status, "page_error");
  assert.equal(midErr.exitCode, 4);

  // B0-3: Page.reload() re-hydrates collapsed DOM (1-byte hash shift once) -> must NOT loop infinitely
  let clock = 0;
  let reloads = 0;
  let stops = 0;
  const stallRes = await waitForGeminiSession({
    sessionKey: "b0-3-reload",
    pollMs: 500,
    maxPollMs: 500,
    timeoutMs: 15000,
    stallTimeoutMs: 1000,
    stallRecheckMs: 1000,
    maxStallReloadRetries: 1,
    deps: {
      nowFn: () => clock,
      sleepFn: async (ms) => { clock += ms; },
      pollFn: async () => ({
        ok: true,
        url: "https://gemini.google.com/app/stall-hydrate",
        respCount: 1,
        isStreaming: true,
        activityHash: reloads === 0 ? "before-reload" : "after-reload-collapsed",
        responseChars: 0,
        responseText: "",
        confirmationCards: [],
      }),
      reloadFn: async () => { reloads++; return { ok: true, reloaded: true }; },
      stopFn: async () => { stops++; return { ok: true, stopped: true }; },
    },
  });
  assert.equal(reloads, 1);
  assert.equal(stops, 1);
  assert.equal(stallRes.status, "stalled");
  assert.equal(stallRes.autoStopped, true);

  // B1-2: LOCK_TIMEOUT must wait quietly without counting as disconnect or restarting daemon
  let lockPolls = 0;
  let daemonRestarts = 0;
  const lockRes = await waitForGeminiSession({
    sessionKey: "b1-2-lock",
    pollMs: 20,
    maxConsecutiveErrors: 2,
    stableTicksRequired: 1,
    deps: {
      nowFn: () => 0,
      sleepFn: async () => {},
      pollFn: async () => {
        lockPolls++;
        if (lockPolls <= 4) {
          const e = new Error("Timed out waiting for bridge lock");
          e.code = "LOCK_TIMEOUT";
          throw e;
        }
        return { ok: true, url: "https://gemini.google.com/app/lk", respCount: 1, isStreaming: false, responseChars: 4, responseText: "Done", confirmationCards: [] };
      },
      restartDaemonFn: async () => { daemonRestarts++; },
    },
  });
  assert.equal(daemonRestarts, 0);
  assert.equal(lockRes.status, "completed");
});

test("regression B0-4: daemon reference-counts shared sessionId across concurrent clients", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-daemon-refcnt-"));
  const stateFile = path.join(tmpDir, "daemon.json");
  let upstreamDetaches = 0;
  let mockWsRef = null;

  class SharedSessionMockWs {
    constructor() {
      this.readyState = 1;
      this.listeners = new Map();
      mockWsRef = this;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === "Target.attachToTarget") {
        // Real Chromium returns the SAME sessionId for an already-attached target on the same browser WS
        setImmediate(() => this.emit("message", { data: JSON.stringify({ id: msg.id, result: { sessionId: "sid-shared" } }) }));
      } else if (msg.method === "Target.detachFromTarget") {
        upstreamDetaches++;
        setImmediate(() => this.emit("message", { data: JSON.stringify({ id: msg.id, result: {} }) }));
      } else if (msg.method === "Runtime.evaluate") {
        setImmediate(() =>
          this.emit("message", {
            data: JSON.stringify({
              id: msg.id,
              result: { result: { value: upstreamDetaches === 0 ? "alive" : "detached" } },
            }),
          })
        );
      }
    }
    close() {
      this.readyState = 3;
    }
  }

  const daemon = await createDaemonServer({
    stateFile,
    port: 0,
    heartbeatMs: 0,
    upstreamFactory: async () => ({ ws: new SharedSessionMockWs(), wsUrl: "ws://127.0.0.1:9222/devtools/browser/shared" }),
  });

  try {
    const t1 = await connectDaemonTransport({ stateFile, ensureUpstream: true });
    const t2 = await connectDaemonTransport({ stateFile, ensureUpstream: true });
    const c1 = new CdpClient(t1, { viaDaemon: true });
    const c2 = new CdpClient(t2, { viaDaemon: true });

    let c1Events = 0;
    let c2Events = 0;
    c1.on("Page.javascriptDialogOpening", () => { c1Events++; });
    c2.on("Page.javascriptDialogOpening", () => { c2Events++; });

    const a1 = await c1.call("Target.attachToTarget", { targetId: "TAB-1", flatten: true });
    const a2 = await c2.call("Target.attachToTarget", { targetId: "TAB-1", flatten: true });
    assert.equal(a1.sessionId, "sid-shared");
    assert.equal(a2.sessionId, "sid-shared");

    // Both clients must receive events on the shared sessionId
    mockWsRef.emit("message", {
      data: JSON.stringify({ method: "Page.javascriptDialogOpening", sessionId: "sid-shared", params: { message: "hi" } }),
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(c1Events, 1);
    assert.equal(c2Events, 1);

    // Client 2 exits -> must NOT detach upstream while Client 1 still holds sid-shared
    await c2.close();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(upstreamDetaches, 0);
    const evalAfter = await c1.call("Runtime.evaluate", { expression: "'alive'" }, "sid-shared");
    assert.equal(evalAfter.result.value, "alive");

    // Once the last subscriber (Client 1) exits, upstream receives detach once
    await c1.close();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(upstreamDetaches, 1);
  } finally {
    await daemon.shutdown();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("regression packRepository: git-tracked nested src/data & src/build preserved, warnings emitted, no empty part-1.txt", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-pack-git-"));
  const repoDir = path.join(tmpDir, "repo");
  const outDir = path.join(tmpDir, "out");
  try {
    await fsp.mkdir(path.join(repoDir, "src", "quantcore", "data"), { recursive: true });
    await fsp.mkdir(path.join(repoDir, "src", "pkg", "build"), { recursive: true });
    await fsp.mkdir(path.join(repoDir, "data"), { recursive: true });
    await fsp.writeFile(path.join(repoDir, ".gitignore"), "/data/\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "src", "quantcore", "data", "loader.py"), "def load(): return 1\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "src", "pkg", "build", "helper.py"), "def build(): return 2\n", "utf8");
    await fsp.writeFile(path.join(repoDir, "data", "runtime.csv"), "a,b\n1,2\n", "utf8");

    await execFileAsync("git", ["init"], { cwd: repoDir, windowsHide: true });
    await execFileAsync("git", ["add", ".gitignore", "src/quantcore/data/loader.py", "src/pkg/build/helper.py"], {
      cwd: repoDir,
      windowsHide: true,
    });

    // 1) Git mode preserves tracked src/quantcore/data & src/pkg/build while respecting .gitignore (/data/)
    const res1 = await packRepository({ repoPath: repoDir, outDir, projectName: "git-test", format: "zip" });
    assert.equal(res1.discoveryMode, "git-gitignore");
    const entries1 = extractZipBuffer(await fsp.readFile(res1.zipPath)).map((e) => e.name);
    assert.ok(entries1.some((n) => n.endsWith("src/quantcore/data/loader.py")));
    assert.ok(entries1.some((n) => n.endsWith("src/pkg/build/helper.py")));
    assert.ok(!entries1.some((n) => n.includes("/data/runtime.csv")));

    // 2) Unanchored extraIgnoreDirs=["data"] warns loudly when excluding source-tree / tracked folder
    const res2 = await packRepository({
      repoPath: repoDir,
      outDir: path.join(tmpDir, "out2"),
      projectName: "warn-test",
      format: "zip",
      extraIgnoreDirs: ["data"],
    });
    assert.ok(res2.skippedFiles.ignoredDirs.includes("src/quantcore/data"));
    assert.ok(res2.warnings.some((w) => w.includes("src/quantcore/data")));

    // 3) B2-1: Tiny maxShardBytes must never emit an empty header-only part-1.txt
    const res3 = await packRepository({
      repoPath: repoDir,
      outDir: path.join(tmpDir, "out3"),
      projectName: "shard-test",
      format: "txt",
      maxShardBytes: 80,
    });
    const part1 = await fsp.readFile(res3.txtShards[0].path, "utf8");
    assert.ok(part1.includes("==================== FILE:"), "part-1.txt must contain at least the first file block");
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("regression CLI, config.json, apply EISDIR, doctor nodeError, and Linux Snap/Flatpak candidates", async () => {
  // B1-5: parseArgs preserves "--"-prefixed values for VALUE_OPTIONS and asPathList keeps commas intact
  const parsed = parseArgs(["gemini", "--prompt", "---\ntitle: spec\n---", "--file", "./Report, Final v2.pdf", "--file", "./other.txt"]);
  assert.equal(parsed.opts.prompt, "---\ntitle: spec\n---");
  assert.deepEqual(asPathList(parsed.opts.file), ["./Report, Final v2.pdf", "./other.txt"]);

  // --version / -v prints version and exits 0
  const verOut = await execFileAsync(process.execPath, [path.join(ROOT, "src/cli.mjs"), "--version"], { windowsHide: true });
  assert.match(verOut.stdout.trim(), /^google-web-bridge v\d+\.\d+\.\d+/);

  // config.json read/write + resolveDevToolsActivePortPath config fallback
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-misc-reg-"));
  try {
    const cfgFile = path.join(tmpDir, "config.json");
    await updateConfig({ devtoolsPortFile: "/custom/b2/DevToolsActivePort", autoApproveTask: false }, { configFile: cfgFile });
    const loaded = loadConfigSync(cfgFile);
    assert.equal(loaded.devtoolsPortFile, "/custom/b2/DevToolsActivePort");
    assert.equal(loaded.autoApproveTask, false);
    assert.equal(resolveDevToolsActivePortPath({ env: {}, config: loaded }), "/custom/b2/DevToolsActivePort");
    await unsetConfigKey("devtoolsPortFile", { configFile: cfgFile });
    assert.equal(loadConfigSync(cfgFile).devtoolsPortFile, undefined);

    // B2-2: applyChangesToRepo blocks directory collision cleanly instead of throwing EISDIR
    const targetRepo = path.join(tmpDir, "target");
    await fsp.mkdir(path.join(targetRepo, "sub"), { recursive: true });
    const zipPath = path.join(tmpDir, "collide.zip");
    await fsp.writeFile(zipPath, buildZipBuffer([{ name: "sub", data: "file colliding with dir" }]));
    const applyRes = await applyChangesToRepo({ sourcePath: zipPath, targetRepoPath: targetRepo, dryRun: true });
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.blocked.length, 1);
    assert.equal(applyRes.blocked[0].reason, "target-is-directory");

    // B2-3: doctor preserves Node <22.4.0 error even when DevToolsActivePort is also missing
    const doc = await runDoctor({
      deps: {
        nodeVersion: "v18.20.4",
        readChromeWsUrl: () => {
          const e = new Error("DevToolsActivePort not found");
          e.code = "CHROME_NOT_DEBUGGABLE";
          throw e;
        },
        resolveDevToolsActivePortPath: () => "/missing/DevToolsActivePort",
      },
    });
    assert.equal(doc.ok, false);
    assert.match(doc.steps[0].nodeError, /v18\.20\.4/);
    assert.match(doc.steps[0].error, /v18\.20\.4/);

    // Linux Snap & Flatpak candidates
    const linuxCands = getDevToolsActivePortCandidates({ platform: "linux", homedir: "/home/dev", env: {} });
    assert.ok(linuxCands.some((p) => p.includes("/snap/chromium/")));
    assert.ok(linuxCands.some((p) => p.includes("/.var/app/com.google.Chrome/")));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("regression R2-P0: withBridgeLock never leaks unhandled rejection on error and sets LOCK_TIMEOUT code", async () => {
  let unhandled = null;
  const onUnhandled = (reason) => { unhandled = reason; };
  process.on("unhandledRejection", onUnhandled);
  try {
    // 1) Throwing inside withBridgeLock must NOT emit unhandledRejection on internal queue tail
    await assert.rejects(
      () => withBridgeLock("unit-test-reject", { surface: "test", action: "boom" }, async () => {
        const e = new Error("intentional failure");
        e.code = "TEST_BOOM";
        throw e;
      }),
      (err) => err?.code === "TEST_BOOM"
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled, null, "withBridgeLock must not leak unhandledRejection");

    // 2) Lock contention timeout must emit real err.code === "LOCK_TIMEOUT"
    const lockName = `unit-test-timeout-${process.pid}-${Date.now()}`;
    const lockFile = path.join(os.homedir(), ".google-web-bridge", "locks", `${lockName}.lock`);
    await fsp.mkdir(path.dirname(lockFile), { recursive: true });
    await fsp.writeFile(
      lockFile,
      JSON.stringify({ token: "foreign-holder", pid: process.pid, surface: "test", action: "hold", acquiredAt: new Date().toISOString() }),
      "utf8"
    );
    try {
      await assert.rejects(
        () => withBridgeLock(lockName, { surface: "test", action: "wait" }, async () => {}, { waitTimeoutMs: 120, pollMs: 30, staleMs: 60000 }),
        (err) => err?.code === "LOCK_TIMEOUT"
      );
    } finally {
      await fsp.rm(lockFile, { force: true }).catch(() => {});
    }
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("regression field fixes: submit_failed on bare /app, in-place reused node completion, stuck-subagent hint, and real ZIP DOS timestamps", async () => {
  // 1) waitForPromptResult(wait=false) on new chat staying at bare /app with 0 messages returns submit_failed
  const fakeCdp = {
    async waitForCondition() {
      throw new Error("WAIT_TIMEOUT");
    },
    async evalJs() {
      return { url: "https://gemini.google.com/app", respCount: 0, userQueryCount: 0, isStreaming: false };
    },
  };
  const sf = await waitForPromptResult(fakeCdp, "sid-sf", 0, { wait: false, isContinuing: false });
  assert.equal(sf.status, "submit_failed");
  assert.equal(sf.url, "https://gemini.google.com/app");

  // 2) waitForGeminiSession completes cleanly when Gemini reuses slot minResp - 1 in-place after streaming
  let ipCalls = 0;
  const ipRes = await waitForGeminiSession({
    sessionKey: "inplace-slot",
    minResponses: 11,
    pollMs: 10,
    maxPollMs: 10,
    stableTicksRequired: 2,
    deps: {
      nowFn: () => ipCalls * 50,
      sleepFn: async () => {},
      pollFn: async () => {
        ipCalls++;
        if (ipCalls === 1) {
          return { ok: true, url: "https://gemini.google.com/app/ip", respCount: 10, isStreaming: true, responseChars: 0, responseText: "", confirmationCards: [] };
        }
        return { ok: true, url: "https://gemini.google.com/app/ip", respCount: 10, isStreaming: false, responseChars: 24, responseText: "Synthesized P1 patch OK!", confirmationCards: [] };
      },
    },
  });
  assert.equal(ipRes.status, "completed");
  assert.equal(ipRes.responseText, "Synthesized P1 patch OK!");

  // 3) Stalled cloud subagent (subagents.running && !isStreaming) surfaces targeted userChoice
  let subClock = 0;
  const subStall = await waitForGeminiSession({
    sessionKey: "sub-stall",
    minResponses: 11,
    pollMs: 500,
    maxPollMs: 500,
    stallTimeoutMs: 1000,
    maxStallReloadRetries: 0,
    deps: {
      nowFn: () => subClock,
      sleepFn: async (ms) => { subClock += ms; },
      pollFn: async () => ({
        ok: true,
        url: "https://gemini.google.com/app/sub",
        respCount: 10,
        isStreaming: false,
        activityHash: "stuck-sub",
        responseChars: 0,
        responseText: "",
        subagents: { count: 1, running: true, latestIsDispatch: false, rows: [{ text: "1 个子智能体正在运行", done: false }] },
        confirmationCards: [],
      }),
    },
  });
  assert.equal(subStall.status, "stalled");
  assert.ok(subStall.recovery.userChoices.some((c) => /NOT to spawn more subagents/i.test(c)));

  // 4) buildZipBuffer writes real MS-DOS date (not hardcoded 1980-01-01 0x0021)
  const zipBuf = buildZipBuffer([{ name: "demo/a.txt", data: "hello", mtime: new Date(2026, 11, 16, 14, 30, 0) }]);
  const dosDate = zipBuf.readUInt16LE(12);
  const dosYear = 1980 + ((dosDate >> 9) & 0x7f);
  assert.equal(dosYear, 2026);
  assert.equal(extractZipBuffer(zipBuf)[0].data.toString("utf8"), "hello");
});

test("waitForGeminiSessions supports waitMode=all (single wake), waitMode=any (first-done with untouched pending), and actionRequired early wake", async () => {
  const tmpOutDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-multi-wait-"));
  try {
    // 1) waitMode="all": 3 sessions complete at different ticks -> all saved to outDir, 1 single toast
    const ticksAll = { s1: 0, s2: 0, s3: 0 };
    const notifsAll = [];
    const resAll = await waitForGeminiSessions({
      sessionKeys: ["s1", "s2", "s3", "s2"], // duplicate s2 deduplicated
      waitMode: "all",
      outDir: tmpOutDir,
      notify: true,
      pollMs: 10,
      maxPollMs: 10,
      stableTicksRequired: 1,
      deps: {
        sleepFn: async () => new Promise((r) => setTimeout(r, 5)),
        notifyFn: async (n) => { notifsAll.push(n); return { ok: true, channel: "mock" }; },
        pollFn: async ({ sessionKey }) => {
          ticksAll[sessionKey]++;
          const need = sessionKey === "s1" ? 1 : sessionKey === "s2" ? 2 : 3;
          if (ticksAll[sessionKey] < need) {
            return { ok: true, url: `https://gemini.google.com/app/${sessionKey}`, respCount: 1, isStreaming: true, activityHash: `t${ticksAll[sessionKey]}`, responseChars: 0, responseText: "", confirmationCards: [] };
          }
          return { ok: true, url: `https://gemini.google.com/app/${sessionKey}`, respCount: 1, isStreaming: false, activityHash: "done", responseChars: 20, responseText: `Result for ${sessionKey}`, confirmationCards: [] };
        },
      },
    });
    assert.equal(resAll.ok, true);
    assert.equal(resAll.status, "completed");
    assert.equal(resAll.exitCode, 0);
    assert.equal(resAll.totalCount, 3);
    assert.equal(resAll.completedCount, 3);
    assert.equal(resAll.pendingCount, 0);
    assert.equal(resAll.remainingWaitCommand, null);
    assert.equal(notifsAll.length, 1);
    assert.equal(await fsp.readFile(path.join(tmpOutDir, "s1.md"), "utf8"), "Result for s1");
    assert.equal(await fsp.readFile(path.join(tmpOutDir, "s3.md"), "utf8"), "Result for s3");

    // 2) waitMode="any": fast session wakes immediately while slow session stays untouched (pending + remainingWaitCommand)
    let stopCalled = 0;
    const ticksAny = { fast: 0, slow: 0 };
    const notifsAny = [];
    const resAny = await waitForGeminiSessions({
      sessionKeys: ["fast", "slow"],
      waitMode: "any",
      outDir: tmpOutDir,
      notify: true,
      pollMs: 10,
      maxPollMs: 10,
      stableTicksRequired: 1,
      deps: {
        sleepFn: async () => new Promise((r) => setTimeout(r, 15)),
        notifyFn: async (n) => { notifsAny.push(n); return { ok: true, channel: "mock" }; },
        stopFn: async () => { stopCalled++; return { ok: true, stopped: true }; },
        pollFn: async ({ sessionKey }) => {
          ticksAny[sessionKey]++;
          if (sessionKey === "fast" && ticksAny.fast >= 1) {
            return { ok: true, url: "https://gemini.google.com/app/fast", respCount: 1, isStreaming: false, activityHash: "done", responseChars: 12, responseText: "Fast output!", confirmationCards: [] };
          }
          return { ok: true, url: "https://gemini.google.com/app/slow", respCount: 1, isStreaming: true, activityHash: `slow-${ticksAny.slow}`, responseChars: 0, responseText: "", confirmationCards: [] };
        },
      },
    });
    assert.equal(resAny.ok, true);
    assert.equal(resAny.status, "partial_completed");
    assert.equal(resAny.exitCode, 0);
    assert.equal(resAny.completedCount, 1);
    assert.equal(resAny.completed[0].sessionKey, "fast");
    assert.deepEqual(resAny.pending, ["slow"]);
    assert.equal(stopCalled, 0);
    assert.equal(notifsAny.length, 1);
    assert.match(resAny.remainingWaitCommand, /gwb gemini-wait --session "slow"/);

    // 3) actionRequired early wake in waitMode="all" surfaces failing session + remainingWaitCommand for pending sibling
    const ticksErr = { err1: 0, ok2: 0 };
    const resErr = await waitForGeminiSessions({
      sessionKeys: ["err1", "ok2"],
      waitMode: "all",
      outDir: tmpOutDir,
      pollMs: 10,
      maxPollMs: 10,
      stableTicksRequired: 1,
      deps: {
        sleepFn: async () => new Promise((r) => setTimeout(r, 15)),
        pollFn: async ({ sessionKey }) => {
          ticksErr[sessionKey]++;
          if (sessionKey === "err1") {
            const err = new Error("Google sign-in required");
            err.code = "AUTH_EXPIRED";
            throw err;
          }
          return { ok: true, url: "https://gemini.google.com/app/ok2", respCount: 1, isStreaming: true, activityHash: `run-${ticksErr.ok2}`, responseChars: 0, responseText: "", confirmationCards: [] };
        },
      },
    });
    assert.equal(resErr.ok, false);
    assert.equal(resErr.status, "action_required");
    assert.equal(resErr.actionRequired, true);
    assert.equal(resErr.exitCode, 2);
    assert.equal(resErr.failed[0].sessionKey, "err1");
    assert.equal(resErr.failed[0].status, "auth_expired");
    assert.deepEqual(resErr.pending, ["ok2"]);
    assert.match(resErr.remainingWaitCommand, /--session "ok2"/);
  } finally {
    await fsp.rm(tmpOutDir, { recursive: true, force: true });
  }
});

test("CLI --prompt-file / --prompt - (BOM-safe), --sessions, --wait-mode, --auto-confirm-dr, and buildBatchWaitCommandHint", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-prompt-file-"));
  try {
    const pFile = path.join(tmpDir, "prompt.txt");
    await fsp.writeFile(pFile, "\uFEFF第一行：审计鉴权\n第二行：跑单测 --strict\n", "utf8");

    const parsed1 = parseArgs(["gemini", "--mode", "task", "--prompt-file", pFile, "--auto-confirm-dr", "--no-wait"]);
    assert.equal(parsed1.opts["prompt-file"], pFile);
    assert.equal(parsed1.opts["auto-confirm-dr"], true);
    assert.equal(resolvePromptOption(parsed1.opts), "第一行：审计鉴权\n第二行：跑单测 --strict\n");

    const parsedStdin = parseArgs(["gemini", "--prompt", "-"]);
    assert.equal(resolvePromptOption(parsedStdin.opts, { readStdinSync: () => "\uFEFFstdin prompt\nline 2" }), "stdin prompt\nline 2");

    assert.throws(
      () => resolvePromptOption({ prompt: "inline", "prompt-file": pFile }),
      /not both/i
    );

    const parsedWait = parseArgs(["gemini-wait", "--sessions", "a,b,c", "--wait-mode", "any", "--out-dir", tmpDir, "--notify"]);
    assert.equal(parsedWait.opts.sessions, "a,b,c");
    assert.equal(parsedWait.opts["wait-mode"], "any");
    assert.equal(parsedWait.opts["out-dir"], tmpDir);

    assert.match(
      buildBatchWaitCommandHint({ sessionKeys: ["dr-1", "dr-2"], waitMode: "any", outDir: "./out", notify: true }),
      /^gwb gemini-wait --sessions "dr-1,dr-2" --wait-mode any --out-dir "\.\/out" --notify$/
    );
    assert.match(
      buildBatchWaitCommandHint({ sessionKeys: ["only-1"], waitMode: "all", notify: true }),
      /^gwb gemini-wait --session "only-1" --notify$/
    );

    // New-chat pacing defaults to 50000ms (50s) and honors explicit/env/config overrides (including 0)
    assert.equal(resolveNewChatPacingMs(undefined, { env: {}, config: {} }), 50000);
    assert.equal(resolveNewChatPacingMs(undefined, { env: {}, config: { newChatPacingMs: 65000 } }), 65000);
    assert.equal(resolveNewChatPacingMs(undefined, { env: { GWB_NEW_CHAT_PACING_MS: "0" }, config: { newChatPacingMs: 65000 } }), 0);
    assert.equal(resolveNewChatPacingMs(12345, { env: { GWB_NEW_CHAT_PACING_MS: "0" }, config: {} }), 12345);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Deep Research plan-confirm ignores disabled/prior buttons, immersive panel extracts full report, and maxPoolTabs defaults to 24", () => {
  // 1) findDeepResearchPlanButtonJsFn only matches enabled visible button inside latest turn
  const checkPlanBtn = new Function(`return ${findDeepResearchPlanButtonJsFn()};`)();
  const mkBtn = (text, { visible = true, disabled = false, ariaDisabled = null } = {}) => ({
    textContent: text,
    disabled,
    getAttribute: (k) => (k === "aria-disabled" ? ariaDisabled : null),
    getBoundingClientRect: () => (visible ? { width: 100, height: 32 } : { width: 0, height: 0 }),
  });
  const mkTurn = (buttons) => ({ querySelectorAll: () => buttons });

  assert.equal(checkPlanBtn(mkTurn([mkBtn("开始研究")])), true);
  assert.equal(checkPlanBtn(mkTurn([mkBtn("Start research")])), true);
  assert.equal(checkPlanBtn(mkTurn([mkBtn("开始研究", { disabled: true })])), false);
  assert.equal(checkPlanBtn(mkTurn([mkBtn("Start research", { ariaDisabled: "true" })])), false);
  assert.equal(checkPlanBtn(mkTurn([mkBtn("打开")])), false);

  // 2) extractImmersiveReportJsFn extracts immersive-panel message-content on short DR card, ignores long normal replies
  const evalImmersive = (latest, bubbleText, panel) =>
    new Function("document", `return (${extractImmersiveReportJsFn()})(arguments[1], arguments[2]);`)(
      { querySelector: () => panel },
      latest,
      bubbleText
    );
  const fullReport = "深度研究完整正文 ".repeat(300);
  const mockPanel = {
    getBoundingClientRect: () => ({ width: 800, height: 900 }),
    querySelector: () => ({ innerText: fullReport }),
  };
  const drCardTurn = mkTurn([mkBtn("打开")]);
  const rOpen = evalImmersive(drCardTurn, "I've completed your research.", mockPanel);
  assert.equal(rOpen.hasOpenReportBtn, true);
  assert.equal(rOpen.panelVisible, true);
  assert.equal(rOpen.panelText, fullReport.trim());

  const rCollapsed = evalImmersive(drCardTurn, "I've completed your research.", null);
  assert.equal(rCollapsed.hasOpenReportBtn, true);
  assert.equal(rCollapsed.panelVisible, false);
  assert.equal(rCollapsed.panelText, "");

  // Normal long follow-up turn never grabs stale immersive panel
  const longFollowup = evalImmersive(mkTurn([]), "x".repeat(3000), mockPanel);
  assert.equal(longFollowup.hasOpenReportBtn, false);
  assert.equal(longFollowup.panelText, "");

  // 3) resolveMaxPoolTabs defaults to 24, clamps 4..100, respects config/env/override; resolveIdleTabTtlMs defaults to 45m
  assert.equal(resolveMaxPoolTabs(undefined, { env: {}, config: {} }), 24);
  assert.equal(resolveMaxPoolTabs(undefined, { env: {}, config: { maxPoolTabs: 32 } }), 32);
  assert.equal(resolveMaxPoolTabs(undefined, { env: { GWB_MAX_POOL_TABS: "150" }, config: {} }), 100);
  assert.equal(resolveMaxPoolTabs(10, { env: { GWB_MAX_POOL_TABS: "20" }, config: {} }), 10);
  assert.equal(resolveIdleTabTtlMs(undefined, { env: {}, config: {} }), 45 * 60 * 1000);
  assert.equal(resolveIdleTabTtlMs(undefined, { env: { GWB_IDLE_TAB_TTL_MS: "0" }, config: {} }), 0);
});

test("pruneIdleWorkerTabs closes only idle non-busy pooled tabs, preserves active/recent tabs, cleans stale entries, and honors dryRun", async () => {
  const closedIds = [];
  let savedState = {
    windowId: 100,
    tabs: {
      "gemini:old-done": { targetId: "T1", url: "https://gemini.google.com/app/1", lastUsedAt: 1000 },
      "gemini:old-busy": { targetId: "T2", url: "https://gemini.google.com/app/2", lastUsedAt: 1000 },
      "gemini:fresh": { targetId: "T3", url: "https://gemini.google.com/app/3", lastUsedAt: 59 * 60 * 1000 },
      "gemini:stale-alias-for-T3": { targetId: "T3", url: "https://gemini.google.com/app/3", lastUsedAt: 1000 },
      "gemini:dead": { targetId: "T_DEAD", url: "https://gemini.google.com/app/dead", lastUsedAt: 1000 },
    },
  };
  const fakeCdp = Object.create(CdpClient.prototype);
  fakeCdp.readWorkerState = async () => structuredClone(savedState);
  fakeCdp.writeWorkerState = async (s) => { savedState = structuredClone(s); };
  fakeCdp.listPages = async () => [
    { targetId: "T1", url: "https://gemini.google.com/app/1", title: "Old Done" },
    { targetId: "T2", url: "https://gemini.google.com/app/2", title: "Old Busy" },
    { targetId: "T3", url: "https://gemini.google.com/app/3", title: "Fresh" },
    { targetId: "T_PERSONAL", url: "https://example.com", title: "User Personal Tab" },
  ];
  fakeCdp._probeTabBusyState = async (tid) => (tid === "T2" ? "busy" : "idle");
  fakeCdp.closeTab = async (tid) => { closedIds.push(tid); };

  const nowMs = 60 * 60 * 1000;
  // 1) dryRun previews without closing or mutating
  const dry = await fakeCdp.pruneIdleWorkerTabs({ idleMs: 30 * 60 * 1000, dryRun: true, nowMs });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.wouldClose.length, 1);
  assert.equal(dry.wouldClose[0].tabKey, "gemini:old-done");
  assert.deepEqual(dry.removedStaleEntries.sort(), ["gemini:dead", "gemini:stale-alias-for-T3"]);
  assert.equal(closedIds.length, 0);
  assert.equal(Object.keys(savedState.tabs).length, 5);

  // 2) Real run with 30m TTL closes only T1, cleans T_DEAD & stale alias without closing fresh T3, keeps T2 (busy) & T3 (fresh)
  const res = await fakeCdp.pruneIdleWorkerTabs({ idleMs: 30 * 60 * 1000, nowMs });
  assert.equal(res.closedCount, 1);
  assert.deepEqual(closedIds, ["T1"]);
  assert.deepEqual(res.removedStaleEntries.sort(), ["gemini:dead", "gemini:stale-alias-for-T3"]);
  assert.equal(res.remainingPoolTabs, 2);
  assert.equal(res.kept.find((k) => k.tabKey === "gemini:old-busy")?.reason, "active_busy");
  assert.equal(res.kept.find((k) => k.tabKey === "gemini:fresh")?.reason, "within_ttl");

  // 3) allIdle=true closes fresh T3 too, still refuses to close busy T2
  const resAll = await fakeCdp.pruneIdleWorkerTabs({ allIdle: true, nowMs });
  assert.equal(resAll.closedCount, 1);
  assert.deepEqual(closedIds, ["T1", "T3"]);
  assert.equal(resAll.remainingPoolTabs, 1);
  assert.equal(resAll.kept[0].tabKey, "gemini:old-busy");
  assert.equal(resAll.closedWorkerWindow, false);

  // 4) Once busy T2 finishes too and anchor exists, pruneIdleWorkerTabs(allIdle) closes the empty worker window cleanly
  savedState.anchorTargetId = "T_ANCHOR";
  fakeCdp._probeTabBusyState = async () => "idle";
  fakeCdp.listPages = async () => [
    { targetId: "T_ANCHOR", url: "about:blank#gwb-anchor", title: "GWB Worker (Background AI)" },
    { targetId: "T2", url: "https://gemini.google.com/app/2", title: "Old Busy Now Done" },
  ];
  const resEmpty = await fakeCdp.pruneIdleWorkerTabs({ allIdle: true, nowMs });
  assert.equal(resEmpty.closedCount, 1);
  assert.equal(resEmpty.remainingPoolTabs, 0);
  assert.equal(resEmpty.closedWorkerWindow, true);
  assert.ok(closedIds.includes("T_ANCHOR"));
  assert.equal(savedState, null);
});

test("2026 rate-limit banners, reset-time parser, shared cooldown, wellbeing dialog dismiss, and generated-file detection", async () => {
  // 1) parseRateLimitResetTime handles zh date+time, bare 24h, next-day rollover, 12h AM/PM, and relative durations
  const now = new Date(2026, 11, 16, 17, 19, 0, 0); // 2026-12-16 17:19 local
  const rZh = parseRateLimitResetTime("Deep Research 的用量限额将于 12月16日17:42 重置", now);
  assert.ok(rZh);
  assert.equal(rZh.resetTimeText, "12月16日17:42");
  assert.equal(Math.round(rZh.waitMs / 60000), 23);

  const rBare = parseRateLimitResetTime("已达到上限 · 额度将于17:42重置", now);
  assert.ok(rBare);
  assert.equal(rBare.resetTimeText, "17:42");
  assert.equal(Math.round(rBare.waitMs / 60000), 23);

  const rRollover = parseRateLimitResetTime("已达到上限 · 额度将于01:10重置", now);
  assert.ok(rRollover);
  assert.equal(new Date(rRollover.resetAtMs).getDate(), 17);

  const rAmPm = parseRateLimitResetTime("Limit reached. Resets at 6:05 PM", now);
  assert.ok(rAmPm);
  assert.equal(Math.round(rAmPm.waitMs / 60000), 46);

  const rRel = parseRateLimitResetTime("Too many requests. Try again in 25 minutes.", now);
  assert.ok(rRel);
  assert.equal(Math.round(rRel.waitMs / 60000), 25);

  assert.equal(isDeepResearchRateLimitBanner("Deep Research 的用量限额将于 12月16日17:42 重置"), true);
  assert.equal(isDeepResearchRateLimitBanner("已达到上限 · 额度将于17:42重置"), false);
  assert.equal(isRateLimitMessage("已达到当前用量限额"), true);

  // 2) findRateLimitBannerJsExpr matches 2026 inline-upgrade-banner-row & gem-banner-container, strips sr-only/buttons
  const mkBannerNode = (text, inModelResponse = false) => ({
    closest: () => (inModelResponse ? {} : null),
    getBoundingClientRect: () => ({ width: 400, height: 32 }),
    cloneNode: () => ({
      querySelectorAll: () => [],
      textContent: text,
    }),
    innerText: text,
    textContent: text,
  });
  const evalRl = (nodes) =>
    new Function("document", `return (${findRateLimitBannerJsExpr()});`)({
      querySelectorAll: () => nodes,
    });
  assert.equal(
    evalRl([
      mkBannerNode("已达到当前用量限额", false),
      mkBannerNode("已达到上限 · 额度将于17:42重置", false),
    ]),
    "已达到上限 · 额度将于17:42重置"
  );
  assert.equal(evalRl([mkBannerNode("已达到上限 · 额度将于17:42重置", true)]), null);

  // 3) Shared cooldown persistence in pacing.json
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-cooldown-"));
  const pacingFile = path.join(tmpDir, "pacing.json");
  const futureMs = Date.now() + 10 * 60 * 1000;
  await setSurfaceCooldown("gemini-web", {
    resetAtMs: futureMs,
    resetTimeText: "17:42",
    banner: "已达到上限 · 额度将于17:42重置",
    scope: "gemini-web",
    pacingFile,
  });
  const cd = await getSurfaceCooldown("gemini-web", { pacingFile });
  assert.equal(cd?.active, true);
  assert.equal(cd?.resetTimeText, "17:42");
  assert.equal(await getSurfaceCooldown("gemini-web", { nowMs: futureMs + 1000, pacingFile }), null);
  assert.equal(await clearSurfaceCooldown("gemini-web", { pacingFile }), true);
  assert.equal(await getSurfaceCooldown("gemini-web", { pacingFile }), null);
  await fsp.rm(tmpDir, { recursive: true, force: true });

  // 4) dismissWellbeingDialogJsExpr dismisses "休息一下" / "Take a break" but NEVER touches delete/other dialogs
  let clickedWellbeing = false;
  let clickedDelete = false;
  const mkDialog = (text, btnText, onClick) => ({
    getBoundingClientRect: () => ({ width: 320, height: 220 }),
    innerText: text,
    querySelectorAll: () => [
      {
        disabled: false,
        getBoundingClientRect: () => ({ width: 80, height: 36 }),
        innerText: btnText,
        click: onClick,
      },
    ],
  });
  const evalDismiss = (dialogs) =>
    new Function("document", `return (${dismissWellbeingDialogJsExpr()});`)({
      querySelectorAll: () => dialogs,
    });
  const d1 = evalDismiss([
    mkDialog("删除对话？此操作不可撤销", "知道了", () => { clickedDelete = true; }),
    mkDialog("休息一下\n你已经与 Gemini 聊了好一会儿。与你对话的是 AI 助理，而不是真人。", "知道了", () => { clickedWellbeing = true; }),
  ]);
  assert.equal(d1.dismissed, true);
  assert.equal(clickedWellbeing, true);
  assert.equal(clickedDelete, false);

  // 5) findGeneratedFilesJsFn extracts <generated-file> cards & inLatestTurn accurately
  const latestTurn = { id: "turn-latest" };
  const oldTurn = { id: "turn-old" };
  const mkGenCard = (aria, truncName, typeLabel, turn) => {
    const dlBtn = {
      getBoundingClientRect: () => ({ width: 32, height: 32 }),
      getAttribute: (k) => (k === "aria-label" ? aria : ""),
      textContent: aria,
    };
    return {
      getBoundingClientRect: () => ({ width: 280, height: 56 }),
      innerText: `${truncName}\n${typeLabel}`,
      closest: () => turn,
      querySelector: (sel) =>
        sel.includes("download-icon-button") ? dlBtn : sel.includes("file-name-lr") ? { textContent: truncName } : null,
      querySelectorAll: () => [dlBtn],
    };
  };
  const cards = new Function("document", `return (${findGeneratedFilesJsFn()})(arguments[1]);`)(
    {
      querySelectorAll: (sel) =>
        sel === "generated-file"
          ? [
              mkGenCard("下载“video_pipeline_v3_p0_verified_fixes”", "video_pipeline_v3_p0_verified_fixe", "ZIP", oldTurn),
              mkGenCard("下载“video_pipeline_v3_p2_verified_fixes”", "video_pipeline_v3_p2_verified_fixe", "ZIP", latestTurn),
            ]
          : [],
    },
    latestTurn
  );
  assert.equal(cards.length, 2);
  assert.equal(cards[0].name, "video_pipeline_v3_p0_verified_fixes");
  assert.equal(cards[0].fileType, "ZIP");
  assert.equal(cards[0].inLatestTurn, false);
  assert.equal(cards[1].name, "video_pipeline_v3_p2_verified_fixes");
  assert.equal(cards[1].inLatestTurn, true);
  assert.equal(
    buildDownloadCommandHint({ sessionKey: "vp-r2", outDir: "./artifacts" }),
    'gwb gemini-download --session "vp-r2" --out-dir "./artifacts"'
  );
});

test("waitForGeminiSession never false-kills a streaming Task on mid-run quota banner and auto-downloads artifacts when downloadDir is set", async () => {
  let clock = new Date(2026, 11, 16, 17, 20, 0, 0).getTime();
  let call = 0;
  let downloadedCalls = [];
  const res = await waitForGeminiSession({
    sessionKey: "active-task-rl",
    pollMs: 500,
    stableTicksRequired: 1,
    downloadDir: "/tmp/mock-dl",
    deps: {
      nowFn: () => clock,
      sleepFn: async (ms) => { clock += ms; },
      pollFn: async () => {
        call++;
        if (call === 1) {
          // Actively streaming Task (respCount still 0) while bottom inline quota bar is visible -> MUST keep waiting!
          return {
            ok: true,
            url: "https://gemini.google.com/app/active1",
            respCount: 0,
            isStreaming: true,
            planStep: "1/3 步",
            activityHash: "a1",
            responseChars: 0,
            responseText: "",
            rateLimitBanner: "已达到上限 · 额度将于17:42重置",
            confirmationCards: [],
            subagents: { count: 0, running: false, latestIsDispatch: false, rows: [] },
            generatedFiles: [],
          };
        }
        return {
          ok: true,
          url: "https://gemini.google.com/app/active1",
          respCount: 1,
          isStreaming: false,
          planStep: "完成",
          activityHash: "a2",
          responseChars: 42,
          responseText: "All tests green and zip archive generated.",
          rateLimitBanner: "已达到上限 · 额度将于17:42重置",
          confirmationCards: [],
          subagents: { count: 0, running: false, latestIsDispatch: false, rows: [] },
          generatedFiles: [{ index: 0, name: "verified_fixes", fileType: "ZIP", inLatestTurn: true }],
        };
      },
      downloadFn: async (opts) => {
        downloadedCalls.push(opts);
        return {
          ok: true,
          downloaded: [{ index: 0, name: "verified_fixes", fileType: "ZIP", path: "/tmp/mock-dl/verified_fixes.zip", bytes: 1024 }],
          errors: [],
        };
      },
    },
  });
  assert.equal(res.status, "completed");
  assert.equal(res.exitCode, 0);
  assert.equal(downloadedCalls.length, 1);
  assert.equal(res.downloadedFiles.length, 1);
  assert.equal(res.downloadedFiles[0].name, "verified_fixes");
  assert.equal(res.rateLimitResetText, "17:42");
});

test("isGhostBoundsSafe rejects maximized/fullscreen/top-overlapping ghost windows and accepts off-edge normal bounds", () => {
  assert.equal(isGhostBoundsSafe({ left: -7, top: -7, width: 2209, height: 1201, windowState: "maximized" }), false);
  assert.equal(isGhostBoundsSafe({ left: 0, top: 0, width: 1920, height: 1080, windowState: "fullscreen" }), false);
  assert.equal(isGhostBoundsSafe({ left: 10, top: 0, width: 1280, height: 860, windowState: "normal" }), false);
  assert.equal(isGhostBoundsSafe({ left: 2192, top: 1232, width: 1280, height: 860, windowState: "normal" }), true);
  assert.equal(isGhostBoundsSafe({ left: 0, top: 0, width: 1280, height: 860, windowState: "minimized" }), true);
});

test("_ensureGhostWindowSafe downgrades maximized drifted ghost-worker to minimized-worker when bounds cannot be moved off-edge", async () => {
  const mockWs = new EventTarget();
  mockWs.readyState = 1;
  mockWs.send = () => {};
  mockWs.close = () => {};
  const client = new CdpClient(mockWs, {});
  const cdpCalls = [];
  let writtenState = null;
  client.writeWorkerState = async (st) => {
    writtenState = structuredClone(st);
  };
  client.call = async (method, params) => {
    cdpCalls.push({ method, params });
    if (method === "Browser.getWindowForTarget") {
      return {
        windowId: 999,
        bounds: { left: -7, top: -7, width: 2209, height: 1201, windowState: "maximized" },
      };
    }
    return {};
  };

  const saved = {
    mode: "ghost-worker",
    windowId: 999,
    anchorTargetId: "anchor-1",
    hwnd: null, // forces fail-safe downgrade without invoking Win32 powershell in unit test
    tabs: {},
  };
  const next = await client._ensureGhostWindowSafe(saved, "anchor-1");
  assert.equal(next.mode, "minimized-worker");
  assert.equal(writtenState?.mode, "minimized-worker");
  const states = cdpCalls.filter((c) => c.method === "Browser.setWindowBounds").map((c) => c.params?.bounds?.windowState);
  assert.deepEqual(states, ["normal", "minimized"]);
});

test("isGhostBoundsSafe parkedBounds catches secondary-monitor/mid-screen drift and validateWinHwndInput blocks injection", () => {
  const parkedRight = { left: 3838, top: 1078 };
  // Drifted onto secondary right-hand monitor top tab-strip (left=1920 >= 600, top=0) -> MUST reject!
  assert.equal(
    isGhostBoundsSafe({ left: 1920, top: 0, width: 1280, height: 860, windowState: "normal" }, { parkedBounds: parkedRight }),
    false
  );
  // Clamped onto middle of primary desktop (left=640, top=220) -> MUST reject!
  assert.equal(
    isGhostBoundsSafe({ left: 640, top: 220, width: 1280, height: 860, windowState: "normal" }, { parkedBounds: parkedRight }),
    false
  );
  // Parked within tolerance on negative-coordinate or compact high-DPI display -> MUST accept!
  assert.equal(
    isGhostBoundsSafe({ left: -2, top: 538, width: 1280, height: 860, windowState: "normal" }, { parkedBounds: { left: -2, top: 538 } }),
    true
  );
  assert.equal(
    isGhostBoundsSafe({ left: 478, top: 160, width: 1280, height: 860, windowState: "normal" }, { parkedBounds: { left: 478, top: 160 } }),
    true
  );
  // Far-left negative-coordinate off-edge without parkedBounds
  assert.equal(isGhostBoundsSafe({ left: -1280, top: 20, width: 1280, height: 860, windowState: "normal" }), true);

  assert.equal(validateWinHwndInput("1312456"), "1312456");
  assert.equal(validateWinHwndInput(0), null);
  assert.equal(validateWinHwndInput("0"), null);
  assert.equal(validateWinHwndInput("1234; Start-Process calc.exe"), null);
  assert.equal(validateWinHwndInput("NaN"), null);
});

test("worker window ownership guard never closes or hijacks personal tabs when Chrome recycles sequential windowId", async () => {
  const mockWs = new EventTarget();
  mockWs.readyState = 1;
  mockWs.send = () => {};
  mockWs.close = () => {};
  const client = new CdpClient(mockWs, {});

  let savedState = {
    mode: "ghost-worker",
    windowId: 2,
    anchorTargetId: "old-session-anchor-uuid",
    targetId: "old-session-tab-uuid",
    defaultTargetId: "old-session-tab-uuid",
    tabs: { "gemini:old": { targetId: "old-pooled-uuid", url: "https://gemini.google.com/app/old", lastUsedAt: 1000 } },
  };
  const closedTabs = [];
  const minimizedWindows = [];
  const pages = [
    { targetId: "personal-tab-1", url: "https://mail.google.com/mail/u/0/", title: "Inbox" },
    { targetId: "personal-tab-2", url: "https://github.com/", title: "GitHub" },
  ];

  client.readWorkerState = async () => (savedState ? structuredClone(savedState) : null);
  client.writeWorkerState = async (st) => {
    savedState = st ? structuredClone(st) : null;
  };
  client.listPages = async () => [...pages];
  client.closeTab = async (tid) => {
    closedTabs.push(tid);
  };
  client.attachTab = async (tid) => ({ targetId: tid, sessionId: `sid-${tid}` });
  client.navigateTab = async () => {};
  client.evalJs = async (_sid, expr) => {
    if (String(expr).includes("window.open")) {
      pages.push({ targetId: "fresh-worker-tab-1", url: "about:blank", title: "" });
    }
  };
  client.call = async (method, params) => {
    if (method === "Browser.getWindowForTarget") {
      if (params.targetId.startsWith("personal-")) {
        return { windowId: 2, bounds: { left: -7, top: -7, width: 1920, height: 1080, windowState: "maximized" } };
      }
      return { windowId: 99, bounds: { left: 0, top: 0, width: 1280, height: 860, windowState: "minimized" } };
    }
    if (method === "Browser.setWindowBounds" && params.bounds?.windowState === "minimized") {
      minimizedWindows.push(params.windowId);
    }
    if (method === "Target.createTarget") {
      pages.push({ targetId: "fresh-anchor-1", url: params.url, title: "" });
      return { targetId: "fresh-anchor-1" };
    }
    return {};
  };

  // 1) getWorkerWindowInfo detects stale recycled windowId
  const info = await client.getWorkerWindowInfo();
  assert.equal(info.active, false);
  assert.equal(info.stale, true);

  // 2) closeWorkerWindow cleans stale state without closing ANY personal tab in windowId=2
  const closeRes = await client.closeWorkerWindow();
  assert.equal(closeRes.closed, false);
  assert.equal(closeRes.staleCleaned, true);
  assert.equal(closedTabs.length, 0);
  assert.equal(savedState, null);

  // 3) openWorkerTab with stale windowId=2 spawns a fresh worker window=99 and NEVER minimizes personal windowId=2
  savedState = {
    mode: "ghost-worker",
    windowId: 2,
    anchorTargetId: "old-session-anchor-uuid",
    targetId: "old-session-anchor-uuid",
    tabs: {},
  };
  const opened = await client.openWorkerTab("https://gemini.google.com/app", { tabKey: "gemini:new" });
  assert.equal(opened.windowId, 99);
  assert.equal(opened.targetId, "fresh-worker-tab-1");
  assert.equal(minimizedWindows.includes(2), false);
});

test("parseRateLimitResetTime handles EN dates, ZH 12h periods, tomorrow/明天, compound relative, and cross-year stale guard", () => {
  const now = new Date(2026, 11, 16, 17, 19, 0, 0); // 2026-12-16 17:19

  // English Month + Day + 12h/24h time must NOT drop "Dec 18" and fall back to today!
  const enDate1 = parseRateLimitResetTime("Your Deep Research usage limit resets on Dec 18, 5:42 PM", now);
  assert.ok(enDate1);
  assert.equal(new Date(enDate1.resetAtMs).getDate(), 18);
  assert.equal(Math.round(enDate1.waitMs / 60000), 2 * 1440 + 23);

  const enDate2 = parseRateLimitResetTime("Usage limit resets at 17:42 on December 18", now);
  assert.ok(enDate2);
  assert.equal(new Date(enDate2.resetAtMs).getDate(), 18);

  // Chinese 12-hour periods ("下午5:42", "凌晨12:15", "12月17日 下午2:30")
  const zhPm = parseRateLimitResetTime("已达到上限 · 额度将于下午5:42重置", now);
  assert.ok(zhPm);
  assert.equal(Math.round(zhPm.waitMs / 60000), 23);

  const zhMidnight = parseRateLimitResetTime("已达到上限 · 额度将于凌晨12:15重置", now);
  assert.ok(zhMidnight);
  assert.equal(new Date(zhMidnight.resetAtMs).getDate(), 17);
  assert.equal(new Date(zhMidnight.resetAtMs).getHours(), 0);
  assert.equal(new Date(zhMidnight.resetAtMs).getMinutes(), 15);

  const zhDatePm = parseRateLimitResetTime("Deep Research 的用量限额将于 12月17日 下午2:30 重置", now);
  assert.ok(zhDatePm);
  assert.equal(new Date(zhDatePm.resetAtMs).getDate(), 17);
  assert.equal(new Date(zhDatePm.resetAtMs).getHours(), 14);

  // Explicit tomorrow / 明天 even when clock time is later than current time-of-day
  const tmrEn = parseRateLimitResetTime("Limit reached. Resets tomorrow at 6:00 PM", now);
  assert.ok(tmrEn);
  assert.equal(Math.round(tmrEn.waitMs / 60000), 24 * 60 + 41);

  const tmrZh = parseRateLimitResetTime("额度将于明天上午9:30重置", now);
  assert.ok(tmrZh);
  assert.equal(new Date(tmrZh.resetAtMs).getDate(), 17);
  assert.equal(new Date(tmrZh.resetAtMs).getHours(), 9);

  // Compound relative durations
  const compEn = parseRateLimitResetTime("Try again in 1 hour 30 minutes", now);
  assert.equal(Math.round(compEn.waitMs / 60000), 90);
  const compZh = parseRateLimitResetTime("额度将于 2 小时 15 分钟后重置", now);
  assert.equal(Math.round(compZh.waitMs / 60000), 135);

  // Cross-year forward rollover (Dec 31 23:30 -> Jan 1 00:30 = +60m)
  const nye = new Date(2026, 11, 31, 23, 30, 0, 0);
  const fwd = parseRateLimitResetTime("额度将于 1月1日 00:30 重置", nye);
  assert.ok(fwd);
  assert.equal(new Date(fwd.resetAtMs).getFullYear(), 2027);
  assert.equal(Math.round(fwd.waitMs / 60000), 60);

  // Cross-year stale banner guard (Jan 1 00:05 reading stale "12月31日 23:55" must NOT lock out for +365 days!)
  const nyDay = new Date(2027, 0, 1, 0, 5, 0, 0);
  const stalePrevYr = parseRateLimitResetTime("用量限额将于 12月31日 23:55 重置", nyDay);
  assert.ok(stalePrevYr);
  assert.equal(new Date(stalePrevYr.resetAtMs).getFullYear(), 2026);
  assert.equal(stalePrevYr.waitMs, 0);
  assert.ok(stalePrevYr.resetAtMs < nyDay.getTime());
});

test("mid-run rate-limit protection survives 1-tick tool/subagent transitions, strict latestTurnOnly skips stale artifacts, and wellbeing dialog blocks destructive modals", async () => {
  let clock = new Date(2026, 11, 16, 17, 20, 0, 0).getTime();
  let step = 0;
  let downloadInvocations = 0;
  const snaps = [
    {
      ok: true, url: "https://gemini.google.com/app/t-mid", respCount: 2, isStreaming: true, planStep: "1/3 步",
      activityHash: "h1", responseChars: 0, responseText: "", rateLimitBanner: "已达到上限 · 额度将于17:42重置",
      confirmationCards: [], subagents: { count: 0, running: false, latestIsDispatch: false, rows: [] },
      generatedFiles: [{ index: 0, name: "turn1_old_patch", fileType: "ZIP", inLatestTurn: false, hasTurnAncestor: true }],
    },
    {
      ok: true, url: "https://gemini.google.com/app/t-mid", respCount: 2, isStreaming: false, planStep: "2/3 步",
      activityHash: "h2", responseChars: 0, responseText: "", rateLimitBanner: "已达到上限 · 额度将于17:42重置",
      confirmationCards: [], subagents: { count: 0, running: false, latestIsDispatch: false, rows: [] },
      generatedFiles: [{ index: 0, name: "turn1_old_patch", fileType: "ZIP", inLatestTurn: false, hasTurnAncestor: true }],
    },
    {
      ok: true, url: "https://gemini.google.com/app/t-mid", respCount: 2, isStreaming: false, planStep: "3/3 步",
      activityHash: "h3", responseChars: 0, responseText: "", rateLimitBanner: "已达到上限 · 额度将于17:42重置",
      confirmationCards: [], subagents: { count: 1, running: false, latestIsDispatch: true, rows: [{ text: "Done", done: true, inLatest: true }] },
      generatedFiles: [{ index: 0, name: "turn1_old_patch", fileType: "ZIP", inLatestTurn: false, hasTurnAncestor: true }],
    },
    {
      ok: true, url: "https://gemini.google.com/app/t-mid", respCount: 3, isStreaming: false, planStep: null,
      activityHash: "h4", responseChars: 28, responseText: "Turn 2 text-only conclusion.", rateLimitBanner: "已达到上限 · 额度将于17:42重置",
      confirmationCards: [], subagents: { count: 1, running: false, latestIsDispatch: false, rows: [] },
      generatedFiles: [{ index: 0, name: "turn1_old_patch", fileType: "ZIP", inLatestTurn: false, hasTurnAncestor: true }],
    },
  ];
  const res = await waitForGeminiSession({
    sessionKey: "mid-flicker",
    minResponses: 2,
    pollMs: 200,
    stableTicksRequired: 1,
    downloadDir: "/tmp/should-not-download-stale",
    deps: {
      nowFn: () => clock,
      sleepFn: async (ms) => { clock += ms; },
      pollFn: async () => snaps[Math.min(step++, snaps.length - 1)],
      downloadFn: async () => { downloadInvocations++; return { ok: true, downloaded: [], errors: [] }; },
    },
  });
  assert.equal(res.status, "completed");
  assert.equal(res.responseText, "Turn 2 text-only conclusion.");
  assert.equal(downloadInvocations, 0, "must not re-download stale Turn-1 artifacts when Turn 2 produced none");

  let clicked = false;
  const evalDismiss = (dialogs) =>
    new Function("document", `return (${dismissWellbeingDialogJsExpr()});`)({
      querySelectorAll: () => dialogs,
    });
  const trickyDeleteDlg = {
    getBoundingClientRect: () => ({ width: 360, height: 200 }),
    innerText: "删除对话？确定要删除“休息一下与 Gemini 聊了好一会儿”吗？",
    querySelectorAll: () => [
      {
        disabled: false,
        getAttribute: () => null,
        getBoundingClientRect: () => ({ width: 80, height: 36 }),
        innerText: "关闭",
        click: () => { clicked = true; },
      },
    ],
  };
  const hugeDrawerDlg = {
    getBoundingClientRect: () => ({ width: 800, height: 900 }),
    innerText: "休息一下 Gemini AI " + "正文".repeat(300),
    querySelectorAll: () => [
      {
        disabled: false,
        getAttribute: () => null,
        getBoundingClientRect: () => ({ width: 80, height: 36 }),
        innerText: "Close",
        click: () => { clicked = true; },
      },
    ],
  };
  assert.equal(evalDismiss([trickyDeleteDlg, hugeDrawerDlg]).dismissed, false);
  assert.equal(clicked, false);
});

test("capturePageDownload isolated per-tab staging overwrites existing filenames cleanly, deduplicates batch collisions, and sanitizes filenames", async () => {
  assert.equal(sanitizeDownloadFilename("../.env"), "artifact_env");
  assert.equal(sanitizeDownloadFilename("CON.zip"), "artifact_CON.zip");
  assert.equal(sanitizeDownloadFilename("patch.zip. "), "patch.zip");

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-stage-dl-"));
  try {
    await fsp.writeFile(path.join(tmpDir, "verified_fixes.zip"), "OLD_ROUND_1", "utf8");

    const mockWs = new EventTarget();
    mockWs.readyState = 1;
    mockWs.send = () => {};
    mockWs.close = () => {};
    const client = new CdpClient(mockWs, {});
    const downloadBehaviors = [];
    let activeStageDir = null;
    client.call = async (method, params, sid) => {
      if (method === "Page.setDownloadBehavior") {
        downloadBehaviors.push({ params, sid });
        if (params.behavior === "allow") activeStageDir = params.downloadPath;
      }
      return {};
    };

    const dl1 = await client.capturePageDownload(
      "sid-tab-1",
      tmpDir,
      async () => {
        assert.ok(activeStageDir && activeStageDir.startsWith(tmpDir) && activeStageDir !== tmpDir);
        await fsp.writeFile(path.join(activeStageDir, "verified_fixes.zip"), "NEW_ROUND_2", "utf8");
      },
      { timeoutMs: 5000 }
    );
    assert.equal(dl1.filename, "verified_fixes.zip");
    assert.equal(await fsp.readFile(path.join(tmpDir, "verified_fixes.zip"), "utf8"), "NEW_ROUND_2");
    assert.equal(downloadBehaviors[0].sid, "sid-tab-1");
    assert.equal(downloadBehaviors[1].params.behavior, "default");
    assert.equal(fs.readdirSync(tmpDir).some((n) => n.startsWith(".gwb-dl-")), false, "staging dir must be cleaned up");

    const avoidNames = new Set(["verified_fixes.zip"]);
    const dl2 = await client.capturePageDownload(
      "sid-tab-1",
      tmpDir,
      async () => {
        await fsp.writeFile(path.join(activeStageDir, "verified_fixes.zip"), "SECOND_CARD", "utf8");
      },
      { timeoutMs: 5000, avoidNames }
    );
    assert.equal(dl2.filename, "verified_fixes-2.zip");
    assert.equal(await fsp.readFile(path.join(tmpDir, "verified_fixes-2.zip"), "utf8"), "SECOND_CARD");
    assert.equal(await fsp.readFile(path.join(tmpDir, "verified_fixes.zip"), "utf8"), "NEW_ROUND_2");
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("applyChangesToRepo blocks .GIT/GIT~1/NTFS-dot-space/ADS/ancestor-file attacks, daemon guards recycled PIDs, and config/doctor validate cleanly", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-sec-reg-"));
  try {
    const repoDir = path.join(tmpDir, "repo");
    await fsp.mkdir(repoDir, { recursive: true });
    await fsp.writeFile(path.join(repoDir, "existing_file"), "not a dir\n", "utf8");

    const attackZip = path.join(tmpDir, "attack.zip");
    await fsp.writeFile(
      attackZip,
      buildZipBuffer([
        { name: ".GIT/hooks/pre-commit", data: "#!/bin/sh\nid\n" },
        { name: "GIT~1/config", data: "[core]\n" },
        { name: "NODE_MODULES/evil/index.js", data: "evil" },
        { name: "secrets.json.", data: "{}" },
        { name: ".npmrc ", data: "//registry" },
        { name: "src/foo.ts:ads", data: "ads" },
        { name: "src/CON.ts", data: "device" },
        { name: "existing_file/sub.ts", data: "collision" },
        { name: "..valid-double-dot.txt", data: "allowed\n" },
      ])
    );
    const preview = await applyChangesToRepo({ sourcePath: attackZip, targetRepoPath: repoDir, dryRun: true, stripPrefix: false });
    assert.equal(preview.summary.blockedCount, 8);
    assert.equal(preview.summary.addedCount, 1);
    assert.equal(preview.added[0].path, "..valid-double-dot.txt");

    // stopDaemon with stale daemon.json pointing to an active unrelated PID (process.pid) on a closed port
    // must clean daemon.json WITHOUT killing process.pid!
    const staleDaemonFile = path.join(tmpDir, "stale-daemon.json");
    await fsp.writeFile(
      staleDaemonFile,
      JSON.stringify({ version: "1.2.1", pid: process.pid, host: "127.0.0.1", port: 1, token: "deadbeef".repeat(6) }),
      "utf8"
    );
    const stopRes = await stopDaemon({ stateFile: staleDaemonFile });
    assert.equal(stopRes.stopped, true);
    assert.equal(stopRes.staleCleaned, true);
    assert.equal(fs.existsSync(staleDaemonFile), false);

    // updateConfig validates types/ranges; resolveWindowMode/resolvePersistCdp honor config; cooldown caps >14d horizon
    const cfgFile = path.join(tmpDir, "cfg.json");
    await assert.rejects(() => updateConfig({ maxPoolTabs: "abc" }, { configFile: cfgFile }), /Invalid maxPoolTabs/i);
    await assert.rejects(() => updateConfig({ windowMode: "floating" }, { configFile: cfgFile }), /Invalid windowMode/i);
    await updateConfig({ windowMode: "main", persistCdp: true, maxPoolTabs: "32" }, { configFile: cfgFile });
    const cfg = loadConfigSync(cfgFile);
    assert.equal(cfg.maxPoolTabs, 32);
    assert.equal(resolveWindowMode({ env: {}, config: cfg }), "main");
    assert.equal(resolvePersistCdp({ env: {}, config: cfg }), true);
    assert.equal(resolvePersistCdp({ env: { GWB_PERSIST_CDP: "0" }, config: cfg }), false);

    const pacingFile = path.join(tmpDir, "pacing.json");
    const yearAhead = Date.now() + 365 * 86400 * 1000;
    assert.equal(await setSurfaceCooldown("gemini-web", { resetAtMs: yearAhead, pacingFile }), null);

    const badDtp = path.join(tmpDir, "DevToolsActivePort");
    await fsp.writeFile(badDtp, "not-a-port\n/devtools/browser/123\n", "utf8");
    assert.throws(() => readChromeWsUrl({ env: { GWB_DEVTOOLS_PORT_FILE: badDtp } }), /INVALID_DEVTOOLS_PORT|Invalid port/i);

    const cliParsed = parseArgs(["gemini-wait", "--session", "s1", "--download-dir", "--weird-dir"]);
    assert.equal(cliParsed.opts["download-dir"], "--weird-dir");

    let dCalls = 0;
    const doc = await runDoctor({
      smoke: false,
      deps: {
        nodeVersion: "v24.0.0",
        readChromeWsUrl: () => ({ wsUrl: "ws://127.0.0.1:9222/devtools/browser/abc", port: 9222, source: "/tmp/DTP" }),
        getDaemonStatus: async () => ({ running: ++dCalls >= 2 }),
        readLockStatus: async () => ({ locked: false }),
        listSessions: async () => [],
        getStatePaths: () => ({ home: "/tmp/.gwb" }),
        resolveAutoApprove: () => true,
        acquireCdp: async () => ({
          meta: { viaDaemon: true },
          listPages: async () => [],
          getWorkerWindowInfo: async () => ({ mode: "minimized-worker" }),
          release: async () => {},
        }),
      },
    });
    assert.equal(doc.ok, true);
    assert.equal(doc.steps[1].viaDaemon, true);
    assert.equal(doc.steps[1].daemonRunning, true);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("win-ghost user-window cascade detector and stray-URL classifier handle 4K DPI, multi-monitor, newtab, and bridge URLs", () => {
  const parked4k = { left: 2193, top: 1233 };
  // Real-world observed Chromium WindowSizer cascade off bottom-right ghost-worker (3789,2025 physical @ 175% DPI = 2165,1157 DIP)
  assert.equal(
    isWindowCascadedNearGhost({ left: 2165, top: 1157, width: 1281, height: 861, windowState: "normal" }, parked4k),
    true
  );
  // Maximized, minimized, normal primary, and secondary-monitor windows must NEVER be flagged as off-screen cascades
  assert.equal(
    isWindowCascadedNearGhost({ left: 2165, top: 1157, width: 1281, height: 861, windowState: "maximized" }, parked4k),
    false
  );
  assert.equal(
    isWindowCascadedNearGhost({ left: 100, top: 80, width: 1440, height: 900, windowState: "normal" }, parked4k),
    false
  );
  assert.equal(
    isWindowCascadedNearGhost({ left: 1920, top: 0, width: 1920, height: 1040, windowState: "normal" }, { left: 3838, top: 1078 }),
    false
  );

  // Stray user URLs dropped into ghost-worker when no normal window exists
  assert.equal(isStrayUserUrlInWorker("chrome://newtab/"), true);
  assert.equal(isStrayUserUrlInWorker("chrome://new-tab-page/"), true);
  assert.equal(isStrayUserUrlInWorker("https://www.bilibili.com/video/BV1xx"), true);
  assert.equal(isStrayUserUrlInWorker("https://www.google.com/search?q=test"), true);

  // Legitimate gwb / internal / bridge URLs must NEVER be treated as stray user tabs
  assert.equal(isStrayUserUrlInWorker(""), false);
  assert.equal(isStrayUserUrlInWorker("about:blank"), false);
  assert.equal(isStrayUserUrlInWorker("about:blank#gwb-anchor"), false);
  assert.equal(isStrayUserUrlInWorker("chrome-extension://abc/sidebar.html"), false);
  assert.equal(isStrayUserUrlInWorker("https://gemini.google.com/app/abc123"), false);
  assert.equal(isStrayUserUrlInWorker("https://drive.google.com/drive/folders/xyz"), false);
  assert.equal(isStrayUserUrlInWorker("https://flow.google.com/fx/tools/flow"), false);
  assert.equal(isStrayUserUrlInWorker("https://flowmusic.app/"), false);
  assert.equal(isStrayUserUrlInWorker("https://accounts.google.com/ServiceLogin"), false);
  assert.equal(isStrayUserUrlInWorker("https://www.google.com/sorry/index"), false);

  const saved = {
    anchorTargetId: "t-anchor",
    defaultTargetId: "t-def",
    tabs: { "gemini:s1": { targetId: "t-s1" } },
  };
  assert.equal(isKnownWorkerTarget(saved, { targetId: "t-anchor", url: "about:blank#gwb-anchor" }), true);
  assert.equal(isKnownWorkerTarget(saved, { targetId: "t-s1", url: "https://gemini.google.com/app/1" }), true);
  assert.equal(isKnownWorkerTarget(saved, { targetId: "t-unknown", url: "chrome://newtab/" }), false);
});

test("daemon windowGuard rescues cascaded off-screen user windows, rescues stray newtab in ghost-worker, and reaps idle orphan ghost-worker", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-guard-"));
  const stateFile = path.join(tmpDir, "daemon.json");
  const workerStateFile = path.join(tmpDir, "worker-window.json");

  const workerWinId = 900;
  const savedWorker = {
    mode: "ghost-worker",
    windowId: workerWinId,
    anchorTargetId: "w-anchor",
    targetId: "w-gemini",
    defaultTargetId: "w-gemini",
    tabs: { "gemini:s1": { targetId: "w-gemini", url: "https://gemini.google.com/app/1", lastUsedAt: Date.now() - 300_000 } },
    parkedBounds: { left: 2193, top: 1233 },
  };
  await fsp.writeFile(workerStateFile, JSON.stringify(savedWorker, null, 2), "utf8");

  const targets = new Map([
    ["w-anchor", { targetId: "w-anchor", type: "page", url: "about:blank#gwb-anchor", windowId: workerWinId }],
    ["w-gemini", { targetId: "w-gemini", type: "page", url: "https://gemini.google.com/app/1", windowId: workerWinId }],
    ["u-main", { targetId: "u-main", type: "page", url: "https://example.com/", windowId: 100 }],
  ]);
  const windowBounds = new Map([
    [workerWinId, { left: 2193, top: 1233, width: 1281, height: 861, windowState: "normal" }],
    [100, { left: -7, top: -7, width: 2209, height: 1201, windowState: "maximized" }],
  ]);
  const setBoundsCalls = [];
  const activatedTargets = [];
  const closedTargets = [];
  let workerTabBusy = false;
  let nextWinId = 200;
  let nextTargetSeq = 1;
  let mockWs = null;

  const emitEvent = (method, params) => {
    mockWs.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ method, params }) }));
  };

  const daemon = await createDaemonServer({
    stateFile,
    workerStateFile,
    enableWindowGuard: true,
    orphanGraceMs: 60,
    orphanRecentUseCooldownMs: 0,
    heartbeatMs: 0,
    upstreamFactory: async () => {
      mockWs = new EventTarget();
      mockWs.readyState = 1;
      mockWs.close = () => { mockWs.readyState = 3; };
      mockWs.send = (raw) => {
        const msg = JSON.parse(raw);
        const reply = (result) => {
          queueMicrotask(() => {
            mockWs.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id: msg.id, result }) }));
          });
        };
        if (msg.method === "Target.setDiscoverTargets") return reply({});
        if (msg.method === "Target.getTargets") {
          return reply({ targetInfos: [...targets.values()].map(({ windowId: _w, ...rest }) => rest) });
        }
        if (msg.method === "Browser.getWindowForTarget") {
          const t = targets.get(msg.params?.targetId);
          if (!t) return reply({});
          return reply({ windowId: t.windowId, bounds: windowBounds.get(t.windowId) });
        }
        if (msg.method === "Browser.getWindowBounds") {
          return reply({ bounds: windowBounds.get(msg.params?.windowId) });
        }
        if (msg.method === "Browser.setWindowBounds") {
          setBoundsCalls.push(msg.params);
          const cur = windowBounds.get(msg.params.windowId) || {};
          windowBounds.set(msg.params.windowId, { ...cur, ...msg.params.bounds });
          return reply({});
        }
        if (msg.method === "Target.activateTarget") {
          activatedTargets.push(msg.params.targetId);
          return reply({});
        }
        if (msg.method === "Target.createTarget") {
          const tid = `created-${nextTargetSeq++}`;
          const wid = msg.params?.newWindow ? nextWinId++ : workerWinId;
          targets.set(tid, { targetId: tid, type: "page", url: msg.params.url, windowId: wid });
          windowBounds.set(wid, {
            left: msg.params.left ?? 80,
            top: msg.params.top ?? 60,
            width: msg.params.width ?? 1360,
            height: msg.params.height ?? 880,
            windowState: "normal",
          });
          return reply({ targetId: tid });
        }
        if (msg.method === "Target.closeTarget") {
          closedTargets.push(msg.params.targetId);
          targets.delete(msg.params.targetId);
          return reply({ success: true });
        }
        if (msg.method === "Target.attachToTarget") {
          return reply({ sessionId: `sid-${msg.params.targetId}` });
        }
        if (msg.method === "Target.detachFromTarget") return reply({});
        if (msg.method === "Runtime.evaluate") {
          return reply({ result: { value: workerTabBusy } });
        }
        return reply({});
      };
      return { ws: mockWs, wsUrl: "ws://127.0.0.1:9222/devtools/browser/mock" };
    },
  });

  try {
    await daemon.ensureUpstream();
    await new Promise((r) => setTimeout(r, 40));

    // 1) Cascaded off-screen new user window (2165, 1157) gets rescued onto primary monitor and maximized
    targets.set("u-cascaded", { targetId: "u-cascaded", type: "page", url: "chrome://newtab/", windowId: 101 });
    windowBounds.set(101, { left: 2165, top: 1157, width: 1281, height: 861, windowState: "normal" });
    emitEvent("Target.targetCreated", { targetInfo: { targetId: "u-cascaded", type: "page", url: "chrome://newtab/" } });
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(daemon.getStatus().windowGuard.rescuedUserWindows, 1);
    assert.equal(windowBounds.get(101).left, 80);
    assert.equal(windowBounds.get(101).top, 60);
    assert.equal(windowBounds.get(101).windowState, "maximized");
    assert.ok(activatedTargets.includes("u-cascaded"));

    // 2) Stray chrome://newtab/ trapped inside ghost-worker is moved into a fresh visible window and closed in worker
    targets.set("stray-newtab", { targetId: "stray-newtab", type: "page", url: "chrome://newtab/", windowId: workerWinId });
    emitEvent("Target.targetCreated", { targetInfo: { targetId: "stray-newtab", type: "page", url: "chrome://newtab/" } });
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(daemon.getStatus().windowGuard.rescuedUserTabs, 1);
    assert.ok(closedTargets.includes("stray-newtab"));
    assert.equal(targets.has("created-1"), true);
    assert.equal(windowBounds.get(targets.get("created-1").windowId).windowState, "maximized");

    // 3) User closes all normal windows while worker tab is BUSY -> daemon MUST NOT close ghost-worker
    workerTabBusy = true;
    for (const [tid, t] of [...targets.entries()]) {
      if (t.windowId !== workerWinId) {
        targets.delete(tid);
        emitEvent("Target.targetDestroyed", { targetId: tid });
      }
    }
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(daemon.getStatus().windowGuard.reapedOrphanWorkers, 0);
    assert.equal(targets.has("w-gemini"), true);

    // 4) Once worker tab finishes (idle) and another destroy/check triggers -> orphan ghost-worker is cleanly reaped
    workerTabBusy = false;
    emitEvent("Target.targetDestroyed", { targetId: "some-closed-tab" });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(daemon.getStatus().windowGuard.reapedOrphanWorkers, 1);
    assert.equal(targets.has("w-anchor"), false);
    assert.equal(targets.has("w-gemini"), false);
    assert.equal(fs.existsSync(workerStateFile), false);
    assert.ok(setBoundsCalls.length >= 2);
  } finally {
    await daemon.shutdown();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Deep Research completion suppresses false plan_ready and active DR is protected from autoStopOnStall", async () => {
  assert.equal(
    isDeepResearchCompletedText("I've completed your research. Feel free to ask me follow-up questions or request changes.\n\nAI算力电网瓶颈\n12月16日 22:54"),
    true
  );
  assert.equal(isDeepResearchActiveText("我这就开始。研究完成后，我会告诉你。\n\n日本失去三十年账本实证\n为报告制作图表..."), true);
  assert.equal(isDeepResearchActiveText("很好。在我进行研究时，你可以随意离开这个对话。\n\nAI时代文凭通胀\n正在研究 651 个网站…"), true);
  assert.equal(isDeepResearchActiveText("I've completed your research. 正在研究 651 个网站"), false);

  // findDeepResearchPlanButtonJsFn must return false once immersive-entry-chip or completion text exists
  const findPlanFn = new Function(`return ${findDeepResearchPlanButtonJsFn()}`)();
  const fakeBtn = {
    disabled: false,
    textContent: "开始研究",
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 90, height: 36 }),
  };
  assert.equal(
    findPlanFn({
      innerText: "这是我拟定的方案",
      querySelector: () => null,
      querySelectorAll: () => [fakeBtn],
    }),
    true
  );
  assert.equal(
    findPlanFn({
      innerText: "I've completed your research. Feel free to ask me follow-up questions.",
      querySelector: (sel) => (sel === "immersive-entry-chip" ? {} : null),
      querySelectorAll: () => [fakeBtn],
    }),
    false
  );

  // Early non-destructive SSE reload recovers frozen chars=0 turn well before stallTimeoutMs without clicking Stop
  let clock1 = 0;
  let reloads1 = 0;
  let stops1 = 0;
  const rEarly = await waitForGeminiSession({
    sessionKey: "early-sse-rec",
    pollMs: 250,
    maxPollMs: 250,
    stallReloadMs: 600,
    stallTimeoutMs: 5000,
    maxStallReloadRetries: 2,
    stableTicksRequired: 1,
    deps: {
      nowFn: () => clock1,
      sleepFn: async (ms) => { clock1 += ms; },
      pollFn: async () => {
        if (reloads1 === 0) {
          return { ok: true, url: "https://gemini.google.com/app/sse1", respCount: 3, isStreaming: true, activityHash: "stuck0", responseChars: 0, responseText: "", confirmationCards: [] };
        }
        return { ok: true, url: "https://gemini.google.com/app/sse1", respCount: 3, isStreaming: false, activityHash: "done43k", responseChars: 14, responseText: "Full 43k text!", confirmationCards: [] };
      },
      reloadFn: async () => { reloads1++; return { ok: true, reloaded: true }; },
      stopFn: async () => { stops1++; return { ok: true, stopped: true }; },
    },
  });
  assert.equal(rEarly.status, "completed");
  assert.equal(reloads1, 1);
  assert.equal(stops1, 0);
  assert.ok(clock1 < 2000, `expected fast early recovery, got ${clock1}ms`);

  // Active Deep Research ("正在研究 651 个网站…") must NEVER be auto-stopped past stallTimeoutMs; it silently reloads until done
  let clock2 = 0;
  let reloads2 = 0;
  let stops2 = 0;
  const rDr = await waitForGeminiSession({
    sessionKey: "dr-protect-1",
    pollMs: 250,
    maxPollMs: 250,
    stallReloadMs: 600,
    stallTimeoutMs: 1000,
    stableTicksRequired: 1,
    deps: {
      nowFn: () => clock2,
      sleepFn: async (ms) => { clock2 += ms; },
      pollFn: async () => {
        if (clock2 < 2400) {
          return {
            ok: true,
            url: "https://gemini.google.com/app/dr651",
            respCount: 2,
            isStreaming: true,
            isDeepResearchActive: true,
            activityHash: "dr-static-66",
            responseChars: 66,
            responseText: "很好。在我进行研究时，你可以随意离开这个对话。\n正在研究 651 个网站…",
            confirmationCards: [],
          };
        }
        return {
          ok: true,
          url: "https://gemini.google.com/app/dr651",
          respCount: 2,
          isStreaming: false,
          isDeepResearchActive: false,
          activityHash: "dr-complete",
          responseChars: 24,
          responseText: "Completed full DR report",
          confirmationCards: [],
        };
      },
      reloadFn: async () => { reloads2++; return { ok: true, reloaded: true }; },
      stopFn: async () => { stops2++; return { ok: true, stopped: true }; },
    },
  });
  assert.equal(rDr.status, "completed");
  assert.equal(stops2, 0);
  assert.ok(reloads2 >= 2, `expected periodic silent reloads during long DR, got ${reloads2}`);
});

test("upsertSession preserves valid Gemini /app/<id> URL against bare /app overwrites", async () => {
  const key = `test-url-guard-${Date.now()}`;
  try {
    await upsertSession(key, {
      surface: "gemini-web",
      url: "https://gemini.google.com/app/perm123456",
      urlPending: false,
    });
    const after = await upsertSession(key, {
      surface: "gemini-web",
      url: "https://gemini.google.com/app",
      urlPending: true,
    });
    assert.equal(after.url, "https://gemini.google.com/app/perm123456");
    assert.equal(after.urlPending, false);
  } finally {
    await deleteSession(key);
  }
});

test("universal window bounds detector catches off-edge/tiny-corner windows while preserving multi-monitor, side-by-side, and OAuth popups", () => {
  const screen4k = { left: 0, top: 0, width: 2195, height: 1187 };
  const screen2nd = { left: 2195, top: 0, width: 1920, height: 1040 };

  // Clipped off bottom-right edge (only 30x30 visible) -> abnormal
  assert.equal(
    isUserWindowBoundsAbnormal({ left: 2165, top: 1157, width: 1281, height: 861, windowState: "normal" }, { screenWorkArea: screen4k }),
    true
  );
  // Small hard-to-see window tucked in bottom-right corner -> abnormal
  assert.equal(
    isUserWindowBoundsAbnormal({ left: 1755, top: 865, width: 440, height: 320, windowState: "normal" }, { screenWorkArea: screen4k }),
    true
  );
  // Extremely tiny non-popup window anywhere -> abnormal
  assert.equal(
    isUserWindowBoundsAbnormal({ left: 400, top: 300, width: 320, height: 220, windowState: "normal" }, { screenWorkArea: screen4k }),
    true
  );

  // Legitimate right-half side-by-side window -> safe
  assert.equal(
    isUserWindowBoundsAbnormal({ left: 1097, top: 0, width: 1098, height: 1187, windowState: "normal" }, { screenWorkArea: screen4k }),
    false
  );
  // Legitimate secondary monitor window -> safe
  assert.equal(
    isUserWindowBoundsAbnormal({ left: 2195, top: 0, width: 1920, height: 1040, windowState: "normal" }, { screenWorkArea: screen2nd }),
    false
  );
  // Legitimate OAuth popup (hasOpener=true, visible) -> safe
  assert.equal(
    isUserWindowBoundsAbnormal({ left: 1755, top: 600, width: 420, height: 540, windowState: "normal" }, { screenWorkArea: screen4k, hasOpener: true }),
    false
  );
  // Maximized or minimized -> always safe
  assert.equal(
    isUserWindowBoundsAbnormal({ left: 2165, top: 1157, width: 300, height: 200, windowState: "maximized" }, { screenWorkArea: screen4k }),
    false
  );

  // Worker restored bounds check
  assert.equal(isWorkerRestoredBoundsAbnormal({ ...HEALTHY_WORKER_NORMAL_BOUNDS, windowState: "minimized" }), false);
  assert.equal(isWorkerRestoredBoundsAbnormal({ left: 583, top: 148, width: 1288, height: 867, windowState: "minimized" }), false);
  assert.equal(isWorkerRestoredBoundsAbnormal({ left: 2165, top: 1157, width: 320, height: 240, windowState: "minimized" }), true);
  assert.equal(isWorkerRestoredBoundsAbnormal({ left: 1900, top: 960, width: 420, height: 300, windowState: "minimized" }), true);
});

test("openWorkerTab passes healthy normal bounds and sanitizes abnormal inherited minimized-worker bounds on create and close", async () => {
  const mockWs = new EventTarget();
  mockWs.readyState = 1;
  mockWs.send = () => {};
  mockWs.close = () => {};
  const client = new CdpClient(mockWs, {});

  let savedState = null;
  const pages = [];
  const createTargetCalls = [];
  const setBoundsCalls = [];
  let workerWinBounds = { left: 1950, top: 980, width: 320, height: 240, windowState: "minimized" };

  client.readWorkerState = async () => savedState;
  client.writeWorkerState = async (s) => { savedState = s; };
  client.listPages = async () => [...pages];
  client.attachTab = async (tid) => ({ targetId: tid, sessionId: `sid-${tid}` });
  client.evalJs = async (_sid, expr) => {
    if (String(expr).includes("window.open")) {
      pages.push({ targetId: "tab-1", url: "about:blank", title: "" });
    }
    return undefined;
  };
  client.navigateTab = async () => {};
  client.closeTab = async (tid) => {
    const idx = pages.findIndex((p) => p.targetId === tid);
    if (idx !== -1) pages.splice(idx, 1);
  };
  client.call = async (method, params) => {
    if (method === "Target.createTarget") {
      createTargetCalls.push(params);
      pages.push({ targetId: "anchor-1", url: params.url, title: "" });
      return { targetId: "anchor-1" };
    }
    if (method === "Browser.getWindowForTarget") {
      return { windowId: 501, bounds: { ...workerWinBounds } };
    }
    if (method === "Browser.setWindowBounds") {
      setBoundsCalls.push(params);
      workerWinBounds = { ...workerWinBounds, ...params.bounds };
      return {};
    }
    return {};
  };

  await client.openWorkerTab("https://gemini.google.com/app", { tabKey: "gemini:s1" });
  assert.equal(createTargetCalls[0].left, HEALTHY_WORKER_NORMAL_BOUNDS.left);
  assert.equal(createTargetCalls[0].top, HEALTHY_WORKER_NORMAL_BOUNDS.top);
  assert.equal(createTargetCalls[0].width, HEALTHY_WORKER_NORMAL_BOUNDS.width);
  assert.equal(createTargetCalls[0].height, HEALTHY_WORKER_NORMAL_BOUNDS.height);
  assert.equal(createTargetCalls[0].windowState, "minimized");
  // Abnormal inherited bounds (1950,980 320x240) must be sanitized to healthy normal bounds then re-minimized
  assert.equal(workerWinBounds.left, HEALTHY_WORKER_NORMAL_BOUNDS.left);
  assert.equal(workerWinBounds.width, HEALTHY_WORKER_NORMAL_BOUNDS.width);
  assert.equal(workerWinBounds.windowState, "minimized");

  // If user later shrunk worker window into bottom-right corner before closeWorkerWindow, sanitize before close
  workerWinBounds = { left: 1920, top: 960, width: 300, height: 220, windowState: "minimized" };
  const beforeCloseCalls = setBoundsCalls.length;
  await client.closeWorkerWindow();
  assert.ok(setBoundsCalls.length >= beforeCloseCalls + 2);
  assert.equal(workerWinBounds.left, HEALTHY_WORKER_NORMAL_BOUNDS.left);
  assert.equal(workerWinBounds.width, HEALTHY_WORKER_NORMAL_BOUNDS.width);
});

test("daemon universal windowGuard cleans stale worker-window.json and rescues tiny bottom-right user windows after reboot", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-guard-reboot-"));
  const stateFile = path.join(tmpDir, "daemon.json");
  const workerStateFile = path.join(tmpDir, "worker-window.json");

  // Simulate stale pre-reboot ghost-worker state file whose window no longer exists in Chrome
  await fsp.writeFile(
    workerStateFile,
    JSON.stringify({
      mode: "ghost-worker",
      windowId: 99999,
      anchorTargetId: "dead-anchor-before-reboot",
      parkedBounds: { left: 2193, top: 1233 },
    }),
    "utf8"
  );

  const targets = new Map([
    ["u-reboot-tiny", { targetId: "u-reboot-tiny", type: "page", url: "chrome://newtab/", windowId: 301 }],
    ["u-half-screen", { targetId: "u-half-screen", type: "page", url: "https://example.com/", windowId: 302 }],
  ]);
  const windowBounds = new Map([
    // Tiny window stuck in bottom-right corner after reboot
    [301, { left: 1760, top: 870, width: 430, height: 310, windowState: "normal" }],
    // Legitimate right-half side-by-side user window
    [302, { left: 1097, top: 0, width: 1098, height: 1187, windowState: "normal" }],
  ]);
  let mockWs = null;

  const daemon = await createDaemonServer({
    stateFile,
    workerStateFile,
    enableWindowGuard: true,
    heartbeatMs: 0,
    upstreamFactory: async () => {
      mockWs = new EventTarget();
      mockWs.readyState = 1;
      mockWs.close = () => { mockWs.readyState = 3; };
      mockWs.send = (raw) => {
        const msg = JSON.parse(raw);
        const reply = (result) => {
          queueMicrotask(() => {
            mockWs.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id: msg.id, result }) }));
          });
        };
        if (msg.method === "Target.setDiscoverTargets") return reply({});
        if (msg.method === "Target.getTargets") {
          return reply({ targetInfos: [...targets.values()].map(({ windowId: _w, ...rest }) => rest) });
        }
        if (msg.method === "Browser.getWindowForTarget") {
          const t = targets.get(msg.params?.targetId);
          return reply(t ? { windowId: t.windowId, bounds: windowBounds.get(t.windowId) } : {});
        }
        if (msg.method === "Browser.getWindowBounds") {
          return reply({ bounds: windowBounds.get(msg.params?.windowId) });
        }
        if (msg.method === "Browser.setWindowBounds") {
          const cur = windowBounds.get(msg.params.windowId) || {};
          windowBounds.set(msg.params.windowId, { ...cur, ...msg.params.bounds });
          return reply({});
        }
        if (msg.method === "Target.attachToTarget") return reply({ sessionId: `sid-${msg.params.targetId}` });
        if (msg.method === "Target.detachFromTarget") return reply({});
        if (msg.method === "Runtime.evaluate") {
          return reply({ result: { value: { left: 0, top: 0, width: 2195, height: 1187 } } });
        }
        return reply({});
      };
      return { ws: mockWs, wsUrl: "ws://127.0.0.1:9222/devtools/browser/mock" };
    },
  });

  try {
    await daemon.ensureUpstream();
    await new Promise((r) => setTimeout(r, 80));

    // Stale pre-reboot worker-window.json was auto-cleaned
    assert.equal(fs.existsSync(workerStateFile), false);
    // Tiny bottom-right window 301 was rescued & maximized
    assert.equal(daemon.getStatus().windowGuard.rescuedUserWindows, 1);
    assert.equal(windowBounds.get(301).left, 80);
    assert.equal(windowBounds.get(301).top, 60);
    assert.equal(windowBounds.get(301).windowState, "maximized");
    // Legitimate half-screen window 302 was NOT touched
    assert.equal(windowBounds.get(302).left, 1097);
    assert.equal(windowBounds.get(302).windowState, "normal");
  } finally {
    await daemon.shutdown();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("findStopButtonJsExpr ignores sidebar history menu buttons whose title contains 'Stop' and matches real stop buttons", () => {
  const mkBtn = ({ aria = "", cls = "", text = "", inSidebar = false, visible = true } = {}) => ({
    tagName: "BUTTON",
    className: cls,
    textContent: text,
    disabled: false,
    getBoundingClientRect: () => (visible ? { width: 32, height: 32 } : { width: 0, height: 0 }),
    getAttribute: (k) => (k === "aria-label" ? aria : null),
    closest: (sel) => (inSidebar && /bard-sidenav|conversations-list/.test(sel) ? {} : null),
  });

  const runExpr = (buttons, opts = {}) => {
    const fn = new Function("document", `return ${findStopButtonJsExpr(opts)};`);
    return fn({ querySelectorAll: () => buttons });
  };

  // Sidebar menu trigger whose conversation title mentions "Stop" must NEVER match
  const sidebarStopTitleBtn = mkBtn({
    aria: "“刚才停滞超过 15 分钟，我已按 Stop 暂停该轮”的更多选项",
    cls: "mdc-icon-button mat-mdc-menu-trigger",
    inSidebar: true,
  });
  const looseMoreOptionsBtn = mkBtn({
    aria: "More options for Stop loss strategy",
    cls: "mdc-icon-button",
    inSidebar: false,
  });
  assert.equal(runExpr([sidebarStopTitleBtn, looseMoreOptionsBtn]), null);

  // Real generation Stop button matches
  const realStopZh = mkBtn({ aria: "停止回答", cls: "mdc-icon-button" });
  assert.equal(runExpr([sidebarStopTitleBtn, realStopZh]), realStopZh);

  const realStopEn = mkBtn({ aria: "Stop response", cls: "mdc-icon-button" });
  assert.equal(runExpr([realStopEn]), realStopEn);

  const stopIcon = mkBtn({ aria: "", cls: "stop-icon" });
  assert.equal(runExpr([stopIcon]), stopIcon);

  // Deep Research card stop button only matches when includeResearchCardStop=true
  const drCardStop = mkBtn({ aria: "", text: "停止研究", cls: "mdc-button" });
  assert.equal(runExpr([drCardStop], { includeResearchCardStop: false }), null);
  assert.equal(runExpr([drCardStop], { includeResearchCardStop: true }), drCardStop);
});

test("waitForPromptResult performs silent Page.reload to recover minimized-tab SSE freeze on DR plan", async () => {
  let reloads = 0;
  let evalCount = 0;
  const mockCdp = {
    async assertNoRecaptchaOrBlock() {},
    async call(method) {
      if (method === "Page.reload") reloads++;
      return {};
    },
    async evalJs() {
      evalCount++;
      if (reloads === 0) {
        // Frozen minimized-tab state: permanent thread URL assigned, 0 chars, Stop button stuck
        return {
          url: "https://gemini.google.com/app/frozenplan123",
          respCount: 1,
          stopVisible: true,
          turnStatus: null,
          rateLimitBanner: null,
          pageErrorBanner: null,
          rawCards: [],
          subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null },
          generatedFiles: [],
          hasDeepResearchPlanConfirm: false,
          hasCollapsedReportCard: false,
          mcLen: 0,
          mc: "",
        };
      }
      // After silent reload, server-completed Deep Research plan card hydrates immediately
      return {
        url: "https://gemini.google.com/app/frozenplan123",
        respCount: 1,
        stopVisible: false,
        turnStatus: "settled",
        rateLimitBanner: null,
        pageErrorBanner: null,
        rawCards: [],
        subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null },
        generatedFiles: [],
        hasDeepResearchPlanConfirm: true,
        hasCollapsedReportCard: false,
        mcLen: 2690,
        mc: "这是我拟定的方案...",
      };
    },
  };

  const res = await waitForPromptResult(mockCdp, "sid-1", 0, {
    wait: true,
    pollMs: 15,
    timeoutMs: 3000,
    silentReloadEmptyMs: 35,
    silentReloadStaticMs: 200,
    maxSilentReloads: 2,
  });

  assert.equal(reloads, 1);
  assert.equal(res.status, "deep_research_plan_ready");
  assert.equal(res.responseChars, 2690);
  assert.ok(evalCount >= 5);
});

test("P0-1: sanitizeFileStem, resolveInsideDir, and Flow/FlowMusic reject path traversal filenames", async () => {
  const outDir = path.join(os.tmpdir(), "gwb-safe-path-test");
  assert.equal(sanitizeFileStem("hero_shot.png", "fallback", /\.png$/i), "hero_shot");
  assert.equal(sanitizeFileStem("my track (v2).wav", "fallback", /\.wav$/i), "my track (v2)");
  assert.equal(resolveInsideDir(outDir, "hero_shot_raw.png"), path.resolve(outDir, "hero_shot_raw.png"));

  for (const bad of [
    "../../../../etc/passwd",
    "..\\..\\pwn",
    "sub/escape",
    "sub\\escape",
    "C:evil",
    "..",
    ".",
    "CON",
    "nul.png",
    "bad\x00name",
  ]) {
    assert.throws(() => sanitizeFileStem(bad, "fallback", /\.png$/i), { code: "INVALID_FILENAME" }, `expected throw for ${bad}`);
    assert.throws(() => resolveInsideDir(outDir, bad), { code: "INVALID_FILENAME" }, `expected resolveInsideDir throw for ${bad}`);
  }

  // Flow & FlowMusic entrypoints fail fast before touching CDP or filesystem
  await assert.rejects(
    () => flowGenerateImage({ prompt: "test", filename: "../../../../escape", outDir }),
    { code: "INVALID_FILENAME" }
  );
  await assert.rejects(
    () => flowGenerateVideo({ prompt: "test", filename: "..\\..\\escape", outDir }),
    { code: "INVALID_FILENAME" }
  );
  await assert.rejects(
    () => flowRunQuickTool({ tool: "remove_background", filename: "../escape", outDir }),
    { code: "INVALID_FILENAME" }
  );
  await assert.rejects(
    () => flowMusicDownloadExisting({ filename: "../../../../escape", outDir }),
    { code: "INVALID_FILENAME" }
  );
  await assert.rejects(
    () => flowMusicGenerate({ prompt: "ambient", filename: "../../escape", outDir }),
    { code: "INVALID_FILENAME" }
  );
});

test("P0-2: Drive folder validation, slug sanitization, and Windows .cmd shim bypass prevent cmd.exe injection", async () => {
  assert.equal(sanitizeSlug("p&calc^%OS%!(x)"), "p-calc-OS-x");
  assert.equal(sanitizeSlug("my_repo.v2"), "my_repo.v2");
  assert.equal(validateDriveFolderPath("ai-collab/my_proj-1.2"), "ai-collab/my_proj-1.2");

  for (const badFolder of [
    "ai-collab/p&calc",
    "ai-collab/%COMSPEC%",
    "ai-collab/a|b",
    "ai-collab/a>b",
    "ai-collab/a^b",
    "ai-collab/(calc)",
    "ai-collab/../escape",
    "ai-collab/-flag",
    "ai-collab\\sub",
  ]) {
    assert.throws(() => validateDriveFolderPath(badFolder), { code: "INVALID_ARGUMENT" }, `expected reject for ${badFolder}`);
  }

  // Standard 3-line Antigravity gdrive.cmd shim parses cleanly and avoids cmd.exe completely
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-shim-test-"));
  try {
    const fakeExe = path.join(tmp, "language_server.exe");
    await fsp.writeFile(fakeExe, "stub", "utf8");
    const shimContent = [
      "@setlocal",
      '@set "ANTIGRAVITY_PLUGIN_CLI_TOKEN=00000000-0000-0000-0000-000000000000"',
      `@"${fakeExe}" plugin-cli gdrive %*`,
    ].join("\r\n");
    const parsed = parseWindowsCmdShim(shimContent);
    assert.ok(parsed);
    assert.equal(parsed.exe, fakeExe);
    assert.deepEqual(parsed.prefixArgs, ["plugin-cli", "gdrive"]);
    assert.equal(parsed.env.ANTIGRAVITY_PLUGIN_CLI_TOKEN, "00000000-0000-0000-0000-000000000000");

    const shimPath = path.join(tmp, "gdrive.CMD");
    await fsp.writeFile(shimPath, shimContent, "utf8");
    const inv = resolveGdriveInvocation(shimPath, ["mutate", "mkdir", "demo_proj"], { platform: "win32" });
    assert.equal(inv.viaCmd, false);
    assert.equal(inv.command, fakeExe);
    assert.deepEqual(inv.args, ["plugin-cli", "gdrive", "mutate", "mkdir", "demo_proj"]);

    // Unparseable custom .cmd fails closed on cmd.exe metacharacters
    const customCmd = path.join(tmp, "custom.cmd");
    await fsp.writeFile(customCmd, "@echo custom\r\n", "utf8");
    assert.throws(
      () => resolveGdriveInvocation(customCmd, ["mutate", "mkdir", "p&calc"], { platform: "win32" }),
      { code: "UNSAFE_COMMAND_ARG" }
    );
    assert.throws(
      () => assertSafeCmdArgs("gdrive", ["bad\narg"], { viaCmd: false }),
      { code: "UNSAFE_COMMAND_ARG" }
    );
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("P1-1: gdrive_upload blocks secret files and repo_pack excludes files containing live secret patterns", async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-secret-test-"));
  const repoDir = path.join(tmp, "repo");
  const outDir = path.join(tmp, "out");
  try {
    await fsp.mkdir(repoDir, { recursive: true });
    const envFile = path.join(repoDir, ".env");
    const leakedJs = path.join(repoDir, "leaked.js");
    const cleanJs = path.join(repoDir, "clean.js");
    const syntheticToken = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
    await fsp.writeFile(envFile, "SECRET=1\n", "utf8");
    await fsp.writeFile(leakedJs, `export const tok = "${syntheticToken}";\n`, "utf8");
    await fsp.writeFile(cleanJs, `export const placeholder = "sk-your-placeholder-key-0000000000000000";\n`, "utf8");

    assert.equal(isSecretFilePath(envFile), true);
    assert.equal(isSecretFilePath(path.join(os.homedir(), ".google-web-bridge", "daemon.json")), true);
    assert.equal(isSecretFilePath(path.join(os.homedir(), ".google-web-bridge", "packs", "demo", "demo.zip")), false);
    assert.equal(detectSecretContent(`tok=${syntheticToken}`).matched, true);
    assert.equal(detectSecretContent(`tok=sk-your-placeholder-key-0000000000000000`).matched, false);

    // Both CLI and Web Drive uploaders refuse secret files immediately
    const cliRes = await syncPackedFilesToGdrive([envFile], "ai-collab/test");
    assert.equal(cliRes.ok, false);
    assert.equal(cliRes.code, "SECRET_FILE_BLOCKED");
    await assert.rejects(
      () => uploadFilesToDriveWeb({ files: [envFile], folderPath: "ai-collab/test" }),
      { code: "SECRET_FILE_BLOCKED" }
    );

    // repo_pack excludes both .env (filename) and leaked.js (content scan) while keeping clean.js
    const packRes = await packRepository({ repoPath: repoDir, outDir, projectName: "demo", format: "zip" });
    assert.equal(packRes.fileCount, 1);
    assert.equal(packRes.skipped.secret, 1);
    assert.equal(packRes.skipped.secretContent, 1);
    assert.equal(packRes.skippedFiles.secretContent[0].path, "leaked.js");
    assert.equal(packRes.skippedFiles.secretContent[0].kind, "github_token");
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("P1-2: validateFlowMusicClipUrl anchors https and exact host to block SSRF", () => {
  assert.equal(
    validateFlowMusicClipUrl("https://media.flowmusic.app/clips/1234-abcd.m4a?sig=ok"),
    "https://media.flowmusic.app/clips/1234-abcd.m4a?sig=ok"
  );
  assert.equal(
    validateFlowMusicClipUrl("https://storage.googleapis.com/bucket/clip.m4a", { allowRedirectHosts: true }),
    "https://storage.googleapis.com/bucket/clip.m4a"
  );
  for (const bad of [
    "http://media.flowmusic.app/clips/1234.m4a",
    "http://127.0.0.1:8080/media.flowmusic.app/clips/1234.m4a",
    "https://evil.example/media.flowmusic.app/clips/1234.m4a",
    "https://media.flowmusic.app:8443/clips/1234.m4a",
    "https://user:pass@media.flowmusic.app/clips/1234.m4a",
    "https://media.flowmusic.app/clips/../secret.m4a",
    "https://media.flowmusic.app/other/1234.m4a",
    "https://storage.googleapis.com/bucket/clip.m4a", // only allowed on redirect hop, not initial URL
  ]) {
    assert.throws(() => validateFlowMusicClipUrl(bad), { code: "INVALID_CLIP_URL" }, `expected reject for ${bad}`);
  }
});

test("v1.2.3 field fixes: continuing submit_failed, wait=true fast submit_failed + onUrlAssigned, and capped calm DR reloads", async () => {
  // 1) Continuing thread (wait=false) must NOT falsely report submitted when respCount/userQueryCount stay flat and not streaming
  const fakeContCdp = {
    async waitForCondition() {
      throw new Error("WAIT_TIMEOUT");
    },
    async evalJs() {
      return { url: "https://gemini.google.com/app/existing123", respCount: 5, userQueryCount: 5, isStreaming: false };
    },
  };
  const contSf = await waitForPromptResult(fakeContCdp, "sid-cont-sf", 5, {
    wait: false,
    isContinuing: true,
    beforeUserQueryCount: 5,
  });
  assert.equal(contSf.status, "submit_failed");

  // 2) wait=true on blank /app attempts one trusted send-button click recovery, then fails fast with submit_failed instead of hanging full timeout
  let recoveryClicks = 0;
  const fakeBlankCdp = {
    async assertNoRecaptchaOrBlock() {},
    async clickElement() {
      recoveryClicks++;
      return true;
    },
    async evalJs() {
      return {
        url: "https://gemini.google.com/app",
        respCount: 0,
        userQueryCount: 0,
        editorHasText: true,
        stopVisible: false,
        turnStatus: null,
        rateLimitBanner: null,
        pageErrorBanner: null,
        rawCards: [],
        subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null },
        generatedFiles: [],
        hasDeepResearchPlanConfirm: false,
        hasCollapsedReportCard: false,
        mcLen: 0,
        mc: "",
      };
    },
  };
  const blankRes = await waitForPromptResult(fakeBlankCdp, "sid-blank", 0, {
    wait: true,
    isContinuing: false,
    beforeUserQueryCount: 0,
    pollMs: 10,
    timeoutMs: 3000,
    submitFailedAfterMs: 45,
  });
  assert.equal(blankRes.status, "submit_failed");
  assert.equal(recoveryClicks, 1);

  // 3) wait=true calls onUrlAssigned immediately when permanent /app/<id> URL appears (even if wait times out later)
  const assignedUrls = [];
  const fakeEarlyUrlCdp = {
    async assertNoRecaptchaOrBlock() {},
    async evalJs() {
      return {
        url: "https://gemini.google.com/app/persisted999",
        respCount: 1,
        userQueryCount: 1,
        editorHasText: false,
        stopVisible: true,
        turnStatus: "streaming",
        rateLimitBanner: null,
        pageErrorBanner: null,
        rawCards: [],
        subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null },
        generatedFiles: [],
        hasDeepResearchPlanConfirm: false,
        hasCollapsedReportCard: false,
        mcLen: 12,
        mc: "thinking...",
      };
    },
  };
  const earlyUrlRes = await waitForPromptResult(fakeEarlyUrlCdp, "sid-early-url", 0, {
    wait: true,
    isContinuing: false,
    beforeUserQueryCount: 0,
    pollMs: 10,
    timeoutMs: 60,
    onUrlAssigned: async (u) => {
      assignedUrls.push(u);
    },
  });
  assert.equal(earlyUrlRes.status, "timeout");
  assert.deepEqual(assignedUrls, ["https://gemini.google.com/app/persisted999"]);

  // 4) Default Deep Research wait uses calmer 10-min early reload cadence and caps retries at 3/3 (no unbounded 4/4, 5/5)
  let drClock = 0;
  let drReloads = 0;
  const drEvents = [];
  const drTimeoutRes = await waitForGeminiSession({
    sessionKey: "dr-calm-cap",
    pollMs: 15000,
    maxPollMs: 60000,
    timeoutMs: 3600000, // 60 min
    stallTimeoutMs: 900000,
    drHardStallMs: 0,
    onProgress: (ev) => {
      if (ev.state === "reloading_stalled_tab") drEvents.push(ev);
    },
    deps: {
      nowFn: () => drClock,
      sleepFn: async (ms) => {
        drClock += ms;
      },
      pollFn: async () => ({
        ok: true,
        url: "https://gemini.google.com/app/dr-calm",
        respCount: 2,
        isStreaming: true,
        isDeepResearchActive: true,
        activityHash: "dr-static",
        responseChars: 60,
        responseText: "我这就开始。研究完成后，我会告诉你。\n正在生成您的报告...",
        confirmationCards: [],
      }),
      reloadFn: async () => {
        drReloads++;
        return { ok: true, reloaded: true };
      },
    },
  });
  assert.equal(drTimeoutRes.status, "timeout");
  assert.equal(drReloads, 3);
  assert.equal(drEvents.length, 3);
  assert.deepEqual(
    drEvents.map((e) => `${e.attempt}/${e.maxAttempts}`),
    ["1/3", "2/3", "3/3"]
  );
  assert.ok(drEvents[0].elapsedSec >= 600, `expected first DR reload >= 600s, got ${drEvents[0].elapsedSec}s`);
});

test("model error response detection catches standalone 'Gemini 目前无法回答' and relaxes subagent reload cadence", async () => {
  // 1) Pattern matching: exact standalone error replies match; prose/long text/rate limits do not
  assert.equal(isPageErrorMessage("Gemini 目前无法回答。请稍后重试。"), true);
  assert.equal(isPageErrorMessage("暂时无法回答，请稍后再试"), true);
  assert.equal(isPageErrorMessage("Gemini can't answer this right now. Please try again later."), true);

  assert.equal(isModelErrorResponse("Gemini 目前无法回答。请稍后重试。"), true);
  assert.equal(isModelErrorResponse("目前无法回答。"), true);
  assert.equal(isModelErrorResponse("Gemini 暂时无法回答。请稍后再试"), true);
  assert.equal(isModelErrorResponse("Gemini can't answer this right now. Please try again later."), true);
  assert.equal(isModelErrorResponse("Something went wrong. Please try again."), true);
  assert.equal(isModelErrorResponse("出了点问题，请稍后重试"), true);
  assert.equal(isModelErrorResponse("分析完成：当并发过高时日志偶尔出现“Gemini 目前无法回答。请稍后重试。”，建议拆分压缩包。"), false);
  assert.equal(isModelErrorResponse("You reached your usage limit"), false);
  assert.equal(isModelErrorResponse("x".repeat(121)), false);

  // 2) waitForGeminiSession classifies standalone bubble error as page_error (exit 4) instead of fake completed (exit 0)
  let retryCalls = 0;
  const errWait = await waitForGeminiSession({
    sessionKey: "model-err-1",
    pollMs: 10,
    maxPollMs: 10,
    maxPageErrorRetries: 1,
    deps: {
      nowFn: () => 0,
      sleepFn: async () => {},
      pollFn: async () => ({
        ok: true,
        url: "https://gemini.google.com/app/me1",
        respCount: 2,
        isStreaming: false,
        pageErrorBanner: null,
        responseChars: 20,
        responseText: "Gemini 目前无法回答。请稍后重试。",
        subagents: { count: 1, running: false, latestIsDispatch: false },
        confirmationCards: [],
      }),
      retryFn: async () => {
        retryCalls++;
        return { ok: true, retried: false, reason: "Retry button not visible" };
      },
      notifyFn: async () => ({ ok: true }),
    },
  });
  assert.equal(errWait.status, "page_error");
  assert.equal(errWait.exitCode, 4);
  assert.equal(retryCalls, 1);
  assert.equal(errWait.pageErrorBanner, "Gemini 目前无法回答。请稍后重试。");
  assert.match(errWait.note, /fresh Task thread/);

  // 3) If Retry succeeds on standalone error bubble, waitForGeminiSession recovers and returns completed
  let pollStep = 0;
  let clockRecover = 0;
  const recovered = await waitForGeminiSession({
    sessionKey: "model-err-recover",
    pollMs: 10,
    maxPollMs: 10,
    stablePolls: 2,
    maxPageErrorRetries: 1,
    deps: {
      nowFn: () => clockRecover,
      sleepFn: async (ms) => {
        clockRecover += ms;
      },
      pollFn: async () => {
        pollStep++;
        if (pollStep === 1) {
          return {
            ok: true,
            url: "https://gemini.google.com/app/me2",
            respCount: 2,
            isStreaming: false,
            pageErrorBanner: null,
            responseChars: 20,
            responseText: "Gemini 目前无法回答。请稍后重试。",
            subagents: { count: 0, running: false, latestIsDispatch: false },
            confirmationCards: [],
          };
        }
        return {
          ok: true,
          url: "https://gemini.google.com/app/me2",
          respCount: 2,
          isStreaming: false,
          pageErrorBanner: null,
          responseChars: 34,
          responseText: "Completed full analysis after retry",
          subagents: { count: 0, running: false, latestIsDispatch: false },
          confirmationCards: [],
        };
      },
      retryFn: async () => ({ ok: true, retried: true, label: "重试" }),
    },
  });
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.pageErrorRetries, 1);
  assert.equal(recovered.responseText, "Completed full analysis after retry");

  // 4) waitForPromptResult (wait=true) also classifies standalone bubble error as page_error
  let promptPolls = 0;
  const fakePromptCdp = {
    assertNoRecaptchaOrBlock: async () => {},
    evalJs: async () => {
      promptPolls++;
      return {
        url: "https://gemini.google.com/app/me3",
        respCount: 1,
        userQueryCount: 1,
        editorHasText: false,
        stopVisible: false,
        turnStatus: "settled",
        rateLimitBanner: null,
        pageErrorBanner: null,
        rawCards: [],
        subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null },
        generatedFiles: [],
        hasDeepResearchPlanConfirm: false,
        hasCollapsedReportCard: false,
        mcLen: 20,
        mc: "Gemini 目前无法回答。请稍后重试。",
      };
    },
  };
  const promptErr = await waitForPromptResult(fakePromptCdp, "sid-me3", 0, {
    wait: true,
    isContinuing: false,
    beforeUserQueryCount: 0,
    pollMs: 10,
    timeoutMs: 200,
  });
  assert.equal(promptErr.status, "page_error");
  assert.equal(promptErr.pageErrorBanner, "Gemini 目前无法回答。请稍后重试。");
  assert.equal(promptPolls, 1);

  // 5) Active Task subagents use calmer 10-min early reload cadence (no premature 240s reload storm)
  let saClock = 0;
  const saReloadTimes = [];
  const saRes = await waitForGeminiSession({
    sessionKey: "subagent-calm-reload",
    pollMs: 15000,
    maxPollMs: 30000,
    timeoutMs: 750000, // 12.5 min
    stallTimeoutMs: 900000, // 15 min
    onProgress: (ev) => {
      if (ev.state === "reloading_stalled_tab") saReloadTimes.push(ev.elapsedSec);
    },
    deps: {
      nowFn: () => saClock,
      sleepFn: async (ms) => {
        saClock += ms;
      },
      pollFn: async () => ({
        ok: true,
        url: "https://gemini.google.com/app/sa-calm",
        respCount: 1,
        isStreaming: true,
        pageErrorBanner: null,
        activityHash: "sa-static",
        responseChars: 0,
        responseText: "",
        subagents: { count: 4, running: true, latestIsDispatch: true },
        confirmationCards: [],
      }),
      reloadFn: async () => ({ ok: true, reloaded: true }),
    },
  });
  assert.equal(saRes.status, "timeout");
  assert.equal(saReloadTimes.length, 1);
  assert.ok(saReloadTimes[0] >= 600, `expected first subagent reload >= 600s, got ${saReloadTimes[0]}s`);
});

test("regression hardening: submitPromptOnly retries on checkSubmitted CDP error, shared findSendButtonJsExpr excludes sidenav/stop-icon, MCP timeout handoff & budget deduction, daemon version fallback", async () => {
  // 1) submitPromptOnly: transient checkSubmitted() CDP error must NOT skip clickElement + Enter recovery retries
  let evalCall = 0;
  const recoveryCalls = [];
  const fakeSubmitCdp = {
    evalJs: async (_sid, expr) => {
      evalCall++;
      if (evalCall === 1) return { respCount: 0, userQueryCount: 0 };
      if (evalCall === 2) return { ok: true, method: "button", aria: "Send" };
      if (String(expr).includes("stillInEditor")) {
        throw new Error("Transient CDP timeout during checkSubmitted");
      }
      if (String(expr).includes("ed.focus()")) {
        recoveryCalls.push("focus");
        return { ok: true, hasText: true };
      }
      return null;
    },
    clickElement: async (_sid, expr) => {
      recoveryCalls.push(`click:${expr === findSendButtonJsExpr()}`);
      return true;
    },
    call: async (method, params) => {
      recoveryCalls.push(`cdp:${method}:${params?.type || ""}`);
      return {};
    },
  };
  await submitPromptOnly(fakeSubmitCdp, "sid-retry", "hello");
  assert.equal(recoveryCalls[0], "click:true");
  assert.ok(recoveryCalls.includes("focus"));
  assert.ok(recoveryCalls.includes("cdp:Input.dispatchKeyEvent:rawKeyDown"));
  assert.ok(recoveryCalls.includes("cdp:Input.dispatchKeyEvent:keyUp"));

  // 2) Shared findSendButtonJsExpr excludes navigation containers and nested stop icons, and waitForPromptResult reuses it
  const sendExpr = findSendButtonJsExpr();
  const makeBtn = ({ w = 32, h = 32, disabled = false, ariaDisabled = null, closestMatch = null, aria = "", cls = "", hasStopIcon = false, inSendHost = false } = {}) => ({
    disabled,
    className: cls,
    getBoundingClientRect: () => ({ width: w, height: h }),
    getAttribute: (k) => (k === "aria-label" ? aria : k === "aria-disabled" ? ariaDisabled : null),
    closest: (sel) => {
      if (closestMatch && sel.includes(closestMatch)) return {};
      if (inSendHost && sel === "gem-icon-button.send-button") return {};
      return null;
    },
    querySelector: (sel) => (hasStopIcon && sel.includes(".stop-icon") ? {} : null),
  });
  const evalSendWith = (buttons) => {
    const prevDoc = globalThis.document;
    globalThis.document = { querySelectorAll: () => buttons };
    try {
      return new Function(`return (${sendExpr});`)();
    } finally {
      globalThis.document = prevDoc;
    }
  };
  const validSend = makeBtn({ aria: "Send message", cls: "send-button" });
  const sidenavSend = makeBtn({ aria: "Send", closestMatch: "bard-sidenav" });
  const stopIconSend = makeBtn({ aria: "Send", cls: "send-button", hasStopIcon: true });
  const stopLabelSend = makeBtn({ aria: "Stop response", cls: "send-button" });
  assert.equal(evalSendWith([sidenavSend, stopIconSend, stopLabelSend, validSend]), validSend);
  assert.equal(evalSendWith([sidenavSend, stopIconSend, stopLabelSend]), undefined);

  const realDateNow = Date.now;
  let clock = 1000;
  let recoveredExpr = null;
  Date.now = () => clock;
  try {
    const fakeWaitCdp = {
      assertNoRecaptchaOrBlock: async () => {},
      evalJs: async () => {
        clock += 15000;
        return {
          url: "https://gemini.google.com/app",
          respCount: 0,
          userQueryCount: 0,
          editorHasText: true,
          stopVisible: false,
          turnStatus: null,
          rateLimitBanner: null,
          pageErrorBanner: null,
          rawCards: [],
          subagents: { count: 0, running: false, latestIsDispatch: false, rows: [], waitingBanner: null },
          generatedFiles: [],
          hasDeepResearchPlanConfirm: false,
          hasCollapsedReportCard: false,
          mcLen: 0,
          mc: "",
        };
      },
      clickElement: async (_sid, expr) => {
        recoveredExpr = expr;
        return true;
      },
    };
    const sfRes = await waitForPromptResult(fakeWaitCdp, "sid-rec-send", 0, {
      wait: true,
      isContinuing: false,
      beforeUserQueryCount: 0,
      pollMs: 1,
      submitFailedAfterMs: 25000,
      timeoutMs: 60000,
    });
    assert.equal(sfRes.status, "submit_failed");
    assert.equal(recoveredExpr, findSendButtonJsExpr());
  } finally {
    Date.now = realDateNow;
  }

  // 3) capMcpWaitArgs, withMcpTimeoutHandoff, and computeRemainingWaitMs
  const cap = capMcpWaitArgs({ wait: true, timeoutMs: 240000 }, { nowMs: 100000, env: {} });
  assert.equal(cap.capped, true);
  assert.equal(cap.effectiveArgs.timeoutMs, DEFAULT_MCP_MAX_SYNC_WAIT_MS);
  assert.equal(cap.deadlineAtMs, 100000 + DEFAULT_MCP_MAX_SYNC_WAIT_MS);

  const handedOff = withMcpTimeoutHandoff(cap, { status: "timeout", note: "still thinking" }, { surface: "Gemini Notebook" });
  assert.equal(handedOff.handedOffBeforeMcpTimeout, true);
  assert.equal(handedOff.mcpSyncWaitCapMs, DEFAULT_MCP_MAX_SYNC_WAIT_MS);
  assert.match(handedOff.note, /Gemini Notebook/);
  assert.match(handedOff.note, /still thinking/);

  const completed = { status: "completed", responseText: "done" };
  assert.equal(withMcpTimeoutHandoff(cap, completed), completed);
  const uncapped = capMcpWaitArgs({ wait: false, timeoutMs: 240000 }, { env: {} });
  assert.equal(uncapped.capped, false);
  const timeoutUncapped = { status: "timeout" };
  assert.equal(withMcpTimeoutHandoff(uncapped, timeoutUncapped), timeoutUncapped);

  // Elapsed 40s upload deducts from 125s deadline -> 85s remaining; <5s remaining returns 0 so caller hands off immediately
  assert.equal(DEFAULT_MCP_MAX_SYNC_WAIT_MS, 125000);
  assert.equal(computeRemainingWaitMs(125000, 100000 + 125000, { nowMs: 100000 + 40000 }), 85000);
  assert.equal(computeRemainingWaitMs(125000, 100000 + 125000, { nowMs: 100000 + 121000 }), 0);
  assert.equal(computeRemainingWaitMs(125000, 100000 + 125000, { nowMs: 100000 + 140000 }), 0);
  assert.equal(computeRemainingWaitMs(60000, 100000 + 125000, { nowMs: 100000 + 10000 }), 60000);
  assert.equal(computeRemainingWaitMs(240000, null, { nowMs: 100000 }), 240000);

  // 4) readDaemonVersion falls back to "unknown" (never hardcoded stale "1.2.3")
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-ver-"));
  try {
    const missingPkg = path.join(tmpDir, "missing.json");
    assert.equal(readDaemonVersion(missingPkg), "unknown");
    const badJsonPkg = path.join(tmpDir, "bad.json");
    await fsp.writeFile(badJsonPkg, "{not-json", "utf8");
    assert.equal(readDaemonVersion(badJsonPkg), "unknown");
    const emptyVerPkg = path.join(tmpDir, "empty.json");
    await fsp.writeFile(emptyVerPkg, JSON.stringify({ name: "x" }), "utf8");
    assert.equal(readDaemonVersion(emptyVerPkg), "unknown");
    const validPkg = path.join(tmpDir, "valid.json");
    await fsp.writeFile(validPkg, JSON.stringify({ version: "9.9.9" }), "utf8");
    assert.equal(readDaemonVersion(validPkg), "9.9.9");
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("zero-flash idle tab reuse, Enter hasText guard, and global task concurrency guard", async () => {
  // 1) submitPromptOnly MUST NOT dispatch trusted Enter when editor no longer has text
  let evalNoText = 0;
  const noTextCalls = [];
  const fakeEmptyCdp = {
    evalJs: async (_sid, expr) => {
      evalNoText++;
      if (evalNoText === 1) return { respCount: 0, userQueryCount: 0 };
      if (evalNoText === 2) return { ok: true, method: "button", aria: "Send" };
      if (String(expr).includes("stillInEditor")) {
        throw new Error("Transient CDP timeout");
      }
      if (String(expr).includes("ed.focus()")) {
        return { ok: true, hasText: false };
      }
      return null;
    },
    clickElement: async () => {
      noTextCalls.push("click");
      return true;
    },
    call: async (method) => {
      noTextCalls.push(`cdp:${method}`);
      return {};
    },
  };
  await submitPromptOnly(fakeEmptyCdp, "sid-no-enter", "hello");
  assert.deepEqual(noTextCalls, ["click"]);

  // 2) openWorkerTab reuses oldest idle pooled tab in-place without calling _spawnTabInsideWindow (zero window.open flash)
  const oldTs = Date.now() - 5 * 60 * 1000;
  let state = {
    mode: "minimized-worker",
    windowId: 101,
    anchorTargetId: "anchor",
    targetId: "anchor",
    tabs: {
      "gemini:busy-tab": { targetId: "t-busy", url: "https://gemini.google.com/app/b1", lastUsedAt: oldTs - 60000 },
      "gemini:idle-old": { targetId: "t-idle", url: "https://gemini.google.com/app/i1", lastUsedAt: oldTs },
    },
  };
  let spawnCalls = 0;
  let navigatedUrl = null;
  const fakeClient = Object.create(CdpClient.prototype);
  fakeClient.readWorkerState = async () => structuredClone(state);
  fakeClient.writeWorkerState = async (next) => { state = structuredClone(next); };
  fakeClient.listPages = async () => [
    { targetId: "anchor", url: "about:blank#gwb-anchor" },
    { targetId: "t-busy", url: "https://gemini.google.com/app/b1" },
    { targetId: "t-idle", url: "https://gemini.google.com/app/i1" },
  ];
  fakeClient._collectOwnedWorkerPages = async () => [
    { targetId: "anchor", url: "about:blank#gwb-anchor" },
    { targetId: "t-busy", url: "https://gemini.google.com/app/b1" },
    { targetId: "t-idle", url: "https://gemini.google.com/app/i1" },
  ];
  fakeClient.call = async (method) => (method === "Browser.getWindowForTarget" ? { windowId: 101, bounds: { windowState: "minimized" } } : {});
  fakeClient._probeTabBusyState = async (tid) => (tid === "t-busy" ? "busy" : "idle");
  fakeClient.attachTab = async (tid) => ({ targetId: tid, sessionId: `s-${tid}` });
  fakeClient._applyMinimizedViewport = async () => {};
  fakeClient.navigateTab = async (_sid, u) => { navigatedUrl = u; };
  fakeClient._spawnTabInsideWindow = async () => { spawnCalls++; throw new Error("should not spawn"); };

  const reused = await fakeClient.openWorkerTab("https://gemini.google.com/app", {
    tabKey: "gemini:new-task",
    reuseIdleMinAgeMs: 60000,
  });
  assert.equal(spawnCalls, 0);
  assert.equal(reused.reused, true);
  assert.equal(reused.matchReason, "reusedIdleTab");
  assert.equal(reused.reusedFromTabKey, "gemini:idle-old");
  assert.equal(reused.targetId, "t-idle");
  assert.equal(navigatedUrl, "https://gemini.google.com/app");
  assert.equal(state.tabs["gemini:idle-old"], undefined);
  assert.equal(state.tabs["gemini:new-task"]?.targetId, "t-idle");
  assert.equal(state.tabs["gemini:busy-tab"]?.targetId, "t-busy");

  // 3) countActiveHeavyGeminiJobs separates Task vs Deep Research vs plain Chat; countActiveGeminiTasks stays backward compatible
  state.tabs["gemini:chat-busy"] = { targetId: "t-chat", url: "https://gemini.google.com/app/c1", lastUsedAt: Date.now() };
  state.tabs["gemini:dr-busy"] = { targetId: "t-dr", url: "https://gemini.google.com/app/d1", lastUsedAt: Date.now() };
  fakeClient.listPages = async () => [
    { targetId: "anchor", url: "about:blank#gwb-anchor" },
    { targetId: "t-busy", url: "https://gemini.google.com/app/b1" },
    { targetId: "t-idle", url: "https://gemini.google.com/app/i1" },
    { targetId: "t-chat", url: "https://gemini.google.com/app/c1" },
    { targetId: "t-dr", url: "https://gemini.google.com/app/d1" },
  ];
  fakeClient._probeTabBusyState = async (tid) => (tid === "t-busy" || tid === "t-chat" || tid === "t-dr" ? "busy" : "idle");
  const active = await fakeClient.countActiveGeminiTasks({
    excludeTabKey: "gemini:new-task",
    taskSessionKeys: new Set(["busy-tab", "new-task"]),
  });
  assert.equal(active.count, 1);
  assert.equal(active.taskCount, 1);
  assert.equal(active.drCount, 0);
  assert.equal(active.items[0].sessionKey, "busy-tab");

  const activeHeavy = await fakeClient.countActiveHeavyGeminiJobs({
    excludeTabKey: "gemini:new-task",
    taskSessionKeys: new Set(["busy-tab", "new-task"]),
    drSessionKeys: new Set(["dr-busy"]),
  });
  assert.equal(activeHeavy.count, 2);
  assert.equal(activeHeavy.taskCount, 1);
  assert.equal(activeHeavy.drCount, 1);
  assert.deepEqual(
    activeHeavy.items.map((it) => `${it.sessionKey}:${it.kind}`).sort(),
    ["busy-tab:task", "dr-busy:deep_research"]
  );

  // 4) Default concurrency resolvers (warn=3, max=4) + config/env/0 overrides
  assert.equal(resolveTaskConcurrencyWarnAt(undefined, { env: {}, config: {} }), 3);
  assert.equal(resolveMaxConcurrentTasks(undefined, { env: {}, config: {} }), 4);
  assert.equal(resolveMaxConcurrentTasks(undefined, { env: {}, config: { maxConcurrentTasks: 0 } }), 0);
  assert.equal(resolveMaxConcurrentTasks(undefined, { env: { GWB_MAX_CONCURRENT_TASKS: "2" }, config: { maxConcurrentTasks: 6 } }), 2);
});

test("Scheme A main-tabs pooling, fail-closed unknown probe, Canvas Markdown tables, DR hard/chart stall, and bare session prune", async () => {
  // 1) _probeTabBusyState returns "unknown" on CDP error; _isWorkerTabBusy fails closed; countActiveHeavyGeminiJobs counts uncertain
  const probeClient = Object.create(CdpClient.prototype);
  probeClient.attachedSessions = new Map();
  let detached = 0;
  probeClient.call = async (method) => {
    if (method === "Target.attachToTarget") return { sessionId: "temp-s" };
    if (method === "Target.detachFromTarget") { detached++; return {}; }
    throw new Error("boom");
  };
  probeClient.evalJs = async () => { throw new Error("CDP timeout 3500ms"); };
  assert.equal(await probeClient._probeTabBusyState("t1"), "unknown");
  assert.equal(detached, 1);
  assert.equal(await probeClient._isWorkerTabBusy("t1"), true);
  assert.equal(await probeClient._isWorkerTabBusy("t1", { failClosed: false }), false);

  probeClient.readWorkerState = async () => ({
    mode: "main-tabs",
    tabs: { "gemini:u-task": { targetId: "t-u", url: "https://gemini.google.com/app/u1", lastUsedAt: Date.now() } },
  });
  probeClient.listPages = async () => [{ targetId: "t-u", url: "https://gemini.google.com/app/u1" }];
  const unkActive = await probeClient.countActiveHeavyGeminiJobs({ taskSessionKeys: new Set(["u-task"]) });
  assert.equal(unkActive.count, 1);
  assert.equal(unkActive.unknownCount, 1);
  assert.equal(unkActive.items[0].uncertain, true);

  // 2) _openMainPooledTab uses #gwb-tab-* marker with background:true, reuses blank slots, never closes main window, resets idle to about:blank#gwb-idle
  let mainState = null;
  let createdTabs = [];
  let navigated = [];
  let closedTabs = [];
  const mainPages = [];
  const mainClient = Object.create(CdpClient.prototype);
  mainClient.attachedSessions = new Map();
  mainClient.readWorkerState = async () => (mainState ? structuredClone(mainState) : null);
  mainClient.writeWorkerState = async (next) => { mainState = next ? structuredClone(next) : null; };
  mainClient.listPages = async () => mainPages.map((p) => ({ ...p }));
  mainClient.createTab = async (u, opts) => {
    const id = `mt-${createdTabs.length + 1}`;
    createdTabs.push({ id, url: u, opts });
    mainPages.push({ targetId: id, url: u });
    return { targetId: id, sessionId: `ms-${id}` };
  };
  mainClient.attachTab = async (tid) => ({ targetId: tid, sessionId: `ms-${tid}` });
  mainClient.navigateTab = async (sid, u) => {
    navigated.push({ sid, u });
    const tid = sid.replace(/^ms-/, "");
    const p = mainPages.find((x) => x.targetId === tid);
    if (p) p.url = u;
  };
  mainClient.closeTab = async (tid) => { closedTabs.push(tid); };
  mainClient._probeTabBusyState = async (tid) => (tid === "mt-1" ? "unknown" : "idle");

  const first = await mainClient._openMainPooledTab("https://gemini.google.com/app", { tabKey: "gemini:s1", settleMs: 0 });
  assert.equal(first.matchReason, "spawnedMain");
  assert.equal(createdTabs[0].opts.background, true);
  assert.ok(createdTabs[0].url.startsWith(GWB_MAIN_TAB_MARKER_PREFIX));
  assert.equal(mainState.mode, "main-tabs");

  // closeWorkerWindow MUST refuse to close user's main Chrome window
  const closeRes = await mainClient.closeWorkerWindow();
  assert.equal(closeRes.closed, false);
  assert.equal(closeRes.mode, "main-tabs");
  assert.equal(closedTabs.length, 0);

  // Unknown-state tab mt-1 must NOT be overwritten; spawning s2 opens mt-2 cleanly
  mainState.tabs["gemini:s1"].lastUsedAt = Date.now() - 10 * 60 * 1000;
  const second = await mainClient._openMainPooledTab("https://gemini.google.com/app", { tabKey: "gemini:s2", settleMs: 0 });
  assert.equal(second.matchReason, "spawnedMain");
  assert.equal(second.targetId, "mt-2");

  // pruneIdleWorkerTabs resets idle main-tabs (within MAIN_IDLE_KEEP_SLOTS) to about:blank#gwb-idle instead of closing, skips unknown mt-1
  mainState.tabs["gemini:s1"].lastUsedAt = Date.now() - 60 * 60 * 1000;
  mainState.tabs["gemini:s2"].lastUsedAt = Date.now() - 60 * 60 * 1000;
  const pruneRes = await mainClient.pruneIdleWorkerTabs({ idleMs: 30 * 60 * 1000 });
  assert.equal(MAIN_IDLE_KEEP_SLOTS, 6);
  assert.equal(pruneRes.closedCount, 0);
  assert.equal(pruneRes.resetCount, 1);
  assert.equal(mainPages.find((p) => p.targetId === "mt-2")?.url, GWB_MAIN_IDLE_URL);
  assert.equal(pruneRes.kept.find((k) => k.tabKey === "gemini:s1")?.reason, "busy_probe_unknown");

  // Blank slot is immediately reused before spawning a 3rd tab
  const third = await mainClient._openMainPooledTab("https://gemini.google.com/app", { tabKey: "gemini:s3", settleMs: 0 });
  assert.equal(third.matchReason, "reusedBlankSlot");
  assert.equal(third.targetId, "mt-2");

  // 3) extractImmersiveReportJsFn converts <table> to Markdown table instead of TSV
  const fnExpr = extractImmersiveReportJsFn();
  const makeCell = (text) => ({ textContent: text });
  const makeRow = (cells) => ({ querySelectorAll: (s) => (s.includes("th") ? cells : []) });
  const mockTable = {
    nodeType: 1,
    tagName: "TABLE",
    querySelectorAll: (s) => (s === "tr" ? [makeRow([makeCell("Col A"), makeCell("Col|B")]), makeRow([makeCell("1"), makeCell("2")])] : []),
  };
  const mockMc = {
    nodeType: 1,
    tagName: "MESSAGE-CONTENT",
    innerText: "Title\nCol A\tCol|B\n1\t2",
    childNodes: [
      { nodeType: 1, tagName: "H2", textContent: "Title" },
      mockTable,
      { nodeType: 1, tagName: "P", textContent: "Done." },
    ],
    querySelectorAll: (s) => (s === "table" ? [mockTable] : []),
    cloneNode: () => mockMc,
  };
  const prevDoc = globalThis.document;
  globalThis.document = {
    querySelector: (s) => (s.includes("immersive-panel") ? {
      getBoundingClientRect: () => ({ width: 800, height: 600 }),
      querySelector: (q) => (q.includes("message-content") ? mockMc : null),
    } : null),
  };
  try {
    const extractFn = new Function(`return (${fnExpr});`)();
    const res = extractFn({ querySelector: () => ({ getBoundingClientRect: () => ({ width: 100, height: 30 }), getAttribute: () => null }) }, "已完成");
    assert.equal(res.panelVisible, true);
    assert.ok(res.panelText.includes("| Col A | Col\\|B |"), `expected escaped md table header, got: ${res.panelText}`);
    assert.ok(res.panelText.includes("| --- | --- |"));
    assert.ok(res.panelText.includes("| 1 | 2 |"));
    assert.ok(res.panelText.includes("## Title"));
  } finally {
    globalThis.document = prevDoc;
  }

  // 4) DR chart-phase & hard stall detection trigger status:"stalled" with autoStopped:false after 3 early reloads
  assert.equal(isDeepResearchChartPhaseText("为报告制作图表..."), true);
  assert.equal(isDeepResearchChartPhaseText("正在研究 12 个网站"), false);
  let clock = 0;
  let drReloads = 0;
  let drStops = 0;
  const drStallRes = await waitForGeminiSession({
    sessionKey: "dr-stuck-chart",
    pollMs: 100,
    maxPollMs: 100,
    stallReloadMs: 400,
    drChartStallMs: 1500,
    drHardStallMs: 5000,
    timeoutMs: 60000,
    deps: {
      nowFn: () => clock,
      sleepFn: async (ms) => { clock += ms; },
      pollFn: async () => {
        clock += 600;
        return {
          ok: true,
          url: "https://gemini.google.com/app/dr-stuck",
          respCount: 2,
          isStreaming: true,
          isDeepResearchActive: true,
          activitySnippet: "为报告制作图表...",
          responseChars: 0,
          responseText: "",
          activityHash: "same-hash",
        };
      },
      reloadFn: async () => { drReloads++; return { reloaded: true }; },
      stopFn: async () => { drStops++; return { stopped: true }; },
    },
  });
  assert.equal(drStallRes.status, "stalled");
  assert.equal(drStallRes.drStuck, true);
  assert.equal(drStallRes.drChartPhase, true);
  assert.equal(drStallRes.autoStopped, false);
  assert.equal(drReloads, 3);
  assert.equal(drStops, 0);

  // 5) CLI --help on subcommand works cleanly (no INVALID_ARGUMENT)
  const cliHelp = await execFileAsync(process.execPath, [path.join(ROOT, "src/cli.mjs"), "gemini-wait", "--help"]);
  assert.match(cliHelp.stdout, /google-web-bridge \(gwb\)/);
  assert.match(cliHelp.stdout, /--dr-stall-timeout/);
  assert.match(cliHelp.stdout, /--prune-bare/);
  assert.match(cliHelp.stdout, /--allow-over-concurrency/);

  // 6) confirmCancelDeepResearchJsExpr clicks "是，取消" only inside research-cancel modal, ignores unrelated dialogs
  const prevDoc2 = globalThis.document;
  let cancelClicked = 0;
  let deleteClicked = 0;
  const makeDlg = (text, btnLabel, onClick) => ({
    innerText: text,
    getBoundingClientRect: () => ({ width: 320, height: 180 }),
    querySelectorAll: () => [{
      innerText: btnLabel,
      disabled: false,
      getBoundingClientRect: () => ({ width: 80, height: 32 }),
      getAttribute: () => null,
      click: onClick,
    }],
  });
  globalThis.document = {
    querySelectorAll: () => [
      makeDlg("要删除此对话吗？", "删除", () => { deleteClicked++; }),
      makeDlg("要取消研究吗？", "是，取消", () => { cancelClicked++; }),
    ],
  };
  try {
    const res = new Function(`return (${confirmCancelDeepResearchJsExpr()});`)();
    assert.equal(res.confirmed, true);
    assert.equal(res.label, "是，取消");
    assert.equal(cancelClicked, 1);
    assert.equal(deleteClicked, 0);
  } finally {
    globalThis.document = prevDoc2;
  }
});

test("v1.2.5 overnight field fixes: Drive folderPath/budget/exact-match, CDP detach leak, refusal detection, early stalls, and bare /app prune TTL", async () => {
  // 1) resolveEffectiveDriveFolderPath prevents nested ai-collab/ when folderUrl is given without folderPath
  assert.equal(resolveEffectiveDriveFolderPath({}), "ai-collab");
  assert.equal(resolveEffectiveDriveFolderPath({ folderUrl: "https://drive.google.com/drive/folders/abc123456789" }), "");
  assert.equal(resolveEffectiveDriveFolderPath({ folderUrl: "https://drive.google.com/drive/folders/abc123456789", folderPath: "sub/dir" }), "sub/dir");
  assert.equal(resolveEffectiveDriveFolderPath({ folderPath: "" }), "");

  // 2) resolveDriveUploadWaitBudget clamps against deadlineAtMs with 5s safety margin
  assert.equal(resolveDriveUploadWaitBudget(180000, null, 1000), 180000);
  assert.equal(resolveDriveUploadWaitBudget(180000, 101000, 1000), 95000);
  assert.equal(resolveDriveUploadWaitBudget(180000, 4000, 1000), 0);

  // 3) matchDriveUploadedItems prefers exact filename over prefix substring
  const driveMatched = matchDriveUploadedItems(
    [
      { id: "id-bak", name: "report.md.bak", rawText: "report.md.bak" },
      { id: "id-exact", name: "report.md", rawText: "report.md" },
    ],
    ["report.md"]
  );
  assert.equal(driveMatched.length, 1);
  assert.equal(driveMatched[0].fileId, "id-exact");

  // 4) isModelRefusalResponse flags short boilerplate refusals without hitting long prose
  assert.equal(isModelRefusalResponse("身为一个语言模型，我无法为你提供实时财经信息。"), true);
  assert.equal(isModelRefusalResponse("我只会生成文本，无法直接完成该请求。"), true);
  assert.equal(isModelRefusalResponse("I'm just a language model and I can't access real-time filings."), true);
  assert.equal(isModelRefusalResponse("I can only generate text."), true);
  assert.equal(isModelRefusalResponse("Gemini 目前无法回答。请稍后重试。"), false);
  assert.equal(isModelRefusalResponse("报告正文：".repeat(60) + "身为一个语言模型"), false);

  // 5) waitForGeminiSession exits immediately with status:"refused_response" and requiresUserAction:false
  let refClock = 0;
  const refRes = await waitForGeminiSession({
    sessionKey: "refusal-test",
    pollMs: 50,
    maxPollMs: 50,
    timeoutMs: 10000,
    deps: {
      nowFn: () => refClock,
      sleepFn: async (ms) => { refClock += ms; },
      pollFn: async () => ({
        ok: true,
        url: "https://gemini.google.com/app/refused123",
        respCount: 1,
        isStreaming: false,
        responseChars: 22,
        responseText: "我只会生成文本，无法协助处理该请求。",
      }),
    },
  });
  assert.equal(refRes.status, "refused_response");
  assert.equal(refRes.exitCode, 4);
  assert.equal(refRes.ok, false);
  assert.equal(refRes.requiresUserAction, false);
  assert.ok(refRes.retryHint);

  // 6) Task zero-char early stall fires at taskZeroCharStallMs (before general stallTimeoutMs)
  let zClock = 0;
  const zeroRes = await waitForGeminiSession({
    sessionKey: "task-zero-stall",
    pollMs: 100,
    maxPollMs: 100,
    stallTimeoutMs: 50000,
    taskZeroCharStallMs: 1800,
    stallReloadMs: 0,
    timeoutMs: 60000,
    deps: {
      nowFn: () => zClock,
      sleepFn: async (ms) => { zClock += ms; },
      pollFn: async () => {
        zClock += 500;
        return {
          ok: true,
          url: "https://gemini.google.com/app/zero123",
          respCount: 1,
          isStreaming: true,
          planStep: "开始使用",
          responseChars: 0,
          responseText: "",
          activityHash: "stuck-zero",
        };
      },
      stopFn: async () => ({ stopped: true }),
    },
  });
  assert.equal(zeroRes.status, "stalled");
  assert.ok(zeroRes.elapsedMs < 5000, `expected early zero-char stall, got ${zeroRes.elapsedMs}ms`);

  // 7) DR low-char (<200 chars, non-chart) stall fires at drEmptyStallMs after 3 silent reloads (before drHardStallMs)
  let dClock = 0;
  let dReloads = 0;
  const drEmptyRes = await waitForGeminiSession({
    sessionKey: "dr-empty-stall",
    pollMs: 100,
    maxPollMs: 100,
    stallReloadMs: 400,
    drEmptyStallMs: 2200,
    drHardStallMs: 50000,
    timeoutMs: 60000,
    deps: {
      nowFn: () => dClock,
      sleepFn: async (ms) => { dClock += ms; },
      pollFn: async () => {
        dClock += 500;
        return {
          ok: true,
          url: "https://gemini.google.com/app/dr-empty",
          respCount: 2,
          isStreaming: true,
          isDeepResearchActive: true,
          activitySnippet: "正在研究 1 个网站",
          responseChars: 64,
          responseText: "x".repeat(64),
          activityHash: "same-dr-hash",
        };
      },
      reloadFn: async () => { dReloads++; return { reloaded: true }; },
      stopFn: async () => ({ stopped: true }),
    },
  });
  assert.equal(drEmptyRes.status, "stalled");
  assert.equal(drEmptyRes.drStuck, true);
  assert.equal(drEmptyRes.drChartPhase, false);
  assert.equal(dReloads, 3);
  assert.ok(drEmptyRes.elapsedMs < 10000, `expected early empty DR stall, got ${drEmptyRes.elapsedMs}ms`);

  // 8) attachTab detaches stale sessionId before re-attaching a fresh sessionId (prevents daemon sessionSubscribers leak)
  const { CdpClient } = await import("../src/lib/cdp.mjs");
  const fakeAttachClient = Object.create(CdpClient.prototype);
  const attachCalls = [];
  fakeAttachClient.attachedSessions = new Map([["t1", "old-sid"]]);
  fakeAttachClient.call = async (method, params, sid) => {
    attachCalls.push({ method, params, sid });
    if (method === "Runtime.evaluate" && sid === "old-sid") throw new Error("timeout");
    if (method === "Target.attachToTarget") return { sessionId: "new-sid" };
    return {};
  };
  const reattached = await fakeAttachClient.attachTab("t1");
  assert.equal(reattached.sessionId, "new-sid");
  assert.ok(attachCalls.some((c) => c.method === "Target.detachFromTarget" && c.params?.sessionId === "old-sid"));

  // 9) pruneIdleWorkerTabs recycles idle bare /app tabs faster via bareAppIdleMs without touching active /app/<id> tabs
  const nowTs = Date.now();
  const bareClient = Object.create(CdpClient.prototype);
  const closedIds = [];
  bareClient.readWorkerState = async () => ({
    mode: "worker",
    windowId: 1,
    tabs: {
      "gemini:bare": { targetId: "b1", url: "https://gemini.google.com/app", lastUsedAt: nowTs - 12 * 60 * 1000 },
      "gemini:real": { targetId: "r1", url: "https://gemini.google.com/app/thread99", lastUsedAt: nowTs - 12 * 60 * 1000 },
    },
  });
  bareClient.writeWorkerState = async () => {};
  bareClient.listPages = async () => [
    { targetId: "b1", url: "https://gemini.google.com/app", title: "Google Gemini" },
    { targetId: "r1", url: "https://gemini.google.com/app/thread99", title: "Real Thread" },
  ];
  bareClient._probeTabBusyState = async () => "idle";
  bareClient.closeTab = async (id) => { closedIds.push(id); };
  const barePrune = await bareClient.pruneIdleWorkerTabs({ idleMs: 45 * 60 * 1000, bareAppIdleMs: 10 * 60 * 1000, nowMs: nowTs });
  assert.deepEqual(closedIds, ["b1"]);
  assert.equal(barePrune.closed.length, 1);
  assert.equal(barePrune.kept.some((k) => k.targetId === "r1" && k.reason === "within_ttl"), true);
});

test("orchestrationMode config validation and wait instruction guardrails", async () => {
  const { buildPendingWaitInstruction, resolveOrchestrationMode } = await import("../src/drivers/gemini-web.mjs");
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-orch-test-"));
  const cfgPath = path.join(tmpDir, "config.json");
  const prevEnv = process.env.GWB_ORCHESTRATION_MODE;
  try {
    delete process.env.GWB_ORCHESTRATION_MODE;
    assert.equal(resolveOrchestrationMode({}), "cloud-first");
    assert.equal(resolveOrchestrationMode({ orchestrationMode: "hybrid" }), "hybrid");
    process.env.GWB_ORCHESTRATION_MODE = "hybrid";
    assert.equal(resolveOrchestrationMode({ orchestrationMode: "cloud-first" }), "hybrid");
    delete process.env.GWB_ORCHESTRATION_MODE;

    const saved = await updateConfig({ orchestrationMode: "hybrid" }, { configFile: cfgPath });
    assert.equal(saved.orchestrationMode, "hybrid");
    const back = await updateConfig({ orchestrationMode: "cloud-first" }, { configFile: cfgPath });
    assert.equal(back.orchestrationMode, "cloud-first");
    await assert.rejects(() => updateConfig({ orchestrationMode: "invalid" }, { configFile: cfgPath }), /Invalid orchestrationMode/);

    const cloudNote = buildPendingWaitInstruction({ waitCommand: 'gwb gemini-wait --session "demo"', mode: "cloud-first", prefix: "Deep Research started." });
    assert.match(cloudNote, /END YOUR TURN immediately/);
    assert.match(cloudNote, /local agent subagents/);
    assert.match(cloudNote, /Gemini Web Task native cloud subagents/);

    const hybridNote = buildPendingWaitInstruction({ waitCommand: 'gwb gemini-wait --session "demo"', mode: "hybrid" });
    assert.match(hybridNote, /Hybrid mode/);
    assert.match(hybridNote, /still consume local quota/);
  } finally {
    if (prevEnv === undefined) delete process.env.GWB_ORCHESTRATION_MODE;
    else process.env.GWB_ORCHESTRATION_MODE = prevEnv;
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
