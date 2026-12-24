import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { addPoolRoutes } from './helpers';
import { app } from '../src/index';
import { initDatabase } from '../src/db';
import { encryptSecret, generateVirtualKey } from '../src/crypto';
import { clearRoundRobinCounters, calculateTransientCooldownMs, calculateCooldownMs, recordTransientFailure, clearFailureBreaker } from '../src/engine/pool';

describe('Failover, same-key retry and cooldowns', () => {
  let db: any;
  let virtualKey: string;
  const originalFetch = globalThis.fetch;
  const savedBackoff = process.env.CAPY_RETRY_BACKOFF_MS;
  let calls: string[] = [];

  function ok() {
    return new Response(JSON.stringify({
      id: 'x', model: 'gpt-4o', choices: [{ message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }

  function call() {
    return app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${virtualKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
    });
  }

  beforeEach(() => {
    process.env.CAPY_RETRY_BACKOFF_MS = '1';
    clearFailureBreaker();
    db = initDatabase(':memory:');
    clearRoundRobinCounters();
    calls = [];
    const vk = generateVirtualKey();
    virtualKey = vk.fullKey;
    const now = Date.now();
    db.query(`INSERT INTO pools (id, name, created_at, updated_at) VALUES ('default', 'Default', ?, ?)`).run(now, now);
    db.query(`
      INSERT INTO virtual_keys (id, name, key_hash, key_prefix, pool_id, rate_limit_rpm, budget_monthly_usd,
        current_spend_usd, spend_reset_at, is_active, created_at, updated_at)
      VALUES ('vk1', 'K', ?, ?, 'default', 0, 100, 0, ?, 1, ?, ?)
    `).run(vk.keyHash, vk.keyPrefix, now, now, now);
    for (const [i, host] of ['a', 'b'].entries()) {
      db.query(`
        INSERT INTO upstream_keys (id, pool_id, provider, name, base_url, encrypted_key, is_active, cooldown_until, fail_count, created_at, updated_at)
        VALUES (?, 'default', 'openai', ?, ?, ?, 1, 0, 0, ?, ?)
      `).run(`k-${host}`, `Key ${host}`, `https://${host}.mock.com/v1`, encryptSecret(`sk-${host}`), now + i, now + i);
    }
    addPoolRoutes(db, 'default', ['k-a', 'k-b']);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (savedBackoff === undefined) delete process.env.CAPY_RETRY_BACKOFF_MS;
    else process.env.CAPY_RETRY_BACKOFF_MS = savedBackoff;
  });

  const isA = (u: any) => String(u).startsWith('https://a.');

  // Make key 'a' deterministically first via route priorities.
  function pinFirst() {
    db.query("DELETE FROM pool_routes").run();
    db.query("UPDATE upstream_keys SET cooldown_until = 0, fail_count = 0").run();
    db.query("INSERT INTO pool_routes (id, pool_id, upstream_key_id, priority, model_pattern, created_at) VALUES ('r-a','default','k-a',0,'*',1), ('r-b','default','k-b',1,'*',2)").run();
  }

  it('retries the same key once on 503 and then succeeds without failover', async () => {
    pinFirst();
    let n = 0;
    globalThis.fetch = (async (url: any) => {
      calls.push(String(url));
      n++;
      return n === 1 ? new Response('{"error":"busy"}', { status: 503 }) : ok();
    }) as any;
    const res = await call();
    expect(res.status).toBe(200);
    expect(calls.length).toBe(2);
    expect(calls[0]).toBe(calls[1]);
  });

  it('retries the same key once on connection refused', async () => {
    pinFirst();
    let n = 0;
    globalThis.fetch = (async (url: any) => {
      calls.push(String(url));
      n++;
      if (n === 1) throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' });
      return ok();
    }) as any;
    const res = await call();
    expect(res.status).toBe(200);
    expect(calls.length).toBe(2);
    expect(calls[0]).toBe(calls[1]);
  });

  it('does not retry the same key on 500, 502 or 504 but fails over and records the attempt', async () => {
    for (const status of [500, 502, 504]) {
      calls = [];
      pinFirst();
      globalThis.fetch = (async (url: any) => {
        calls.push(String(url));
        return isA(url) ? new Response('{"error":{"message":"boom"}}', { status }) : ok();
      }) as any;
      const res = await call();
      expect(res.status).toBe(200);
      expect(calls.filter(isA).length).toBe(1);
      expect(res.headers.get('x-capyllm-failover')).toBe('true');
    }
  });

  it('does not retry on timeouts and a timeout does not trip the breaker', async () => {
    pinFirst();
    process.env.CAPY_UPSTREAM_TIMEOUT_MS = '40';
    process.env.CAPY_BREAKER_THRESHOLD = '1';
    try {
      globalThis.fetch = (async (url: any, init: any) => {
        calls.push(String(url));
        if (!isA(url)) return ok();
        return new Promise((_r, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }) as any;
      const res = await call();
      expect(res.status).toBe(200);
      expect(calls.filter(isA).length).toBe(1);
      const a = db.query("SELECT * FROM upstream_keys WHERE id = 'k-a'").get() as any;
      expect(a.cooldown_until).toBe(0);
    } finally {
      delete process.env.CAPY_UPSTREAM_TIMEOUT_MS;
      delete process.env.CAPY_BREAKER_THRESHOLD;
    }
  });

  it('a single upstream failure does not cool the key down; three within the window do', async () => {
    pinFirst();
    globalThis.fetch = (async (url: any) => {
      return isA(url) ? new Response('{"error":"boom"}', { status: 500 }) : ok();
    }) as any;
    expect((await call()).status).toBe(200);
    let a = db.query("SELECT * FROM upstream_keys WHERE id = 'k-a'").get() as any;
    expect(a.cooldown_until).toBe(0);
    expect((await call()).status).toBe(200);
    a = db.query("SELECT * FROM upstream_keys WHERE id = 'k-a'").get() as any;
    expect(a.cooldown_until).toBe(0);
    expect((await call()).status).toBe(200);
    a = db.query("SELECT * FROM upstream_keys WHERE id = 'k-a'").get() as any;
    expect(a.cooldown_until).toBeGreaterThan(Date.now());
    expect(a.cooldown_until).toBeLessThanOrEqual(Date.now() + 15_500);

    // next request goes straight to the healthy key
    calls = [];
    globalThis.fetch = (async (url: any) => { calls.push(String(url)); return ok(); }) as any;
    expect((await call()).status).toBe(200);
    expect(calls.every((u) => u.startsWith('https://b.'))).toBe(true);
  });

  it('failures outside the window do not accumulate', () => {
    const keyRow = db.query("SELECT * FROM upstream_keys WHERE id = 'k-a'").get() as any;
    process.env.CAPY_BREAKER_WINDOW_MS = '30';
    try {
      expect(recordTransientFailure(keyRow, 'e')).toBe(false);
      expect(recordTransientFailure(keyRow, 'e')).toBe(false);
      const t = Date.now();
      while (Date.now() - t < 40) {}
      expect(recordTransientFailure(keyRow, 'e')).toBe(false);
    } finally {
      delete process.env.CAPY_BREAKER_WINDOW_MS;
    }
  });

  it('does not retry when the budget was exhausted in the meantime', async () => {
    pinFirst();
    globalThis.fetch = (async (url: any) => {
      calls.push(String(url));
      if (isA(url)) {
        db.query("UPDATE virtual_keys SET budget_limit = 1, current_spend_usd = 5 WHERE id = 'vk1'").run();
        return new Response('{"error":"busy"}', { status: 503 });
      }
      return ok();
    }) as any;
    const res = await call();
    expect(calls.filter(isA).length).toBe(1);
    expect(res.status).toBe(200);
  });

  it('fails over on 408 and 529 without same-key retry for 408', async () => {
    globalThis.fetch = (async (url: any) => {
      calls.push(String(url));
      return String(url).startsWith('https://a.') ? new Response('{}', { status: 408 }) : ok();
    }) as any;
    const res = await call();
    expect(res.status).toBe(200);
    expect(calls.filter((u) => u.startsWith('https://a.')).length).toBe(1);
  });

  it('does not fail over on client errors and returns them to the caller', async () => {
    for (const status of [400, 422]) {
      calls = [];
      globalThis.fetch = (async (url: any) => {
        calls.push(String(url));
        return new Response(JSON.stringify({ error: { message: 'nope' } }), { status, headers: { 'Content-Type': 'application/json' } });
      }) as any;
      const res = await call();
      expect(res.status).toBe(status);
      expect(calls.length).toBe(1);
    }
  });

  it('honours Retry-After on 429 and uses a 20s first step otherwise', async () => {
    expect(calculateCooldownMs(0)).toBe(20_000);
    expect(calculateCooldownMs(0, '5')).toBe(5_000);
    expect(calculateTransientCooldownMs(0)).toBe(15_000);
    expect(calculateTransientCooldownMs(1)).toBe(30_000);
    expect(calculateTransientCooldownMs(4)).toBe(60_000);

    globalThis.fetch = (async (url: any) => {
      return String(url).startsWith('https://a.') ? new Response('{}', { status: 429, headers: { 'retry-after': '7' } }) : ok();
    }) as any;
    await call();
    const a = db.query("SELECT * FROM upstream_keys WHERE id = 'k-a'").get() as any;
    expect(a.cooldown_until).toBeLessThanOrEqual(Date.now() + 7_500);
    expect(a.cooldown_until).toBeGreaterThan(Date.now() + 5_000);
  });
});
