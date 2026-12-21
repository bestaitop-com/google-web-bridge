import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BridgeError, CdpClient } from "../lib/cdp.mjs";
import { computeRemainingWaitMs, MODEL_PATTERNS, normalizeGeminiModel, submitPromptOnly, waitForPromptResult } from "./gemini-web.mjs";
import { randomJitterMs, sleep, withBridgeLock } from "../lib/lock.mjs";
import { getSession, recordSurfaceAction, upsertSession } from "../lib/state.mjs";

const NOTEBOOK_BASE = "https://gemini.google.com/notebook";
const NOTEBOOK_STUDIO_BASE = "https://notebook.google.com/notebook";

export const STUDIO_ARTIFACT_TYPES = {
  audio_overview: { dataType: "1", labels: ["音频概览", "Audio Overview", "Audio"] },
  report: { dataType: "2", labels: ["报告", "Reports", "Report", "Briefing"] },
  video_overview: { dataType: "3", labels: ["视频概览", "Video Overview", "Video"] },
  infographic: { dataType: "7", labels: ["信息图", "Infographic"] },
  slide_deck: { dataType: "8", labels: ["演示文稿", "Slide Deck", "Slides"] },
  comic: { dataType: "12", labels: ["漫画", "Comic", "Storybook"] },
  mind_map: { dataType: "mindmap_app", labels: ["思维导图", "Mind Map"] },
  flashcards: { dataType: "flashcards", labels: ["闪卡", "Flashcards"] },
  quiz: { dataType: "quiz", labels: ["测验", "Quiz"] },
};

async function attachOrOpenNotebook(cdp, { notebookUrl, sessionKey }) {
  const saved = sessionKey ? await getSession(sessionKey) : null;
  let targetUrl = notebookUrl || saved?.url || null;
  if (!targetUrl) {
    // Passively discover an open Notebook URL without disturbing the user's main window tab
    const pages = await cdp.listPages();
    const openNb = pages.find((p) => p.url.includes("gemini.google.com/notebook/"));
    if (openNb) targetUrl = openNb.url;
  }
  const openUrl = targetUrl || NOTEBOOK_BASE;
  const worker = await cdp.openWorkerTab(openUrl, {
    reuseIfUrlStartsWith: targetUrl ? targetUrl.split("?")[0] : null,
  });
  const { targetId, sessionId } = worker;
  const created = !worker.reused;

  await cdp.waitForCondition(
    sessionId,
    `(() => {
      const ed = document.querySelector('div.ql-editor[contenteditable="true"], rich-textarea [contenteditable="true"]');
      const picker = document.querySelector('button[aria-label*="打开模式选择器"], button[aria-label*="mode" i]');
      const nlm = document.querySelector('a[href*="notebooklm.google.com"], a[href*="notebook.google.com"]');
      const nlmReady = !nlm || !nlm.href.includes('undefined');
      return !!(ed && picker && nlmReady);
    })()`,
    { timeoutMs: 45000, pollMs: 500, label: "Gemini Notebook hydration" }
  );
  await sleep(randomJitterMs(500, 900));
  await cdp.assertNoRecaptchaOrBlock(sessionId);

  return { targetId, sessionId, created };
}

