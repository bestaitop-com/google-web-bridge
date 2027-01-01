import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const BRIDGE_HOME = process.env.GWB_HOME || path.join(os.homedir(), ".google-web-bridge");
const LOCK_DIR = path.join(BRIDGE_HOME, "locks");

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function randomJitterMs(minMs = 600, maxMs = 1800) {
  const lo = Math.max(0, Math.floor(minMs));
  const hi = Math.max(lo, Math.floor(maxMs));
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

export function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

const inProcessQueues = new Map();

function runInProcessQueue(lockName, fn) {
  const prev = inProcessQueues.get(lockName) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {}).finally(() => {
    if (inProcessQueues.get(lockName) === tail) {
      inProcessQueues.delete(lockName);
    }
  });
  inProcessQueues.set(lockName, tail);
  return run;
}

/**
 * Cross-process atomic lock backed by O_EXCL lockfile + in-process FIFO queue.
 * Includes lock heartbeat (utimes) so long tasks never get falsely expired, and atomic rename
 * reclamation so two waiters never delete each other's newly acquired lock.
 */
export async function withBridgeLock(
  lockName,
  meta,
  fn,
  { waitTimeoutMs = 180000, staleMs = 90000, pollMs = 300 } = {}
) {
  return runInProcessQueue(lockName, async () => {
    await fsp.mkdir(LOCK_DIR, { recursive: true });
    const safeLock = String(lockName || "chrome-bridge").replace(/[^\w.-]+/g, "_");
    const lockPath = path.join(LOCK_DIR, `${safeLock}.lock`);
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const deadline = Date.now() + waitTimeoutMs;
    let acquired = false;

    while (!acquired) {
      const payload = JSON.stringify({
        token,
        pid: process.pid,
        surface: meta?.surface || "unknown",
        action: meta?.action || "unknown",
        acquiredAt: new Date().toISOString(),
      });
      try {
        const fh = await fsp.open(lockPath, "wx");
        try {
          await fh.writeFile(payload, "utf8");
        } finally {
          await fh.close();
        }
        acquired = true;
        break;
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;

        let holder = null;
        let ageMs = 0;
        try {
          const st = await fsp.stat(lockPath);
          ageMs = Date.now() - st.mtimeMs;
          holder = JSON.parse(await fsp.readFile(lockPath, "utf8"));
        } catch {
          // Lock disappeared or mid-write; retry next tick
        }

        const deadOwner = holder?.pid && !isPidAlive(holder.pid);
        if (deadOwner || ageMs > staleMs) {
          // Atomic rename ensures only ONE contender can reclaim a dead/stale lockfile
          const deadPath = `${lockPath}.dead.${token}`;
          try {
            await fsp.rename(lockPath, deadPath);
            await fsp.rm(deadPath, { force: true }).catch(() => {});
            continue;
          } catch {
            // Another waiter already reclaimed or lock updated; retry next tick
          }
        }

        if (Date.now() >= deadline) {
          const lockErr = new Error(
            `Timed out waiting for bridge lock "${lockName}" after ${waitTimeoutMs}ms. ` +
              `Current holder: pid=${holder?.pid ?? "?"} surface=${holder?.surface ?? "?"} action=${holder?.action ?? "?"} since=${holder?.acquiredAt ?? "?"}`
          );
          lockErr.code = "LOCK_TIMEOUT";
          throw lockErr;
        }
        await sleep(pollMs);
      }
    }

    const heartbeat = setInterval(() => {
      const now = new Date();
      fsp.utimes(lockPath, now, now).catch(() => {});
    }, 15000);
    if (typeof heartbeat.unref === "function") heartbeat.unref();

    try {
      return await fn();
    } finally {
      clearInterval(heartbeat);
      try {
        const raw = await fsp.readFile(lockPath, "utf8");
        const cur = JSON.parse(raw);
        if (cur.token === token) {
          await fsp.rm(lockPath, { force: true });
        }
      } catch {
        // Already removed or replaced
      }
    }
  });
}

export async function readLockStatus(lockName = "chrome-bridge") {
  const lockPath = path.join(LOCK_DIR, `${lockName}.lock`);
  if (!fs.existsSync(lockPath)) {
    return { locked: false };
  }
  try {
    const data = JSON.parse(await fsp.readFile(lockPath, "utf8"));
    return { locked: true, alive: isPidAlive(data.pid), ...data };
  } catch {
    return { locked: false };
  }
}
