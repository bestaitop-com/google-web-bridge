---
name: google-web-bridge
description: Route AI coding assistants cleanly across google-web-bridge MCP (daily typed calls) and gwb CLI (doctor, daemon, zero-token gwb gemini-wait background wakeup, gemini-stop) for Gemini Web (Chat/Task/Deep Research/Canvas), Google Drive sync, NotebookLM, Google Flow, and Flow Music using your logged-in Chromium browser.
---

# `google-web-bridge` Operating Skill (MCP + `gwb` CLI Dual-Entry Workflow)

Use this skill whenever **Antigravity, Codex, Claude Code, Cursor, or OpenCode** drives `google-web-bridge` over the user's already-signed-in Chromium browser (`DevToolsActivePort`) — with **zero new Chrome profile**, **zero cookie extraction**, and **zero private RPCs**.

## 1. Dual-Entry Routing Rule (Saves 70%–80% Local AI Tokens)

Both entry points share the same driver core, but each wins on different jobs. **Installing all 3 pieces together (MCP Server + global `gwb` CLI + this `SKILL.md`) saves 70%–80% of local LLM tokens** on long tasks because it eliminates timer-loop polling (~75% of wasted turns) and prevents huge reports from flooding context.

| Task | Use This Entry | Why |
| :--- | :--- | :--- |
| **Normal prompts, Task launches (`wait: false`), `repo_pack`, Drive ops, Notebook, Flow, Flow Music, cutout/audio tools (~95% of calls)** | **MCP Server (`google-web-bridge`)** | Strong `zod` schemas, long-lived in-process CDP handle (`GWB_PERSIST_CDP=1`), zero Windows/POSIX shell quoting or CJK encoding bugs, zero extra shell approval prompts. |
| **Initial setup check, shared config & smoke test** | **CLI: `gwb doctor` / `gwb doctor --smoke` / `gwb config set`** | Works independently outside MCP; `gwb config set devtoolsPortFile "<path>"` keeps MCP, CLI, and restarted `gwb daemon` aligned under Option B2. |
| **Multiplexed daemon lifecycle (especially Windows + Main Chrome)** | **CLI: `gwb daemon status \| start \| stop \| restart`** | Keeps one shared upstream Chrome WebSocket across all agents and CLI calls (on Windows, start from a normal interactive terminal if agent shells kill children on exit via `KILL_ON_JOB_CLOSE`). |
| **Waiting on long Task / Deep Research / Carbon High runs (>2 min)** | **CLI in background shell: `gwb gemini-wait --session "<key>" --out "<file>" [--download-dir "<dir>"] --notify` (or `--sessions "k1,k2,..." --wait-mode all\|any --out-dir "<dir>" --notify`)** | **0 LLM tokens while waiting (saves 70%–80% tokens)**: adaptive `4s->15s` local polling, auto-approves confirmation cards within seconds, performs **early 4-min non-destructive silent tab reloads** for Chat/Task (and calmer **10-min, max 3×** reloads for active Deep Research) to heal frozen background SSE, protects active Deep Research (`正在研究 N 个网站…` / `为报告制作图表...`) from auto-Stop, auto-opens Deep Research Canvas report panels via trusted CDP click, auto-downloads `<generated-file>` `.zip` cards when `--download-dir` is set, protects running Tasks from mid-run quota bars, fails fast on page errors / auth expiry / hard rate limits (with parsed `resetAt`) / CAPTCHAs, saves full output atomically (auto-spills outputs `>12,000` chars), fires 1 desktop toast, and wakes the AI on exit. |
| **Downloading Task Mode `.zip` / generated file cards** | **MCP `gemini_web_download` or CLI `gwb gemini-download --session "<key>" --out-dir "<dir>"`** | Downloads `<generated-file>` cards directly from the worker tab via per-tab CDP `Page.setDownloadBehavior` (never touches personal Chrome downloads, never asks the user to click cards manually, and avoids wasting turns dumping 2,000-line diffs in chat). |
| **Manually pausing a stuck/runaway Gemini turn** | **CLI: `gwb gemini-stop --session "<key>"`** | Safely clicks the visible Stop button without closing the tab. |
| **Standalone local batch / CLI prompts / post-processing** | **CLI: `gwb gemini --prompt-file <path>`, `gwb gemini-batch`, `gwb cutout`, `gwb master`** | Pass multiline UTF-8/CJK prompts cleanly via `--prompt-file <path>` (or `--prompt -` stdin) with zero PowerShell quoting bugs — never write throwaway `scratch/*.mjs` wrapper scripts. |

