<p align="center">
  <a href="./README.md">简体中文</a> |
  <strong>English</strong> |
  <a href="./README.ja.md">日本語</a> |
  <a href="./README.ko.md">한국어</a> |
  <a href="./README.es.md">Español</a>
</p>

# google-web-bridge (`gwb`)

Zero-new-profile local **MCP Server (33 tools) + CLI (`gwb`) + CDP Multiplexer Daemon**. Lets **Antigravity, Codex, Claude Code, Cursor, and OpenCode** drive your signed-in Chromium browser via `DevToolsActivePort` — **no cookie exports, no proxy, no private RPCs**.

> **One-prompt setup:** Paste **[`SETUP_WITH_AI.en.md`](./SETUP_WITH_AI.en.md)** (or Chinese **[`SETUP_WITH_AI.md`](./SETUP_WITH_AI.md)**) into your coding agent to inspect, install, and run a clean smoke test automatically. If it helps, consider leaving a ⭐ Star!

## What's New in v1.3.0

- **Detached Windows daemon & hot-upgrade guard**: Launches `gwb daemon` via WMI on Windows to escape ephemeral shell Job Objects (`KILL_ON_JOB_CLOSE`) and stop repeated Chrome 144+ reconnect prompts; `shouldDeferDaemonUpgrade` refuses to tear down a live upstream WS / active leases / multi-client daemon mid-flight; adds `GWB_HOME` runtime isolation.
- **Per-operation tab leases & upload safety suite**: Adds `src/lib/tab-lease.mjs` (`tab-leases.json`) and `src/lib/worker-task.mjs` (`withWorkerTask` + same-frame/same-origin `setChooserFiles` checks), plus a dedicated `test/drivers.test.mjs` concurrency/security suite.
- **Built-in `rclone` Drive channel, silent downloads & profile pinning**: Adds `src/drivers/rclone-gdrive.mjs` (`gdrive_upload` `channel: auto|rclone|cli|web`, falling back `rclone -> gdrive-cli -> web` with secret-file blocking on every channel), `chromeProfile` `browserContextId` pinning (fail-closed, masked email hints on error), and configurable `silentDownload`.
- **Split state locks & cold session archiving**: Splits `state-sessions`, `state-pacing`, and `state-config` locks with compact atomic writes and automatic archiving of sessions older than 7 days to `sessions_archive.jsonl`; adds `helium` alias, `--keep-tab`, `--close-tab`, `--auto-confirm-dr`, `flow-image --model`, and safer `allowPaidUpscale: false` default on `flow_export_asset`.
- **`gwb-tab-group` extension `v1.0.5`**: Diff-based `tabGroups.update/move` eliminates `onUpdated` feedback loops that interrupted tab dragging, with clean handling for Chrome Saved Tab Groups `GWB` pills.

## Core Capabilities (33 MCP Tools)

| Area | Highlights |
| :--- | :--- |
| **Gemini Web** | Chat (`fast` / `thinking` / `pro` / `auto` + `low\|medium\|high`), strict Temporary Chat (`--temporary`), `gemini_batch` parallel JSONL runner, cloud **Task sandbox** (waits through native multi-subagents), **Deep Research**, `Canvas`, direct `.zip`/`.txt` uploads, `sessionKey` cross-agent handoff |
| **Google Drive Loop** | `repo_pack` (`git ls-files` + `.gitignore`, secret filename/content blocking, `2 MB` default `.zip` cap), `gdrive_upload` (`auto\|rclone\|cli\|web`, defaulting to `rclone -> gdrive-cli -> web`), `gdrive_list`, `gdrive_pull`, `repo_apply_changes` (`dryRun: true` default + pre-write backup + traversal guards) |
| **NotebookLM & Studio** | Inspect/upload sources, set custom instructions, multi-turn Q&A, trigger & export 9 Studio artifact types (audio/video overview, slides, infographic, report, mind map, flashcards, quiz, comic) |
| **Google Flow** | 1K/2K image gen (`=s0` full-res, optional `--model`), video gen (auto-executes within `maxCredits`; `--dry-run` quotes only), `2K`/`4K`/`8K` export (`allowPaidUpscale: false` default blocks paid upscales), native background removal & 11 Quick Flow tools |
| **Google Flow Music** | Producer UI (inline style/lyrics + legacy `Compose` fallback; auto-executes within `maxCredits`; `--dry-run` checks credits), lossless `.wav`/`.mp3`/`.m4a`/`Stems` downloads |
| **Skill & Media Helpers** | Bundled [`skills/google-web-bridge/SKILL.md`](./skills/google-web-bridge/SKILL.md) for clean MCP + CLI routing; optional `scripts/` for OpenCV cutout & `-15 LUFS` audio mastering |

