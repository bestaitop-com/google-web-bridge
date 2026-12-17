<p align="center">
  <a href="./README.md">简体中文</a> |
  <strong>English</strong> |
  <a href="./README.ja.md">日本語</a> |
  <a href="./README.ko.md">한국어</a> |
  <a href="./README.es.md">Español</a>
</p>

# google-web-bridge (`gwb`)

Zero-new-profile local **MCP Server (33 tools) + CLI (`gwb`) + Local CDP Multiplexer Daemon** that lets **Antigravity, Codex, Claude Code, Cursor, OpenCode, and local scripts** drive your already-logged-in Chromium browser via `DevToolsActivePort` — without creating a second browser profile, exporting cookies, or reverse-engineering private RPCs.

> **Want an AI assistant to configure this for you?** Copy the prompt in **[`SETUP_WITH_AI.en.md`](./SETUP_WITH_AI.en.md)** (or Chinese **[`SETUP_WITH_AI.md`](./SETUP_WITH_AI.md)**) and paste it into your coding agent. If you find it useful, consider giving this repo a ⭐ Star!

## What It Supports

1. **Gemini Web (`gemini.google.com/app` & Task Mode)**: Chat (`fast` / `thinking` / `pro` / `auto` + thinking level `low|medium|high`), strict Temporary Chat (`--temporary` / `temporary: true`), concurrent JSONL batch runner (`gemini_batch`, up to 6 isolated tabs), Task Mode (cloud Linux sandbox with automatic wait through native multi-subagent runs), `Deep Research`, `Canvas`, direct CDP `.zip`/`.txt` uploads, and cross-agent `sessionKey` handoff.
2. **Google Drive Round-Trip & Safe Repo Apply**: `repo_pack` (uses `git ls-files` + `.gitignore` automatically inside Git repos so tracked source folders like `src/.../data` or `src/.../build` are never swallowed; `2 MB` default `.zip` single-file cap, full `skippedFiles.tooLarge` / `skippedFiles.ignoredDirs` and `warnings` in `manifest.json`), `gdrive_upload` (uses Antigravity's `gdrive` plugin CLI first with automatic Chrome Drive Web fallback; use `rclone` for multi-GB archives), `gdrive_list`, `gdrive_pull`, and `repo_apply_changes` (`dryRun: true` diff preview, secret/symlink-escape/path-traversal guards, automatic pre-write backup).
3. **Gemini Notebook & NotebookLM Studio**: Inspect sources and paired Studio URL, upload flat sources, update custom instructions, ask grounded multi-turn questions, and trigger/export 9 Studio artifact types (`audio_overview`, `video_overview`, `slide_deck`, `infographic`, `report`, `mind_map`, `flashcards`, `quiz`, `comic`).
4. **Google Flow (`flow.google.com`)**: 1K/2K image generation (`=s0` full-res extraction, optional reference images & cutout prep), video generation (auto-executes by default with `maxCredits` budget cap; pass `dryRun: true` to quote only), `2K`/`4K`/`8K` asset export (auto-enabled by default; pass `allowPaidUpscale: false` to block `4K`/`8K`), native **Remove Background**, and 11 Quick Flow tools.
5. **Google Flow Music (`flowmusic.app`)**: Custom instrumental/vocal generation via the Producer interface (fresh side chat with inline style/lyrics prompts, plus legacy `Compose` fallback; auto-executes by default within `maxCredits`; pass `dryRun: true` to check credits only), lossless `.wav` / `.mp3` / `.m4a` / `Stems` downloads, live credit balance check, and optional one-step audio mastering.
6. **Bundled AI Skill & Optional Local Media Scripts (`skills/` & `scripts/`)**:
   - [`skills/google-web-bridge/SKILL.md`](./skills/google-web-bridge/SKILL.md): Teaches coding agents to pair the **MCP Server (~95% of everyday calls)** with the **`gwb` CLI (`doctor`, `daemon`, and zero-token background `gwb gemini-wait --notify`)** cleanly.
   - `prep_standee_cutout.py` & `master_flowmusic_bgm.py`: OpenCV transparent standee cutout and `-15 LUFS / -1.0 dBTP` WAV audio mastering.

## How It Works (Architecture & Cross-Platform Behavior)

- **Dedicated background worker window (cross-platform safe default)**: Automation tabs open inside an isolated same-profile minimized worker window (`minimized-worker`, labeled `GWB Worker (Background AI)`) with `Emulation.setDeviceMetricsOverride` (`1440×900`, desktop) and active lifecycle emulation applied before navigation so responsive web UIs keep their desktop layout without cluttering your main browser window or stealing focus; once all tasks are idle/pruned, the empty worker window closes automatically.
  - **Universal window guard (`windowGuard`)**: `gwb daemon` enforces healthy restored bounds on worker windows and automatically rescues any abnormally tiny/off-screen/corner-trapped user windows (or run `gwb worker-rescue` anytime). Users who prefer a single Chrome window on the taskbar can opt into `gwb config set windowMode main`.
  - **Complementary to the official Gemini Desktop App**: The official Gemini Desktop App excels at interactive single-window human coding and live screen-sharing; `google-web-bridge` focuses on **headless MCP + CLI agent orchestration** across Antigravity / Codex / Claude Code / Cursor / OpenCode, zero-token background waiting (`gwb gemini-wait`), parallel `Deep Research`, Drive sync, and **NotebookLM / Google Flow / Flow Music** automation.
- **Single-instance local CDP daemon (`gwb daemon`)**:
  - Starting with **Chrome 144+**, Chrome prompts *"Allow remote debugging?"* on every new browser-level CDP WebSocket connection.
  - `gwb daemon` binds strictly to `127.0.0.1` (random port, per-user random hex token verified via `timingSafeEqual`; `~/.google-web-bridge/daemon.json` uses POSIX `0600` on macOS/Linux and per-user profile ACLs on Windows) and multiplexes all MCP servers, CLI calls, and scripts over **one** upstream Chrome WebSocket so you only approve the prompt once per browser session.
  - **Windows caveat (`KILL_ON_JOB_CLOSE`)**: Some AI agent shells run commands inside an ephemeral Windows Job Object that terminates detached child processes when the command exits. For a persistent daemon on Windows, start `gwb daemon start` from a regular interactive terminal (or let a long-lived MCP server host the connection).
  - Chrome ships on a fast **~2-week release cycle**; if a browser update changes remote-debugging behavior or a Google Web selector, see [`SETUP_WITH_AI.en.md`](./SETUP_WITH_AI.en.md) to diagnose and report it.
- **Local runtime state**: Sessions, locks, pacing timestamps, daemon metadata, and task-approval logs live outside this repository under `~/.google-web-bridge/`. **Never commit that directory.**

## Prerequisites & Installation (Important: Install All 3 Pieces to Save 70%–80% Tokens!)

> **Why install all 3 pieces together (`MCP Server` + global `gwb` CLI + `skills/google-web-bridge/SKILL.md`)?**
> - MCP tool calls time out after ~180s while Gemini Task / Deep Research runs routinely take 10–40+ minutes. **If you install only the MCP server without the global `gwb` CLI and `SKILL.md`**, your AI agent falls back to polling on 1–2 min timers — burning **~75% of turns** and wasting **70%–80% of local AI tokens** re-reading growing context caches.
> - **With all 3 pieces installed**: ~95% of calls go through typed MCP, while long runs wait locally in background **`gwb gemini-wait --out "<file>" --notify`** at **0 LLM tokens** (waking the AI automatically on completion and auto-spilling outputs `>12,000` chars to disk), saving **70%–80% of local tokens**!

- **Node.js `>= 22.4.0`** (uses built-in `WebSocket`).
- **A Chromium-based browser** (Chrome, Edge, Brave, or Chromium) already signed into your Google account.
- **Optional (local media scripts only)**: Python 3.10+ (`pip install -r scripts/requirements.txt`) plus `ffmpeg` and `ffprobe` on `PATH`.

```bash
git clone https://github.com/bestaitop-com/google-web-bridge.git
cd google-web-bridge
npm install
npm test

# Strongly recommended: expose `gwb` globally on PATH (required for zero-token `gwb gemini-wait`, `gemini-stop`, `config`, `doctor`, `daemon`)
# On Linux, if global /usr/local returns EACCES, configure a user prefix first: npm config set prefix ~/.local && export PATH="$HOME/.local/bin:$PATH"
npm link

# Strongly recommended: copy the ENTIRE skill subfolder (keep the google-web-bridge/ parent folder!) into your AI client's skills root, e.g.:
#   cp -R ./skills/google-web-bridge ~/.claude/skills/
#   cp -R ./skills/google-web-bridge ~/.cursor/skills/
#   cp -R ./skills/google-web-bridge ~/.codex/skills/
#   cp -R ./skills/google-web-bridge ~/.config/opencode/skills/
#   cp -R ./skills/google-web-bridge ~/.gemini/config/skills/   # Antigravity / Gemini CLI (or ~/.gemini/skills/)

# Optional: only needed for media_standee_cutout / media_audio_master (use a venv & wire `gwb config set pythonBin "<venv-python>"`)
# Windows PowerShell skill copy example: Copy-Item -Recurse -Force .\skills\google-web-bridge "$HOME\.gemini\config\skills\"
python3 -m venv .venv && .venv/bin/python -m pip install -r scripts/requirements.txt
```

### Enable Browser Remote Debugging & Choose Your Instance

`google-web-bridge` defaults to **unattended automation (Option B)** (`GWB_AUTO_APPROVE_TASK=1` + persistent `gwb daemon`, so Gemini Task confirmation cards auto-approve and logs are saved to `~/.google-web-bridge/approvals.jsonl`). Pick **which browser instance** you want it to drive:

#### Option B1: Main Signed-In Browser Instance (Zero Extra Sign-In)
- **Best for**: Using your existing signed-in Google account in your everyday browser without creating another browser profile or exporting cookies.
- **Setup**:
  - **Chrome 136+ / 144+** (or `edge://inspect/#remote-debugging` / `brave://inspect/#remote-debugging` for Edge/Brave): Open `chrome://inspect/#remote-debugging` in your running main browser and enable remote debugging. When `gwb daemon` connects for the first time after Chrome starts, click **Allow** once in the *"Allow remote debugging?"* prompt; the rest of that Chrome session runs without further remote-debugging prompts. If multiple Chromium browsers expose `DevToolsActivePort`, pin the desired one with `gwb config set devtoolsPortFile "<path>"`.
  - **Older Chromium (`< 136`)**: Launch with `--remote-debugging-port=9222` if the inspect toggle is absent.
- **Auto-discovered `DevToolsActivePort` paths (first existing file wins)**:
  - **Windows** (`%LOCALAPPDATA%`): Chrome Stable, Chrome Beta, Chrome Dev, Chrome Canary (`Chrome SxS`), Microsoft Edge, Brave, Chromium.
  - **macOS** (`~/Library/Application Support`): Chrome Stable, Chrome Beta, Chrome Dev, Chrome Canary, Microsoft Edge, Brave, Chromium.
  - **Linux** (`$XDG_CONFIG_HOME` or `~/.config` + Snap/Flatpak): `google-chrome`, `google-chrome-beta`, `google-chrome-unstable`, `chromium`, `microsoft-edge`, `BraveSoftware/Brave-Browser`, Ubuntu Snap Chromium (`~/snap/chromium/common/chromium/`), and Flatpak Chrome/Chromium/Brave/Edge (`~/.var/app/*/config/`).

#### Option B2: Dedicated or User-Specified Browser Instance (Full Zero-Popup Automation)
- **Best for**: 24/7 headless/scheduled pipelines, or isolating automation onto a specific Chrome/Edge/Brave/Canary instance or port with **zero Chrome 144+ consent popups** after startup.
- **Why a separate `--user-data-dir` eliminates the startup popup**: Starting in Chrome 136+, `--remote-debugging-port` on the *default* user-data directory is disabled, and Chrome 144+ displays *"Allow remote debugging?"* on default-profile connections via `chrome://inspect/#remote-debugging`. Using a **non-default** `--user-data-dir` with `--remote-debugging-port` restores direct CDP attachment without interactive consent dialogs.
- **Two ways to use B2**:
  1. **Launch a fresh dedicated instance & sign in once**:
     ```powershell
     # Windows (PowerShell) example
     & "$env:ProgramFiles\Google\Chrome\Application\chrome.exe" --user-data-dir="$env:LOCALAPPDATA\Google\Chrome-GWB" --remote-debugging-port=9222
     ```
     ```bash
     # macOS example
     "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --user-data-dir="$HOME/.chrome-gwb" --remote-debugging-port=9222

     # Linux example
     google-chrome --user-data-dir="$HOME/.config/chrome-gwb" --remote-debugging-port=9222
     ```
     Sign into your Google account once inside that window, then run **`gwb config set devtoolsPortFile "<your-user-data-dir>/DevToolsActivePort"`** (saved in `~/.google-web-bridge/config.json` so MCP, CLI, and restarted `gwb daemon` stay permanently aligned without split-brain env vars; `GWB_DEVTOOLS_PORT_FILE` / `GWB_CHROME_WS_URL` still work as per-process overrides).
  2. **Specify an existing custom instance** (e.g., an already-running Canary/Edge/Brave profile, Snap/Flatpak/Vivaldi/Arc profile, or custom debug port `9222`/`9223`):
     - Run `gwb config set devtoolsPortFile "<instance DevToolsActivePort path>"` (or set `GWB_CHROME_WS_URL`).

#### Silent Self-Healing, Stall Auto-Pause & Quiet Failure Recovery
- **Zero-noise notification rule**: Recoverable hiccups self-heal silently first. Desktop alerts (`--notify`) fire **only** when work finishes (`completed` / `deep_research_plan_ready`) or when silent retries are exhausted and human choice is truly required (`actionRequired: true`, with explicit `recovery.userChoices`). Routine local `timeout` stays silent.
- **Page errors silently auto-retry once (`page_error`, exit code `4`)**: Detects `"Something went wrong"` / `"Network error"` / `"出了点问题"` banners and automatically clicks the visible **Retry / Regenerate** button once (`--max-page-error-retries 1`); only exits and notifies with `userChoices` if the error persists after retry (or no Retry button exists).
- **Stalls silently reload up to twice before auto-pausing (`stalled`, exit code `3`)**: Performs up to **2 silent reloads by default** (`--max-stall-reloads 2`: an early 4-min non-destructive reload for frozen background SSE + a final confirmation reload at `--stall-timeout`, default 15 min, never interrupting cloud Tasks); only if still frozen 60s later does it **click Stop to auto-pause** and notify you with `userChoices` (active Deep Research runs are protected from auto-Stop).
- **Browser disconnects silently retry 5× including daemon restart (`browser_disconnected`, exit code `4`)**: Retries CDP reconnection 5× (automatically restarting `gwb daemon` midway); only alerts you if all 5 attempts fail. **Cloud Gemini Tasks keep running** and re-attach cleanly at 0 tokens.
- **Unavoidable human gates pause immediately (`exit code 2`)**: Expired Google sign-in (`auth_expired`), CAPTCHA (`blocked_recaptcha`, never bypassed), hard quota limits (`rate_limited`), or blocked confirmation cards (`awaiting_confirmation`) pause immediately with `userChoices`.
- **Context-protecting auto-spill**: Even if `--out` is omitted, responses `>12,000` chars automatically spill to `~/.google-web-bridge/outputs/` and return a `2,000`-char preview + file path.
- **Unattended mode & manual override**: True zero-popup automation across restarts requires **Option B2** + `GWB_AUTO_APPROVE_TASK=1` (default) + persistent `gwb daemon` (Option B1 clicks **Allow** once per browser restart on Chrome 144+). Flow video/exports and Flow Music auto-execute within `maxCredits` (`--dry-run` previews only). Set `GWB_AUTO_APPROVE_TASK=0` for manual Task card approval.

#### Two-Tier Google Drive Recommendations (Optional Speedups)
- **Antigravity users (everyday repos)**: Enable and sign into the official **Google Drive (`gdrive`) plugin** so `repo_pack` / `gdrive_upload` automatically prefers its CLI path (other AI clients fall back seamlessly to Chrome Drive Web for small/medium bundles).
- **Multi-hundred-MB to multi-GB archives / datasets (all clients)**: Set up **`rclone`** configured for Google Drive (with your own Google Cloud OAuth Client ID and verified proxy/IPv6 settings) instead of browser uploads.

Verify connectivity (3-step onboarding check; add `--smoke` for an incognito `"OK"` round-trip):

```bash
node src/cli.mjs daemon start
node src/cli.mjs doctor
node src/cli.mjs doctor --smoke
```

## MCP Client Configuration

Use the **full absolute path to Node.js `>= 22.4.0`** with the absolute path to `src/index.mjs` (replace `/abs/path/to/node` and `/path/to/google-web-bridge` accordingly; on Windows use escaped backslashes or forward slashes in JSON).

> **Important for macOS / Linux GUI clients**: Cursor, Claude Desktop, and Antigravity typically do not load `nvm`/`fnm`/`volta` from `~/.zshrc` or `~/.bashrc`; bare `"command": "node"` often fails with `ENOENT` or hits an older system `/usr/bin/node` (v18/v20). Run `which node` (Windows: `where.exe node`) and put that exact path in `"command"`.

**Antigravity / Claude Code / Claude Desktop / Cursor (`mcp_config.json` / `.mcp.json`):**

```json
{
  "mcpServers": {
    "google-web-bridge": {
      "command": "/abs/path/to/node",
      "args": ["/path/to/google-web-bridge/src/index.mjs"],
      "env": {
        "GWB_PERSIST_CDP": "1"
      }
    }
  }
}
```

**Codex CLI (`~/.codex/config.toml`):**

```toml
[mcp_servers.google-web-bridge]
command = "/abs/path/to/node"
args = ["/path/to/google-web-bridge/src/index.mjs"]

[mcp_servers.google-web-bridge.env]
GWB_PERSIST_CDP = "1"
```

**OpenCode (`opencode.json` — note the key is `"environment"`, NOT `"env"`):**

```json
{
  "mcp": {
    "google-web-bridge": {
      "type": "local",
      "command": ["/abs/path/to/node", "/path/to/google-web-bridge/src/index.mjs"],
      "environment": {
        "GWB_PERSIST_CDP": "1"
      }
    }
  }
}
```

> For Option B2, prefer `gwb config set devtoolsPortFile "<path>"` so MCP, CLI, and daemon share one config (`~/.google-web-bridge/config.json`) without duplicating env vars. After updating code or env, reload your MCP client (`bridge_status` automatically reports `staleMcpProcess: true` if code changed on disk).

## Model Aliases & Subscription Tiers

Use the friendly cross-tier aliases (`fast`, `thinking`, `pro`, `auto`) — the picker matches both English and Chinese labels across standard consumer UIs and preview/Ultra UIs (ignoring `Thinking level` / `思考等级` and `Upgrade` upsell rows). Existing internal/preview names (`hydrogen`, `neon`, `carbon`) remain accepted as aliases.

| Parameter | Alias | Typical UI Labels Matched | Free | Google AI Pro | Google AI Ultra |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `auto` | — | `Auto` / `自动` | Varies | Yes | Yes |
| `fast` | `hydrogen` | `Fast`, `Flash`, `快速`, `4 Hydrogen` | Yes | Yes | Yes |
| `thinking` | `neon` | `Thinking`, `思考`, `推理`, `4 Neon` | Limited / varies | Yes | Yes |
| `pro` | `carbon` | `Pro`, `4 Carbon` | No (upgrade row) | Yes (capped) | Yes (highest limits) |

*Exact availability, model names, Task Mode, Deep Research, Flow, and Flow Music quotas vary by Google account, region, and rollout. If a requested model is not present in your account's menu, `gemini_web_run` leaves the current model selected and records a note in the response.*

## Native Gemini Task Mode Multi-Subagents

In Gemini **Task Mode**, parallel subagents are a built-in runtime capability (not limited to one model and requiring no UI toggle button). Simply describe independent, orthogonal subtasks in your prompt (e.g., auditing separate modules and aggregating findings). Subagents share the same cloud Linux sandbox filesystem while keeping independent context windows.

`google-web-bridge` automatically detects interim dispatch messages (both `<remy-subagents-status-row>` and active thinking-step states across models) and waits for the final synthesized response rather than returning early on the dispatch acknowledgement.

## Safety Architecture & Defaults

- **No new browser profile & no private RPC reverse-engineering**: Connects only through standard CDP via your running browser's `DevToolsActivePort`.
- **No CAPTCHA / WAF / dialog bypass**: Immediately halts with `BLOCKED_RECAPTCHA` if a challenge or block appears. Never attempts to dismiss Chrome's own remote-debugging consent prompt programmatically.
- **Cross-process mutex & pacing**: Serializes browser mutations via `~/.google-web-bridge/locks/chrome-bridge.lock` (atomic `O_EXCL` + heartbeat + PID liveness reclamation) with randomized pacing jitter.
- **Session GUID redaction**: `gwb status`, `daemon status`, and CDP connection errors mask `ws://.../devtools/browser/<redacted>` GUIDs automatically.
- **Safe repo-apply & credit budget ceilings**: `repo_apply_changes` defaults to `dryRun: true` diff preview + pre-write backup; Flow video and Flow Music execute automatically within `maxCredits` caps (`--dry-run` / `dryRun: true` for preview-only).
- **Gemini Task confirmation cards (`Allow / 允许`)**: `autoApprove` defaults to `true` (capped at 30 approvals per run with per-card cooldown and fingerprint deduplication; delete-chat dialogs excluded; logged to `~/.google-web-bridge/approvals.jsonl`). Opt out anytime with `autoApprove: false`, `--no-auto-approve`, or `GWB_AUTO_APPROVE_TASK=0`.

## Environment Variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `GWB_DEVTOOLS_PORT_FILE` | Auto-detected | Explicit path to `DevToolsActivePort` (overrides multi-channel search). |
| `GWB_CHROME_WS_URL` | Unset | Direct `ws://127.0.0.1:<port>/devtools/browser/...` URL (bypasses `gwb daemon`). |
| `GWB_NO_DAEMON` | `0` | Set `1` to bypass `gwb daemon` and connect directly to Chrome CDP. |
| `GWB_PERSIST_CDP` | `1` in MCP, `0` in CLI | Reuse a single client handle in-process across consecutive calls. |
| `GWB_DAEMON_STATE_FILE` | `~/.google-web-bridge/daemon.json` | Custom daemon metadata file path (useful for isolation/testing). |
| `GWB_WINDOW_MODE` | `worker` | Set `main` to open background tabs in your main window instead of a dedicated worker window. |
| `GWB_AUTO_APPROVE_TASK` | `1` (enabled) | Set `0` / `false` / `no` / `off` to pause on Gemini Task confirmation cards instead of auto-approving. |
| `GWB_UPLOAD_TIMEOUT_MS` | `180000` | Default file attachment timeout in milliseconds for Gemini Web uploads. |
| `GWB_PYTHON_BIN` | `python` (Win) / `python3` (POSIX) | Python executable used by optional local media scripts and unit tests. |

## MCP Tools Reference (33 Tools)

| Category | Tools |
| :--- | :--- |
| **Health & State (4)** | `bridge_status`, `bridge_close_worker`, `session_list`, `session_delete` |
| **Repo & Drive (5)** | `repo_pack`, `gdrive_upload`, `gdrive_list`, `gdrive_pull`, `repo_apply_changes` |
| **Gemini Web (6)** | `gemini_web_run`, `gemini_web_download`, `gemini_web_poll`, `gemini_task_confirm`, `gemini_deep_research_confirm`, `gemini_batch` |
| **Notebook & Studio (7)** | `notebook_inspect`, `notebook_upload_sources`, `notebook_set_instructions`, `notebook_ask`, `notebook_studio_inspect`, `notebook_studio_generate`, `notebook_studio_export` |
| **Google Flow (6)** | `flow_inspect`, `flow_generate_image`, `flow_generate_video`, `flow_export_asset`, `flow_remove_background`, `flow_quick_tool` |
| **Google Flow Music (3)** | `flowmusic_credits`, `flowmusic_generate`, `flowmusic_download` |
| **Local Media (2)** | `media_standee_cutout`, `media_audio_master` |

## Quick CLI Examples

```bash
gwb doctor
gwb doctor --smoke
gwb status
gwb daemon status

# Pack a repo safely (excludes .env, keys, lockfiles, node_modules, binaries)
gwb pack --repo ./my-repo --format both --out ./bundle

# Gemini Web (Chat / Task / Temporary / Batch)
gwb gemini --temporary --model fast --thinking low --prompt "Reply with OK"
gwb gemini --mode task --model pro --session my-audit --file ./bundle/my-repo.zip --prompt "Audit auth routes and run tests"
gwb gemini --session my-audit --prompt "Round 2: verify every finding against edge cases"
gwb gemini-poll --session my-audit
# Zero-token background wait for long Task / Deep Research runs (adaptive 4s->15s backoff, instant auto-approve, optional auto-download of generated .zip cards)
gwb gemini --mode task --model pro --session my-audit --file ./bundle/my-repo.zip --no-wait --prompt-file ./prompt.txt
gwb gemini-wait --session my-audit --out ./audit-r1.md --download-dir ./artifacts --notify
# Directly download Gemini Task generated file cards (.zip/patches/reports) via per-tab CDP scoping (never alters personal Chrome downloads)
gwb gemini-download --session my-audit --out-dir ./artifacts
# Auto-wait until rolling quota resets (+60s buffer) and submit cleanly
gwb gemini --mode task --model pro --session my-audit-r2 --wait-for-reset --no-wait --prompt-file ./prompt.txt
# One-call Deep Research auto-confirm + single-process multi-session wait (--wait-mode all wakes once when all finish; any wakes on first completion with remainingWaitCommand)
gwb gemini --mode chat --model thinking --tool deep_research --auto-confirm-dr --no-wait --session dr-1 --prompt "Research ..."
gwb gemini-wait --sessions "dr-1,dr-2,my-audit" --wait-mode all --out-dir ./results --notify
# Prune completed/idle zombie tabs inside the worker pool (default pool cap 24; never touches active tasks or personal tabs)
gwb worker-prune --idle-min 30 --dry-run
gwb task-confirm --session my-audit --decision allow --expect "pytest"
gwb gemini-batch --jsonl ./prompts.jsonl --concurrency 2 --model thinking --temporary --out-dir ./batch-out

# Notebook & NotebookLM Studio
gwb notebook-inspect --url "https://gemini.google.com/notebook/<id>"
gwb notebook-ask --model thinking --prompt "Summarize key architectural risks" --url "https://gemini.google.com/notebook/<id>"
gwb notebook-studio-inspect --url "https://notebook.google.com/notebook/<id>"

# Google Flow (auto-executes within maxCredits; pass --dry-run to preview quote only)
gwb flow-image --prompt "Matte archival brass stamp on pure white background" --cutout --out-dir ./out
gwb flow-video --prompt "Slow dolly over matte archival studio desk" --duration 8 --max-credits 50 --dry-run
gwb flow-video --prompt "Slow dolly over matte archival studio desk" --duration 8 --max-credits 50

# Google Flow Music (auto-executes within maxCredits; pass --dry-run to check credits only)
gwb music-credits
gwb music-generate --prompt "Warm minimalist documentary cello and piano, 92 BPM" --format wav --dry-run
gwb music-generate --prompt "Warm minimalist documentary cello and piano, 92 BPM" --format wav --out-dir ./bgm
gwb music-download --format wav --out-dir ./bgm
```

## Upgrade & Uninstall

**Upgrade:**

```bash
cd /path/to/google-web-bridge
git pull && npm install && npm test
gwb daemon restart
# Re-copy ./skills/google-web-bridge into your AI client's skills root, then reload/restart your MCP client
```

**Clean Uninstall:**

```bash
gwb worker-close
gwb daemon stop
npm unlink -g google-web-bridge
# Remove google-web-bridge from your MCP config + skills folder, and optionally remove ~/.google-web-bridge/
```

## Credits, Design Inspiration & Related Projects

- **Implementation**: Built with **Gemini 4 Neon** (standalone codebase on top of standard CDP, `@modelcontextprotocol/sdk`, and `zod`).
- **Design Inspiration & Ecosystem Acknowledgements**: The architecture, UX safeguards, and tool boundaries were shaped by studying and benchmarking several open-source projects in this ecosystem:
  - [`usedhonda/chrome-ai-bridge`](https://github.com/usedhonda/chrome-ai-bridge): Inspired cross-agent conversation handoff (`sessionKey` persistence) and clarified Gemini Web's Drive / Import Code capabilities.
  - [`doggy8088/ask-bridge`](https://github.com/doggy8088/ask-bridge): Inspired JSONL multi-tab concurrent batch execution (`gemini_batch`) and strict temporary-chat hygiene.
  - [`sjeon87/gemini-web-mcp`](https://github.com/sjeon87/gemini-web-mcp) & [`ahmedverona34-bot/gemini-web-mcp`](https://github.com/ahmedverona34-bot/gemini-web-mcp): Demonstrated local browser MCP model/thinking-level selection and multi-file upload workflows.
  - [`hicancan/gemini-web-skills`](https://github.com/hicancan/gemini-web-skills): Validated Gemini Web's native attachment, Drive picker, and full-resolution image menu flows.
  - [`teng-lin/notebooklm-py`](https://github.com/teng-lin/notebooklm-py) & [`jacob-bd/notebooklm-mcp-cli`](https://github.com/jacob-bd/notebooklm-mcp-cli): Benchmark references for NotebookLM source ingestion and Studio artifact workflows.
  - [`DaBinBinah/gemini-mcp-bridge`](https://github.com/DaBinBinah/gemini-mcp-bridge): Inspired redesigned Gemini Web DOM fallback selectors (`data-test-id="model-response"` / `data-turn-status`), transient UI-chrome hiding to avoid `content_copy` leaks, `bard-mode-menu-button` / `upsell` picker guards, rate-limit banner fail-fast checks, and the 3-step onboarding + smoke-test flow (`gwb doctor --smoke`).
  - [`Mag1cFall/Gemini-Web2API`](https://github.com/Mag1cFall/Gemini-Web2API) & [`zexadev/gemini-web2api-go`](https://github.com/zexadev/gemini-web2api-go): Complementary HTTP/cookie API gateways if your workload prioritizes multi-account server proxying over single-browser CDP automation.

## Disclaimer & License

This is an unofficial personal automation tool and is not affiliated with or endorsed by Google. You are responsible for complying with the terms of service of the websites you automate.

Licensed under the [MIT License](./LICENSE). If you find this project helpful, a ⭐ Star is always appreciated!
