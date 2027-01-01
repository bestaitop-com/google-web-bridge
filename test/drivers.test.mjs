import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const sandbox = await fsp.mkdtemp(path.join(os.tmpdir(), "gwb-drivers-"));
const homedir = os.homedir;
os.homedir = () => sandbox;
const { BRIDGE_HOME, readLockStatus } = await import("../src/lib/lock.mjs");
os.homedir = homedir;
assert.equal(BRIDGE_HOME, path.join(sandbox, ".google-web-bridge"));

const { BridgeError, CdpClient } = await import("../src/lib/cdp.mjs");
const { activeGeminiReservations, isTabLeased, reserveGeminiJob, reserveTab } = await import("../src/lib/tab-lease.mjs");
const { getSession } = await import("../src/lib/state.mjs");
const { flowGenerateImage } = await import("../src/drivers/flow.mjs");
const { flowMusicGenerate } = await import("../src/drivers/flowmusic.mjs");
const { uploadFilesToDriveWeb } = await import("../src/drivers/gdrive-web.mjs");
const { runGeminiWeb } = await import("../src/drivers/gemini-web.mjs");
const { inspectNotebook } = await import("../src/drivers/notebook.mjs");

const projectUrl = "https://flow.google.com/project/offline";
const imageArgs = { prompt: "offline", projectUrl, outDir: sandbox, timeoutMs: 1000 };
const sample = path.join(sandbox, "sample.png");