## Quick Install (Install All 3 Pieces)

> **Why install MCP + global `gwb` CLI + `SKILL.md` together?**  
> Most MCP clients time out sync calls at ~`180s`, while Task / Deep Research runs take 10–40 min. Pairing all 3 lets ~95% of calls use typed MCP while long runs wait locally in **`gwb gemini-wait --notify`** at **0 LLM tokens** (no polling loops re-sending large context, and outputs `>12,000` chars auto-spill to disk).

Prerequisites: **Node.js `>= 22.4.0`** + Chromium-based browser signed into Google (Chrome / Edge / Brave / Chromium). Optional local media scripts need Python 3.10+ and `ffmpeg`/`ffprobe`.

```bash
git clone https://github.com/bestaitop-com/google-web-bridge.git
cd google-web-bridge
npm install && npm test

# 1. Expose global `gwb` CLI (on Linux EACCES: npm config set prefix ~/.local && export PATH="$HOME/.local/bin:$PATH")
npm link

# 2. Copy the ENTIRE skill folder (keep the google-web-bridge/ parent directory):
cp -R ./skills/google-web-bridge ~/.claude/skills/          # Claude Code
# cp -R ./skills/google-web-bridge ~/.cursor/skills/        # Cursor
# cp -R ./skills/google-web-bridge ~/.codex/skills/         # Codex
# cp -R ./skills/google-web-bridge ~/.config/opencode/skills/ # OpenCode
# cp -R ./skills/google-web-bridge ~/.gemini/config/skills/ # Antigravity / Gemini CLI
# Windows PowerShell: Copy-Item -Recurse -Force .\skills\google-web-bridge "$HOME\.gemini\config\skills\"

# 3. Verify (add --smoke for an incognito "OK" round-trip)
gwb daemon start
gwb doctor
gwb doctor --smoke
```

*Optional media scripts: `python3 -m venv .venv && .venv/bin/python -m pip install -r scripts/requirements.txt`, then `gwb config set pythonBin "<venv-python>"`.*

## Remote Debugging & Background Window Modes

Defaults to unattended automation (`GWB_AUTO_APPROVE_TASK=1`; auto-approves Task confirmation cards excluding delete dialogs, logged to `~/.google-web-bridge/approvals.jsonl`; set `0` for manual review).

- **Option B1 — Everyday Main Browser (zero extra sign-in)**: Enable `chrome://inspect/#remote-debugging` (`edge://` or `brave://` for Edge/Brave). On Chrome 144+, click **Allow** once per browser restart; `gwb daemon` reuses that connection for the entire session. Pin a specific browser when multiple run via `gwb config set devtoolsPortFile "<path>"`. *(Auto-discovers Win/macOS/Linux channels incl. Snap/Flatpak.)*
- **Option B2 — Dedicated Instance (0 popups across restarts)**: Chrome 136+ allows popup-free CDP only on a non-default `--user-data-dir`:
  ```bash
  # Windows (PowerShell): & "$env:ProgramFiles\Google\Chrome\Application\chrome.exe" --user-data-dir="$env:LOCALAPPDATA\Google\Chrome-GWB" --remote-debugging-port=9222
  # macOS: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --user-data-dir="$HOME/.chrome-gwb" --remote-debugging-port=9222
  google-chrome --user-data-dir="$HOME/.config/chrome-gwb" --remote-debugging-port=9222
  ```
  Sign in once, then run `gwb config set devtoolsPortFile "<dir>/DevToolsActivePort"` so MCP, CLI, and daemon stay aligned.
