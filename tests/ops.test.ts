import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { addPoolRoutes } from './helpers';
import { Database } from 'bun:sqlite';
import { runMigrations } from '../src/db/migrate';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { app } from '../src/index';
import { initDatabase } from '../src/db';
import { encryptSecret, generateVirtualKey } from '../src/crypto';
import { clearRoundRobinCounters } from '../src/engine/pool';
import { runMaintenanceSweep, resetMaintenanceState, PRUNE_BATCH_SIZE } from '../src/engine/maintenance';
import { resetRateLimitState, recordTokens } from '../src/engine/ratelimit';
import { resetMetrics } from '../src/engine/metrics';
import { createTestSessionCookie } from '../src/auth/session';

const envKeys = ['CAPY_METRICS_TOKEN', 'CAPY_MAX_BODY_MB', 'CAPY_LOG_RETENTION_DAYS'];
const saved: Record<string, string | undefined> = {};

describe('Ops hygiene', () => {
  let db: any;
  const originalFetch = globalThis.fetch;

  function makeVk(id: string, extra: Record<string, any> = {}) {
    const vk = generateVirtualKey();
    const now = Date.now();
    db.query(`
      INSERT INTO virtual_keys (id, name, key_hash, key_prefix, pool_id, rate_limit_rpm, rate_limit_tpm, expires_at, budget_monthly_usd,
        current_spend_usd, spend_reset_at, allowed_models, is_active, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'default', ?, ?, ?, 100, 0, ?, ?, 1, ?, ?)
    `).run(id, id, vk.keyHash, vk.keyPrefix, extra.rpm ?? 0, extra.tpm ?? 0, extra.expires_at ?? null, now, extra.allowed_models ?? null, now, now);
    return vk.fullKey;
  }

  function chat(key: string, model = 'gpt-4o') {
    return app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
    });
  }

  beforeEach(() => {
    for (const k of envKeys) saved[k] = process.env[k];
    db = initDatabase(':memory:');
    clearRoundRobinCounters();
    resetRateLimitState();
    resetMaintenanceState();
    resetMetrics();
    const now = Date.now();
    db.query(`INSERT INTO pools (id, name, created_at, updated_at) VALUES ('default', 'D', ?, ?)`).run(now, now);
    db.query(`
      INSERT INTO upstream_keys (id, pool_id, provider, name, base_url, encrypted_key, is_active, cooldown_until, fail_count, created_at, updated_at)
      VALUES ('k1', 'default', 'openai', 'K', 'https://mock.api.com/v1', ?, 1, 0, 0, ?, ?)
    `).run(encryptSecret('sk-x'), now, now);
    addPoolRoutes(db, 'default', ['k1']);
    globalThis.fetch = (async () => new Response(JSON.stringify({
      id: 'x', model: 'gpt-4o', choices: [{ message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as any;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('GET /ready runs SELECT 1 and /health is unchanged', async () => {
    const r = await app.request('/ready');
    expect(r.status).toBe(200);
    expect((await r.json() as any).status).toBe('ready');
    const h = await app.request('/health');
    expect((await h.json() as any).status).toBe('ok');
  });

  it('/metrics is disabled without a token, protected with one, and exposes counters', async () => {
    delete process.env.CAPY_METRICS_TOKEN;
    expect((await app.request('/metrics')).status).toBe(404);

    process.env.CAPY_METRICS_TOKEN = 'metrics-secret';
    expect((await app.request('/metrics')).status).toBe(401);
    expect((await app.request('/metrics', { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);

    const key = makeVk('vk1');
    expect((await chat(key)).status).toBe(200);
    const res = await app.request('/metrics', { headers: { Authorization: 'Bearer metrics-secret' } });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('capyllm_requests_total{provider="openai",status_class="2xx"} 1');
    expect(text).toContain('capyllm_tokens_total{type="prompt"} 10');
    expect(text).toContain('capyllm_tokens_total{type="completion"} 10');
    expect(text).toContain('capyllm_cost_usd_total');
    expect(text).toContain('capyllm_inflight_requests 0');
    expect(text).toContain('capyllm_upstream_keys_active 1');
  });

  it('rejects oversized /v1 bodies with 413 in OpenAI error format', async () => {
    process.env.CAPY_MAX_BODY_MB = '0.001';
    const key = makeVk('vk1');
    const big = JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'x'.repeat(5000) }] });
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Content-Length': String(big.length) },
      body: big,
    });
    expect(res.status).toBe(413);
    const json: any = await res.json();
    expect(json.error.type).toBe('invalid_request_error');
    expect(json.error.code).toBe('request_too_large');
  });

  it('prunes old request logs in batches and respects CAPY_LOG_RETENTION_DAYS=0', () => {
    const insert = db.query(`
      INSERT INTO request_logs (id, provider, model, prompt_tokens, completion_tokens, total_tokens, cost_usd, latency_ms, status_code, streamed, aborted, endpoint, created_at)
      VALUES (?, 'openai', 'm', 0, 0, 0, 0, 1, 200, 0, 0, '/x', ?)
    `);
    const day = 24 * 3600 * 1000;
    const total = PRUNE_BATCH_SIZE + 5;
    db.transaction(() => {
      for (let i = 0; i < total; i++) insert.run(`old-${i}`, Date.now() - 40 * day);
      insert.run('fresh', Date.now() - 1 * day);
    })();

    process.env.CAPY_LOG_RETENTION_DAYS = '0';
    runMaintenanceSweep();
    expect((db.query('SELECT COUNT(*) AS n FROM request_logs').get() as any).n).toBe(total + 1);

    delete process.env.CAPY_LOG_RETENTION_DAYS; // default 30
    runMaintenanceSweep(); // first batch (full) -> continue on next sweep
    expect((db.query('SELECT COUNT(*) AS n FROM request_logs').get() as any).n).toBe(6);
    runMaintenanceSweep(); // remainder
    expect((db.query('SELECT COUNT(*) AS n FROM request_logs').get() as any).n).toBe(1);
    expect(db.query("SELECT id FROM request_logs").get()).toEqual({ id: 'fresh' });
  });

  it('enforces key expiry with a 401 OpenAI error', async () => {
    const expired = makeVk('vk-exp', { expires_at: Date.now() - 1000 });
    const res = await chat(expired);
    expect(res.status).toBe(401);
    const json: any = await res.json();
    expect(json.error.type).toBe('authentication_error');
    expect(json.error.code).toBe('api_key_expired');

    const valid = makeVk('vk-ok', { expires_at: Date.now() + 60_000 });
    expect((await chat(valid)).status).toBe(200);
  });

  it('enforces a per-minute token limit', async () => {
    const key = makeVk('vk-tpm', { tpm: 30 });
    expect((await chat(key)).status).toBe(200); // 20 tokens
    expect((await chat(key)).status).toBe(200); // 40 tokens now >= 30
    await new Promise((r) => setTimeout(r, 10));
    const res = await chat(key);
    expect(res.status).toBe(429);
    const json: any = await res.json();
    expect(json.error.type).toBe('rate_limit_error');
    expect(json.error.code).toBe('tpm_limit_exceeded');
  });

  it('does not consume RPM quota for rejected requests (disallowed model, invalid model)', async () => {
    const key = makeVk('vk-rpm', { rpm: 2, allowed_models: '["gpt-4o"]' });
    for (let i = 0; i < 5; i++) {
      expect((await chat(key, 'claude-x')).status).toBe(403);
    }
    const bad = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    });
    expect(bad.status).toBe(400);
    expect((await chat(key)).status).toBe(200);
    expect((await chat(key)).status).toBe(200);
    expect((await chat(key)).status).toBe(429);
  });

  it('records tokens in the TPM window helper', () => {
    recordTokens('vk', 0);
    recordTokens(null, 100);
    recordTokens('vk', 5);
  });

  it('admin virtual-key API accepts and returns rate_limit_tpm and expires_at', async () => {
    const cookie = await createTestSessionCookie({ userId: 'u1', email: 'a@b.c', role: 'admin', createdAt: Date.now() });
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
    const exp = Date.now() + 86_400_000;
    const create = await app.request('/api/admin/virtual-keys', {
      method: 'POST', headers, body: JSON.stringify({ name: 'with limits', rate_limit_tpm: 5000, expires_at: exp }),
    });
    expect(create.status).toBe(201);
    const created: any = await create.json();
    expect(created.virtual_key.rate_limit_tpm).toBe(5000);
    expect(created.virtual_key.expires_at).toBe(exp);

    const patch = await app.request(`/api/admin/virtual-keys/${created.virtual_key.id}`, {
      method: 'PATCH', headers, body: JSON.stringify({ rate_limit_tpm: 9000, expires_at: null }),
    });
    expect(patch.status).toBe(200);
    const list: any = await (await app.request('/api/admin/virtual-keys', { headers })).json();
    const row = list.virtual_keys.find((k: any) => k.id === created.virtual_key.id);
    expect(row.rate_limit_tpm).toBe(9000);
    expect(row.expires_at).toBeNull();
  });

  it('moving an upstream key to another pool through pool_id links a pool route at once', async () => {
    const db = initDatabase(':memory:');
    const cookie = await createTestSessionCookie({ userId: 'u1', email: 'a@b.c', role: 'admin', createdAt: Date.now() });
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };
    const now = Date.now();
    db.query("INSERT INTO pools (id, name, created_at, updated_at) VALUES ('pool-move', 'move', ?, ?)").run(now, now);
    db.query(`INSERT INTO upstream_keys (id, provider, name, base_url, encrypted_key, created_at, updated_at)
              VALUES ('key-move', 'openai', 'Move me', 'https://api.openai.com/v1', ?, ?, ?)`).run(encryptSecret('sk-x'), now, now);

    const res = await app.request('/api/admin/keys/key-move', { method: 'PATCH', headers, body: JSON.stringify({ pool_id: 'pool-move' }) });
    expect(res.status).toBe(200);
    const routes = db.query("SELECT * FROM pool_routes WHERE pool_id = 'pool-move' AND upstream_key_id = 'key-move'").all();
    expect(routes.length).toBe(1);

    // Editing the key again does not duplicate the route.
    await app.request('/api/admin/keys/key-move', { method: 'PATCH', headers, body: JSON.stringify({ pool_id: 'pool-move', name: 'Renamed' }) });
    expect(db.query("SELECT COUNT(*) AS n FROM pool_routes WHERE upstream_key_id = 'key-move'").get()).toEqual({ n: 1 });
  });
});