function offline(name, check) {
  test(name, async () => {
    await fsp.mkdir(sandbox, { recursive: true });
    const acquire = CdpClient.acquire;
    const timeout = globalThis.setTimeout;
    const fetch = globalThis.fetch;
    const settings = { GWB_NEW_CHAT_PACING_MS: "0", GWB_MAX_CONCURRENT_TASKS: "1" };
    const prior = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
    const cdp = {
      opened: [],
      async openWorkerTab(url, options) {
        assert.equal(options.lease, true);
        assert.ok(options.tabKey);
        const targetId = "T" + (this.opened.length + 1);
        const releaseLease = await reserveTab(targetId);
        this.opened.push({ url, ...options, targetId });
        return { targetId, sessionId: targetId, releaseLease };
      },
      async waitForCondition() { return true; },
      async assertNoRecaptchaOrBlock() {},
      async clickElement() { return true; },
      async release() {},
    };
    try {
      Object.assign(process.env, settings);
      CdpClient.acquire = async () => cdp;
      globalThis.fetch = async () => assert.fail("unexpected network access");
      // Compress driver pacing and polling delays. Preserve chooser deadlines.
      globalThis.setTimeout = (fn, ms, ...args) => timeout(fn, ms < 15000 ? 1 : ms, ...args);
      await check(cdp);
    } finally {
      CdpClient.acquire = acquire;
      globalThis.fetch = fetch;
      globalThis.setTimeout = timeout;
      for (const [key, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fsp.rm(sandbox, { recursive: true, force: true });
    }
  });
}

offline("a tab has one live owner and a repeated release cannot clear a newer lease", async () => {
  const attempts = await Promise.allSettled([reserveTab("T"), reserveTab("T")]);
  const winners = attempts.filter((attempt) => attempt.status === "fulfilled");
  assert.equal(winners.length, 1);
  assert.equal(attempts.find((attempt) => attempt.status === "rejected").reason.code, "TAB_LEASED");
  await winners[0].value();
  const next = await reserveTab("T");
  await winners[0].value();
  assert.equal(await isTabLeased("T"), true);
  await next();
  assert.equal(await isTabLeased("T"), false);
});

offline("unreadable lease state prevents reuse", async () => {
  await fsp.mkdir(BRIDGE_HOME);
  await fsp.writeFile(path.join(BRIDGE_HOME, "tab-leases.json"), "{");
  assert.equal(await isTabLeased("T"), true);
  await assert.rejects(reserveTab("T"));
});

offline("Notebook hydration failure releases the leased tab", async (cdp) => {
  cdp.waitForCondition = async () => { throw new Error("hydration failed"); };
  await assert.rejects(inspectNotebook({ notebookUrl: "https://gemini.google.com/notebook/test" }), /hydration failed/);
  assert.equal(await isTabLeased("T1"), false);
});

function flowPage(cdp) {
  cdp.clicks = 0;
  cdp.call = async (method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") cdp.clicks++;
  };
  cdp.evalJs = async (sid, expr) => {
    if (expr === "location.href") return projectUrl;
    if (expr.includes("const opts = ")) return { ok: true, quotedCredits: 0 };
    if (expr.includes("Flow prompt input not found")) return { ok: true, cx: 80, cy: 50 };
    if (expr.includes("const el = ")) return { x: 10, y: 20 };
    if (expr.includes('input[type="file"]')) return 0;
    if (expr.includes("const busy = ")) return { busy: false, count: 1 };
    if (expr.includes(".map((i) => i.src.replace")) return [];
    return true;
  };
}

offline("Flow holds its page across a concurrent call, polling and artifact download", async (cdp) => {
  flowPage(cdp);
  const evalJs = cdp.evalJs;
  let polls = 0;
  cdp.evalJs = async (sid, expr) => {
    if (!expr.includes("const fluidTiles")) return evalJs(sid, expr);
    assert.equal((await readLockStatus()).locked, false);
    assert.equal(await isTabLeased("T1"), true);
    if (++polls === 1) {
      await flowGenerateImage({ ...imageArgs, dryRun: true });
      assert.notEqual(cdp.opened[0].tabKey, cdp.opened[1].tabKey);
      assert.equal(await isTabLeased("T2"), false);
      return { hasStop: true, imgs: [] };
    }
    return { hasStop: false, imgs: [{ src: "mock=s0", canon: "mock=s0" }] };
  };
  cdp.downloadSameOriginToFile = async (sid, url, dest) => {
    assert.equal(sid, "T1");
    assert.equal(await isTabLeased(sid), true);
    await fsp.writeFile(dest, "offline");
    return { path: dest, bytes: 7, mime: "image/png" };
  };
  const result = await flowGenerateImage(imageArgs);
  assert.equal(result.images.length, 1);
  assert.equal(cdp.clicks, 1);
  assert.equal(await isTabLeased("T1"), false);
});

for (const failure of ["missing", "unreadable"]) {
  offline("Flow clicks once when generation status is " + failure, async (cdp) => {
    flowPage(cdp);
    cdp.waitForCondition = async (sid, expr, { label }) => {
      if (label !== "Flow generation start") return true;
      if (failure === "unreadable") throw new Error("probe failed");
      return false;
    };
    await assert.rejects(flowGenerateImage(imageArgs), { code: "FLOW_SUBMIT_UNCONFIRMED" });
    assert.equal(cdp.clicks, 1);
    assert.equal(await isTabLeased("T1"), false);
  });
}

function installChooser(cdp, origin, { eventFrame = "top", nextOrigin = origin } = {}) {
  let frameReads = 0;
  let listener;
  cdp.files = [];
  cdp.on = (method, callback) => {
    assert.equal(method, "Page.fileChooserOpened");
    listener = callback;
    return () => { listener = null; };
  };
  cdp.clickElement = async (sid) => {
    if (!listener) return true;
    listener({ frameId: "top", backendNodeId: 12 }, "unrelated");
    listener({ frameId: eventFrame, backendNodeId: 34 }, sid);
    return true;
  };
  cdp.call = async (method, params, sid) => {
    if (method === "Page.getFrameTree") {
      const url = frameReads++ ? nextOrigin : origin;
      return { frameTree: { frame: { id: "top", url } } };
    }
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && listener) {
      await cdp.clickElement(sid);
    }
    if (method === "DOM.setFileInputFiles") cdp.files.push({ sid, ...params });
  };
}

offline("Flow ignores a foreign CDP chooser and binds a file to the original top frame", async (cdp) => {
  await fsp.writeFile(sample, "sample");
  flowPage(cdp);
  installChooser(cdp, projectUrl);
  cdp.waitForCondition = async (sid, expr, { label }) => label !== "Flow generation start";
  await assert.rejects(flowGenerateImage({ ...imageArgs, refImages: [sample] }), { code: "FLOW_SUBMIT_UNCONFIRMED" });
  assert.deepEqual(cdp.files, [{ sid: "T1", backendNodeId: 34, files: [await fsp.realpath(sample)] }]);
});

offline("Flow rejects an origin change between chooser and injection", async (cdp) => {
  await fsp.writeFile(sample, "sample");
  flowPage(cdp);
  installChooser(cdp, projectUrl, { nextOrigin: "https://drive.google.com/" });
  await assert.rejects(flowGenerateImage({ ...imageArgs, refImages: [sample] }), { code: "UPLOAD_ORIGIN_MISMATCH" });
  assert.equal(cdp.files.length, 0);
});

offline("Drive rejects a chooser from an iframe", async (cdp) => {
  await fsp.writeFile(sample, "sample");
  installChooser(cdp, "https://drive.google.com/", { eventFrame: "child" });
  cdp.evalJs = async () => true;
  await assert.rejects(uploadFilesToDriveWeb({ files: [sample], folderPath: "" }), { code: "UPLOAD_FRAME_MISMATCH" });
  assert.equal(cdp.files.length, 0);
  assert.equal(await isTabLeased("T1"), false);
});

offline("FlowMusic preserves a capture failure after one browser download action", async (cdp) => {
  let calls = 0;
  cdp.evalJs = async (sid, expr) => {
    if (expr.includes("const parseCredits")) return 50;
    if (expr.includes("const mainHrefs")) return { url: "https://www.flowmusic.app/song/" + "a".repeat(36) };
    if (expr.includes(".map((a) => a.getAttribute('href'))")) return ["/song/previous"];
    return { ok: true };
  };
  cdp.capturePageDownload = async (sid, dir, trigger) => {
    assert.equal(await isTabLeased(sid), true);
    await trigger();
    calls++;
    throw new BridgeError("CAPTURE_FAILED", "offline failure");
  };
  await assert.rejects(flowMusicGenerate({ prompt: "test", outDir: sandbox }), { code: "CAPTURE_FAILED" });
  assert.equal(calls, 1);
  assert.equal(await isTabLeased("T1"), false);
});

const task = { prompt: "test", sessionKey: "first", mode: "task", wait: false };

offline("Gemini reserves before opening and publishes under lock before the first poll", async (cdp) => {
  cdp.countActiveHeavyGeminiJobs = async () => {
    assert.equal((await readLockStatus()).locked, true);
    return { count: 0, items: [] };
  };
  cdp.openWorkerTab = async (url, { tabKey }) => {
    assert.equal(tabKey, "gemini:first");
    assert.equal((await activeGeminiReservations())[0]?.tabKey, tabKey);
    return { sessionId: "s1", targetId: "T1" };
  };
  cdp.evalJs = async (sid, expr) => {
    if (expr.includes("sendBtn.click()")) return { ok: true };
    if (expr.includes("stillInEditor:")) return { stillInEditor: false };
    if (expr.includes("isStreaming: stopBtn")) return { url: "https://gemini.google.com/app/offline", isStreaming: true };
    return null;
  };
  let checked = false;
  cdp.waitForCondition = async (sid, expr, { label }) => {
    if (!label.includes("URL assignment")) return true;
    assert.equal((await readLockStatus()).locked, false);
    assert.equal((await getSession("first")).mode, "task");
    const blocked = await runGeminiWeb({ ...task, mode: "chat", tool: "deep_research", sessionKey: "second" });
    assert.equal(blocked.status, "concurrency_limited");
    assert.equal(blocked.activeTaskCount, 1);
    checked = true;
    return true;
  };
  assert.equal((await runGeminiWeb(task)).status, "submitted");
  assert.equal(checked, true);
  assert.deepEqual(await activeGeminiReservations(), []);
});

offline("Gemini rechecks capacity after waiting and releases the slot on a failed launch", async (cdp) => {
  const release = await reserveGeminiJob({ tabKey: "gemini:dr", sessionKey: "dr", kind: "deep_research" });
  let checks = 0;
  cdp.countActiveHeavyGeminiJobs = async () => {
    if (++checks === 1) await release();
    return { count: 0, items: [] };
  };
  cdp.openWorkerTab = async () => { throw new Error("tab unavailable"); };
  await assert.rejects(runGeminiWeb({ ...task, wait: true, timeoutMs: 3000 }), /tab unavailable/);
  assert.equal(checks, 2);
  assert.deepEqual(await activeGeminiReservations(), []);
});

offline("Gemini blocks a capped launch when the active count cannot be verified", async (cdp) => {
  cdp.countActiveHeavyGeminiJobs = async () => { throw new Error("unreachable"); };
  await assert.rejects(runGeminiWeb(task), { code: "CONCURRENCY_CHECK_FAILED" });
  assert.equal(cdp.opened.length, 0);
  assert.deepEqual(await activeGeminiReservations(), []);
});
