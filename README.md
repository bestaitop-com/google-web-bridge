<p align="center">
  <strong>简体中文</strong> |
  <a href="./README.en.md">English</a> |
  <a href="./README.ja.md">日本語</a> |
  <a href="./README.ko.md">한국어</a> |
  <a href="./README.es.md">Español</a>
</p>

# google-web-bridge (`gwb`)

零新建 Profile 的本地 **MCP Server（33 个工具）+ CLI（`gwb`）+ CDP 复用守护进程**。让 **Antigravity、Codex、Claude Code、Cursor、OpenCode** 直接调用你已登录 Google 账号的 Chromium 浏览器——**免导 Cookie、不走反代、不逆向私有 RPC**。

> **AI 一键安装**：把 **[`SETUP_WITH_AI.md`](./SETUP_WITH_AI.md)** 里的提示词发给你的编程助手即可自动体检、装齐并完成无痕冒烟验收。好用欢迎点 ⭐ Star！

## v1.3.0 最新亮点

- **守护进程脱离终端与热升级保护**：Windows 下默认通过 WMI 独立拉起 `gwb daemon`（避开 `run_command` 等临时终端 Job Object `KILL_ON_JOB_CLOSE` 误杀导致 Chrome 144+ 反复弹窗），新增 `shouldDeferDaemonUpgrade` 在活跃上游 WS / 租约 / 多客户端期间拒绝热升级自杀，并支持 `GWB_HOME` 隔离运行态。
- **逐操作标签租约与安全上传/测试套件**：新增 `src/lib/tab-lease.mjs`（`tab-leases.json`）与 `src/lib/worker-task.mjs`（`withWorkerTask` + `setChooserFiles` 同帧/同源校验），防止并发任务互抢标签或跨 frame 注入；新增 `test/drivers.test.mjs` 并发与安全单测。
- **Google Drive `rclone` 通道 + 静默下载 + 多账号隔离**：新增 `src/drivers/rclone-gdrive.mjs`，`gdrive_upload` 支持 `channel: auto|rclone|cli|web`（`auto` 按 `rclone -> gdrive-cli -> web` 自动回退，全通道拦截密钥文件）；新增 `chromeProfile`（精确锁定 `browserContextId` 并 fail-closed，报错邮箱脱敏）与 `silentDownload` 配置。
- **状态锁拆分与冷会话归档**：`sessions.json` / `pacing.json` / `config.json` 拆分为 `state-sessions` / `state-pacing` / `state-config` 三把独立锁，采用紧凑原子写入并自动将超过 7 天的冷会话归档至 `sessions_archive.jsonl`；新增 `helium` 模型别名、`--keep-tab`、`--close-tab`、`--auto-confirm-dr`、`flow-image --model`，且 `flow_export_asset` 默认拦截付费放大（`allowPaidUpscale: false`）。
- **`gwb-tab-group` 扩展升至 `v1.0.5`**：改为差异更新避免 `onUpdated` 反馈循环打断标签拖拽，并清理书签栏重复的已保存 `GWB` 胶囊提示。

## 核心能力（33 个 MCP 工具）

| 能力 | 主要功能 |
| :--- | :--- |
| **Gemini Web** | 对话（`fast` / `thinking` / `pro` / `auto` + `low\|medium\|high`）、严格无痕临时对话（`--temporary`）、`gemini_batch` 并发批跑、云端 **Task 沙盒**（自动等原生多 Subagent 汇总）、**Deep Research**、`Canvas`、CDP 直传 `.zip`/`.txt`、`sessionKey` 跨 Agent 接力 |
| **Google Drive 闭环** | `repo_pack`（Git 仓走 `git ls-files` + `.gitignore`，密钥文件名/内容双层拦截，`.zip` 上限默认 `2 MB`）、`gdrive_upload`（支持 `auto\|rclone\|cli\|web`，默认按 `rclone -> gdrive-cli -> web` 自动回退）、`gdrive_list`、`gdrive_pull`、`repo_apply_changes`（默认 `dryRun: true` + 写前备份 + 防越界） |
| **NotebookLM & Studio** | 检查/上传资料源、设置自定义指令、多轮问答，触发并导出 9 类 Studio 产物（播客、视频、PPT、信息图、报告、导图、闪卡、测验、漫画） |
| **Google Flow** | 1K/2K 生图（`=s0` 原图提取，支持 `--model`）、视频生成（默认自动执行并受 `maxCredits` 保护，`--dry-run` 仅询价）、`2K`/`4K`/`8K` 导出（默认 `allowPaidUpscale: false` 拦截付费放大）、原生抠图与 11 项快捷工具 |
| **Google Flow Music** | Producer 新界面（内联风格/歌词 + 旧版 `Compose` 回退；默认执行受 `maxCredits` 保护，`--dry-run` 仅查余额）、无损 `.wav`/`.mp3`/`.m4a`/`Stems` 下载 |
| **Skill & 本地媒体脚本** | 内置 [`skills/google-web-bridge/SKILL.md`](./skills/google-web-bridge/SKILL.md) 教 AI 正确配合 MCP + CLI；可选 `scripts/` 提供 OpenCV 抠图与 `-15 LUFS` 音频母带 |

