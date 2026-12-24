import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import server, { app } from '../src/index';
import { closeDatabase, getDatabase, initDatabase } from '../src/db';
import { encryptSecret, generateVirtualKey } from '../src/crypto';
import { APP_VERSION } from '../src/version';
import { createTestSessionCookie } from '../src/auth/session';
import { clearFailureBreaker, clearModelCooldowns, clearRoundRobinCounters, matchModelPattern, resolveModelForUpstream } from '../src/engine/pool';
import { calculateCost, clearPricingCache, upsertPricingRule } from '../src/engine/pricing';
import { readCatalog } from '../src/services/models_dev';
import { getAllModelsDevProviders } from '../src/engine/discovery';
import { adaptPayloadForTargetModel } from '../src/engine/model_capabilities';

// Defects found by an independent review before v1.1.0. Each test fails on the code of that time.
const admin = { userId: 'admin', email: 'a@example.com', role: 'admin' as const, createdAt: Date.now() };
const originalFetch = globalThis.fetch;
let db: Database;
let key = '';
let sent: { headers: Record<string, string>; body: any }[] = [];

function mock(handler: (host: string, body: any) => Response) {
  sent = [];
  globalThis.fetch = (async (url: any, init: any) => {
    const body = JSON.parse(init.body);
    sent.push({ headers: init.headers, body });
    return handler(new URL(String(url)).hostname.split('.')[0]!, body);
  }) as any;
}
const ok = () => Response.json({ model: 'm', choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } });
const post = (body: any = {}, headers: Record<string, string> = {}) => app.request('/v1/chat/completions', {
  method: 'POST',
  headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...body }),
});
const asAdmin = async (url: string, method = 'GET', body?: any) => app.request(url, {
  method,
  headers: { cookie: await createTestSessionCookie(admin), 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: body instanceof Uint8Array ? body as any : JSON.stringify(body) }),
});

function seed(target: Database) {
  const now = Date.now();
  const vk = generateVirtualKey();
  key = vk.fullKey;
  target.query("INSERT INTO pools (id, name, created_at, updated_at) VALUES ('p', 'p', ?, ?)").run(now, now);
  target.query(`INSERT INTO virtual_keys (id, name, key_hash, key_prefix, pool_id, rate_limit_rpm, spend_reset_at, is_active, created_at, updated_at)
    VALUES ('vk', 'App', ?, ?, 'p', 0, ?, 1, ?, ?)`).run(vk.keyHash, vk.keyPrefix, now + 1e9, now, now);
  for (const [i, id] of ['a', 'b'].entries()) {
    target.query(`INSERT INTO upstream_keys (id, provider, name, base_url, encrypted_key, is_active, supported_schemas, created_at, updated_at)
      VALUES (?, 'openai', ?, ?, ?, 1, '["chat_completions","responses","embeddings"]', ?, ?)`).run(id, `Key ${id}`, `https://${id}.mock/v1`, encryptSecret('sk-x'), now, now);
    target.query("INSERT INTO pool_routes (id, pool_id, upstream_key_id, priority, model_pattern, created_at) VALUES (?, 'p', ?, ?, '*', ?)").run(`r${id}`, id, i, now);
  }
}

beforeEach(() => {
  clearFailureBreaker();
  clearModelCooldowns();
  clearRoundRobinCounters();
  clearPricingCache();
  db = initDatabase(':memory:');
  seed(db);
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  clearPricingCache();
});

