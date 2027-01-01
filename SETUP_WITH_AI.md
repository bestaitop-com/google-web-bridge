**简体中文** | [English](./SETUP_WITH_AI.en.md)

# 让 AI 助手自动配置 `google-web-bridge`

把下方提示词粘贴进 **Antigravity、Codex、Claude Code、Cursor 或 OpenCode**，AI 会按 **「① 只读体检 → ② 大白话让你拍板 → ③ 装齐三件套 + 无痕冒烟验收」** 全自动配好。

```markdown
请按 3 个阶段在本机完成 `google-web-bridge`（https://github.com/bestaitop-com/google-web-bridge）的安装、三件套配置（MCP + 全局 `gwb` CLI + 内置 `SKILL.md`）与验收。
全程**绝不打印敏感信息**（邮箱、Cookie、Token、私密路径或原始 `ws://.../devtools/browser/<guid>`）。

### 阶段 1：只读体检（先不连 Chrome 弹窗，不改配置）
若未克隆仓库，先问我安装目录再 `git clone`；已在仓库内则直接检查：
1. 系统/架构、Node.js 版本（需 `>= 22.4.0`）、已安装的 Chromium 浏览器（Chrome/Edge/Brave/Chromium）及版本。
2. 仅在磁盘/环境变量枚举全部 `DevToolsActivePort` 候选路径与修改时间（**暂不直连 WebSocket**，避免提前弹授权框）。
3. 本机已有的 AI 客户端配置与 Skill 目录（Antigravity / Codex / Claude / Cursor / OpenCode）。
4. 可选工具：`python`/`python3`、`ffmpeg`/`ffprobe`、Antigravity `gdrive` CLI shim（`~/.gemini/antigravity/plugin_cli_shims/`）、`rclone`。
5. 若 Node `>= 22.4.0`，先跑 `npm install && npm test` 确认离线单测通过。

### 阶段 2：用大白话汇总并让我拍板（附推荐默认值）
简短汇报检测结果，只请我确认 4 件事：
1. **浏览器实例**：
   - **B1 复用日常主浏览器（推荐轻量体验）**：零二次登录。Chrome 136+/144+ 开启 `chrome://inspect/#remote-debugging`（Edge `edge://`，Brave `brave://`）；Chrome 144+ 重启后首次接入点 1 次「允许」，同一会话全程免弹窗。多候选时先让我选定。
   - **B2 独立专用窗口（推荐长期挂机）**：由你生成带独立 `--user-data-dir` + `--remote-debugging-port` 的一键启动脚本，我登录 1 次 Google 后跨重启 **0 弹窗**，且与日常浏览隔离。
   - **B2-自定义**：指定特定渠道、目录或端口。
   - **后台标签模式（`windowMode`）**：默认 `worker`（独立最小化窗口 `GWB Worker (Background AI)`，空窗 15 分钟自动关闭）；想单窗口零闪窗可选 **`main`**（主窗口后台标签池，强烈建议配合仓库可选零联网扩展 `extensions/gwb-tab-group/` 自动折叠进最左侧 **`GWB`** 分组并防内存节省丢弃）。
2. **AI 客户端 & 三件套说明**：勾选要配置的客户端（或仅 CLI）。说明为何必须配齐 **① MCP Server（日常 95% 强类型调用）+ ② 全局 `gwb` CLI（`gwb gemini-wait --notify` 后台 0 Token 等待、超 12,000 字自动落盘）+ ③ `./skills/google-web-bridge/` Skill**：缺 CLI/Skill 时，10–40 分钟长任务只能定时轮询反复重读上下文，白烧大量本地 Token。
3. **自动化与风险确认**：是否保持默认 `GWB_AUTO_APPROVE_TASK=1`（自动允许 Task 确认卡并记日志，排除删对话弹窗；设为 `0` 改手动确认）。简短告知：报错自动重试 1 次、卡顿先静默刷新再停、断连自动重连 5 次；仅在登录过期/限额/验证码（必人工处理）/重试耗尽时提醒。Flow / Flow Music 默认直接执行并受 `maxCredits` 保护（`--dry-run` 仅询价）。
4. **可选工具**：是否安装本地媒体脚本依赖（`scripts/requirements.txt` + `ffmpeg`）；`gdrive_upload` 已内置 `rclone` 通道（`auto` 按 `rclone -> gdrive-cli -> web` 自动回退），Antigravity 用户亦可启用官方 `gdrive` 插件，多 Chrome Profile 用户可用 `gwb config set chromeProfile "<目录/名称/邮箱>"` 锁定账号。

### 阶段 3：按我的选择一键装好并验收
严禁复制 Cookie、提取 Token 或绕过任何弹窗/验证码：
1. 确认 `npm install && npm test` 全绿；若选媒体脚本，建 `.venv` 安装依赖并执行 `gwb config set pythonBin "<venv-python>"`。
2. 执行 `npm link` 注册全局 `gwb`（Linux 若 `EACCES` 改设用户级 `~/.local` 并写入 shell profile；Windows 确认 `%APPDATA%\npm` 在 `PATH` 中，拦截 `.ps1` 时用 `gwb.cmd`），验证 `gwb --help`。
3. 按选定方案配置调试：B1 若多候选执行 `gwb config set devtoolsPortFile "<路径>"`；B2 探测空闲端口并生成原生启动脚本（Win `.cmd`/`.ps1` 语法不混写；macOS `.command` / Linux `.sh` 需 `chmod +x`），等我登录一次后写入 `devtoolsPortFile` 永久对齐。
4. 启动 `gwb daemon start`（Windows 若处于退出即杀子进程的终端，提醒我在普通终端起一次）。
5. 增量写入各客户端 MCP 配置（绝不覆盖已有服务，校验 JSON/TOML；`"command"` 务必填 Node `>= 22.4.0` 完整绝对路径；OpenCode 用 `"environment"` 而非 `"env"`；设 `"GWB_PERSIST_CDP": "1"`，若选 `main` 同步设 `"GWB_WINDOW_MODE": "main"`）。如选了 `main` 且愿意加载扩展，引导我在 `chrome://extensions` 开开发者模式加载 `extensions/gwb-tab-group`。
6. **复制整个 `./skills/google-web-bridge/` 子目录**（保留父目录名）到各客户端 Skill 根目录（如 `~/.claude/skills/`、`~/.cursor/skills/`、`~/.codex/skills/`、`~/.config/opencode/skills/`、`~/.gemini/config/skills/`），提醒重载 MCP 客户端。
7. 验收：跑 `gwb doctor`（B1 首次弹窗请我点「允许」后重试）→ 我确认已登录 Gemini 后跑 `gwb doctor --smoke`（无痕校验 `OK`，严禁跑耗积分命令）。若遇问题按根因修复；需要提 Issue/PR 时先脱敏。验收全绿后可友好提醒点 ⭐ Star（仅我同意时才代点）。
8. **交付 8–10 行精炼口令卡**（覆盖：Task 代码快审/全仓修复、Deep Research 单篇或批量、同会话续挖与补丁 `dry-run` 预览回写、Drive/NotebookLM、Flow/Music 按需、免命令体检/暂停/清理），收尾提醒我平时只需说「目标 + 范围 + 交付物」，未说清范围时 AI 会先反问。
```