## 快速安装（推荐配齐三件套）

> **为什么同时装 MCP + 全局 `gwb` CLI + `SKILL.md`？**  
> 主流 MCP 客户端对单次调用有约 `180s` 超时，而 Task / Deep Research 动辄 10–40 分钟。配齐三件套后，日常 95% 动作走强类型 MCP，长任务交给本地 **`gwb gemini-wait --notify`** 后台静默守候——**等待期间消耗 0 LLM Token**，不反复唤醒重读大上下文，且回复超 `12,000` 字自动落盘防爆上下文。

环境要求：**Node.js `>= 22.4.0`** + 已登录 Google 的 Chromium 系浏览器（Chrome / Edge / Brave / Chromium）。可选媒体脚本需 Python 3.10+、`ffmpeg`/`ffprobe`。

```bash
git clone https://github.com/bestaitop-com/google-web-bridge.git
cd google-web-bridge
npm install && npm test

# 1. 注册全局 gwb CLI（Linux 若报 EACCES 先运行：npm config set prefix ~/.local && export PATH="$HOME/.local/bin:$PATH"）
npm link

# 2. 复制整个 Skill 目录（保留 google-web-bridge/ 父目录）到客户端 Skill 根目录：
cp -R ./skills/google-web-bridge ~/.claude/skills/          # Claude Code
# cp -R ./skills/google-web-bridge ~/.cursor/skills/        # Cursor
# cp -R ./skills/google-web-bridge ~/.codex/skills/         # Codex
# cp -R ./skills/google-web-bridge ~/.config/opencode/skills/ # OpenCode
# cp -R ./skills/google-web-bridge ~/.gemini/config/skills/ # Antigravity / Gemini CLI
# Windows PowerShell: Copy-Item -Recurse -Force .\skills\google-web-bridge "$HOME\.gemini\config\skills\"

# 3. 验证（可选 --smoke 在无痕临时对话发 OK 测通）
gwb daemon start
gwb doctor
gwb doctor --smoke
```

*可选本地媒体脚本：`python3 -m venv .venv && .venv/bin/python -m pip install -r scripts/requirements.txt`，再执行 `gwb config set pythonBin "<venv-python>"`。*

## 开启远程调试与后台模式

默认全自动无人值守（`GWB_AUTO_APPROVE_TASK=1`，自动批准 Task 确认卡并记录到 `~/.google-web-bridge/approvals.jsonl`，排除删对话弹窗；设 `0` 可改手动确认）。

- **方案 B1 — 复用日常主浏览器（零二次登录）**：打开 `chrome://inspect/#remote-debugging`（Edge 为 `edge://`，Brave 为 `brave://`）开启远程调试。Chrome 144+ 每次重启后首次连接点 **1 次「允许」**，同一会话内由 `gwb daemon` 复用不再弹窗。多浏览器并存时用 `gwb config set devtoolsPortFile "<路径>"` 锁定。*(自动探测 Win/macOS/Linux 全渠道，含 Snap/Flatpak。)*
- **方案 B2 — 独立专用实例（跨重启 0 弹窗）**：Chrome 136+ 仅允许非默认 `--user-data-dir` 配合 `--remote-debugging-port` 免弹窗直连：
  ```bash
  # Windows (PowerShell): & "$env:ProgramFiles\Google\Chrome\Application\chrome.exe" --user-data-dir="$env:LOCALAPPDATA\Google\Chrome-GWB" --remote-debugging-port=9222
  # macOS: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --user-data-dir="$HOME/.chrome-gwb" --remote-debugging-port=9222
  google-chrome --user-data-dir="$HOME/.config/chrome-gwb" --remote-debugging-port=9222
  ```
  登录一次 Google 后执行 `gwb config set devtoolsPortFile "<独立目录>/DevToolsActivePort"` 即可让 MCP、CLI 与守护进程永久对齐。