**Anti-patterns — NEVER do these:**
- **NEVER loop `gemini_web_poll` with timers/sleep** after launching a long Task or Deep Research job. Submit with `wait: false` via MCP, launch `gwb gemini-wait ... --notify` as a background shell command (in Antigravity: `run_command` with `WaitMsBeforeAsync=500`, `NotificationTimeoutSeconds=3600`, `IsDaemon=false`), and **end your turn** so process exit wakes you automatically.
- **NEVER construct long or multi-line CJK prompts inline via `gwb gemini --prompt "..."`** (use MCP `gemini_web_run`, or CLI `--prompt-file <path>` / `--prompt -`).
- **Concurrent multi-task runs**: Submit new Tasks/DRs sequentially (wait for each `gemini_web_run(wait=false)` to return a permanent `/app/<id>` URL before launching the next), then **merge waiting into ONE `gwb gemini-wait --sessions "k1,k2,..."`** process instead of N separate waiters. Brand-new Gemini sessions automatically pace **>=50s apart** (`newChatPacingMs` = `50000` + `0–5s` jitter, configurable via `gwb config set newChatPacingMs <ms>` / `GWB_NEW_CHAT_PACING_MS`) to prevent Google `/sorry/` reCAPTCHA without capping total concurrency, while same-thread follow-ups stay fast (`2s`).

### Token-Saving Iron Rules (Prevent Cold-Cache Refill Cliffs)
1. **Light explore, early pack (`<60k` before handoff; `/compact` above `120k`)**: Cloud Carbon Task has its own Linux sandbox to read the full `.zip` — do NOT read dozens of repo files into the main AI context before `repo_pack`. Keep main context lean (`<60k`) before offloading; if main context is already `>120k` before launching long Tasks or batch Deep Research, suggest `/compact` first so post-wait cache expiry (`cache_read=0`) does not trigger a 200k+ refill cliff.
2. **Merge multi-session waits (`--wait-mode all` vs `any`)**:
   - **Independent parallel batches (e.g., 3–6 Deep Researches or parallel module audits)**: Use `gwb gemini-wait --sessions "k1,k2,k3" --out-dir "<dir>" --notify` (default `--wait-mode all`). Each finished session saves silently to disk; the main AI wakes **once** when all finish (or immediately if any hits `actionRequired`), eliminating N-1 cold-cache refill cliffs.
   - **Pipelined / follow-up-heavy batches (where finishing Task A needs an immediate Round 2 prompt while Task B keeps running)**: Pass `--wait-mode any`. The first finished session wakes the AI immediately while leaving the others running untouched in the cloud and returning `remainingWaitCommand` to resume watching the rest.
3. **Never swallow huge cloud reports (`>15 KB`) whole into a heavy main context**: Cloud reports auto-spill to `outFile`. For files `>15 KB`, inspect headings/conclusions via a quick outline/script or delegate extraction of actionable diffs/line numbers to a read-only subagent before applying fixes in the main session.

## 2. Mode, Model & Attachment Matrix

*Model alias mapping: Standard aliases work across all accounts (`pro` -> Ultra `carbon`, `thinking` -> Ultra `neon`, `fast` -> Ultra `hydrogen`). Ultra accounts may pass either alias.*

| Goal | Mode (`mode`) | Model (`model`) | Thinking (`thinking`) | Attachments |
| :--- | :--- | :--- | :--- | :--- |
| **Code audit/fixes needing live Linux sandbox tests (`pytest`, `go test`, `npm test`)** | `task` | `pro` (Ultra: `carbon`) | *(sandbox auto)* | `repo_pack(format="zip")` -> **`.zip`** via `files` or Drive |
| **Deep static code reading & architecture review** | `chat` | `pro` (Ultra: `carbon`) | `high` | `repo_pack(format="txt")` -> **sharded `.txt`** (`Chat` does NOT unpack `.zip`!) |
| **Industry research, docs synthesis, long reports** | `chat` | `thinking` (Ultra: `neon`) | `high` | Optional `tool="deep_research"` or `tool="canvas"` |
| **Fast checks / smoke verification without polluting history** | `chat` (`temporary: true`) | `fast` (Ultra: `hydrogen`) | `low` | Text-only (`temporary: true` is `chat`-only) |
| **Persistent source library (<=600 static docs/PDFs)** | `notebook_*` | `thinking` (Ultra: `neon`) | `high` | `notebook_upload_sources` (keep active Git repos on Google Drive) |