- **Background tab isolation (`windowMode`)**:
  - `worker` (default): Dedicated minimized window `GWB Worker (Background AI)`; auto-closes when empty/idle for 15 min; `windowGuard` rescues abnormally tiny/off-screen user windows (`gwb worker-rescue`).
  - `main` (recommended single-window mode): `gwb config set windowMode main` (also update `GWB_WINDOW_MODE` in MCP `env` if set) enables pooled background tabs (`about:blank#gwb-idle`), zero flashes; optionally load [`extensions/gwb-tab-group/`](./extensions/gwb-tab-group/) at `chrome://extensions` to collapse them into a leftmost **`GWB`** tab group.
- **Windows note**: Starting in `v1.3.0`, `gwb daemon` launches via WMI to escape ephemeral shell Job Objects (`KILL_ON_JOB_CLOSE`, skipped when `GWB_HOME` is overridden for tests), avoiding repeat Chrome 144+ reconnect popups. You can still run `gwb daemon start` from a regular terminal if preferred.
- **Drive upload tip**: Built-in `rclone` support (uses `gdrive:` or `GWB_RCLONE_REMOTE`); `auto` falls back **`rclone -> gdrive-cli -> web`**. For multi-hundred-MB to multi-GB archives, configure `rclone` with your own OAuth Client ID.

## Silent Self-Healing & Recovery

Recoverable hiccups self-heal silently first. Desktop alerts (`--notify`) fire only on completion or when manual choice is truly required (`actionRequired: true`, with `recovery.userChoices`).

- **`page_error` (exit `4`)**: Detects error banners and standalone refusal/error bubbles (e.g., `Gemini 目前无法回答`), silently retries once.
- **`stalled` (exit `3`)**: Silently reloads up to 2× (`4m` early reload + `15m` final check; `10m` calm cadence for active Deep Research / subagents; active DR is protected from auto-Stop, alerting at `25m` chart / `45m` hard stall), then clicks Stop only if still frozen.
- **`browser_disconnected` (exit `4`)**: Silently retries 5× (auto-restarting `gwb daemon` on attempt 3); cloud Tasks keep running.
- **Manual gates pause immediately (exit `2`)**: `auth_expired`, `blocked_recaptcha` (never bypassed), `rate_limited` (parses reset time + shared cooldown; supports `--wait-for-reset`), and `awaiting_confirmation`.

## MCP Client Configuration

> On macOS / Linux GUI clients (Cursor / Claude Desktop / Antigravity), use the **full absolute path to Node `>= 22.4.0`** (`which node`; Windows: `where.exe node`) — never bare `"node"`.

