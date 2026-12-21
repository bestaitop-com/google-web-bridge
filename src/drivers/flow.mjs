import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BridgeError, CdpClient } from "../lib/cdp.mjs";
import { randomJitterMs, sleep, withBridgeLock } from "../lib/lock.mjs";
import { runStandeeCutout } from "../lib/media.mjs";
import { resolveInsideDir, sanitizeFileStem } from "../lib/safe-path.mjs";
import { getSession, recordSurfaceAction, upsertSession, waitForSurfacePacing } from "../lib/state.mjs";

const FLOW_HOME = "https://flow.google.com/";

const TRIGGER_BTN_SEL = 'button.settings-trigger-button, button[aria-label="设置触发器"]';
const DOWNLOAD_BTN_SEL = 'button[aria-label="下载媒体内容"], button[aria-label*="Download" i]';
const IMG_TILE_SEL = 'img[alt="显示用户图片的图块"], img[alt*="user image" i], img[src*="/asb/"]';

export const FLOW_QUICK_TOOLS = {
  remove_background: { labelRe: "Remove Background|移除背景", kind: "image", defaultCredits: 0 },
  edit_image: { labelRe: "编辑图片|Edit Image", kind: "image", defaultCredits: 0 },
  stylize: { labelRe: "风格化|Stylize", kind: "image", defaultCredits: 0 },
  relight: { labelRe: "Relight|重新打光", kind: "image", defaultCredits: 0 },
  remove_object: { labelRe: "Remove Object|移除对象", kind: "image", defaultCredits: 0 },
  swap_subject: { labelRe: "Swap Subject|替换主体", kind: "image", defaultCredits: 0 },
  create_poster: { labelRe: "Create Poster|制作海报", kind: "image", defaultCredits: 0 },
  create_character: { labelRe: "Create Character|创建角色", kind: "image", defaultCredits: 0 },
  animate_image: { labelRe: "Animate Image|图片转视频", kind: "video", defaultCredits: 20 },
  extend_video: { labelRe: "Extend Video|延长视频", kind: "video", defaultCredits: 20 },
  edit_video: { labelRe: "Edit Video|编辑视频", kind: "video", defaultCredits: 20 },
};

