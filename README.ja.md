<p align="center">
  <a href="./README.md">简体中文</a> |
  <a href="./README.en.md">English</a> |
  <strong>日本語</strong> |
  <a href="./README.ko.md">한국어</a> |
  <a href="./README.es.md">Español</a>
</p>

# google-web-bridge (`gwb`)

新しいブラウザプロファイルを作成せずに、ログイン済みの Chromium 系ブラウザを `DevToolsActivePort` 経由で直接操作するローカル **MCP Server（33 ツール）+ CLI（`gwb`）+ ローカル CDP 多重化デーモン** です。**Antigravity、Codex、Claude Code、Cursor、OpenCode** やローカルスクリプトから、Cookie の書き出しや非公開 RPC のリバースエンジニアリングなしで安全に利用できます。

> **AI アシスタントに自動セットアップを任せたいですか？** **[`SETUP_WITH_AI.en.md`](./SETUP_WITH_AI.en.md)**（または中国語版 **[`SETUP_WITH_AI.md`](./SETUP_WITH_AI.md)**）のプロンプトをコピーしてコーディングエージェントに貼り付けてください。役に立ったらぜひ ⭐ Star をお願いします！

## 主な対応機能

1. **Gemini Web（`gemini.google.com/app` および Task モード）**：チャット（`fast` / `thinking` / `pro` / `auto` + 思考レベル `low|medium|high`）、厳格な一時チャット（`--temporary`）、JSONL による最大 6 タブ並列バッチ実行（`gemini_batch`）、Task モード（クラウド Linux サンドボックス＋ネイティブ複数サブエージェント完了待機）、`Deep Research`、`Canvas`、CDP による `.zip`/`.txt` 直接アップロード、エージェント間 `sessionKey` 引き継ぎ。
2. **Google Drive 往復同期 & 安全なリポジトリ反映**：`repo_pack`（機密除外 `.zip` + モジュール分割 `.txt`）、`gdrive_upload`（`auto: rclone -> gdrive-cli -> web`）、`gdrive_list`、`gdrive_pull`、`repo_apply_changes`（デフォルト `dryRun: true` 差分プレビュー、パス/シンボリックリンク逸脱・機密保護、事前バックアップ）。
3. **Gemini Notebook & NotebookLM Studio**：ソース確認・アップロード・カスタム指示更新・複数ターン質問に加え、9 種類の Studio 生成物（`audio_overview`、`video_overview`、`slide_deck`、`infographic`、`report`、`mind_map`、`flashcards`、`quiz`、`comic`）の生成とエクスポートに対応。
4. **Google Flow（`flow.google.com`）**：1K/2K 画像生成（`=s0` 原寸取得・切り抜き前処理対応）、動画生成（デフォルト自動実行 + `maxCredits` 上限；`--dry-run` で見積りのみ可）、`2K`/`4K`/`8K` エクスポート（有料アップスケールはデフォルト無効：`allowPaidUpscale: false` / `--allow-paid`）、ネイティブ **Remove Background**、11 種類の Quick Flow ツール。
5. **Google Flow Music（`flowmusic.app`）**：新しい Producer UI（インラインスタイル/歌詞プロンプト対応、旧 `Compose` フォールバック付き；デフォルト自動実行 + `maxCredits` 上限；`--dry-run` で残高確認可）、`.wav` / `.mp3` / `.m4a` / `Stems` ダウンロード、リアルタイムクレジット残高確認、ワンステップマスタリング。
6. **任意ローカルメディアスクリプト（`scripts/`）**：OpenCV 透過切り抜き（`prep_standee_cutout.py`）および `-15 LUFS / -1.0 dBTP` BGM マスタリング（`master_flowmusic_bgm.py`）。

## 動作要件とインストール

- **Node.js `>= 22.4.0`**（組み込み `WebSocket` を使用）
- Google アカウントにログイン済みの **Chromium 系ブラウザ**（Chrome / Edge / Brave / Chromium）
- **任意（ローカルメディアスクリプトのみ）**：Python 3.10+（`pip install -r scripts/requirements.txt`）と `ffmpeg` / `ffprobe`

```bash
git clone https://github.com/bestaitop-com/google-web-bridge.git
cd google-web-bridge
npm install
npm test
# 強く推奨: グローバル `gwb` コマンド登録 + `./skills/google-web-bridge/` フォルダごと導入
# （長時間は `gwb gemini-wait --notify` がローカルで 0 LLM トークン待機し、12,000 文字超は自動保存します）
npm link
# 例: cp -R ./skills/google-web-bridge ~/.claude/skills/ （Cursor は ~/.cursor/skills/）
```

