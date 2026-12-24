import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { addPoolRoutes } from './helpers';
import { app } from '../src/index';
import { initDatabase } from '../src/db';
import { encryptSecret, generateVirtualKey } from '../src/crypto';
import { clearRoundRobinCounters } from '../src/engine/pool';

describe('Access hardening: model, allowlists, pools', () => {
  let db: any;
  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;

  function makeKey(id: string, opts: { allowedModels?: string | null; allowedPools?: string | null; poolId?: string | null } = {}) {
    const vk = generateVirtualKey();
    const now = Date.now();
    db.query(`
      INSERT INTO virtual_keys (id, name, key_hash, key_prefix, rate_limit_rpm, budget_monthly_usd,
        current_spend_usd, spend_reset_at, allowed_pools, allowed_models, pool_id, is_active, created_at, updated_at)
      VALUES (?, ?, ?, ?, 0, 100, 0, ?, ?, ?, ?, 1, ?, ?)
    `).run(id, id, vk.keyHash, vk.keyPrefix, now, opts.allowedPools ?? null, opts.allowedModels ?? null, opts.poolId === undefined ? 'default' : opts.poolId, now, now);
    return vk.fullKey;
  }

  function post(key: string, body: any) {
    return app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  beforeEach(() => {
    db = initDatabase(':memory:');
    clearRoundRobinCounters();
    upstreamCalls = 0;
    const now = Date.now();
    db.query(`INSERT INTO pools (id, name, created_at, updated_at) VALUES ('default', 'Default', ?, ?)`).run(now, now);
    db.query(`
      INSERT INTO upstream_keys (id, pool_id, provider, name, base_url, encrypted_key, is_active, cooldown_until, fail_count, discovered_models, created_at, updated_at)
      VALUES ('k-up-1', 'default', 'openai', 'OpenAI', 'https://mock.api.com/v1', ?, 1, 0, 0, '["gpt-4o","gpt-4o-mini","claude-3-5-sonnet"]', ?, ?)
    `).run(encryptSecret('sk-x'), now, now);
    addPoolRoutes(db, 'default', ['k-up-1']);
    globalThis.fetch = (async () => {
      upstreamCalls++;
      return new Response(JSON.stringify({
        id: 'x', object: 'chat.completion', model: 'gpt-4o',
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as any;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('returns 400 invalid_request_error when model is missing', async () => {
    const key = makeKey('vk1');
    const res = await post(key, { messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(400);
    const json: any = await res.json();
    expect(json.error.type).toBe('invalid_request_error');
    expect(json.error.param).toBe('model');
    expect(upstreamCalls).toBe(0);
  });

  it('rejects wildcard and reserved model names from clients even on allowlisted keys', async () => {
    const key = makeKey('vk-wild', { allowedModels: '["gpt-4o*"]' });
    for (const m of ['*', 'gpt-*', 'unknown', 'UNKNOWN', ' ', '']) {
      const res = await post(key, { model: m, messages: [] });
      expect(res.status).toBe(400);
      const json: any = await res.json();
      expect(json.error.type).toBe('invalid_request_error');
    }
    expect(upstreamCalls).toBe(0);
    const ok = await post(key, { model: 'gpt-4o-mini', messages: [] });
    expect(ok.status).toBe(200);
    for (const m of ['*', 'gpt-*', 'unknown']) {
      const r = await app.request(`/v1/models/${encodeURIComponent(m)}`, { headers: { Authorization: `Bearer ${key}` } });
      expect(r.status).toBe(400);
    }
  });

  it('returns 400 when model is not a string', async () => {
    const key = makeKey('vk1');
    const res = await post(key, { model: 123, messages: [] });
    expect(res.status).toBe(400);
  });

  it('fails closed on malformed allowed_models JSON', async () => {
    const key = makeKey('vk1', { allowedModels: '{not json' });
    const res = await post(key, { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(403);
    expect(upstreamCalls).toBe(0);
  });

  it('fails closed on non-array allowed_models JSON', async () => {
    const key = makeKey('vk1', { allowedModels: '"gpt-4o"' });
    const res = await post(key, { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(403);
  });

  it('a malformed legacy allowed_pools value grants no pool', async () => {
    const key = makeKey('vk1', { allowedPools: '[broken', poolId: null });
    const res = await post(key, { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(403);
    expect(upstreamCalls).toBe(0);
  });

  it('refuses a key without a pool instead of falling back to the first pool', async () => {
    for (const [id, opts] of [['vk1', { poolId: null }], ['vk2', { poolId: null, allowedPools: '["default"]' }]] as const) {
      const key = makeKey(id, opts);
      const res = await post(key, { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
      expect(res.status).toBe(403);
      const json: any = await res.json();
      expect(json.error.code).toBe('no_pool_assigned');
      expect(json.error.type).toBe('permission_error');
    }
    expect(upstreamCalls).toBe(0);
  });

  it('refuses a key whose pool no longer exists', async () => {
    db.run('PRAGMA foreign_keys = OFF');
    const key = makeKey('vk1', { poolId: 'deleted-pool' });
    db.run('PRAGMA foreign_keys = ON');
    const res = await post(key, { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error.code).toBe('pool_not_found');
    expect(upstreamCalls).toBe(0);
  });

  it('routes a key through its assigned pool', async () => {
    const key = makeKey('vk1');
    expect((await post(key, { model: 'gpt-4o', messages: [] })).status).toBe(200);
    expect(upstreamCalls).toBe(1);
  });

  it('/v1/models lists concrete ids only for wildcard allowed_models', async () => {
    const key = makeKey('vk1', { allowedModels: '["gpt-4o*","claude-3-5-sonnet"]' });
    const res = await app.request('/v1/models', { headers: { Authorization: `Bearer ${key}` } });
    const json: any = await res.json();
    const ids = json.data.map((m: any) => m.id).sort();
    expect(ids).toEqual(['claude-3-5-sonnet', 'gpt-4o', 'gpt-4o-mini']);
    expect(ids.some((i: string) => i.includes('*'))).toBe(false);
  });

  it('/v1/models/:model honours wildcard allowlist and rejects others', async () => {
    const key = makeKey('vk1', { allowedModels: '["gpt-4o*"]' });
    const ok = await app.request('/v1/models/gpt-4o-mini', { headers: { Authorization: `Bearer ${key}` } });
    expect(ok.status).toBe(200);
    const no = await app.request('/v1/models/claude-3-5-sonnet', { headers: { Authorization: `Bearer ${key}` } });
    expect(no.status).toBe(404);
  });
});