function normalizeFlowProjectUrl(url) {
  if (!url) return null;
  const m = String(url).match(/^(https:\/\/flow\.google\.com\/project\/[^/?#]+)/i);
  return m ? m[1] : url;
}

async function attachOrOpenFlow(cdp, { projectUrl = null, sessionKey = null, wantProjectView = true } = {}) {
  const saved = sessionKey ? await getSession(sessionKey) : null;
  let requested = projectUrl || saved?.url || null;
  if (!requested) {
    // Passively inherit an open Flow project URL so the user's main window tab stays untouched
    const pages = await cdp.listPages();
    const openFlow =
      pages.find((p) => p.url.includes("flow.google.com/project/")) ||
      pages.find((p) => p.url.includes("flow.google.com"));
    if (openFlow) requested = openFlow.url;
  }
  let openUrl = requested || FLOW_HOME;
  if (wantProjectView && /\/edit\//.test(openUrl)) {
    openUrl = normalizeFlowProjectUrl(openUrl) || openUrl;
  }

  const reusePrefix = requested ? normalizeFlowProjectUrl(requested) || requested.split("?")[0] : null;
  const { targetId, sessionId } = await cdp.openWorkerTab(openUrl, { reuseIfUrlStartsWith: reusePrefix });

  const expectsProject = Boolean(/\/project\//.test(openUrl));
  await cdp.waitForCondition(
    sessionId,
    expectsProject
      ? `!!(document.querySelector('${TRIGGER_BTN_SEL}') || document.querySelector('${DOWNLOAD_BTN_SEL}'))`
      : `!!(document.querySelector('${TRIGGER_BTN_SEL}') || document.querySelector('${DOWNLOAD_BTN_SEL}') || document.querySelector('a[href*="/project/"]') || document.querySelector('.home-tab-pill, .quick-action-card'))`,
    { timeoutMs: 45000, pollMs: 600, label: "Google Flow UI ready" }
  );

  // If we landed on Flow home (which defaults to Quick Flow tab), switch to Projects tab if needed
  if (wantProjectView) {
    const curUrl = await cdp.evalJs(sessionId, `location.href`);
    if (!/\/project\//.test(curUrl)) {
      let firstProj = await cdp.evalJs(sessionId, `document.querySelector('a[href*="/project/"]')?.href || null`);
      if (!firstProj) {
        await cdp.evalJs(
          sessionId,
          `(async () => {
            const projTab = [...document.querySelectorAll('button.home-tab-pill, button, [role="tab"]')].find(
              (b) => /项目|Projects/i.test((b.innerText || '').trim())
            );
            projTab?.click();
          })()`
        );
        await cdp
          .waitForCondition(sessionId, `!!document.querySelector('a[href*="/project/"]')`, { timeoutMs: 10000, pollMs: 400 })
          .catch(() => {});
        firstProj = await cdp.evalJs(sessionId, `document.querySelector('a[href*="/project/"]')?.href || null`);
      }
      if (firstProj) {
        await cdp.navigateTab(sessionId, firstProj);
        await cdp.waitForCondition(sessionId, `!!document.querySelector('${TRIGGER_BTN_SEL}')`, {
          timeoutMs: 45000,
          pollMs: 600,
          label: "Flow project view",
        });
      }
    }
  }

  await sleep(randomJitterMs(400, 900));
  await cdp.assertNoRecaptchaOrBlock(sessionId);
  return { targetId, sessionId };
}

async function ensureFlowAgentOff(cdp, sessionId) {
  await cdp.evalJs(
    sessionId,
    `(async () => {
      const ag = document.querySelector('button[aria-label="Flow 智能体"], button[aria-label*="Flow Agent" i]');
      if (!ag) return;
      const txt = (ag.innerText || '').trim();
      const pressed = ag.getAttribute('aria-pressed') === 'true' || (txt && !txt.includes('spark_off'));
      if (pressed && !txt.includes('spark_off')) {
        ag.click();
        await new Promise((r) => setTimeout(r, 350));
      }
    })()`
  );
}

export async function inspectFlow({ projectUrl = null, sessionKey = null } = {}) {
  return withBridgeLock("chrome-bridge", { surface: "flow", action: "inspect" }, async () => {
    const cdp = await CdpClient.acquire();
    try {
      const { sessionId } = await attachOrOpenFlow(cdp, { projectUrl, sessionKey, wantProjectView: false });
      const info = await cdp.evalJs(
        sessionId,
        `(async () => {
          const trigger = document.querySelector('${TRIGGER_BTN_SEL}');
          const imgs = [...document.querySelectorAll('${IMG_TILE_SEL}')].map((img) => ({
            src: img.src,
            fullResUrl: img.src.replace(/=[^=]+$/, '=s0'),
            w: img.naturalWidth,
            h: img.naturalHeight
          }));
          const vids = [...document.querySelectorAll('video')].map((v) => ({
            src: v.currentSrc || v.src || '',
            poster: v.poster || ''
          }));
          // Read account credits safely if account details button is present
          let creditsText = null;
          const acctBtn = document.querySelector('button[aria-label="账号详情"], button[aria-label*="Account details" i]');
          if (acctBtn) {
            acctBtn.click();
            await new Promise((r) => setTimeout(r, 350));
            const m = (document.body.innerText || '').match(/([\\d,]+)\\s*(?:个\\s*Google\\s*Flow\\s*点数|AI\\s*credits|Flow\\s*credits|点数)/i);
            if (m) creditsText = m[0];
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          }
          // Check segmented object chips if currently in /edit/ view
          const objectChips = /\\/edit\\//.test(location.href)
            ? [...document.querySelectorAll('button')].filter((b) => {
                const a = b.getAttribute('aria-label') || '';
                return a && !/返回|信息|收藏|分享|回收站|下载|完成|选择|剪裁|保存|举报|重复|展开|Google/.test(a);
              }).map((b) => b.getAttribute('aria-label'))
            : [];

          return {
            url: location.href,
            projectUrl: (location.href.match(/^(https:\\/\\/flow\\.google\\.com\\/project\\/[^/?#]+)/i) || [])[1] || null,
            title: document.title,
            settingsSummary: trigger ? (trigger.innerText || '').trim().replace(/\\s+/g, ' ') : null,
            creditsText,
            imageTileCount: imgs.length,
            recentImages: imgs.slice(0, 6),
            videoCount: vids.length,
            recentVideos: vids.slice(0, 4),
            objectChips
          };
        })()`
      );

      if (sessionKey && info?.projectUrl) {
        await upsertSession(sessionKey, { surface: "flow", url: info.projectUrl, title: info.title });
      }
      return { ok: true, ...info };
    } finally {
      await cdp.release();
    }
  });
}

async function dismissWalkthroughAndEnsureDirectMode(cdp, sessionId, { kind = "image", videoMode = "ingredients" } = {}) {
  const cmd = kind === "video" ? (videoMode === "frames" ? "/animate" : "/video") : "/image";
  await cdp.evalJs(
    sessionId,
    `(async () => {
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      // Dismiss Dec 2026 onboarding walkthrough overlay if blocking clicks
      const skipBtn = [...document.querySelectorAll('.walkthrough-dialog button, button.walkthrough-action-button')].find(
        (b) => vis(b) && /跳过|Skip/i.test((b.innerText || '').trim())
      );
      if (skipBtn) {
        skipBtn.click();
        await new Promise((r) => setTimeout(r, 450));
      }
      const trig = document.querySelector('${TRIGGER_BTN_SEL}');
      const curTrigTxt = trig && vis(trig) ? (trig.innerText || '') : '';
      const alreadyVideo = /Omni|Veo|秒|sec/i.test(curTrigTxt);
      const alreadyImage = /Nano Banana|1K|2K/i.test(curTrigTxt);
      if (trig && vis(trig)) {
        if ((${JSON.stringify(kind)} === 'video' && alreadyVideo) || (${JSON.stringify(kind)} === 'image' && alreadyImage)) {
          return { ok: true, mode: 'already-direct' };
        }
      }
      // Switch via slash command (/image, /video, /animate) in Flow's Agent-default prompt box
      const pm = document.querySelector('flow-base-prompt-box .ProseMirror, .ProseMirror');
      if (!pm) return { ok: false, reason: 'no ProseMirror box' };
      const rmCmd = document.querySelector('button[aria-label="移除命令"], button[aria-label*="Remove command" i]');
      if (rmCmd && vis(rmCmd)) {
        rmCmd.click();
        await new Promise((r) => setTimeout(r, 300));
      }
      const clr = document.querySelector('button[aria-label="清除提示"], button[aria-label*="Clear prompt" i]');
      if (clr && vis(clr)) {
        clr.click();
        await new Promise((r) => setTimeout(r, 250));
      }
      pm.focus();
      document.execCommand('selectAll', false);
      document.execCommand('insertText', false, '/');
      await new Promise((r) => setTimeout(r, 550));
      const item = [...document.querySelectorAll('[role="menuitem"], [role="option"], .cdk-overlay-pane button, .cdk-overlay-pane li')].find(
        (el) => vis(el) && (el.innerText || '').includes(${JSON.stringify(cmd)})
      );
      if (!item) {
        document.execCommand('selectAll', false);
        document.execCommand('delete', false);
        return { ok: false, reason: 'slash command not found: ' + ${JSON.stringify(cmd)} };
      }
      item.click();
      await new Promise((r) => setTimeout(r, 700));
      return { ok: true, mode: 'slash', cmd: ${JSON.stringify(cmd)} };
    })()`
  );
}

async function configureFlowSettings(cdp, sessionId, opts) {
  await dismissWalkthroughAndEnsureDirectMode(cdp, sessionId, { kind: opts.kind, videoMode: opts.videoMode });
  const alreadyOpen = await cdp.evalJs(
    sessionId,
    `[...document.querySelectorAll('button[role="radio"]')].some((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; })`
  );
  if (!alreadyOpen) {
    const opened = await cdp.evalJs(
      sessionId,
      `(() => {
        const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const btn = [...document.querySelectorAll('${TRIGGER_BTN_SEL}')].find(vis);
        if (!btn) return false;
        btn.click();
        return true;
      })()`
    );
    if (!opened) {
      return { ok: false, reason: "Flow settings trigger button not found" };
    }
    await sleep(550);
  }

  const res = await cdp.evalJs(
    sessionId,
    `(async () => {
      const opts = ${JSON.stringify(opts)};
      const vis = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const clickRadio = async (re) => {
        // Strictly match radio/tab controls inside the popover; never match the trigger button itself!
        const el = [...document.querySelectorAll('button[role="radio"], [role="radio"]')].find(
          (b) => vis(b) && !/设置触发器|Settings/i.test(b.getAttribute('aria-label') || '') && re.test((b.innerText || '').trim())
        );
        if (el) {
          const already = el.getAttribute('aria-checked') === 'true' || el.getAttribute('data-state') === 'checked' || el.getAttribute('data-state') === 'on';
          if (!already) {
            el.click();
            await new Promise((r) => setTimeout(r, 350));
          }
          return (el.innerText || '').trim().replace(/\\s+/g, ' ');
        }
        return null;
      };

      const applied = {};
      if (opts.kind === 'video') {
        applied.kind = await clickRadio(/视频|Video/i);
        if (opts.videoMode === 'frames') applied.videoMode = await clickRadio(/帧|Frames/i);
        else if (opts.videoMode === 'ingredients') applied.videoMode = await clickRadio(/素材|Ingredients/i);

        if (opts.aspect) {
          const asp = opts.aspect;
          const el = [...document.querySelectorAll('button[role="radio"], [role="tab"], button')].find(
            (b) => vis(b) && (b.innerText || '').includes(asp)
          );
          if (el) {
            el.click();
            await new Promise((r) => setTimeout(r, 320));
            applied.aspect = (el.innerText || '').trim();
          }
        }
        if (opts.model) {
          const mBtn = [...document.querySelectorAll('button')].find((b) => vis(b) && /选择模型系列|Select model/i.test(b.getAttribute('aria-label') || ''));
          if (mBtn && !(mBtn.innerText || '').toLowerCase().includes(opts.model.toLowerCase())) {
            mBtn.click();
            await new Promise((r) => setTimeout(r, 350));
            const opt = [...document.querySelectorAll('[role="menuitem"], [role="option"], button')].find(
              (b) => vis(b) && (b.innerText || '').toLowerCase().includes(opts.model.toLowerCase())
            );
            if (opt) {
              opt.click();
              await new Promise((r) => setTimeout(r, 350));
              applied.model = (opt.innerText || '').trim();
            } else {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            }
          } else if (mBtn) {
            applied.model = (mBtn.innerText || '').trim();
          }
        }
        if (opts.resolution) {
          applied.resolution = await clickRadio(new RegExp('^' + opts.resolution + '\\\\b', 'i'));
        }
        if (opts.durationSec) {
          const durInput = document.querySelector('input[aria-label="时长"], input[aria-label*="Duration" i]');
          if (durInput) {
            const minV = Number(durInput.min);
            const maxV = Number(durInput.max);
            const curV = Number(durInput.value);
            const durTextMatch = (document.querySelector('.cdk-overlay-pane')?.innerText || '').match(/时长\\s*(\\d+)\\s*秒|Duration\\s*(\\d+)\\s*s/i);
            const shownSec = durTextMatch ? Number(durTextMatch[1] || durTextMatch[2]) : null;
            const offset = (shownSec !== null && Number.isFinite(curV)) ? (shownSec - curV) : (minV === 0 ? 3 : 0);
            let targetVal = Number(opts.durationSec) - offset;
            if (Number.isFinite(minV)) targetVal = Math.max(minV, targetVal);
            if (Number.isFinite(maxV)) targetVal = Math.min(maxV, targetVal);
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(durInput, String(targetVal));
            else durInput.value = String(targetVal);
            durInput.dispatchEvent(new Event('input', { bubbles: true }));
            durInput.dispatchEvent(new Event('change', { bubbles: true }));
            await new Promise((r) => setTimeout(r, 300));
            applied.durationSec = opts.durationSec;
            applied.durationSliderVal = durInput.value;
          }
        }
      } else {
        applied.kind = await clickRadio(/图片|Image/i);
        if (opts.aspect) {
          const aspBtn = [...document.querySelectorAll('button')].find((b) => vis(b) && /^(?:宽高比|Aspect ratio)/i.test(b.getAttribute('aria-label') || ''));
          if (aspBtn && !(aspBtn.innerText || '').includes(opts.aspect)) {
            aspBtn.click();
            await new Promise((r) => setTimeout(r, 320));
            const opt = [...document.querySelectorAll('[role="menuitem"], [role="option"], button')].find(
              (b) => vis(b) && (b.innerText || '').includes(opts.aspect)
            );
            if (opt) { opt.click(); await new Promise((r) => setTimeout(r, 250)); applied.aspect = opts.aspect; }
          } else if (aspBtn) {
            applied.aspect = opts.aspect;
          }
        }
        if (opts.resolution) {
          applied.resolution = await clickRadio(new RegExp('^' + opts.resolution + '$', 'i'));
        }
        if (opts.thinking) {
          const map = { low: /^低$|^Low$/i, medium: /^中$|^Medium$/i, high: /^高$|^High$/i };
          const re = map[opts.thinking.toLowerCase()];
          if (re) applied.thinking = await clickRadio(re);
        }
      }

      if (opts.count) {
        applied.count = await clickRadio(new RegExp('^x' + opts.count + '$', 'i'));
      }

      await new Promise((r) => setTimeout(r, 300));
      const bodyTxt = document.body.innerText || '';
      const qMatch = bodyTxt.match(/生成将消耗\\s*(\\d+)\\s*个点数|costs?\\s*(\\d+)\\s*credits?/i);
      const quotedCredits = qMatch ? Number(qMatch[1] || qMatch[2]) : null;
      const summary = (document.querySelector('${TRIGGER_BTN_SEL}')?.innerText || '').trim().replace(/\\s+/g, ' ');
      return { ok: true, applied, quotedCredits, quoteText: qMatch ? qMatch[0] : null, summary };
    })()`
  );

  // Close popover cleanly if still open so subsequent runs start from a known state
  const stillOpen = await cdp.evalJs(
    sessionId,
    `[...document.querySelectorAll('button[role="radio"]')].some((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; })`
  );
  if (stillOpen) {
    await cdp.clickElement(sessionId, `document.querySelector('${TRIGGER_BTN_SEL}')`);
    await sleep(300);
  }
  return res;
}

async function trustedClickByExpr(cdp, sessionId, finderExpr) {
  const pos = await cdp.evalJs(
    sessionId,
    `(() => {
      const el = ${finderExpr};
      if (!el) return null;
      el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`
  );
  if (!pos) return false;
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: pos.x, y: pos.y }, sessionId).catch(() => {});
  await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.x, y: pos.y, button: "left", clickCount: 1 }, sessionId);
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.x, y: pos.y, button: "left", clickCount: 1 }, sessionId);
  return true;
}