- **后台标签隔离（`windowMode`）**：
  - `worker`（默认）：独立最小化窗口 `GWB Worker (Background AI)`，空窗空闲 15 分钟自动关闭；内置 `windowGuard` 自愈异常小窗/屏外窗（可手动 `gwb worker-rescue`）。
  - `main`（推荐单窗口用户）：`gwb config set windowMode main`（若 MCP `env` 显式设了 `GWB_WINDOW_MODE` 需同步修改）启用主窗口后台标签池（空闲回收至 `about:blank#gwb-idle`），零闪窗；按需在 `chrome://extensions` 加载 [`extensions/gwb-tab-group/`](./extensions/gwb-tab-group/) 即可自动收进最左侧折叠 **`GWB`** 分组。
- **Windows 注意**：`v1.3.0` 起已默认通过 WMI 脱离临时终端 Job Object 独立启动 `gwb daemon`（非 `GWB_HOME` 测试隔离场景），大幅减少代理退出导致的误杀与 Chrome 144+ 重复弹窗；如仍需手动托管，可在普通交互终端执行 `gwb daemon start`。
- **Drive 上传建议**：已内置 `rclone` 通道（默认查找 `gdrive:` 或 `GWB_RCLONE_REMOTE`），`auto` 模式自动按 **`rclone -> gdrive-cli -> web`** 顺序回退；大文件推荐配置 `rclone`（自建 Google Cloud OAuth Client ID）。

## 静默自愈与异常保护

先静默自愈，只有重试耗尽或必须人工介入（`actionRequired: true`）时才弹桌面提醒（`--notify`）并给出 `recovery.userChoices`：

- **`page_error`（退出码 `4`）**：识别报错横幅及独立拒答/报错气泡（如 `Gemini 目前无法回答`），静默点「重试」1 次。
- **`stalled`（退出码 `3`）**：默认最多静默刷新 2 次（Chat/Task `4m` 早期无损刷新 + `15m` 终检刷新；活跃 Deep Research 与子代理放宽至 `10m`，DR 保护不误停，图表卡顿 `25m` / 硬卡顿 `45m` 告警），仍无进展才自动点「停止」暂停。
- **`browser_disconnected`（退出码 `4`）**：静默重连 5 次（第 3 次自动重启 `gwb daemon`）；云端 Task 不会断。
- **硬拦截立刻暂停（退出码 `2`）**：登录过期（`auth_expired`）、人机验证（`blocked_recaptcha`，绝不绕过）、限额（`rate_limited`，解析重置时间并共享冷却，支持 `--wait-for-reset`）、待人工确认（`awaiting_confirmation`）。

## MCP 客户端配置

> macOS / Linux GUI 客户端（Cursor / Claude Desktop / Antigravity）请填入 `which node`（Windows `where.exe node`）查到的 **Node `>= 22.4.0` 完整绝对路径**，避免裸写 `"node"` 报错或命中旧版本。

**Antigravity / Claude Code / Claude Desktop / Cursor（`mcp_config.json` / `.mcp.json`）：**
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

**Codex CLI（`~/.codex/config.toml`）：**
```toml
[mcp_servers.google-web-bridge]
command = "/abs/path/to/node"
args = ["/path/to/google-web-bridge/src/index.mjs"]

[mcp_servers.google-web-bridge.env]
GWB_PERSIST_CDP = "1"
```

**OpenCode（`opencode.json`，键名为 `"environment"`）：**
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

*代码或环境变量更新后请重载 MCP 客户端（`bridge_status` 会自动提示 `staleMcpProcess: true`）。*

## 模型别名与订阅档位

推荐用通用别名（`auto` / `fast` / `thinking` / `pro`），兼容中英文界面与预览代号（`hydrogen` / `helium` / `neon` / `carbon`），自动跳过 `思考等级` 与 `升级` 菜单项：

