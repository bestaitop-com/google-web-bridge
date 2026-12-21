export const DEFAULT_MCP_MAX_SYNC_WAIT_MS = 125000;

export function resolveMcpMaxSyncWaitMs(env = process.env) {
  const raw = Number(env?.GWB_MCP_MAX_SYNC_WAIT_MS);
  if (Number.isFinite(raw) && raw >= 15000) return raw;
  return DEFAULT_MCP_MAX_SYNC_WAIT_MS;
}

export function capMcpWaitArgs(args = {}, { forceCap = false, nowMs = Date.now(), env = process.env } = {}) {
  const maxSyncMs = resolveMcpMaxSyncWaitMs(env);
  const wantsSyncWait = forceCap || args.wait !== false;
  if (!wantsSyncWait) return { effectiveArgs: args, capped: false, maxSyncMs };
  const requested = Number(args.timeoutMs) || 240000;
  if (requested <= maxSyncMs) return { effectiveArgs: args, capped: false, maxSyncMs };
  const deadlineAtMs = nowMs + maxSyncMs;
  return {
    effectiveArgs: { ...args, timeoutMs: maxSyncMs },
    capped: true,
    requestedTimeoutMs: requested,
    maxSyncMs,
    deadlineAtMs,
  };
}

export function withMcpTimeoutHandoff(cap, res, { surface = "Gemini Web" } = {}) {
  if (cap?.capped && res && res.status === "timeout") {
    return {
      ...res,
      handedOffBeforeMcpTimeout: true,
      mcpSyncWaitCapMs: cap.maxSyncMs,
      note: `Returned cleanly before MCP 180s RPC timeout (capped sync wait at ${Math.round(cap.maxSyncMs / 1000)}s); session is saved and still running on ${surface}. ${res.note || ""}`.trim(),
    };
  }
  return res;
}
