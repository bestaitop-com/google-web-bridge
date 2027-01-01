import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BridgeError, assertUploadFrame, validateUploadFiles } from "../lib/cdp.mjs";
import { setChooserFiles, withWorkerTask } from "../lib/worker-task.mjs";
import { BRIDGE_HOME, randomJitterMs, sleep, withBridgeLock } from "../lib/lock.mjs";
import { recordSurfaceAction, waitForSurfacePacing } from "../lib/state.mjs";

const DRIVE_MY_DRIVE = "https://drive.google.com/drive/my-drive";
const DRIVE_ORIGIN = new URL(DRIVE_MY_DRIVE).origin;

export function extractDriveId(urlOrId) {
  if (!urlOrId) return { id: null, kind: "unknown" };
  const s = String(urlOrId).trim();
  const folderM = s.match(/\/folders\/([A-Za-z0-9_-]{10,})/);
  if (folderM) return { id: folderM[1], kind: "folder" };
  const fileM = s.match(/\/file\/d\/([A-Za-z0-9_-]{10,})/);
  if (fileM) return { id: fileM[1], kind: "file" };
  const docM = s.match(/\/(?:document|spreadsheets|presentation)\/d\/([A-Za-z0-9_-]{10,})/);
  if (docM) return { id: docM[1], kind: "workspace_doc" };
  const idParam = s.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
  if (idParam) return { id: idParam[1], kind: "file" };
  if (/^[A-Za-z0-9_-]{15,}$/.test(s)) return { id: s, kind: "unknown" };
  return { id: null, kind: "unknown" };
}

export function resolveEffectiveDriveFolderPath({ folderPath, folderUrl } = {}) {
  if (folderPath !== undefined && folderPath !== null) {
    return String(folderPath).trim();
  }
  return folderUrl ? "" : "ai-collab";
}

export function resolveDriveUploadWaitBudget(timeoutMs = 180000, deadlineAtMs = null, nowMs = Date.now()) {
  const requested = Math.max(5000, Number(timeoutMs) || 180000);
  if (deadlineAtMs === null || deadlineAtMs === undefined || !Number.isFinite(Number(deadlineAtMs))) {
    return requested;
  }
  const remaining = Number(deadlineAtMs) - nowMs - 5000;
  return Math.max(0, Math.min(requested, remaining));
}

export function matchDriveUploadedItems(items = [], expectedNames = []) {
  return expectedNames
    .map((name) => {
      const exact = items.find((it) => it.name === name);
      const found = exact || items.find((it) => String(it.name || "").includes(name) || String(it.rawText || "").includes(name));
      return found ? { file: name, fileId: found.id, url: `https://drive.google.com/file/d/${found.id}/view` } : null;
    })
    .filter(Boolean);
}

async function waitForDriveItemsSettled(cdp, sessionId, timeoutMs = 8000) {
  await cdp
    .waitForCondition(
      sessionId,
      `(() => {
        if (document.querySelectorAll('[data-id][role="row"], [data-id][data-target="doc"]').length > 0) return true;
        const mainText = document.querySelector('[role="main"]')?.textContent || '';
        return /\\u5c06\\u6587\\u4ef6\\u62d6\\u653e\\u5230\\u6b64\\u5904|Drop files here|\\u6ca1\\u6709\\u4efb\\u4f55\\u5185\\u5bb9|No items|\\u6b64\\u6587\\u4ef6\\u5939\\u4e3a\\u7a7a|This folder is empty/i.test(mainText);
      })()`,
      { timeoutMs, pollMs: 350, label: "Google Drive items settled" }
    )
    .catch(() => {});
  await sleep(400);
}

async function waitForDriveReady(cdp, sessionId, timeoutMs = 35000) {
  await cdp.waitForCondition(
    sessionId,
    `(() => {
      const hasNew = [...document.querySelectorAll('button')].some(
        (b) => b.getBoundingClientRect().width > 0 && (/^(\\+?\\s*\\u65b0\\u5efa|New)$/i.test((b.textContent || '').trim()) || b.getAttribute('guidedhelpid') === 'new_menu_button')
      );
      const hasGrid = !!document.querySelector('[role="grid"], [role="main"]');
      return hasNew && hasGrid;
    })()`,
    { timeoutMs, pollMs: 500, label: "Google Drive Web UI ready" }
  );
  await sleep(randomJitterMs(450, 850));
}