## リモートデバッグとインスタンス選択（デフォルト全自動モード）

`google-web-bridge` はデフォルトで **無人全自動モード（オプション B）**（`GWB_AUTO_APPROVE_TASK=1` + 常駐 `gwb daemon`）で動作します。操作対象のブラウザインスタンスを選択してください：

- **オプション B1 — メインインスタンス（追加ログイン不要）**：日常のブラウザで `chrome://inspect/#remote-debugging` を有効化。Chrome 144+ では起動後の初回接続時のみ *「リモートデバッグを許可しますか？」* で一度 **許可** をクリックすれば、その後は同一セッション中ダイアログは表示されません。
- **オプション B2 — 専用新規インスタンス / ユーザー指定インスタンス（再起動後も完全ポップアップなし）**：非デフォルトの `--user-data-dir` と `--remote-debugging-port=9222` で専用インスタンスを起動して 1 回だけログインし、`gwb config set devtoolsPortFile "<独立ディレクトリ>/DevToolsActivePort"` を実行すれば MCP・CLI・デーモンすべてが永続同期されます。
- **バックグラウンド表示モード（`windowMode`）**：既定は `worker`（最小化専用ウィンドウ `GWB Worker (Background AI)`）。単一ウィンドウで使いたい場合は `gwb config set windowMode main` と、任意のゼロ通信拡張 [`extensions/gwb-tab-group/`](./extensions/gwb-tab-group/)（左端の折りたたみ `GWB` グループ＋メモリ節約破棄防止）を利用できます。
- **サイレント自己修復 & 自動一時停止**：`page_error` はまずサイレントに 1 回「再試行」、`stalled` は既定で最大 2 回タブを再読み込み（4 分早期リロード＋15 分最終確認、DR はチャート 25 分 / ハード停滞 45 分で通知）して 60 秒確認したうえで停滞継続時のみ自動で Stop をクリック、`browser_disconnected` は最大 5 回自動再接続（途中で `gwb daemon` を自動再起動）します。12,000 文字超の回答は自動的に `~/.google-web-bridge/outputs/` へ保存され、手動対応が必要な場合のみ通知と選択肢（`recovery.userChoices`）を提示します。
- **リスク境界**：Cookie 抽出・プロキシ・CAPTCHA 回避は一切行いませんが、**「リスク 0」ではありません**（過負荷時は reCAPTCHA や制限、過度な濫用は ToS リスクがあります）。公式 SLA が必要な場合は有料 Gemini API をご利用ください。

```bash
node src/cli.mjs daemon start
node src/cli.mjs doctor
node src/cli.mjs doctor --smoke
```

## MCP クライアント設定例

> macOS / Linux の GUI クライアント（Cursor・Claude Desktop・Antigravity 等）では `"command"` に裸の `"node"` ではなく `which node` で取得した **Node `>= 22.4.0` の絶対パス** を指定してください（OpenCode の `opencode.json` では `"env"` ではなく `"environment"` を使用）。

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

## アップグレードとアンインストール

```bash
# アップグレード: git pull && npm install && npm test && gwb daemon restart（Skill を再コピーして MCP を再読み込み）
# アンインストール: gwb worker-close && gwb daemon stop && npm unlink -g google-web-bridge
```

*Codex CLI・OpenCode の設定例、33 個の MCP ツール一覧、環境変数、CLI コマンド例、モデルエイリアス（`fast` / `thinking` / `pro` / `auto`）の詳細は [English README](./README.en.md) または [简体中文 README](./README.md) を参照してください。*

## クレジット・ライセンス

- **実装**：標準 CDP、`@modelcontextprotocol/sdk`、`zod` 上で **Gemini 4 Neon** を用いて構築。
- **設計の参考・エコシステム謝辞**：`usedhonda/chrome-ai-bridge`、`doggy8088/ask-bridge`、`sjeon87/gemini-web-mcp`、`ahmedverona34-bot/gemini-web-mcp`、`hicancan/gemini-web-skills`、`teng-lin/notebooklm-py`、`jacob-bd/notebooklm-mcp-cli`、`DaBinBinah/gemini-mcp-bridge`、`Mag1cFall/Gemini-Web2API`、`zexadev/gemini-web2api-go`。
- **ライセンス**：[MIT License](./LICENSE)（Google 非公式ツール）。
