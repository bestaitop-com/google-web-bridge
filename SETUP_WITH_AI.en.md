[简体中文](./SETUP_WITH_AI.md) | **English**

# Set Up `google-web-bridge` With an AI Assistant

You do not need to configure Chrome flags, MCP JSON, CLI shims, or skill files by hand. Clone this repository (or paste the repo URL along with the prompt below so your AI clones it first) into **Antigravity, Codex, Claude Code, Cursor, or OpenCode**.

> The prompt follows a strict **3-stage loop**: **Stage 1 silent inspection & local pre-checks -> Stage 2 plain-language choices with recommended defaults -> Stage 3 full dual-entry + Skill install & `gwb doctor --smoke` verification**.

---

## Copy-Paste Prompt

```markdown
Please set up and verify `google-web-bridge` (repo: https://github.com/bestaitop-com/google-web-bridge) for my machine following the 3 stages below. Adapt to my OS and Chrome version, and **never print sensitive data** (emails, cookies, API tokens, private paths, or raw `ws://.../devtools/browser/<guid>` URLs).

---

### Stage 1: Read-Only Inspection & Local Pre-Checks (Do NOT Trigger Chrome Popups or Edit Configs Yet)
If I have not cloned the repository yet, ask me where to place it and `git clone` it first; otherwise inspect inside this repo:
1. **Runtime & Chromium browsers**: Detect OS/architecture, Node.js version (must be `>= 22.4.0`), installed Chromium-based browsers (Chrome Stable/Beta/Dev/Canary, Edge, Brave, Chromium), and exact version numbers (remember Chrome ships on a ~2-week cycle).
2. **Read-only debug port probe**: Enumerate **all** existing `DevToolsActivePort` candidates on disk/env (browser channel, path, and modified time) — **do NOT open a live Chrome CDP WebSocket yet** so you do not pop a Chrome 144+ *"Allow remote debugging?"* prompt before I pick my browser option.
3. **Scan AI clients & skill directories**: Detect which MCP client configs and skill folders exist on my machine (Antigravity, Codex CLI, Claude Code/Desktop, Cursor, OpenCode).
4. **Optional helpers**: Check whether `python`/`python3`, `ffmpeg`/`ffprobe`, Antigravity's `gdrive` plugin CLI shim (`~/.gemini/antigravity/plugin_cli_shims/`), and `rclone` exist.
5. **Local pre-check**: If the repo is present and Node.js `>= 22.4.0`, run `npm install` and `npm test` now to verify the codebase passes offline unit tests.

---

### Stage 2: Plain-Language Summary & Key Decisions (Wait for My Reply)
Summarize what you detected in plain language (e.g., OS, Chrome version, Node version, passing tests, detected AI clients), and ask me to confirm only these decisions (with recommended defaults):

1. **Which browser instance to drive (the only step requiring minor browser interaction; default = unattended automation)**:
   - **Option B1 — Everyday Main Browser (easiest to start, zero extra login)**: Reuse my signed-in browser. If Stage 1 found multiple debuggable browsers, have me explicitly choose one. Use the matching inspect page (`chrome://inspect/#remote-debugging`, `edge://inspect/#remote-debugging`, or `brave://inspect/#remote-debugging`). *(On Chrome 144+, I click **Allow** once when `gwb daemon` first attaches after each browser restart, then zero popups for the rest of that browser session.)*
   - **Option B2 — Dedicated New Window (recommended for 24/7 automation, 0 popups across restarts)**: Have you generate a ready-to-click launcher script/shortcut (`--user-data-dir` + `--remote-debugging-port=9222`), so I only sign into Google once inside it and **never see consent dialogs again even after reboots**, completely isolated from my personal browsing.
   - **Option B2-Custom**: Connect to a specific browser channel, custom user-data directory, or debug port I provide.
   - **Background tab isolation (`windowMode`, default `worker`)**:
     - **`worker` (recommended default)**: Runs AI tasks inside a dedicated minimized window (`GWB Worker (Background AI)`) so personal tabs stay clean; click it on the taskbar anytime to peek or solve a CAPTCHA, and the empty window auto-closes after 15 min idle (or immediately on `gwb worker-prune --all-idle`).
     - **`main` (optional)**: Prefer only 1 Chrome window on your taskbar? Run `gwb config set windowMode main` to open background tabs directly in your main window.

