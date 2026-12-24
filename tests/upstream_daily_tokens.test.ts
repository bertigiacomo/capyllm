import { describe, it, expect, beforeEach } from 'bun:test';
import { getDatabase, initDatabase, calculateNextResetAt } from '../src/db';
import { selectKeyFromPool, getAvailableKeysForPool } from '../src/engine/pool';
import { encryptSecret } from '../src/crypto';
import { addPoolRoutes } from './helpers';
import crypto from 'node:crypto';

describe('Upstream Key Daily Token Limit & Multi-App Token Pooling', () => {
  beforeEach(() => {
    initDatabase(':memory:');
    process.env.CAPY_MASTER_KEY = 'capy-test-master-key-32chars-ok';
    const now = Date.now();
    getDatabase().query(`INSERT INTO pools (id, name, created_at, updated_at) VALUES ('default', 'Default', ?, ?)`).run(now, now);
  });

  function addKey(used: number, resetAt: number): string {
    const db = getDatabase();
    const id = crypto.randomUUID();
    const now = Date.now();
    db.query(`
      INSERT INTO upstream_keys (
        id, provider, name, base_url, encrypted_key, is_active,
        budget_type, budget_cadence, budget_limit, current_spend_tokens, spend_reset_at,
        cooldown_until, fail_count, created_at, updated_at
      ) VALUES (?, 'openai', 'OpenAI Shared 2.5M', 'https://api.openai.com/v1', ?, 1, 'tokens', 'daily', 2500000, ?, ?, 0, 0, ?, ?)
    `).run(id, encryptSecret('sk-test-key'), used, resetAt, now, now);
    addPoolRoutes(db, 'default', [id]);
    return id;
  }

  it('excludes upstream key from selection once its daily token limit is exhausted', () => {
    const db = getDatabase();
    const id = addKey(2490000, calculateNextResetAt('daily', Date.now()));

    // Initial state: 2,490,000 tokens used out of 2,500,000 limit -> available
    let available = getAvailableKeysForPool('default');
    expect(available.length).toBe(1);
    expect(available[0]!.id).toBe(id);

    // Simulate usage passing 2,500,000 tokens
    db.query('UPDATE upstream_keys SET current_spend_tokens = 2500001, updated_at = ? WHERE id = ?').run(Date.now(), id);

    // Now key should be excluded because daily limit is reached
    available = getAvailableKeysForPool('default');
    expect(available.length).toBe(0);
    expect(selectKeyFromPool('default')).toBeNull();
  });

  it('ignores the legacy daily_token_limit columns', () => {
    const db = getDatabase();
    const id = addKey(0, calculateNextResetAt('daily', Date.now()));
    db.query('UPDATE upstream_keys SET budget_limit = 0, daily_token_limit = 100, current_daily_tokens = 500 WHERE id = ?').run(id);
    expect(getAvailableKeysForPool('default').map((k) => k.id)).toEqual([id]);
  });

  it('resets upstream key daily tokens automatically when daily reset timestamp passes', () => {
    const now = Date.now();
    addKey(2500000, now - 1000); // reset time already passed

    // getAvailableKeysForPool detects the expired reset time, zeroes the counter and makes the key available
    const available = getAvailableKeysForPool('default');
    expect(available.length).toBe(1);
    expect(available[0]!.current_spend_tokens).toBe(0);
    expect(available[0]!.spend_reset_at).toBeGreaterThan(now);
  });
});