async function attachFlowRefImages(cdp, sessionId, refImages) {
  if (!refImages || refImages.length === 0) return null;
  const absFiles = refImages.map((f) => path.resolve(String(f)));
  const hasVideo = absFiles.some((f) => /\.(mp4|mov|webm|mkv)$/i.test(f));
  const selectors = hasVideo
    ? ['input[type="file"][accept*="video"]', 'input[type="file"]']
    : ['input[type="file"][accept*="image"]', 'input[type="file"]'];

  // Fast path if an <input type="file"> is already mounted in the DOM (legacy UI)
  const existingInputs = await cdp.evalJs(sessionId, `document.querySelectorAll('input[type="file"]').length`).catch(() => 0);
  if (existingInputs > 0) {
    const up = await cdp.uploadFiles(sessionId, absFiles, selectors);
    await cdp.evalJs(sessionId, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(1500);
    return up;
  }

  // Dec 2026 Flow UI mounts <input type="file"> dynamically only when clicking
  // "添加图片" (Quick Flow modal) or "在提示框中添加素材" -> "上传媒体" (Project box).
  await cdp.call("Page.enable", {}, sessionId).catch(() => {});
  await cdp.call("Page.setInterceptFileChooserDialog", { enabled: true }, sessionId);
  let chooserEvent = null;
  const unsub = cdp.on("Page.fileChooserOpened", (ev) => {
    if (!chooserEvent) chooserEvent = ev;
  });

  const waitForChooser = async (ms = 2200) => {
    const deadline = Date.now() + ms;
    while (!chooserEvent && Date.now() < deadline) {
      await sleep(120);
    }
    return Boolean(chooserEvent);
  };

  try {
    // 1. Quick Flow direct button (e.g. "添加图片", "Add image", "上传媒体", "Upload")
    const clickedDirect = await trustedClickByExpr(
      cdp,
      sessionId,
      `[...document.querySelectorAll('button')].find((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && /添加图片|Add image|上传媒体|Upload media/i.test((b.innerText || '').trim());
      })`
    );
    if (clickedDirect) {
      await waitForChooser(2200);
    }

    // 2. Project prompt box: open "在提示框中添加素材" popover, then click "上传媒体"
    if (!chooserEvent) {
      const hasUploadItem = await cdp.evalJs(
        sessionId,
        `[...document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"]')].some((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && /上传媒体|Upload media|Upload/i.test((b.innerText || '').trim());
        })`
      ).catch(() => false);
      if (!hasUploadItem) {
        await trustedClickByExpr(
          cdp,
          sessionId,
          `document.querySelector('button[aria-label="在提示框中添加素材"], button[aria-label="添加媒体菜单"], button[aria-label="上传"], button[aria-label*="Add media" i], button[aria-label*="Upload" i]')`
        );
        await sleep(550);
      }
      const clickedUpload = await trustedClickByExpr(
        cdp,
        sessionId,
        `[...document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"]')].find((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && /上传媒体|Upload media|Upload/i.test((b.innerText || '').trim());
        })`
      );
      if (clickedUpload) {
        await waitForChooser(2500);
      }
    }

    let up;
    if (chooserEvent?.backendNodeId) {
      const filesToSet = chooserEvent.mode === "selectMultiple" ? absFiles : [absFiles[0]];
      await cdp.call("DOM.setFileInputFiles", { files: filesToSet, backendNodeId: chooserEvent.backendNodeId }, sessionId);
      up = { ok: true, count: filesToSet.length, files: filesToSet, via: "fileChooser", mode: chooserEvent.mode || "selectSingle" };
    } else {
      up = await cdp.uploadFiles(sessionId, absFiles, selectors);
    }

    // Accept Google Flow's one-time "此图片的使用权 / Image rights" confirmation dialog if it appears on upload
    await sleep(900);
    await cdp.evalJs(
      sessionId,
      `(() => {
        const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const dlg = [...document.querySelectorAll('[role="dialog"], .mat-mdc-dialog-container')].find(
          (d) => vis(d) && /此图片的使用权|rights to (?:this|the) image|usage rights/i.test(d.innerText || '')
        );
        if (!dlg) return false;
        const agree = [...dlg.querySelectorAll('button')].find(
          (b) => vis(b) && /^(?:我同意|同意|I agree|Agree)$/i.test((b.innerText || '').trim())
        );
        if (agree) { agree.click(); return true; }
        return false;
      })()`
    ).catch(() => {});

    // Close only the "上传媒体" picker overlay if still open (never send Escape blindly into a Quick Flow modal)
    await cdp.evalJs(
      sessionId,
      `(() => {
        const hasUploadOverlay = [...document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"]')].some((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && /上传媒体|Upload media|添加到提示|Add to prompt/i.test((b.innerText || '').trim());
        });
        if (hasUploadOverlay) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        }
      })()`
    ).catch(() => {});
    await sleep(2200);
    return up;
  } finally {
    unsub?.();
    await cdp.call("Page.setInterceptFileChooserDialog", { enabled: false }, sessionId).catch(() => {});
  }
}

async function submitFlowPrompt(cdp, sessionId, prompt) {
  const prep = await cdp.evalJs(
    sessionId,
    `(async () => {
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const box = [...document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]')]
        .filter(vis)
        .find((el) => /您希望创作什么|描述要保留的内容|请描述图片内容|请描述视频内容|描述您的目标|What would you like to create|Describe|prompt/i.test((el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('data-placeholder') || el.parentElement?.innerText || '')));
      const target = box || [...document.querySelectorAll('textarea, [contenteditable="true"]')].filter(vis).pop();
      if (!target) return { ok: false, reason: 'Flow prompt input not found' };

      target.focus();
      if (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') {
        const proto = target.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(target, ${JSON.stringify(prompt)});
        else target.value = ${JSON.stringify(prompt)};
        target.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        const sel = window.getSelection();
        const r = document.createRange();
        r.selectNodeContents(target);
        sel.removeAllRanges();
        sel.addRange(r);
        document.execCommand('insertText', false, ${JSON.stringify(prompt)});
      }
      await new Promise((r) => setTimeout(r, 500));

      const goBtn = [...document.querySelectorAll('button[aria-label="开始生成"], button[aria-label*="Generate" i]')].find(vis);
      if (!goBtn || goBtn.disabled || goBtn.getAttribute('aria-disabled') === 'true') {
        return { ok: false, reason: goBtn ? '开始生成 button is disabled' : '开始生成 button not found' };
      }
      goBtn.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
      const rect = goBtn.getBoundingClientRect();
      return { ok: true, cx: rect.x + rect.width / 2, cy: rect.y + rect.height / 2 };
    })()`
  );
  if (!prep?.ok) return prep;

  // Dec 2026 Flow UI ignores untrusted synthetic goBtn.click(); send a trusted CDP mouse click first.
  const trustedClick = async () => {
    await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: prep.cx, y: prep.cy }, sessionId).catch(() => {});
    await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", x: prep.cx, y: prep.cy, button: "left", clickCount: 1 }, sessionId);
    await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: prep.cx, y: prep.cy, button: "left", clickCount: 1 }, sessionId);
  };
  await trustedClick();
  await sleep(1200);
  const started = await cdp.evalJs(
    sessionId,
    `(() => {
      const pm = (document.querySelector('.ProseMirror')?.innerText || '').trim();
      const hasStop = !!document.querySelector('button[aria-label="停止"], button[aria-label*="Stop" i]');
      const body = document.body?.innerText || '';
      return hasStop || pm.length === 0 || /正在思考|正在生成|\\b\\d+%/.test(body);
    })()`
  ).catch(() => false);
  if (!started) {
    await trustedClick();
    await sleep(600);
  }
  return { ok: true, trustedClick: true, verifiedStarted: Boolean(started) };
}

