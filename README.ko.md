<p align="center">
  <a href="./README.md">简体中文</a> |
  <a href="./README.en.md">English</a> |
  <a href="./README.ja.md">日本語</a> |
  <strong>한국어</strong> |
  <a href="./README.es.md">Español</a>
</p>

# google-web-bridge (`gwb`)

새 브라우저 프로필 생성이나 쿠키 추출, 비공개 RPC 역공학 없이 이미 로그인된 Chromium 브라우저를 `DevToolsActivePort`로 직접 제어하는 로컬 **MCP Server (33개 도구) + CLI (`gwb`) + 로컬 CDP 멀티플렉서 데몬**입니다. **Antigravity, Codex, Claude Code, Cursor, OpenCode** 및 로컬 스크립트에서 바로 사용할 수 있습니다.

> **AI 어시스턴트가 자동으로 설정해 주길 원하시나요?** **[`SETUP_WITH_AI.en.md`](./SETUP_WITH_AI.en.md)**(또는 중국어 **[`SETUP_WITH_AI.md`](./SETUP_WITH_AI.md)**)의 프롬프트를 복사해 코딩 에이전트에 붙여 넣으세요. 도움이 되셨다면 ⭐ Star를 눌러 응원해 주세요!

## 주요 지원 기능

1. **Gemini Web (`gemini.google.com/app` 및 Task 모드)**: 채팅(`fast` / `thinking` / `pro` / `auto` + 사고 강도 `low|medium|high`), 임시 채팅(`--temporary`), JSONL 최대 6탭 병렬 배치(`gemini_batch`), Task 모드(클라우드 Linux 샌드박스 + 네이티브 멀티 서브에이전트 자동 대기), `Deep Research`, `Canvas`, `.zip`/`.txt` 직접 업로드, 에이전트 간 `sessionKey` 인계.
2. **Google Drive 왕복 동기화 & 안전한 리포지토리 적용**: `repo_pack`(시크릿 제외 `.zip` + 모듈별 `.txt`), `gdrive_upload`(`auto: rclone -> gdrive-cli -> web`), `gdrive_list`, `gdrive_pull`, `repo_apply_changes`(기본 `dryRun: true` diff 미리보기, 경로 탈출/시크릿 보호, 자동 사전 백업).
3. **Gemini Notebook & NotebookLM Studio**: 소스 조회/업로드, 커스텀 지침 설정, 멀티턴 질의 및 9종 Studio 산출물(`audio_overview`, `video_overview`, `slide_deck`, `infographic`, `report`, `mind_map`, `flashcards`, `quiz`, `comic`) 생성·내보내기.
4. **Google Flow (`flow.google.com`)**: 1K/2K 이미지 생성(`=s0` 원본 추출, 누끼 전처리 지원), 영상 생성(기본 자동 실행 + `maxCredits` 상한; `--dry-run` 견적만 확인 가능), `2K`/`4K`/`8K` 내보내기(유료 업스케일 기본 차단: `allowPaidUpscale: false` / `--allow-paid`), 네이티브 **Remove Background**, 11개 Quick Flow 도구.
5. **Google Flow Music (`flowmusic.app`)**: 신규 Producer UI 지원(인라인 스타일/가사 프롬프트 + 구 `Compose` 폴백; 기본 자동 실행 + `maxCredits` 상한; `--dry-run` 지원), `.wav` / `.mp3` / `.m4a` / `Stems` 다운로드, 실시간 크레딧 조회 및 원스텝 오디오 마스터링.
6. **선택형 로컬 미디어 스크립트 (`scripts/`)**: OpenCV 투명 배경 누끼(`prep_standee_cutout.py`) 및 `-15 LUFS / -1.0 dBTP` BGM 마스터링(`master_flowmusic_bgm.py`).

## 요구 사항 및 설치

- **Node.js `>= 22.4.0`** (내장 `WebSocket` 사용)
- Google 계정에 로그인된 **Chromium 기반 브라우저** (Chrome, Edge, Brave, Chromium)
- **선택 사항 (로컬 미디어 스크립트용)**: Python 3.10+ (`pip install -r scripts/requirements.txt`) 및 `ffmpeg` / `ffprobe`

```bash
git clone https://github.com/bestaitop-com/google-web-bridge.git
cd google-web-bridge
npm install
npm test
# 강력 권장: 전역 `gwb` CLI 등록 + `./skills/google-web-bridge/` 폴더 전체 설치
# (장시간 작업은 `gwb gemini-wait --notify`가 로컬에서 0 LLM 토큰으로 대기하며 12,000자 초과 응답은 자동 저장됩니다)
npm link
# 예: cp -R ./skills/google-web-bridge ~/.claude/skills/ (Cursor는 ~/.cursor/skills/)
```

