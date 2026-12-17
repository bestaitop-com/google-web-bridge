<p align="center">
  <strong>简体中文</strong> |
  <a href="./README.en.md">English</a> |
  <a href="./README.ja.md">日本語</a> |
  <a href="./README.ko.md">한국어</a> |
  <a href="./README.es.md">Español</a>
</p>

# google-web-bridge (`gwb`)

零新建 Profile 的本地 **MCP Server（33 个工具）+ CLI（`gwb`）+ 本地 CDP 复用守护进程**，让 **Antigravity、Codex、Claude Code、Cursor、OpenCode 与本地脚本** 通过 `DevToolsActivePort` 直接驱动你已登录 Google 账号的 Chromium 浏览器——无需另建浏览器配置文件、无需导出 Cookie、无需逆向私有 RPC。

> **想让 AI 助手一键帮你配置好？** 复制 **[`SETUP_WITH_AI.md`](./SETUP_WITH_AI.md)** 里的提示词，直接发给你的 AI 编程助手即可（如果觉得好用，欢迎顺手点一个 ⭐ Star！）。

## 核心能力

1. **Gemini Web（`gemini.google.com/app` 与 Task 模式）**：支持普通对话（`fast` / `thinking` / `pro` / `auto` + 思考强度 `low|medium|high`）、严格无痕临时对话（`--temporary` / `temporary: true`）、JSONL 多标签并发批跑（`gemini_batch`，最多 6 个隔离标签页）、Task 模式（云端 Linux 沙盒，自动等待原生多 Subagent 执行完毕汇总）、`Deep Research`、`Canvas`、CDP 直传 `.zip`/`.txt` 文件，以及跨 Agent `sessionKey` 会话交接。
2. **Google Drive 往返同步与安全回写**：`repo_pack`（Git 仓默认通过 `git ls-files` 原生遵循 `.gitignore`，已追踪源码绝不被 `build`/`out`/`data` 黑名单误吞；`.zip` 单文件上限默认 `2 MB` 可调，`manifest.json` 完整列出 `skippedFiles.tooLarge` / `skippedFiles.ignoredDirs` 与 `warnings`）、`gdrive_upload`（Antigravity 环境优先走官方 `gdrive` 插件 CLI，其它客户端自动降级 Chrome Drive 网页上传；百 MB/GB 级大文件建议配合 `rclone`）、`gdrive_list`、`gdrive_pull` 与 `repo_apply_changes`（默认 `dryRun: true` 差异预览、密钥/符号链接越界/路径穿越防护、写前自动备份）。
3. **Gemini Notebook 与 NotebookLM Studio**：检查来源与配对 Studio 链接、上传平铺资料源、设置自定义指令、基于来源多轮问答，以及触发并导出 9 类 Studio 产物（`audio_overview`、`video_overview`、`slide_deck`、`infographic`、`report`、`mind_map`、`flashcards`、`quiz`、`comic`）。
4. **Google Flow（`flow.google.com`）**：1K/2K 图像生成（`=s0` 原图提取，支持参考图与抠图预处理）、视频生成（默认直接全自动生成，后台受 `maxCredits` 上限保护；可传 `--dry-run`/`dryRun: true` 仅询价不生成）、`2K`/`4K`/`8K` 导出（默认自动允许，传 `allowPaidUpscale: false` 可禁用）、原生 **Remove Background** 与 11 项 Quick Flow 工具。
5. **Google Flow Music（`flowmusic.app`）**：适配新版 Producer 界面自定义纯音乐/人声生成（新建侧边栏对话内联风格/歌词提示词，兼容旧版 `Compose` 回退；默认直接全自动生成，受 `maxCredits` 上限保护；支持 `--dry-run` 仅查余额）、无损 `.wav` / `.mp3` / `.m4a` / `Stems` 下载、实时积分余额查询，以及可选的一步母带后处理。
6. **内置 AI 协同 Skill 与可选本地媒体脚本（`skills/` & `scripts/`）**：
   - [`skills/google-web-bridge/SKILL.md`](./skills/google-web-bridge/SKILL.md)：开箱即用教 AI 助手正确配合 **MCP（日常调用）+ CLI（`gwb doctor`、`gwb daemon`、`gwb gemini-wait` 零 Token 后台等待）**，避免 120s 死轮询与 Shell 转义坑。
   - `prep_standee_cutout.py` & `master_flowmusic_bgm.py`：OpenCV 透明抠图描边与 `-15 LUFS / -1.0 dBTP` WAV 音频母带输出。