- **Native Task Mode multi-subagents (`mode="task"`) vs multi-Task parallelism**:
  - **Single-repo full audit (especially when editing code / producing a `.zip` patch)**: Prefer **ONE Carbon/Pro Task with explicit instructions to dispatch parallel native subagents** across orthogonal modules, then synthesize and produce one unified patch (preserves cross-module visibility, avoids merge conflicts on shared test files, and saves quota). The bridge tracks `<remy-subagents-status-row>` automatically so it waits for the final synthesis.
  - **Multiple independent repos / disjoint modules (or read-only audits where deterministic parallelism matters)**: Launch 2–3 separate Tasks (`>=50s` apart) and merge waiting into ONE `gwb gemini-wait --sessions "k1,k2,..." --wait-mode all`.
- **Note on `/agent` mode**: Gemini Web's `/agent` UI is a single continuous global thread without a model/thinking selector; keep using `mode="task"` (`/app`) for isolated, model-locked workflows.

## 3. Core Workflows & Task Sandbox Closed-Loop Rules

### A. Long Task Zero-Token Lifecycle (Clarify Scope -> Pack -> Submit -> Wait -> Verify)
0. **Always clarify scope & delivery mode first if the user did not state them**:
   - **Never silently shrink a full-repo audit into a diff-only audit (or vice versa).** If the user asks to "audit this" without specifying scope/depth, ask briefly to confirm:
     1) **Scope**: **Quick diff audit** (only recently changed files + direct callers, ~5–12 min) vs **Full-repo audit** (entire codebase);
     2) **Deliverable**: **Report-only findings list** (fastest, ~10–15 min full-repo, local AI applies edits) vs **Sandbox fix + tests + `.zip` patch** (full release checkup, ~12–20 min with fast-lane rules).
1. **Pack cleanly & inspect `warnings` / `skippedFiles`**:
   - Call `repo_pack(repoPath="<abs>", format="zip")` (inside Git repos `useGitignore: true` defaults to `git ls-files` + `.gitignore` so tracked folders like `src/.../data` or `src/.../build` are never swallowed; `.zip` single-file limit defaults to **`2 MB`**, `.txt` shards cap per-file inline text at `512 KB` with stub markers). When passing `extraIgnoreDirs`, prefix root-only folders with `"/"` (e.g. `"/data"`).
   - **Always inspect `skippedFiles.tooLarge`, `skippedFiles.ignoredDirs`, and `warnings`** returned by `repo_pack` (also written to `manifest.json`). If tests need any skipped file, re-pack with a higher `maxFileBytes` or anchored `extraIgnoreDirs` before uploading.
2. **Submit non-blocking with Task Sandbox Fast-Lane & Closed-Loop Iron Rules**:
   - Call `gemini_web_run(mode="task", model="pro", sessionKey="<proj>-audit", files=["<zipPath>"], wait=false, prompt="...")`.
   - Always embed these **Sandbox Fast-Lane & Green-Only rules** in Task code-audit/fix prompts (saves 30%–60% cloud wall time with zero quality loss):
     1. **Exact bootstrap & test command upfront**: Tell the sandbox the exact install/test command (e.g. `npm ci --ignore-scripts && npm test`) so it never wastes 4–5 steps probing toolchains/missing `node_modules`.
     2. **Targeted batch reading (no serial 800-line crawl of unrelated files)**: For diff audits, list exact target files and explicitly forbid reading unrelated modules/docs; for full-repo audits, instruct batch reading small files in one shell pass and dispatching **parallel native subagents** by module.
     3. **Cloud light-check, local full-suite (NEVER run heavy full-repo `-race` / multi-shard suites in the cloud sandbox)**: Cloud Linux sandboxes share constrained CPU (5–10× slower than a local workstation). Always pass explicit short test timeouts (e.g. `go test -timeout 90s`, `pytest --timeout=60`, `vitest --testTimeout=30000`) and run **only targeted package/changed-file tests + syntax/compile checks** in the sandbox — download the patch to the local machine and run full `-race` / multi-shard Vitest suites locally in 2–3 minutes instead of burning 2–4 hours in the cloud.
     4. **Concise report + downloadable `.patch` / `.zip` file card (NEVER chunk Base32 in chat)**: Cap the text summary at ~2,000 chars (severity table + root causes + test summary). Whenever edits touch `>3` files or `>200` diff lines, require the sandbox to emit a clean downloadable `.patch` or `.zip` file card (or upload to Drive) and fetch it in 1 step via `gwb gemini-download` (or `--download-dir`). **NEVER transfer patches by manually splitting `zlib+base32` chunks across chat turns.**