/**
 * Generate 2K/1K images with Google Flow Nano Banana 3 (0 Flow credits),
 * extract native =s0 full resolution, and optionally run standee cutout pipeline.
 */
export async function flowGenerateImage({
  prompt,
  projectUrl = null,
  sessionKey = null,
  outDir = null,
  filename = null,
  aspect = "16:9",
  resolution = "2K",
  thinking = "medium",
  count = 1,
  refImages = [],
  maxCredits = 0,
  dryRun = false,
  cutout = false,
  cutoutMode = "auto",
  tightPreset = undefined,
  forStandeeFactory = true,
  whiteBorder = 0,
  timeoutMs = 150000,
}) {
  if (!prompt || !String(prompt).trim()) {
    throw new BridgeError("INVALID_ARGUMENT", "prompt is required");
  }
  const baseSlug = sanitizeFileStem(filename, `flow_${Date.now()}`, /\.png$/i);
  await waitForSurfacePacing("flow", 6000);
  const cdp = await CdpClient.acquire();
  try {
    let sessionId = null;
    let cfg = null;
    let refUpload = null;
    let beforeSrcs = null;
    let dryRunResult = null;

    await withBridgeLock("chrome-bridge", { surface: "flow", action: "generate-image-submit" }, async () => {
      const opened = await attachOrOpenFlow(cdp, { projectUrl, sessionKey, wantProjectView: true });
      sessionId = opened.sessionId;
      await ensureFlowAgentOff(cdp, sessionId);

      cfg = await configureFlowSettings(cdp, sessionId, {
        kind: "image",
        aspect,
        resolution,
        thinking,
        count,
      });
      if (!cfg?.ok) throw new BridgeError("FLOW_SETTINGS_FAILED", cfg?.reason || "Failed to configure Flow image settings");

      if (cfg.quotedCredits !== null && cfg.quotedCredits > maxCredits) {
        throw new BridgeError(
          "CREDIT_LIMIT_EXCEEDED",
          `Flow quoted ${cfg.quotedCredits} credits, exceeding maxCredits=${maxCredits}. Aborted before generation.`,
          cfg
        );
      }

      if (dryRun) {
        dryRunResult = { ok: true, dryRun: true, ...cfg };
        return;
      }

      refUpload = refImages?.length ? await attachFlowRefImages(cdp, sessionId, refImages) : null;

      // Record existing image canonical (=s0) srcs before clicking Generate
      beforeSrcs = new Set(
        (await cdp.evalJs(
          sessionId,
          `[...document.querySelectorAll('img[alt="显示用户图片的图块"], img[src*="/asb/"]')].map((i) => i.src.replace(/=[^=]+$/, '=s0'))`
        )) || []
      );

      await sleep(randomJitterMs(500, 1200));
      const sub = await submitFlowPrompt(cdp, sessionId, prompt);
      if (!sub?.ok) throw new BridgeError("FLOW_SUBMIT_FAILED", sub?.reason || "Failed to submit Flow prompt");
      await recordSurfaceAction("flow");
    });

    if (dryRunResult) return dryRunResult;

    const deadline = Date.now() + timeoutMs;
    let newImgs = [];
    while (Date.now() < deadline) {
      await sleep(3000);
      await cdp.assertNoRecaptchaOrBlock(sessionId);
      const cur =
        (await cdp.evalJs(
          sessionId,
          `[...document.querySelectorAll('img[alt="显示用户图片的图块"], img[src*="/asb/"]')]
            .filter((i) => !/素材|ingredient|reference/i.test(i.alt || '') && i.complete && Math.max(i.naturalWidth, i.naturalHeight) >= 512)
            .map((i) => ({ src: i.src, canon: i.src.replace(/=[^=]+$/, '=s0'), w: i.naturalWidth, h: i.naturalHeight }))`
        )) || [];
      const seenCanon = new Set();
      newImgs = [];
      for (const x of cur) {
        if (beforeSrcs.has(x.canon) || seenCanon.has(x.canon)) continue;
        seenCanon.add(x.canon);
        newImgs.push(x);
      }
      if (newImgs.length >= count) {
        newImgs = newImgs.slice(0, count);
        break;
      }
    }

    if (newImgs.length === 0) {
      throw new BridgeError("FLOW_IMAGE_TIMEOUT", `No completed image rendered within ${timeoutMs}ms`);
    }

    const absOutDir = path.resolve(outDir || path.join(os.homedir(), ".google-web-bridge", "outputs", "flow"));
    await fsp.mkdir(absOutDir, { recursive: true });

    const downloaded = [];
    const wantTight = tightPreset !== undefined ? Boolean(tightPreset) : Boolean(forStandeeFactory);
    for (let i = 0; i < newImgs.length; i++) {
      const fullUrl = newImgs[i].src.replace(/=[^=]+$/, "=s0");
      const suffix = newImgs.length > 1 ? `_${i + 1}` : "";
      const rawPath = resolveInsideDir(absOutDir, `${baseSlug}${suffix}_raw.png`);
      const dl = await cdp.downloadSameOriginToFile(sessionId, fullUrl, rawPath);
      const item = { rawPath: dl.path, bytes: dl.bytes, mime: dl.mime, sourceUrl: fullUrl };

      if (cutout) {
        const cutPath = resolveInsideDir(absOutDir, `${baseSlug}${suffix}_cutout.png`);
        const useTightPreset = wantTight && !(whiteBorder > 0);
        item.cutout = await runStandeeCutout({
          image: dl.path,
          outCutout: cutPath,
          bgMode: cutoutMode,
          tightPreset: useTightPreset,
          whiteBorder: useTightPreset ? 0 : whiteBorder,
        });
      }
      downloaded.push(item);
    }

    const finalUrl = await cdp.evalJs(sessionId, `location.href`);
    if (sessionKey) {
      await upsertSession(sessionKey, {
        surface: "flow",
        url: normalizeFlowProjectUrl(finalUrl) || finalUrl,
        artifacts: downloaded.flatMap((d) => [d.rawPath, d.cutout?.out_cutout].filter(Boolean)),
      });
    }

    return {
      ok: true,
      projectUrl: normalizeFlowProjectUrl(finalUrl) || finalUrl,
      settings: cfg,
      refUpload,
      images: downloaded,
    };
  } finally {
    await cdp.release();
  }
}

