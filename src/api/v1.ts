import { Hono, type Context } from 'hono';
import { requireVirtualKey } from './auth_vk';
import { handleOpenAiRelay } from '../engine/openai_relay';
import { matchModelPattern, isValidClientModel } from '../engine/pool';
import { consumeRpm } from '../engine/ratelimit';
import { handleJevRelay } from '../engine/jev_relay';
import { REQUIREMENTS, REQUIRE_HEADER } from '../engine/requirements';
import { getDatabase, type VirtualKey } from '../db';

export const v1Router = new Hono();

// All /v1 endpoints require a valid Virtual Key
v1Router.use('*', requireVirtualKey);

interface PoolResolution {
  poolIds: string[];
  primaryPool: string;
  error?: string;
  errorStatus?: 403 | 409;
  errorCode?: string;
}

/**
 * A CapyKey reaches the providers only through the pool assigned to it (virtual_keys.pool_id).
 * A key without a pool is refused: nothing is routed to a pool the administrator did not choose.
 */
function resolvePools(_c: Context, vk: VirtualKey): PoolResolution {
  if (!vk.pool_id) {
    return {
      poolIds: [], primaryPool: '', errorStatus: 403, errorCode: 'no_pool_assigned',
      error: 'This API key is not assigned to any pool. Ask an administrator to assign one in the CapyKeys page.',
    };
  }
  const db = getDatabase();
  if (!db.query('SELECT 1 FROM pools WHERE id = ?').get(vk.pool_id)) {
    return {
      poolIds: [], primaryPool: '', errorStatus: 409, errorCode: 'pool_not_found',
      error: `The pool assigned to this API key no longer exists ('${vk.pool_id}'). Ask an administrator to reassign the key.`,
    };
  }
  return { poolIds: [vk.pool_id], primaryPool: vk.pool_id };
}

function poolErrorResponse(c: Context, r: PoolResolution) {
  return c.json(
    { error: { message: r.error, type: r.errorStatus === 409 ? 'invalid_request_error' : 'permission_error', code: r.errorCode } },
    r.errorStatus || 403
  );
}

/**
 * Returns the allowed-model patterns of a key: null when unrestricted, [] (deny all)
 * when the stored configuration is malformed (fail closed).
 */
export function getAllowedModelPatterns(vk: VirtualKey): string[] | null {
  if (!vk.allowed_models) return null;
  try {
    const parsed = JSON.parse(vk.allowed_models);
    if (!Array.isArray(parsed)) return [];
    const list = parsed.filter((m) => typeof m === 'string') as string[];
    if (parsed.length === 0 || list.includes('*')) return null;
    return list;
  } catch {
    return [];
  }
}

interface PoolRouteModels {
  patterns: string[];
  discovered: string[];
}

/** Model patterns and discovered models of the routes the key can actually use. */
function getPoolRoutes(vk: VirtualKey): PoolRouteModels[] {
  if (!vk.pool_id) return [];
  const rows = getDatabase().query(`
    SELECT r.model_pattern, k.discovered_models
    FROM pool_routes r JOIN upstream_keys k ON k.id = r.upstream_key_id
    WHERE r.pool_id = ? AND k.is_active = 1
  `).all(vk.pool_id) as { model_pattern: string | null; discovered_models: string | null }[];
  return rows.map((r) => {
    let discovered: string[] = [];
    try {
      const parsed = JSON.parse(r.discovered_models || '[]');
      if (Array.isArray(parsed)) discovered = parsed.map(String);
    } catch {}
    const patterns = (r.model_pattern || '*').split(',').map((p) => p.trim()).filter(Boolean);
    return { patterns: patterns.length > 0 ? patterns : ['*'], discovered };
  });
}

