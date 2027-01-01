#!/usr/bin/env node
import { flowExportAsset, flowGenerateImage, flowGenerateVideo, flowRemoveBackground, flowRunQuickTool, inspectFlow } from "./drivers/flow.mjs";
import { flowMusicDownloadExisting, flowMusicGenerate, getFlowMusicCredits } from "./drivers/flowmusic.mjs";
import { listDriveFolderWeb, pullFromDriveWeb, resolveEffectiveDriveFolderPath, uploadFilesToDriveWeb } from "./drivers/gdrive-web.mjs";
import { uploadFilesViaRclone } from "./drivers/rclone-gdrive.mjs";
import { confirmDeepResearchPlan, confirmGeminiTaskCard, downloadGeminiArtifacts, pollGeminiSession, resolveAutoApprove, runGeminiBatch, runGeminiWeb, stopGeminiGeneration, waitForGeminiSession, waitForGeminiSessions } from "./drivers/gemini-web.mjs";
import { askNotebook, exportNotebookStudioArtifacts, generateNotebookStudioArtifacts, inspectNotebook, inspectNotebookStudio, setNotebookInstructions, uploadNotebookSources } from "./drivers/notebook.mjs";
import { applyChangesToRepo } from "./lib/apply.mjs";
import { CdpClient, readChromeWsUrl, resolveChromeProfile, resolvePersistCdp, resolveWindowMode } from "./lib/cdp.mjs";
import { CLI_VERSION, asBool, asList, asNum, asPathList, parseArgs, resolvePromptOption } from "./lib/cli-args.mjs";
import { ensureDaemonRunning, getDaemonStatus, stopDaemon } from "./lib/daemon.mjs";
import { runDoctor } from "./lib/doctor.mjs";
import { readLockStatus, withBridgeLock } from "./lib/lock.mjs";
import { runAudioMaster, runStandeeCutout } from "./lib/media.mjs";
import { packRepository, syncPackedFilesToGdrive } from "./lib/pack.mjs";
import { ALLOWED_CONFIG_KEYS, deleteSession, getStatePaths, getSurfaceCooldown, listSessions, loadConfig, loadConfigSync, pruneBareGeminiSessions, redactConfigForDisplay, unsetConfigKey, updateConfig } from "./lib/state.mjs";