## 工作原理（架构与跨平台表现）

- **独立后台工作窗（不打扰日常浏览，全平台统一安全默认）**：所有自动化标签页都在独立的同 Profile 最小化工作窗（`minimized-worker`，锚点标签名 `GWB Worker (Background AI)`）中运行，并在导航前注入 `Emulation.setDeviceMetricsOverride`（`1440×900` 桌面视口）与活跃生命周期状态，既不污染你的主浏览器窗口也不抢焦点；任务全部空闲或清理后自动关闭空工作窗，绝不长期占用任务栏。
  - **跨平台自愈守护（`windowGuard`）**：常驻 `gwb daemon` 与启动期校验强制保障工作窗具备健康的正常还原坐标，同时主动救援任何因历史残留导致的异常极小/屏外/缩角落用户窗口（亦可随时手动执行 `gwb worker-rescue`）。若希望全程仅保留 1 个 Chrome 窗口，可通过 `gwb config set windowMode main` 切换至主窗口后台标签模式。
  - **与官方 Gemini 桌面客户端（Gemini App）的互补定位**：官方 Gemini 桌面客户端适合人工单窗交互开发与屏幕共享；`google-web-bridge` 专注于跨 AI 编程助手（Antigravity / Codex / Claude Code / Cursor / OpenCode）的 **MCP + CLI 无人值守调度**、零 Token 后台长任务等待（`gwb gemini-wait`）、多路并发 `Deep Research`、Google Drive 双向同步，以及 **NotebookLM / Google Flow / Flow Music** 全生态自动化。
- **单实例本地 CDP 复用守护进程（`gwb daemon`）**：
  - 从 **Chrome 144+** 开始，每新建一条浏览器级 CDP WebSocket 连接，Chrome 都会弹出 *“要允许远程调试吗？ / Allow remote debugging?”* 确认框。
  - `gwb daemon` 严格仅监听 `127.0.0.1`（随机端口、按用户生成随机十六进制 Token 并用 `timingSafeEqual` 校验；状态文件 `~/.google-web-bridge/daemon.json` 在 macOS/Linux 设为 POSIX `0600`，Windows 依赖当前用户目录 ACL 隔离），将所有 MCP Server、CLI 命令与脚本复用到**同一条**上游 Chrome WebSocket，因此在同一次浏览器会话中只需点一次允许。
  - **Windows 注意事项（`KILL_ON_JOB_CLOSE`）**：部分 AI Agent 的终端会在命令退出时通过 Windows Job Object 终止其衍生的后台子进程。在 Windows 上如需常驻守护进程，建议在普通交互终端执行 `gwb daemon start`（或让常驻的 MCP Server 托管连接）。
  - Chrome 已切换至约 **2 周一次** 的快速发版周期；如某次浏览器升级导致远程调试机制或 Google Web 页面选择器变化，请参考 [`SETUP_WITH_AI.md`](./SETUP_WITH_AI.md) 诊断并提交反馈。
- **本地运行态隔离**：会话索引、进程锁、限速时间戳、守护进程状态与任务审批日志均保存在仓库外的 `~/.google-web-bridge/` 目录。**切勿提交该目录。**

## 环境要求与安装（重要：务必配齐三件套，直接省 70%–80% Token！）

> **为什么一定要同时装齐「① MCP Server + ② 全局 `gwb` CLI + ③ `skills/google-web-bridge/SKILL.md`」？**
> - 单次 MCP 调用约 180 秒就会超时，而 Gemini Task / Deep Research 动辄跑 10–40 分钟。**如果只装 MCP、不装全局 `gwb` CLI 和 `SKILL.md`**，AI 只能靠定时器每 1–2 分钟反复唤醒轮询，实测会白白浪费约 **75% 的对话轮次**，多烧 **70%–80% 的本地 AI Token**（频繁重读大上下文 + 触发缓存过期冷重填）。
> - **配齐三件套后**：日常 95% 操作走 MCP（强类型、零 Shell 转义坑），长任务交由后台 **`gwb gemini-wait --out "<file>" --notify`** 本地零 Token 等待（结束自动唤醒 AI，超大回复 `>12,000` 字自动落盘防爆上下文），直接**节省 70%–80% 本地 AI Token**！

