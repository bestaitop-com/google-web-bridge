import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BridgeError, CdpClient } from "../lib/cdp.mjs";
import { randomJitterMs, sleep, withBridgeLock } from "../lib/lock.mjs";
import { runAudioMaster } from "../lib/media.mjs";
import { resolveInsideDir, sanitizeFileStem } from "../lib/safe-path.mjs";
import { getSession, recordSurfaceAction, upsertSession, waitForSurfacePacing } from "../lib/state.mjs";

const FLOWMUSIC_HOME_URL = "https://www.flowmusic.app/";
const FLOWMUSIC_SESSION_URL = "https://www.flowmusic.app/session";

const CLICK_RADIX_FN = `const clickRadix = (el) => {
  if (!el) return;
  try { el.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch {}
  try { el.focus(); } catch {}
  for (const [Ctor, t] of [
    [PointerEvent, 'pointerdown'],
    [MouseEvent, 'mousedown'],
    [PointerEvent, 'pointerup'],
    [MouseEvent, 'mouseup'],
    [MouseEvent, 'click'],
  ]) {
    el.dispatchEvent(new Ctor(t, { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
  }
};`;

const COMPOSER_READY_EXPR = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const prodTa = [...document.querySelectorAll('textarea[aria-label="Chat message"], textarea[placeholder*="Producer" i]')].some(vis);
  const inst = !!document.querySelector('button[aria-label="Toggle instrumental mode"]');
  const comp = [...document.querySelectorAll('button, [role="tab"]')].some((b) => vis(b) && /^Compose$/i.test((b.innerText || '').trim()));
  return !!(prodTa || inst || comp);
})()`;

export function buildProducerInstruction(
  prompt,
  { instrumental = true, lyrics = "", styleAttached = false, lyricsAttached = false } = {}
) {
  const cleanPrompt = String(prompt || "").trim();
  const cleanLyrics = String(lyrics || "").trim();
  const hasLyrics = !instrumental && cleanLyrics.length > 0;
  if (styleAttached) {
    if (instrumental) {
      return "Generate a complete instrumental track right now (no vocals, no follow-up questions) matching the attached style.";
    }
    if (hasLyrics && lyricsAttached) {
      return "Generate a complete vocal track right now (no follow-up questions) matching the attached style and lyrics.";
    }
    if (hasLyrics) {
      return `Generate a complete vocal track right now (no follow-up questions) matching the attached style.\n\nLyrics:\n${cleanLyrics}`;
    }
    return "Generate a complete vocal track right now (no follow-up questions) matching the attached style.";
  }
  const parts = [
    instrumental
      ? `Generate a complete instrumental track right now (no vocals, no follow-up questions). Style: ${cleanPrompt}`
      : `Generate a complete vocal track right now (no follow-up questions). Style: ${cleanPrompt}`,
  ];
  if (hasLyrics && !lyricsAttached) {
    parts.push(`Lyrics:\n${cleanLyrics}`);
  }
  return parts.join("\n\n");
}

async function attachOrOpenFlowMusic(cdp, { targetUrl = null, wantComposer = false } = {}) {
  let openUrl = targetUrl;
  let reusePrefix = null;
  if (!openUrl) {
    const pages = await cdp.listPages();
    const existing = pages.find((p) => p.url.includes("flowmusic.app"));
    openUrl = existing?.url || FLOWMUSIC_HOME_URL;
  }
  if (wantComposer) {
    // Cold navigation directly to /session can leave <main> blank; root "/" redirects to /session and hydrates cleanly.
    if (openUrl.replace(/\/+$/, "") === FLOWMUSIC_SESSION_URL) {
      openUrl = FLOWMUSIC_HOME_URL;
    }
    reusePrefix = FLOWMUSIC_SESSION_URL;
  } else {
    reusePrefix = openUrl.split("?")[0];
  }
  const { targetId, sessionId } = await cdp.openWorkerTab(openUrl, {
    reuseIfUrlStartsWith: reusePrefix,
  });

  const songIdMatch = !wantComposer ? String(openUrl || "").match(/\/song\/([0-9a-f-]{36})/i) : null;
  const expectedSongId = songIdMatch ? songIdMatch[1].toLowerCase() : null;
  if (wantComposer) {
    try {
      await cdp.waitForCondition(sessionId, COMPOSER_READY_EXPR, {
        timeoutMs: 15000,
        pollMs: 500,
        label: "FlowMusic composer hydration",
      });
    } catch {
      // Recover if a reused/cold /session tab rendered only the sidebar without <main>
      await cdp.navigateTab(sessionId, FLOWMUSIC_HOME_URL);
      await cdp.waitForCondition(sessionId, COMPOSER_READY_EXPR, {
        timeoutMs: 35000,
        pollMs: 500,
        label: "FlowMusic composer hydration (root fallback)",
      });
    }
  } else if (expectedSongId || /\/song\//.test(openUrl || "")) {
    // Wait for the target /song/<uuid> route to commit and mount a non-zero-rect More options button
    // (avoiding matching a stale /session tab's sidebar or hidden 0x0 button right after Page.navigate).
    await cdp.waitForCondition(
      sessionId,
      `(() => {
        const expected = ${JSON.stringify(expectedSongId)};
        const p = location.pathname.toLowerCase();
        if (!p.includes('/song/')) return false;
        if (expected && !p.includes(expected)) return false;
        return [...document.querySelectorAll('button[aria-label^="More options for"]')].some((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
      })()`,
      { timeoutMs: 45000, pollMs: 500, label: "FlowMusic song page hydration" }
    );
  } else {
    await cdp.waitForCondition(
      sessionId,
      `(() => {
        const settings = document.querySelector('button[aria-label="Settings menu"]');
        const settingsHydrated = settings && (settings.innerText || settings.textContent || '').trim().length > 0;
        const more = document.querySelector('button[aria-label^="More options for"]');
        const composer = ${COMPOSER_READY_EXPR};
        return !!(settingsHydrated || more || composer);
      })()`,
      { timeoutMs: 45000, pollMs: 500, label: "FlowMusic hydration" }
    );
  }
  await sleep(randomJitterMs(500, 900));
  await cdp.assertNoRecaptchaOrBlock(sessionId);
  return { targetId, sessionId };
}

async function readFlowMusicCreditsInTab(cdp, sessionId) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const val = await cdp.evalJs(
      sessionId,
      `(async () => {
        ${CLICK_RADIX_FN}
        const parseCredits = (txt) => {
          const m = (txt || '').match(/(\\d[\\d,]*)\\s*(?:credits?|积分)/i);
          return m ? Number(m[1].replace(/,/g, '')) : null;
        };
        let found = parseCredits(document.body?.innerText || '');
        if (found !== null) return found;

        const btn = document.querySelector('button[aria-label="Settings menu"]');
        if (!btn) return null;
        clickRadix(btn);
        // Credits often render briefly as "-- credits" while hydrating asynchronously inside the menu
        for (let i = 0; i < 12; i++) {
          await new Promise((r) => setTimeout(r, 400));
          const menu = document.querySelector('[role="menu"], [data-radix-menu-content], [data-radix-popper-content-wrapper]');
          found = parseCredits(menu?.innerText || menu?.textContent || '') ?? parseCredits(document.body?.innerText || '');
          if (found !== null) break;
        }
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await new Promise((r) => setTimeout(r, 200));
        return found;
      })()`
    );
    if (val !== null && val !== undefined) return val;
    await sleep(800);
  }
  return null;
}

export async function getFlowMusicCredits() {
  return withBridgeLock("chrome-bridge", { surface: "flowmusic", action: "credits" }, async () => {
    const cdp = await CdpClient.acquire();
    try {
      const { sessionId } = await attachOrOpenFlowMusic(cdp);
      const credits = await readFlowMusicCreditsInTab(cdp, sessionId);
      const url = await cdp.evalJs(sessionId, `location.href`);
      return { ok: true, credits, url };
    } finally {
      await cdp.release();
    }
  });
}

async function downloadSongViaMenu(cdp, sessionId, outDir, format = "wav") {
  const fmtUpper = String(format || "wav").toUpperCase(); // WAV | MP3 | M4A | STEMS
  const targetLabel = fmtUpper === "STEMS" ? "Get stems" : fmtUpper;
  const expectedExts =
    fmtUpper === "STEMS" ? [".zip", ".wav"] : [`.${fmtUpper.toLowerCase()}`];

  return cdp.capturePageDownload(
    sessionId,
    outDir,
    async () => {
      const clicked = await cdp.evalJs(
        sessionId,
        `(async () => {
          ${CLICK_RADIX_FN}
          const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const allTriggers = [...document.querySelectorAll('button')].filter(
            (b) => (b.getAttribute('aria-label') || '').startsWith('More options for')
          );
          const trigger = allTriggers.find((b) => vis(b) && b.closest('main')) || allTriggers.find(vis) || allTriggers[0];
          if (!trigger) return { ok: false, reason: 'More options button not found on song page' };
          const hasVisMenuItem = () => [...document.querySelectorAll('[role="menuitem"]')].some(vis);
          for (let attempt = 0; attempt < 3 && !hasVisMenuItem(); attempt++) {
            clickRadix(trigger);
            await new Promise((r) => setTimeout(r, 400));
            if (!hasVisMenuItem()) {
              trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
              await new Promise((r) => setTimeout(r, 400));
            }
            if (!hasVisMenuItem() && attempt < 2) {
              await new Promise((r) => setTimeout(r, 600));
            }
          }

          const dlItem = [...document.querySelectorAll('[role="menuitem"]')].find(
            (el) => vis(el) && /^(?:download|下载)$/i.test((el.innerText || el.textContent || '').trim())
          );
          if (!dlItem) {
            const avail = [...document.querySelectorAll('[role="menuitem"]')].filter(vis).map((e) => (e.innerText || '').trim());
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            return { ok: false, reason: 'Download menuitem not found', available: avail };
          }
          for (const [Ctor, t] of [[PointerEvent, 'pointermove'], [MouseEvent, 'mouseenter'], [PointerEvent, 'pointerdown'], [MouseEvent, 'click']]) {
            dlItem.dispatchEvent(new Ctor(t, { bubbles: true, cancelable: true, pointerType: 'mouse' }));
          }
          await new Promise((r) => setTimeout(r, 450));

          const fmtItem = [...document.querySelectorAll('[role="menuitem"]')].find(
            (el) => vis(el) && (el.innerText || el.textContent || '').trim().toLowerCase() === ${JSON.stringify(targetLabel.toLowerCase())}
          );
          if (!fmtItem) {
            const avail = [...document.querySelectorAll('[role="menuitem"]')].map((e) => (e.innerText || '').trim());
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            return { ok: false, reason: 'Format menuitem not found: ' + ${JSON.stringify(targetLabel)}, available: avail };
          }
          // Standard .click() fires Radix leaf menuitem onSelect cleanly
          fmtItem.click();
          return { ok: true, clicked: (fmtItem.innerText || '').trim() };
        })()`
      );
      if (!clicked?.ok) {
        throw new BridgeError("FLOWMUSIC_DOWNLOAD_MENU_FAILED", clicked?.reason || "Could not trigger FlowMusic download", clicked);
      }
    },
    { timeoutMs: 120000, expectedExts }
  );
}

const FLOWMUSIC_CLIP_ALLOW_HOSTS = new Set(["media.flowmusic.app"]);
const FLOWMUSIC_REDIRECT_ALLOW_HOSTS = new Set(["media.flowmusic.app", "storage.googleapis.com"]);

export function validateFlowMusicClipUrl(rawUrl, { allowRedirectHosts = false } = {}) {
  const s = String(rawUrl || "").trim();
  if (!s || /[\x00-\x20\x7f\\]/.test(s)) {
    throw new BridgeError("INVALID_CLIP_URL", "Invalid FlowMusic clip URL");
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new BridgeError("INVALID_CLIP_URL", `Malformed FlowMusic clip URL: ${s}`);
  }
  if (parsed.protocol !== "https:") {
    throw new BridgeError("INVALID_CLIP_URL", `FlowMusic clip URL must use https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password || parsed.port) {
    throw new BridgeError("INVALID_CLIP_URL", "FlowMusic clip URL must not contain userinfo or non-standard port");
  }
  const host = parsed.hostname.toLowerCase();
  const allowedHosts = allowRedirectHosts ? FLOWMUSIC_REDIRECT_ALLOW_HOSTS : FLOWMUSIC_CLIP_ALLOW_HOSTS;
  if (!allowedHosts.has(host)) {
    throw new BridgeError("INVALID_CLIP_URL", `Disallowed FlowMusic clip host: ${host}`);
  }
  if (parsed.pathname.includes("..")) {
    throw new BridgeError("INVALID_CLIP_URL", "FlowMusic clip URL contains path traversal");
  }
  if (!allowRedirectHosts && (!parsed.pathname.startsWith("/clips/") || !parsed.pathname.toLowerCase().endsWith(".m4a"))) {
    throw new BridgeError("INVALID_CLIP_URL", `Unexpected FlowMusic clip path: ${parsed.pathname}`);
  }
  return parsed.href;
}

