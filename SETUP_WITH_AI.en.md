[简体中文](./SETUP_WITH_AI.md) | **English**

# Set Up `google-web-bridge` With an AI Assistant

Paste the prompt below into **Antigravity, Codex, Claude Code, Cursor, or OpenCode**. The agent follows **Stage 1 read-only check → Stage 2 plain-language choices → Stage 3 full 3-piece install + incognito smoke test**.

```markdown
Set up and verify `google-web-bridge` (https://github.com/bestaitop-com/google-web-bridge) on my machine in 3 stages, installing all 3 pieces (MCP + global `gwb` CLI + bundled `SKILL.md`).
**Never print sensitive data** (emails, cookies, tokens, private paths, or raw `ws://.../devtools/browser/<guid>` URLs).

### Stage 1: Read-Only Check (No Chrome Popup, No Edits Yet)
If the repo is not cloned yet, ask me where to place it and `git clone` it first; otherwise inspect locally:
1. OS/architecture, Node.js version (must be `>= 22.4.0`), installed Chromium browsers (Chrome/Edge/Brave/Chromium) & versions; if multiple Chrome profiles exist, list only dir names and display labels from `Local State` (**never print emails**) so we can decide whether to pin one.
2. Enumerate all existing `DevToolsActivePort` candidates on disk/env (channel, path, mtime) — **do NOT open a live WebSocket yet** so no consent prompt fires early.
3. Detect existing AI client configs and skill folders (Antigravity / Codex / Claude / Cursor / OpenCode).
4. Check optional helpers: `python`/`python3`, `ffmpeg`/`ffprobe`, Antigravity's `gdrive` CLI shim (`~/.gemini/antigravity/plugin_cli_shims/`), and `rclone` (if present, run `rclone listremotes` only to see if `gdrive:` or another Drive remote exists — **never read `rclone.conf` tokens**).
5. If Node `>= 22.4.0`, run `npm install && npm test` to confirm offline unit tests pass.

### Stage 2: Plain-Language Summary & Choices (With Defaults)
Summarize findings briefly and ask me to confirm only 4 items:
1. **Browser instance**:
   - **B1 Main Browser (recommended easy start)**: Zero extra sign-in. Enable `chrome://inspect/#remote-debugging` (`edge://` or `brave://`). On Chrome 144+, click **Allow** once per browser restart; `gwb daemon` reuses it all session. Have me pick if multiple exist.
   - **B2 Dedicated Instance (recommended for 24/7)**: Generate a native launcher (`--user-data-dir` + `--remote-debugging-port`) so I sign in once and get **0 popups across restarts**, isolated from personal tabs.
   - **B2-Custom**: Connect to a browser channel, user-data dir, or port I specify.
   - **Multi-profile pinning (`chromeProfile`)**: If multiple Google accounts share one browser, pin a profile dir or display label (e.g. `Profile 1`); missing profiles fail closed so jobs never hit the wrong account.
   - **Background tab mode (`windowMode`)**: Default `worker` (minimized `GWB Worker (Background AI)` window, auto-closes when empty/idle 15 min); or **`main`** (single-window zero-flash tab pool — pair with optional zero-network extension `extensions/gwb-tab-group/` `v1.0.5`: drag-safe diff updates, leftmost **`GWB`** collapse, no Memory Saver discards).