/**
 * Generate short cinematic videos with Flow (Omni 1.2 Flash / Veo 3.1).
 * Auto-executes by default (dryRun=false) while enforcing quotedCredits <= maxCredits;
 * pass dryRun=true explicitly to inspect the live credit quote without spending credits.
 */
export async function flowGenerateVideo({
  prompt,
  projectUrl = null,
  sessionKey = null,
  outDir = null,
  filename = null,
  videoMode = "ingredients", // "ingredients" (素材) | "frames" (帧)
  model = "Omni 1.2 Flash", // or "Veo 3.1 Lite" | "Veo 3.1 Fast" | "Veo 3.1 Quality"
  aspect = "16:9",
  resolution = "720p", // "360p" | "720p"
  durationSec = 8,
  count = 1,
  refImages = [],
  maxCredits = 50,
  dryRun = false,
  timeoutMs = 360000,
}) {
  if (!prompt || !String(prompt).trim()) {
    throw new BridgeError("INVALID_ARGUMENT", "prompt is required");
  }
  const videoBaseSlug = sanitizeFileStem(filename, `flow_video_${Date.now()}`, /\.mp4$/i);
  if (!dryRun) await waitForSurfacePacing("flow", 15000);
  const cdp = await CdpClient.acquire();
  try {
    let sessionId = null;
    let cfg = null;
    let refUpload = null;
    let beforeVideos = null;
    let dryRunResult = null;

    await withBridgeLock("chrome-bridge", { surface: "flow", action: "generate-video-submit" }, async () => {
      const opened = await attachOrOpenFlow(cdp, { projectUrl, sessionKey, wantProjectView: true });
      sessionId = opened.sessionId;
      await ensureFlowAgentOff(cdp, sessionId);

      cfg = await configureFlowSettings(cdp, sessionId, {
        kind: "video",
        videoMode,
        model,
        aspect,
        resolution,
        durationSec,
        count,
      });
      if (!cfg?.ok) throw new BridgeError("FLOW_SETTINGS_FAILED", cfg?.reason || "Failed to configure Flow video settings");

      const withinBudget = cfg.quotedCredits === null ? null : cfg.quotedCredits <= maxCredits;
      if (dryRun) {
        dryRunResult = {
          ok: true,
          dryRun: true,
          quotedCredits: cfg.quotedCredits,
          maxCredits,
          withinBudget,
          settings: cfg,
          note: "Dry run complete (0 credits spent). Re-run with dryRun=false (or drop --dry-run) to generate.",
        };
        return;
      }

      if (cfg.quotedCredits === null) {
        throw new BridgeError(
          "QUOTE_UNREADABLE",
          "Could not verify exact Flow video credit quote before spending. Aborted for account safety.",
          cfg
        );
      }
      if (cfg.quotedCredits > maxCredits) {
        throw new BridgeError(
          "CREDIT_LIMIT_EXCEEDED",
          `Flow video quoted ${cfg.quotedCredits} credits, exceeding maxCredits=${maxCredits}. Aborted.`,
          cfg
        );
      }

      refUpload = refImages?.length ? await attachFlowRefImages(cdp, sessionId, refImages) : null;
      beforeVideos = new Set(
        (await cdp.evalJs(
          sessionId,
          `[...document.querySelectorAll('video')].map((v) => v.currentSrc || v.src || '').filter(Boolean)`
        )) || []
      );

      await sleep(randomJitterMs(600, 1400));
      const sub = await submitFlowPrompt(cdp, sessionId, prompt);
      if (!sub?.ok) throw new BridgeError("FLOW_SUBMIT_FAILED", sub?.reason || "Failed to submit Flow video prompt");
      await recordSurfaceAction("flow");
    });

    if (dryRunResult) return dryRunResult;

    const deadline = Date.now() + timeoutMs;
    let newVideos = [];
    while (Date.now() < deadline) {
      await sleep(5000);
      await cdp.assertNoRecaptchaOrBlock(sessionId);
      const cur =
        (await cdp.evalJs(
          sessionId,
          `[...document.querySelectorAll('video')].map((v) => ({ src: v.currentSrc || v.src || '', readyState: v.readyState, dur: v.duration || 0 })).filter((v) => v.src && !v.src.startsWith('blob:'))`
        )) || [];
      newVideos = cur.filter((x) => !beforeVideos.has(x.src));
      if (newVideos.length >= count) break;
    }

    if (newVideos.length === 0) {
      throw new BridgeError("FLOW_VIDEO_TIMEOUT", `No rendered video found within ${timeoutMs}ms`);
    }

    const absOutDir = path.resolve(outDir || path.join(os.homedir(), ".google-web-bridge", "outputs", "flow"));
    await fsp.mkdir(absOutDir, { recursive: true });

    const downloaded = [];
    for (let i = 0; i < newVideos.length; i++) {
      const suffix = newVideos.length > 1 ? `_${i + 1}` : "";
      const mp4Path = resolveInsideDir(absOutDir, `${videoBaseSlug}${suffix}.mp4`);
      const dl = await cdp.downloadSameOriginToFile(sessionId, newVideos[i].src, mp4Path, { timeoutMs: 180000 });
      downloaded.push({ path: dl.path, bytes: dl.bytes, durationSec: newVideos[i].dur });
    }

    return {
      ok: true,
      quotedCredits: cfg.quotedCredits,
      settings: cfg,
      refUpload,
      videos: downloaded,
    };
  } finally {
    await cdp.release();
  }
}

