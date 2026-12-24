import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { app } from '../src/index';
import { initDatabase } from '../src/db';
import { encryptSecret, generateVirtualKey } from '../src/crypto';
import { clearFailureBreaker, clearRoundRobinCounters, selectKeyFromPool, singleModelOfPattern } from '../src/engine/pool';
import { createTestSessionCookie } from '../src/auth/session';

/**
 * Pool routing: explicit target model per route, cross-model fallback only towards
 * routes with a known model, round robin per priority level.
 */
describe('pool routing', () => {
  let db: any;
  let virtualKey: string;
  const originalFetch = globalThis.fetch;
  let upstream: { host: string; model: string }[] = [];

  function ok(model: string) {
    return new Response(JSON.stringify({
      id: 'x', model, choices: [{ message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }

  /** Mock upstream: records host and model of every call; hosts in `limited` answer 429. */
  function mockUpstream(limited: string[] = []) {
    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      const host = new URL(String(url)).hostname.split('.')[0]!;
      const model = JSON.parse(String(init?.body || '{}')).model;
      upstream.push({ host, model });
      if (limited.includes(host)) {
        return new Response('{"error":{"message":"rate limited"}}', { status: 429, headers: { 'Retry-After': '30' } });
      }
      return ok(model);
    }) as typeof fetch;
  }

  function chat(model: string) {
    return app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${virtualKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
    });
  }

  function addKey(id: string, provider: string, createdAt: number) {
    db.query(`
      INSERT INTO upstream_keys (id, provider, name, base_url, encrypted_key, is_active, cooldown_until, fail_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, 0, 0, ?, ?)
    `).run(id, provider, `Key ${id}`, `https://${id}.mock.test/v1`, encryptSecret(`sk-${id}`), createdAt, createdAt);
  }

  function addRoute(id: string, key: string, priority: number, pattern: string, target: string | null = null) {
    db.query(`
      INSERT INTO pool_routes (id, pool_id, upstream_key_id, priority, model_pattern, target_model, created_at)
      VALUES (?, 'pool-1', ?, ?, ?, ?, ?)
    `).run(id, key, priority, pattern, target, Date.now());
  }

  async function lastLogError(): Promise<string | null> {
    for (let i = 0; i < 20; i++) {
      const row = db.query('SELECT error_message FROM request_logs ORDER BY created_at DESC LIMIT 1').get() as any;
      if (row) return row.error_message;
      await new Promise((r) => setTimeout(r, 5));
    }
    return null;
  }

  beforeEach(() => {
    db = initDatabase(':memory:');
    clearRoundRobinCounters();
    clearFailureBreaker();
    upstream = [];
    const now = Date.now();
    db.query("INSERT INTO pools (id, name, allow_cross_model_fallback, created_at, updated_at) VALUES ('pool-1', 'main', 0, ?, ?)").run(now, now);
    const vk = generateVirtualKey();
    virtualKey = vk.fullKey;
    db.query(`
      INSERT INTO virtual_keys (id, name, key_hash, key_prefix, pool_id, rate_limit_rpm, is_active, created_at, updated_at)
      VALUES ('vk-1', 'App', ?, ?, 'pool-1', 0, 1, ?, ?)
    `).run(vk.keyHash, vk.keyPrefix, now, now);
    addKey('gem', 'openai', now);
    addKey('groq', 'groq', now + 1);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('fails over between providers that call the same model by different names', async () => {
    // Clients ask for gemini-2.0-flash; when Gemini is rate limited, Groq serves a Llama model.
    addRoute('r-gem', 'gem', 0, 'gemini-2.0-flash');
    addRoute('r-groq', 'groq', 1, 'gemini-2.0-flash', 'meta-llama/llama-4-scout-17b-16e-instruct');
    mockUpstream(['gem']);

    const res = await chat('gemini-2.0-flash');
    expect(res.status).toBe(200);
    expect(upstream).toEqual([
      { host: 'gem', model: 'gemini-2.0-flash' },
      // The explicit target is sent verbatim, vendor prefix included.
      { host: 'groq', model: 'meta-llama/llama-4-scout-17b-16e-instruct' },
    ]);
    expect(res.headers.get('x-capyllm-failover')).toBe('true');
    expect((db.query("SELECT cooldown_until FROM upstream_keys WHERE id = 'gem'").get() as any).cooldown_until).toBeGreaterThan(Date.now());

    // While Gemini cools down, the next request goes straight to Groq.
    upstream = [];
    const again = await chat('gemini-2.0-flash');
    expect(again.status).toBe(200);
    expect(upstream).toEqual([{ host: 'groq', model: 'meta-llama/llama-4-scout-17b-16e-instruct' }]);
  });

  it('without a target model a route calls the requested model, as before', async () => {
    addRoute('r-groq', 'groq', 0, '*');
    mockUpstream();
    const res = await chat('llama-3.3-70b-versatile');
    expect(res.status).toBe(200);
    expect(upstream).toEqual([{ host: 'groq', model: 'llama-3.3-70b-versatile' }]);
  });

  it('cross-model fallback uses a route with a known model and skips the others', async () => {
    db.query("UPDATE pools SET allow_cross_model_fallback = 1 WHERE id = 'pool-1'").run();
    addRoute('r-gem', 'gem', 0, 'gpt-*'); // wildcard and no target: no determinable model
    addRoute('r-groq', 'groq', 1, 'llama-3.3-70b-versatile');
    mockUpstream();

    const res = await chat('mistral-large-latest');
    expect(res.status).toBe(200);
    expect(upstream).toEqual([{ host: 'groq', model: 'llama-3.3-70b-versatile' }]);
  });

  it('cross-model fallback never picks a model on its own and logs why', async () => {
    db.query("UPDATE pools SET allow_cross_model_fallback = 1 WHERE id = 'pool-1'").run();
    db.query(`UPDATE upstream_keys SET discovered_models = '["some-discovered-model"]'`).run();
    addRoute('r-gem', 'gem', 0, 'gpt-*');
    addRoute('r-groq', 'groq', 1, 'llama-*');
    mockUpstream();

    const res = await chat('mistral-large-latest');
    expect(res.status).toBe(503);
    expect(upstream).toEqual([]);
    const body: any = await res.json();
    expect(JSON.stringify(body)).not.toContain('skipped');
    const logged = await lastLogError();
    expect(logged).toContain("Cross-model fallback skipped route 'Key gem' (pattern 'gpt-*'): no target model set");
    expect(logged).toContain("Cross-model fallback skipped route 'Key groq' (pattern 'llama-*'): no target model set");
  });

  it('round robin is kept separately for each priority level', () => {
    const now = Date.now();
    addKey('c', 'openai', now + 2);
    addKey('d', 'openai', now + 3);
    addRoute('r-a', 'gem', 0, '*');
    addRoute('r-b', 'groq', 0, '*');
    addRoute('r-c', 'c', 1, '*');
    addRoute('r-d', 'd', 1, '*');
    const pick = (exclude: string[] = []) => selectKeyFromPool('pool-1', new Set(exclude), 'gpt-4o')!.key.id;

    expect(pick()).toBe('gem');
    expect(pick(['gem', 'groq'])).toBe('c'); // priority 1 starts its own rotation
    expect(pick()).toBe('groq'); // priority 0 continues where it was
    expect(pick(['gem', 'groq'])).toBe('d');
    expect(pick()).toBe('gem');
    expect(pick(['gem', 'groq'])).toBe('c');
  });

  it('reads a single model name out of a route pattern', () => {
    expect(singleModelOfPattern('llama-3.3-70b')).toBe('llama-3.3-70b');
    expect(singleModelOfPattern(' gpt-4o ')).toBe('gpt-4o');
    expect(singleModelOfPattern('gpt-*')).toBeNull();
    expect(singleModelOfPattern('*')).toBeNull();
    expect(singleModelOfPattern('gpt-4o, gpt-4o-mini')).toBeNull();
    expect(singleModelOfPattern('')).toBeNull();
  });

  it('admin API stores target_model, keeps it on reorder and rejects wildcards', async () => {
    const cookie = await createTestSessionCookie({ userId: 'u1', email: 'a@b.c', role: 'admin', createdAt: Date.now() });
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
    const post = (routes: unknown[]) => app.request('/api/admin/pools/pool-1/routes', { method: 'POST', headers, body: JSON.stringify({ routes }) });

    expect((await post([
      { id: 'r1', upstream_key_id: 'gem', priority: 0, model_pattern: 'gemini-2.0-flash' },
      { id: 'r2', upstream_key_id: 'groq', priority: 1, model_pattern: 'gemini-2.0-flash', target_model: 'llama-3.3-70b-versatile' },
    ])).status).toBe(200);

    // Reorder without the field: the target stays.
    expect((await post([
      { id: 'r2', upstream_key_id: 'groq', priority: 0, model_pattern: 'gemini-2.0-flash' },
      { id: 'r1', upstream_key_id: 'gem', priority: 1, model_pattern: 'gemini-2.0-flash' },
    ])).status).toBe(200);
    const list: any = await (await app.request('/api/admin/pools', { headers })).json();
    const routes = list.pools.find((p: any) => p.id === 'pool-1').routes;
    expect(routes.map((r: any) => [r.route_id, r.target_model])).toEqual([['r2', 'llama-3.3-70b-versatile'], ['r1', null]]);

    // An empty value clears it; a wildcard is refused.
    await post([{ id: 'r2', upstream_key_id: 'groq', priority: 0, model_pattern: 'gemini-2.0-flash', target_model: '' }]);
    expect((db.query("SELECT target_model FROM pool_routes WHERE id = 'r2'").get() as any).target_model).toBeNull();
    const bad = await post([{ upstream_key_id: 'groq', priority: 0, model_pattern: '*', target_model: 'llama-*' }]);
    expect(bad.status).toBe(400);
  });

  it('admin API assigns CapyKeys to exactly one existing pool', async () => {
    const cookie = await createTestSessionCookie({ userId: 'u1', email: 'a@b.c', role: 'admin', createdAt: Date.now() });
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
    const create = (body: object) => app.request('/api/admin/virtual-keys', { method: 'POST', headers, body: JSON.stringify(body) });

    const viaList: any = await (await create({ name: 'legacy client', allowed_pools: ['missing', 'pool-1'] })).json();
    expect(viaList.virtual_key.pool_id).toBe('pool-1');
    const stored = db.query('SELECT pool_id, allowed_pools FROM virtual_keys WHERE id = ?').get(viaList.virtual_key.id);
    expect(stored).toEqual({ pool_id: 'pool-1', allowed_pools: null });

    expect((await create({ name: 'bad', pool_id: 'nope' })).status).toBe(400);

    const patch = await app.request(`/api/admin/virtual-keys/${viaList.virtual_key.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ pool_id: 'nope' }),
    });
    expect(patch.status).toBe(400);
    await app.request(`/api/admin/virtual-keys/${viaList.virtual_key.id}`, { method: 'PATCH', headers, body: JSON.stringify({ name: 'renamed' }) });
    expect((db.query('SELECT pool_id FROM virtual_keys WHERE id = ?').get(viaList.virtual_key.id) as any).pool_id).toBe('pool-1');
  });
});