export async function inspectNotebook({ notebookUrl = null, sessionKey = null } = {}) {
  return withBridgeLock("chrome-bridge", { surface: "notebook", action: "inspect" }, async () => {
    const cdp = await CdpClient.acquire();
    try {
      const { sessionId } = await attachOrOpenNotebook(cdp, { notebookUrl, sessionKey });
      const info = await cdp.evalJs(
        sessionId,
        `(() => {
          const notebookId = (location.pathname.match(/\\/notebook\\/([^/?#]+)/) || [])[1] || null;
          const rawNlm = document.querySelector('a[href*="notebooklm.google.com/notebook/"], a[href*="notebook.google.com/notebook/"]')?.href || null;
          const nlmLink = rawNlm && !rawNlm.includes('undefined')
            ? rawNlm
            : (notebookId ? 'https://notebooklm.google.com/notebook/' + notebookId : null);
          const sources = [...document.querySelectorAll('gem-source-list-chip, [class*="source-item"], [data-test-id*="source"]')]
            .map((el) => (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' '))
            .filter((t) => t && t !== '添加来源' && t !== 'Add source');
          const modeAria = document.querySelector('button[aria-label*="打开模式选择器"], button[aria-label*="mode picker" i], button.input-area-switch')?.getAttribute('aria-label') || '';
          const title = (document.querySelector('h1, [class*="notebook-title"], input[aria-label*="标题"]')?.innerText || document.title || '').trim();
          const hasSettingsBtn = !!document.querySelector('button[aria-label="笔记本设置"], button[aria-label*="Notebook settings" i]');
          return {
            url: location.href,
            notebookId,
            notebookLmUrl: nlmLink,
            title,
            modeAria,
            hasSettingsBtn,
            sourceCount: sources.length,
            sources: sources.slice(0, 60)
          };
        })()`
      );

      if (sessionKey && info?.url) {
        await upsertSession(sessionKey, {
          surface: "notebook",
          url: info.url,
          notebookId: info.notebookId,
          notebookLmUrl: info.notebookLmUrl,
          title: info.title,
        });
      }
      return { ok: true, ...info };
    } finally {
      await cdp.release();
    }
  });
}

