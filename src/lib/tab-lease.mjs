import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { BRIDGE_HOME, isPidAlive, withBridgeLock } from "./lock.mjs";

const LEASES_FILE = path.join(BRIDGE_HOME, "tab-leases.json");

// The CDP client can be shared by several tasks. Ownership is per operation,
// and survives long waits without a timeout that could evict a live owner.
async function liveLeases() {
  let entries;
  try {
    entries = JSON.parse(await fsp.readFile(LEASES_FILE, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  return entries.filter((entry) => {
    if (!Number.isInteger(entry?.pid) || entry.pid <= 0 || !entry.token) {
      throw new Error("Invalid GWB lease record");
    }
    return isPidAlive(entry.pid);
  });
}

async function updateLeases(action, update) {
  return withBridgeLock("tab-leases", { surface: "cdp", action }, async () => {
    const entries = update(await liveLeases());
    const tmp = `${LEASES_FILE}.${process.pid}.tmp`;
    try {
      await fsp.writeFile(tmp, JSON.stringify(entries), "utf8");
      await fsp.rename(tmp, LEASES_FILE);
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  });
}

async function reserve(details) {
  const token = crypto.randomBytes(16).toString("hex");
  await updateLeases("reserve", (entries) => {
    const conflict = entries.some((entry) =>
      details.targetId ? entry.targetId === details.targetId : entry.tabKey === details.tabKey
    );
    if (conflict) {
      const err = new Error("Another task already owns this tab");
      err.code = "TAB_LEASED";
      throw err;
    }
    return [...entries, { ...details, pid: process.pid, token }];
  });
  return () => updateLeases("release", (entries) => entries.filter((entry) => entry.token !== token));
}

export async function isTabLeased(targetId) {
  try {
    return (await liveLeases()).some((entry) => entry.targetId === targetId);
  } catch {
    // An unreadable ownership record cannot establish that a tab is safe to reuse.
    return true;
  }
}

export async function hasActiveTabLeases() {
  try {
    return (await liveLeases()).length > 0;
  } catch {
    // Fail closed: an unreadable lease file must not permit tearing down the shared daemon mid-flight.
    return true;
  }
}

export function reserveTab(targetId) {
  if (!targetId) throw new Error("Missing worker target ID");
  return reserve({ targetId });
}

export function reserveGeminiJob({ tabKey, sessionKey, kind }) {
  return reserve({ tabKey, sessionKey, kind });
}

export async function activeGeminiReservations() {
  return (await liveLeases())
    .filter((entry) => entry.tabKey)
    .map(({ tabKey, sessionKey, kind }) => ({ tabKey, sessionKey, kind }));
}
