import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { addPoolRoutes } from './helpers';
import { app } from '../src/index';
import { initDatabase } from '../src/db';
import { encryptSecret, generateVirtualKey } from '../src/crypto';
import { clearRoundRobinCounters, } from '../src/engine/pool';
import { shouldInjectStreamUsage } from '../src/engine/openai_relay';

const enc = new TextEncoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('stream_options.include_usage injection', () => {
  let db: any;
  let virtualKey: string;
  const originalFetch = globalThis.fetch;
  let seenBody: any = null;

  function setProvider(provider: string) {
    db.query("UPDATE upstream_keys SET provider = ? WHERE id = 'k1'").run(provider);
  }

  function call(endpoint: string, body: any) {
    return app.request(`/v1${endpoint}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${virtualKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  beforeEach(() => {
    db = initDatabase(':memory:');
    clearRoundRobinCounters();
    seenBody = null;
    const vk = generateVirtualKey();
    virtualKey = vk.fullKey;
    const now = Date.now();
    db.query(`INSERT INTO pools (id, name, created_at, updated_at) VALUES ('default', 'Default', ?, ?)`).run(now, now);
    db.query(`
      INSERT INTO virtual_keys (id, name, key_hash, key_prefix, pool_id, rate_limit_rpm, budget_monthly_usd,
        current_spend_usd, spend_reset_at, is_active, created_at, updated_at)
      VALUES ('vk1', 'K', ?, ?, 'default', 0, 100, 0, ?, 1, ?, ?)
    `).run(vk.keyHash, vk.keyPrefix, now, now, now);
    db.query(`
      INSERT INTO upstream_keys (id, pool_id, provider, name, base_url, encrypted_key, is_active, cooldown_until, fail_count, supported_schemas, created_at, updated_at)
      VALUES ('k1', 'default', 'openai', 'K', 'https://mock.api.com/v1', ?, 1, 0, 0, '["*"]', ?, ?)
    `).run(encryptSecret('sk-x'), now, now);
    addPoolRoutes(db, 'default', ['k1']);
    globalThis.fetch = (async (_u: any, init: any) => {
      seenBody = JSON.parse(init.body);
      const frames = [
        { id: 'c', model: 'gpt-4o', choices: [{ index: 0, delta: { content: 'Hi there' } }] },
        { id: 'c', model: 'gpt-4o', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        { id: 'c', model: 'gpt-4o', choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } },
      ];
      const payload = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n';
      // split mid-event to exercise buffering
      const bytes = enc.encode(payload);
      const mid = Math.floor(bytes.length / 2);
      const body = new ReadableStream({
        async start(controller) {
          controller.enqueue(bytes.slice(0, mid));
          await sleep(5);
          controller.enqueue(bytes.slice(mid));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as any;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('injects include_usage on chat streams and strips the usage-only chunk, still billing from it', async () => {
    const res = await call('/chat/completions', { model: 'gpt-4o', stream: true, messages: [{ role: 'user', content: 'x' }] });
    const text = await res.text();
    expect(seenBody.stream_options).toEqual({ include_usage: true });
    expect(text).toContain('Hi there');
    expect(text).not.toContain('"usage"');
    expect(text).toContain('[DONE]');
    await sleep(20);
    const log = db.query('SELECT * FROM request_logs').get() as any;
    expect(log.prompt_tokens).toBe(7);
    expect(log.completion_tokens).toBe(3);
  });

  it('forwards the usage chunk when the client asked for include_usage:true', async () => {
    const res = await call('/chat/completions', { model: 'gpt-4o', stream: true, stream_options: { include_usage: true }, messages: [] });
    const text = await res.text();
    expect(seenBody.stream_options).toEqual({ include_usage: true });
    expect(text).toContain('"usage"');
  });

  it('merges include_usage:true into client stream_options and hides the chunk when the client did not ask for usage', async () => {
    const res = await call('/chat/completions', { model: 'gpt-4o', stream: true, stream_options: { include_obfuscation: false }, messages: [] });
    const text = await res.text();
    expect(seenBody.stream_options).toEqual({ include_obfuscation: false, include_usage: true });
    expect(text).not.toContain('"usage"');
  });

  it('cannot be used to dodge billing with include_usage:false', async () => {
    const res = await call('/chat/completions', { model: 'gpt-4o', stream: true, stream_options: { include_usage: false }, messages: [] });
    const text = await res.text();
    expect(seenBody.stream_options.include_usage).toBe(true);
    expect(text).toContain('Hi there');
    expect(text).not.toContain('"usage"');
    await sleep(20);
    const log = db.query('SELECT * FROM request_logs').get() as any;
    expect(log.prompt_tokens).toBe(7);
    expect(log.completion_tokens).toBe(3);
    expect(log.total_tokens).toBe(10);
  });

  it('never injects for /responses or /embeddings', async () => {
    await (await call('/responses', { model: 'gpt-4o', stream: true, input: 'x' })).text();
    expect(seenBody.stream_options).toBeUndefined();
    await (await call('/embeddings', { model: 'gpt-4o', stream: true, input: 'x' })).text();
    expect(seenBody.stream_options).toBeUndefined();
  });

  it('does not inject for unknown or custom providers', async () => {
    setProvider('my-custom-llm');
    const res = await call('/chat/completions', { model: 'gpt-4o', stream: true, messages: [] });
    await res.text();
    expect(seenBody.stream_options).toBeUndefined();
  });

  it('decision helper', () => {
    expect(shouldInjectStreamUsage('/chat/completions', true, 'openai')).toBe(true);
    expect(shouldInjectStreamUsage('/chat/completions', true, 'fireworks-ai')).toBe(true);
    expect(shouldInjectStreamUsage('/chat/completions', false, 'openai')).toBe(false);
    expect(shouldInjectStreamUsage('/responses', true, 'openai')).toBe(false);
    expect(shouldInjectStreamUsage('/chat/completions', true, 'custom')).toBe(false);
  });
});
