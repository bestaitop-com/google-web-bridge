import crypto from "node:crypto";
import { BridgeError, CdpClient, assertUploadFrame, validateUploadFiles } from "./cdp.mjs";

// Save the lease immediately on allocation, before driver-specific hydration.
// Keep it through polling and artifact handling, outside the short submission lock.
export async function withWorkerTask(surface, run) {
  const cdp = await CdpClient.acquire();
  let worker;
  const openTab = async (url, options = {}) => {
    worker = await cdp.openWorkerTab(url, {
      tabKey: `${surface}:${crypto.randomBytes(8).toString("hex")}`,
      ...options,
      lease: true,
    });
    return worker;
  };
  try {
    return await run(cdp, openTab);
  } finally {
    try {
      await worker?.releaseLease?.();
    } finally {
      await cdp.release();
    }
  }
}

// The listener must accept events from its own CDP session only. Pin the
// chooser to the top frame observed before the click and re-check the live page.
export async function setChooserFiles(cdp, sessionId, { expectedOrigin, frameId, chooser, files }) {
  if (!frameId || chooser?.frameId !== frameId) {
    throw new BridgeError("UPLOAD_FRAME_MISMATCH", "The file chooser belongs to another frame");
  }
  if (!Number.isSafeInteger(chooser.backendNodeId) || chooser.backendNodeId <= 0) {
    throw new BridgeError("FILE_INPUT_NOT_FOUND", "The file chooser has no valid file input");
  }
  await assertUploadFrame(cdp, sessionId, expectedOrigin, frameId);
  const checkedFiles = validateUploadFiles(files);
  await cdp.call("DOM.setFileInputFiles", { backendNodeId: chooser.backendNodeId, files: checkedFiles }, sessionId);
  return checkedFiles;
}