async function waitForDriveFolderActive(cdp, sessionId, { folderId = null, folderName = null, timeoutMs = 30000 } = {}) {
  await cdp.waitForCondition(
    sessionId,
    `(() => {
      const href = location.href || '';
      const title = document.title || '';
      const targetId = ${JSON.stringify(folderId)};
      const targetName = ${JSON.stringify(folderName)};
      if (targetId && !href.includes(targetId)) return false;
      if (targetName) {
        if (!title.includes(targetName)) return false;
      } else if (targetId) {
        if (/^(\\u6211\\u7684\\u4e91\\u7aef\\u786c\\u76d8|My Drive)\\s*-/i.test(title)) return false;
      }
      const hasNew = [...document.querySelectorAll('button')].some(
        (b) => b.getBoundingClientRect().width > 0 && (/^(\\+?\\s*\\u65b0\\u5efa|New)$/i.test((b.textContent || '').trim()) || b.getAttribute('guidedhelpid') === 'new_menu_button')
      );
      const hasMain = !!document.querySelector('[role="grid"], [role="main"]');
      const hasContentOrEmpty =
        document.querySelectorAll('[data-id][role="row"], [data-id][data-target="doc"]').length > 0 ||
        /\\u5c06\\u6587\\u4ef6\\u62d6\\u653e\\u5230\\u6b64\\u5904|Drop files here/i.test(document.querySelector('[role="main"]')?.textContent || '') ||
        (targetName && [...document.querySelectorAll('[aria-label]')].some((e) => e.getAttribute('aria-label') === targetName && e.getBoundingClientRect().width > 0));
      return hasNew && hasMain && hasContentOrEmpty;
    })()`,
    { timeoutMs, pollMs: 400, label: `Google Drive folder active (${folderName || folderId || "root"})` }
  );
  // Extra settle time so Drive's internal SPA upload target switches from parent to active folder
  await sleep(randomJitterMs(900, 1400));
}

async function readDriveItems(cdp, sessionId, { scrollAll = false } = {}) {
  return cdp.evalJs(
    sessionId,
    `(async () => {
      const stripTypeSuffix = (s) => String(s || '')
        .replace(/\\s*\\u66f4\\u591a\\u4fe1\\u606f.*$/, '')
        .replace(/\\s*More info.*$/i, '')
        .replace(/More actions.*$/i, '')
        .replace(/\\s*\\u66f4\\u591a\\u64cd\\u4f5c.*$/, '')
        .replace(/\\s+(Folder|\\u6587\\u4ef6\\u5939|Google Docs|Google Sheets|Google Slides|Google \\u6587\\u6863|Google \\u8868\\u683c|Google \\u5e7b\\u706f\\u7247|Google \\u534f\\u4f5c\\u5e73\\u53f0|Microsoft Word|Microsoft Excel|Microsoft PowerPoint|Markdown|Plain Text|\\u7eaf\\u6587\\u672c|Compressed archive|\\u538b\\u7f29\\u5305|\\u6587\\u672c|\\u4ee3\\u7801|PDF|\\u56fe\\u50cf|\\u89c6\\u9891|\\u97f3\\u9891|ZIP)$/i, '')
        .trim();
      const collected = new Map();
      const grab = () => {
        const rows = [...document.querySelectorAll('[data-id][role="row"], [data-id][data-target="doc"]')];
        for (const el of rows) {
          const id = el.getAttribute('data-id');
          if (!id || collected.has(id)) continue;
          const rowAria = (el.getAttribute('aria-label') || '').trim();
          const nameSpan = (el.querySelector('[data-column-field="6"] [data-tooltip], [role="gridcell"] [data-tooltip]')?.textContent || '').trim();
          const nameEl = el.querySelector('[data-tooltip], [aria-label], .KL4NAf, [role="gridcell"]');
          const rawText = (el.textContent || '').trim().replace(/\\s+/g, ' ');
          const tip = nameEl?.getAttribute('data-tooltip') || '';
          const base = nameSpan || stripTypeSuffix(tip || rowAria || rawText);
          const isFolder = (/(\\u6587\\u4ef6\\u5939|\\bFolder\\b)/i.test(rowAria + ' ' + tip) ||
            !!el.querySelector('svg path[d*="M10 4H4"], [data-mime-type*="folder"]')) &&
            !/\\.[a-z0-9]{1,6}$/i.test(base);
          collected.set(id, { id, name: base.slice(0, 140), rawText: rawText.slice(0, 140), aria: rowAria.slice(0, 140), isFolder });
        }
      };
      grab();
      if (${JSON.stringify(Boolean(scrollAll))}) {
        const findScroller = () => {
          let cur = document.querySelector('[data-id][role="row"], [data-id][data-target="doc"]');
          while (cur && cur !== document.documentElement) {
            const st = getComputedStyle(cur);
            if ((st.overflowY === 'auto' || st.overflowY === 'scroll' || st.overflowY === 'overlay') &&
              cur.scrollHeight > cur.clientHeight + 20 &&
              cur.clientHeight > 200) {
              return cur;
            }
            cur = cur.parentElement;
          }
          return [...document.querySelectorAll('*')].filter((el) => {
            const st = getComputedStyle(el);
            return (st.overflowY === 'auto' || st.overflowY === 'scroll' || st.overflowY === 'overlay') &&
              el.scrollHeight > el.clientHeight + 20 &&
              el.clientHeight > 200 &&
              el.querySelector('[data-id][role="row"], [data-id][data-target="doc"]');
          }).sort((a, b) => b.scrollHeight - a.scrollHeight)[0] || null;
        };
        const scroller = findScroller();
        if (scroller) {
          let stable = 0;
          let lastSize = collected.size;
          let lastScrollHeight = scroller.scrollHeight;
          const stepPx = Math.max(400, Math.floor(scroller.clientHeight * 0.85));
          for (let i = 0; i < 60; i++) {
            const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 8;
            if (!atBottom) {
              scroller.scrollTop = Math.min(scroller.scrollHeight, scroller.scrollTop + stepPx);
              await new Promise((r) => setTimeout(r, 250));
              grab();
              if (collected.size !== lastSize || scroller.scrollHeight !== lastScrollHeight) {
                stable = 0;
                lastSize = collected.size;
                lastScrollHeight = scroller.scrollHeight;
              }
              continue;
            }
            // At bottom: Drive lazy-loads next page (~50 items) asynchronously (typically 1-2s over proxy)
            scroller.scrollTop = scroller.scrollHeight;
            await new Promise((r) => setTimeout(r, 750));
            grab();
            const grew = collected.size !== lastSize || scroller.scrollHeight !== lastScrollHeight;
            const hasLoader = !!scroller.querySelector('[role="progressbar"]');
            if (!grew && !hasLoader) {
              stable++;
              const needStable = collected.size >= 45 ? 4 : 2;
              if (stable >= needStable) break;
            } else {
              stable = 0;
              lastSize = collected.size;
              lastScrollHeight = scroller.scrollHeight;
            }
          }
          scroller.scrollTop = 0;
        }
      }
      return [...collected.values()];
    })()`,
    { timeoutMs: scrollAll ? 45000 : 15000 }
  );
}