## 원격 디버깅 및 브라우저 인스턴스 선택 (기본 완전 자동 모드)

`google-web-bridge`는 기본적으로 **무인 완전 자동 모드(옵션 B)**(`GWB_AUTO_APPROVE_TASK=1` + 상주 `gwb daemon`)로 동작합니다. 제어할 브라우저 인스턴스를 선택하세요:

- **옵션 B1 — 메인 인스턴스 (추가 로그인 불필요)**: 사용 중인 브라우저에서 `chrome://inspect/#remote-debugging`을 활성화합니다. Chrome 144+에서는 브라우저 재시작 후 데몬 첫 연결 시 *"원격 디버깅을 허용하시겠습니까?"* 팝업을 한 번만 **허용**하면 이후 세션 동안 팝업 없이 동작합니다.
- **옵션 B2 — 전용 새 인스턴스 또는 사용자 지정 인스턴스 (재시작 후에도 팝업 0회)**: 비기본 `--user-data-dir` + `--remote-debugging-port=9222`로 전용 인스턴스를 실행해 한 번만 로그인하고 `gwb config set devtoolsPortFile "<경로>/DevToolsActivePort"`를 실행하면 MCP·CLI·데몬이 영구 동기화됩니다.
- **백그라운드 탭 모드 (`windowMode`)**: 기본은 `worker`(최소화 전용 창 `GWB Worker (Background AI)`). 단일 창 사용을 원하면 `gwb config set windowMode main`과 선택형 제로 네트워크 확장 [`extensions/gwb-tab-group/`](./extensions/gwb-tab-group/)(좌측 접힌 `GWB` 그룹 + 메모리 절약 폐기 방지)를 함께 사용할 수 있습니다.
- **자동 자가 복구 및 정체 일시정지**: `page_error`는 먼저 백그라운드에서 1회 자동 재시도, `stalled`는 기본 최대 2회 탭 새로고침(4분 조기 새로고침 + 15분 최종 확인, DR은 차트 25분 / 하드 정체 45분 알림) 후 60초간 진전이 없을 때만 자동 Stop, `browser_disconnected`는 최대 5회 자동 재연결(중간 `gwb daemon` 재시작 포함)을 시도합니다. 12,000자 초과 응답은 `~/.google-web-bridge/outputs/`에 자동 저장되며, 수동 개입이 꼭 필요한 경우(`auth_expired`, `blocked_recaptcha`, 재시도 소진)에만 알림과 선택지(`recovery.userChoices`)를 제공합니다.
- **리스크 안내**: 쿠키 추출·프록시·CAPTCHA 우회는 없지만 **“위험 0”은 아닙니다**(과부하 시 reCAPTCHA/제한, 과도한 남용 시 ToS 위험). 공식 SLA가 필요하면 유료 Gemini API를 사용하세요.

```bash
node src/cli.mjs daemon start
node src/cli.mjs doctor
node src/cli.mjs doctor --smoke
```

## MCP 클라이언트 설정 예시

> macOS / Linux GUI 클라이언트(Cursor, Claude Desktop, Antigravity 등)에서는 `"command"`에 `"node"` 대신 `which node`로 확인한 **Node `>= 22.4.0` 절대 경로**를 입력하세요(OpenCode의 `opencode.json`은 `"env"` 대신 `"environment"` 사용).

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

## 업그레이드 및 제거

```bash
# 업그레이드: git pull && npm install && npm test && gwb daemon restart (Skill 재복사 후 MCP 재로드)
# 제거: gwb worker-close && gwb daemon stop && npm unlink -g google-web-bridge
```

*전체 33개 MCP 도구, 환경 변수, Codex/OpenCode 설정, 모델 별칭(`fast` / `thinking` / `pro` / `auto`) 및 CLI 예시는 [English README](./README.en.md) 또는 [简体中文 README](./README.md)를 참고하세요.*

## 크레딧 및 라이선스

- **구현**: 표준 CDP, `@modelcontextprotocol/sdk`, `zod` 기반으로 **Gemini 4 Neon**을 사용하여 작성.
- **설계 영감 및 생태계 감사**: `usedhonda/chrome-ai-bridge`, `doggy8088/ask-bridge`, `sjeon87/gemini-web-mcp`, `ahmedverona34-bot/gemini-web-mcp`, `hicancan/gemini-web-skills`, `teng-lin/notebooklm-py`, `jacob-bd/notebooklm-mcp-cli`, `DaBinBinah/gemini-mcp-bridge`, `Mag1cFall/Gemini-Web2API`, `zexadev/gemini-web2api-go`.
- **라이선스**: [MIT License](./LICENSE) (비공식 개인 자동화 도구).
