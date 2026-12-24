import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { addPoolRoutes } from './helpers';
import { app } from '../src/index';
import { initDatabase } from '../src/db';
import { encryptSecret, generateVirtualKey } from '../src/crypto';
import { clearRoundRobinCounters } from '../src/engine/pool';
import { clearPricingCache } from '../src/engine/pricing';

const enc = new TextEncoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sse(obj: any) {
  return enc.encode(`data: ${JSON.stringify(obj)}\n\n`);
}
function deltaChunk(text: string) {
  return sse({ id: 'c1', model: 'gpt-4o', choices: [{ index: 0, delta: { content: text } }] });
}

describe('Streaming accounting and timeouts', () => {
  let db: any;
  let virtualKey: string;
  const originalFetch = globalThis.fetch;
  const savedTimeout = process.env.CAPY_UPSTREAM_TIMEOUT_MS;

  beforeEach(() => {
    db = initDatabase(':memory:');
    clearRoundRobinCounters();
    clearPricingCache();
    const vk = generateVirtualKey();
    virtualKey = vk.fullKey;
    const now = Date.now();
    db.query(`INSERT INTO pools (id, name, created_at, updated_at) VALUES ('default', 'Default', ?, ?)`).run(now, now);
    db.query(`
      INSERT INTO virtual_keys (id, name, key_hash, key_prefix, pool_id, rate_limit_rpm, budget_monthly_usd,
        current_spend_usd, spend_reset_at, is_active, created_at, updated_at)
      VALUES ('vk-s', 'S', ?, ?, 'default', 0, 100, 0, ?, 1, ?, ?)
    `).run(vk.keyHash, vk.keyPrefix, now, now, now);
    db.query(`
      INSERT INTO upstream_keys (id, pool_id, provider, name, base_url, encrypted_key, is_active, cooldown_until, fail_count, created_at, updated_at)
      VALUES ('k-s', 'default', 'openai', 'OpenAI', 'https://mock.api.com/v1', ?, 1, 0, 0, ?, ?)
    `).run(encryptSecret('sk-x'), now, now);
    addPoolRoutes(db, 'default', ['k-s']);
    db.query(`
      INSERT INTO model_pricing (id, model, provider, prompt_price_per_1m, completion_price_per_1m, created_at, updated_at)
      VALUES ('p1', 'gpt-4o', 'openai', 1000000, 1000000, ?, ?)
    `).run(now, now);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (savedTimeout === undefined) delete process.env.CAPY_UPSTREAM_TIMEOUT_MS;
    else process.env.CAPY_UPSTREAM_TIMEOUT_MS = savedTimeout;
  });

  function req() {
    return app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${virtualKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', stream: true, messages: [{ role: 'user', content: 'hello there' }] }),
    });
  }

  it('does not cut a stream that lasts longer than the connect timeout', async () => {
    process.env.CAPY_UPSTREAM_TIMEOUT_MS = '150';
    globalThis.fetch = (async (_u: any, init: any) => {
      const body = new ReadableStream({
        async start(controller) {
          for (let i = 0; i < 5; i++) {
            controller.enqueue(deltaChunk('tok '));
            await sleep(80);
          }
          controller.enqueue(sse({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }));
          controller.enqueue(enc.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as any;

    const res = await req();
    const text = await res.text();
    expect(text).toContain('[DONE]');
    await sleep(20);
    const log = db.query('SELECT * FROM request_logs').get() as any;
    expect(log.status_code).toBe(200);
    expect(log.total_tokens).toBe(10);
  });

  it('records the log and bills spend when upstream breaks mid-stream', async () => {
    globalThis.fetch = (async () => {
      let sent = 0;
      const body = new ReadableStream({
        pull(controller) {
          if (sent < 2) {
            controller.enqueue(deltaChunk('partial output text '));
            sent++;
          } else {
            controller.error(new Error('socket hang up'));
          }
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as any;

    const res = await req();
    const text = await res.text();
    expect(text).toContain('partial output text');
    expect(text).toContain('Upstream stream interrupted');
    await sleep(20);

    const logs = db.query('SELECT * FROM request_logs').all() as any[];
    expect(logs.length).toBe(1);
    expect(logs[0].status_code).toBe(502);
    expect(logs[0].completion_tokens).toBeGreaterThan(0);
    expect(logs[0].total_tokens).toBeGreaterThan(0);
    const vk = db.query("SELECT * FROM virtual_keys WHERE id = 'vk-s'").get() as any;
    expect(vk.current_spend_tokens).toBeGreaterThan(0);
    expect(vk.current_spend_usd).toBeGreaterThan(0);
    const pool = db.query("SELECT * FROM pools WHERE id = 'default'").get() as any;
    expect(pool.current_spend_tokens).toBeGreaterThan(0);
  });

  it('logs exactly once with estimated tokens when the client cancels the stream', async () => {
    globalThis.fetch = (async () => {
      const body = new ReadableStream({
        async pull(controller) {
          controller.enqueue(deltaChunk('some streamed words '));
          await sleep(10);
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as any;

    const res = await req();
    const reader = res.body!.getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();
    await sleep(30);

    const logs = db.query('SELECT * FROM request_logs').all() as any[];
    expect(logs.length).toBe(1);
    expect(logs[0].aborted).toBe(1);
    expect(logs[0].status_code).toBe(499);
    expect(logs[0].total_tokens).toBeGreaterThan(0);
    const vk = db.query("SELECT * FROM virtual_keys WHERE id = 'vk-s'").get() as any;
    expect(vk.current_spend_usd).toBeGreaterThan(0);
  });

  it('times out when no first chunk arrives within the connect timeout', async () => {
    process.env.CAPY_UPSTREAM_TIMEOUT_MS = '80';
    globalThis.fetch = (async (_u: any, init: any) => {
      const body = new ReadableStream({
        start(controller) {
          init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as any;

    const res = await req();
    const text = await res.text();
    expect(text).toContain('Upstream stream interrupted');
    await sleep(20);
    const logs = db.query('SELECT * FROM request_logs').all() as any[];
    expect(logs.length).toBe(1);
    expect(logs[0].status_code).toBe(504);
  });
});