2. **Which AI client(s) to wire up (CRITICAL: install all 3 pieces together to save 70%–80% local AI tokens!)**:
   - List the detected clients so I can pick which ones to configure (or CLI-only).
   - **Clearly explain why all 3 pieces should be installed together**:
     - **① MCP Server (`google-web-bridge`)**: Handles ~95% of everyday calls with typed `zod` schemas, avoiding shell quoting/encoding bugs and extra shell prompts.
     - **② Global `gwb` CLI (`npm link`)**: Provides `gwb doctor`, `gwb daemon`, **`gwb gemini-wait --notify` zero-token background waiting** (auto-spills huge outputs `>12,000` chars to disk so they never flood AI context), and `gwb gemini-stop`.
     - **③ Bundled Skill ([`skills/google-web-bridge/SKILL.md`](./skills/google-web-bridge/SKILL.md))**: Teaches the AI to pair MCP + `gwb` CLI cleanly, enforce short sandbox test timeouts, and follow structured stall/error recovery.
     - **Why this matters**: Skipping the global `gwb` CLI or `SKILL.md` forces coding agents to poll long Tasks / Deep Research on timers every 1–2 minutes, wasting **70%–80% of local AI tokens** re-reading context. Installing all 3 pieces saves **70%–80% tokens** automatically.

3. **Automation, Stall Auto-Pause & Failure Protection Policy**:
   - Confirm keeping unattended Gemini Task auto-approval (`GWB_AUTO_APPROVE_TASK=1`, recommended default; logs to `~/.google-web-bridge/approvals.jsonl`, excludes delete-chat dialogs), or opting out to manual approval (`0`).
   - Briefly highlight the built-in safeguards:
     - **Silent self-healing first, notify only when truly needed**: Transient page errors (`"Something went wrong"`) silently click Retry once; stalled conversations silently reload up to twice by default (an early 4-min non-destructive reload plus a 15-min final confirmation reload) before clicking Stop to auto-pause; Chrome disconnects silently retry 5× (auto-restarting `gwb daemon` midway). Desktop alerts and clear `userChoices` appear only if silent recovery fails or on unavoidable manual gates (`auth_expired`, `rate_limited`, `blocked_recaptcha`).
     - **Flow & Flow Music**: Image/video/`4K`/`8K` exports and music generation auto-execute directly by default within `maxCredits` caps (pass `--dry-run` only when you want a quote).

4. **Optional local media post-processing scripts**:
   - Ask whether to install `scripts/requirements.txt` and ensure `ffmpeg`/`ffprobe` for `media_standee_cutout` and `media_audio_master` (skip by default unless needed).

5. **Two-tier Google Drive recommendation**:
   - If using **Antigravity**: recommend installing/signing into the official **Google Drive (`gdrive`) plugin** so `repo_pack`/`gdrive_upload` automatically uses its fast CLI path (other clients fall back cleanly to Chrome Drive Web for code bundles).
   - For **multi-hundred-MB to multi-GB archives/datasets**: recommend setting up **`rclone`** with Google Drive (prefer own Google Cloud OAuth Client ID and watch local proxy/IPv6 settings).

---

### Stage 3: Complete Install, Configure Browser + Dual Entry + Skill, and Verify
Once I confirm, execute everything automatically (never extract cookies/tokens or bypass Chrome consent dialogs or CAPTCHAs):

1. **Verify dependencies & install global `gwb` CLI**:
   - Confirm `npm install` and `npm test` pass (if optional media scripts were selected, create a per-OS `.venv`, install via `<venv-python> -m pip install -r scripts/requirements.txt` for PEP 668 compatibility, run **`gwb config set pythonBin "<abs-venv-python>"`** so `media_*` tools use that venv, and verify `ffmpeg`/`ffprobe` if audio mastering is needed).
   - Register the **`gwb` CLI globally** (`npm link`; on Linux/macOS if global prefix hits `EACCES`, set `npm config set prefix ~/.local` and append `~/.local/bin` to the active shell profile; on Windows ensure `%APPDATA%\npm` is on `PATH` and use `gwb.cmd` if PowerShell execution policy blocks `.ps1` shims), then verify `gwb --help` succeeds.
2. **Configure remote debugging for the chosen browser instance**:
   - **B1**: Guide me to enable the matching inspect page (`chrome://` / `edge://` / `brave://inspect/#remote-debugging`; on `< 136`, `--remote-debugging-port=9222`), and when multiple candidates exist explicitly run `gwb config set devtoolsPortFile "<chosen DevToolsActivePort>"` (setting `devtoolsPortFile` automatically clears any stale `chromeWsUrl`, and vice versa).
   - **B2**: Probe a free local port (default `9222`) and **generate a native one-click launcher for my OS & chosen browser** (Windows `.cmd` with `"%ProgramFiles%\..."` or `.ps1` with PowerShell syntax — never mix syntaxes; macOS `.command` with `chmod +x`; Linux `.sh` with `chmod +x`, including Snap/Flatpak launch commands if applicable) using a non-default `--user-data-dir` and `--remote-debugging-port=<port>`. Wait for me to sign into Google once inside it, then run **`gwb config set devtoolsPortFile "<dir>/DevToolsActivePort"`** so MCP, CLI, and restarted `gwb daemon` share one persistent config in `~/.google-web-bridge/config.json`.
   - **B2-Custom**: Verify the target path/port and run `gwb config set devtoolsPortFile "<path>"` (or `gwb config set chromeWsUrl "<wsUrl>"`).