/** Concrete model ids served by the key's own pool, within its allowlist. */
function getAvailableModelsForClient(vk: VirtualKey): string[] {
  const routes = getPoolRoutes(vk);
  const allowed = getAllowedModelPatterns(vk);
  const served = new Set<string>();
  for (const r of routes) {
    for (const p of r.patterns) {
      if (!p.includes('*')) served.add(p);
      else for (const m of r.discovered) if (matchModelPattern(p, m)) served.add(m);
    }
  }
  if (!allowed) return [...served].sort();

  const out = new Set<string>();
  for (const a of allowed) {
    if (!a.includes('*')) {
      // A literal entry is listed under its own name when some route of the pool accepts it
      if (routes.some((r) => r.patterns.some((p) => matchModelPattern(p, a)))) out.add(a);
    } else {
      for (const m of served) if (matchModelPattern(a, m)) out.add(m);
    }
  }
  return [...out].sort();
}

// GET /v1/models
v1Router.get('/models', (c) => {
  const vk = c.get('virtualKey');
  const allowedList = getAvailableModelsForClient(vk);

  const modelEntries = allowedList.map((modelId) => ({
    id: modelId,
    object: 'model',
    created: 1700000000,
    owned_by: 'capyllm',
  }));

  return c.json({
    object: 'list',
    data: modelEntries,
  });
});

// GET /v1/models/:model
v1Router.get('/models/:model', (c) => {
  const modelId = c.req.param('model');
  const vk = c.get('virtualKey');
  if (!isValidClientModel(modelId)) {
    return c.json(
      { error: { message: 'Invalid model parameter: wildcards and reserved names are not accepted', type: 'invalid_request_error', param: 'model', code: null } },
      400
    );
  }
  const allowedList = getAvailableModelsForClient(vk);

  const patterns = getAllowedModelPatterns(vk);
  // A route whose provider was never scanned accepts any model matching its pattern: nothing says it is missing
  const permitted = allowedList.includes(modelId)
    || ((!patterns || patterns.some((p) => matchModelPattern(p, modelId)))
      && getPoolRoutes(vk).some((r) => r.discovered.length === 0 && r.patterns.some((p) => matchModelPattern(p, modelId))));
  if (!permitted) {
    return c.json(
      {
        error: {
          message: `The model '${modelId}' does not exist or is not available to this API key`,
          type: 'invalid_request_error',
          param: 'model',
          code: 'model_not_found',
        },
      },
      404
    );
  }

  return c.json({
    id: modelId,
    object: 'model',
    created: 1700000000,
    owned_by: 'capyllm',
  });
});

// GET /v1/capyllm: what the key's pool does to a request, so that an application can check it once
v1Router.get('/capyllm', (c) => {
  const vk = c.get('virtualKey');
  const resolved = resolvePools(c, vk);
  if (resolved.error) return poolErrorResponse(c, resolved);
  const db = getDatabase();
  const pool = db.query('SELECT reasoning_policy, allow_cross_model_fallback FROM pools WHERE id = ?').get(resolved.primaryPool) as { reasoning_policy: string | null; allow_cross_model_fallback: number };
  const routes = db.query(`
    SELECT k.provider, k.data_training, r.model_pattern, r.target_model, r.reasoning_effort
    FROM pool_routes r JOIN upstream_keys k ON k.id = r.upstream_key_id
    WHERE r.pool_id = ? AND k.is_active = 1 ORDER BY r.priority, r.created_at
  `).all(resolved.primaryPool) as { provider: string; data_training: string; model_pattern: string | null; target_model: string | null; reasoning_effort: string | null }[];
  const named = vk.include_metadata !== 0;
  return c.json({
    object: 'capyllm.pool',
    fallback_to_other_models: Boolean(pool.allow_cross_model_fallback),
    routes: routes.map((r) => ({
      ...(named ? { provider: r.provider } : {}),
      models: r.model_pattern || '*',
      calls_model: r.target_model || null,
      reasoning: r.reasoning_effort && r.reasoning_effort !== 'inherit' ? r.reasoning_effort : pool.reasoning_policy || 'inherit',
      trains_on_data: r.data_training,
    })),
    conditions: { header: REQUIRE_HEADER, supported: REQUIREMENTS },
  });
});