async function openNewMenu(cdp, sessionId) {
  // Dismiss any stale dialog first so backdrop cannot intercept the click on '新建 / New'
  await cdp.evalJs(
    sessionId,
    `(() => {
      const cancelBtn = [...document.querySelectorAll('[role="dialog"] button, [aria-modal="true"] button')].find(
        (b) => b.getBoundingClientRect().width > 0 && /^(\\u53d6\\u6d88|Cancel)$/i.test((b.textContent || '').trim())
      );
      if (cancelBtn) cancelBtn.click();
    })()`
  ).catch(() => {});
  await sleep(250);

  const hasVisibleMenu = async () =>
    cdp.evalJs(
      sessionId,
      `[...document.querySelectorAll('[role="menuitem"], [role="option"]')].some((el) => el.getBoundingClientRect().width > 0 && /\\u65b0\\u5efa\\u6587\\u4ef6\\u5939|\\u4e0a\\u4f20\\u6587\\u4ef6|New folder|File upload/i.test((el.textContent || '').trim()))`
    );

  if (await hasVisibleMenu()) return;

  for (let attempt = 0; attempt < 6; attempt++) {
    const finder = `[...document.querySelectorAll('button[guidedhelpid="new_menu_button"]')].find((b) => b.getBoundingClientRect().width > 0) || [...document.querySelectorAll('button')].find((b) => b.getBoundingClientRect().width > 0 && /^(\\+?\\s*\\u65b0\\u5efa|New)$/i.test((b.textContent || '').trim()))`;
    if (attempt % 2 === 0) {
      const clicked = await cdp.clickElement(sessionId, finder);
      if (!clicked) throw new BridgeError("DRIVE_NEW_BTN_NOT_FOUND", "Could not click Google Drive '新建 / New' button");
    } else {
      await cdp.evalJs(sessionId, `(${finder})?.click()`).catch(() => {});
    }
    await sleep(1000);
    if (await hasVisibleMenu()) return;
  }
  throw new BridgeError("DRIVE_NEW_MENU_NOT_OPEN", "Clicked Google Drive '新建 / New' button but menu did not open");
}