3. **Wait in background at 0 LLM tokens**:
   - **Prefer the exact `waitCommand` returned by MCP** (or omit `--min-responses` so `gwb gemini-wait` reads `session.expectedMinResponses` automatically — never hardcode `--min-responses 2` after multi-subagent turns!). Example: `gwb gemini-wait --session "<proj>-audit" --out "<tmp>/audit-r1.md" --notify` (tighten `--stall-timeout 600000` = 10 min on heavy compile/test runs; default `900000` = 15 min).
   - End your turn immediately and wait for process exit to wake you.
4. **Follow-up Round 2 on the same thread** (works from any connected AI client using the same `sessionKey`):
   - `gemini_web_run(sessionKey="<proj>-audit", wait=false, prompt="Round 2: ...")` -> run the returned `waitCommand` (e.g. `gwb gemini-wait --session "<proj>-audit" --out "<tmp>/audit-r2.md" --notify`).

### B. Deep Research Flow (One-Call Auto-Confirm Recommended)
- **Fast one-call launch (recommended for batch or autonomous research)**:
  1. Call `gemini_web_run(mode="chat", model="thinking", thinking="high", tool="deep_research", autoConfirmDeepResearch=true, wait=false, sessionKey="<topic>-dr", prompt="...")` (CLI: `gwb gemini --tool deep_research --auto-confirm-dr --no-wait --session "<topic>-dr" --prompt-file prompt.txt`).
  2. The bridge automatically waits for the research plan, clicks **Start research / 开始研究**, persists `expectedMinResponses`, and returns `status: "deep_research_started"` + `waitCommand` in a single LLM turn.
  3. Launch `gwb gemini-wait --session "<topic>-dr" --out "<tmp>/report.md" --notify` (or batch multiple topics with `--sessions "dr1,dr2,dr3" --out-dir "<tmp>/dr" --notify`). When Deep Research finishes, the bridge automatically opens the collapsed Canvas report card via trusted CDP click and extracts the full clean report body (no follow-up "paste the full report in chat" turn needed).
- **Deep Research best practices (sources, repos & concurrency)**:
  - **Model & sources**: Default to `model="thinking"` (Ultra: `neon`), `thinking="high"`, and keep **Sources (`来源`) on Google Search only** by default (never enable Gmail/Drive workspace search unless the user explicitly asks, to avoid leaking unrelated personal files into public research).
  - **Passing GitHub/local codebases**: Gemini Web disables `"导入代码"` inside Deep Research. For public repos, paste the GitHub URL directly in the prompt; for local/private repos, pack with `repo_pack(format="txt")` and attach via `files` (`↑ 文件`).
  - **Sweet-spot concurrency**: Run **2–3 Deep Research tasks concurrently** (hard ceiling <=4) and keep each prompt scoped to 3–4 focused sub-questions (~80–150 sources) to avoid 600+ site hangs or fallback errors.
- **Manual plan-review two-step flow** (only when you want to review/edit the plan before clicking Start): omit `autoConfirmDeepResearch`, inspect the returned `deep_research_plan_ready`, then call `gemini_deep_research_confirm(sessionKey="<topic>-dr", wait=false)` and track with `gwb gemini-wait`.

### C. Google Drive Sync & Safe Local Apply
- **Two-tier upload rule**:
  - Small/medium repo packs: `gdrive_upload` tries Antigravity's `gdrive` plugin CLI first and falls back to Chrome Drive Web automatically.
  - Multi-hundred-MB to multi-GB datasets/archives: use **`rclone`** configured for Google Drive rather than browser uploads.
- **Safe apply**: Always preview first with `repo_apply_changes(sourcePath=..., targetRepoPath=..., dryRun=true)` to check `added`/`modified`/`blocked`, then apply with `dryRun=false` (automatic timestamped pre-edit backup).

### D. Google Flow & Flow Music
- `flow_generate_image`, `flow_generate_video`, `flow_quick_tool`, `flow_export_asset` (`2K`/`4K`/`8K`), and `flowmusic_generate` auto-execute by default within `maxCredits` (`50` video / `20` music unless overridden). Pass `dryRun: true` (`--dry-run`) only for quote-only previews.
- Never run paid video/music generation inside onboarding checks; use `gwb doctor --smoke`.