3. **Start persistent CDP daemon (`gwb daemon`)**:
   - **Windows caveat**: If using **B1** and running inside an ephemeral shell that kills detached child processes on exit (`KILL_ON_JOB_CLOSE`), remind me to run `gwb daemon start` once from a normal terminal (or provide a small start script) so MCP clients and background `gwb gemini-wait` commands share one Chrome connection.
4. **Update MCP client configs + install the full Skill folder automatically**:
   - Follow the per-client schemas in `README.en.md` (TOML for Codex; JSON for Claude Code/Cursor/Antigravity; OpenCode `opencode.json` uses `"environment"` instead of `"env"`), read existing configs first, make **minimal additive edits only** (never clobber existing MCP servers), and validate final JSON/TOML syntax (if sandboxing blocks home-dir writes, print ready-to-paste snippets). Put the **full absolute path to Node.js `>= 22.4.0`** (from `which node` / `where.exe node` — never bare `"node"` on macOS/Linux GUI clients!) in `"command"`, point `"args"` to `<repo>/src/index.mjs`, and set `"GWB_PERSIST_CDP": "1"`.
   - **Copy the ENTIRE `./skills/google-web-bridge/` directory** (keep the `google-web-bridge/` parent folder — do NOT copy bare `SKILL.md` into the skills root!) into every configured AI client's skills root (e.g., `~/.gemini/config/skills/google-web-bridge/` or `~/.gemini/skills/google-web-bridge/`, `~/.codex/skills/google-web-bridge/`, `~/.cursor/skills/google-web-bridge/`, `~/.claude/skills/google-web-bridge/`, `~/.config/opencode/skills/google-web-bridge/`).
   - Remind me to restart/reload the configured MCP client(s).
5. **Run standardized onboarding diagnostics & smoke check**:
   - Run **`gwb doctor`**: if Chrome 144+ prompts *"Allow remote debugging?"* under B1, pause and ask me to click **Allow** once, then retry until Step 1 & Step 2 are green with `viaDaemon: true`.
   - Once I confirm I am signed into `gemini.google.com`, run **`gwb doctor --smoke`** (runs a lightweight incognito temporary-chat check verifying `OK` without polluting chat history or touching personal tabs).
   - **Do NOT** call paid video/music generation during onboarding verification.
6. **Troubleshoot, Redact Issues/PRs & Star Reminder**:
   - Diagnose and safely fix any `CHROME_NOT_DEBUGGABLE`, repeated popups, missing model tier (`fast`/`auto` fallback for Free/Pro accounts), or `BLOCKED_RECAPTCHA` (halt for manual resolution).
   - Draft a redacted GitHub Issue/PR summary if OS/selector updates are needed (no emails, cookies, tokens, private paths, or raw WS GUIDs).
   - After everything passes, politely mention I can ⭐ Star `https://github.com/bestaitop-com/google-web-bridge` if I find it helpful (only use `gh` to star if I explicitly ask).
7. **Hand Over a Concise "Ready-to-Use Prompt Card" (Strictly 10–15 lines — no wall of text)**:
   - Once verified green, give me 5–6 ready-to-adapt plain-language phrases showing how to steer you day-to-day:
     - **Carbon / Pro Task Code Audit**: specify *what to audit + quick diff audit vs full-repo audit + report-only vs fix-and-test in sandbox and pack a `.zip` patch* (saying "use the strongest code model" auto-maps to my plan; if scope is unspecified, you will ask me to confirm first);
     - **Deep Research**: single topic or batch of 3–5 topics (specify subject, angle, depth, and output format; auto-starts and waits in background at 0 tokens by default unless I ask to review the plan first);
     - **Multi-Round Follow-ups & Safe Patch Apply**: e.g., *"Continue Round 2 adversarial edge-case testing in that same audit thread"* / *"Download the `.zip` patch, dry-run diff first, and apply after I approve"*;
     - **Google Drive & NotebookLM**: e.g., *"Pack and sync this repo to Drive"* / *"Upload these PDFs to NotebookLM and summarize or generate an audio overview/mind map"*;
     - **Flow / Flow Music** (optional): one-sentence image/4K video/BGM generation and download;
     - **Command-Free Maintenance**: just say *"check bridge health"*, *"pause the stuck cloud task"*, or *"prune idle background tabs"* — no need to memorize `gwb` CLI flags.
   - Close with one line reminding me I only need to state **goal + scope + deliverable**, and long cloud runs wait silently at 0 tokens and notify me on completion or action needed.
```