function printHelp() {
  console.log(`google-web-bridge (gwb) — Zero-new-profile CLI for Gemini Web, Notebook, Flow, and Flow Music

Commands:
  doctor [--smoke] [--model fast] [--thinking low] [--timeout 90000]
                                          Run the 3-step onboarding check (add --smoke for an incognito Gemini "OK" test)
  status                                  Inspect auto-detected Chrome port, CDP daemon, worker window, tabs, lock, and sessions
  config [get|set <key> <val>|unset <key>]
                                          Read/write ~/.google-web-bridge/config.json (shared by MCP, CLI, and daemon)
  daemon [status|start|stop|restart]      Manage the single-instance local CDP multiplexer daemon (prevents repeated popups)
  worker-close                            Close the dedicated same-profile background Chrome worker window
  worker-prune [--idle-min 10] [--all-idle] [--force-stale-min <n>] [--session <key>] [--dry-run]
                                          Close idle/completed zombie tabs inside the worker pool (never touches active tasks or personal tabs)
  worker-rescue [--no-open]               Rescue any abnormally tiny, off-screen, or corner-trapped user Chrome windows
  sessions [--surface ...] [--prefix ...] [--prune-bare [--execute]]
                                          List saved cross-agent session handoff entries (or prune legacy bare /app entries)
  session-delete --key <sessionKey>       Delete a saved session entry
  --version | -v                          Print CLI version

  pack --repo <dir> [--out <dir>] [--format zip|txt|both] [--max-file-bytes 2097152] [--max-txt-file-bytes 524288]
       [--extra-ignore /data ...] [--no-gitignore] [--git-tracked-only] [--gdrive] [--gdrive-folder ai-collab/foo]
  drive-upload --file <path> [--file ...] [--folder ai-collab/foo] [--folder-url <url>] [--channel auto|rclone|web|cli]
  drive-list [--folder ai-collab/foo] [--folder-url <url>]
  drive-pull --url <driveUrlOrId> [--file-name <name>] [--out-dir <dir>]
  repo-apply --source <zipOrDir> --target <repoDir> [--execute] [--backup-dir <dir>]
  gemini (--prompt <text>|- | --prompt-file <path>) [--mode chat|task] [--model fast|thinking|pro|auto|hydrogen|helium|neon|carbon]
         [--thinking low|medium|high] [--tool none|deep_research|canvas|image|video|music] [--auto-confirm-dr]
         [--session <key>] [--url <url>] [--new] [--temporary] [--file <path> ...] [--no-wait] [--timeout <ms>]
         [--upload-timeout <ms>] [--wait-for-reset] [--max-reset-wait 5400000] [--ignore-cooldown] [--allow-over-concurrency]
         [--auto-approve|--no-auto-approve]
  gemini-batch --jsonl <path> [--out-dir <dir>] [--concurrency 2] [--mode chat|task] [--model thinking] [--thinking high]
               [--temporary] [--auto-approve|--no-auto-approve]
  gemini-poll [--session <key>] [--url <url>] [--auto-approve|--no-auto-approve]
  gemini-download [--session <key>] [--url <url>] [--out-dir <dir>] [--file <name>] [--latest-only] [--timeout 180000]
                                          Download generated file cards (.zip/patches/reports) from a Gemini Task tab
  gemini-wait [--session <key> | --sessions <k1,k2,...>] [--wait-mode all|any] [--out-dir <dir>] [--download-dir <dir>]
              [--continue-on-error] [--url <url>] [--min-responses <n>] [--timeout 3600000] [--poll 4000] [--max-poll 15000]
              [--stall-timeout 900000] [--dr-stall-timeout 2700000] [--dr-chart-stall-timeout 1500000] [--stall-reload-ms 240000] [--max-page-error-retries 1] [--max-stall-reloads 2] [--no-auto-stop-on-stall] [--auto-confirm-dr]
              [--out <file>] [--auto-out-threshold 12000] [--preview 2000] [--keep-tab] [--notify] [--quiet] [--auto-approve|--no-auto-approve]
  gemini-stop [--session <key>] [--url <url>] [--close-tab]
                                          Click the Stop button to safely pause an active or stalled Gemini generation (add --close-tab to close its pooled tab)
  task-confirm [--session <key>] [--url <url>] [--decision allow|deny] [--expect <text>] [--index 0] [--wait]
  deep-research-confirm [--session <key>] [--url <url>] [--no-wait]

  notebook-inspect [--url <url>] [--session <key>]
  notebook-upload --file <path> [--file ...] [--url <url>] [--session <key>]
  notebook-instructions --text <instructions> [--url <url>] [--session <key>]
  notebook-ask (--prompt <text>|- | --prompt-file <path>) [--model fast|thinking|pro|hydrogen|helium|neon|carbon] [--thinking high]
               [--url <url>] [--session <key>]
  notebook-studio-inspect [--url <url>] [--session <key>]
  notebook-studio-generate --types audio_overview,slide_deck [--prompt <focus>] [--wait] [--url <url>] [--session <key>]
  notebook-studio-export [--out-dir <dir>] [--all] [--match <title>] [--url <url>] [--session <key>]

  flow-inspect [--url <url>] [--session <key>]
  flow-image --prompt <text> [--out-dir <dir>] [--filename <name>] [--model <name>] [--aspect 16:9] [--res 2K] [--thinking medium]
             [--count 1] [--ref <imgPath> ...] [--cutout] [--cutout-mode auto|grabcut|corner|white] [--dry-run]
  flow-video --prompt <text> [--out-dir <dir>] [--video-mode ingredients|frames] [--model "Omni 1.2 Flash"]
             [--aspect 16:9] [--res 720p] [--duration 8] [--max-credits 50] [--dry-run]
  flow-export [--url <editUrl>] [--out-dir <dir>] [--quality 2K|4K|8K] [--allow-paid]
  flow-remove-bg --image <path> [--prompt <keepDesc>] [--out-dir <dir>] [--filename <name>] [--dry-run]
  flow-quick-tool --tool <name> [--image <path>] [--ref <imgPath> ...] [--prompt <text>] [--out-dir <dir>] [--dry-run]

  music-credits
  music-generate --prompt <soundDesc> [--lyrics <text>] [--vocal] [--format wav|m4a|mp3]
                 [--out-dir <dir>] [--filename <name>] [--max-credits 20] [--dry-run]
  music-download [--url <songUrl>] [--out-dir <dir>] [--filename <name>] [--format wav|mp3|m4a|stems] [--split-stems]

  cutout --image <path> --out <path> [--bg-mode auto|white|corner|grabcut] [--tight-preset] [--white-border 0]
  master --bgm <path> --duration <sec> --out <path> [--vo <wav>] [--sfx <wav>] [--bgm-only] [--bgm-segments <json>]
`);
}

