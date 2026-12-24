import type { VirtualKey } from '../db';

/**
 * In-memory sliding-window limiters for virtual keys (per process, reset on restart).
 * RPM: request timestamps. TPM: (timestamp, tokens) pairs recorded when a request finishes.
 */
const WINDOW_MS = 60_000;

const rpmWindows = new Map<string, number[]>();
const tpmWindows = new Map<string, { ts: number; tokens: number }[]>();

function recentRpm(keyId: string, now: number): number[] {
  const windowStart = now - WINDOW_MS;
  return (rpmWindows.get(keyId) || []).filter((ts) => ts > windowStart);
}

/** True when the key has already used its per-minute request quota (does not consume). */
export function rpmExceeded(vk: Pick<VirtualKey, 'id' | 'rate_limit_rpm'>): boolean {
  if (!(vk.rate_limit_rpm > 0)) return false;
  return recentRpm(vk.id, Date.now()).length >= vk.rate_limit_rpm;
}

/**
 * Consumes one request from the RPM quota. Returns false (without consuming) when the quota is
 * exhausted. Called only once a request passed validation, so rejected requests cost nothing.
 */
export function consumeRpm(vk: Pick<VirtualKey, 'id' | 'rate_limit_rpm'>): boolean {
  if (!(vk.rate_limit_rpm > 0)) return true;
  const now = Date.now();
  const history = recentRpm(vk.id, now);
  if (history.length >= vk.rate_limit_rpm) {
    rpmWindows.set(vk.id, history);
    return false;
  }
  history.push(now);
  rpmWindows.set(vk.id, history);
  return true;
}

/** Tokens consumed by the key within the last minute. */
export function tokensInWindow(keyId: string, now = Date.now()): number {
  const windowStart = now - WINDOW_MS;
  let sum = 0;
  for (const e of tpmWindows.get(keyId) || []) {
    if (e.ts > windowStart) sum += e.tokens;
  }
  return sum;
}

/** True when the key has used up its per-minute token quota. */
export function tpmExceeded(vk: Pick<VirtualKey, 'id' | 'rate_limit_tpm'>): boolean {
  if (!(vk.rate_limit_tpm > 0)) return false;
  return tokensInWindow(vk.id) >= vk.rate_limit_tpm;
}

/** Records tokens spent by a finished request against the key's TPM window. */
export function recordTokens(keyId: string | null | undefined, tokens: number): void {
  if (!keyId || !(tokens > 0)) return;
  const now = Date.now();
  const windowStart = now - WINDOW_MS;
  const list = (tpmWindows.get(keyId) || []).filter((e) => e.ts > windowStart);
  list.push({ ts: now, tokens });
  tpmWindows.set(keyId, list);
}

/** Drops expired entries so idle keys do not leak memory. */
export function pruneRateLimitState(): void {
  const now = Date.now();
  const windowStart = now - WINDOW_MS;
  for (const [k, list] of rpmWindows) {
    const kept = list.filter((ts) => ts > windowStart);
    if (kept.length === 0) rpmWindows.delete(k);
    else rpmWindows.set(k, kept);
  }
  for (const [k, list] of tpmWindows) {
    const kept = list.filter((e) => e.ts > windowStart);
    if (kept.length === 0) tpmWindows.delete(k);
    else tpmWindows.set(k, kept);
  }
}

export function resetRateLimitState(): void {
  rpmWindows.clear();
  tpmWindows.clear();
}