async function ensureFolderPathOnDriveWeb(cdp, sessionId, folderPath, baseFolderUrl = null) {
  const startUrl = baseFolderUrl || DRIVE_MY_DRIVE;
  const curHref = await cdp.evalJs(sessionId, `location.href`).catch(() => "");
  if (!curHref.startsWith(startUrl.split("?")[0])) {
    await cdp.navigateTab(sessionId, startUrl);
    await waitForDriveReady(cdp, sessionId);
  }

  const segments = String(folderPath || "")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);

  let currentUrl = await cdp.evalJs(sessionId, `location.href`);
  let currentFolderId = extractDriveId(currentUrl).id;
  if (baseFolderUrl && currentFolderId) {
    await waitForDriveFolderActive(cdp, sessionId, { folderId: currentFolderId });
  }

  for (const seg of segments) {
    await waitForDriveItemsSettled(cdp, sessionId);
    let items = await readDriveItems(cdp, sessionId);
    let hit = items.find((it) => it.isFolder && it.name === seg)
      || items.find((it) => it.isFolder && (it.rawText.startsWith(seg) || it.aria.startsWith(seg)));
    if (!hit) {
      // Retry once after Drive's virtualized list finishes hydrating before creating a new folder.
      await sleep(1200);
      items = await readDriveItems(cdp, sessionId);
      hit = items.find((it) => it.isFolder && it.name === seg)
        || items.find((it) => it.isFolder && (it.rawText.startsWith(seg) || it.aria.startsWith(seg)));
    }

    if (!hit) {
      await openNewMenu(cdp, sessionId);
      const clickedNewFolder = await cdp.clickElement(
        sessionId,
        `[...document.querySelectorAll('[role="menuitem"], [role="option"]')].find((el) => el.getBoundingClientRect().width > 0 && /\\u65b0\\u5efa\\u6587\\u4ef6\\u5939|New folder/i.test((el.textContent || '').trim()))`
      );
      if (!clickedNewFolder) {
        throw new BridgeError("DRIVE_NEW_FOLDER_FAILED", `Could not click '新建文件夹 / New folder' menu item for ${seg}`);
      }
      await cdp.waitForCondition(
        sessionId,
        `(() => {
          const vis = (e) => e && e.getBoundingClientRect().width > 0;
          if (document.activeElement?.tagName === 'INPUT' && vis(document.activeElement)) return true;
          return [...document.querySelectorAll('[role="dialog"] input, [aria-modal="true"] input, input[aria-label]')].some(
            (i) => vis(i) && (i.closest('[role="dialog"], [aria-modal="true"]') || /\\u65b0\\u6587\\u4ef6\\u5939|New folder/i.test(i.getAttribute('aria-label') || ''))
          );
        })()`,
        { timeoutMs: 10000, pollMs: 200, label: "Drive new folder modal input" }
      );
      await sleep(250);

      // Fill modal input and click 创建 / Create (Drive has multiple hidden [role="dialog"] nodes; target visible one!)
      const filled = await cdp.evalJs(
        sessionId,
        `(async () => {
          const dlgs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')].filter((d) => d.getBoundingClientRect().width > 0);
          const dlg = dlgs.find((d) => d.querySelector('input')) || dlgs[dlgs.length - 1] || null;
          const inp = dlg?.querySelector('input:not([type="hidden"])')
            || [...document.querySelectorAll('input')].find((i) => i.getBoundingClientRect().width > 0 && /\\u65b0\\u6587\\u4ef6\\u5939|New folder/i.test(i.getAttribute('aria-label') || ''))
            || (document.activeElement?.tagName === 'INPUT' ? document.activeElement : null);
          if (!inp) return { ok: false, reason: 'folder dialog input not found' };
          inp.focus();
          inp.select();
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(inp, ${JSON.stringify(seg)});
          else inp.value = ${JSON.stringify(seg)};
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.dispatchEvent(new Event('change', { bubbles: true }));
          await new Promise((r) => setTimeout(r, 350));
          const root = dlg || inp.closest('[role="dialog"], [aria-modal="true"]') || document;
          const okBtn = [...root.querySelectorAll('button')].find(
            (b) => b.getBoundingClientRect().width > 0 && /^(\\u521b\\u5efa|Create)$/i.test((b.textContent || '').trim())
          );
          if (!okBtn) return { ok: false, reason: 'Create button not found' };
          okBtn.click();
          return { ok: true };
        })()`
      );
      if (!filled?.ok) {
        throw new BridgeError("DRIVE_MKDIR_FAILED", filled?.reason || `Failed to create Drive folder ${seg}`);
      }

      // Wait for newly created folder row to appear
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && !hit) {
        await sleep(800);
        const refreshed = await readDriveItems(cdp, sessionId);
        hit = refreshed.find((it) => it.isFolder && it.name === seg)
          || refreshed.find((it) => it.isFolder && (it.rawText.startsWith(seg) || it.aria.startsWith(seg)));
      }
      if (!hit) {
        throw new BridgeError("DRIVE_MKDIR_TIMEOUT", `Created folder '${seg}' did not appear in Drive list`);
      }
    }

    currentFolderId = hit.id;
    currentUrl = `https://drive.google.com/drive/folders/${currentFolderId}`;
    await cdp.navigateTab(sessionId, currentUrl);
    await waitForDriveFolderActive(cdp, sessionId, { folderId: currentFolderId, folderName: seg });
  }

  return { folderId: currentFolderId, folderUrl: currentUrl, folderName: segments[segments.length - 1] || null };
}