async function main() {
  const { cmd, opts, positionals } = parseArgs(process.argv.slice(2));
  if (cmd === "help" || cmd === "--help" || cmd === "-h" || asBool(opts.help, false) || asBool(opts.h, false)) {
    printHelp();
    return;
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(`google-web-bridge v${CLI_VERSION}`);
    return;
  }
  const autoApproveOpt = opts["no-auto-approve"]
    ? false
    : opts["auto-approve"] !== undefined
      ? asBool(opts["auto-approve"])
      : undefined;

  let result;
  switch (cmd) {
    case "doctor":
      result = await runDoctor({
        smoke: asBool(opts.smoke, false),
        model: opts.model || "fast",
        thinking: opts.thinking || "low",
        timeoutMs: asNum(opts.timeout, 90000),
      });
      if (result && result.ok === false) {
        process.exitCode = 1;
      }
      break;
    case "config": {
      const sub = (positionals[0] || "get").toLowerCase();
      if (sub === "get" || sub === "list") {
        result = {
          ok: true,
          configFile: getStatePaths().configFile,
          allowedKeys: [...ALLOWED_CONFIG_KEYS],
          config: redactConfigForDisplay(await loadConfig()),
        };
      } else if (sub === "set") {
        const key = positionals[1] || opts.key;
        const rawVal = positionals[2] !== undefined ? positionals[2] : opts.value;
        if (!key || rawVal === undefined) {
          throw new Error(`Usage: gwb config set <key> <value>. Allowed keys: ${[...ALLOWED_CONFIG_KEYS].join(", ")}`);
        }
        result = { ok: true, configFile: getStatePaths().configFile, config: redactConfigForDisplay(await updateConfig({ [key]: rawVal })) };
      } else if (sub === "unset" || sub === "delete" || sub === "rm") {
        const key = positionals[1] || opts.key;
        if (!key) throw new Error("Usage: gwb config unset <key>");
        result = { ok: true, configFile: getStatePaths().configFile, config: redactConfigForDisplay(await unsetConfigKey(key)) };
      } else {
        throw new Error(`Unknown config subcommand: ${sub}. Use get|set|unset.`);
      }
      break;
    }
    case "daemon": {
      const sub = (positionals[0] || "status").toLowerCase();
      if (sub === "status") {
        result = { ok: true, daemon: await getDaemonStatus() };
      } else if (sub === "start") {
        const started = await ensureDaemonRunning();
        result = { ok: true, started: started.started, daemon: started.status };
      } else if (sub === "stop") {
        result = { ok: true, ...(await stopDaemon()) };
      } else if (sub === "restart") {
        await stopDaemon();
        const started = await ensureDaemonRunning();
        result = { ok: true, restarted: true, daemon: started.status };
      } else {
        throw new Error(`Unknown daemon subcommand: ${sub}. Use status|start|stop|restart.`);
      }
      break;
    }
    case "status": {
      const wsInfo = readChromeWsUrl();
      const lock = await readLockStatus("chrome-bridge");
      const sessions = await listSessions();
      const cdp = await CdpClient.acquire();
      try {
        const pages = await cdp.listPages();
        const workerWindow = await cdp.getWorkerWindowInfo();
        const daemon = await getDaemonStatus().catch(() => null);
        const [geminiCooldown, drCooldown] = await Promise.all([
          getSurfaceCooldown("gemini-web").catch(() => null),
          getSurfaceCooldown("gemini-web-dr").catch(() => null),
        ]);
        const activeCooldowns = {};
        if (geminiCooldown) activeCooldowns["gemini-web"] = geminiCooldown;
        if (drCooldown) activeCooldowns["gemini-web-dr"] = drCooldown;
        const googleTabs = pages.filter((p) =>
          /(gemini\.google\.com|notebooklm\.google\.com|notebook\.google\.com|flow\.google\.com|flowmusic\.app|drive\.google\.com)/i.test(p.url)
        );
        result = {
          ok: true,
          nodeVersion: process.version,
          chromePort: wsInfo.port,
          viaDaemon: Boolean(cdp.meta?.viaDaemon),
          daemon,
          persistCdp: resolvePersistCdp(),
          autoApproveDefault: resolveAutoApprove(),
          windowMode: resolveWindowMode(),
          chromeProfile: resolveChromeProfile(),
          config: redactConfigForDisplay(loadConfigSync()),
          activeCooldowns,
          workerWindow,
          totalOpenTabs: pages.length,
          googleTabs,
          lock,
          savedSessionCount: sessions.length,
          statePaths: getStatePaths(),
        };
      } finally {
        await cdp.release();
      }
      break;
    }
    case "worker-rescue": {
      const cdp = await CdpClient.acquire();
      try {
        result = await cdp.rescueOffscreenUserWindows({ openIfNone: !asBool(opts["no-open"], false) });
      } finally {
        await cdp.release();
      }
      break;
    }
    case "worker-close":
      result = await withBridgeLock("chrome-bridge", { surface: "bridge", action: "close-worker" }, async () => {
        const cdp = await CdpClient.acquire();
        try {
          return { ok: true, ...(await cdp.closeWorkerWindow()) };
        } finally {
          await cdp.release();
        }
      });
      break;
    case "worker-prune":
      result = await withBridgeLock("chrome-bridge", { surface: "bridge", action: "prune-worker" }, async () => {
        const cdp = await CdpClient.acquire();
        try {
          const idleMin = opts["idle-min"] !== undefined ? asNum(opts["idle-min"]) : 10;
          const forceStaleMin = opts["force-stale-min"] !== undefined ? asNum(opts["force-stale-min"]) : 0;
          const sessionKeys = asList(opts.session).flatMap((s) => String(s).split(",").map((x) => x.trim()).filter(Boolean));
          return await cdp.pruneIdleWorkerTabs({
            idleMs: Math.max(0, Number(idleMin) || 0) * 60 * 1000,
            allIdle: asBool(opts["all-idle"], false),
            forceStaleMs: Math.max(0, Number(forceStaleMin) || 0) * 60 * 1000,
            sessionKeys: sessionKeys.length > 0 ? sessionKeys : null,
            closeLastMainSlot: asBool(opts["close-last"], false),
            dryRun: asBool(opts["dry-run"], false),
          });
        } finally {
          await cdp.release();
        }
      });
      break;
    case "drive-upload": {
      const files = asPathList(opts.file);
      const folderUrl = opts["folder-url"];
      const folderPath = resolveEffectiveDriveFolderPath({ folderPath: opts.folder, folderUrl });
      const channel = (opts.channel || "auto").toLowerCase();
      const timeoutMs = opts.timeout !== undefined ? asNum(opts.timeout) : undefined;
      const webOpts = { files, folderPath, folderUrl, ...(timeoutMs ? { timeoutMs } : {}) };
      if (channel === "rclone") {
        result = await uploadFilesViaRclone(webOpts);
      } else if (channel === "web") {
        result = await uploadFilesToDriveWeb(webOpts);
      } else if (channel === "cli") {
        result = await syncPackedFilesToGdrive(files, folderPath, { folderUrl, timeoutMs });
      } else {
        const rcloneRes = await uploadFilesViaRclone(webOpts);
        if (rcloneRes?.ok) {
          result = rcloneRes;
        } else if (
          rcloneRes?.code === "SECRET_FILE_BLOCKED" ||
          rcloneRes?.code === "INVALID_ARGUMENT" ||
          rcloneRes?.code === "FILE_NOT_FOUND"
        ) {
          result = rcloneRes;
        } else {
          const cliRes = await syncPackedFilesToGdrive(files, folderPath, {
            folderUrl,
            timeoutMs: Math.min(25000, timeoutMs || 25000),
          });
          if (cliRes?.ok) {
            result = { ...cliRes, channel: "gdrive-cli", rcloneFallbackError: rcloneRes?.error || null };
          } else if (cliRes?.code === "SECRET_FILE_BLOCKED" || cliRes?.code === "INVALID_ARGUMENT" || cliRes?.code === "FILE_NOT_FOUND") {
            result = cliRes;
          } else {
            const webRes = await uploadFilesToDriveWeb(webOpts);
            result = { ...webRes, rcloneFallbackError: rcloneRes?.error || null, cliFallbackError: cliRes?.error || null };
          }
        }
      }
      break;
    }
    case "drive-list":
      result = await listDriveFolderWeb({
        folderUrl: opts["folder-url"],
        folderPath: opts.folder,
      });
      break;
    case "drive-pull":
      result = await pullFromDriveWeb({
        driveUrlOrId: opts.url || opts.id,
        fileName: opts["file-name"],
        outDir: opts["out-dir"],
      });
      break;
    case "repo-apply":
      result = await applyChangesToRepo({
        sourcePath: opts.source,
        targetRepoPath: opts.target,
        dryRun: !asBool(opts.execute, false),
        backupDir: opts["backup-dir"],
        stripPrefix: !asBool(opts["no-strip-prefix"], false),
        onlyPaths: opts.only ? asList(opts.only) : null,
      });
      break;
    case "sessions":
      if (asBool(opts["prune-bare"], false)) {
        result = { ok: true, ...(await pruneBareGeminiSessions({ dryRun: !asBool(opts.execute, false) })) };
      } else {
        result = { ok: true, sessions: await listSessions({ surface: opts.surface, prefix: opts.prefix }) };
      }
      break;
    case "session-delete":
      result = { ok: true, deleted: await deleteSession(opts.key) };
      break;
    case "pack":
      result = {
        ok: true,
        ...(await packRepository({
          repoPath: opts.repo,
          outDir: opts.out,
          projectName: opts.name,
          format: opts.format || "both",
          maxShardBytes: asNum(opts["max-shard-bytes"], 850000),
          maxFileBytes: asNum(opts["max-file-bytes"], 2 * 1024 * 1024),
          maxTxtFileBytes: opts["max-txt-file-bytes"] !== undefined ? asNum(opts["max-txt-file-bytes"]) : null,
          extraIgnoreDirs: asPathList(opts["extra-ignore"]),
          useGitignore: !asBool(opts["no-gitignore"], false),
          gitTrackedOnly: asBool(opts["git-tracked-only"], false),
          syncToGdrive: asBool(opts.gdrive, false),
          gdriveFolder: opts["gdrive-folder"] || null,
        })),
      };
      break;
    case "gemini":
      result = await runGeminiWeb({
        prompt: resolvePromptOption(opts),
        sessionKey: opts.session || null,
        conversationUrl: opts.url || null,
        newChat: asBool(opts.new, false),
        temporary: asBool(opts.temporary, false),
        mode: opts.mode || "chat",
        model: opts.model || null,
        thinking: opts.thinking || "high",
        tool: opts.tool || "none",
        files: asPathList(opts.file),
        wait: !asBool(opts["no-wait"], false),
        timeoutMs: asNum(opts.timeout, 240000),
        uploadTimeoutMs: asNum(opts["upload-timeout"], undefined),
        autoApprove: autoApproveOpt,
        autoConfirmDeepResearch: asBool(opts["auto-confirm-dr"], false),
        waitForReset: asBool(opts["wait-for-reset"], false),
        maxResetWaitMs: asNum(opts["max-reset-wait"], 90 * 60 * 1000),
        ignoreCooldown: asBool(opts["ignore-cooldown"], false),
        allowOverConcurrency: asBool(opts["allow-over-concurrency"], false),
        keepTabOpen: !asBool(opts["close-tab"], false),
        agent: "cli",
      });
      break;
    case "gemini-batch":
      result = await runGeminiBatch({
        jsonlPath: opts.jsonl,
        outDir: opts["out-dir"],
        concurrency: asNum(opts.concurrency, 2),
        mode: opts.mode || "chat",
        model: opts.model || "neon",
        thinking: opts.thinking || "high",
        temporary: asBool(opts.temporary, false),
        timeoutMs: asNum(opts.timeout, 240000),
        autoApprove: autoApproveOpt,
        closeTabsOnComplete: !asBool(opts["keep-tabs"], false),
        agent: "cli",
      });
      break;
    case "gemini-poll":
      result = await pollGeminiSession({ sessionKey: opts.session, conversationUrl: opts.url, autoApprove: autoApproveOpt });
      break;
    case "gemini-download":
      result = await downloadGeminiArtifacts({
        sessionKey: opts.session || null,
        conversationUrl: opts.url || null,
        outDir: opts["out-dir"] || opts.out || null,
        fileName: opts.file || opts.name || null,
        latestTurnOnly: asBool(opts["latest-only"], false),
        timeoutMs: asNum(opts.timeout, 180000),
      });
      if (result && result.ok === false && !result.partialOk) {
        process.exitCode = 1;
      }
      break;
    case "gemini-wait": {
      const quiet = asBool(opts.quiet, false);
      const explicitSessions = asList(opts.sessions).flatMap((s) => String(s).split(",").map((x) => x.trim()).filter(Boolean));
      const sessionArgs = Array.isArray(opts.session)
        ? opts.session.map((x) => String(x).trim()).filter(Boolean)
        : opts.session && explicitSessions.length > 0
          ? [String(opts.session).trim()].filter(Boolean)
          : [];
      const multiSessions = [...new Set([...explicitSessions, ...sessionArgs])];
      const progressFn = quiet
        ? null
        : (ev) => {
            const parts = [`[gwb wait ${ev.elapsedSec}s]`];
            if (ev.sessionKey) parts.push(`session=${JSON.stringify(ev.sessionKey)}`);
            parts.push(ev.state);
            if (ev.planStep) parts.push(`plan=${JSON.stringify(ev.planStep)}`);
            if (ev.respCount !== undefined) parts.push(`resp=${ev.respCount}`);
            if (ev.responseChars !== undefined) parts.push(`chars=${ev.responseChars}`);
            if (ev.subagentsRunning) parts.push("subagents=running");
            if (ev.pendingCards) parts.push(`cards=${ev.pendingCards}`);
            if (ev.autoApproved) parts.push(`approved=${ev.autoApproved}`);
            if (ev.settledCount !== undefined && ev.totalCount !== undefined) parts.push(`(${ev.settledCount}/${ev.totalCount})`);
            if (ev.attempt) parts.push(`retry=${ev.attempt}/${ev.maxAttempts || 5}`);
            if (ev.error) parts.push(`err=${JSON.stringify(String(ev.error).slice(0, 100))}`);
            process.stderr.write(parts.join(" ") + "\n");
          };
      const sharedWaitOpts = {
        minResponses: opts["min-responses"] !== undefined ? asNum(opts["min-responses"]) : undefined,
        timeoutMs: asNum(opts.timeout, 3600000),
        pollMs: asNum(opts.poll, 4000),
        maxPollMs: asNum(opts["max-poll"], 15000),
        stallTimeoutMs: asNum(opts["stall-timeout"], 900000),
        drHardStallMs: opts["dr-stall-timeout"] !== undefined ? asNum(opts["dr-stall-timeout"]) : undefined,
        drChartStallMs: opts["dr-chart-stall-timeout"] !== undefined ? asNum(opts["dr-chart-stall-timeout"]) : undefined,
        stallReloadMs: opts["stall-reload-ms"] !== undefined ? asNum(opts["stall-reload-ms"]) : undefined,
        maxStallReloadRetries: opts["max-stall-reloads"] !== undefined ? asNum(opts["max-stall-reloads"]) : undefined,
        autoStopOnStall: !asBool(opts["no-auto-stop-on-stall"], false),
        maxPageErrorRetries: asNum(opts["max-page-error-retries"], 1),
        downloadDir: opts["download-dir"] || null,
        autoOutThresholdChars: asNum(opts["auto-out-threshold"], 12000),
        previewChars: asNum(opts.preview, 2000),
        notify: asBool(opts.notify, false),
        closeTabOnComplete: !asBool(opts["keep-tab"], false),
        autoApprove: autoApproveOpt,
        autoConfirmDeepResearch: asBool(opts["auto-confirm-dr"], false),
        onProgress: progressFn,
      };
      if (multiSessions.length > 0) {
        result = await waitForGeminiSessions({
          ...sharedWaitOpts,
          sessionKeys: multiSessions,
          waitMode: opts["wait-mode"] || "all",
          stopOnActionRequired: !asBool(opts["continue-on-error"], false),
          outDir: opts["out-dir"] || null,
        });
      } else {
        result = await waitForGeminiSession({
          ...sharedWaitOpts,
          sessionKey: opts.session || null,
          conversationUrl: opts.url || null,
          outFile: opts.out || null,
        });
      }
      if (typeof result?.exitCode === "number" && result.exitCode !== 0) {
        process.exitCode = result.exitCode;
      }
      break;
    }
    case "gemini-stop":
      result = await stopGeminiGeneration({
        sessionKey: opts.session || null,
        conversationUrl: opts.url || null,
        closeTab: asBool(opts["close-tab"], false),
      });
      break;
    case "task-confirm":
      result = await confirmGeminiTaskCard({
        sessionKey: opts.session || null,
        conversationUrl: opts.url || null,
        decision: opts.decision || "allow",
        expectedText: opts.expect || null,
        cardIndex: asNum(opts.index, 0),
        wait: asBool(opts.wait, false),
        timeoutMs: asNum(opts.timeout, 240000),
        autoApprove: autoApproveOpt,
      });
      break;
    case "deep-research-confirm":
      result = await confirmDeepResearchPlan({
        sessionKey: opts.session,
        conversationUrl: opts.url,
        wait: !asBool(opts["no-wait"], false),
        timeoutMs: asNum(opts.timeout, 420000),
      });
      break;
    case "notebook-inspect":
      result = await inspectNotebook({ notebookUrl: opts.url, sessionKey: opts.session });
      break;
    case "notebook-upload":
      result = await uploadNotebookSources({ notebookUrl: opts.url, sessionKey: opts.session, files: asPathList(opts.file) });
      break;
    case "notebook-instructions":
      result = await setNotebookInstructions({ notebookUrl: opts.url, sessionKey: opts.session, instructions: opts.text });
      break;
    case "notebook-ask":
      result = await askNotebook({
        prompt: resolvePromptOption(opts),
        notebookUrl: opts.url,
        sessionKey: opts.session,
        model: opts.model || "neon",
        thinking: opts.thinking || "high",
        wait: !asBool(opts["no-wait"], false),
        timeoutMs: asNum(opts.timeout, 240000),
        agent: "cli",
      });
      break;
    case "notebook-studio-inspect":
      result = await inspectNotebookStudio({ notebookUrl: opts.url, sessionKey: opts.session });
      break;
    case "notebook-studio-generate":
      result = await generateNotebookStudioArtifacts({
        notebookUrl: opts.url,
        sessionKey: opts.session,
        types: asList(opts.types || "audio_overview"),
        prompt: resolvePromptOption(opts) || null,
        wait: asBool(opts.wait, false),
        timeoutMs: asNum(opts.timeout, 420000),
      });
      break;
    case "notebook-studio-export":
      result = await exportNotebookStudioArtifacts({
        notebookUrl: opts.url,
        sessionKey: opts.session,
        outDir: opts["out-dir"],
        all: opts.all !== undefined ? asBool(opts.all, true) : true,
        matchTitle: opts.match || null,
      });
      break;
    case "flow-inspect":
      result = await inspectFlow({ projectUrl: opts.url, sessionKey: opts.session });
      break;
    case "flow-image":
      result = await flowGenerateImage({
        prompt: resolvePromptOption(opts),
        projectUrl: opts.url,
        sessionKey: opts.session,
        outDir: opts["out-dir"],
        filename: opts.filename,
        model: opts.model || null,
        aspect: opts.aspect || "16:9",
        resolution: opts.res || "2K",
        thinking: opts.thinking || "medium",
        count: asNum(opts.count, 1),
        refImages: asPathList(opts.ref),
        maxCredits: asNum(opts["max-credits"], 0),
        dryRun: asBool(opts["dry-run"], false),
        cutout: asBool(opts.cutout, false),
        cutoutMode: opts["cutout-mode"] || "auto",
        tightPreset: opts["tight-preset"] !== undefined ? asBool(opts["tight-preset"], true) : undefined,
        forStandeeFactory: asBool(opts["for-standee-factory"], true),
        whiteBorder: asNum(opts["white-border"], 0),
      });
      break;
    case "flow-video":
      result = await flowGenerateVideo({
        prompt: resolvePromptOption(opts),
        projectUrl: opts.url,
        sessionKey: opts.session,
        outDir: opts["out-dir"],
        filename: opts.filename,
        videoMode: opts["video-mode"] || "ingredients",
        model: opts.model || "Omni 1.2 Flash",
        aspect: opts.aspect || "16:9",
        resolution: opts.res || "720p",
        durationSec: asNum(opts.duration, 8),
        count: asNum(opts.count, 1),
        refImages: asPathList(opts.ref),
        maxCredits: asNum(opts["max-credits"], 50),
        dryRun: opts["dry-run"] !== undefined ? asBool(opts["dry-run"]) : opts.execute !== undefined ? !asBool(opts.execute, true) : false,
      });
      break;
    case "flow-export":
      result = await flowExportAsset({
        editUrl: opts.url,
        outDir: opts["out-dir"],
        quality: opts.quality || "2K",
        allowPaidUpscale: asBool(opts["no-allow-paid"], false) ? false : opts["allow-paid"] !== undefined ? asBool(opts["allow-paid"], false) : false,
      });
      break;
    case "flow-remove-bg":
      result = await flowRemoveBackground({
        image: opts.image,
        keepPrompt: resolvePromptOption(opts) || "",
        outDir: opts["out-dir"],
        filename: opts.filename,
        dryRun: asBool(opts["dry-run"], false),
      });
      break;
    case "flow-quick-tool":
      result = await flowRunQuickTool({
        tool: opts.tool,
        image: opts.image,
        refImages: asPathList(opts.ref),
        prompt: resolvePromptOption(opts) || "",
        outDir: opts["out-dir"],
        filename: opts.filename,
        maxCredits: asNum(opts["max-credits"], undefined),
        dryRun: opts["dry-run"] !== undefined ? asBool(opts["dry-run"]) : opts.execute !== undefined ? !asBool(opts.execute, true) : false,
        timeoutMs: asNum(opts.timeout, 240000),
      });
      break;
    case "music-credits":
      result = await getFlowMusicCredits();
      break;
    case "music-generate":
      result = await flowMusicGenerate({
        prompt: resolvePromptOption(opts),
        lyrics: opts.lyrics || "",
        instrumental: !asBool(opts.vocal, false),
        sessionKey: opts.session,
        outDir: opts["out-dir"],
        filename: opts.filename,
        format: opts.format || "wav",
        maxCredits: asNum(opts["max-credits"], 20),
        dryRun: opts["dry-run"] !== undefined ? asBool(opts["dry-run"]) : opts.execute !== undefined ? !asBool(opts.execute, true) : false,
      });
      break;
    case "music-download":
      result = await flowMusicDownloadExisting({
        songUrl: opts.url,
        outDir: opts["out-dir"],
        filename: opts.filename,
        format: opts.format || "wav",
        triggerSplitStems: asBool(opts["split-stems"], false),
      });
      break;
    case "cutout":
      result = {
        ok: true,
        ...(await runStandeeCutout({
          image: opts.image,
          jsonFile: opts["json-file"],
          fromStepOutput: opts["from-step-output"],
          outRaw: opts["out-raw"],
          outCutout: opts.out,
          bgMode: opts["bg-mode"] || "auto",
          threshold: asNum(opts.threshold, 240),
          tolerance: asNum(opts.tolerance, 16.0),
          feather: asNum(opts.feather, 1.25),
          trim: !asBool(opts["no-trim"], false),
          pad: asNum(opts.pad, 8),
          whiteBorder: asNum(opts["white-border"], 0),
          borderColor: opts["border-color"] || "#FBF8F1",
          tightPreset: asBool(opts["tight-preset"], false),
          forStandeeFactory: asBool(opts["for-standee-factory"], false),
        })),
      };
      break;
    case "master":
      result = {
        ok: true,
        ...(await runAudioMaster({
          bgm: opts.bgm,
          bgmSegments: opts["bgm-segments"],
          bgmStart: asNum(opts["bgm-start"], 0),
          loopXfade: asNum(opts["loop-xfade"], 2.5),
          vo: opts.vo,
          sfx: opts.sfx,
          duration: asNum(opts.duration),
          out: opts.out,
          bgmTrimDb: asNum(opts["bgm-trim-db"], -14.0),
          sfxTrimDb: asNum(opts["sfx-trim-db"], -4.2),
          voTargetLufs: asNum(opts["vo-target-lufs"], -15.0),
          bgmOnly: asBool(opts["bgm-only"], false),
          keepTemp: asBool(opts["keep-temp"], false),
        })),
      };
      break;
    default:
      throw new Error(`Unknown command: ${cmd}. Run 'gwb help'.`);
  }

  if (result && result.ok === false && !process.exitCode) {
    process.exitCode = 1;
  }
  console.log(JSON.stringify(result, null, 2));
}

main()
  .catch((err) => {
    console.error(JSON.stringify({ ok: false, code: err?.code || "CLI_ERROR", error: err?.message || String(err), details: err?.details }, null, 2));
    process.exitCode = 1;
  })
  .finally(async () => {
    await CdpClient.closeShared().catch(() => {});
  });