**Antigravity / Claude Code / Claude Desktop / Cursor (`mcp_config.json` / `.mcp.json`):**
```json
{
  "mcpServers": {
    "google-web-bridge": {
      "command": "/abs/path/to/node",
      "args": ["/path/to/google-web-bridge/src/index.mjs"],
      "env": { "GWB_PERSIST_CDP": "1" }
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

**OpenCode (`opencode.json` — key is `"environment"`, not `"env"`):**
```json
{
  "mcp": {
    "google-web-bridge": {
      "type": "local",
      "command": ["/abs/path/to/node", "/path/to/google-web-bridge/src/index.mjs"],
      "environment": { "GWB_PERSIST_CDP": "1" }
    }
  }
}
```

*Reload your MCP client after updating code or env (`bridge_status` flags `staleMcpProcess: true`).*

## Model Aliases & Subscription Tiers

Prefer cross-tier aliases (`auto` / `fast` / `thinking` / `pro`); legacy preview names (`hydrogen` / `helium` / `neon` / `carbon`) stay supported. The picker matches EN/ZH menus and skips `Thinking level` and `Upgrade` rows:

| Param | Alias | Typical Menu Labels | Free | Pro | Ultra |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `auto` | — | `Auto` / `自动` | Varies | ✓ | ✓ |
| `fast` | `hydrogen` | `Fast`, `Flash`, `快速`, `4 Hydrogen` | ✓ | ✓ | ✓ |
| `thinking` | `neon` | `Thinking`, `思考`, `4 Neon` | Limited | ✓ | ✓ |
| `pro` | `carbon` | `Pro`, `4 Carbon` | Upgrade | ✓ (capped) | ✓ (highest) |

*In Gemini **Task Mode**, ask for independent orthogonal subtasks to trigger native parallel subagents; the bridge waits automatically until final synthesis finishes.*

## MCP Tools Reference (33 Tools)

| Category | Tools |
| :--- | :--- |
| **Health & Sessions (4)** | `bridge_status`, `bridge_close_worker`, `session_list`, `session_delete` |
| **Repo & Drive (5)** | `repo_pack`, `gdrive_upload`, `gdrive_list`, `gdrive_pull`, `repo_apply_changes` |
| **Gemini Web (6)** | `gemini_web_run`, `gemini_web_download`, `gemini_web_poll`, `gemini_task_confirm`, `gemini_deep_research_confirm`, `gemini_batch` |
| **Notebook & Studio (7)** | `notebook_inspect`, `notebook_upload_sources`, `notebook_set_instructions`, `notebook_ask`, `notebook_studio_inspect`, `notebook_studio_generate`, `notebook_studio_export` |
| **Google Flow (6)** | `flow_inspect`, `flow_generate_image`, `flow_generate_video`, `flow_export_asset`, `flow_remove_background`, `flow_quick_tool` |
| **Flow Music (3)** | `flowmusic_credits`, `flowmusic_generate`, `flowmusic_download` |
| **Local Media (2)** | `media_standee_cutout`, `media_audio_master` |

## Quick CLI Examples

```bash
gwb doctor --smoke                      # Incognito end-to-end check
gwb status                              # Browser, daemon, worker & sessions
gwb config set windowMode main          # Single-window background tab pool
gwb worker-prune --idle-min 30 --dry-run
gwb sessions --prune-bare --execute     # Remove legacy bare /app entries

# Pack & Drive upload (direct upload into folderUrl when folderPath is omitted; auto: rclone -> cli -> web)
gwb pack --repo ./my-repo --format both --out ./bundle
gwb drive-upload --file ./bundle/my-repo.zip --folder-url "https://drive.google.com/drive/folders/<id>" --channel auto

# Gemini Task + zero-token background wait + auto-download generated .zip
gwb gemini --mode task --model pro --session my-audit --file ./bundle/my-repo.zip --no-wait --prompt-file ./prompt.txt
gwb gemini-wait --session my-audit --out ./audit-r1.md --download-dir ./artifacts --notify

# One-call Deep Research + merged multi-session watch (all=wake once / any=first done)
gwb gemini --mode chat --model thinking --tool deep_research --auto-confirm-dr --no-wait --session dr-1 --prompt "Research ..."
gwb gemini-wait --sessions "dr-1,dr-2,my-audit" --wait-mode all --out-dir ./results --notify