- **Node.js `>= 22.4.0`**（依赖内置 `WebSocket`）。
- **任意 Chromium 内核浏览器**（Chrome、Edge、Brave 或 Chromium），已登录你的 Google 账号。
- **可选（仅本地媒体脚本需要）**：Python 3.10+（`pip install -r scripts/requirements.txt`）以及 `PATH` 中可用的 `ffmpeg` 和 `ffprobe`。

```bash
git clone https://github.com/bestaitop-com/google-web-bridge.git
cd google-web-bridge
npm install
npm test

# 强烈必装：注册全局 `gwb` 命令（供 doctor / config / daemon / gemini-wait 零 Token 后台等待 / gemini-stop 调用）
# Linux 如遇 /usr/local 权限 EACCES，可先执行：npm config set prefix ~/.local && export PATH="$HOME/.local/bin:$PATH"
npm link

# 强烈必装：将整个 Skill 子目录复制（保留 google-web-bridge/ 父目录！）到你所用 AI 客户端的 Skill 根目录，例如：
#   cp -R ./skills/google-web-bridge ~/.claude/skills/
#   cp -R ./skills/google-web-bridge ~/.cursor/skills/
#   cp -R ./skills/google-web-bridge ~/.codex/skills/
#   cp -R ./skills/google-web-bridge ~/.config/opencode/skills/
#   cp -R ./skills/google-web-bridge ~/.gemini/config/skills/   # Antigravity / Gemini CLI（或 ~/.gemini/skills/）

# 可选：仅在需要 media_standee_cutout / media_audio_master 时安装（建议建 .venv 并用 gwb config set pythonBin "<venv-python>" 绑定）
# Windows PowerShell 复制 Skill 示例：Copy-Item -Recurse -Force .\skills\google-web-bridge "$HOME\.gemini\config\skills\"
python3 -m venv .venv && .venv/bin/python -m pip install -r scripts/requirements.txt
```

### 开启浏览器远程调试并选择实例（默认全自动模式）

`google-web-bridge` 默认开启 **全自动无人值守模式（方案 B）**（`GWB_AUTO_APPROVE_TASK=1` + 常驻 `gwb daemon`，Gemini Task 的确认卡片会自动点击允许并将审计记录写入 `~/.google-web-bridge/approvals.jsonl`）。你可以在方案 B 中任选以下一种浏览器实例方式：

#### 方案 B1：驱动日常主实例（零额外登录）
- **适用场景**：直接复用你日常已登录 Google 账号的主浏览器，无需另建 Profile，也无需导出 Cookie。
- **配置方法**：
  - **Chrome 136+ / 144+**（以及对应渠道的 Edge `edge://inspect/#remote-debugging` / Brave `brave://inspect/#remote-debugging`）：在运行中的主浏览器打开 `chrome://inspect/#remote-debugging` 并开启远程调试。Chrome 144+ 每次启动后 `gwb daemon` 首次接入时，在 *“要允许远程调试吗？”* 弹窗点一次 **允许**，之后整个浏览器会话全程不再弹窗；若本机同时开启了多个浏览器调试端口，建议执行 `gwb config set devtoolsPortFile "<目标 DevToolsActivePort>"` 显式锁定。
  - **旧版 Chromium（`< 136`）**：若无 inspect 开关，使用 `--remote-debugging-port=9222` 启动。
- **自动探测的 `DevToolsActivePort` 路径（按顺序命中首个存在的文件）**：
  - **Windows**（`%LOCALAPPDATA%`）：Chrome Stable / Beta / Dev / Canary（`Chrome SxS`）、Microsoft Edge、Brave、Chromium。
  - **macOS**（`~/Library/Application Support`）：Chrome Stable / Beta / Dev / Canary、Microsoft Edge、Brave、Chromium。
  - **Linux**（`$XDG_CONFIG_HOME` 或 `~/.config` + Snap/Flatpak）：`google-chrome`、`google-chrome-beta`、`google-chrome-unstable`、`chromium`、`microsoft-edge`、`BraveSoftware/Brave-Browser`、Ubuntu Snap Chromium（`~/snap/chromium/common/chromium/`）及 Flatpak Chrome/Chromium/Brave/Edge（`~/.var/app/*/config/`）。