/**
 * Download an existing Flow asset from its /edit/<assetId> page at 2K / 4K / 8K
 * via browser download capture (auto-allows upscales by default; pass allowPaidUpscale=false to block 4K/8K).
 */
export async function flowExportAsset({
  editUrl = null,
  outDir = null,
  quality = "2K", // "2K" | "4K" | "8K"
  allowPaidUpscale = true,
}) {
  if (quality !== "2K" && !allowPaidUpscale) {
    throw new BridgeError(
      "CREDIT_CONFIRMATION_REQUIRED",
      `Flow ${quality} upscale may spend monthly Flow credits. Pass allowPaidUpscale=true explicitly to proceed.`
    );
  }
  return withBridgeLock("chrome-bridge", { surface: "flow", action: `export-${quality}` }, async () => {
    const cdp = await CdpClient.acquire();
    try {
      const { sessionId } = await attachOrOpenFlow(cdp, { projectUrl: editUrl, wantProjectView: false });
      const curUrl = await cdp.evalJs(sessionId, `location.href`);
      if (!/\/edit\//.test(curUrl)) {
        // Click first asset tile if on project view
        await cdp.evalJs(
          sessionId,
          `document.querySelector('${IMG_TILE_SEL}')?.closest('button, a, [role="button"]')?.click()`
        );
        await cdp.waitForCondition(sessionId, `!!document.querySelector('${DOWNLOAD_BTN_SEL}')`, {
          timeoutMs: 20000,
          pollMs: 400,
          label: "Flow asset edit page",
        }).catch(() => {});
      }

      const absOutDir = path.resolve(outDir || path.join(os.homedir(), ".google-web-bridge", "outputs", "flow"));
      const matchRe = quality === "8K" ? "/8K/i" : quality === "4K" ? "/4K/i" : "/2K/i";

      const dl = await cdp.capturePageDownload(
        sessionId,
        absOutDir,
        async () => {
          const clicked = await cdp.evalJs(
            sessionId,
            `(async () => {
              const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
              let btn = document.querySelector('${DOWNLOAD_BTN_SEL}');
              if (!btn) {
                // In project grid view, open the first tile's "More options" menu -> Download
                const more = [...document.querySelectorAll('button[aria-label="更多选项"], button[aria-label*="More options" i]')].find((b) => vis(b) && b.getBoundingClientRect().y > 100);
                if (more) {
                  more.click();
                  await new Promise((r) => setTimeout(r, 450));
                  const dlMenu = [...document.querySelectorAll('[role="menuitem"], .cdk-overlay-pane button')].find((el) => vis(el) && /下载|Download/i.test((el.innerText || '').trim()));
                  if (dlMenu) {
                    dlMenu.click();
                    await new Promise((r) => setTimeout(r, 450));
                  }
                }
              } else {
                btn.click();
                await new Promise((r) => setTimeout(r, 450));
              }
              const item = [...document.querySelectorAll('[role="menuitem"], [role="option"], [role="menu"] button')].find(
                (el) => vis(el) && (${matchRe}).test((el.innerText || '').trim())
              );
              if (item) {
                item.click();
                return { ok: true, chosen: (item.innerText || '').trim() };
              }
              // Some Download menu clicks start direct download immediately without sub-tier menu
              return { ok: true, chosen: 'direct' };
            })()`
          );
          if (!clicked?.ok) {
            throw new BridgeError("FLOW_EXPORT_FAILED", clicked?.reason || "Failed clicking Flow download menu");
          }
        },
        { timeoutMs: 120000, expectedExts: [".png", ".jpg", ".jpeg", ".webp", ".mp4", ".svg"] }
      );
      return { ok: true, quality, ...dl };
    } finally {
      await cdp.release();
    }
  });
}