# More (Flow / Flow Music auto-execute within maxCredits; pass --dry-run to preview)
gwb gemini --mode task --model pro --session my-r2 --wait-for-reset --no-wait --prompt-file ./prompt.txt
gwb gemini-download --session my-audit --out-dir ./artifacts
gwb gemini-batch --jsonl ./prompts.jsonl --concurrency 2 --model thinking --temporary --out-dir ./batch-out
gwb notebook-ask --model thinking --prompt "Summarize key risks" --url "https://gemini.google.com/notebook/<id>"
gwb flow-image --prompt "Matte archival brass stamp on pure white background" --cutout --out-dir ./out
gwb flow-video --prompt "Slow dolly over matte archival studio desk" --duration 8 --max-credits 50 --dry-run
gwb music-generate --prompt "Warm minimalist documentary cello and piano, 92 BPM" --format wav --dry-run
```

## Key Environment Variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `GWB_DEVTOOLS_PORT_FILE` | Auto-detect | Explicit `DevToolsActivePort` path |
| `GWB_CHROME_WS_URL` | Unset | Direct `ws://127.0.0.1:<port>/...` (skips daemon) |
| `GWB_NO_DAEMON` | `0` | Set `1` to skip `gwb daemon` |
| `GWB_PERSIST_CDP` | `1` MCP / `0` CLI | Reuse CDP handle in-process |
| `GWB_WINDOW_MODE` | `worker` | `worker` (minimized window) or `main` (tab pool) |
| `GWB_ORCHESTRATION_MODE` | `cloud-first` | `cloud-first` (thin orchestrator: launch, wait, end turn; heavy work in Gemini Web) or `hybrid` (allow parallel local work while waiting) |
| `GWB_AUTO_APPROVE_TASK` | `1` | Set `0` to review Task cards manually |
| `GWB_MCP_MAX_SYNC_WAIT_MS` | `125000` | MCP sync cap (returns cleanly before 180s timeout) |
| `GWB_UPLOAD_TIMEOUT_MS` | `180000` | Gemini Web attachment upload timeout (ms) |
| `GWB_NEW_CHAT_PACING_MS` | `50000` | Minimum interval between new chats (ms) |
| `GWB_PYTHON_BIN` | `python`/`python3` | Python executable for optional media scripts |
| `GWB_HOME` | `~/.google-web-bridge` | Override runtime state directory (e.g., isolated tests) |
| `GWB_CHROME_PROFILE` | Unset | Pin Chrome profile dir/name/email (`off`/`none` disables) |
| `GWB_SILENT_DOWNLOAD` | `1` | Silent attachment downloads incl. JSON (`0` uses standard browser downloads) |
| `GWB_RCLONE_REMOTE` | `gdrive:` | Preferred `rclone` Drive remote name |

*Shared config keys in `~/.google-web-bridge/config.json` via `gwb config set <key> <val>`: `chromeProfile`, `silentDownload`, `orchestrationMode`, `maxPoolTabs`, `idleTabTtlMs`, `taskConcurrencyWarnAt`, `maxConcurrentTasks`, `autoOutThresholdChars`, etc.*

## Upgrade, Uninstall & Honest Risk Boundary

- **Upgrade**: `git pull && npm install && npm test && gwb daemon restart` (re-copy `./skills/google-web-bridge` and reload MCP client).
- **Uninstall**: `gwb worker-close && gwb daemon stop && npm unlink -g google-web-bridge` (remove MCP config, skill folder, and optionally `~/.google-web-bridge/`).
- **Honest Risk & Non-Goals**: Drives your real signed-in Chrome over local CDP (`127.0.0.1`, random token + `timingSafeEqual`, GUID redaction, runtime state isolated in `~/.google-web-bridge/`). **Zero cookie export, zero proxy, zero CAPTCHA bypass — yet NOT "zero risk"**: burst loads can trigger reCAPTCHA or rate limits, and extreme abuse risks ToS action. For 100% official SLA and zero account risk, use the paid Gemini API.

## Credits & License

Built with **Gemini 4 Neon** on standard CDP, `@modelcontextprotocol/sdk`, and `zod`. Design inspired by `usedhonda/chrome-ai-bridge`, `doggy8088/ask-bridge`, `sjeon87/gemini-web-mcp`, `ahmedverona34-bot/gemini-web-mcp`, `hicancan/gemini-web-skills`, `teng-lin/notebooklm-py`, `jacob-bd/notebooklm-mcp-cli`, `DaBinBinah/gemini-mcp-bridge`, `Mag1cFall/Gemini-Web2API`, and `zexadev/gemini-web2api-go`.

Unofficial personal tool, not affiliated with Google. [MIT License](./LICENSE). Leave a ⭐ Star if it helps!
