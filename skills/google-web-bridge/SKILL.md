---
name: google-web-bridge
description: Route AI coding assistants across google-web-bridge MCP (daily typed calls) and gwb CLI (doctor, daemon, zero-token gwb gemini-wait wakeup, gemini-stop, sessions --prune-bare) for Gemini Web (Chat/Task/Deep Research/Canvas), Google Drive sync, NotebookLM, Google Flow, and Flow Music over your signed-in Chromium browser.
---

# `google-web-bridge` Operating Skill

Pair **MCP Server (~95% of calls)** with **`gwb` CLI (`doctor`, `daemon`, zero-token `gwb gemini-wait`)** over your signed-in Chromium browser (`DevToolsActivePort`) — zero new profile, zero cookie export, zero private RPCs.

## 1. Dual-Entry Routing (Zero-Token Waiting)

Sync MCP calls hit ~180s client timeouts (bridge caps sync waits at `125s` via `GWB_MCP_MAX_SYNC_WAIT_MS`), while Task / Deep Research runs take 10–40 min. Installing **MCP + global `gwb` CLI + this `SKILL.md`** avoids timer-loop polling that repeatedly re-sends large context, and auto-spills outputs `>12,000` chars to disk.

| Task | Entry | Notes |
| :--- | :--- | :--- |
| Everyday calls (`gemini_web_run` with `wait: false`, `repo_pack`, Drive, Notebook, Flow, Flow Music, cutout/audio) | **MCP (`google-web-bridge`)** | Typed `zod` schemas, persistent CDP (`GWB_PERSIST_CDP=1`), no shell-quoting issues. |
| Setup, shared config, smoke check | **`gwb doctor [--smoke]` / `gwb config set`** | Persists `devtoolsPortFile`, `chromeProfile`, `windowMode`, `silentDownload`, `orchestrationMode`, `maxConcurrentTasks`, etc. in `~/.google-web-bridge/config.json`. |
| Daemon lifecycle (esp. Windows main Chrome) | **`gwb daemon status \| start \| stop \| restart`** | Shares one Chrome WebSocket across agents (`v1.3.0+` spawns via WMI on Windows to escape shell Job Objects; defers hot-upgrade while active leases exist). |
| Waiting on long Task / DR / Pro High runs (`>2 min`) | **Background CLI: `gwb gemini-wait --session "<k>" --out "<file>" [--download-dir "<dir>"] [--keep-tab] [--auto-confirm-dr] --notify`** | **0 LLM tokens while waiting.** Adaptive `4s→15s` polling, auto-approve, calm silent reloads, DR Canvas extraction, auto-download `.zip`, auto-spill `>12k` chars, closes pooled tab on complete unless `--keep-tab` is set, 1 desktop toast, exits to wake the AI. Use `--sessions "k1,k2,..." --wait-mode all\|any --out-dir "<dir>"` for batches. |
| Download Task `.zip` / generated file cards | **MCP `gemini_web_download` / CLI `gwb gemini-download`** | `180s` default timeout; per-tab silent streaming download (`silentDownload: true`, incl. `.zip`/`.json`; never alters personal Chrome downloads; `GWB_SILENT_DOWNLOAD=0` opts out). |
| Pause stuck/runaway turn | **`gwb gemini-stop --session "<k>" [--close-tab]`** | Clicks visible Stop (handles DR secondary confirm dialog); add `--close-tab` to close its pooled tab. |
| Cleanup legacy/idle entries | **`gwb worker-prune` / `gwb sessions --prune-bare [--execute]`** | Cleans idle worker tabs or legacy bare `/app` records safely. |
| Multiline UTF-8/CJK standalone prompts | **`gwb gemini --prompt-file <path>` / `--prompt -`** | Avoids PowerShell/shell quoting bugs; never write throwaway wrapper scripts. |

**Never:**
- Loop `gemini_web_poll` with timers/sleep after launching long Tasks or DRs. Use `wait: false` → background `gwb gemini-wait ... --notify` (Antigravity: `WaitMsBeforeAsync=500`, `NotificationTimeoutSeconds=3600`, `IsDaemon=false`) → **end turn immediately**.
- In default **`cloud-first`** mode (`orchestrationMode: "cloud-first"`), fill wait time by grinding foreground searches, file edits, drafting, or local script runs in the main context.
- Confuse **local agent subagents** (e.g. `invoke_subagent`, which still burn local API/Codex/Antigravity quota) with **Gemini Web Task native cloud subagents** (`mode="task"`, which run in the cloud on your Google Web quota).
- Spawn N separate `gemini-wait` processes for a batch — merge into ONE `--sessions "k1,k2,..."` watcher (`--wait-mode all` wakes once when all finish; `--wait-mode any` wakes on first done and returns `remainingWaitCommand`).
- Swallow cloud reports `>15 KB` whole into a heavy main context (`>120k`): outline/extract or delegate to a read-only subagent. Keep main context `<60k` before packing (`repo_pack`), suggest `/compact` above `120k`.