/**
 * Upload one or more local files into Google Drive Web via CDP Page.setInterceptFileChooserDialog
 * (zero OS file dialog popup, runs strictly inside the isolated ghost worker window).
 */
export async function uploadFilesToDriveWeb({
  files = [],
  folderPath = undefined,
  folderUrl = null,
  timeoutMs = 180000,
  deadlineAtMs = null,
}) {
  const absFiles = validateUploadFiles(files);
  const effectiveFolderPath = resolveEffectiveDriveFolderPath({ folderPath, folderUrl });

  const lockWaitMs = Math.max(5000, resolveDriveUploadWaitBudget(timeoutMs, deadlineAtMs) || 15000);
  return withBridgeLock(
    "chrome-bridge",
    { surface: "gdrive-web", action: "upload" },
    async () => {
      await waitForSurfacePacing("gdrive-web", 1500);
      return withWorkerTask("gdrive-web", async (cdp, openTab) => {
        const startUrl = folderUrl || DRIVE_MY_DRIVE;
        const { sessionId } = await openTab(startUrl, { tabKey: "gdrive-web:drive" });
        await waitForDriveReady(cdp, sessionId);
        await cdp.assertNoRecaptchaOrBlock(sessionId);

        const dest = effectiveFolderPath
          ? await ensureFolderPathOnDriveWeb(cdp, sessionId, effectiveFolderPath, folderUrl)
          : { folderId: extractDriveId(startUrl).id, folderUrl: startUrl, folderName: null };

        if (dest.folderId) {
          await waitForDriveFolderActive(cdp, sessionId, {
            folderId: dest.folderId,
            folderName: dest.folderName,
          });
        }

        // Close any stale finished upload tray before triggering a new upload so prior "已完成 N 项上传" cannot confuse completion polling
        await cdp.evalJs(
          sessionId,
          `(() => {
            const vis = (e) => e && e.getBoundingClientRect().width > 0;
            for (const d of document.querySelectorAll('[role="dialog"], [role="region"]')) {
              if (!vis(d)) continue;
              const txt = (d.innerText || '').trim();
              if (!/\\u5df2\\u5b8c\\u6210\\s*\\d+\\s*\\u9879\\u4e0a\\u4f20|\\d+\\s+uploads?\\s+complete/i.test(txt)) continue;
              const closeBtn = [...d.querySelectorAll('button')].find((b) => vis(b) && /\\u5173\\u95ed|Close/i.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
              closeBtn?.click();
            }
          })()`
        ).catch(() => {});

        // Intercept OS file chooser completely via CDP so zero Windows file dialog ever pops up!
        // Retry once on DRIVE_CHOOSER_TIMEOUT (background collapsed tabs can drop menu focus on first click).
        await cdp.call("Page.enable", {}, sessionId);
        await cdp.call("DOM.enable", {}, sessionId);
        for (let chooserAttempt = 0; chooserAttempt < 2; chooserAttempt++) {
          const remainingForChooser = resolveDriveUploadWaitBudget(timeoutMs, deadlineAtMs);
          if (deadlineAtMs && remainingForChooser < 3000) {
            throw new BridgeError("DRIVE_UPLOAD_TIMEOUT", "Sync wait budget exhausted before opening Drive file chooser", {
              folderId: dest.folderId,
              folderUrl: dest.folderUrl,
              folderPath: effectiveFolderPath,
              expectedNames: absFiles.map((f) => path.basename(f)),
              uploaded: [],
              remaining: absFiles.map((f) => path.basename(f)),
            });
          }
          const chooserTimeoutMs = deadlineAtMs
            ? Math.min(chooserAttempt === 0 ? 15000 : 20000, Math.max(3000, remainingForChooser))
            : chooserAttempt === 0
              ? 15000
              : 20000;

          const frameId = await assertUploadFrame(cdp, sessionId, DRIVE_ORIGIN);
          await cdp.call("Page.setInterceptFileChooserDialog", { enabled: true }, sessionId);

          let chooserResolve;
          let chooserTimer = null;
          const chooserPromise = new Promise((resolve, reject) => {
            chooserTimer = setTimeout(
              () => reject(new BridgeError("DRIVE_CHOOSER_TIMEOUT", "File chooser event did not fire")),
              chooserTimeoutMs
            );
            chooserResolve = (params) => {
              clearTimeout(chooserTimer);
              chooserTimer = null;
              resolve(params);
            };
          });
          // Prevent UnhandledPromiseRejection crashing MCP server if openNewMenu/click throws before await
          chooserPromise.catch(() => {});
          const offChooser = cdp.on("Page.fileChooserOpened", (params, sid) => {
            if (sid === sessionId) chooserResolve(params);
          });

          try {
            await openNewMenu(cdp, sessionId);
            const clickedUpload = await cdp.clickElement(
              sessionId,
              `[...document.querySelectorAll('[role="menuitem"], [role="option"]')].find((el) => el.getBoundingClientRect().width > 0 && /\\u4e0a\\u4f20\\u6587\\u4ef6(?!\\u5939)|File upload/i.test((el.textContent || '').trim()))`
            );
            if (!clickedUpload) {
              throw new BridgeError("DRIVE_UPLOAD_MENU_FAILED", "Could not click '上传文件 / File upload' menu item");
            }

            const chooser = await chooserPromise;
            await setChooserFiles(cdp, sessionId, {
              expectedOrigin: DRIVE_ORIGIN,
              frameId,
              chooser,
              files: absFiles,
            });
            break;
          } catch (err) {
            if (err?.code === "DRIVE_CHOOSER_TIMEOUT" && chooserAttempt === 0) {
              await cdp.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sessionId).catch(() => {});
              await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sessionId).catch(() => {});
              await sleep(500);
              continue;
            }
            throw err;
          } finally {
            if (chooserTimer) clearTimeout(chooserTimer);
            offChooser();
            await cdp.call("Page.setInterceptFileChooserDialog", { enabled: false }, sessionId).catch(() => {});
          }
        }

        // If Drive asks "替换现有文件 / Replace existing file", click Keep/Replace automatically (prefer Replace so folder stays clean)
        const expectedNames = absFiles.map((f) => path.basename(f));
        const waitBudgetMs = resolveDriveUploadWaitBudget(timeoutMs, deadlineAtMs);
        const uploadStartedAt = Date.now();
        const deadline = uploadStartedAt + waitBudgetMs;
        let matchedItems = [];
        let reloadedAfterTrayDone = false;
        let lastScrollScanAt = 0;

        while (Date.now() < deadline) {
          await sleep(1200);
          await cdp.evalJs(
            sessionId,
            `(() => {
              const vis = (e) => e && e.getBoundingClientRect().width > 0;
              const dlgs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')].filter(vis);
              const dlg = dlgs.find((d) => /\\u4e0a\\u4f20\\u9009\\u9879|\\u66ff\\u6362\\u5df2\\u6709\\u6587\\u4ef6|Upload options|Replace existing/i.test(d.innerText || ''));
              if (!dlg) return;
              const replaceRadio = [...dlg.querySelectorAll('[role="radio"], input[type="radio"], label')].find((el) =>
                vis(el) && /\\u66ff\\u6362|Replace/i.test((el.innerText || el.getAttribute('aria-label') || '').trim())
              );
              replaceRadio?.click();
              const uploadBtn = [...dlg.querySelectorAll('button')].find((b) =>
                vis(b) && /^(\\u4e0a\\u4f20|Upload)$/i.test((b.innerText || b.textContent || '').trim())
              );
              uploadBtn?.click();
            })()`
          ).catch(() => {});

          const trayState = await cdp.evalJs(
            sessionId,
            `(() => {
              const vis = (e) => e && e.getBoundingClientRect().width > 0;
              const trays = [...document.querySelectorAll('[role="dialog"], [role="region"], [aria-live]')]
                .filter((e) => vis(e) && !e.closest('nav, [role="navigation"]'))
                .map((e) => (e.innerText || '').trim())
                .filter((t) => /\\u4e0a\\u4f20|upload|keep as separate|\\u4fdd\\u5b58\\u4e3a\\u5355\\u72ec/i.test(t));
              const joined = trays.join('\\n');
              const isUploading = /\\u6b63\\u5728\\u4e0a\\u4f20|\\u6b63\\u5728\\u5f00\\u59cb\\u4e0a\\u4f20|Uploading\\s+\\d+|Starting\\s+upload/i.test(joined);
              const hasDone = /\\u5df2\\u5b8c\\u6210\\s*\\d+\\s*\\u9879\\u4e0a\\u4f20|\\d+\\s+uploads?\\s+complete|\\u4fdd\\u5b58\\u4e3a\\u5355\\u72ec\\u6587\\u4ef6|Keep as separate file/i.test(joined);
              return { isUploading, hasDone };
            })()`
          ).catch(() => ({ isUploading: false, hasDone: false }));

          const items = await readDriveItems(cdp, sessionId, { scrollAll: false });
          matchedItems = matchDriveUploadedItems(items, expectedNames);

          // For >50-item virtualized folders, once the upload tray is no longer actively uploading,
          // scroll-scan the Drive list to verify items beyond the first 50 rows without prematurely reloading.
          if (matchedItems.length < expectedNames.length && !trayState?.isUploading) {
            const nowMs = Date.now();
            if (trayState?.hasDone || nowMs - lastScrollScanAt >= 6000) {
              lastScrollScanAt = nowMs;
              const allItems = await readDriveItems(cdp, sessionId, { scrollAll: true });
              matchedItems = matchDriveUploadedItems(allItems, expectedNames);
            }
          }

          // Only reload AT MOST ONCE if Drive reported upload complete in the tray and scroll-scan still missed an item (e.g. stale grid cache)
          if (matchedItems.length < expectedNames.length && !trayState?.isUploading && trayState?.hasDone && !reloadedAfterTrayDone) {
            reloadedAfterTrayDone = true;
            await cdp.navigateTab(sessionId, dest.folderUrl);
            if (dest.folderId) {
              await waitForDriveFolderActive(cdp, sessionId, { folderId: dest.folderId, folderName: dest.folderName });
            } else {
              await waitForDriveReady(cdp, sessionId);
            }
            const refreshed = await readDriveItems(cdp, sessionId, { scrollAll: true });
            matchedItems = matchDriveUploadedItems(refreshed, expectedNames);
          }

          // Only finish once every uploaded file has a real committed [data-id] row in the Drive folder grid
          if (matchedItems.length === expectedNames.length) {
            await sleep(1000);
            break;
          }
        }
        if (matchedItems.length < expectedNames.length) {
          const matchedSet = new Set(matchedItems.map((m) => m.file));
          const remaining = expectedNames.filter((n) => !matchedSet.has(n));
          throw new BridgeError("DRIVE_UPLOAD_INCOMPLETE", `Uploaded ${matchedItems.length}/${expectedNames.length} file(s) before timeout (${Math.round(waitBudgetMs)}ms)`, {
            folderId: dest.folderId,
            folderUrl: dest.folderUrl,
            folderPath: effectiveFolderPath,
            expectedNames,
            uploaded: matchedItems,
            matchedItems,
            remaining,
          });
        }

        await recordSurfaceAction("gdrive-web");
        return {
          ok: true,
          channel: "drive-web",
          folderPath: effectiveFolderPath,
          folderId: dest.folderId,
          folderUrl: dest.folderUrl,
          requestedFiles: expectedNames,
          uploaded: matchedItems,
        };
      });
    },
    { waitTimeoutMs: lockWaitMs }
  );
}