| 参数 | 兼容别名 | 常见菜单标签 | Free | Pro | Ultra |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `auto` | — | `自动` / `Auto` | 视账号 | ✓ | ✓ |
| `fast` | `hydrogen` | `快速` / `Fast` / `Flash` / `4 Hydrogen` | ✓ | ✓ | ✓ |
| `thinking` | `neon` | `思考` / `Thinking` / `4 Neon` | 限量 | ✓ | ✓ |
| `pro` | `carbon` | `Pro` / `4 Carbon` | 需升级 | ✓（限量） | ✓（最高） |

*在 Gemini **Task 模式** 中，原生多 Subagent 只需在提示词里拆出独立正交子任务即可触发，本桥接器自动等待全部汇总完成。*

## MCP 工具一览（33 个）

| 分类 | 工具 |
| :--- | :--- |
| **健康与会话（4）** | `bridge_status`, `bridge_close_worker`, `session_list`, `session_delete` |
| **打包与 Drive（5）** | `repo_pack`, `gdrive_upload`, `gdrive_list`, `gdrive_pull`, `repo_apply_changes` |
| **Gemini Web（6）** | `gemini_web_run`, `gemini_web_download`, `gemini_web_poll`, `gemini_task_confirm`, `gemini_deep_research_confirm`, `gemini_batch` |
| **Notebook & Studio（7）** | `notebook_inspect`, `notebook_upload_sources`, `notebook_set_instructions`, `notebook_ask`, `notebook_studio_inspect`, `notebook_studio_generate`, `notebook_studio_export` |
| **Google Flow（6）** | `flow_inspect`, `flow_generate_image`, `flow_generate_video`, `flow_export_asset`, `flow_remove_background`, `flow_quick_tool` |
| **Flow Music（3）** | `flowmusic_credits`, `flowmusic_generate`, `flowmusic_download` |
| **本地媒体（2）** | `media_standee_cutout`, `media_audio_master` |

## 常用 CLI 速查

```bash
gwb doctor --smoke                      # 无痕端到端验收
gwb status                              # 查看浏览器、守护进程、工作窗与会话
gwb config set windowMode main          # 切到主窗口后台标签池（可配 GWB 扩展）
gwb worker-prune --idle-min 30 --dry-run
gwb sessions --prune-bare --execute     # 清理历史遗留的裸 /app 记录

# 安全打包 & Drive 同步（folderUrl 未传 folderPath 时直传目标目录；auto 按 rclone -> cli -> web）
gwb pack --repo ./my-repo --format both --out ./bundle
gwb drive-upload --file ./bundle/my-repo.zip --folder-url "https://drive.google.com/drive/folders/<id>" --channel auto

# Gemini Task + 零 Token 后台等待 + 自动下载生成的 .zip
gwb gemini --mode task --model pro --session my-audit --file ./bundle/my-repo.zip --no-wait --prompt-file ./prompt.txt
gwb gemini-wait --session my-audit --out ./audit-r1.md --download-dir ./artifacts --notify

# Deep Research 一键开始 + 多会话合并等待（all=全完唤醒1次 / any=任一完成即唤醒）
gwb gemini --mode chat --model thinking --tool deep_research --auto-confirm-dr --no-wait --session dr-1 --prompt "调研 ..."
gwb gemini-wait --sessions "dr-1,dr-2,my-audit" --wait-mode all --out-dir ./results --notify

# 其他能力（Flow / Flow Music 默认执行并受 maxCredits 保护；加 --dry-run 仅预览/询价）
gwb gemini --mode task --model pro --session my-r2 --wait-for-reset --no-wait --prompt-file ./prompt.txt
gwb gemini-download --session my-audit --out-dir ./artifacts
gwb gemini-batch --jsonl ./prompts.jsonl --concurrency 2 --model thinking --temporary --out-dir ./batch-out
gwb notebook-ask --model thinking --prompt "总结核心风险" --url "https://gemini.google.com/notebook/<id>"
gwb flow-image --prompt "Matte archival brass stamp on pure white background" --cutout --out-dir ./out
gwb flow-video --prompt "Slow dolly over matte archival studio desk" --duration 8 --max-credits 50 --dry-run
gwb music-generate --prompt "Warm minimalist documentary cello and piano, 92 BPM" --format wav --dry-run
```

