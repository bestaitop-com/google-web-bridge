**简体中文** | [English](./SETUP_WITH_AI.en.md)

# 让 AI 助手自动帮你配置 `google-web-bridge`

你无需自己研究 Chrome 调试参数、MCP JSON 配置、CLI 命令或 Skill 安装目录。把本仓库克隆到本地（或直接把仓库地址和下方提示词一起发给 AI 让它先拉取），在 **Antigravity、Codex、Claude Code、Cursor 或 OpenCode** 中粘贴以下提示词即可。

> 提示词遵循 **「阶段 1：AI 先静默预检实测 → 阶段 2：用大白话出方案让你拍板 → 阶段 3：AI 全自动装完双入口 + Skill 并用 `gwb doctor --smoke` 验收」**。

---

## 直接复制以下提示词

```markdown
请按以下 3 个阶段为我的本机完成 `google-web-bridge`（仓库：https://github.com/bestaitop-com/google-web-bridge）的安装、双入口配置（MCP + 全局 `gwb` CLI + 内置 `SKILL.md`）与验收测试。
全程遵循自适应原则，且**绝不在输出中打印任何敏感信息**（邮箱、Cookie、API Token、本机私密用户名敏感文件，或原始 `ws://.../devtools/browser/<guid>` 地址）。

---

### 阶段 1：只读体检与本地预检（先不连 Chrome 弹窗，也先不改配置）
如果我还没克隆仓库，先问我准备装在哪个目录并替我 `git clone`；如果当前已在仓库目录内，请直接执行只读检查：
1. **运行环境与浏览器**：检测我的操作系统/架构、Node.js 版本（必须 `>= 22.4.0`）、本机已安装的 Chromium 系浏览器（Chrome Stable/Beta/Dev/Canary、Edge、Brave 或 Chromium）及精确版本号（注意 Chrome 约 2 周一更新，远程调试规则因版本而异）。
2. **只读端口检查**：仅在磁盘/环境变量层面**枚举全部**已存在的 `DevToolsActivePort` 候选路径（列出浏览器名、路径与修改时间），**此阶段先不要直接连接 Chrome WebSocket**（以免在我选好方案前突然弹出 Chrome 144+ 授权确认框）。
3. **扫本机 AI 客户端与 Skill 目录**：检测我电脑上已经安装了哪些客户端配置与 Skill 目录（Antigravity、Codex CLI、Claude Code/Desktop、Cursor、OpenCode）。
4. **选配工具链检查**：检测 `python`/`python3`、`ffmpeg`/`ffprobe`、Antigravity 的 `gdrive` 插件 CLI shim（`~/.gemini/antigravity/plugin_cli_shims/`）以及 `rclone` 是否就绪。
5. **本地基础预检**：若 Node.js `>= 22.4.0` 且仓库已在本地，先运行 `npm install` 和 `npm test` 确认代码和离线单元测试通过。

---

### 阶段 2：用大白话汇总体检结果，让我拍板选方案
用通俗易懂的语言告诉我你测到了什么（例如“已检测到 Windows + Chrome 158 + Node v24，发现你有 Antigravity 和 Codex，且本地单元测试全部通过”），然后只请我确认以下几件核心决定（尽量附带推荐默认值）：

1. **选择要驱动的浏览器实例（唯一需要你动一下手的环节，默认均为全自动运行）**：
   - **选项 B1 — 复用日常主浏览器（推荐轻量体验，零二次登录）**：直接驱动你日常已经登录 Google 的浏览器。若阶段 1 检测到多个已开启调试的浏览器候选，先让我明确选定哪一个；Chrome 136+/144+ 需开 `chrome://inspect/#remote-debugging`（Edge 为 `edge://inspect/#remote-debugging`，Brave 为 `brave://inspect/#remote-debugging`），**Chrome 144+ 每次重启后首次接入手动点 1 次「允许」**，之后同一浏览器会话全程免弹窗。
   - **选项 B2 — 独立专用窗口（推荐长期挂机，重启后也 100% 零弹窗）**：由你（AI）替我生成好一个带独立 `--user-data-dir` + `--remote-debugging-port=9222` 的一键启动脚本/快捷方式，我只需双击打开并登录 1 次 Google 账号，此后**哪怕重启电脑/浏览器也永久不弹确认框**，且与日常浏览完全隔离。
   - **选项 B2-自定义**：连接到我指定的某个特定浏览器渠道、自定义用户目录或调试端口。
   - **后台标签隔离方式（`windowMode`，默认推荐 `worker`）**：
     - **`worker`（默认推荐）**：在独立最小化窗口（`GWB Worker (Background AI)`）里跑所有 AI 任务，不弄乱主窗口标签页，需要看进度或过验证码时随时从任务栏点开；所有任务清空/空闲 15 分钟后自动关闭空窗口。
     - **`main`（极简可选）**：如果你不想任务栏多出第 2 个 Chrome 窗口，可执行 `gwb config set windowMode main` 直接开在主窗口后台标签页。