#### 方案 B2：独立新实例或自定义指定实例（跨重启 100% 零弹窗）
- **适用场景**：7×24 小时无人值守流水线，或希望将自动化隔离到独立的 Chrome/Edge/Brave/Canary 实例或自定义端口，**跨重启彻底免去 Chrome 144+ 授权弹窗**。
- **原理说明**：自 Chrome 136+ 起，默认数据目录禁用了 `--remote-debugging-port`，且 Chrome 144+ 通过 `chrome://inspect/#remote-debugging` 连接默认目录时会弹出确认框。改用**非默认 `--user-data-dir`** 搭配 `--remote-debugging-port` 即可恢复无弹窗直连 CDP。
- **两种用法**：
  1. **启动全新独立实例并登录一次**：
     ```powershell
     # Windows (PowerShell) 示例
     & "$env:ProgramFiles\Google\Chrome\Application\chrome.exe" --user-data-dir="$env:LOCALAPPDATA\Google\Chrome-GWB" --remote-debugging-port=9222
     ```
     ```bash
     # macOS 示例
     "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --user-data-dir="$HOME/.chrome-gwb" --remote-debugging-port=9222

     # Linux 示例
     google-chrome --user-data-dir="$HOME/.config/chrome-gwb" --remote-debugging-port=9222
     ```
     在该窗口中登录一次 Google 账号，然后运行一次 **`gwb config set devtoolsPortFile "<独立目录>/DevToolsActivePort"`**（写入 `~/.google-web-bridge/config.json`，MCP、CLI 与重启后的 `gwb daemon` 全部永久对齐，不再出现环境变量分脑；也可按需用环境变量 `GWB_DEVTOOLS_PORT_FILE` / `GWB_CHROME_WS_URL` 临时覆盖）。
  2. **指定已有自定义实例**（例如已运行的 Canary/Edge/Brave Profile、Snap/Flatpak/Vivaldi/Arc 目录或自定义调试端口 `9222`/`9223`）：
     - 执行 `gwb config set devtoolsPortFile "<该实例的 DevToolsActivePort 路径>"`（或设置 `GWB_CHROME_WS_URL`）。

#### 卡顿自动暂停与全异常自愈机制（先静默自愈、实在不行再提醒并给选项）
- **低打扰原则**：能自动重连或重试恢复的情况，先在后台静默自愈、不打扰用户；只有在**完成**或**重试耗尽、确实需要人工决策**（`actionRequired: true`）时才弹桌面提醒（`--notify`）并给出清晰可选方案（`recovery.userChoices`）；普通 `timeout`（云端仍在健康运行）不乱弹弹窗。
- **网页系统报错自动重试 1 次（`page_error`，退出码 `4`）**：检测到 `"出了点问题"` / `"Something went wrong"` / `"Network error"` 时，先**静默点击页面「重试 / Retry / 重新生成」按钮自动重试 1 次**（`--max-page-error-retries 1`）；重试成功就无缝继续，只有重试 1 次仍报错（或无重试按钮）才退出提醒并让你选择下一步。
- **对话卡顿先静默刷新自愈、真卡死再自动暂停（`stalled`，退出码 `3`）**：默认最多静默刷新 **2 次**（`--max-stall-reloads 2`：4 分钟早期无损刷新修复后台 SSE 假死 + 超过 `--stall-timeout` 默认 15 分钟后的终检刷新），刷新后再观察 60 秒若仍无进展，才**自动点击网页「停止 / Stop」按钮暂停**并弹窗提醒你检查后决定如何继续（正在检索中的 Deep Research 受保护不触发自动 Stop）。
- **Chrome 断连静默重连 5 次含自动重启守护进程（`browser_disconnected`，退出码 `4`）**：断连后自动静默重连 5 次（第 3 次自动尝试重启 `gwb daemon` 自愈）；只有 5 次全失败才提醒（云端 Task 不会断，重连后即可 0 Token 续接）。
- **必须人工介入的硬条件立刻暂停提醒（退出码 `2`）**：Google 登录过期（`auth_expired`）、人机验证码（`blocked_recaptcha`，绝不绕过）、硬限流（`rate_limited`）、或确认卡未自动通过（`awaiting_confirmation`）立刻暂停并给出选项。
- **超大回复自动落盘防爆上下文**：即便忘记传 `--out`，回复超过 `12,000` 字符也会自动保存到 `~/.google-web-bridge/outputs/` 并仅回传前 2,000 字预览与文件路径。
- **真正零弹窗全自动与手动模式**：完全跨重启零弹窗需 **方案 B2** + `GWB_AUTO_APPROVE_TASK=1`（默认）+ 常驻 `gwb daemon`；**方案 B1**（Chrome 144+ 主实例）每次重启 Chrome 首次连接需点一次 **允许**。Flow 生视频/导出与 Flow Music 默认直接全自动执行（受 `maxCredits` 保护，可传 `--dry-run` 预演）。如需人工逐条审核 Task 确认卡，设 `GWB_AUTO_APPROVE_TASK=0`。