2. **AI clients & 3-piece note**: Let me select clients (or CLI-only). Explain why **① MCP Server (~95% of typed calls) + ② global `gwb` CLI (`gwb gemini-wait --notify` zero-token waiting + `>12,000`-char auto-spill) + ③ `./skills/google-web-bridge/` Skill** should be installed together: without CLI/Skill, agents poll 10–40 min jobs on timers and repeatedly re-send large contexts.
3. **Automation & safeguards**: Confirm defaults: `GWB_AUTO_APPROVE_TASK=1` (auto-approves Task cards, excludes delete dialogs, logs locally; `0` = manual), `orchestrationMode="cloud-first"` (end turn while cloud runs), and `silentDownload=true` (popup-free downloads incl. JSON attachments). Mention briefly: silent retry (1× page error, up to 2× reload before auto-Stop, 5× reconnect); notifies only on completion or unavoidable manual gates (`auth_expired`, `rate_limited`, `blocked_recaptcha`). Flow video / Music auto-execute within `maxCredits` (`--dry-run` quotes only); `flow_export_asset` blocks paid 4K/8K upscales by default (`allowPaidUpscale=false`; pass `--allow-paid` to opt in).
4. **Optional helpers**: Whether to install `scripts/requirements.txt` + `ffmpeg`; `gdrive_upload` has built-in `rclone` support (uses `gdrive:` or `GWB_RCLONE_REMOTE`, `auto: rclone -> gdrive-cli -> web`, blocking secrets on every channel), and Antigravity users can also enable the official `gdrive` plugin.

### Stage 3: Install, Wire & Verify
Never copy cookies, extract tokens, or bypass consent prompts or CAPTCHAs:
1. Ensure `npm install && npm test` pass; if media scripts were selected, create `.venv`, install deps, and run `gwb config set pythonBin "<abs-venv-python>"`.
2. Run `npm link` to expose global `gwb` (Linux `EACCES`: use `npm config set prefix ~/.local` + profile `PATH`; Windows: verify `%APPDATA%\npm` on `PATH`, use `gwb.cmd` if `.ps1` is blocked) and verify `gwb --help`.
3. Configure browser debugging: B1 pins `devtoolsPortFile` if multiple exist; pin `chromeProfile` (`gwb config set chromeProfile "<dir-or-label>"`) if requested; B2 picks a free port and generates a native launcher (Win `.cmd`/`.ps1` clean syntax; macOS `.command` / Linux `.sh` with `chmod +x`), then sets `devtoolsPortFile` after I sign in once.
4. Run `gwb daemon start` (in `v1.3.0+`, Windows automatically spawns via WMI outside ephemeral Job Objects; only fall back to a regular terminal if WMI is blocked by policy).
5. Incrementally edit MCP configs (never overwrite other servers; validate JSON/TOML; use the **full absolute path to Node `>= 22.4.0`**; OpenCode uses `"environment"`; set `"GWB_PERSIST_CDP": "1"`, prefer `~/.google-web-bridge/config.json` for shared keys to avoid env/config drift, and set `"GWB_WINDOW_MODE": "main"` or custom `"GWB_RCLONE_REMOTE"` only if needed). If `main` + extension is wanted, guide me to load `extensions/gwb-tab-group` unpacked in `chrome://extensions` (when upgrading, click Reload and delete any stale duplicate Bookmarks Bar `GWB` pills once).
6. **Copy (overwrite on upgrade) the ENTIRE `./skills/google-web-bridge/` folder** (keep parent dir) into each selected client's skills root (e.g. `~/.claude/skills/`, `~/.cursor/skills/`, `~/.codex/skills/`, `~/.config/opencode/skills/`, `~/.gemini/config/skills/`), and remind me to reload the MCP client.
7. Verify with `gwb doctor` (pause for Chrome 144+ **Allow** once under B1) → once I confirm Gemini login, run `gwb doctor --smoke` (incognito `"OK"` check; never run paid Flow/Music cmds). Fix root causes and redact any Issue/PR drafts. Politely mention ⭐ Star once green (only star via `gh` if I explicitly ask).
8. **Deliver an 8–10 line Prompt Card** covering: Task code audit/fix, `gemini-wait --keep-tab`/`--auto-confirm-dr` & `gemini-stop --close-tab`, single/batch Deep Research, `dry-run` patch apply, `drive-upload --channel auto|rclone|cli|web`, NotebookLM, optional Flow (`--model` / `--allow-paid`) & Music, and health/prune — ending with a reminder that I just state **goal + scope + deliverable** (ask if scope is unclear).
```