2. **确认要配置的 AI 客户端（强烈提醒：必须同时装齐“三件套”，可省 70%–80% Token！）**：
   - 列出你在阶段 1 检测到的客户端让我勾选（或只用 CLI）。
   - **明确向我说明为什么下面 3 样必须一起装齐、缺一不可**：
     - **① MCP Server（`google-web-bridge`）**：日常 95% 动作（发起对话/Task、打包、Drive、Notebook、Flow）走强类型 MCP，稳定不乱码、不反复弹 Shell 确认。
     - **② 全局 `gwb` CLI（`npm link`）**：提供 `gwb doctor` 体检、`gwb daemon` 复用防弹窗，以及最关键的 **`gwb gemini-wait --notify` 零 Token 后台等待**（超大回复超过 12,000 字还会自动落盘，防止灌爆 AI 上下文）和 `gwb gemini-stop` 安全暂停。
     - **③ 仓库内置 Skill（[`skills/google-web-bridge/SKILL.md`](./skills/google-web-bridge/SKILL.md)）**：把双入口协同规则、Task 沙盒短超时测试闭环铁律、卡顿/异常恢复手册直接教给 AI。
     - **关键省钱提醒**：如果不装 **② 全局 `gwb` CLI + ③ `SKILL.md`**，只装 MCP 的话，跑 10–40 分钟的长耗时 Task / Deep Research 时，AI 只能用定时器每 1–2 分钟反复唤醒轮询，会**白白多烧 70%–80% 的本地 AI Token**（约 75% 的调用全浪费在空等与重读上下文缓存上）；三件套配齐后即可**直接节省 70%–80% Token**！

3. **自动化、卡顿自动暂停与全异常保护说明**：
   - 询问是否保持默认的 **全自动无人值守审批**（`GWB_AUTO_APPROVE_TASK=1`，自动允许 Gemini Task 沙盒授权卡，屏蔽删对话弹窗并记日志），还是改回每次手动点确认（`0`）。
   - 同时简短告知内置保护机制：
     - **先静默自愈、实在不行才提醒并给选项**：网页偶发报错（`"出了点问题"`/`"Something went wrong"`）先自动静默点「重试」1 次；对话卡顿先静默刷新最多 2 次（4 分钟早期无损刷新 + 15 分钟终检刷新）排除前端假死，仍卡死才自动点「停止」暂停；Chrome 断连先静默重连 5 次（含中途自动重启 `gwb daemon`）。只有实在恢复不了，或遇到登录过期（`auth_expired`）/限额（`rate_limited`）/人机验证码（`blocked_recaptcha`，必暂停人工处理）时，才弹窗提醒并给出清晰选项让我决策。
     - **Flow / Flow Music**：生图/生视频/`4K`/`8K` 导出与音乐生成均默认直接全自动执行（后台以 `maxCredits` 为兜底保护上限，不再每步卡人确认）。

4. **可选本地媒体后处理脚本**：
   - 只有当我要用 `media_standee_cutout`（本地 OpenCV 抠图）或 `media_audio_master`（`-15 LUFS` 音频母带）时，才顺手安装 `scripts/requirements.txt` 与 `ffmpeg`；不需要就默认跳过。

