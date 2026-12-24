import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { addPoolRoutes } from './helpers';
import { app } from '../src/index';
import { initDatabase } from '../src/db';
import { encryptSecret, generateVirtualKey } from '../src/crypto';
import { calculateCost, resolveModelPrice, clearPricingCache, upsertPricingRule } from '../src/engine/pricing';
import { readCacheUsage } from '../src/engine/usage';
import { lookupCatalogPrice } from '../src/services/models_dev';

describe('models.dev catalog pricing and cached input tokens', () => {
  let db: any;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    db = initDatabase(':memory:');
    clearPricingCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('looks up list prices from the catalog when no manual rule exists', () => {
    const cat = lookupCatalogPrice('openai', 'gpt-4o');
    expect(cat).not.toBeNull();
    expect(cat!.inputPer1M).toBe(2.5);
    expect(cat!.outputPer1M).toBe(10);
    expect(cat!.cacheReadPer1M).toBe(1.25);

    const price = resolveModelPrice('gpt-4o', { provider: 'openai' });
    expect(price.promptPer1M).toBe(2.5);
    expect(price.completionPer1M).toBe(10);
    expect(calculateCost('gpt-4o', 1_000_000, 1_000_000, { provider: 'openai' })).toBe(12.5);
  });

  it('keeps manual pricing rules at higher priority than the catalog', () => {
    upsertPricingRule({ model: 'gpt-4o', provider: 'openai', promptPricePer1M: 1, completionPricePer1M: 2 });
    expect(calculateCost('gpt-4o', 1_000_000, 1_000_000, { provider: 'openai' })).toBe(3);
  });

  it('returns zero for models absent from the catalog', () => {
    expect(calculateCost('totally-custom-model-xyz', 1_000_000, 1_000_000, { provider: 'custom' })).toBe(0);
  });

  it('prices cached prompt tokens with the catalog cache_read cost', () => {
    // 600k uncached at 2.5 + 400k cached at 1.25 + 1M output at 10 = 1.5 + 0.5 + 10
    const cost = calculateCost('gpt-4o', 1_000_000, 1_000_000, { provider: 'openai' }, { cachedTokens: 400_000 });
    expect(cost).toBe(12);
  });

  it('prices cached tokens at the full prompt price under a manual rule', () => {
    upsertPricingRule({ model: 'gpt-4o', provider: 'openai', promptPricePer1M: 2, completionPricePer1M: 4 });
    const cost = calculateCost('gpt-4o', 1_000_000, 0, { provider: 'openai' }, { cachedTokens: 500_000 });
    expect(cost).toBe(2);
  });

  it('never prices more cached tokens than prompt tokens', () => {
    const cost = calculateCost('gpt-4o', 1000, 0, { provider: 'openai' }, { cachedTokens: 999_999 });
    expect(cost).toBeCloseTo((1000 / 1_000_000) * 1.25, 6);
  });

  it('keeps free-tier keys at zero', () => {
    const now = Date.now();
    db.query(`INSERT INTO pools (id, name, created_at, updated_at) VALUES ('default', 'D', ?, ?)`).run(now, now);
    db.query(`
      INSERT INTO upstream_keys (id, pool_id, provider, name, base_url, encrypted_key, is_active, is_free_tier, cooldown_until, fail_count, created_at, updated_at)
      VALUES ('k-free', 'default', 'openai', 'Free', 'https://x/v1', ?, 1, 1, 0, 0, ?, ?)
    `).run(encryptSecret('sk'), now, now);
    expect(calculateCost('gpt-4o', 1_000_000, 1_000_000, { provider: 'openai', upstreamKeyId: 'k-free' })).toBe(0);
  });

  it('reads OpenAI, DeepSeek and Anthropic style cache usage', () => {
    expect(readCacheUsage({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40 } })).toEqual({ cached: 40 });
    expect(readCacheUsage({ input_tokens: 100, input_tokens_details: { cached_tokens: 10 } })).toEqual({ cached: 10 });
    expect(readCacheUsage({ prompt_tokens: 100, prompt_cache_hit_tokens: 30 })).toEqual({ cached: 30 });
    expect(readCacheUsage({ input_tokens: 10, cache_read_input_tokens: 80, cache_creation_input_tokens: 10 })).toEqual({ cached: 80, promptOverride: 100 });
    expect(readCacheUsage({ prompt_tokens: 5 })).toBeNull();
  });

  it('bills a relayed request from catalog pricing with cached tokens', async () => {
    const vk = generateVirtualKey();
    const now = Date.now();
    db.query(`INSERT INTO pools (id, name, created_at, updated_at) VALUES ('default', 'D', ?, ?)`).run(now, now);
    db.query(`
      INSERT INTO virtual_keys (id, name, key_hash, key_prefix, pool_id, rate_limit_rpm, budget_monthly_usd, current_spend_usd, spend_reset_at, is_active, created_at, updated_at)
      VALUES ('vk1', 'K', ?, ?, 'default', 0, 100, 0, ?, 1, ?, ?)
    `).run(vk.keyHash, vk.keyPrefix, now, now, now);
    db.query(`
      INSERT INTO upstream_keys (id, pool_id, provider, name, base_url, encrypted_key, is_active, cooldown_until, fail_count, created_at, updated_at)
      VALUES ('k1', 'default', 'openai', 'K', 'https://mock.api.com/v1', ?, 1, 0, 0, ?, ?)
    `).run(encryptSecret('sk-x'), now, now);
    addPoolRoutes(db, 'default', ['k1']);
    globalThis.fetch = (async () => new Response(JSON.stringify({
      id: 'x', model: 'gpt-4o', choices: [{ message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000, prompt_tokens_details: { cached_tokens: 1_000_000 } },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as any;

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${vk.fullKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
    });
    const json: any = await res.json();
    expect(json.capy_meta.cost_usd).toBe(1.25);
    await new Promise((r) => setTimeout(r, 20));
    const row = db.query("SELECT current_spend_usd FROM virtual_keys WHERE id = 'vk1'").get() as any;
    expect(row.current_spend_usd).toBeCloseTo(1.25, 5);
  });
});