#### Google Drive 上传两档建议（可选加速）
- **Antigravity 用户（常规代码仓推荐）**：在 Antigravity 启用并登录官方 **Google Drive（`gdrive`）插件**，`repo_pack`/`gdrive_upload` 会自动优先走它的高速 CLI 通道（其它 AI 客户端则自动降级走内置 Chrome Drive 网页上传）。
- **百 MB ~ 几 GB 大文件 / 数据集（全平台推荐）**：建议额外配置 **`rclone`**（推荐自建 Google Cloud OAuth Client ID，并留意代理与 IPv6 设置），避免浏览器或常规插件在大文件场景下超时。

验证连通性（3 步诊断，可选 `--smoke` 在无痕临时对话里一键发 `OK` 测通）：

```bash
node src/cli.mjs daemon start
node src/cli.mjs doctor
node src/cli.mjs doctor --smoke
```

## MCP 客户端配置

使用 **Node.js `>= 22.4.0` 的完整绝对路径** 指向 `src/index.mjs` 的绝对路径（将 `/path/to/google-web-bridge` 与 `/abs/path/to/node` 替换为你的实际路径；Windows JSON 中可使用双反斜杠或正斜杠 `/`）。

> **重要（macOS / Linux GUI 客户端）**：Cursor、Claude Desktop、Antigravity 等桌面客户端通常不加载 `~/.zshrc` / `~/.bashrc` 中的 `nvm`/`fnm`/`volta` 环境；如果裸写 `"command": "node"`，容易报 `ENOENT` 或命中系统自带的旧版 `/usr/bin/node`（v18/v20）。请用 `which node`（Windows 用 `where.exe node`）查出 Node `>= 22.4.0` 绝对路径再填入 `"command"`。

**Antigravity / Claude Code / Claude Desktop / Cursor（`mcp_config.json` / `.mcp.json`）：**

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

**Codex CLI（`~/.codex/config.toml`）：**

```toml
[mcp_servers.google-web-bridge]
command = "/abs/path/to/node"
args = ["/path/to/google-web-bridge/src/index.mjs"]

[mcp_servers.google-web-bridge.env]
GWB_PERSIST_CDP = "1"
```

**OpenCode（`opencode.json`，注意环境变量键名是 `"environment"` 而非 `"env"`）：**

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

> 方案 B2 的自定义路径推荐用 `gwb config set devtoolsPortFile "<path>"` 写入 `~/.google-web-bridge/config.json`（MCP、CLI、守护进程共享，无需在各客户端重复配环境变量）。修改代码或 `env` 后请重载 MCP 客户端（`bridge_status` 会自动提示 `staleMcpProcess: true`）。

## 模型别名与订阅档位对照

推荐使用跨档位通用别名（`fast`、`thinking`、`pro`、`auto`）——选择器同时兼容中英文标准版界面与预览/Ultra 界面（并自动跳过 `思考等级 / Thinking level` 与 `升级 / Upgrade` 项）。旧版内部/预览代号（`hydrogen`、`neon`、`carbon`）仍作为别名完全兼容。