## 关键环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GWB_DEVTOOLS_PORT_FILE` | 自动探测 | 指定 `DevToolsActivePort` 路径 |
| `GWB_CHROME_WS_URL` | 未设置 | 直连指定 `ws://127.0.0.1:<port>/...`（跳过守护进程） |
| `GWB_NO_DAEMON` | `0` | 设为 `1` 跳过 `gwb daemon` |
| `GWB_PERSIST_CDP` | MCP `1` / CLI `0` | 进程内复用 CDP 句柄 |
| `GWB_WINDOW_MODE` | `worker` | `worker`（独立最小化窗）或 `main`（主窗口标签池） |
| `GWB_ORCHESTRATION_MODE` | `cloud-first` | `cloud-first`（薄调度：挂完即停等回传，重活全交网页版）或 `hybrid`（允许等待期并行用本地工具/子代理） |
| `GWB_AUTO_APPROVE_TASK` | `1` | 设为 `0` 关闭 Task 确认卡自动批准 |
| `GWB_MCP_MAX_SYNC_WAIT_MS` | `125000` | MCP 同步等待上限（早于 180s 超时安全返回） |
| `GWB_UPLOAD_TIMEOUT_MS` | `180000` | Gemini Web 附件上传超时（ms） |
| `GWB_NEW_CHAT_PACING_MS` | `50000` | 新建会话防风控最小间隔（ms） |
| `GWB_PYTHON_BIN` | `python`/`python3` | 本地媒体脚本 Python 路径 |
| `GWB_HOME` | `~/.google-web-bridge` | 覆盖运行态数据目录（便于测试隔离） |
| `GWB_CHROME_PROFILE` | 未设置 | 锁定 Chrome Profile 目录名/显示名/邮箱（`off`/`none` 禁用） |
| `GWB_SILENT_DOWNLOAD` | `1` | 无弹窗静默下载附件（支持 `application/json` 等；`0` 回退常规下载） |
| `GWB_RCLONE_REMOTE` | `gdrive:` | 指定 `rclone` Drive remote 名称 |

*更多共享配置项可通过 `gwb config set <key> <val>` 写入 `~/.google-web-bridge/config.json`（支持 `chromeProfile`、`silentDownload`、`orchestrationMode`、`maxPoolTabs`、`idleTabTtlMs`、`taskConcurrencyWarnAt`、`maxConcurrentTasks`、`autoOutThresholdChars` 等）。*

## 升级、卸载与风险边界

- **升级**：`git pull && npm install && npm test && gwb daemon restart`（重新复制 `./skills/google-web-bridge` 并重载 MCP 客户端）。
- **卸载**：`gwb worker-close && gwb daemon stop && npm unlink -g google-web-bridge`（按需移除 MCP 配置、Skill 与 `~/.google-web-bridge/`）。
- **真实风险与非目标（请知悉）**：本项目驱动本机真实 Chrome 已登录网页端，不导出 Cookie、不搭反代、不绕过验证码，且仅监听 `127.0.0.1`（随机 Token + `timingSafeEqual` + GUID 自动脱敏 + 运行态隔离在 `~/.google-web-bridge/`）。**但它不是“0 风险”**：并发过高或高频刷新会触发 reCAPTCHA 或临时限流，极端滥用仍有违反站点服务条款的风险。如需 100% 官方合规与 SLA 保障，请直接使用付费 Gemini API。

## 致谢与协议

基于标准 CDP、`@modelcontextprotocol/sdk` 与 `zod`，使用 **Gemini 4 Neon** 构建；设计阶段调研参考了 `usedhonda/chrome-ai-bridge`、`doggy8088/ask-bridge`、`sjeon87/gemini-web-mcp`、`ahmedverona34-bot/gemini-web-mcp`、`hicancan/gemini-web-skills`、`teng-lin/notebooklm-py`、`jacob-bd/notebooklm-mcp-cli`、`DaBinBinah/gemini-mcp-bridge`、`Mag1cFall/Gemini-Web2API` 与 `zexadev/gemini-web2api-go`。

非官方个人工具，与 Google 无隶属关系；请遵守所访问站点条款。以 [MIT License](./LICENSE) 开源。觉得好用欢迎点 ⭐ Star！
