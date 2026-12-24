import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { app } from '../src/index';
import { initDatabase } from '../src/db';
import { encryptSecret, generateVirtualKey } from '../src/crypto';
import { clearFailureBreaker, clearModelCooldowns, clearRoundRobinCounters } from '../src/engine/pool';
import { clearPricingCache } from '../src/engine/pricing';
import { createTestSessionCookie, SESSION_MAX_AGE_SECONDS } from '../src/auth/session';

const ENV = ['CAPY_RETRY_BACKOFF_MS', 'CAPY_UPSTREAM_TIMEOUT_MS'] as const;

describe('Reliability in real use', () => {
  const originalFetch = globalThis.fetch;
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  let db: any;
  let key = '';
  let calls: string[] = [];
  let bodies: any[] = [];

  const ok = () => Response.json({
    id: 'x', model: 'm', choices: [{ message: { role: 'assistant', content: 'ok' } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });

  function mock(handler: (host: string, body: any, init: any) => Response | Promise<Response>) {
    calls = [];
    bodies = [];
    globalThis.fetch = (async (url: any, init: any) => {
      const body = JSON.parse(init.body);
      const host = new URL(String(url)).hostname.split('.')[0]!;
      calls.push(`${host}:${body.model}`);
      bodies.push(body);
      return handler(host, body, init);
    }) as any;
  }

  const post = (body: any = {}, endpoint = '/v1/chat/completions') => app.request(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...body }),
  });
  const get = (path: string) => app.request(path, { headers: { Authorization: `Bearer ${key}` } });

  function sse(parts: string[]) {
    return new Response(new ReadableStream({
      async start(c) {
        for (const p of parts) {
          c.enqueue(new TextEncoder().encode(p));
          await Bun.sleep(1);
        }
        c.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  }

  const upstream = (id: string) => db.query('SELECT * FROM upstream_keys WHERE id = ?').get(id) as any;

  function route(id: string, keyId: string, priority: number, pattern = '*', target: string | null = null, pool = 'p1') {
    db.query(`INSERT INTO pool_routes (id, pool_id, upstream_key_id, priority, model_pattern, target_model, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, pool, keyId, priority, pattern, target, priority);
  }

  beforeEach(() => {
    process.env.CAPY_RETRY_BACKOFF_MS = '1';
    clearFailureBreaker();
    clearModelCooldowns();
    clearPricingCache();
    clearRoundRobinCounters();
    db = initDatabase(':memory:');
    const now = Date.now();
    const vk = generateVirtualKey();
    key = vk.fullKey;
    for (const p of ['p1', 'p2']) db.query('INSERT INTO pools (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(p, p, now, now);
    db.query(`INSERT INTO virtual_keys (id, name, key_hash, key_prefix, pool_id, rate_limit_rpm, budget_monthly_usd,
      current_spend_usd, spend_reset_at, is_active, created_at, updated_at) VALUES ('vk', 'K', ?, ?, 'p1', 0, 0, 0, ?, 1, ?, ?)`)
      .run(vk.keyHash, vk.keyPrefix, now + 1e9, now, now);
    for (const [id, models] of [['a', ['m-a']], ['b', ['m-b']], ['other', ['not-mine']]] as const) {
      db.query(`INSERT INTO upstream_keys (id, pool_id, provider, name, base_url, encrypted_key, is_active, cooldown_until,
        fail_count, discovered_models, supported_schemas, created_at, updated_at)
        VALUES (?, 'p1', 'openai', ?, ?, ?, 1, 0, 0, ?, '["chat_completions","responses"]', ?, ?)`)
        .run(id, `Key ${id}`, `https://${id}.mock/v1`, encryptSecret('sk-x'), JSON.stringify(models), now, now);
    }
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('uses the healthy provider when another one refuses its key (401) and pauses the refused key', async () => {
    route('ra', 'a', 0);
    route('rb', 'b', 1);
    mock((h) => (h === 'a' ? Response.json({ error: { message: 'bad key' } }, { status: 401 }) : ok()));
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(200);
    expect(calls).toEqual(['a:m', 'b:m', 'b:m']);
    expect(upstream('a').last_error).toContain('HTTP 401');
    expect(upstream('a').cooldown_until).toBeGreaterThan(Date.now());
  });

  it('fails over on missing credit (402) without letting one request pause the key for everybody', async () => {
    route('ra', 'a', 0);
    route('rb', 'b', 1);
    mock((h) => (h === 'a' ? Response.json({ error: { message: 'needs credit' } }, { status: 402 }) : ok()));
    expect((await post()).status).toBe(200);
    expect(upstream('a').last_error).toContain('HTTP 402');
    expect(upstream('a').cooldown_until).toBe(0);
    for (let i = 0; i < 4; i++) expect((await post()).status).toBe(200);
    expect(calls.filter((c) => c === 'a:m').length).toBe(3);
  });

  it('never blames the client key for a refused provider key', async () => {
    route('ra', 'a', 0);
    mock(() => Response.json({ error: { message: 'bad key' } }, { status: 401 }));
    for (let i = 0; i < 2; i++) {
      const res = await post();
      expect(res.status).toBe(502);
      expect(((await res.json()) as any).error.type).toMatch(/upstream_credentials_error/);
    }
    expect(calls.length).toBe(1);
  });

  it('fails over on 403 without pausing the key, and returns 403 when nobody else can answer', async () => {
    route('ra', 'a', 0);
    mock(() => Response.json({ error: { message: 'not allowed' } }, { status: 403 }));
    expect((await post()).status).toBe(403);
    expect(upstream('a').cooldown_until).toBe(0);
    route('rb', 'b', 1);
    mock((h) => (h === 'a' ? Response.json({ error: { message: 'no' } }, { status: 403 }) : ok()));
    expect((await post()).status).toBe(200);
  });

  it('tries the second model of the same key when the first is rate limited, and pauses only that model', async () => {
    route('r1', 'a', 0, 'm');
    route('r2', 'a', 1, 'm', 'm-free');
    mock((_h, b) => (b.model === 'm' ? Response.json({ error: { message: 'limit' } }, { status: 429 }) : ok()));
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(200);
    expect(calls).toEqual(['a:m', 'a:m-free', 'a:m-free']);
    expect(upstream('a').cooldown_until).toBe(0);
  });

  it('answers 429 with Retry-After while every model of the key is paused', async () => {
    route('r1', 'a', 0, 'm');
    route('r2', 'a', 1, 'm', 'm-free');
    mock(() => new Response('{}', { status: 429, headers: { 'retry-after': '9' } }));
    expect((await post()).status).toBe(429);
    const res = await post();
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(calls.length).toBe(2);
  });

  it('pauses a model after three timeouts in a row, not the whole key', async () => {
    process.env.CAPY_UPSTREAM_TIMEOUT_MS = '25';
    route('ra', 'a', 0);
    route('rb', 'b', 1);
    mock((h, _b, init) => (h === 'a'
      ? new Promise<Response>((_r, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))
      : ok()));
    for (let i = 0; i < 5; i++) expect((await post()).status).toBe(200);
    expect(calls.filter((c) => c.startsWith('a:')).length).toBe(3);
    expect(upstream('a').cooldown_until).toBe(0);
    await post({ model: 'm-a' });
    expect(calls).toContain('a:m-a');
  });

  it('lists only the models of the pool assigned to the key', async () => {
    route('ra', 'a', 0);
    route('rb', 'b', 1, 'public-name', 'm-b');
    route('rx', 'other', 0, '*', null, 'p2');
    const ids = ((await (await get('/v1/models')).json()) as any).data.map((m: any) => m.id);
    expect(ids).toEqual(['m-a', 'public-name']);
    expect((await get('/v1/models/not-mine')).status).toBe(404);
  });

  it('answers unknown API paths with a JSON 404, not with the dashboard', async () => {
    const res = await get('/v1/key');
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error.code).toBe('not_found');
  });

  it('hides provider, key and pool names in the headers when metadata is off', async () => {
    db.query('UPDATE virtual_keys SET include_metadata = 0').run();
    route('ra', 'a', 0);
    mock(ok);
    const names = [...(await post()).headers.keys()].filter((h) => h.startsWith('x-capy'));
    expect(names.sort()).toEqual(['x-capy-latency-ms', 'x-capyllm-latency-ms']);
  });

  it('keeps every event when a CRLF is split between two network chunks', async () => {
    route('ra', 'a', 0);
    const ev = (t: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}`;
    const usage = 'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":3,"total_tokens":6}}';
    mock(() => sse([`${ev('one')}\r\n\r\n`, `${ev('TWO')}\r\n\r`, `\n${usage}\r\n\r\n`, 'data: [DONE]\r\n\r\n']));
    const text = await (await post({ stream: true })).text();
    expect(text).toContain('TWO');
    expect(text).toContain('[DONE]');
    expect(text).not.toContain('usage');
  });

  it('estimates streamed Responses text and tool calls when the provider reports no usage', async () => {
    route('ra', 'a', 0);
    const long = 'word '.repeat(400);
    const tokens = () => (db.query('SELECT completion_tokens AS t FROM request_logs ORDER BY rowid DESC LIMIT 1').get() as any).t;
    mock(() => sse([`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: long })}\n\n`]));
    await (await post({ stream: true }, '/v1/responses')).text();
    await Bun.sleep(5);
    expect(tokens()).toBeGreaterThan(400);
    mock(() => sse([`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ function: { name: 'f', arguments: long } }] } }] })}\n\n`]));
    await (await post({ stream: true })).text();
    await Bun.sleep(5);
    expect(tokens()).toBeGreaterThan(400);
  });

  describe('what really answered', () => {
    const stream = [
      `data: ${JSON.stringify({ model: 'm-real', choices: [{ delta: { content: 'Hello ' } }] })}\n\n`,
      `data: ${JSON.stringify({ model: 'm-real', choices: [{ delta: { content: 'world' } }] })}\n\n`,
      'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":1000,"total_tokens":2000}}\n\n',
      'data: [DONE]\n\n',
    ];
    const price = () => db.query(`INSERT INTO model_pricing (id, model, prompt_price_per_1m, completion_price_per_1m, created_at, updated_at)
      VALUES ('pr', 'm-real', 1, 2, 1, 1)`).run();

    it('reports model, provider and cost in the headers, even for a provider named with an emoji', async () => {
      price();
      clearPricingCache();
      db.query("UPDATE upstream_keys SET name = 'Chiave 🔑' WHERE id = 'a'").run();
      route('ra', 'a', 0);
      mock(() => Response.json({ model: 'm-real', choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 } }));
      const res = await post();
      expect(res.status).toBe(200);
      expect(res.headers.get('x-capyllm-model')).toBe('m-real');
      expect(res.headers.get('x-capyllm-upstream-provider')).toBe('openai');
      expect(Number(res.headers.get('x-capyllm-cost-usd'))).toBe(0.003);
    });

    it('reports them at the end of a stream as a comment before [DONE]', async () => {
      price();
      clearPricingCache();
      route('ra', 'a', 0);
      mock(() => sse(stream));
      const text = await (await post({ stream: true })).text();
      const line = text.split('\n').find((l) => l.startsWith(': capyllm '))!;
      expect(JSON.parse(line.slice(': capyllm '.length))).toMatchObject({ model: 'm-real', provider: 'openai', cost_usd: 0.003, failover: false });
      expect(text.indexOf(line)).toBeLessThan(text.indexOf('[DONE]'));
      expect(text.match(/: capyllm /g)!.length).toBe(1);
      expect(text).not.toContain('"usage"');
    });

    it('adds nothing when metadata is off for the key', async () => {
      db.query('UPDATE virtual_keys SET include_metadata = 0').run();
      route('ra', 'a', 0);
      mock(() => sse(stream));
      expect(await (await post({ stream: true })).text()).not.toContain(': capyllm');
    });
  });

  describe('conditions on a request (x-capyllm-require)', () => {
    const ask = (require: string, body: any = {}) => app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'x-capyllm-require': require },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...body }),
    });
    const code = async (res: Response) => ((await res.json()) as any).error.code;

    it('no-training: skips providers that train or are not declared, and refuses when none is left', async () => {
      route('ra', 'a', 0);
      route('rb', 'b', 1);
      mock(ok);
      let res = await ask('no-training');
      expect(res.status).toBe(412);
      expect(await code(res)).toBe('requirement_not_met');
      expect(calls.length).toBe(0);
      db.query("UPDATE upstream_keys SET data_training = 'yes' WHERE id = 'a'").run();
      db.query("UPDATE upstream_keys SET data_training = 'no' WHERE id = 'b'").run();
      res = await ask('no-training');
      expect(res.status).toBe(200);
      expect(calls).toEqual(['b:m']);
    });

    it('exact-model: never answers with another model, not even after a failure', async () => {
      db.query('UPDATE pools SET allow_cross_model_fallback = 1').run();
      route('ra', 'a', 0, 'm');
      route('rs', 'a', 1, 'm', 'm-free');
      route('rb', 'b', 2, 'other', 'other');
      mock(() => new Response('{}', { status: 429 }));
      expect((await ask('exact-model')).status).toBe(429);
      expect(calls).toEqual(['a:m']);
      expect((await ask('exact-model', { model: 'zzz' })).status).toBe(412);
      clearModelCooldowns();
      mock((_h, b) => (b.model === 'other' ? ok() : new Response('{}', { status: 429 })));
      expect((await post()).status).toBe(200);
    });

    it('exact-reasoning: refuses a pool that imposes its own level', async () => {
      route('ra', 'a', 0);
      mock(ok);
      expect((await ask('exact-reasoning')).status).toBe(200);
      db.query("UPDATE pools SET reasoning_policy = 'low' WHERE id = 'p1'").run();
      expect((await ask('exact-reasoning, exact-model')).status).toBe(412);
    });

    it('refuses a condition it does not know instead of ignoring it', async () => {
      route('ra', 'a', 0);
      mock(ok);
      const res = await ask('no-trainng');
      expect(res.status).toBe(400);
      expect(await code(res)).toBe('unknown_requirement');
      expect(calls.length).toBe(0);
    });

    it('GET /v1/capyllm tells an application what the pool does', async () => {
      route('ra', 'a', 0);
      route('rb', 'b', 1, 'm', 'm-b');
      db.query("UPDATE pools SET reasoning_policy = 'low' WHERE id = 'p1'").run();
      const info = (await (await get('/v1/capyllm')).json()) as any;
      expect(info.fallback_to_other_models).toBe(false);
      expect(info.routes).toEqual([
        { provider: 'openai', models: '*', calls_model: null, reasoning: 'low', trains_on_data: 'unknown' },
        { provider: 'openai', models: 'm', calls_model: 'm-b', reasoning: 'low', trains_on_data: 'unknown' },
      ]);
      expect(Object.keys(info.conditions.supported)).toEqual(['exact-model', 'exact-reasoning', 'no-training']);
    });
  });

  describe('saved responses', () => {
    const saved = () => db.query('SELECT * FROM saved_responses').all() as any[];
    const read = async (id: string) => {
      const cookie = await createTestSessionCookie({ userId: 'admin', email: 'a@example.com', role: 'admin', createdAt: Date.now() });
      return app.request(`/api/admin/logs/${id}/response`, { headers: { cookie } });
    };

    it('keeps the whole streamed answer, encrypted, and deletes it with its log', async () => {
      route('ra', 'a', 0);
      const long = 'parola '.repeat(2000);
      mock(() => sse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: long } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'find', arguments: '{"a"' } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':1}' } }] } }] })}\n\n`,
        'data: [DONE]\n\n',
      ]));
      await (await post({ stream: true })).text();
      await Bun.sleep(5);
      const [row] = saved();
      expect(row.content).not.toContain('parola');
      expect(((await (await read(row.log_id)).json()) as any).content).toBe(`${long}\n\nfind({"a":1})`);
      expect(JSON.stringify(db.query('SELECT * FROM request_logs').all())).not.toContain('parola');
      db.query('DELETE FROM request_logs').run();
      expect(saved().length).toBe(0);
    });

    it('reads the answer of the Responses API', async () => {
      route('ra', 'a', 0);
      mock(() => Response.json({ model: 'm', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ciao' }] }], usage: { input_tokens: 1, output_tokens: 1 } }));
      await post({ input: 'hi' }, '/v1/responses');
      await Bun.sleep(5);
      expect(((await (await read(saved()[0].log_id)).json()) as any).content).toBe('ciao');
    });

    it('returns both switches to the dashboard, so editing a key does not reset them', async () => {
      db.query('UPDATE virtual_keys SET save_responses = 0, include_metadata = 0').run();
      const cookie = await createTestSessionCookie({ userId: 'admin', email: 'a@example.com', role: 'admin', createdAt: Date.now() });
      const { virtual_keys } = (await (await app.request('/api/admin/virtual-keys', { headers: { cookie } })).json()) as any;
      expect(virtual_keys[0]).toMatchObject({ save_responses: 0, include_metadata: 0 });
    });

    it('keeps no text anywhere when the switch is off for the key', async () => {
      db.query('UPDATE virtual_keys SET save_responses = 0').run();
      route('ra', 'a', 0);
      mock(() => Response.json({ model: 'm', choices: [{ message: { content: 'very private' } }] }));
      await post();
      await Bun.sleep(5);
      expect(saved().length).toBe(0);
      expect(JSON.stringify(db.query('SELECT * FROM request_logs').all())).not.toContain('very private');
    });
  });

  it('writes the reasoning level where the client put it', async () => {
    route('ra', 'a', 0);
    mock(ok);
    const responses = { model: 'o3-mini', messages: undefined, input: 'hi' };
    await post({ ...responses, reasoning: { effort: 'low', summary: 'auto' } }, '/v1/responses');
    expect(bodies[0].reasoning).toEqual({ effort: 'low', summary: 'auto' });
    expect(bodies[0].reasoning_effort).toBeUndefined();
    db.query("UPDATE pools SET reasoning_policy = 'high' WHERE id = 'p1'").run();
    await post({ ...responses, reasoning: { effort: 'low', max_tokens: 90000 } }, '/v1/responses');
    expect(bodies[1].reasoning).toEqual({ effort: 'high' });
    expect(bodies[1].reasoning_effort).toBeUndefined();
  });

  describe('dashboard', () => {
    const admin = { userId: 'admin', email: 'a@example.com', role: 'admin' as const, createdAt: Date.now() };
    const asAdmin = async (path: string, session = admin) =>
      app.request(path, { headers: { cookie: await createTestSessionCookie(session) } });

    it('ends a session after its maximum age', async () => {
      expect((await asAdmin('/api/admin/pools')).status).toBe(200);
      const old = { ...admin, createdAt: Date.now() - (SESSION_MAX_AGE_SECONDS + 60) * 1000 };
      expect((await asAdmin('/api/admin/pools', old)).status).toBe(401);
    });

    it('cuts off a removed user and applies a role change at once', async () => {
      const cookie = await createTestSessionCookie(admin);
      const pools = () => app.request('/api/admin/pools', { headers: { cookie } });
      db.query("UPDATE users SET role = 'user' WHERE id = 'admin'").run();
      expect((await pools()).status).toBe(403);
      db.query("DELETE FROM users WHERE id = 'admin'").run();
      expect((await pools()).status).toBe(401);
    });

    it('does not invent data about a model unknown to models.dev', async () => {
      db.query(`UPDATE upstream_keys SET discovered_models = '["zz-unknown-model-1"]' WHERE id = 'a'`).run();
      const { catalog } = (await (await asAdmin('/api/admin/models-catalog')).json()) as any;
      const meta = catalog.find((c: any) => c.model === 'zz-unknown-model-1').metadata;
      expect(meta.known).toBe(false);
      expect(meta.limit).toEqual({});
      expect(meta.toolCall).toBeUndefined();
    });

    it('filters the whole log, not one page', async () => {
      const add = db.query(`INSERT INTO request_logs (id, provider, model, status_code, virtual_key_id, endpoint, created_at) VALUES (?, 'openai', ?, ?, 'vk', '/chat/completions', ?)`);
      for (let i = 0; i < 120; i++) add.run(`l${i}`, i === 0 ? 'rare' : 'm', i % 40 === 0 ? 429 : 200, i);
      const logs = async (q: string) => (await (await asAdmin(`/api/admin/logs?${q}`)).json()) as any;
      expect((await logs('status=rate_limited')).total).toBe(3);
      expect((await logs('model=rare&limit=10')).logs.length).toBe(1);
      expect((await logs('limit=10')).models).toEqual(['m', 'rare']);
      expect((await logs('virtual_key_id=nobody')).total).toBe(0);
    });

    it('shows a paused route in its pool', async () => {
      route('ra', 'a', 0);
      mock(() => new Response('{}', { status: 429, headers: { 'retry-after': '60' } }));
      await post();
      const { pools } = (await (await asAdmin('/api/admin/pools')).json()) as any;
      expect(pools.find((p: any) => p.id === 'p1').routes[0].cooldown_until).toBeGreaterThan(Date.now());
    });
  });
});