| 参数 | 兼容别名 | 常见匹配菜单标签 | Free | Google AI Pro | Google AI Ultra |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `auto` | — | `自动`、`Auto` | 视账号而定 | 支持 | 支持 |
| `fast` | `hydrogen` | `快速`、`Fast`、`Flash`、`4 Hydrogen` | 支持 | 支持 | 支持 |
| `thinking` | `neon` | `思考`、`推理`、`Thinking`、`4 Neon` | 限量 / 视地区 | 支持 | 支持 |
| `pro` | `carbon` | `Pro`、`4 Carbon` | 不支持（升级项） | 支持（有额度上限） | 支持（最高额度） |

*具体模型名称、Task 模式、Deep Research、Flow 与 Flow Music 可用性会因账号、地区和灰度进度而异。若请求的模型不在当前账号菜单中，`gemini_web_run` 会保留当前模型并在结果中记录提示。*

## Gemini Task 模式原生多 Subagent

在 Gemini **Task 模式** 中，并行多 Subagent 是云端运行时自带的原生能力（不局限于单一模型，也无需界面开关）。只需在提示词中拆出若干相互独立、正交的子任务（例如分别审计不同模块再汇总结论），各子 Agent 共享同一个云端 Linux 沙盒文件系统但拥有独立上下文窗口。

`google-web-bridge` 会自动识别中间派发消息（包括 `<remy-subagents-status-row>` 以及各模型活跃思考步骤状态），持续等待直到最终汇总报告输出，避免在刚派发完任务时提前截断返回。

## 安全架构与默认策略

- **零新建 Profile、零私有 RPC 逆向**：仅通过标准 CDP 连接本机运行中的浏览器 `DevToolsActivePort`。
- **零验证码 / WAF / 系统弹窗绕过**：遇到人机校验立即以 `BLOCKED_RECAPTCHA` 终止，绝不尝试自动绕过 Chrome 自身的远程调试授权弹窗。
- **跨进程互斥锁与拟人节流**：通过 `~/.google-web-bridge/locks/chrome-bridge.lock`（原子 `O_EXCL` + 心跳 + 死进程 PID 回收）与随机抖动间隔串行化浏览器操作。
- **默认脱敏**：`gwb status` / `daemon status` 与连接报错会自动遮蔽 `ws://.../devtools/browser/<redacted>` 中的会话 GUID，避免提 Issue 时误泄。
- **本地写回预演与积分预算上限**：`repo_apply_changes` 默认开启 `dryRun: true` 差异预览与写前自动备份；Flow 视频与 Flow Music 默认直接执行并受 `maxCredits` 单次积分上限保护（加 `--dry-run` / `dryRun: true` 可只查价不消费）。
- **Gemini Task 确认卡片**：默认开启 `autoApprove: true`（单次运行最多自动批准 30 次，带单卡冷却、指纹去重，排除删除对话弹窗，并记录在 `~/.google-web-bridge/approvals.jsonl`）；随时可通过 `autoApprove: false`、`--no-auto-approve` 或 `GWB_AUTO_APPROVE_TASK=0` 切换为手动审批。

## 环境变量一览

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GWB_DEVTOOLS_PORT_FILE` | 自动探测 | 显式指定 `DevToolsActivePort` 文件路径（覆盖多渠道自动发现）。 |
| `GWB_CHROME_WS_URL` | 未设置 | 直连 `ws://127.0.0.1:<port>/devtools/browser/...`（跳过 `gwb daemon`）。 |
| `GWB_NO_DAEMON` | `0` | 设为 `1` 时跳过 `gwb daemon` 直接连 Chrome CDP。 |
| `GWB_PERSIST_CDP` | MCP 为 `1`，CLI 为 `0` | 进程内复用单条客户端句柄。 |
| `GWB_DAEMON_STATE_FILE` | `~/.google-web-bridge/daemon.json` | 自定义守护进程状态文件路径（便于隔离或测试）。 |
| `GWB_WINDOW_MODE` | `worker` | 设为 `main` 可在主窗口后台开标签，而不是独立工作窗。 |
| `GWB_AUTO_APPROVE_TASK` | `1`（开启） | 设为 `0` / `false` / `no` / `off` 关闭 Task 卡片自动批准。 |
| `GWB_UPLOAD_TIMEOUT_MS` | `180000` | Gemini Web 附件上传默认超时时间（毫秒）。 |
| `GWB_PYTHON_BIN` | `python` (Win) / `python3` (POSIX) | 可选本地媒体脚本与单元测试使用的 Python 可执行文件。 |

