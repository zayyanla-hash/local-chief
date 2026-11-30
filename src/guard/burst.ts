export const ACTIVE_HUMAN_LOCK_MS = 10 * 60 * 1000; // 10 minutes
export const TIER1_COOLDOWN_MS = 3 * 60 * 60 * 1000; // 3 hours
export const BURST_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
export const BURST_THRESHOLD_COUNT = 2;

export interface GuardTimingResult {
  blocked: boolean;
  reason?: string;
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function checkActiveHumanLock(
  lastManualReplyIso: string | null | undefined,
  nowMs: number,
): GuardTimingResult {
  const manualMs = parseIsoMs(lastManualReplyIso);
  if (manualMs === null) {
    return { blocked: false };
  }
  const elapsed = nowMs - manualMs;
  if (elapsed >= 0 && elapsed <= ACTIVE_HUMAN_LOCK_MS) {
    return {
      blocked: true,
      reason: `active-human lock (${Math.round(elapsed / 1000)}s since manual reply <= 600s)`,
    };
  }
  return { blocked: false };
}

export function checkTier1Cooldown(
  lastProxyReplyIso: string | null | undefined,
  nowMs: number,
): GuardTimingResult {
  const proxyMs = parseIsoMs(lastProxyReplyIso);
  if (proxyMs === null) {
    return { blocked: false };
  }
  const elapsed = nowMs - proxyMs;
  if (elapsed >= 0 && elapsed < TIER1_COOLDOWN_MS) {
    return {
      blocked: true,
      reason: `tier-1 cooldown active (${Math.round(elapsed / 60000)}m since last auto-reply < 180m)`,
    };
  }
  return { blocked: false };
}

export function checkBurstPause(
  consecutiveInboundIsos: string[] | undefined,
  lastManualReplyIso: string | null | undefined,
  nowMs: number,
): GuardTimingResult {
  if (!consecutiveInboundIsos || consecutiveInboundIsos.length === 0) {
    return { blocked: false };
  }
  const manualMs = parseIsoMs(lastManualReplyIso) ?? -Infinity;
  const recentBurst = consecutiveInboundIsos
    .map((iso) => parseIsoMs(iso))
    .filter((ms): ms is number => ms !== null)
    .filter((ms) => ms > manualMs && nowMs - ms >= 0 && nowMs - ms <= BURST_WINDOW_MS);

  if (recentBurst.length >= BURST_THRESHOLD_COUNT) {
    return {
      blocked: true,
      reason: `burst pause (${recentBurst.length} consecutive inbound messages within 5m without manual reply)`,
    };
  }
  return { blocked: false };
}