async function fetchValidatedFlowMusicClip(initialUrl, timeoutMs = 120000) {
  let currentUrl = validateFlowMusicClipUrl(initialUrl, { allowRedirectHosts: false });
  for (let hop = 0; hop <= 2; hop++) {
    const resp = await fetch(currentUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get("location");
      if (!loc || hop === 2) {
        throw new BridgeError("FLOWMUSIC_CLIP_DOWNLOAD_FAILED", `Unexpected redirect while downloading clip (${resp.status})`);
      }
      const nextRaw = new URL(loc, currentUrl).href;
      currentUrl = validateFlowMusicClipUrl(nextRaw, { allowRedirectHosts: true });
      continue;
    }
    return { resp, finalUrl: currentUrl };
  }
  throw new BridgeError("FLOWMUSIC_CLIP_DOWNLOAD_FAILED", "Too many redirects downloading FlowMusic clip");
}

async function downloadClipM4aFallback(cdp, sessionId, outDir, filename) {
  const safeStem = sanitizeFileStem(filename, "flowmusic_track", /\.m4a$/i);
  // Ensure player loads the clip URL into performance resource timeline
  await cdp.evalJs(
    sessionId,
    `(async () => {
      const playBtn = [...document.querySelectorAll('button')].find((b) => /^Play /.test(b.getAttribute('aria-label') || ''));
      if (playBtn) {
        playBtn.click();
        await new Promise((r) => setTimeout(r, 1200));
        const pauseBtn = [...document.querySelectorAll('button')].find((b) => /^Pause /.test(b.getAttribute('aria-label') || ''));
        pauseBtn?.click();
      }
    })()`
  );
  const clipUrl = await cdp.evalJs(
    sessionId,
    `(() => {
      const m = location.pathname.match(/\\/song\\/([0-9a-f-]{36})/i);
      const id = m ? m[1] : null;
      const clipRe = /^https:\\/\\/media\\.flowmusic\\.app\\/clips\\/[A-Za-z0-9._\\/-]+\\.m4a(?:\\?[^#\\s]*)?$/i;
      const entries = performance.getEntriesByType('resource').map((r) => r.name);
      const hit = entries.find((u) => clipRe.test(u) && (!id || u.includes(id)))
        || entries.find((u) => clipRe.test(u));
      if (hit) return hit;
      return id ? ('https://media.flowmusic.app/clips/' + id + '.m4a') : null;
    })()`
  );
  if (!clipUrl) throw new BridgeError("FLOWMUSIC_CLIP_NOT_FOUND", "Could not locate clip .m4a URL");

  const absOutDir = path.resolve(outDir);
  await fsp.mkdir(absOutDir, { recursive: true });
  const dest = resolveInsideDir(absOutDir, `${safeStem}.m4a`);
  // Use native Node fetch() with strict https/host validation instead of spawning curl.exe
  const { resp, finalUrl } = await fetchValidatedFlowMusicClip(clipUrl, 120000);
  if (!resp.ok) {
    throw new BridgeError("FLOWMUSIC_CLIP_DOWNLOAD_FAILED", `Failed downloading clip (${resp.status}): ${finalUrl}`);
  }
  const raw = Buffer.from(await resp.arrayBuffer());
  await fsp.writeFile(dest, raw);
  const st = await fsp.stat(dest);
  return { path: dest, filename: path.basename(dest), bytes: st.size, url: finalUrl, fallback: true };
}