## 4. Stall Auto-Pause & Abnormal-State Recovery Matrix

`gwb gemini-wait` exits with structured JSON (`status`, `exitCode`, `actionRequired`, `recovery`, `outFile`) and fires a desktop toast when `--notify` is set. Handle each exit status deterministically:

| Status | Exit Code | Automatic Action Taken | Next Step for AI / User |
| :--- | :--- | :--- | :--- |
| `completed` / `deep_research_plan_ready` | `0` | Output saved to `--out` (or auto-spilled to `~/.google-web-bridge/outputs/` if `>12,000` chars). | Read `outFile` (or `responseText`) and proceed (or call `gemini_deep_research_confirm`). |
| `stalled` | `3` | **Self-heals first**: performs an early non-destructive silent tab reload after `stallReloadMs` (default `240s` = 4 min) to recover frozen SSE without stopping; if still frozen at `stallTimeoutMs` (`900s` = 15 min), performs a final confirmation reload + `60s` recheck and then **auto-clicks Stop** (`autoStopped: true`). **Active Deep Research runs (`正在研究 N 个网站…` / `为报告制作图表...`) are exempt from auto-Stop** and only receive periodic silent reloads until complete. | **Pause automation & present `recovery.userChoices` to user** (with `url`, `planStep`, `activitySnippet`) so they choose how to proceed. |
| `page_error` | `4` | **Self-heals first**: silently clicks visible Retry/Regenerate once (`maxPageErrorRetries=1`); only exits & notifies if the error persists after retry (or no Retry button exists). | Present `recovery.userChoices` to user (check network/proxy, retry on same `sessionKey`, or switch model). |
| `auth_expired` | `2` | Stops immediately on Google Sign-In redirect and notifies user (cannot self-heal). | Present `recovery.userChoices` to user to sign in inside Chrome and resume. |
| `blocked_recaptcha` | `2` | Hard compliance halt on CAPTCHA / `/sorry/` / unusual traffic (cannot self-heal). | **Never attempt to bypass.** Present `recovery.userChoices` to user to resolve in visible Chrome. |
| `rate_limited` | `2` | Detects 2026 inline & Deep Research quota banners, parses `rateLimitResetAt` (`resetTimeText`), records shared cooldown in `pacing.json` (never false-kills already-streaming Tasks). | Wait until `rateLimitResetAt` (or re-run with `--wait-for-reset` to auto-sleep & resume), or switch model tier (`--ignore-cooldown`). |
| `awaiting_confirmation` | `2` | Paused because `autoApprove` was disabled or hit retry (`3`)/cap (`30`) limit. | Present `confirmationCards` + `recovery.userChoices`, resolve via `gemini_task_confirm`, then re-attach. |
| `browser_disconnected` | `4` | **Self-heals first**: silently retries 5× (auto-restarting local `gwb daemon` midway); only notifies if all 5 attempts fail. Cloud Task **continues running** on Google's servers! | Present `recovery.userChoices` (`gwb doctor` / reopen Chrome -> re-run `recovery.resumeCommand` at 0 tokens). |
| `timeout` | `3` | Quiet exit (no noisy desktop toast): cloud Gemini is still actively running. | Silently re-run `recovery.resumeCommand` to keep waiting at 0 tokens. |

## 5. Hard Safety & Browser Hygiene Guardrails

1. **Never put raw tokens/secrets/passwords in prompts** (Task Mode flags secrets and pauses on confirmation cards); use `repo_pack` instead.
2. **Task confirmation cards**: Auto-approve is enabled by default (`GWB_AUTO_APPROVE_TASK=1`, excludes delete-chat dialogs, logged to `~/.google-web-bridge/approvals.jsonl`).
3. **Never bypass `gwb daemon` with ad-hoc raw Chrome CDP WebSocket scripts**; use MCP or `gwb` CLI.
4. **Never touch user's personal browser tabs**; by default everything runs inside the isolated minimized worker window (`GWB Worker (Background AI)`, which auto-closes when empty/idle or on `gwb worker-prune --all-idle`; users who prefer a single Chrome window may opt into `gwb config set windowMode main`).
5. **Reload on stale MCP**: If `bridge_status` or any MCP tool reports `staleMcpProcess: true`, tell the user to reload the MCP server in their client so the long-lived process picks up the latest disk code (`gwb daemon` auto-restarts on version/fingerprint drift).