export async function uploadNotebookSources({ notebookUrl = null, sessionKey = null, files = [] }) {
  if (!files || files.length === 0) {
    throw new BridgeError("INVALID_ARGUMENT", "At least one file path is required");
  }
  return withBridgeLock("chrome-bridge", { surface: "notebook", action: "upload" }, async () => {
    const cdp = await CdpClient.acquire();
    try {
      const { sessionId } = await attachOrOpenNotebook(cdp, { notebookUrl, sessionKey });

      // Ensure source file input is present (Notebook mounts hidden-file-input inside source picker)
      const hasInput = await cdp.evalJs(sessionId, `!!document.querySelector('input.hidden-file-input[type="file"], input[type="file"]')`);
      if (!hasInput) {
        await cdp.evalJs(
          sessionId,
          `(async () => {
            const chip = document.querySelector('gem-source-list-chip[aria-label*="添加来源"], [aria-label*="Add source" i]');
            chip?.click();
            await new Promise((r) => setTimeout(r, 450));
          })()`
        );
      }

      const up = await cdp.uploadFiles(sessionId, files, [
        'input.hidden-file-input[type="file"]',
        'input[type="file"]',
      ]);

      await cdp.evalJs(sessionId, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      const base = path.basename(files[0]).slice(0, 20);
      await cdp
        .waitForCondition(
          sessionId,
          `(document.body.innerText || '').includes(${JSON.stringify(base)})`,
          { timeoutMs: 25000, pollMs: 600, label: "notebook source chip" }
        )
        .catch(() => {});

      const url = await cdp.evalJs(sessionId, `location.href`);
      await recordSurfaceAction("notebook");
      if (sessionKey) {
        await upsertSession(sessionKey, { surface: "notebook", url, artifacts: up.files });
      }
      return { ok: true, url, uploaded: up };
    } finally {
      await cdp.release();
    }
  });
}

export async function setNotebookInstructions({ notebookUrl = null, sessionKey = null, instructions }) {
  if (!instructions) throw new BridgeError("INVALID_ARGUMENT", "instructions text is required");
  return withBridgeLock("chrome-bridge", { surface: "notebook", action: "set-instructions" }, async () => {
    const cdp = await CdpClient.acquire();
    try {
      const { sessionId } = await attachOrOpenNotebook(cdp, { notebookUrl, sessionKey });
      const res = await cdp.evalJs(
        sessionId,
        `(async () => {
          const btn = document.querySelector('button[aria-label="笔记本设置"], button[aria-label*="Notebook settings" i]');
          if (!btn) return { ok: false, reason: 'Notebook settings button not found' };
          btn.click();
          await new Promise((r) => setTimeout(r, 600));
          const ta = [...document.querySelectorAll('textarea, [contenteditable="true"]')].find((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 120 && r.height > 40 && !el.classList.contains('ql-editor');
          });
          if (!ta) return { ok: false, reason: 'Instructions textarea not found inside settings dialog' };
          if (ta.tagName === 'TEXTAREA') {
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
            if (setter) setter.call(ta, ${JSON.stringify(instructions)});
            else ta.value = ${JSON.stringify(instructions)};
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            ta.dispatchEvent(new Event('change', { bubbles: true }));
          } else {
            ta.textContent = ${JSON.stringify(instructions)};
            ta.dispatchEvent(new Event('input', { bubbles: true }));
          }
          await new Promise((r) => setTimeout(r, 350));
          const saveBtn = [...document.querySelectorAll('button')].find(
            (b) => b.offsetParent !== null && /^(保存|Save|完成|Done)$/i.test((b.innerText || '').trim())
          );
          if (saveBtn) {
            saveBtn.click();
            await new Promise((r) => setTimeout(r, 400));
          }
          return { ok: true, savedButton: saveBtn ? (saveBtn.innerText || '').trim() : null, url: location.href };
        })()`
      );
      return res;
    } finally {
      await cdp.release();
    }
  });
}

export async function askNotebook({
  prompt,
  notebookUrl = null,
  sessionKey = null,
  model = "neon",
  thinking = "high",
  wait = true,
  timeoutMs = 240000,
  deadlineAtMs = null,
  agent = "bridge",
}) {
  if (!prompt || !String(prompt).trim()) {
    throw new BridgeError("INVALID_ARGUMENT", "prompt is required");
  }
  const cdp = await CdpClient.acquire();
  try {
    let sessionId = null;
    let beforeCount = 0;
    await withBridgeLock("chrome-bridge", { surface: "notebook", action: "ask-submit" }, async () => {
      const attached = await attachOrOpenNotebook(cdp, { notebookUrl, sessionKey });
      sessionId = attached.sessionId;

      // Select requested model/thinking in Notebook's embedded Gemini chat pane (skip model switch on "auto")
      const normModel = normalizeGeminiModel(model);
      const nbModelRe = normModel ? MODEL_PATTERNS[normModel] || null : null;
      await cdp.evalJs(
        sessionId,
        `(async () => {
          const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const cleanText = (e) => {
            const clone = e.cloneNode(true);
            clone.querySelectorAll('mat-icon, .mat-icon, svg').forEach((n) => n.remove());
            return (clone.textContent || '').replace(/\\s+/g, ' ').trim();
          };
          const picker = document.querySelector('button[aria-label*="打开模式选择器"], button[aria-label*="mode picker" i], button.input-area-switch');
          if (!picker) return;
          const re = ${nbModelRe || "null"};
          if (re) {
            picker.click();
            await new Promise((r) => setTimeout(r, 380));
            const item = [...document.querySelectorAll('.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-pane gem-menu-item')].find((e) => {
              if (!vis(e) || e.disabled || e.getAttribute('aria-disabled') === 'true') return false;
              const txt = cleanText(e);
              if (/^(?:思考等级|Thinking\\s*level)|升级|\\bUpgrade\\b/i.test(txt)) return false;
              return re.test(txt);
            });
            if (item && item.getAttribute('aria-checked') !== 'true') {
              item.click();
              await new Promise((r) => setTimeout(r, 450));
            }
          }
          const th = ${JSON.stringify((thinking || "").toLowerCase())};
          if (th) {
            const tRe = th === 'low' ? /^(?:低|Low)(?:\\b|\\s|$)/i : th === 'medium' ? /^(?:中|Medium)(?:\\b|\\s|$)/i : /^(?:高|High)(?:\\b|\\s|$)/i;
            let lvl = [...document.querySelectorAll('.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane gem-menu-item')].find((e) => vis(e) && /^思考等级|Thinking\\s*level/i.test(cleanText(e)));
            if (!lvl) {
              picker.click();
              await new Promise((r) => setTimeout(r, 380));
              lvl = [...document.querySelectorAll('.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane gem-menu-item')].find((e) => vis(e) && /^思考等级|Thinking\\s*level/i.test(cleanText(e)));
            }
            if (lvl) {
              lvl.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
              lvl.click();
              await new Promise((r) => setTimeout(r, 400));
              const sub = [...document.querySelectorAll('.cdk-overlay-pane [role="menuitemradio"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane gem-menu-item')].find((e) => {
                if (!vis(e)) return false;
                const txt = (e.textContent || '').trim().replace(/^(check|done|radio_button_\\w+)\\s*/i, '');
                return tRe.test(txt);
              });
              sub?.click();
              await new Promise((r) => setTimeout(r, 300));
            } else {
              document.querySelector('.cdk-overlay-backdrop')?.click();
            }
          } else {
            document.querySelector('.cdk-overlay-backdrop')?.click();
          }
        })()`
      );

      const sub = await submitPromptOnly(cdp, sessionId, prompt);
      beforeCount = sub.beforeCount;
      await recordSurfaceAction("notebook");
    });

    // Release chrome-bridge lock during long response streaming so concurrent gwb gemini-wait never blocks
    const remainingWaitMs = computeRemainingWaitMs(timeoutMs, deadlineAtMs);
    const res =
      wait && remainingWaitMs <= 0
        ? {
            status: "timeout",
            url: await cdp.evalJs(sessionId, "location.href", { timeoutMs: 3000 }).catch(() => notebookUrl || ""),
            responseText: "",
            note: "MCP sync wait budget exhausted before polling Notebook response; request remains submitted.",
          }
        : await waitForPromptResult(cdp, sessionId, beforeCount, {
            wait,
            timeoutMs: remainingWaitMs > 0 ? remainingWaitMs : timeoutMs,
          });

    if (sessionKey) {
      const prev = await getSession(sessionKey);
      await upsertSession(sessionKey, {
        surface: "notebook",
        url: res.url,
        model,
        thinking,
        turns: (prev?.turns || 0) + 1,
        lastPromptPreview: prompt.slice(0, 160),
        lastResponsePreview: (res.responseText || "").slice(0, 280),
        updatedBy: agent,
      });
    }

    return {
      ok: res.status === "completed" || res.status === "submitted",
      ...res,
    };
  } finally {
    await cdp.release();
  }
}

function resolveNotebookIdFromInput(notebookUrl, saved) {
  const fromArg = notebookUrl ? String(notebookUrl).match(/\/notebook\/([^/?#]+)/i)?.[1] : null;
  if (fromArg) return fromArg;
  if (saved?.notebookId) return saved.notebookId;
  const fromSavedUrl = saved?.notebookLmUrl || saved?.url;
  return fromSavedUrl ? String(fromSavedUrl).match(/\/notebook\/([^/?#]+)/i)?.[1] || null : null;
}

async function attachOrOpenStudio(cdp, { notebookUrl = null, sessionKey = null } = {}) {
  const saved = sessionKey ? await getSession(sessionKey) : null;
  let nbId = resolveNotebookIdFromInput(notebookUrl, saved);
  if (!nbId) {
    const pages = await cdp.listPages();
    const open = pages.find((p) => /\/notebook\/[A-Za-z0-9_-]{8,}/.test(p.url));
    nbId = open?.url?.match(/\/notebook\/([^/?#]+)/i)?.[1] || null;
  }
  if (!nbId) {
    throw new BridgeError(
      "NOTEBOOK_ID_REQUIRED",
      "Provide notebookUrl (containing /notebook/<uuid>) or a sessionKey pointing to an existing Notebook."
    );
  }
  const pages = await cdp.listPages();
  const existingStudio = pages.find(
    (p) => /(?:notebook|notebooklm)\.google\.com\/notebook\//i.test(p.url || "") && p.url.includes(`/notebook/${nbId}`)
  );
  const studioUrl = existingStudio?.url ? existingStudio.url.split("?")[0] : `${NOTEBOOK_STUDIO_BASE}/${nbId}`;
  const worker = await cdp.openWorkerTab(studioUrl, {
    tabKey: `studio:${nbId}`,
    reuseIfUrlStartsWith: studioUrl,
  });
  const { targetId, sessionId } = worker;

  await cdp.waitForCondition(
    sessionId,
    `(() => {
      const hasTiles = document.querySelectorAll('[data-testid="create-artifact-tile"], basic-create-artifact-button').length > 0;
      const expandBtn = document.querySelector('button[aria-label*="展开 Studio" i], button[aria-label*="Expand Studio" i]');
      return !!(hasTiles || expandBtn);
    })()`,
    { timeoutMs: 45000, pollMs: 500, label: "NotebookLM Studio hydration" }
  );
  await sleep(randomJitterMs(500, 900));
  await cdp.assertNoRecaptchaOrBlock(sessionId);

  // Expand Studio panel if collapsed
  await cdp.evalJs(
    sessionId,
    `(async () => {
      if (document.querySelectorAll('[data-testid="create-artifact-tile"]').length === 0) {
        const exp = document.querySelector('button[aria-label*="展开 Studio" i], button[aria-label*="Expand Studio" i]');
        if (exp) {
          exp.click();
          await new Promise((r) => setTimeout(r, 700));
        }
      }
    })()`
  );
  return { notebookId: nbId, studioUrl, targetId, sessionId };
}

async function readStudioSnapshot(cdp, sessionId) {
  return cdp.evalJs(
    sessionId,
    `(() => {
      const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const body = document.body?.innerText || '';
      const srcMatch = body.match(/(\\d+)\\s*(?:个来源|sources?)/i);
      const sourceCount = srcMatch ? Number(srcMatch[1]) : document.querySelectorAll('.source-stretched-button, [class*="source-item"]').length;
      const tiles = [...document.querySelectorAll('[data-testid="create-artifact-tile"]')].map((el) => ({
        dataType: el.getAttribute('data-artifact-type') || '',
        label: (el.getAttribute('aria-label') || el.innerText || '').trim().replace(/\\s+/g, ' '),
        disabled: el.getAttribute('data-disabled') === 'true' || el.getAttribute('aria-disabled') === 'true',
      }));
      const studioRoot = document.querySelector('studio-panel, .studio-panel') || document.body;
      const cardSelectors = 'artifact-library-note, artifact-library-item, .artifact-item-container, [class*="artifact-card"], [data-testid*="artifact-card"]';
      const cards = [...studioRoot.querySelectorAll(cardSelectors)]
        .filter((el) => vis(el) && !el.closest('basic-create-artifact-button'))
        .map((el, index) => {
          const text = (el.innerText || '').trim().replace(/\\s+/g, ' ');
          const hasSpinner = !!el.querySelector('mat-spinner, mat-progress-bar, [role="progressbar"]');
          const generating = hasSpinner || /正在生成|Generating|Loading/i.test(text);
          const hasMore = !!el.querySelector('button[aria-label*="更多" i], button[aria-label*="More" i], button:has(mat-icon)');
          return { index, title: text.slice(0, 140), status: generating ? 'generating' : 'ready', hasMore };
        });
      return {
        url: location.href,
        title: document.title,
        sourceCount,
        availableTypes: tiles,
        artifacts: cards,
      };
    })()`
  );
}

export async function inspectNotebookStudio({ notebookUrl = null, sessionKey = null } = {}) {
  return withBridgeLock("chrome-bridge", { surface: "notebook", action: "studio-inspect" }, async () => {
    const cdp = await CdpClient.acquire();
    try {
      const { notebookId, sessionId } = await attachOrOpenStudio(cdp, { notebookUrl, sessionKey });
      const snap = await readStudioSnapshot(cdp, sessionId);
      if (sessionKey) {
        await upsertSession(sessionKey, {
          surface: "notebook",
          notebookId,
          notebookLmUrl: snap.url,
          title: snap.title,
        });
      }
      return { ok: true, notebookId, typeKeys: Object.keys(STUDIO_ARTIFACT_TYPES), ...snap };
    } finally {
      await cdp.release();
    }
  });
}

export async function generateNotebookStudioArtifacts({
  notebookUrl = null,
  sessionKey = null,
  types = ["audio_overview"],
  prompt = null,
  wait = false,
  timeoutMs = 420000,
} = {}) {
  const list = Array.isArray(types) ? types : [types];
  if (list.length === 0) throw new BridgeError("INVALID_ARGUMENT", "At least one Studio artifact type is required");
  for (const t of list) {
    if (!STUDIO_ARTIFACT_TYPES[t]) {
      throw new BridgeError("INVALID_ARGUMENT", `Unknown Studio artifact type "${t}". Valid: ${Object.keys(STUDIO_ARTIFACT_TYPES).join(", ")}`);
    }
  }

  const cdp = await CdpClient.acquire();
  try {
    let notebookId = null;
    let sessionId = null;
    let before = null;
    const triggered = [];

    await withBridgeLock("chrome-bridge", { surface: "notebook", action: "studio-generate-submit" }, async () => {
      const opened = await attachOrOpenStudio(cdp, { notebookUrl, sessionKey });
      notebookId = opened.notebookId;
      sessionId = opened.sessionId;
      before = await readStudioSnapshot(cdp, sessionId);
      if ((before?.sourceCount || 0) === 0 && (before?.availableTypes || []).every((t) => t.disabled)) {
        throw new BridgeError("NOTEBOOK_SOURCES_EMPTY", "Notebook has 0 active sources; Studio generation buttons are disabled until sources are uploaded.");
      }

      for (const typeKey of list) {
        const spec = STUDIO_ARTIFACT_TYPES[typeKey];
        const res = await cdp.evalJs(
          sessionId,
          `(async () => {
            const tile = document.querySelector('[data-testid="create-artifact-tile"][data-artifact-type="' + ${JSON.stringify(spec.dataType)} + '"]');
            if (!tile) return { ok: false, reason: 'Studio tile not found for ${typeKey}' };
            if (tile.getAttribute('data-disabled') === 'true') return { ok: false, reason: 'Studio tile disabled (add sources first)' };
            const editBtn = ${prompt ? "[...(tile.parentElement?.querySelectorAll('button') || [])].find((b) => b !== tile && /自定义|Customize|edit/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')))" : "null"};
            (editBtn || tile).click();
            await new Promise((r) => setTimeout(r, 900));
            const dlg = document.querySelector('mat-dialog-container, [role="dialog"]');
            if (dlg) {
              const customPrompt = ${JSON.stringify(prompt || null)};
              if (customPrompt) {
                const ta = dlg.querySelector('textarea, [contenteditable="true"]');
                if (ta) {
                  if (ta.tagName === 'TEXTAREA') {
                    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
                    if (setter) setter.call(ta, customPrompt);
                    else ta.value = customPrompt;
                  } else {
                    ta.textContent = customPrompt;
                  }
                  ta.dispatchEvent(new Event('input', { bubbles: true }));
                  await new Promise((r) => setTimeout(r, 300));
                }
              }
              const genBtn = [...dlg.querySelectorAll('button')].find(
                (b) => !b.disabled && /^(生成|Generate|创建|Create)$/i.test((b.innerText || '').trim())
              );
              if (genBtn) {
                genBtn.click();
                await new Promise((r) => setTimeout(r, 700));
                return { ok: true, dialogSubmitted: true };
              }
            }
            return { ok: true, dialogSubmitted: false };
          })()`
        );
        triggered.push({ type: typeKey, ...res });
        await sleep(600);
      }
      await recordSurfaceAction("notebook");
    });

    // Release chrome-bridge lock during Studio generation wait so concurrent Gemini polls never block
    let after = await readStudioSnapshot(cdp, sessionId);
    if (wait) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (after.artifacts.length > before.artifacts.length && after.artifacts.every((a) => a.status !== "generating")) {
          break;
        }
        await sleep(5000);
        await cdp.assertNoRecaptchaOrBlock(sessionId);
        after = await readStudioSnapshot(cdp, sessionId);
      }
    }
    return { ok: triggered.some((t) => t.ok), notebookId, url: after.url, triggered, artifacts: after.artifacts };
  } finally {
    await cdp.release();
  }
}

export async function exportNotebookStudioArtifacts({
  notebookUrl = null,
  sessionKey = null,
  outDir = null,
  all = true,
  matchTitle = null,
} = {}) {
  return withBridgeLock("chrome-bridge", { surface: "notebook", action: "studio-export" }, async () => {
    const cdp = await CdpClient.acquire();
    try {
      const { notebookId, sessionId } = await attachOrOpenStudio(cdp, { notebookUrl, sessionKey });
      const snap = await readStudioSnapshot(cdp, sessionId);
      const ready = (snap.artifacts || []).filter((a) => {
        if (a.status !== "ready") return false;
        if (matchTitle && !a.title.toLowerCase().includes(String(matchTitle).toLowerCase())) return false;
        return true;
      });
      if (ready.length === 0) {
        return { ok: false, notebookId, reason: "No ready Studio artifacts found to export", artifacts: snap.artifacts };
      }

      const targets = all ? ready : [ready[0]];
      const absOut = path.resolve(outDir || path.join(os.homedir(), ".google-web-bridge", "outputs", "notebook-studio", notebookId));
      await fsp.mkdir(absOut, { recursive: true });
      const exported = [];

      for (const item of targets) {
        // First check if artifact card menu exposes a native binary/document Download action
        const hasDownloadMenu = await cdp.evalJs(
          sessionId,
          `(async () => {
            const studioRoot = document.querySelector('studio-panel, .studio-panel') || document.body;
            const cards = [...studioRoot.querySelectorAll('artifact-library-note, artifact-library-item, .artifact-item-container, [class*="artifact-card"], [data-testid*="artifact-card"]')]
              .filter((el) => el.getBoundingClientRect().width > 0 && !el.closest('basic-create-artifact-button'));
            const card = cards[${item.index}];
            if (!card) return false;
            const moreBtn = [...card.querySelectorAll('button')].find((b) => /更多|More|more_vert/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')));
            if (!moreBtn) return false;
            moreBtn.click();
            await new Promise((r) => setTimeout(r, 450));
            const dl = [...document.querySelectorAll('.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button')].find(
              (b) => b.getBoundingClientRect().width > 0 && /下载|Download/i.test((b.innerText || '').trim())
            );
            if (!dl) {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              return false;
            }
            return true;
          })()`
        );

        if (hasDownloadMenu) {
          const dl = await cdp.capturePageDownload(
            sessionId,
            absOut,
            async () => {
              await cdp.evalJs(
                sessionId,
                `(() => {
                  const dl = [...document.querySelectorAll('.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane button')].find(
                    (b) => b.getBoundingClientRect().width > 0 && /下载|Download/i.test((b.innerText || '').trim())
                  );
                  dl?.click();
                })()`
              );
            },
            { timeoutMs: 90000 }
          ).catch((e) => ({ error: e.message }));
          exported.push({ index: item.index, title: item.title, method: "download", ...dl });
          continue;
        }

        // Fallback for readable text artifacts (Reports / Quizzes / Flashcards / Notes): open viewer and save .md
        const textData = await cdp.evalJs(
          sessionId,
          `(async () => {
            const studioRoot = document.querySelector('studio-panel, .studio-panel') || document.body;
            const cards = [...studioRoot.querySelectorAll('artifact-library-note, artifact-library-item, .artifact-item-container, [class*="artifact-card"], [data-testid*="artifact-card"]')]
              .filter((el) => el.getBoundingClientRect().width > 0 && !el.closest('basic-create-artifact-button'));
            const card = cards[${item.index}];
            card?.click();
            await new Promise((r) => setTimeout(r, 1000));
            const viewer = document.querySelector('artifact-viewer, note-editor, [class*="artifact-viewer"]');
            const text = (viewer?.innerText || viewer?.textContent || '').trim();
            const backBtn = [...document.querySelectorAll('button')].find((b) => /返回|Back|关闭|Close/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')));
            backBtn?.click();
            return text;
          })()`
        );
        if (!textData) {
          exported.push({ index: item.index, title: item.title, method: "skipped", reason: "No download menu or openable text viewer found" });
          continue;
        }
        const safeSlug = item.title.replace(/[^\w\u4e00-\u9fa5-]+/g, "_").slice(0, 48) || `artifact_${item.index}`;
        const mdPath = path.join(absOut, `${String(item.index + 1).padStart(2, "0")}_${safeSlug}.md`);
        await fsp.writeFile(mdPath, `# ${item.title}\n\n${textData || ""}\n`, "utf8");
        exported.push({ index: item.index, title: item.title, method: "text_markdown", path: mdPath, chars: (textData || "").length });
      }

      return { ok: true, notebookId, outDir: absOut, count: exported.length, exported };
    } finally {
      await cdp.release();
    }
  });
}