/**
 * Download lossless WAV, MP3, M4A, or trigger Split Stems on an existing FlowMusic /song/<uuid> page (0 extra credits for downloads!).
 */
export async function flowMusicDownloadExisting({
  songUrl = null,
  outDir = null,
  filename = null,
  format = "wav", // "wav" | "mp3" | "m4a" | "stems"
  triggerSplitStems = false,
}) {
  const safeCleanBase = filename ? sanitizeFileStem(filename, "flowmusic_track", /\.(wav|m4a|mp3|zip)$/i) : null;
  return withBridgeLock("chrome-bridge", { surface: "flowmusic", action: `download-${format}` }, async () => {
    const cdp = await CdpClient.acquire();
    try {
      const { sessionId } = await attachOrOpenFlowMusic(cdp, { targetUrl: songUrl });
      const curUrl = await cdp.evalJs(sessionId, `location.href`);
      if (!/\/song\//.test(curUrl)) {
        throw new BridgeError("NOT_ON_SONG_PAGE", `Expected a flowmusic.app/song/<uuid> page, currently on ${curUrl}`);
      }

      const absOutDir = path.resolve(outDir || path.join(os.homedir(), ".google-web-bridge", "outputs", "flowmusic"));
      await fsp.mkdir(absOutDir, { recursive: true });

      let splitTriggered = false;
      if (triggerSplitStems) {
        const sp = await cdp.evalJs(
          sessionId,
          `(async () => {
            ${CLICK_RADIX_FN}
            const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const allTriggers = [...document.querySelectorAll('button')].filter(
              (b) => (b.getAttribute('aria-label') || '').startsWith('More options for')
            );
            const trigger = allTriggers.find((b) => vis(b) && b.closest('main')) || allTriggers.find(vis) || allTriggers[0];
            if (!trigger) return { ok: false };
            const hasVisMenuItem = () => [...document.querySelectorAll('[role="menuitem"]')].some(vis);
            for (let attempt = 0; attempt < 3 && !hasVisMenuItem(); attempt++) {
              clickRadix(trigger);
              await new Promise((r) => setTimeout(r, 350));
              if (!hasVisMenuItem()) {
                trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
                await new Promise((r) => setTimeout(r, 350));
              }
              if (!hasVisMenuItem() && attempt < 2) {
                await new Promise((r) => setTimeout(r, 500));
              }
            }
            const item = [...document.querySelectorAll('[role="menuitem"]')].find(
              (el) => vis(el) && (el.innerText || el.textContent || '').trim().toLowerCase() === 'split stems'
            );
            if (!item) {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              return { ok: false, reason: 'Split stems option not found' };
            }
            clickRadix(item);
            return { ok: true };
          })()`
        );
        splitTriggered = !!sp?.ok;
        if (splitTriggered) await sleep(2000);
      }

      let dl;
      try {
        dl = await downloadSongViaMenu(cdp, sessionId, absOutDir, format);
      } catch (err) {
        if (format.toLowerCase() === "m4a") {
          dl = await downloadClipM4aFallback(cdp, sessionId, absOutDir, filename);
        } else {
          throw err;
        }
      }

      // Optionally rename to caller's preferred filename (strictly confined inside absOutDir)
      if (safeCleanBase && dl?.path) {
        const ext = path.extname(dl.path);
        const desired = resolveInsideDir(absOutDir, `${safeCleanBase}${ext}`);
        if (path.resolve(desired) !== path.resolve(dl.path)) {
          await fsp.rm(desired, { force: true }).catch(() => {});
          await fsp.rename(dl.path, desired);
          dl.path = desired;
          dl.filename = path.basename(desired);
        }
      }

      return { ok: true, songUrl: curUrl, format, splitTriggered, ...dl };
    } finally {
      await cdp.release();
    }
  });
}