## MCP 工具总览（共 33 个）

| 分类 | 工具列表 |
| :--- | :--- |
| **健康检查与会话（4）** | `bridge_status`, `bridge_close_worker`, `session_list`, `session_delete` |
| **代码打包与 Drive（5）** | `repo_pack`, `gdrive_upload`, `gdrive_list`, `gdrive_pull`, `repo_apply_changes` |
| **Gemini Web（6）** | `gemini_web_run`, `gemini_web_download`, `gemini_web_poll`, `gemini_task_confirm`, `gemini_deep_research_confirm`, `gemini_batch` |
| **Notebook 与 Studio（7）** | `notebook_inspect`, `notebook_upload_sources`, `notebook_set_instructions`, `notebook_ask`, `notebook_studio_inspect`, `notebook_studio_generate`, `notebook_studio_export` |
| **Google Flow（6）** | `flow_inspect`, `flow_generate_image`, `flow_generate_video`, `flow_export_asset`, `flow_remove_background`, `flow_quick_tool` |
| **Google Flow Music（3）** | `flowmusic_credits`, `flowmusic_generate`, `flowmusic_download` |
| **本地媒体后处理（2）** | `media_standee_cutout`, `media_audio_master` |

## 常用 CLI 示例

```bash
gwb doctor
gwb doctor --smoke
gwb status
gwb daemon status

# 安全打包本地仓库（自动排除 .env、密钥、lockfile、node_modules 与二进制）
gwb pack --repo ./my-repo --format both --out ./bundle

# Gemini Web（对话 / Task / 无痕临时 / 并发批跑）
gwb gemini --temporary --model fast --thinking low --prompt "Reply with OK"
gwb gemini --mode task --model pro --session my-audit --file ./bundle/my-repo.zip --prompt "审计鉴权路由并实跑测试"
gwb gemini --session my-audit --prompt "第二轮：针对边界条件逐条复核上述结论"
gwb gemini-poll --session my-audit
# 零 Token 后台等待长任务（Task / Deep Research），自适应 4s→15s 轮询，秒级自动点允许，可选自动下载生成的 .zip 卡片
gwb gemini --mode task --model pro --session my-audit --file ./bundle/my-repo.zip --no-wait --prompt-file ./prompt.txt
gwb gemini-wait --session my-audit --out ./audit-r1.md --download-dir ./artifacts --notify
# 直接下载 Gemini Task 生成的 .zip / 补丁卡片（支持单文件过滤与按最新轮次过滤，不影响个人 Chrome 下载路径）
gwb gemini-download --session my-audit --out-dir ./artifacts
# 遇到滚动额度上限时自动识别重置时间并休眠到点续跑（加 --wait-for-reset）
gwb gemini --mode task --model pro --session my-audit-r2 --wait-for-reset --no-wait --prompt-file ./prompt.txt
# Deep Research 一键自动点「开始研究」+ 多会话合并单进程等待（--wait-mode all 默认全完唤醒 1 次；any 任一完成立刻唤醒并返回 remainingWaitCommand）
gwb gemini --mode chat --model thinking --tool deep_research --auto-confirm-dr --no-wait --session dr-1 --prompt "调研 ..."
gwb gemini-wait --sessions "dr-1,dr-2,my-audit" --wait-mode all --out-dir ./results --notify
# 清理后台工作池中已完成的闲置旧标签（默认池上限 24，绝不碰正在跑的任务和个人标签页）
gwb worker-prune --idle-min 30 --dry-run
gwb task-confirm --session my-audit --decision allow --expect "pytest"
gwb gemini-batch --jsonl ./prompts.jsonl --concurrency 2 --model thinking --temporary --out-dir ./batch-out

# Notebook 与 NotebookLM Studio
gwb notebook-inspect --url "https://gemini.google.com/notebook/<id>"
gwb notebook-ask --model thinking --prompt "总结核心架构风险" --url "https://gemini.google.com/notebook/<id>"
gwb notebook-studio-inspect --url "https://notebook.google.com/notebook/<id>"

# Google Flow（默认全自动生成；加 --dry-run 可只查报价不扣分）
gwb flow-image --prompt "Matte archival brass stamp on pure white background" --cutout --out-dir ./out
gwb flow-video --prompt "Slow dolly over matte archival studio desk" --duration 8 --max-credits 50 --dry-run
gwb flow-video --prompt "Slow dolly over matte archival studio desk" --duration 8 --max-credits 50

# Google Flow Music（默认全自动生成；加 --dry-run 可只查余额不扣分）
gwb music-credits
gwb music-generate --prompt "Warm minimalist documentary cello and piano, 92 BPM" --format wav --dry-run
gwb music-generate --prompt "Warm minimalist documentary cello and piano, 92 BPM" --format wav --out-dir ./bgm
gwb music-download --format wav --out-dir ./bgm
```