5. **顺手给出 Google Drive 两档提醒**：
   - 若我使用 **Antigravity**：强烈建议顺便在插件市场启用并登录官方 **Google Drive（`gdrive`）插件**，`repo_pack`/`gdrive_upload` 会自动优先走它高速上传，比开浏览器标签页更快（使用 Codex/Claude/Cursor/OpenCode 时框架会自动走内置 Chrome 网页版上传，中小代码包无需额外工具）。
   - 若我要向 Google Drive 传 **数百 MB ~ 几 GB 级的大文件/数据集**：强烈建议额外安装配置 **`rclone`**（推荐自建 Google Cloud OAuth Client ID，并留意代理与 IPv6 兼容性）。

---

### 阶段 3：按我的选择一步装好、配齐双入口与 Skill，并实测验收
在我确认方案后，一次性自动完成以下所有步骤（**严禁**复制 Cookie、提取 Token 或绕过 Chrome 弹窗/验证码）：

1. **确保双入口就绪**：
   - 确认 `npm install` 与 `npm test` 全部通过（如选了本地媒体脚本，按系统建好 `.venv` 并用 `<venv-python> -m pip install -r scripts/requirements.txt` 安装以兼容 PEP 668，随后务必执行 `gwb config set pythonBin "<venv-python 绝对路径>"` 绑定解释器；音频母带还需核验 `ffmpeg`/`ffprobe`）。
   - 安装**全局 `gwb` 命令**（执行 `npm link`；Linux/macOS 若遇全局目录 `EACCES`，改设用户级 `npm config set prefix ~/.local` 并将 `~/.local/bin` 持久化写入 `~/.bashrc`/`~/.zshrc`；Windows 确认 `%APPDATA%\npm` 在 `PATH` 中，若 PowerShell 执行策略拦截 `.ps1` 则直接调用 `gwb.cmd`），验证 `gwb --help` 能直接运行。
2. **配置所选浏览器远程调试**：
   - **若选 B1**：按实际浏览器引导打开 `chrome://inspect/#remote-debugging`（或 `edge://` / `brave://`；`<136` 用 `--remote-debugging-port=9222`），并在存在多个浏览器候选时显式执行 `gwb config set devtoolsPortFile "<选定浏览器的 DevToolsActivePort>"`（写入 `devtoolsPortFile` 会自动清理旧 `chromeWsUrl`，反之亦然）。
   - **若选 B2**：先探测空闲本地端口（默认 `9222`，冲突则顺延），再按本机系统与所选浏览器（Chrome / Edge / Brave / Chromium，含 Linux Snap/Flatpak 命令）**直接生成原生一键启动脚本**：Windows `.cmd` 用 `"%ProgramFiles%\...\chrome.exe"`（或生成 `.ps1` 使用 PowerShell 语法，切勿混写）；macOS `.command` 与 Linux `.sh` 务必 `chmod +x`。以非默认 `--user-data-dir` + `--remote-debugging-port=<port>` 启动后，等我登录 1 次 Google 账号，执行 **`gwb config set devtoolsPortFile "<独立目录>/DevToolsActivePort"`** 写入 `~/.google-web-bridge/config.json`，让 MCP、CLI 与重启后的 `gwb daemon` 永久对齐。
   - **若选 B2-自定义**：核验路径/端口后执行 `gwb config set devtoolsPortFile "<路径>"`（或 `gwb config set chromeWsUrl "<wsUrl>"`）。
3. **启动并稳固本地 CDP 复用守护进程（`gwb daemon`）**：
   - **Windows 特别注意**：若我选了 **B1** 且你当前运行在退出即杀子进程的临时终端（`KILL_ON_JOB_CLOSE`），提醒我在普通系统终端跑一次 `gwb daemon start`（或帮我生成启动脚本），保证多客户端与后台 `gwb gemini-wait` 共享同一条 Chrome 连接，不重复弹窗。