/**
 * Generate a custom Lyria 3.5 track on flowmusic.app/session, download lossless WAV/M4A,
 * and optionally run master_flowmusic_bgm.py with VO + SFX into a broadcast-ready -15 LUFS WAV.
 * Auto-executes by default (dryRun=false) while enforcing maxCredits (~5 credits);
 * pass dryRun=true (CLI: --dry-run) to inspect balance and Composer readiness without spending.
 */
export async function flowMusicGenerate({
  prompt,
  lyrics = "",
  instrumental = true,
  sessionKey = null,
  outDir = null,
  filename = null,
  format = "wav", // "wav" | "m4a" | "mp3"
  maxCredits = 20,
  dryRun = false,
  master = null, // { vo?, sfx?, duration, out?, bgmTrimDb?, bgmOnly? }
  timeoutMs = 240000,
}) {
  if (!prompt || !String(prompt).trim()) {
    throw new BridgeError("INVALID_ARGUMENT", "prompt (Sound description) is required");
  }
  const safeBaseSlug = sanitizeFileStem(filename, `flowmusic_${Date.now()}`, /\.(wav|m4a|mp3)$/i);
  if (!dryRun) await waitForSurfacePacing("flowmusic", 8000);
  const cdp = await CdpClient.acquire();
  try {
    let sessionId = null;
    let creditsBefore = null;
    let beforeSongs = null;
    let dryRunResult = null;

    await withBridgeLock("chrome-bridge", { surface: "flowmusic", action: "generate-submit" }, async () => {
      const opened = await attachOrOpenFlowMusic(cdp, { targetUrl: FLOWMUSIC_HOME_URL, wantComposer: true });
      sessionId = opened.sessionId;
      creditsBefore = await readFlowMusicCreditsInTab(cdp, sessionId);
      if (creditsBefore !== null && creditsBefore < 5) {
        throw new BridgeError("INSUFFICIENT_CREDITS", `FlowMusic balance too low (${creditsBefore} credits)`);
      }
      if (5 > maxCredits) {
        throw new BridgeError("CREDIT_LIMIT_EXCEEDED", `Estimated FlowMusic cost (~5 credits) exceeds maxCredits=${maxCredits}`);
      }

      const producerMsg = buildProducerInstruction(prompt, {
        instrumental,
        lyrics,
        styleAttached: false,
        lyricsAttached: false,
      });

      const prep = await cdp.evalJs(
        sessionId,
        `(async () => {
          ${CLICK_RADIX_FN}
          const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
          const setTextarea = (ta, val) => {
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
            if (setter) setter.call(ta, val);
            else ta.value = val;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            ta.dispatchEvent(new Event('change', { bubbles: true }));
          };

          const legacyInst = document.querySelector('button[aria-label="Toggle instrumental mode"]');
          const legacyCompBtn = [...document.querySelectorAll('button, [role="tab"]')].find(
            (b) => vis(b) && /^Compose$/i.test(clean(b.innerText))
          );
          if (legacyInst || legacyCompBtn) {
            if (!legacyInst && legacyCompBtn) {
              legacyCompBtn.click();
              await new Promise((r) => setTimeout(r, 500));
            }
            const instBtn = document.querySelector('button[aria-label="Toggle instrumental mode"]');
            if (instBtn) {
              const isChecked = instBtn.getAttribute('aria-checked') === 'true';
              if (isChecked !== ${JSON.stringify(Boolean(instrumental))}) {
                instBtn.click();
                await new Promise((r) => setTimeout(r, 300));
              }
            }
            const tas = [...document.querySelectorAll('textarea')].filter(vis);
            let soundTa = tas.find((t) => /sound|style|describe|genre|instrument/i.test((t.getAttribute('placeholder') || t.getAttribute('aria-label') || '')));
            if (!soundTa) soundTa = tas[tas.length - 1];
            if (!soundTa) return { ok: false, reason: 'Sound textarea not found in Compose panel' };
            setTextarea(soundTa, ${JSON.stringify(prompt)});
            if (${JSON.stringify(Boolean(!instrumental && lyrics))}) {
              const lyrTa = tas.find((t) => t !== soundTa && /lyric/i.test((t.getAttribute('placeholder') || t.getAttribute('aria-label') || '')));
              if (lyrTa) setTextarea(lyrTa, ${JSON.stringify(lyrics)});
            }
            await new Promise((r) => setTimeout(r, 350));
            const genBtn = [...document.querySelectorAll('button')].find(
              (b) => vis(b) && /^Generate$/i.test(clean(b.innerText)) && !b.disabled
            );
            return {
              ok: true,
              uiMode: 'compose',
              instrumentalChecked: instBtn?.getAttribute('aria-checked') === 'true',
              canGenerate: !!genBtn,
              textareaCount: tas.length,
            };
          }

          // Current FlowMusic Producer UI (/session)
          let sideChatOpened = false;
          if (${JSON.stringify(!dryRun)}) {
            const newSideBtn = [...document.querySelectorAll('button')].find(
              (b) => vis(b) && /new side chat|新建侧边对话/i.test(b.getAttribute('aria-label') || '')
            );
            if (newSideBtn) {
              newSideBtn.click();
              sideChatOpened = true;
              await new Promise((r) => setTimeout(r, 1200));
            }
          }

          const findChatTa = () =>
            [...document.querySelectorAll('textarea')].find(
              (t) => vis(t) && (/^chat message$/i.test(t.getAttribute('aria-label') || '') || /message producer|producer/i.test(t.getAttribute('placeholder') || ''))
            );
          const chatTa = findChatTa();
          if (!chatTa) {
            return { ok: false, reason: 'FlowMusic Producer textarea not found on /session (neither Producer nor legacy Compose UI detected)' };
          }

          // Clear any persisted draft Style/Lyrics chips so prior runs never leak into this prompt
          const clearDraftChips = async () => {
            let removed = 0;
            for (let i = 0; i < 6; i++) {
              const rm = [...document.querySelectorAll('main button, button')].find(
                (b) => vis(b) && (/^remove\\s+(?:style|lyrics)$/i.test(b.getAttribute('aria-label') || '') || /移除(?:风格|歌词)/i.test(b.getAttribute('aria-label') || ''))
              );
              if (!rm) break;
              rm.click();
              removed++;
              await new Promise((r) => setTimeout(r, 220));
            }
            return removed;
          };
          const clearedStaleChips = await clearDraftChips();

          const messageText = ${JSON.stringify(producerMsg)};
          setTextarea(chatTa, messageText);
          await new Promise((r) => setTimeout(r, 350));
          const sendBtn = [...document.querySelectorAll('button')].find(
            (b) => vis(b) && (/^send message$|发送消息|发送/i.test(b.getAttribute('aria-label') || '') || /^send$/i.test(clean(b.innerText)))
          );
          const canGenerate = Boolean(sendBtn && !sendBtn.disabled);
          const textareaCount = [...document.querySelectorAll('textarea')].filter(vis).length;
          if (${JSON.stringify(Boolean(dryRun))}) {
            // Keep dryRun strictly side-effect-free against FlowMusic's persisted draft state
            setTextarea(chatTa, '');
          }
          return {
            ok: true,
            uiMode: 'producer',
            sideChatOpened,
            clearedStaleChips,
            inlinePrompt: true,
            instrumentalRequested: ${JSON.stringify(Boolean(instrumental))},
            hasLyrics: ${JSON.stringify(Boolean(!instrumental && String(lyrics || "").trim()))},
            canGenerate,
            messagePreview: messageText.slice(0, 180),
            textareaCount,
          };
        })()`
      );

      if (!prep?.ok) throw new BridgeError("FLOWMUSIC_PREP_FAILED", prep?.reason || "Failed preparing FlowMusic");
      if (dryRun) {
        dryRunResult = {
          ok: true,
          dryRun: true,
          creditsBefore,
          prep,
          note: "Dry run complete (0 credits spent). Re-run without dryRun=true (CLI: drop --dry-run) to generate.",
        };
        return;
      }

      // Ensure the right-hand Library panel is visible if collapsed so newly generated /song/ links appear
      await cdp
        .evalJs(
          sessionId,
          `(() => {
            const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            if (document.querySelector('a[href*="/song/"]')) return;
            const showLib = [...document.querySelectorAll('button')].find(
              (b) => vis(b) && /^(?:show library|显示库|open library)$/i.test((b.getAttribute('aria-label') || b.innerText || '').trim())
            );
            showLib?.click();
          })()`
        )
        .catch(() => {});

      // Wait until asynchronously loaded Library /song/ links stabilize so late-loading old tracks are not mistaken for new ones
      beforeSongs = new Set();
      let prevCount = -1;
      let stableTicks = 0;
      for (let i = 0; i < 8; i++) {
        const list =
          (await cdp.evalJs(
            sessionId,
            `[...document.querySelectorAll('a[href*="/song/"]')].map((a) => a.getAttribute('href')).filter(Boolean)`
          )) || [];
        for (const h of list) beforeSongs.add(h);
        if (beforeSongs.size === prevCount && (beforeSongs.size > 0 || i >= 3)) {
          stableTicks++;
          if (stableTicks >= 2) break;
        } else {
          prevCount = beforeSongs.size;
          stableTicks = 0;
        }
        await sleep(500);
      }

      await sleep(randomJitterMs(500, 1100));
      const clickedGen = await cdp.evalJs(
        sessionId,
        `(() => {
          const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
          const uiMode = ${JSON.stringify(prep.uiMode || "compose")};
          const btn = uiMode === 'producer'
            ? [...document.querySelectorAll('button')].find(
                (b) => vis(b) && (/^send message$|发送消息|发送/i.test(b.getAttribute('aria-label') || '') || /^send$/i.test(clean(b.innerText))) && !b.disabled
              )
            : [...document.querySelectorAll('button')].find(
                (b) => vis(b) && /^Generate$/i.test(clean(b.innerText)) && !b.disabled
              );
          if (!btn) return false;
          btn.click();
          return true;
        })()`
      );
      if (!clickedGen) {
        throw new BridgeError(
          "FLOWMUSIC_GENERATE_DISABLED",
          prep.uiMode === "producer" ? "Send message button not clickable" : "Generate button not clickable"
        );
      }
      await recordSurfaceAction("flowmusic");
    });

    if (dryRunResult) return dryRunResult;

    // Wait for generated song link or automatic navigation to /song/<uuid> outside global bridge lock
    const deadline = Date.now() + timeoutMs;
    let songHref = null;
    while (Date.now() < deadline) {
      await sleep(3000);
      await cdp.assertNoRecaptchaOrBlock(sessionId);
      const state = await cdp.evalJs(
        sessionId,
        `(() => {
          const all = [...document.querySelectorAll('a[href*="/song/"]')];
          const mainHrefs = all.filter((a) => a.closest('main')).map((a) => a.getAttribute('href'));
          const hrefs = all.map((a) => a.getAttribute('href'));
          return { url: location.href, mainHrefs, hrefs };
        })()`
      );
      if (/\/song\/[0-9a-f-]{36}/i.test(state?.url || "")) {
        songHref = state.url;
        break;
      }
      const added =
        (state?.mainHrefs || []).find((h) => h && !beforeSongs.has(h)) ||
        (state?.hrefs || []).find((h) => h && !beforeSongs.has(h));
      if (added) {
        songHref = added.startsWith("http") ? added : `https://www.flowmusic.app${added}`;
        await cdp.navigateTab(sessionId, songHref);
        break;
      }
    }

    if (!songHref) {
      const lastChatTail = await cdp
        .evalJs(sessionId, `(document.querySelector('main')?.innerText || '').replace(/\\s+/g, ' ').trim().slice(-400)`)
        .catch(() => "");
      throw new BridgeError("FLOWMUSIC_TIMEOUT", `Timed out waiting for generated track (${timeoutMs}ms)`, { lastChatTail });
    }

    await cdp.waitForCondition(
      sessionId,
      `location.pathname.includes('/song/') && [...document.querySelectorAll('button[aria-label^="More options for"]')].some((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; })`,
      { timeoutMs: 90000, pollMs: 600, label: "FlowMusic song page ready" }
    );
    await sleep(3000);

    const absOutDir = path.resolve(outDir || path.join(os.homedir(), ".google-web-bridge", "outputs", "flowmusic"));

    let dl = null;
    let lastMenuErr = null;
    for (let dlAttempt = 0; dlAttempt < 4 && !dl; dlAttempt++) {
      try {
        dl = await downloadSongViaMenu(cdp, sessionId, absOutDir, format);
      } catch (err) {
        lastMenuErr = err;
        if (dlAttempt < 3) await sleep(8000);
      }
    }
    if (dl) {
      const ext = path.extname(dl.path);
      const desired = resolveInsideDir(absOutDir, `${safeBaseSlug}${ext}`);
      if (path.resolve(desired) !== path.resolve(dl.path)) {
        await fsp.rm(desired, { force: true }).catch(() => {});
        await fsp.rename(dl.path, desired);
        dl.path = desired;
        dl.filename = path.basename(desired);
      }
    } else {
      dl = await downloadClipM4aFallback(cdp, sessionId, absOutDir, safeBaseSlug);
      if (lastMenuErr) dl.menuError = lastMenuErr.message;
    }

    const creditsAfter = await readFlowMusicCreditsInTab(cdp, sessionId);

    let masterOut = null;
    let masterResult = null;
    if (master && master.duration) {
      masterOut = master.out || resolveInsideDir(absOutDir, `${safeBaseSlug}_master.wav`);
      masterResult = await runAudioMaster({
        bgm: dl.path,
        vo: master.vo || null,
        sfx: master.sfx || null,
        duration: master.duration,
        out: masterOut,
        bgmTrimDb: master.bgmTrimDb ?? -14.0,
        bgmOnly: Boolean(master.bgmOnly || !master.vo),
      });
    }

    if (sessionKey) {
      await upsertSession(sessionKey, {
        surface: "flowmusic",
        url: songHref,
        artifacts: [dl.path, masterResult?.master?.file && masterOut ? path.resolve(masterOut) : null].filter(Boolean),
      });
    }

    return {
      ok: true,
      songUrl: songHref,
      creditsBefore,
      creditsAfter,
      creditsSpent: creditsBefore !== null && creditsAfter !== null ? creditsBefore - creditsAfter : null,
      download: dl,
      master: masterResult,
    };
  } finally {
    await cdp.release();
  }
}