/**
 * List files and subfolders inside a Google Drive folder (by URL/ID or folderPath under My Drive).
 */
export async function listDriveFolderWeb({ folderUrl = null, folderPath = null } = {}) {
  return withBridgeLock("chrome-bridge", { surface: "gdrive-web", action: "list" }, async () => {
    return withWorkerTask("gdrive-web", async (cdp, openTab) => {
      const startUrl = folderUrl || DRIVE_MY_DRIVE;
      const { sessionId } = await openTab(startUrl, { tabKey: "gdrive-web:drive" });
      await waitForDriveReady(cdp, sessionId);
      await cdp.assertNoRecaptchaOrBlock(sessionId);

      let curUrl = await cdp.evalJs(sessionId, `location.href`);
      let curId = extractDriveId(curUrl).id;
      if (folderUrl && curId) {
        await waitForDriveFolderActive(cdp, sessionId, { folderId: curId });
      }
      if (folderPath) {
        const segments = String(folderPath).split("/").map((s) => s.trim()).filter(Boolean);
        for (const seg of segments) {
          const items = await readDriveItems(cdp, sessionId, { scrollAll: true });
          const hit = items.find((it) => it.isFolder && it.name === seg)
            || items.find((it) => it.isFolder && (it.rawText.startsWith(seg) || it.aria.startsWith(seg)));
          if (!hit) {
            return { ok: false, error: `Folder '${seg}' not found along '${folderPath}'`, folderUrl: curUrl, items };
          }
          curId = hit.id;
          curUrl = `https://drive.google.com/drive/folders/${curId}`;
          await cdp.navigateTab(sessionId, curUrl);
          await waitForDriveFolderActive(cdp, sessionId, { folderId: curId, folderName: seg });
        }
      }

      const items = await readDriveItems(cdp, sessionId, { scrollAll: true });
      return {
        ok: true,
        channel: "drive-web",
        folderId: curId,
        folderUrl: curUrl,
        count: items.length,
        items: items.map((it) => ({
          id: it.id,
          name: it.name,
          isFolder: it.isFolder,
          url: it.isFolder
            ? `https://drive.google.com/drive/folders/${it.id}`
            : `https://drive.google.com/file/d/${it.id}/view`,
        })),
      };
    });
  });
}

