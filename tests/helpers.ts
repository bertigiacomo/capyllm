import type { Database } from 'bun:sqlite';

/**
 * Fixture helper: link upstream keys to a pool through routes with the given priority
 * (default 0, so keys of the same call share the round robin in the order given).
 */
export function addPoolRoutes(
  db: Database,
  poolId: string,
  keyIds: string[],
  opts: { priority?: number; pattern?: string } = {}
): void {
  const base = Date.now();
  keyIds.forEach((keyId, i) => {
    db.query(
      'INSERT INTO pool_routes (id, pool_id, upstream_key_id, priority, model_pattern, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(`route-${poolId}-${keyId}`, poolId, keyId, opts.priority ?? 0, opts.pattern ?? '*', base + i);
  });
}
