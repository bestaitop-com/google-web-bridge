<p align="center">
  <a href="./README.md">简体中文</a> |
  <a href="./README.en.md">English</a> |
  <a href="./README.ja.md">日本語</a> |
  <a href="./README.ko.md">한국어</a> |
  <strong>Español</strong>
</p>

# google-web-bridge (`gwb`)

**Servidor MCP local (33 herramientas) + CLI (`gwb`) + Demonio multiplexor CDP local** sin perfiles adicionales, que permite a **Antigravity, Codex, Claude Code, Cursor, OpenCode y scripts locales** controlar tu navegador Chromium ya autenticado mediante `DevToolsActivePort` — sin exportar cookies ni hacer ingeniería inversa de RPCs privados.

> **¿Quieres que un asistente de IA lo configure por ti?** Copia el prompt de **[`SETUP_WITH_AI.en.md`](./SETUP_WITH_AI.en.md)** (o **[`SETUP_WITH_AI.md`](./SETUP_WITH_AI.md)** en chino) y pégalo en tu agente de programación. Si te resulta útil, ¡una ⭐ Star en GitHub se agradece muchísimo!

## Qué soporta

1. **Gemini Web (`gemini.google.com/app` y Modo Task)**: Chat (`fast` / `thinking` / `pro` / `auto` + nivel `low|medium|high`), Chat Temporal estricto (`--temporary`), ejecución concurrente por lotes JSONL (`gemini_batch`, hasta 6 pestañas aisladas), Modo Task (sandbox Linux en la nube con espera automática de multi-subagentes nativos), `Deep Research`, `Canvas`, subida directa de `.zip`/`.txt` por CDP y traspaso entre agentes con `sessionKey`.
2. **Ida y vuelta con Google Drive y aplicación segura de cambios**: `repo_pack` (`.zip` y `.txt` filtrando secretos), `gdrive_upload` (`auto: rclone -> gdrive-cli -> web`), `gdrive_list`, `gdrive_pull` y `repo_apply_changes` (vista previa `dryRun: true` por defecto, protección contra secretos y traversal, copia de seguridad automática).
3. **Gemini Notebook y NotebookLM Studio**: Inspección y subida de fuentes, instrucciones personalizadas, preguntas con contexto y generación/exportación de 9 tipos de artefactos de Studio (`audio_overview`, `video_overview`, `slide_deck`, `infographic`, `report`, `mind_map`, `flashcards`, `quiz`, `comic`).
4. **Google Flow (`flow.google.com`)**: Generación de imágenes 1K/2K (extracción `=s0` y recorte opcional), vídeo (ejecución automática por defecto dentro del límite `maxCredits`; usa `--dry-run` para solo cotizar), exportación `2K`/`4K`/`8K` (escalado de pago bloqueado por defecto: `allowPaidUpscale: false` / `--allow-paid`), **Remove Background** nativo y 11 herramientas Quick Flow.
5. **Google Flow Music (`flowmusic.app`)**: Generación mediante la interfaz Producer (estilo y letra en línea, con respaldo para `Compose`; ejecución automática por defecto dentro de `maxCredits`; soporta `--dry-run`), descarga `.wav` / `.mp3` / `.m4a` / `Stems`, consulta de créditos y masterización opcional.
6. **Scripts multimedia locales opcionales (`scripts/`)**: Recorte transparente con OpenCV (`prep_standee_cutout.py`) y masterización BGM a `-15 LUFS / -1.0 dBTP` (`master_flowmusic_bgm.py`).

## Requisitos e instalación

- **Node.js `>= 22.4.0`** (`WebSocket` integrado)
- **Navegador basado en Chromium** (Chrome, Edge, Brave o Chromium) con sesión iniciada en Google
- **Opcional (solo scripts multimedia locales)**: Python 3.10+ (`pip install -r scripts/requirements.txt`) junto con `ffmpeg` y `ffprobe`

```bash
git clone https://github.com/bestaitop-com/google-web-bridge.git
cd google-web-bridge
npm install
npm test
# Muy recomendado: registrar `gwb` globalmente + copiar la carpeta completa `./skills/google-web-bridge/`
# (las tareas largas esperan localmente con `gwb gemini-wait --notify` usando 0 tokens LLM y guardan salidas >12.000 caracteres en disco)
npm link
# Ej.: cp -R ./skills/google-web-bridge ~/.claude/skills/ (en Cursor: ~/.cursor/skills/)
```