// POST /v1/chat/completions
v1Router.post('/chat/completions', async (c) => {
  const vk = c.get('virtualKey');
  const resolved = resolvePools(c, vk);
  if (resolved.error) return poolErrorResponse(c, resolved);
  const { poolIds, primaryPool } = resolved;

  return await handleOpenAiRelay(c, {
    poolId: primaryPool,
    poolIds,
    virtualKey: vk,
    endpoint: '/chat/completions',
  });
});

// POST /v1/responses (OpenAI Responses API)
v1Router.post('/responses', async (c) => {
  const vk = c.get('virtualKey');
  const resolved = resolvePools(c, vk);
  if (resolved.error) return poolErrorResponse(c, resolved);
  const { poolIds, primaryPool } = resolved;

  return await handleOpenAiRelay(c, {
    poolId: primaryPool,
    poolIds,
    virtualKey: vk,
    endpoint: '/responses',
  });
});

// POST /v1/embeddings
v1Router.post('/embeddings', async (c) => {
  const vk = c.get('virtualKey');
  const resolved = resolvePools(c, vk);
  if (resolved.error) return poolErrorResponse(c, resolved);
  const { poolIds, primaryPool } = resolved;

  return await handleOpenAiRelay(c, {
    poolId: primaryPool,
    poolIds,
    virtualKey: vk,
    endpoint: '/embeddings',
  });
});

/**
 * The Jev decision endpoints are a private integration: off unless CAPY_ENABLE_JEV=true.
 * Read at request time, so the flag can change without touching the router.
 */
export function isJevEnabled(): boolean {
  return (process.env.CAPY_ENABLE_JEV || '').trim().toLowerCase() === 'true';
}

/** The decision endpoints do not implement the conditions: refusing is better than ignoring them. */
v1Router.use('*', async (c, next) => {
  if (c.req.header(REQUIRE_HEADER) && /\/(systemone|decisions)$/.test(c.req.path)) {
    return c.json({ error: { message: `${REQUIRE_HEADER} is not supported on ${c.req.path}`, type: 'invalid_request_error', code: 'unknown_requirement' } }, 400);
  }
  await next();
});

function jevDisabledResponse(c: Context) {
  return c.json({ error: { message: `Unknown endpoint: ${c.req.path}`, type: 'invalid_request_error', code: 'not_found' } }, 404);
}

// POST /v1/systemone
v1Router.post('/systemone', async (c) => {
  if (!isJevEnabled()) return jevDisabledResponse(c);
  const vk = c.get('virtualKey');
  const resolved = resolvePools(c, vk);
  if (resolved.error) return poolErrorResponse(c, resolved);
  const { primaryPool } = resolved;
  if (!consumeRpm(vk)) {
    return c.json({ error: { message: `Rate limit of ${vk.rate_limit_rpm} requests per minute exceeded`, type: 'rate_limit_error' } }, 429);
  }

  return await handleJevRelay(c, {
    poolId: primaryPool,
    virtualKey: vk,
    endpoint: '/systemone',
  });
});

// POST /v1/decisions
v1Router.post('/decisions', async (c) => {
  if (!isJevEnabled()) return jevDisabledResponse(c);
  const vk = c.get('virtualKey');
  const resolved = resolvePools(c, vk);
  if (resolved.error) return poolErrorResponse(c, resolved);
  const { primaryPool } = resolved;
  if (!consumeRpm(vk)) {
    return c.json({ error: { message: `Rate limit of ${vk.rate_limit_rpm} requests per minute exceeded`, type: 'rate_limit_error' } }, 429);
  }

  return await handleJevRelay(c, {
    poolId: primaryPool,
    virtualKey: vk,
    endpoint: '/decisions',
  });
});

// Unknown endpoints answer in the API's own format, never with the dashboard page
v1Router.all('*', (c) =>
  c.json({ error: { message: `Unknown endpoint: ${c.req.method} ${c.req.path}`, type: 'invalid_request_error', code: 'not_found' } }, 404)
);