describe('requests', () => {
  it('a stream survives a model that thinks longer than the idle limit', async () => {
    const provider = Bun.serve({
      port: 0,
      idleTimeout: 0,
      fetch: () => new Response(new ReadableStream({
        async start(c) {
          await Bun.sleep(3000);
          c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n'));
          c.close();
        },
      }), { headers: { 'content-type': 'text/event-stream' } }),
    });
    const gateway = Bun.serve({ ...server, port: 0, idleTimeout: 1 });
    db.query('UPDATE upstream_keys SET base_url = ?').run(`http://localhost:${provider.port}/v1`);
    try {
      const res = await fetch(`http://localhost:${gateway.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(await res.text()).toContain('done');
    } finally {
      gateway.stop(true);
      provider.stop(true);
    }
  }, 10_000);

  for (const provider of ['openrouter', 'together', 'custom', 'openai']) {
    it(`does not turn one vendor into another (${provider})`, async () => {
      db.query(`UPDATE upstream_keys SET provider = ?, discovered_models = '["anthropic/claude-opus-4"]'`).run(provider);
      db.query(`UPDATE virtual_keys SET allowed_models = '["openai/*"]'`).run();
      mock(ok);
      await post({ model: 'openai/claude-opus-4' });
      await post({ model: 'openai/anthropic/claude-opus-4' });
      db.query(`UPDATE upstream_keys SET discovered_models = '["some-lab/new-model"]'`).run();
      await post({ model: 'openai/some-lab/new-model' });
      await post({ model: 'openai/new-model' });
      db.query(`UPDATE upstream_keys SET discovered_models = '["claude-opus-4"]'`).run();
      await post({ model: 'openai/claude-opus-4' });
      const models = sent.map((s) => s.body.model);
      expect(models).not.toContain('anthropic/claude-opus-4');
      expect(models).not.toContain('some-lab/new-model');
      expect(models).not.toContain('claude-opus-4');
    });
  }

  it('a key limited to one vendor cannot reach another through its own provider', async () => {
    db.query(`UPDATE upstream_keys SET provider = 'anthropic', discovered_models = '["claude-opus-4"]'`).run();
    db.query(`UPDATE virtual_keys SET allowed_models = '["openai/*"]'`).run();
    mock(ok);
    await post({ model: 'openai/claude-opus-4' });
    expect(sent.map((s) => s.body.model)).not.toContain('claude-opus-4');
  });

  it('still finds the same model filed under the path of the provider', () => {
    const resolve = (model: string, provider: string, found: string) => resolveModelForUpstream(model, provider, JSON.stringify([found]));
    expect(resolve('moonshotai/kimi-k2', 'fireworks', 'accounts/fireworks/models/kimi-k2')).toBe('accounts/fireworks/models/kimi-k2');
    expect(resolve('gemini-4-helium', 'gemini', 'models/gemini-4-helium')).toBe('models/gemini-4-helium');
    expect(resolve('groq/meta-llama/llama-4', 'groq', 'meta-llama/llama-4')).toBe('meta-llama/llama-4');
    expect(resolve('openai/gpt-4o', 'openai', 'gpt-4o')).toBe('gpt-4o');
    expect(resolve('openai/gpt-4o', 'azure', 'gpt-4o')).toBe('gpt-4o');
    for (const vendor of ['gemini', 'mistral', 'xai']) expect(resolve(`${vendor}/anthropic/claude-opus-4`, vendor, 'anthropic/claude-opus-4')).not.toBe('anthropic/claude-opus-4');
    expect(resolve('google/claude-opus-4', 'gemini', 'models/claude-opus-4')).not.toBe('models/claude-opus-4');
    expect(resolve('google/gemini-9-new', 'gemini', 'gemini-9-new')).toBe('gemini-9-new');
  });

  it('"vendor/*" allows only that vendor', async () => {
    expect(matchModelPattern('openai/*', 'openai/gpt-4o')).toBe(true);
    expect(matchModelPattern('openai/*', 'gpt-4o')).toBe(true);
    expect(matchModelPattern('openai/*', 'anthropic/claude-opus-4')).toBe(false);
    expect(matchModelPattern('openai/gpt-*', 'other/gpt-4o')).toBe(false);
    db.query(`UPDATE virtual_keys SET allowed_models = '["openai/*"]'`).run();
    mock(ok);
    expect((await post({ model: 'anthropic/claude-opus-4' })).status).toBe(403);
    expect((await post({ model: 'openai/gpt-4o' })).status).toBe(200);
  });

  it('a maker that also resells others is still one maker', () => {
    for (const other of ['kimi-k3', 'glm-5.2', 'glm-5-2', 'deepseek-v4-flash-0731', 'deepseek-v4-1-flash-1017', 'claude-opus-4', 'gpt-4o']) {
      for (const vendor of ['qwen', 'alibaba', 'mistral', 'mistralai']) expect(matchModelPattern(`${vendor}/*`, other)).toBe(false);
    }
    for (const [vendor, own] of [['qwen', 'qwen3-max'], ['mistral', 'mistral-large-latest'], ['mistralai', 'codestral-latest'], ['moonshotai', 'kimi-k3'], ['z-ai', 'glm-5.2'], ['groq', 'llama-3.3-70b-versatile']] as const) {
      expect([vendor, matchModelPattern(`${vendor}/*`, own)]).toEqual([vendor, true]);
    }
    expect(resolveModelForUpstream('qwen/kimi-k3', 'moonshotai', '["kimi-k3"]')).toBe('qwen/kimi-k3');
    expect(resolveModelForUpstream('openai/gpt-oss-120b', 'groq', '[]')).toBe('openai/gpt-oss-120b');
    upsertPricingRule({ model: 'qwen/*', promptPricePer1M: 0.01, completionPricePer1M: 0.01 });
    expect(calculateCost('kimi-k3', 1e6, 0, { provider: 'moonshotai' })).toBeGreaterThan(1);
  });

  it('a server labelled "openai" gets a name nobody knows as it was written', async () => {
    mock(ok);
    await post({ model: 'openai/claude-99-new' });
    expect(sent.at(-1)!.body.model).toBe('openai/claude-99-new');
    await post({ model: 'openai/gpt-4o' });
    expect(sent.at(-1)!.body.model).toBe('gpt-4o');
    for (const host of ['openai.com.evil.example', 'notapi.openai.com', 'other.openai.com']) {
      db.query('UPDATE upstream_keys SET base_url = ?').run(`https://${host}/v1`);
      await post({ model: 'openai/claude-99-new' });
      expect(sent.at(-1)!.body.model).toBe('openai/claude-99-new');
    }
    for (const host of ['api.openai.com', 'eu.api.openai.com']) {
      db.query('UPDATE upstream_keys SET base_url = ?').run(`https://${host}/v1`);
      await post({ model: 'openai/gpt-99-new' });
      expect(sent.at(-1)!.body.model).toBe('gpt-99-new');
    }
  });

  it('a new key takes the kinds of request the provider says it has', async () => {
    const add = async (answers: Record<string, number>, body: any = {}) => {
      const asked: string[] = [];
      globalThis.fetch = (async (url: any, init: any) => {
        const path = new URL(String(url)).pathname.replace('/v1', '');
        if (init?.method !== 'POST') return Response.json({ data: [{ id: 'm' }] });
        expect(init.body).toBe('{}');
        asked.push(path);
        if (!answers[path]) throw new Error('unreachable');
        return Response.json({ error: {} }, { status: answers[path] });
      }) as any;
      const res = await asAdmin('/api/admin/keys', 'POST', { provider: 'x', name: 'x', base_url: 'https://x.mock/v1', api_key: 'sk-x', ...body });
      expect(res.status).toBe(201);
      return { kinds: ((await res.json()) as any).key.supported_schemas, asked: asked.length };
    };
    const all = ['chat_completions', 'responses', 'embeddings', 'decision'];
    const none = { '/chat/completions': 404, '/responses': 404, '/embeddings': 404, '/systemone': 404 };
    expect((await add({ ...none, '/chat/completions': 400, '/embeddings': 401 })).kinds).toEqual(['chat_completions', 'embeddings']);
    expect((await add({ ...none, '/systemone': 422 })).kinds).toEqual(['decision']);
    // Nothing to learn: better to try than to refuse
    expect((await add(none)).kinds).toEqual(all);
    expect((await add({})).kinds).toEqual(all);
    expect(await add(none, { supported_schemas: ['responses'] })).toEqual({ kinds: ['responses'], asked: 0 });

    const saved = () => JSON.parse((db.query("SELECT supported_schemas s FROM upstream_keys WHERE id = 'a'").get() as any).s);
    const before = saved();
    globalThis.fetch = (async (url: any, init: any) => (init?.method === 'POST'
      ? Response.json({}, { status: String(url).endsWith('/chat/completions') ? 400 : 404 })
      : Response.json({ data: [{ id: 'm' }] }))) as any;
    await asAdmin('/api/admin/keys/a', 'PATCH', { name: 'renamed' });
    expect(saved()).toEqual(before);
    // A saved key never leaves for another server on its own
    expect((await asAdmin('/api/admin/keys/a', 'PATCH', { base_url: 'https://elsewhere.mock/v1' })).status).toBe(400);
    expect((await asAdmin('/api/admin/keys/a', 'PATCH', { base_url: 'http://a.mock/v1' })).status).toBe(400);
    expect(saved()).toEqual(before);
    expect((await asAdmin('/api/admin/keys/a', 'PATCH', { base_url: 'https://a.mock/v2' })).status).toBe(200);
    expect((await asAdmin('/api/admin/keys/a', 'PATCH', { base_url: 'https://elsewhere.mock/v1', api_key: 'sk-y' })).status).toBe(200);
    expect(saved()).toEqual(['chat_completions']);
  });

  it('a broken models.dev answer does not replace the catalog', () => {
    const good = Object.fromEntries(['openai', 'anthropic', 'google', 'openrouter'].map((id) => [id, { id, models: { a: { id: 'a' } } }]));
    for (const bad of [null, [], {}, { error: 'x' }, 'x', { ...good, openai: null }]) expect(readCatalog(bad)).toBeNull();
    const read = readCatalog({ ...good, broken: null, half: { models: { ok: { id: 'ok' }, bad: null, odd: { canonical_model_id: 5 } } } })!;
    expect(Object.keys(read)).toEqual([...Object.keys(good), 'half']);
    expect(Object.keys(read.half!.models!)).toEqual(['ok']);
  });

  it('a reasoning level that is not a word is ignored', async () => {
    mock(ok);
    expect((await post({ model: 'gpt-5.6-luna', reasoning_effort: 5 })).status).toBe(200);
  });

  it('a price for "vendor/*" covers a model the catalog does not know yet', () => {
    upsertPricingRule({ model: 'openai/*', promptPricePer1M: 7, completionPricePer1M: 0 });
    expect(calculateCost('gpt-99-new', 1e6, 0, { provider: 'openai' })).toBe(7);
    expect(calculateCost('gpt-99-new', 1e6, 0, { provider: 'groq' })).toBe(0);
    upsertPricingRule({ model: '*', promptPricePer1M: 0, completionPricePer1M: 0 });
    expect(calculateCost('gpt-99-new', 1e6, 0, { provider: 'openai' })).toBe(7);
    db.query("DELETE FROM model_pricing WHERE model = '*'").run();
    clearPricingCache();
    // Somebody else's model, sold by a server labelled "openai", keeps its own price
    for (const provider of ['anthropic', 'openai']) expect(calculateCost('claude-haiku-4-5', 1e6, 0, { provider })).not.toBe(7);
    expect(calculateCost('claude-haiku-4-5-20990101', 1e6, 0, { provider: 'openai', calledModel: 'claude-haiku-4-5' })).toBe(calculateCost('claude-haiku-4-5', 1e6, 0, { provider: 'openai' }));
    for (const [vendor, provider] of [['gemini', 'gemini'], ['qwen', 'alibaba'], ['mistralai', 'mistral'], ['x-ai', 'xai']] as const) {
      upsertPricingRule({ model: `${vendor}/*`, promptPricePer1M: 3, completionPricePer1M: 0 });
      expect([vendor, calculateCost('new-99', 1e6, 0, { provider })]).toEqual([vendor, 3]);
    }
  });

  it('OpenRouter routing suffixes cost like the model, ":free" costs nothing', () => {
    const cost = (model: string) => calculateCost(model, 1e6, 0, { provider: 'openrouter' });
    expect(cost('openai/gpt-4o-mini')).toBeGreaterThan(0);
    for (const s of ['nitro', 'floor', 'online']) expect(cost(`openai/gpt-4o-mini:${s}`)).toBe(cost('openai/gpt-4o-mini'));
    expect(cost('openai/gpt-4o-mini-2031-01-01:nitro')).toBe(cost('openai/gpt-4o-mini'));
    expect(cost('openai/gpt-4o-mini:free')).toBe(0);
  });

  it('a prompt about API keys does not pause the key', async () => {
    for (const provider of ['custom', 'google']) {
      db.query('UPDATE upstream_keys SET provider = ?').run(provider);
      mock(() => Response.json({ error: { message: 'Invalid value: "API key not valid"' } }, { status: 400 }));
      expect((await post()).status).toBe(400);
      expect(db.query('SELECT max(cooldown_until) c FROM upstream_keys').get()).toEqual({ c: 0 });
    }
  });

  it('reports the failure that can be retried, not the "not found" beside it', async () => {
    for (const missing of ['a', 'b']) {
      clearFailureBreaker();
      db.query('UPDATE upstream_keys SET cooldown_until = 0').run();
      mock((host) => Response.json({ error: { message: 'x' } }, { status: host === missing ? 404 : 500 }));
      expect((await post()).status).toBe(500);
    }
    // Overloaded, then "not found" on the retry of the same key: the last word is "not found"
    clearFailureBreaker();
    db.query('UPDATE upstream_keys SET cooldown_until = 0').run();
    let calls = 0;
    mock(() => Response.json({ error: { message: 'no such model' } }, { status: calls++ === 0 ? 503 : 404 }));
    const res = await post();
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('no such model');
  });

  it('sends the key once to Google', async () => {
    db.query("UPDATE upstream_keys SET provider = 'gemini'").run();
    mock(ok);
    await post();
    expect(Object.keys(sent[0]!.headers).filter((h) => /auth|api-key/i.test(h))).toEqual(['Authorization']);
  });

  it('puts who answered and the cost in the last JSON of a stream, in both shapes providers use', async () => {
    const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
    const text = { model: 'gpt-4o-mini-2024-07-18', choices: [{ delta: { content: 'hi' } }] };
    const shapes = {
      own: [text, { ...text, choices: [{ delta: {}, finish_reason: 'stop' }] }, { ...text, choices: [], usage }],
      together: [text, { ...text, choices: [{ delta: {}, finish_reason: 'stop' }], usage }],
      repeated: [{ ...text, usage: { ...usage, completion_tokens: 1 } }, { ...text, choices: [{ delta: {}, finish_reason: 'stop' }], usage }],
    };
    const chunks = async (events: any[], body: any) => {
      mock(() => new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }));
      const sse = await (await post({ model: 'gpt-4o-mini', stream: true, ...body })).text();
      return sse.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
    };
    for (const events of Object.values(shapes)) {
      const got = await chunks(events, { stream_options: { include_usage: true } });
      expect(got.length).toBe(events.length);
      expect(got.map((c) => Boolean(c.capy_meta))).toEqual(events.map((_, i) => i === events.length - 1));
      expect(got.at(-1)).toMatchObject({ usage, capy_meta: { resolved_model: 'gpt-4o-mini-2024-07-18', upstream_provider: 'openai', failover: false } });
      expect(got.at(-1).capy_meta.cost_usd).toBe(calculateCost('gpt-4o-mini', 100, 20, { provider: 'openai' }));
      await Bun.sleep(5);
      expect((db.query('SELECT cost_usd c FROM request_logs ORDER BY rowid DESC LIMIT 1').get() as any).c).toBe(got.at(-1).capy_meta.cost_usd);
    }
    // Not asked for: no extra chunk appears
    expect((await chunks(shapes.own, {})).some((c) => c.usage || c.capy_meta)).toBe(false);
    db.query('UPDATE virtual_keys SET include_metadata = 0').run();
    expect(await chunks(shapes.together, {})).toEqual(shapes.together);
  });

  it('logs an error sent inside a 200 stream as an error, without inventing tokens', async () => {
    mock(() => new Response('data: {"error":{"message":"overloaded"}}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
    await (await post({ stream: true })).text();
    await Bun.sleep(5);
    expect(db.query('SELECT status_code, error_message, total_tokens FROM request_logs').get()).toEqual({ status_code: 502, error_message: 'Error inside the stream: HTTP 502', total_tokens: 0 });
  });

  it('never writes the prompt to the database when a provider quotes it in an error', async () => {
    db.query("UPDATE virtual_keys SET save_responses = 1").run();
    const quote = { error: { message: 'cannot process: SECRET-PROMPT', type: 'invalid_request_error', code: 'bad_input' } };
    for (const stream of [false, true]) for (const status of [200, 400, 403, 404, 422, 429, 500, 503]) {
      clearModelCooldowns();
      clearFailureBreaker();
      db.query('UPDATE upstream_keys SET cooldown_until = 0').run();
      mock(() => (stream && status === 200
        ? new Response(`data: ${JSON.stringify(quote)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
        : Response.json(quote, { status })));
      const text = await (await post({ stream, messages: [{ role: 'user', content: 'SECRET-PROMPT' }] })).text();
      if (status === 400) expect(text).toContain('SECRET-PROMPT');
      await Bun.sleep(5);
      for (const table of ['request_logs', 'upstream_keys', 'pools', 'virtual_keys']) {
        expect(JSON.stringify(db.query(`SELECT * FROM ${table}`).all())).not.toContain('SECRET-PROMPT');
      }
    }
    expect(db.query("SELECT count(*) n FROM request_logs WHERE error_message LIKE '%bad_input%'").get()).not.toEqual({ n: 0 });
  });

  it('moves on when Google refuses a key with 400, and keeps other 400s for the caller', async () => {
    db.query("UPDATE upstream_keys SET provider = 'google' WHERE id = 'a'").run();
    mock((host) => (host === 'a' ? Response.json([{ error: { code: 400, message: 'Please pass a valid API key', status: 'INVALID_ARGUMENT' } }], { status: 400 }) : ok()));
    expect((await post()).status).toBe(200);
    expect((db.query("SELECT cooldown_until c FROM upstream_keys WHERE id = 'a'").get() as any).c).toBeGreaterThan(Date.now());
    db.query('UPDATE upstream_keys SET cooldown_until = 0').run();
    mock(() => Response.json({ error: { message: 'bad schema' } }, { status: 400 }));
    const res = await post();
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('bad schema');
    expect(sent.length).toBe(1);
  });

  it('tries the next provider when the first does not have the model, without pausing it', async () => {
    mock((host) => (host === 'a' ? Response.json({ error: { message: 'no such model' } }, { status: 404 }) : ok()));
    expect((await post()).status).toBe(200);
    expect((db.query("SELECT cooldown_until c FROM upstream_keys WHERE id = 'a'").get() as any).c).toBe(0);
    mock(() => Response.json({ error: { message: 'no such model' } }, { status: 404 }));
    const res = await post();
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('no such model');
  });

  it('switches thinking off instead of choosing the lowest level', () => {
    const off = (model: string, provider: string, body: any = { reasoning_effort: 'none' }, policy = 'inherit') => {
      const { model: _m, messages: _ms, ...rest } = adaptPayloadForTargetModel({ model, messages: [], ...body }, model, provider, policy);
      return rest;
    };
    const disabled = { thinking: { type: 'disabled' } };
    expect(off('deepseek-v4-flash', 'deepseek')).toEqual(disabled);
    expect(off('deepseek-v4-flash', 'deepseek', disabled)).toEqual(disabled);
    expect(off('deepseek-v4-flash', 'deepseek', { reasoning_effort: 'high' }, 'none')).toEqual(disabled);
    expect(off('glm-5.2', 'zai', disabled)).toEqual(disabled);
    expect(off('deepseek-v4-flash', 'deepseek', { thinking: { type: 'enabled', budget_tokens: 0 } })).toEqual(disabled);
    expect(off('claude-haiku-5-5', 'anthropic')).toEqual(disabled);
    expect(off('anthropic/claude-haiku-4.5', 'openrouter')).toEqual({ reasoning_effort: 'none' });
    // A free variant is the same model, and this one cannot stop thinking
    expect(off('z-ai/glm-5.3:free', 'openrouter')).toEqual({ reasoning_effort: 'low' });
    expect(off('deepseek-v4-flash', 'deepseek', { reasoning_effort: 'low' })).toEqual({ reasoning_effort: 'low' });
  });

  it('the level imposed by a pool wins over a caller that asks for no thinking', () => {
    const body = adaptPayloadForTargetModel({ model: 'x', messages: [], reasoning_effort: 'none' }, 'claude-haiku-4-5', 'anthropic', 'low');
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
  });

  it('logs a timeout as a timeout', async () => {
    process.env.CAPY_UPSTREAM_TIMEOUT_MS = '20';
    globalThis.fetch = ((_url: any, init: any) => new Promise((_, no) => init.signal.addEventListener('abort', () => no(new Error('aborted'))))) as any;
    try {
      expect((await post()).status).toBe(504);
      await Bun.sleep(5);
      expect(db.query('SELECT DISTINCT status_code c FROM request_logs').all()).toEqual([{ c: 504 }]);
    } finally {
      delete process.env.CAPY_UPSTREAM_TIMEOUT_MS;
    }
  });

  it('sends earlier thoughts back only where the model takes them', () => {
    const last = (model: string, provider: string, message: any) =>
      adaptPayloadForTargetModel({ model, messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b', ...message }] }, model, provider).messages[1];
    const plain = { role: 'assistant', content: 'b' };
    expect(last('openai/gpt-oss-20b', 'groq', { reasoning_content: 't' })).toEqual(plain);
    expect(last('openai/gpt-oss-20b', 'groq', { reasoning: 't' })).toEqual({ ...plain, reasoning: 't' });
    for (const field of ['reasoning', 'reasoning_content']) expect(last('deepseek-v4-flash', 'deepseek', { [field]: 't' })).toEqual({ ...plain, reasoning_content: 't' });
    expect(last('my-own-model', 'custom', { reasoning_content: 't' })).toEqual({ ...plain, reasoning_content: 't' });
    const details = { reasoning_details: [{ type: 'reasoning.encrypted', data: 'x' }] };
    expect(last('anthropic/claude-haiku-4.5', 'openrouter', details)).toEqual({ ...plain, ...details });
  });

  it('"minimal" is a small thinking budget, not the largest', () => {
    expect(adaptPayloadForTargetModel({ model: 'x', messages: [], reasoning_effort: 'minimal' }, 'claude-haiku-4-5', 'anthropic').thinking.budget_tokens).toBe(2048);
  });

  it('sends the answer limit to OpenAI under the name all its models accept, and unchanged elsewhere', async () => {
    mock(ok);
    const limits = async (body: any) => {
      await post({ model: 'gpt-any', ...body });
      return [sent.at(-1)!.body.max_tokens, sent.at(-1)!.body.max_completion_tokens];
    };
    expect(await limits({ max_tokens: 50 })).toEqual([50, undefined]);
    db.query("UPDATE upstream_keys SET base_url = 'https://api.openai.com/v1'").run();
    expect(await limits({ max_tokens: 50 })).toEqual([undefined, 50]);
    expect(await limits({ max_tokens: 50, max_completion_tokens: 20 })).toEqual([undefined, 20]);
    expect(await limits({})).toEqual([undefined, undefined]);
  });

  it('offers every known provider with its address, and knows its other names', () => {
    const list = getAllModelsDevProviders();
    const url = (id: string) => list.find((p) => p.id === id)?.baseUrl;
    expect(url('google')).toContain('generativelanguage.googleapis.com');
    expect(list.find((p) => p.id === 'google')?.name).toContain('Gemini');
    expect(url('ollama')).toBe('http://localhost:11434/v1');
    for (const id of ['openai', 'anthropic', 'groq', 'mistral', 'togetherai', 'openrouter', 'deepseek', 'xai']) expect(url(id)).toMatch(/^https:/);
    expect(new Set(list.map((p) => p.id)).size).toBe(list.length);
    upsertPricingRule({ provider: 'gemini', model: 'g', promptPricePer1M: 1000, completionPricePer1M: 0 });
    expect(calculateCost('g', 1000, 0, { provider: 'google' })).toBeCloseTo(1);
    // Who makes a model is never guessed from its name: an unknown one is allowed only when written in full
    expect(matchModelPattern('openai/*', 'gpt-99-new')).toBe(false);
    expect(matchModelPattern('openai/*', 'openai/gpt-99-new')).toBe(true);
    expect(matchModelPattern('gemini/*', 'gemini-2.5-flash')).toBe(true);
    expect(matchModelPattern('openai/*', 'claude-99-new')).toBe(false);
    expect(resolveModelForUpstream('accounts/fireworks/models/new', 'fireworks', '[]')).toBe('accounts/fireworks/models/new');
    expect(resolveModelForUpstream('mistralai/mistral-large-latest', 'mistral', '[]')).toBe('mistral-large-latest');
  });

  it('logs an error in the body of a 200 as an error', async () => {
    mock(() => Response.json({ error: { message: 'no capacity' } }));
    await post();
    await Bun.sleep(5);
    expect(db.query('SELECT status_code, total_tokens FROM request_logs').get()).toEqual({ status_code: 502, total_tokens: 0 });
  });

  it('lets the OpenAI SDK call from a browser, and filters the log by provider', async () => {
    const res = await app.request('/v1/chat/completions', { method: 'OPTIONS', headers: { Origin: 'https://x.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,x-stainless-os' } });
    expect(res.headers.get('access-control-allow-headers')).toContain('x-stainless-os');
    expect((await asAdmin('/api/admin/logs?provider=openai')).status).toBe(200);
  });

  it('counts one request per client call, however many providers were tried', async () => {
    mock((h) => (h === 'a' ? new Response('{}', { status: 500 }) : ok()));
    await post();
    mock(() => new Response('{}', { status: 500 }));
    await post();
    await Bun.sleep(5);
    const stats = (await (await asAdmin('/api/admin/stats')).json()) as any;
    expect(stats.total_requests).toBe(2);
    expect(stats.error_rate_pct).toBe(50);
    expect(stats.by_app[0].requests).toBe(2);
    expect(stats.provider_reliability.map((p: any) => p.provider)).toEqual(['openai']);
  });
});

describe('reasoning', () => {
  const effort = (value: string, model = 'o3') => adaptPayloadForTargetModel({ model, reasoning_effort: value }, model, 'openai').reasoning_effort;

  it('picks the closest supported level, never the highest by default', () => {
    expect(effort('minimal')).toBe('low');
    expect(effort('xhigh')).toBe('high');
  });

  it('"disabled" does not turn thinking on', () => {
    const out = adaptPayloadForTargetModel({ model: 'claude-haiku-4-5', max_tokens: 500, thinking: { type: 'disabled' } }, 'claude-haiku-4-5', 'anthropic');
    expect(out.thinking?.type).not.toBe('enabled');
    expect(out.budget_tokens).toBeUndefined();
  });

  it('"none" never switches thinking on', () => {
    const send = (body: any, model: string, provider: string, policy = 'inherit') => adaptPayloadForTargetModel({ model, ...body }, model, provider, policy);
    expect(send({}, 'anthropic/claude-sonnet-4.5', 'openrouter', 'none').reasoning_effort).toBe('none');
    expect(send({ reasoning_effort: 'none' }, 'anthropic/claude-sonnet-4.5', 'openrouter').reasoning_effort).toBe('none');
  });

  it('Gemini gets reasoning_effort, not a field it does not have', () => {
    for (const effort of ['none', 'low', 'high']) {
      const out = adaptPayloadForTargetModel({ model: 'gemini-2.5-flash', reasoning_effort: effort }, 'gemini-2.5-flash', 'gemini');
      expect(out.reasoning_effort).toBe(effort);
      expect(out.thinking).toBeUndefined();
      expect(out.budget_tokens).toBeUndefined();
    }
  });

  it('exact-reasoning sends what the client wrote', async () => {
    mock(ok);
    await post({ model: 'o3', reasoning_effort: 'minimal' }, { 'x-capyllm-require': 'exact-reasoning' });
    expect(sent[0]!.body.reasoning_effort).toBe('minimal');
  });

  it('exact-model accepts the same model under a provider path', async () => {
    db.query(`UPDATE upstream_keys SET discovered_models = '["accounts/fireworks/models/kimi-k2"]'`).run();
    mock(ok);
    expect((await post({ model: 'kimi-k2' }, { 'x-capyllm-require': 'exact-model' })).status).toBe(200);
  });
});

describe('money', () => {
  it('a price written for one key or one app does not touch the others', () => {
    const rule = (extra: any, price: number) => upsertPricingRule({ model: 'm', promptPricePer1M: price, completionPricePer1M: price, ...extra });
    db.query("INSERT INTO virtual_keys (id, name, key_hash, key_prefix, created_at, updated_at) VALUES ('other-app', 'Other', 'h2', 'p2', 1, 1)").run();
    rule({}, 10);
    rule({ upstreamKeyId: 'b' }, 0);
    rule({ capyKeyId: 'other-app' }, 1);
    const cost = (upstreamKeyId: string, capyKeyId = 'vk') => calculateCost('m', 1_000_000, 0, { provider: 'openai', upstreamKeyId, capyKeyId });
    expect(cost('a')).toBe(10);
    expect(cost('b')).toBe(0);
    expect(cost('a', 'other-app')).toBe(1);
  });

  it('prices a dated answer like the model that was asked, so USD caps work', async () => {
    db.query("UPDATE virtual_keys SET budget_type = 'usd', budget_limit = 0.5").run();
    upsertPricingRule({ model: 'gpt-5.4-mini', promptPricePer1M: 5, completionPricePer1M: 5 });
    mock(() => Response.json({ model: 'gpt-5.4-mini-2026-03-17', choices: [{ message: { content: 'x' } }], usage: { prompt_tokens: 100_000, completion_tokens: 100_000, total_tokens: 200_000 } }));
    const first = await post({ model: 'gpt-5.4-mini' });
    expect(first.headers.get('x-capyllm-cost-usd')).toBe('1');
    await Bun.sleep(5);
    expect((await post({ model: 'gpt-5.4-mini' })).status).toBe(429);
  });

  it('finds the catalog price of a model answered with an unlisted date', () => {
    const listed = calculateCost('gpt-4o', 1_000_000, 0, { provider: 'openai' });
    expect(listed).toBeGreaterThan(0);
    expect(calculateCost('gpt-4o-2031-01-01', 1_000_000, 0, { provider: 'openai' })).toBe(listed);
  });

  it('bills the thinking that Gemini reports only in the total', async () => {
    upsertPricingRule({ model: 'm', promptPricePer1M: 0, completionPricePer1M: 1_000_000 });
    const usage = { prompt_tokens: 41, completion_tokens: 2, total_tokens: 123 };
    mock(() => Response.json({ model: 'm', choices: [{ message: { content: 'ciao' } }], usage }));
    expect((await post()).headers.get('x-capyllm-cost-usd')).toBe('82');
    mock(() => new Response(`data: ${JSON.stringify({ model: 'm', choices: [], usage })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }));
    expect(await (await post({ stream: true })).text()).toContain('"cost_usd":82');
  });

  it('keeps the cost of very small calls', () => {
    upsertPricingRule({ model: 'm', promptPricePer1M: 0.02, completionPricePer1M: 0 });
    expect(calculateCost('m', 20, 0)).toBeCloseTo(4e-7, 12);
  });

  it('a budget moved from one-shot to daily starts resetting, and back stops', async () => {
    for (const [table, url, id] of [['virtual_keys', 'virtual-keys', 'vk'], ['pools', 'pools', 'p'], ['upstream_keys', 'keys', 'a']] as const) {
      const resetAt = () => (db.query(`SELECT spend_reset_at AS t FROM ${table} WHERE id = ?`).get(id) as any).t;
      await asAdmin(`/api/admin/${url}/${id}`, 'PATCH', { budget_cadence: 'one-shot', budget_limit: 5 });
      expect(resetAt()).toBe(0);
      expect((await asAdmin(`/api/admin/${url}/${id}`, 'PATCH', { budget_cadence: 'daily' })).status).toBe(200);
      expect(resetAt()).toBeGreaterThan(Date.now());
    }
  });
});

describe('notice after an update', () => {
  it('says from which version, to which and where the copy is, until it is dismissed', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'capyllm-notice-'));
    const file = path.join(dir, 'capyllm.db');
    copyFileSync(path.resolve(import.meta.dir, 'fixtures/schema-v2.sqlite'), file);
    const notice = async () => ((await (await asAdmin('/api/admin/system/update')).json()) as any).updated;
    try {
      const old = new Database(file);
      old.run("UPDATE schema_migrations SET app_version = '0.9.0'");
      old.close();
      initDatabase(file);
      expect(await notice()).toMatchObject({ from: '0.9.0', to: APP_VERSION });
      expect((await notice()).backup).toContain('backups');
      closeDatabase();
      initDatabase(file); // a restart does not lose it
      expect(await notice()).toMatchObject({ from: '0.9.0' });
      expect((await asAdmin('/api/admin/system/update/seen', 'POST', {})).status).toBe(200);
      expect(await notice()).toBeNull();
      closeDatabase();
      initDatabase(file);
      expect(await notice()).toBeNull();
    } finally {
      closeDatabase();
      rmSync(dir, { recursive: true, force: true });
      initDatabase(':memory:');
    }
  });

  it('stays silent on a new installation', async () => {
    expect(((await (await asAdmin('/api/admin/system/update')).json()) as any).updated).toBeNull();
  });
});

describe('settings can be cleared', () => {
  it('null removes a model restriction, a description and a custom configuration', async () => {
    db.query(`UPDATE virtual_keys SET allowed_models = '["x"]'`).run();
    db.query("UPDATE pools SET description = 'old'").run();
    db.query("UPDATE upstream_keys SET custom_schema_config = '{}'").run();
    expect((await asAdmin('/api/admin/virtual-keys/vk', 'PATCH', { allowed_models: null })).status).toBe(200);
    expect((await asAdmin('/api/admin/pools/p', 'PATCH', { description: null })).status).toBe(200);
    expect((await asAdmin('/api/admin/keys/a', 'PATCH', { custom_schema_config: null })).status).toBe(200);
    expect((db.query('SELECT allowed_models AS v FROM virtual_keys').get() as any).v).toBeNull();
    expect((db.query('SELECT description AS v FROM pools').get() as any).v).toBeNull();
    expect((db.query("SELECT custom_schema_config AS v FROM upstream_keys WHERE id = 'a'").get() as any).v).toBeNull();
  });
});

describe('restore from a backup', () => {
  let dir: string;
  const savedKey = process.env.CAPY_MASTER_KEY;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'capyllm-restore-'));
  });
  afterEach(() => {
    closeDatabase();
    if (savedKey === undefined) delete process.env.CAPY_MASTER_KEY;
    else process.env.CAPY_MASTER_KEY = savedKey;
    rmSync(dir, { recursive: true, force: true });
    initDatabase(':memory:');
  });
  const file = () => path.join(dir, 'capyllm.db');
  const download = async () => new Uint8Array(await (await asAdmin('/api/admin/system/backup')).arrayBuffer());
  const passkey = (id: string, user: string) => getDatabase()
    .query("INSERT INTO passkey_credentials (id, user_id, public_key, counter, created_at) VALUES (?, ?, 'pk', 0, 1)").run(id, user);
  const names = () => (getDatabase().query('SELECT name FROM pools ORDER BY name').all() as any[]).map((r) => r.name);

  it('brings everything back, keeps a copy of the replaced data and the way in of who restores', async () => {
    seed(initDatabase(file()));
    const backup = await download();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(path.join(tmpdir(), 'capyllm-restore-'));

    initDatabase(file()); // another, empty installation with its own administrator and passkey
    await createTestSessionCookie(admin);
    getDatabase().query("UPDATE users SET id = 'new-admin', email = 'new@example.com'").run();
    passkey('pk-new', 'new-admin');
    const cookie = await createTestSessionCookie({ ...admin, userId: 'new-admin', email: 'new@example.com' });
    const res = await app.request('/api/admin/system/restore', { method: 'POST', headers: { cookie }, body: backup as any });
    expect(await res.json()).toMatchObject({ success: true });

    expect(names()).toEqual(['p']);
    mock(ok);
    expect((await post()).status).toBe(200); // the old CapyKey and provider keys work
    const fresh = res.headers.get('set-cookie')!.split(';')[0]!;
    expect((await app.request('/api/admin/pools', { headers: { cookie: fresh } })).status).toBe(200);
    expect((getDatabase().query("SELECT u.email FROM passkey_credentials p JOIN users u ON u.id = p.user_id WHERE p.id = 'pk-new'").get() as any).email).toBe('new@example.com');
    expect(readdirSync(path.join(dir, 'backups')).length).toBe(1);
    expect(readdirSync(dir).filter((f) => /upload|before-restore/.test(f))).toEqual([]);
  });

  it('refuses other files and backups made with another master key, leaving the data as it was', async () => {
    seed(initDatabase(file()));
    const refuse = async (body: Uint8Array, message: RegExp) => {
      const res = await asAdmin('/api/admin/system/restore', 'POST', body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error).toMatch(message);
      expect(names()).toEqual(['p']);
    };
    await refuse(new TextEncoder().encode('not a database'), /not a readable SQLite/);
    const other = path.join(dir, 'other.db');
    const o = new Database(other);
    o.run('CREATE TABLE x (a)');
    o.close();
    await refuse(new Uint8Array(await Bun.file(other).arrayBuffer()), /not a CapyLLM database/);
    const backup = await download();
    const trigger = path.join(dir, 'trigger.db');
    await Bun.write(trigger, backup);
    const t = new Database(trigger);
    t.run('CREATE TRIGGER x AFTER INSERT ON users BEGIN DELETE FROM pools; END');
    t.close();
    await refuse(new Uint8Array(await Bun.file(trigger).arrayBuffer()), /did not create/);
    process.env.CAPY_MASTER_KEY = 'another-master-key-0123456789-0123456789';
    await refuse(backup, /different CAPY_MASTER_KEY/);
    expect(existsSync(file())).toBe(true);
  });
});