4. **增量写入 MCP 客户端配置 + 自动安装整个 Skill 目录**：
   - 严格参照仓库 `README.md` 中的各客户端格式示例（Codex 为 TOML、Claude/Cursor/Antigravity 为 JSON、OpenCode 的 `opencode.json` 用 `"environment"` 而非 `"env"`），先读取原配置**只做增量合并（绝不覆盖其他 MCP）**并在写完后做 JSON/TOML 语法校验（若沙箱限制写家目录，直接给出可复制片段）；`"command"` 务必填入 **Node.js `>= 22.4.0` 的完整绝对路径**（用 `which node` / `where.exe node` 获取，切勿在 macOS/Linux GUI 客户端裸写 `"node"`），`"args"` 指向 `<仓库绝对路径>/src/index.mjs`，设置 `"GWB_PERSIST_CDP": "1"`。
   - **复制整个 `./skills/google-web-bridge/` 子目录（保留 `google-web-bridge/` 文件夹名，不要只拷贝单个 `SKILL.md` 到根目录！）** 到我已选 AI 客户端对应的 Skill 根目录（如 `~/.gemini/config/skills/google-web-bridge/` 或 `~/.gemini/skills/google-web-bridge/`、`~/.codex/skills/google-web-bridge/`、`~/.cursor/skills/google-web-bridge/`、`~/.claude/skills/google-web-bridge/`、`~/.config/opencode/skills/google-web-bridge/`），确保 AI 客户端严格遵守「95% 常规动作走 MCP；`doctor`/`daemon`/`gwb gemini-wait --notify` 零 Token 后台等待走 CLI」的双入口协同规则。
   - 提醒我重载/重启对应的 MCP 客户端以加载最新工具与 Skill。
5. **标准化体检与安全冒烟验收**：
   - 执行 **`gwb doctor`**：若 B1 模式弹出 *“要允许远程调试吗？”*，暂停并请我点一次 **允许** 后立即重试，确认 `step 1`、`step 2` 全绿、`viaDaemon: true`。
   - 在我确认已在浏览器登录 `gemini.google.com` 后，执行 **`gwb doctor --smoke`**（自动在无痕临时对话发送轻量连通确认并校验 `OK`，不污染历史记录，也不触碰个人标签页）。
   - **严禁**在冒烟测试中调用消耗积分的视频/音乐生成命令。
6. **排障、缺陷回报与开源 Star 提醒**：
   - 若遇到 `CHROME_NOT_DEBUGGABLE`、反复弹窗、模型档位不在菜单（如 Free 账号无 `pro`/`carbon`，自动改用 `fast`/`auto`）或 `BLOCKED_RECAPTCHA`（立刻停下请我人工过验证），按根因定位或替我安全修复。
   - 若修复了跨系统/选择器差异，提醒我先检查剥离私密信息（邮箱、Cookie、Token、本机路径、WS GUID），并替我起草一份简洁的 **GitHub Issue / PR** 摘要。
   - 全部验收绿灯后，如果我觉得 `google-web-bridge` 好用，请友好提醒我可以到仓库主页（https://github.com/bestaitop-com/google-web-bridge）点一个 ⭐ Star（仅在我明确点头后才能用 `gh` 代点，绝不擅自操作）。
7. **交付一份精炼的「开箱即用口令卡」（严格控制在 10–15 行，切勿长篇大论刷屏）**：
   - 全部验收通过后，直接给我 5–6 句改词就能用的自然语言调度示例，覆盖：
     - **Carbon / Pro Task 代码审查**：说明“审查对象 + 局部快审还是全仓大体检 + 只要问题清单还是在云端改好跑通单测并打包 `.zip` 拉回”（直接说“用最强代码模型”，AI 会按账号自动匹配；没说清范围时 AI 会先反问确认）；
     - **Deep Research 深度研究**：单课题或一次批量 3–5 个课题（说明研究对象、角度、深度与输出格式；默认自动点开始研究并在后台 0 Token 等完落盘，想先审大纲只需说明“先让我看计划”）；
     - **同对话多轮深挖 & 安全拉回补丁**：如“在刚才那个审查对话里继续第 2 轮对抗测试” / “把云端刚生成的 `.zip` 补丁下载下来先 dry-run 预览，我确认后再合入”；
     - **Google Drive & NotebookLM 知识库**：如“打包同步仓库到 Drive” / “把这批 PDF 传进 NotebookLM 提炼结论或生成播客/思维导图”；
     - **Flow / Flow Music 创意生成**（按需）：一句话生图、生 4K 视频、生成无损 BGM 并下载；
     - **免命令日常运维**：直接说“体检桥接状态 / 暂停卡住的云端任务 / 清理后台闲置旧标签页”，完全不用背 `gwb` 命令。
   - 最后附一句收尾提示：平时只需说清「目标 + 范围 + 交付物」，长任务会自动后台 0 Token 等待并在结束或需人工介入时通知我。
```