/**
 * Pull a file (by Drive file URL/ID, or by filename inside a Drive folder URL/path) back to local disk
 * using per-tab CDP Page.setDownloadBehavior (works cleanly through Chrome's authenticated proxy).
 */
export async function pullFromDriveWeb({
  driveUrlOrId,
  fileName = null,
  outDir = null,
  timeoutMs = 180000,
}) {
  if (!driveUrlOrId) {
    throw new BridgeError("INVALID_ARGUMENT", "driveUrlOrId (file/folder URL or ID) is required");
  }
  const destDir = path.resolve(outDir || path.join(BRIDGE_HOME, "pulls", `drive-${Date.now()}`));
  await fsp.mkdir(destDir, { recursive: true });

  return withBridgeLock("chrome-bridge", { surface: "gdrive-web", action: "pull" }, async () => {
    return withWorkerTask("gdrive-web", async (cdp, openTab) => {
      const parsed = extractDriveId(driveUrlOrId);
      if (!parsed.id) {
        throw new BridgeError("INVALID_DRIVE_ID", `Could not parse Google Drive ID from: ${driveUrlOrId}`);
      }

      let targetFileId = parsed.id;
      let targetKind = parsed.kind;
      const { sessionId } = await openTab(
        targetKind === "folder" ? `https://drive.google.com/drive/folders/${parsed.id}` : DRIVE_MY_DRIVE,
        { tabKey: "gdrive-web:drive" }
      );

      // If caller passed a folder URL + specific fileName, resolve the fileId inside that folder first
      if (targetKind === "folder" && fileName) {
        await waitForDriveReady(cdp, sessionId);
        const items = await readDriveItems(cdp, sessionId, { scrollAll: true });
        const match = items.find((it) => it.name === fileName || it.name.includes(fileName) || it.rawText.includes(fileName));
        if (!match) {
          throw new BridgeError("DRIVE_FILE_NOT_FOUND", `File '${fileName}' not found inside Drive folder ${parsed.id}`, {
            available: items.map((i) => i.name),
          });
        }
        targetFileId = match.id;
        targetKind = match.isFolder ? "folder" : "file";
      }

      if (targetKind === "folder") {
        // Trigger Google Drive's built-in "Download folder as .zip" via the folder header menu
        await waitForDriveReady(cdp, sessionId);
        const dl = await cdp.capturePageDownload(
          sessionId,
          destDir,
          async () => {
            const clickedHeader = await cdp.clickElement(
              sessionId,
              `document.querySelector('[data-target="folderMenu"], button[aria-label*="\\u64cd\\u4f5c"], button[aria-label*="actions" i]') || [...document.querySelectorAll('button')].find((b) => b.getBoundingClientRect().top < 160 && b.getBoundingClientRect().width > 0 && /\\u4e0b\\u8f7d|Download/i.test(b.getAttribute('aria-label') || b.textContent || ''))`
            );
            if (!clickedHeader) {
              throw new BridgeError("DRIVE_FOLDER_MENU_FAILED", "Could not locate Drive folder action menu for zip download; pass a specific fileName or file URL instead.");
            }
            await sleep(600);
            const clickedDl = await cdp.clickElement(
              sessionId,
              `[...document.querySelectorAll('[role="menuitem"]')].find((el) => el.getBoundingClientRect().width > 0 && /\\u4e0b\\u8f7d|Download/i.test((el.textContent || '').trim()))`
            );
            if (!clickedDl) {
              throw new BridgeError("DRIVE_FOLDER_DL_FAILED", "Could not click '下载 / Download' in Drive folder menu");
            }
          },
          { timeoutMs }
        );
        return { ok: true, channel: "drive-web", kind: "folder-zip", fileId: targetFileId, ...dl };
      }

      // Direct authenticated download URL (handles both regular files and Google's large-file virus-scan prompt)
      const directUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(targetFileId)}&export=download&confirm=t`;
      const dl = await cdp.capturePageDownload(
        sessionId,
        destDir,
        async () => {
          await cdp.navigateTab(sessionId, directUrl);
          await sleep(2500);
          // Click "Download anyway / 仍然下载" if Google shows a confirmation form
          await cdp.evalJs(
            sessionId,
            `(() => {
              const btn = document.querySelector('#uc-download-link, input[type="submit"], button[type="submit"]');
              if (btn && /\\u4ecd\\u7136\\u4e0b\\u8f7d|Download anyway/i.test((btn.value || btn.textContent || '').trim())) {
                btn.click();
              }
            })()`
          ).catch(() => {});
        },
        { timeoutMs }
      );
      return { ok: true, channel: "drive-web", kind: "file", fileId: targetFileId, ...dl };
    });
  });
}