### Execution Modes (`orchestrationMode`)

Set once in `~/.google-web-bridge/config.json` (`gwb config set orchestrationMode cloud-first|hybrid`) or env `GWB_ORCHESTRATION_MODE` (defaults to `cloud-first`):

| Mode | Local AI role | Heavy work (research, drafting, code audit/fix, blind review) |
| :--- | :--- | :--- |
| **`cloud-first` (default)** | Thin orchestrator only: pack → submit `Task`/`DR` → run `gwb gemini-wait` → **end turn** → download artifacts / run local verification gates / script-fetch URLs blocked inside cloud sandbox | Offload to Gemini Web `Task` (with native cloud subagents) and `Deep Research` |
| **`hybrid`** *(opt-in)* | May run parallel local tools or local subagents while cloud runs are pending (consumes extra local quota) | Shared between cloud and local when user explicitly asks for speed/local GUI work |

## 2. Mode, Model & Concurrency Matrix

*Standard aliases work across all tiers: `pro` (Ultra: `carbon`), `thinking` (Ultra: `neon`), `fast` (Ultra: `hydrogen` / `helium`), `auto`.*

| Goal | Mode | Model | Thinking | Attachments |
| :--- | :--- | :--- | :--- | :--- |
| Code audit/fixes needing Linux sandbox tests | `task` | `pro` | *(auto)* | `repo_pack(format="zip")` (`.zip`) |
| Deep static reading / architecture review | `chat` | `pro` | `high` | `repo_pack(format="txt")` (sharded `.txt`; Chat won't unpack `.zip`) |
| Research, synthesis, long reports | `chat` | `thinking` | `high` | `tool="deep_research"` or `"canvas"` |
| Fast smoke check (no history) | `chat` (`temporary: true`) | `fast` | `low` | Text-only |
| Static docs/PDFs library (`<=600` files) | `notebook_*` | `thinking` | `high` | `notebook_upload_sources` (keep active Git repos on Drive) |

**Concurrency & fresh-thread rules (shared 5h rolling compute pool):**
- **Global cross-chat guard**: Counts active **Task + DR** tabs across all chats (warns at `taskConcurrencyWarnAt = 3`, blocks at `maxConcurrentTasks = 4`; fails closed on CDP timeout; override once with `allowOverConcurrency: true` / `--allow-over-concurrency`). Brand-new sessions pace `>=50s` apart (`newChatPacingMs`).
- **Lane budget (`<= 8–12` total)**: 1 solo Task → `3–4` native subagents; `2–3` concurrent Tasks → `<= 2` subagents each; pure DR → `2–3` concurrent (hard cap `<= 4`); mixed Task + DR → `<= 4` total.
- **Fresh thread by default**: Open a fresh thread (with a compact ground-truth summary) for Round 2+, new `.zip` packs, or threads `>20k–30k` chars. Split/run solo for `>2 MB` or `>100`-file packs. Keep using `mode="task"` (`/app`) rather than `/agent`.
- **Window modes & leases**: `worker` (default minimized `GWB Worker (Background AI)`) reuses idle pooled tabs; `main` (`gwb config set windowMode main`) uses background tabs (`about:blank#gwb-tab-*`, optional zero-network `extensions/gwb-tab-group/` `v1.0.5` drag-safe auto-collapse into leftmost `GWB` group with `autoDiscardable: false`). Per-operation `tab-leases.json` protects live tasks across long waits and blocks daemon hot-upgrades mid-flight. Pin a specific Chrome profile with `gwb config set chromeProfile "<dir|name|email>"` (fail-closed).

## 3. Core Workflows

### A. Long Task Closed-Loop
0. **Clarify scope if omitted** (never silently shrink): confirm (1) **quick diff audit** vs **full-repo audit**, and (2) **report-only findings** vs **sandbox fix + tests + `.zip` patch**.
1. **Pack**: `repo_pack(repoPath="<abs>", format="zip")` (respects `git ls-files` + `.gitignore`; `.zip` single-file cap `2 MB`; prefix root-only `extraIgnoreDirs` with `"/"`). Inspect `skippedFiles` and `warnings` before uploading.
2. **Submit (`wait: false`)** with fast-lane rules embedded in the prompt:
   - State exact bootstrap + test commands upfront (e.g. `npm ci --ignore-scripts && npm test`).
   - Targeted reads only (batch small files; parallel native subagents for full-repo audits).
   - **Cloud light-check, local full-suite**: explicit short timeouts (`go test -timeout 90s`, `pytest --timeout=60`, `vitest --testTimeout=30000`); run heavy `-race`/multi-shard suites locally.
   - Cap text summary at ~2,000 chars; deliver `>3` files / `>200` diff lines as a downloadable `.patch`/`.zip` card (never Base32 chunks in chat).
3. **Wait**: Run returned `waitCommand` (omit `--min-responses` so `session.expectedMinResponses` applies). Default `--stall-timeout 900000` (15m; tighten to `600000` for heavy builds). End turn.

### B. Deep Research (One-Call Auto-Confirm)
- Launch: `gemini_web_run(mode="chat", model="thinking", thinking="high", tool="deep_research", autoConfirmDeepResearch=true, wait=false, sessionKey="<topic>-dr", prompt="...")` (CLI: `--auto-confirm-dr --no-wait`). Returns `status: "deep_research_started"` (or `already_started` guard) + `waitCommand`.
- Keep Sources on **Google Search** only by default (never enable Gmail/Drive unless asked). For public repos paste the GitHub URL; for private/local code attach `repo_pack(format="txt")`. Scope prompts to 3–4 focused sub-questions (~80–150 sources).
- Omit `autoConfirmDeepResearch` only when you want to inspect/edit the plan before calling `gemini_deep_research_confirm`. Canvas report tables extract cleanly as Markdown.

### C. Google Drive Sync & Safe Apply
- `gdrive_upload` supports `channel: "auto" | "rclone" | "cli" | "web"`, defaulting to **`rclone` (`gdrive:` / `GWB_RCLONE_REMOTE`) -> Antigravity `gdrive` CLI -> Drive Web** with secret-file blocking on every channel. Passing `folderUrl` without `folderPath` uploads **directly into `folderUrl`** (no nested `ai-collab/`). Sync wait is capped at `125s`.
- Always preview with `repo_apply_changes(..., dryRun: true)` first, then apply with `dryRun: false` (automatic backup).

### D. Google Flow & Flow Music
- Auto-executes within `maxCredits` (`50` video / `20` music); pass `dryRun: true` (`--dry-run`) to preview/quote only. `flow_export_asset` blocks paid 4K/8K upscales by default (`allowPaidUpscale: false`; pass `true` / `--allow-paid` to opt in). Never run paid generation in onboarding checks (`gwb doctor --smoke`).

## 4. Recovery Matrix (`gwb gemini-wait` Exits)

| Status | Exit | Automatic Handling | Next Step |
| :--- | :---: | :--- | :--- |
| `completed` / `deep_research_plan_ready` | `0` | Saved to `--out` (or auto-spilled if `>12,000` chars); closes pooled tab unless `--keep-tab` is set. | Read `outFile` / `responseText` and continue. |
| `stalled` | `3` | Early silent reload (`240s` Chat/Task; `600s` active DR/subagents), final reload at `900s` + `60s` check, then auto-Stop. **Active DR protected from auto-Stop**, alerts `drStuck: true` past `25m` chart / `45m` hard stall. | Present `recovery.userChoices` (with `url`, `planStep`). |
| `page_error` | `4` | Detects banners & standalone error/refusal bubbles (e.g. `Gemini 目前无法回答`), silently clicks Retry once (`maxPageErrorRetries=1`). | Present `recovery.userChoices` (retry heavy Tasks in fresh thread / smaller pack). |
| `auth_expired` / `blocked_recaptcha` / `rate_limited` / `awaiting_confirmation` | `2` | Immediate pause. Parses `rateLimitResetAt` into `pacing.json` (protects streaming Tasks; supports `--wait-for-reset`). **Never bypass CAPTCHA.** | Ask user to sign in / solve CAPTCHA / resolve card / wait for reset (or `--ignore-cooldown`). |
| `browser_disconnected` | `4` | Retries 5× silently (restarts `gwb daemon` midway). Cloud Tasks keep running! | Run `gwb doctor` / reopen Chrome → resume at 0 tokens. |
| `timeout` | `3` | Quiet exit (no toast); cloud run is still active. | Re-run `recovery.resumeCommand`. |

## 5. Safety Guardrails
- Never paste raw tokens/secrets/passwords into prompts (use `repo_pack`).
- Never bypass `gwb daemon` with ad-hoc raw CDP scripts; never touch personal tabs; never force `daemon restart` mid-flight while active `tab-leases.json` tasks are running.
- On multi-account Chrome browsers, pin `chromeProfile` (`GWB_CHROME_PROFILE`; `off`/`none` disables) so jobs fail closed instead of hitting the wrong profile (error hints mask emails). Use `GWB_HOME` only for isolated tests.
- `GWB_AUTO_APPROVE_TASK=1` excludes delete-chat dialogs and logs to `~/.google-web-bridge/approvals.jsonl`.
- If `bridge_status` reports `staleMcpProcess: true`, prompt the user to reload the MCP server.
