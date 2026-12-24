import { describe, it, expect, beforeEach } from 'bun:test';
import { initDatabase, resetExpiredBudgets, getBudgetDayStart } from '../src/db';

describe('resetExpiredBudgets', () => {
  let db: any;
  beforeEach(() => {
    db = initDatabase(':memory:');
  });

  it('zeroes expired daily counters on idle upstream keys and reschedules the reset', () => {
    const now = Date.now();
    db.run(
      `INSERT INTO upstream_keys (id, pool_id, provider, name, base_url, encrypted_key, is_active, daily_token_limit,
        current_daily_tokens, current_spend_tokens, spend_reset_at, daily_tokens_reset_at, budget_cadence, created_at, updated_at)
       VALUES ('k1','default','openai','k','http://x','enc',1,2500000,22617,22617,?,?, 'daily', ?, ?)`,
      [now - 1000, now - 1000, now, now]
    );
    resetExpiredBudgets(now);
    const row = db.query('SELECT * FROM upstream_keys WHERE id = ?').get('k1') as any;
    expect(row.current_daily_tokens).toBe(0);
    expect(row.current_spend_tokens).toBe(0);
    expect(row.spend_reset_at).toBeGreaterThan(now);
  });

  it('leaves counters alone before the reset time', () => {
    const now = Date.now();
    db.run(
      `INSERT INTO upstream_keys (id, pool_id, provider, name, base_url, encrypted_key, is_active, daily_token_limit,
        current_daily_tokens, current_spend_tokens, spend_reset_at, daily_tokens_reset_at, budget_cadence, created_at, updated_at)
       VALUES ('k2','default','openai','k','http://x','enc',1,2500000,500,500,?,?, 'daily', ?, ?)`,
      [now + 60000, now + 60000, now, now]
    );
    resetExpiredBudgets(now);
    expect((db.query('SELECT current_daily_tokens c FROM upstream_keys WHERE id = ?').get('k2') as any).c).toBe(500);
  });

  it('getBudgetDayStart never returns a future time', () => {
    const now = Date.now();
    const start = getBudgetDayStart(now);
    expect(start).toBeLessThanOrEqual(now);
    expect(now - start).toBeLessThan(25 * 3600 * 1000);
  });
});
