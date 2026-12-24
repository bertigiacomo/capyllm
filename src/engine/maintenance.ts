import { getDatabase, resetExpiredBudgets } from '../db';
import { pruneRateLimitState } from './ratelimit';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const PRUNE_BATCH_SIZE = 1000;

let nextPruneAt = 0;

export function getLogRetentionDays(): number {
  const raw = process.env.CAPY_LOG_RETENTION_DAYS;
  if (raw === undefined || raw === '') return 30;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 30;
}

/** Deletes one small batch of request logs older than the retention window. Returns rows deleted. */
export function pruneOldLogsBatch(now = Date.now(), batchSize = PRUNE_BATCH_SIZE): number {
  const days = getLogRetentionDays();
  if (days === 0) return 0;
  const cutoff = now - days * DAY_MS;
  const res = getDatabase().query(
    'DELETE FROM request_logs WHERE id IN (SELECT id FROM request_logs WHERE created_at < ? LIMIT ?)'
  ).run(cutoff, batchSize);
  return Number((res as any).changes || 0);
}

/**
 * Runs from the periodic (60s) sweep. Log pruning is attempted at most once per hour; if a run
 * deleted a full batch (backlog) the next sweep continues, otherwise the next run is in an hour.
 */
export function runMaintenanceSweep(now = Date.now()): void {
  try {
    pruneRateLimitState();
  } catch {}
  // Zero expired periodic budget counters so idle keys never show stale usage
  try {
    resetExpiredBudgets(now);
  } catch {}
  if (getLogRetentionDays() === 0) return;
  if (now < nextPruneAt) return;
  try {
    const deleted = pruneOldLogsBatch(now);
    nextPruneAt = deleted >= PRUNE_BATCH_SIZE ? 0 : now + HOUR_MS;
  } catch (err) {
    console.error('[CapyLLM Log Pruning Error]:', err);
    nextPruneAt = now + HOUR_MS;
  }
}

export function resetMaintenanceState(): void {
  nextPruneAt = 0;
}