## 升级与卸载

**升级到最新版本：**

```bash
cd /path/to/google-web-bridge
git pull && npm install && npm test
gwb daemon restart
# 重新复制 ./skills/google-web-bridge 到你的 AI 客户端 Skill 目录，然后重载/重启 MCP 客户端
```

**干净卸载：**

```bash
gwb worker-close
gwb daemon stop
npm unlink -g google-web-bridge
# 从 AI 客户端配置移除 google-web-bridge MCP 条目与 google-web-bridge Skill 目录，按需删除 ~/.google-web-bridge/
```

## 致谢、设计参考与同生态项目

- **代码实现**：本项目基于标准 CDP、`@modelcontextprotocol/sdk` 与 `zod`，使用 **Gemini 4 Neon** 编写实现。
- **设计灵感与同生态致谢**：本项目的架构边界、交互防呆与工具抽象在设计阶段充分调研并参考了以下优秀开源项目：
  - [`usedhonda/chrome-ai-bridge`](https://github.com/usedhonda/chrome-ai-bridge)：启发了跨 Agent 会话交接（`sessionKey` 持久化）并验证了 Gemini Web 的 Drive / 导入代码能力。
  - [`doggy8088/ask-bridge`](https://github.com/doggy8088/ask-bridge)：启发了 JSONL 多标签并发批跑（`gemini_batch`）与严格临时对话（Temporary Chat）防污染机制。
  - [`sjeon87/gemini-web-mcp`](https://github.com/sjeon87/gemini-web-mcp) 与 [`ahmedverona34-bot/gemini-web-mcp`](https://github.com/ahmedverona34-bot/gemini-web-mcp)：展示了本地浏览器 MCP 的模型/思考档位选择与多文件上传实践。
  - [`hicancan/gemini-web-skills`](https://github.com/hicancan/gemini-web-skills)：验证了 Gemini Web 原生附件、Drive 选择器与高清原图菜单流程。
  - [`teng-lin/notebooklm-py`](https://github.com/teng-lin/notebooklm-py) 与 [`jacob-bd/notebooklm-mcp-cli`](https://github.com/jacob-bd/notebooklm-mcp-cli)：为 NotebookLM 资料源摄入与 Studio 产物导出提供了对标参考。
  - [`DaBinBinah/gemini-mcp-bridge`](https://github.com/DaBinBinah/gemini-mcp-bridge)：启发了新版 Gemini 网页 DOM 双选择器回退（`data-test-id="model-response"` / `data-turn-status`）、读取正文时屏蔽 `content_copy` 按钮图标、模型选择器 `data-test-id` 与 `upsell` 过滤、限流横幅快失败检测，以及 3 步引导 + 一键测通（`gwb doctor --smoke`）的新手体验。
  - [`Mag1cFall/Gemini-Web2API`](https://github.com/Mag1cFall/Gemini-Web2API) 与 [`zexadev/gemini-web2api-go`](https://github.com/zexadev/gemini-web2api-go)：如果你的场景更偏向多账号服务端 HTTP/Cookie 网关代理而非单机浏览器 CDP 驱动，推荐配合或转向这类互补方案。

## 免责声明与开源协议

本项目为非官方个人自动化工具，与 Google 无任何隶属或背书关系。请自觉遵守所访问网站的服务条款。

基于 [MIT License](./LICENSE) 开源。如果这个项目帮到了你，欢迎点个 ⭐ Star！