/**
 * Execute any Google Flow Quick Flow tool (Remove Background transparent PNG, Edit Image,
 * Stylize, Relight, Remove Object, Swap Subject, Create Poster, Animate Image, Extend/Edit Video).
 * Auto-executes by default while enforcing quotedCredits <= maxCredits (pass dryRun=true to preview only).
 */
export async function flowRunQuickTool({
  tool = "remove_background",
  image = null,
  refImages = [],
  prompt = "",
  outDir = null,
  filename = null,
  maxCredits = null,
  dryRun = null,
  timeoutMs = 240000,
} = {}) {
  const spec = FLOW_QUICK_TOOLS[tool];
  if (!spec) {
    throw new BridgeError("INVALID_ARGUMENT", `Unknown Flow tool "${tool}". Valid: ${Object.keys(FLOW_QUICK_TOOLS).join(", ")}`);
  }
  const quickSlug = sanitizeFileStem(filename, `flow_${tool}_${Date.now()}`, /\.(png|mp4)$/i);
  const effectiveDryRun = dryRun !== null && dryRun !== undefined ? Boolean(dryRun) : false;
  const effectiveMaxCredits = maxCredits !== null && maxCredits !== undefined ? Number(maxCredits) : spec.defaultCredits;
  const uploadList = [...(image ? [image] : []), ...(Array.isArray(refImages) ? refImages : [])].filter(Boolean);

  if (!effectiveDryRun) await waitForSurfacePacing("flow", spec.kind === "video" ? 12000 : 5000);
  const cdp = await CdpClient.acquire();
  try {
    let sessionId = null;
    let uploadRes = null;
    let beforeUrl = null;
    let beforeImgs = null;
    let beforeVids = null;
    let dryRunResult = null;

    await withBridgeLock("chrome-bridge", { surface: "flow", action: `quick-${tool}-submit` }, async () => {
      const opened = await cdp.openWorkerTab(FLOW_HOME, { tabKey: `flow:quick` });
      sessionId = opened.sessionId;
      await cdp.waitForCondition(
        sessionId,
        `document.querySelectorAll('.quick-action-card, .home-tab-pill').length > 0`,
        { timeoutMs: 45000, pollMs: 500, label: "Flow Quick Flow home" }
      );
      await sleep(randomJitterMs(400, 900));
      await cdp.assertNoRecaptchaOrBlock(sessionId);

      // Ensure Quick Flow pill is active and expand all quick action cards
      await cdp.evalJs(
        sessionId,
        `(() => {
          const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const qp = [...document.querySelectorAll('.home-tab-pill')].find((b) => vis(b) && /快速流程|Quick/i.test(b.innerText || ''));
          qp?.click();
        })()`
      ).catch(() => {});
      await sleep(500);
      await cdp.evalJs(
        sessionId,
        `(() => {
          const more = document.querySelector('button[aria-label*="快速操作"], .see-all-tile');
          more?.click();
        })()`
      ).catch(() => {});
      await sleep(1100);

      // Click the target card directly by DOM element (avoids coordinate drift during expand animations)
      const cardInfo = await cdp.evalJs(
        sessionId,
        `(() => {
          const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const re = new RegExp(${JSON.stringify(spec.labelRe)}, 'i');
          const cards = [...document.querySelectorAll('.quick-action-card')].filter(vis);
          const card = cards.find((c) => re.test((c.innerText || '').trim()));
          if (!card) return { ok: false, count: cards.length };
          card.scrollIntoView({ behavior: 'instant', block: 'center' });
          card.click();
          return { ok: true, label: (card.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 60) };
        })()`
      );
      if (!cardInfo?.ok) {
        throw new BridgeError("FLOW_TOOL_NOT_FOUND", `Quick Flow card not found for tool=${tool}`);
      }
      await sleep(1100);

      // Verify the opened modal actually matches the requested Quick Flow tool (never run the wrong tool!)
      const modalCheck = await cdp.evalJs(
        sessionId,
        `(() => {
          const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const re = new RegExp(${JSON.stringify(spec.labelRe)}, 'i');
          const headings = [...document.querySelectorAll('h1, h2, h3, [class*="modal-title"], [class*="dialog-title"], [class*="quick-flow"] header, main')]
            .filter(vis)
            .map((e) => (e.innerText || '').trim().slice(0, 160));
          const headerText = headings.join(' | ');
          return { ok: re.test(headerText) || headings.length === 0, headerSample: headerText.slice(0, 160) };
        })()`
      );
      if (!modalCheck?.ok) {
        throw new BridgeError(
          "FLOW_WRONG_TOOL_OPENED",
          `Expected Quick Flow tool "${tool}", but modal header was: ${modalCheck?.headerSample || "unknown"}`
        );
      }

      uploadRes = uploadList.length && !effectiveDryRun ? await attachFlowRefImages(cdp, sessionId, uploadList) : null;

      // Read generation-specific cost quote AFTER potential asset attachment (so quote reflects actual input)
      const quoteInfo = await cdp.evalJs(
        sessionId,
        `(() => {
          const txt = document.body.innerText || '';
          const m = txt.match(/生成将消耗\\s*([\\d,]+)\\s*个点数|costs?\\s*([\\d,]+)\\s*credits?/i);
          const n = m ? Number(String(m[1] || m[2]).replace(/,/g, '')) : null;
          return { quotedCredits: Number.isFinite(n) ? n : null, quoteText: m ? m[0] : null };
        })()`
      );
      if (quoteInfo.quotedCredits !== null && quoteInfo.quotedCredits > effectiveMaxCredits) {
        throw new BridgeError(
          "CREDIT_LIMIT_EXCEEDED",
          `Flow tool "${tool}" quoted ${quoteInfo.quotedCredits} credits, exceeding maxCredits=${effectiveMaxCredits}.`,
          quoteInfo
        );
      }
      if (effectiveDryRun) {
        dryRunResult = {
          ok: true,
          dryRun: true,
          tool,
          kind: spec.kind,
          maxCredits: effectiveMaxCredits,
          ...quoteInfo,
        };
        return;
      }
      if (spec.kind === "video" && quoteInfo.quotedCredits === null) {
        throw new BridgeError(
          "QUOTE_UNREADABLE",
          `Could not verify exact Flow credit quote for video tool "${tool}" before spending. Aborted for safety.`,
          quoteInfo
        );
      }

      // Some tools like remove_background work even with empty prompt once image is attached,
      // while others require or accept prompt text
      beforeUrl = await cdp.evalJs(sessionId, `location.href`);
      beforeImgs = new Set(
        (await cdp.evalJs(sessionId, `[...document.querySelectorAll('${IMG_TILE_SEL}')].map((i) => i.src.replace(/=[^=]+$/, '=s0'))`)) || []
      );
      beforeVids = new Set(
        (await cdp.evalJs(sessionId, `[...document.querySelectorAll('video')].map((v) => v.currentSrc || v.src || '').filter(Boolean)`)) || []
      );

      if (prompt && String(prompt).trim()) {
        const sub = await submitFlowPrompt(cdp, sessionId, prompt);
        if (!sub?.ok) throw new BridgeError("FLOW_SUBMIT_FAILED", sub?.reason || `Failed to submit prompt for ${tool}`);
      } else {
        await cdp
          .waitForCondition(
            sessionId,
            `(() => { const b = document.querySelector('button[aria-label="开始生成"], button[aria-label*="Generate" i]'); return !!(b && !b.disabled && b.getAttribute('aria-disabled') !== 'true'); })()`,
            { timeoutMs: 20000, pollMs: 400, label: "Flow generate button enabled" }
          )
          .catch(() => {});
        const go = await trustedClickByExpr(
          cdp,
          sessionId,
          `(() => { const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }; const b = [...document.querySelectorAll('button[aria-label="开始生成"], button[aria-label*="Generate" i]')].find(vis); return b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' ? b : null; })()`
        );
        if (!go) throw new BridgeError("FLOW_SUBMIT_FAILED", `Generate button not found or disabled for ${tool}`);
      }
      await recordSurfaceAction("flow");
    });

    if (dryRunResult) return dryRunResult;

    const deadline = Date.now() + timeoutMs;
    let outputMedia = [];
    while (Date.now() < deadline) {
      await sleep(3500);
      await cdp.assertNoRecaptchaOrBlock(sessionId);
      // Guard against unexpected mid-run credit confirmation cards exceeding effectiveMaxCredits
      const confirmCard = await cdp.evalJs(
        sessionId,
        `(() => {
          const txt = document.body?.innerText || '';
          const m = txt.match(/要消耗\\s*([\\d,]+)\\s*个点数|spend\\s*([\\d,]+)\\s*credits?/i);
          if (!m) return null;
          const n = Number(String(m[1] || m[2]).replace(/,/g, ''));
          return Number.isFinite(n) ? { credits: n, text: m[0] } : null;
        })()`
      ).catch(() => null);
      if (confirmCard && confirmCard.credits > effectiveMaxCredits) {
        await trustedClickByExpr(
          cdp,
          sessionId,
          `[...document.querySelectorAll('button, [role="button"], span')].find((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && el.children.length <= 2 && /^(?:close\\s*)?(?:拒绝|Deny|Reject|Decline)$/i.test((el.innerText || '').trim()); })`
        ).catch(() => {});
        throw new BridgeError(
          "CREDIT_LIMIT_EXCEEDED",
          `Quick Flow tool "${tool}" unexpectedly asked to spend ${confirmCard.credits} credits (> maxCredits=${effectiveMaxCredits}); auto-rejected.`,
          confirmCard
        );
      }
      if (spec.kind === "video") {
        const vids =
          (await cdp.evalJs(
            sessionId,
            `[...document.querySelectorAll('video')].map((v) => ({ src: v.currentSrc || v.src || '', dur: v.duration || 0 })).filter((v) => v.src && !v.src.startsWith('blob:'))`
          )) || [];
        outputMedia = vids.filter((v) => !beforeVids.has(v.src));
      } else {
        const pollState = await cdp.evalJs(
          sessionId,
          `(() => {
            const hasStop = !![...document.querySelectorAll('button[aria-label="停止"], button[aria-label*="Stop" i]')].find((b) => {
              const r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            // Prefer rendered output tiles and explicitly exclude uploaded input ("素材图片") thumbnails
            const tiles = [...document.querySelectorAll('img[alt="显示用户图片的图块"], img[alt*="user image" i]')]
              .filter((i) => i.complete && Math.max(i.naturalWidth, i.naturalHeight) >= 256)
              .map((i) => ({ src: i.src, canon: i.src.replace(/=[^=]+$/, '=s0'), w: i.naturalWidth, h: i.naturalHeight }));
            const fallback = tiles.length > 0 ? tiles : [...document.querySelectorAll('${IMG_TILE_SEL}')]
              .filter((i) => !/素材|ingredient|reference/i.test(i.alt || '') && i.complete && Math.max(i.naturalWidth, i.naturalHeight) >= 256)
              .map((i) => ({ src: i.src, canon: i.src.replace(/=[^=]+$/, '=s0'), w: i.naturalWidth, h: i.naturalHeight }));
            return { hasStop, imgs: fallback };
          })()`
        );
        const imgs = pollState?.imgs || [];
        const seenCanon = new Set();
        const found = [];
        for (const img of imgs) {
          if (beforeImgs.has(img.canon) || seenCanon.has(img.canon)) continue;
          seenCanon.add(img.canon);
          found.push(img);
        }
        // Only treat output as ready once generation finished (stop button gone) to avoid premature grabs.
        if (found.length > 0 && !pollState?.hasStop) {
          outputMedia = found;
        }
      }
      if (outputMedia.length > 0) break;
    }

    if (outputMedia.length === 0) {
      throw new BridgeError("FLOW_TOOL_TIMEOUT", `Flow tool "${tool}" produced no media within ${timeoutMs}ms`);
    }

    const absOutDir = path.resolve(outDir || path.join(os.homedir(), ".google-web-bridge", "outputs", "flow"));
    await fsp.mkdir(absOutDir, { recursive: true });
    const ext = spec.kind === "video" ? ".mp4" : ".png";
    const outputs = [];
    for (let i = 0; i < outputMedia.length; i++) {
      const rawUrl = spec.kind === "video" ? outputMedia[i].src : outputMedia[i].src.replace(/=[^=]+$/, "=s0");
      const suffix = outputMedia.length > 1 ? `_${i + 1}` : "";
      const dl = await cdp.downloadSameOriginToFile(sessionId, rawUrl, resolveInsideDir(absOutDir, `${quickSlug}${suffix}${ext}`));
      outputs.push({ path: dl.path, bytes: dl.bytes, mime: dl.mime, sourceUrl: rawUrl });
    }

    const finalUrl = await cdp.evalJs(sessionId, `location.href`);
    return {
      ok: true,
      tool,
      kind: spec.kind,
      fromUrl: beforeUrl,
      projectUrl: normalizeFlowProjectUrl(finalUrl) || finalUrl,
      upload: uploadRes,
      outputs,
    };
  } finally {
    await cdp.release();
  }
}

export async function flowRemoveBackground({ image, keepPrompt = "", outDir = null, filename = null, dryRun = false } = {}) {
  if (!image) throw new BridgeError("INVALID_ARGUMENT", "image path is required for flowRemoveBackground");
  return flowRunQuickTool({
    tool: "remove_background",
    image,
    prompt: keepPrompt,
    outDir,
    filename,
    maxCredits: 0,
    dryRun,
  });
}