## Depuración remota y elección de instancia (Modo desatendido por defecto)

`google-web-bridge` viene configurado por defecto para **automatización desatendida (Opción B)** (`GWB_AUTO_APPROVE_TASK=1` + `gwb daemon` persistente). Elige qué instancia de navegador quieres controlar:

- **Opción B1 — Instancia principal (sin iniciar sesión otra vez)**: Activa `chrome://inspect/#remote-debugging` en tu navegador habitual. En Chrome 144+, haz clic en **Permitir** una sola vez al conectar el demonio tras abrir Chrome; el resto de la sesión funciona sin más diálogos.
- **Opción B2 — Instancia dedicada o personalizada (0 ventanas emergentes entre reinicios)**: Inicia Chromium con un `--user-data-dir` no predeterminado y `--remote-debugging-port=9222`, inicia sesión una vez y ejecuta `gwb config set devtoolsPortFile "<ruta>/DevToolsActivePort"` para mantener sincronizados MCP, CLI y el demonio.
- **Modo de pestañas en segundo plano (`windowMode`)**: Por defecto `worker` (ventana minimizada `GWB Worker (Background AI)`). Para una sola ventana sin parpadeos, usa `gwb config set windowMode main` junto con la extensión opcional sin red [`extensions/gwb-tab-group/`](./extensions/gwb-tab-group/) (grupo `GWB` colapsado a la izquierda y `autoDiscardable: false`).
- **Auto-recuperación silenciosa y pausa ante bloqueos**: Ante `page_error` reintenta en silencio 1 vez; ante `stalled` recarga la pestaña hasta 2 veces por defecto (4 min temprana + 15 min final; DR alerta a los 25 min en gráficos / 45 min total) y espera 60 s antes de pulsar Stop; ante `browser_disconnected` reintenta hasta 5 veces (reiniciando `gwb daemon`). Las salidas >12.000 caracteres se guardan automáticamente y solo notifica con `recovery.userChoices` si hace falta acción manual.
- **Riesgo honesto**: Sin extracción de cookies, sin proxy y sin evasión de CAPTCHA — pero **no es "riesgo cero"**: ráfagas intensas pueden activar reCAPTCHA/límites y el abuso conlleva riesgo de ToS. Para SLA oficial usa la API de pago de Gemini.

```bash
node src/cli.mjs daemon start
node src/cli.mjs doctor
node src/cli.mjs doctor --smoke
```

## Configuración de cliente MCP

> En clientes GUI de macOS/Linux (Cursor, Claude Desktop, Antigravity), usa la **ruta absoluta de Node `>= 22.4.0`** (`which node`) en `"command"` en lugar de `"node"` a secas (en `opencode.json` usa `"environment"` en lugar de `"env"`).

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

## Actualización y desinstalación

```bash
# Actualizar: git pull && npm install && npm test && gwb daemon restart (vuelve a copiar ./skills/google-web-bridge y recarga el cliente MCP)
# Desinstalar: gwb worker-close && gwb daemon stop && npm unlink -g google-web-bridge
```

*Consulta la lista completa de las 33 herramientas MCP, variables de entorno, alias de modelos (`fast` / `thinking` / `pro` / `auto`) y ejemplos de CLI en [English README](./README.en.md) o [简体中文 README](./README.md).*

## Créditos y licencia

- **Implementación**: Construido con **Gemini 4 Neon** sobre CDP estándar, `@modelcontextprotocol/sdk` y `zod`.
- **Inspiración y ecosistema**: `usedhonda/chrome-ai-bridge`, `doggy8088/ask-bridge`, `sjeon87/gemini-web-mcp`, `ahmedverona34-bot/gemini-web-mcp`, `hicancan/gemini-web-skills`, `teng-lin/notebooklm-py`, `jacob-bd/notebooklm-mcp-cli`, `DaBinBinah/gemini-mcp-bridge`, `Mag1cFall/Gemini-Web2API`, `zexadev/gemini-web2api-go`.
- **Licencia**: [MIT License](./LICENSE) (herramienta personal no oficial, sin afiliación con Google).
