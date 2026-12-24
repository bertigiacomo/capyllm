import { getDatabase, calculateNextResetAt, type UpstreamKey, type Pool } from '../db';
import { notifyKeyCooldownAsync, notifyKeyErrorAsync } from './telegram';
import { decryptSecret, sanitizeErrorMessage } from '../crypto';
import { NO_REQUIREMENTS, routeMeets, type Requirements } from './requirements';
import { currentCatalog } from '../services/models_dev';
import { providerId } from './providers';
import { takesKind } from './request_kinds';
import { changesVendor, isVendorsModel, nameOnOpenRouter } from './makers';

// Round-robin position per pool and per priority level: pool id -> priority -> last index.
const roundRobinCounters = new Map<string, Map<number, number>>();

export function clearRoundRobinCounters(): void {
  roundRobinCounters.clear();
}

export function resetPoolCounter(poolId: string): void {
  roundRobinCounters.delete(poolId);
}

/** Next start index among `size` routes of one priority level of a pool (0 on the first call). */
function nextRoundRobinIndex(poolId: string, priority: number, size: number): number {
  let levels = roundRobinCounters.get(poolId);
  if (!levels) {
    levels = new Map();
    roundRobinCounters.set(poolId, levels);
  }
  const last = levels.get(priority);
  const idx = last === undefined ? 0 : (last + 1) % size;
  levels.set(priority, idx);
  return idx;
}

export interface SelectedKey {
  key: UpstreamKey;
  apiKey: string;
  routeId?: string;
  poolId?: string;
  targetModel?: string;
  /** True when targetModel is the route's explicit target_model: it is sent to the provider verbatim. */
  targetModelExplicit?: boolean;
  isCrossModelFallback?: boolean;
  reasoningPolicy?: string;
}

export interface PoolBudgetCheck {
  allowed: boolean;
  reason?: string;
}

/**
 * Validates pool budget (tokens or USD) and applies automated periodic reset.
 */
export function checkPoolBudget(poolId: string): PoolBudgetCheck {
  if (!poolId) return { allowed: false, reason: 'No pool ID specified' };
  const db = getDatabase();
  const pool = db.query('SELECT * FROM pools WHERE id = ?').get(poolId) as Pool | null;
  if (!pool) {
    // If pool has not been explicitly configured in DB, allow request without pool-level budget limit
    return { allowed: true };
  }

  const now = Date.now();
  // Check cadence reset
  if (pool.spend_reset_at && now >= pool.spend_reset_at) {
    const nextReset = calculateNextResetAt(pool.budget_cadence, now);
    db.query(`
      UPDATE pools
      SET current_spend_tokens = 0, current_spend_usd = 0, spend_reset_at = ?, updated_at = ?
      WHERE id = ?
    `).run(nextReset, now, pool.id);
    pool.current_spend_tokens = 0;
    pool.current_spend_usd = 0;
    pool.spend_reset_at = nextReset;
  }

  if (pool.budget_limit > 0) {
    if (pool.budget_type === 'tokens' && pool.current_spend_tokens >= pool.budget_limit) {
      return {
        allowed: false,
        reason: `Pool '${pool.name}' limit of ${pool.budget_limit.toLocaleString()} tokens exhausted for current ${pool.budget_cadence} period.`,
      };
    }
    if (pool.budget_type === 'usd' && pool.current_spend_usd >= pool.budget_limit) {
      return {
        allowed: false,
        reason: `Pool '${pool.name}' budget limit of $${pool.budget_limit.toFixed(2)} reached for current ${pool.budget_cadence} period.`,
      };
    }
  }

  return { allowed: true };
}

/**
 * Accumulates token and cost spend on the pool and on the specific model route.
 */
export function recordPoolSpend(poolId: string, tokens: number, costUsd: number, routeId?: string): void {
  if (!poolId) return;
  try {
    const db = getDatabase();
    const now = Date.now();
    db.query(`
      UPDATE pools
      SET current_spend_tokens = current_spend_tokens + ?,
          current_spend_usd = current_spend_usd + ?,
          updated_at = ?
      WHERE id = ?
    `).run(tokens, costUsd, now, poolId);

    if (routeId) {
      db.query(`
        UPDATE pool_routes
        SET current_tokens = current_tokens + ?,
            current_cost = current_cost + ?
        WHERE id = ?
      `).run(tokens, costUsd, routeId);
    }
  } catch {}
}

/**
 * Resets token and cost spend on a specific model route in a pool.
 */
export function resetRouteSpend(routeId: string): void {
  if (!routeId) return;
  try {
    const db = getDatabase();
    db.query(`
      UPDATE pool_routes
      SET current_tokens = 0, current_cost = 0
      WHERE id = ?
    `).run(routeId);
  } catch {}
}

/**
 * Normalizes model identifier by removing vendor/namespace prefix (e.g. "openai/gpt-4o" -> "gpt-4o").
 */
export function stripProviderPrefix(model: string): string {
  if (!model) return '';
  const trimmed = model.trim();
  const slashIdx = trimmed.indexOf('/');
  return slashIdx !== -1 ? trimmed.slice(slashIdx + 1) : trimmed;
}

/**
 * Resolves the transparent upstream model name based on target provider conventions
 * and live zero-token discovered models.
 * - e.g. OpenRouter: 'gpt-4o' -> 'openai/gpt-4o'
 * - e.g. OpenAI native: 'openai/gpt-4o' -> 'gpt-4o'
 */
export function resolveModelForUpstream(
  requestedModel: string,
  provider: string,
  discoveredModelsJson?: string | null,
  baseUrl?: string
): string {
  if (!requestedModel || requestedModel === '*' || requestedModel === 'unknown') return requestedModel;
  const stripped = stripProviderPrefix(requestedModel);
  let discovered: string[] = [];
  try {
    if (discoveredModelsJson) {
      const parsed = typeof discoveredModelsJson === 'string' ? JSON.parse(discoveredModelsJson) : discoveredModelsJson;
      if (Array.isArray(parsed)) discovered = parsed;
    }
  } catch {}

  // 1. Corrispondenza esatta già presente tra i modelli scoperti
  if (discovered.includes(requestedModel)) return requestedModel;

  // 2. Corrispondenza con prefisso (es. OpenRouter: 'gpt-4o' -> 'openai/gpt-4o')
  // On OpenRouter the prefix is the vendor, part of the name
  if (provider.toLowerCase() === 'openrouter' && requestedModel.includes('/')) return requestedModel;

  const prefixed = discovered.find((m) => m.endsWith(`/${stripped}`) && !changesVendor(requestedModel, m, provider, baseUrl));
  if (prefixed) return prefixed;

  // 3. Corrispondenza senza prefisso (es. OpenAI: 'openai/gpt-4o' -> 'gpt-4o')
  const directMatch = discovered.find((m) => m === stripped && !changesVendor(requestedModel, m, provider, baseUrl));
  if (directMatch) return directMatch;

  // 4. The catalog says how OpenRouter calls it
  if (provider.toLowerCase() === 'openrouter') return nameOnOpenRouter(stripped) ?? requestedModel;

  // "accounts/fireworks/models/x" is a whole name, not a prefix
  if (requestedModel.startsWith('accounts/')) return requestedModel;
  // Nor is a name the provider itself files with the maker in front, like "openai/gpt-oss-120b" on Groq
  if (currentCatalog()[providerId(provider)]?.models?.[requestedModel]) return requestedModel;

  // 5. Without the prefix, unless that would call somebody else's model
  return changesVendor(requestedModel, stripped, provider, baseUrl) ? requestedModel : stripped;
}

function testWildcard(pattern: string, value: string): boolean {
  if (pattern === '*' || pattern === value) return true;
  if (!pattern.includes('*')) return pattern === value;
  const regexStr = '^' + pattern.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$';
  try {
    return new RegExp(regexStr).test(value);
  } catch {
    return pattern === value;
  }
}

/**
 * Validates a model id supplied by a client. Wildcards and the internal sentinels
 * ('*', 'unknown') are only meaningful in stored patterns (routes, allowed_models)
 * and must never be accepted from a request.
 */
export function isValidClientModel(model: unknown): model is string {
  if (typeof model !== 'string') return false;
  const m = model.trim();
  if (!m) return false;
  if (m.toLowerCase() === 'unknown') return false;
  return !/[*?\[\]{}]/.test(m);
}

/**
 * Matches a model identifier against a pattern (e.g. "gpt-4o", "*-mini", "openai/*").
 * A vendor prefix is a condition when both sides have one: "openai/*" matches "openai/gpt-4o" and never
 * "anthropic/claude". When only one side has it the names are compared without ("openai/gpt-4o" and
 * "gpt-4o" are the same model); for "vendor/*" see makers.ts.
 */
export function matchModelPattern(pattern: string, requestedModel: string): boolean {
  if (pattern === '*' || requestedModel === '*' || requestedModel === 'unknown') return true;
  const p = pattern.trim().toLowerCase();
  const m = requestedModel.trim().toLowerCase();
  if (testWildcard(p, m)) return true;
  if (p.includes('/') === m.includes('/')) return false;
  const bare = stripProviderPrefix(p);
  if (p.includes('/') && bare === '*') return isVendorsModel(p.split('/')[0]!, m);
  return testWildcard(bare, stripProviderPrefix(m));
}

/**
 * Returns available active upstream keys for a pool and requested model,
 * respecting route priority (0 = first, 1 = fallback, etc.) and cooldowns.
 */
export function getAvailableKeysForPool(poolId: string, requestedModel: string = '*', requiredSchema?: string): UpstreamKey[] {
  const db = getDatabase();
  const now = Date.now();

  // Upstream keys serve a pool only through its routes, in priority order
  const keys = db.query(`
    SELECT k.*, r.id as route_id, r.priority, r.model_pattern, r.target_model as route_target_model,
           r.reasoning_effort as route_reasoning_effort,
           r.token_limit as route_token_limit, r.current_tokens as route_current_tokens,
           r.cost_limit as route_cost_limit, r.current_cost as route_current_cost
    FROM pool_routes r
    JOIN upstream_keys k ON k.id = r.upstream_key_id
    WHERE r.pool_id = ? AND k.is_active = 1
    ORDER BY r.priority ASC, r.created_at ASC
  `).all(poolId) as (UpstreamKey & {
    route_id?: string;
    priority: number;
    model_pattern: string;
    route_target_model?: string | null;
    route_reasoning_effort?: string | null;
    route_token_limit?: number;
    route_current_tokens?: number;
    route_cost_limit?: number;
    route_current_cost?: number;
  })[];

  return keys.filter((k) => {
    // Exclude keys in cooldown
    if (k.cooldown_until > now) {
      return false;
    }

    // Exclude if key does not support required API schema
    if (requiredSchema && !takesKind(k, requiredSchema)) {
      return false;
    }

    // Check key budget limits (tokens or USD) and automated cadence reset
    const keyBudgetLimit = k.budget_limit && k.budget_limit > 0 ? k.budget_limit : 0;
    const keyBudgetType = k.budget_type || 'tokens';
    const keyCadence = k.budget_cadence || 'daily';

    if (keyBudgetLimit > 0) {
      const resetTime = k.spend_reset_at || 0;
      if (resetTime > 0 && now >= resetTime) {
        const nextReset = calculateNextResetAt(keyCadence as any, now);
        db.query(`
          UPDATE upstream_keys
          SET current_spend_tokens = 0, current_spend_usd = 0, current_daily_tokens = 0,
              spend_reset_at = ?, daily_tokens_reset_at = ?, updated_at = ?
          WHERE id = ?
        `).run(nextReset, nextReset, now, k.id);
        (k as any).current_spend_tokens = 0;
        (k as any).current_spend_usd = 0;
        k.current_daily_tokens = 0;
        (k as any).spend_reset_at = nextReset;
        k.daily_tokens_reset_at = nextReset;
      }

      if (keyBudgetType === 'usd' && ((k as any).current_spend_usd || 0) >= keyBudgetLimit) {
        return false;
      }
      if (keyBudgetType === 'tokens') {
        const tokensSpent = k.current_spend_tokens || 0;
        if (tokensSpent >= keyBudgetLimit) {
          return false;
        }
      }
    }

    // Exclude if route has reached its specific token or cost limit for this model
    if ((k as any).route_token_limit && (k as any).route_token_limit > 0 && ((k as any).route_current_tokens || 0) >= (k as any).route_token_limit) {
      return false;
    }
    if ((k as any).route_cost_limit && (k as any).route_cost_limit > 0 && ((k as any).route_current_cost || 0) >= (k as any).route_cost_limit) {
      return false;
    }

    // Model pattern matching if pattern specified
    if (k.model_pattern && k.model_pattern !== '*' && requestedModel !== '*' && requestedModel !== 'unknown') {
      const patterns = k.model_pattern.split(',').map((s) => s.trim().toLowerCase());
      const reqLower = requestedModel.toLowerCase();
      const matched = patterns.some((p) => matchModelPattern(p, reqLower));
      if (!matched) return false;
    }

    return true;
  });
}

/** The route's explicit target model, if any. */
function routeTargetModel(route: UpstreamKey): string | null {
  const t = (route as any).route_target_model;
  return typeof t === 'string' && t.trim() ? t.trim() : null;
}

/** The model named by a pattern made of a single name without wildcards, else null. */
export function singleModelOfPattern(pattern: string | null | undefined): string | null {
  const parts = (pattern || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length !== 1) return null;
  return /[*?]/.test(parts[0]!) ? null : parts[0]!;
}

/** Reasoning policy in force on a route: its own, else the pool's. */
function effectivePolicyOf(route: UpstreamKey, poolPolicy: string): string {
  const own = (route as any).route_reasoning_effort;
  return own && own !== 'inherit' ? own : poolPolicy;
}

/**
 * True when at least one route of the pools could respect the conditions for this model, even if it is
 * paused or out of quota now. False means that waiting does not help: the configuration must change.
 */
export function requirementsCanBeMet(poolIds: string[], requestedModel: string, requiredSchema: string | undefined, requirements: Requirements): boolean {
  if (requirements.size === 0) return true;
  const db = getDatabase();
  for (const poolId of poolIds) {
    const pool = db.query('SELECT reasoning_policy FROM pools WHERE id = ?').get(poolId) as { reasoning_policy?: string } | null;
    const routes = db.query(`
      SELECT k.*, r.model_pattern, r.target_model as route_target_model, r.reasoning_effort as route_reasoning_effort
      FROM pool_routes r JOIN upstream_keys k ON k.id = r.upstream_key_id
      WHERE r.pool_id = ? AND k.is_active = 1
    `).all(poolId) as (UpstreamKey & { model_pattern?: string })[];
    for (const r of routes) {
      if (requiredSchema && !takesKind(r, requiredSchema)) continue;
      if (!(r.model_pattern || '*').split(',').some((p) => matchModelPattern(p.trim(), requestedModel))) continue;
      const targetModel = effectiveRouteModel(r, requestedModel);
      if (routeMeets(r, requirements, { requestedModel, targetModel, reasoningPolicy: effectivePolicyOf(r, pool?.reasoning_policy || 'inherit') })) return true;
    }
  }
  return false;
}

/** The model a route sends upstream for a requested model. */
export function effectiveRouteModel(route: UpstreamKey, requestedModel: string): string {
  const explicit = routeTargetModel(route);
  if (explicit) return explicit;
  let target = requestedModel;
  const pat = (route as any).model_pattern as string | undefined;
  if (pat && pat !== '*') {
    const patterns = pat.split(',').map((s) => s.trim());
    const match = patterns.find((p) => matchModelPattern(p, requestedModel));
    if (match && !match.includes('*')) target = match;
    else if (requestedModel === '*' || requestedModel === 'unknown') target = patterns[0]!;
  }
  return resolveModelForUpstream(target, route.provider, route.discovered_models, route.base_url);
}

// Rate limits that concern one model of a key (free tiers count per model): "keyId\nmodel" -> until.
// In memory, like the circuit breaker.
const modelCooldowns = new Map<string, number>();
const modelCooldownId = (keyId: string, model: string) => `${keyId}\n${model}`;

/** End of the cooldown of one model on one key (0 = available). */
export function modelCooldownUntil(keyId: string, model: string): number {
  const id = modelCooldownId(keyId, model);
  const until = modelCooldowns.get(id) || 0;
  if (until && until <= Date.now()) {
    modelCooldowns.delete(id);
    return 0;
  }
  return until;
}

/** Latest cooldown among the models of a key (0 = none), for the dashboard. */
export function anyModelCooldown(keyId: string): { model: string; until: number } | null {
  let found: { model: string; until: number } | null = null;
  for (const id of [...modelCooldowns.keys()]) {
    const [k, model] = id.split('\n') as [string, string];
    if (k !== keyId) continue;
    const until = modelCooldownUntil(k, model);
    if (until && (!found || until > found.until)) found = { model, until };
  }
  return found;
}

export function clearModelCooldowns(keyId?: string): void {
  if (!keyId) return modelCooldowns.clear();
  for (const id of [...modelCooldowns.keys()]) if (id.startsWith(`${keyId}\n`)) modelCooldowns.delete(id);
}

/**
 * Handles HTTP 429. When the same key serves this pool with another model, only the limited model
 * is paused, so the other one can still answer; otherwise the whole key goes into cooldown.
 */
export function markRateLimited(
  key: UpstreamKey,
  model: string,
  poolId: string,
  requestedModel: string,
  retryAfterHeader?: string | null
): void {
  const siblings = getDatabase().query(`
    SELECT k.*, r.model_pattern, r.target_model as route_target_model
    FROM pool_routes r JOIN upstream_keys k ON k.id = r.upstream_key_id
    WHERE r.pool_id = ? AND k.id = ?
  `).all(poolId, key.id) as UpstreamKey[];
  const hasOtherModel = siblings.length > 1 && siblings.some((r) => effectiveRouteModel(r, requestedModel) !== model);
  if (!hasOtherModel) {
    markKeyCooldown(key, retryAfterHeader);
    return;
  }
  const ms = calculateCooldownMs(0, retryAfterHeader);
  modelCooldowns.set(modelCooldownId(key.id, model), Date.now() + ms);
  markKeyError(key.id, `Model ${model} rate limited (HTTP 429), paused for ${Math.round(ms / 1000)}s`);
}

export const CREDENTIAL_ERROR_PREFIX = 'Provider rejected this key';
const CREDENTIAL_COOLDOWN_MS = 5 * 60_000;

/**
 * The provider refused the key itself (401) or its credit (402): leave a visible reason in the
 * dashboard and alert the administrator. A 401 always concerns the key, so it is paused at once. A 402
 * may depend on the size of one request (some providers check the credit against max_tokens): it only
 * counts towards the circuit breaker, which pauses the key briefly after repeated failures.
 */
export function markKeyRejected(key: UpstreamKey, status: number, reason: string): void {
  const now = Date.now();
  const msg = `${CREDENTIAL_ERROR_PREFIX} (HTTP ${status}): ${reason}`;
  if (status !== 401) {
    recordTransientFailure(key, msg);
    notifyKeyErrorAsync(key, msg);
    return;
  }
  getDatabase().query(`
    UPDATE upstream_keys SET cooldown_until = ?, fail_count = fail_count + 1, last_error = ?, updated_at = ? WHERE id = ?
  `).run(now + CREDENTIAL_COOLDOWN_MS, msg, now, key.id);
  notifyKeyErrorAsync(key, msg);
}

/**
 * Selects an upstream key for a pool and requested model according to configured priority.
 * Tiers of equal priority are selected round-robin to distribute traffic.
 * `excludeIds` holds what this request already tried: a route id excludes that route,
 * a key id excludes every route of the key.
 */
export function selectKeyFromPool(
  poolId: string,
  excludeKeyIds: Set<string> = new Set(),
  requestedModel: string = '*',
  requiredSchema?: string,
  notes?: string[],
  requirements: Requirements = NO_REQUIREMENTS
): SelectedKey | null {
  const db = getDatabase();
  const notTried = (k: UpstreamKey) => !excludeKeyIds.has(k.id) && !excludeKeyIds.has((k as any).route_id);

  const pool = db.query('SELECT allow_cross_model_fallback, reasoning_policy FROM pools WHERE id = ?').get(poolId) as { allow_cross_model_fallback?: number; reasoning_policy?: string } | null;
  const poolPolicy = pool?.reasoning_policy || 'inherit';
  const meets = (k: UpstreamKey, targetModel: string) =>
    routeMeets(k, requirements, { requestedModel, targetModel, reasoningPolicy: effectivePolicyOf(k, poolPolicy) });
  const available = getAvailableKeysForPool(poolId, requestedModel, requiredSchema).filter((k) => {
    const target = effectiveRouteModel(k, requestedModel);
    return notTried(k) && !modelCooldownUntil(k.id, target) && meets(k, target);
  });

  if (available.length > 0) {
    // Find lowest priority number in available keys (0 is highest priority)
    const minPriority = (available[0] as any).priority ?? 0;
    const topTier = available.filter((k) => ((k as any).priority ?? 0) === minPriority);

    const idx = nextRoundRobinIndex(poolId, minPriority, topTier.length);

    const orderedCandidates = [
      ...topTier.slice(idx),
      ...topTier.slice(0, idx),
      ...available.filter((k) => ((k as any).priority ?? 0) > minPriority),
    ];

    for (const candidate of orderedCandidates) {
      const dec = decryptSecret(candidate.encrypted_key);
      if (!dec.success || !dec.data) {
        markKeyError(candidate.id, `Decryption error: ${dec.error || 'Unknown'}`);
        excludeKeyIds.add(candidate.id);
        continue;
      }

      const effectivePolicy = effectivePolicyOf(candidate, poolPolicy);
      const explicitTarget = routeTargetModel(candidate);
      if (explicitTarget) {
        return {
          key: candidate,
          apiKey: dec.data,
          routeId: (candidate as any).route_id,
          poolId,
          targetModel: explicitTarget,
          targetModelExplicit: true,
          isCrossModelFallback: false,
          reasoningPolicy: effectivePolicy,
        };
      }

      const targetModel = effectiveRouteModel(candidate, requestedModel);

      return {
        key: candidate,
        apiKey: dec.data,
        routeId: (candidate as any).route_id,
        poolId,
        targetModel,
        isCrossModelFallback: false,
        reasoningPolicy: effectivePolicy,
      };
    }
  }

  // Cross-model fallback: when no route serves the requested model, a pool that allows it
  // answers with another route, but only one whose model is known: its explicit target_model
  // or a single model name without wildcards in model_pattern. Routes without a determinable
  // model are skipped and the reason is reported through `notes` (it ends up in the request log).
  if (pool && (pool.allow_cross_model_fallback === 1 || (pool.allow_cross_model_fallback as any) === true)) {
    const fallbackRoutes = getAvailableKeysForPool(poolId, '*', requiredSchema).filter(notTried);
    for (const candidate of fallbackRoutes) {
      const fallbackModel = routeTargetModel(candidate) || singleModelOfPattern((candidate as any).model_pattern);
      if (!fallbackModel) {
        notes?.push(
          `Cross-model fallback skipped route '${candidate.name}' (pattern '${(candidate as any).model_pattern || '*'}'): no target model set`
        );
        continue;
      }
      const explicit = !!routeTargetModel(candidate);
      if (!meets(candidate, fallbackModel)) continue;
      if (modelCooldownUntil(candidate.id, explicit ? fallbackModel : resolveModelForUpstream(fallbackModel, candidate.provider, candidate.discovered_models, candidate.base_url))) continue;

      const dec = decryptSecret(candidate.encrypted_key);
      if (!dec.success || !dec.data) {
        markKeyError(candidate.id, `Decryption error: ${dec.error || 'Unknown'}`);
        excludeKeyIds.add(candidate.id);
        continue;
      }

      const effectivePolicy = effectivePolicyOf(candidate, poolPolicy);

      return {
        key: candidate,
        apiKey: dec.data,
        routeId: (candidate as any).route_id,
        poolId,
        targetModel: explicit ? fallbackModel : resolveModelForUpstream(fallbackModel, candidate.provider, candidate.discovered_models, candidate.base_url),
        targetModelExplicit: explicit,
        isCrossModelFallback: true,
        reasoningPolicy: effectivePolicy,
      };
    }
  }

  return null;
}

/**
 * Fallback selector for multiple pools.
 */
export function selectKeyFromPools(
  poolIds: string[],
  excludeKeyIds: Set<string> = new Set(),
  requestedModel: string = '*',
  requiredSchema?: string,
  notes?: string[],
  requirements: Requirements = NO_REQUIREMENTS
): SelectedKey | null {
  for (const poolId of poolIds) {
    const budget = checkPoolBudget(poolId);
    if (!budget.allowed) continue;
    const selected = selectKeyFromPool(poolId, excludeKeyIds, requestedModel, requiredSchema, notes, requirements);
    if (selected) {
      return selected;
    }
  }
  return null;
}

/** Sent to clients instead of the provider's 401/402, which would read as a problem with their own CapyKey. */
export const CREDENTIALS_REFUSED_MESSAGE =
  'The upstream provider refused the credentials or credit configured for this pool. Ask an administrator to check the provider key.';

/**
 * Diagnoses why a pool has no active keys available (cooldown vs unrouted).
 */
export function diagnosePoolUnavailable(
  poolIds: string[],
  requestedModel: string = '*',
  requiredSchema?: string
): { isCooldown: boolean; retryAfterSeconds: number; reason: string; credentialError?: boolean } {
  let hasAnyMatchingKeys = false;
  let allRejected = true;
  let minCooldownRemaining = Infinity;
  const now = Date.now();
  const db = getDatabase();

  for (const poolId of poolIds) {
    const keys = db.query(`
      SELECT k.*, r.model_pattern, r.target_model as route_target_model
      FROM pool_routes r
      JOIN upstream_keys k ON r.upstream_key_id = k.id
      WHERE r.pool_id = ? AND k.is_active = 1
    `).all(poolId) as (UpstreamKey & { model_pattern?: string })[];

    for (const key of keys) {
      if (requiredSchema && !takesKind(key, requiredSchema)) {
        continue;
      }

      if (key.model_pattern && key.model_pattern !== '*' && requestedModel !== '*' && requestedModel !== 'unknown') {
        const patterns = key.model_pattern.split(',').map((s: string) => s.trim().toLowerCase());
        const matched = patterns.some((p: string) => matchModelPattern(p, requestedModel));
        if (!matched) continue;
      }

      hasAnyMatchingKeys = true;
      const until = Math.max(key.cooldown_until || 0, modelCooldownUntil(key.id, effectiveRouteModel(key, requestedModel)));
      if (!(until > now && key.last_error?.startsWith(CREDENTIAL_ERROR_PREFIX))) allRejected = false;
      if (until > now) {
        const remainingSec = Math.ceil((until - now) / 1000);
        if (remainingSec < minCooldownRemaining) {
          minCooldownRemaining = remainingSec;
        }
      }
    }
  }

  if (hasAnyMatchingKeys && allRejected) {
    return { isCooldown: false, retryAfterSeconds: 0, reason: CREDENTIALS_REFUSED_MESSAGE, credentialError: true };
  }

  if (hasAnyMatchingKeys && minCooldownRemaining < Infinity) {
    return {
      isCooldown: true,
      retryAfterSeconds: Math.max(1, minCooldownRemaining),
      reason: 'All upstream providers in this pool are currently cooling down. Please retry shortly.',
    };
  }

  return {
    isCooldown: false,
    retryAfterSeconds: 0,
    reason: hasAnyMatchingKeys
      ? 'All upstream keys in this pool have exhausted their daily quotas'
      : `No upstream routes configured for model '${requestedModel}' in this pool`,
  };
}

/**
 * Transforms request payload based on custom schema config or reasoning mappings.
 */
export function transformPayloadForUpstream(
  parsedBody: any,
  upstreamKey: UpstreamKey
): { body: string; headers: Record<string, string> } {
  const customHeaders: Record<string, string> = {};
  if (!parsedBody || typeof parsedBody !== 'object') {
    return { body: JSON.stringify(parsedBody || {}), headers: customHeaders };
  }

  // Deep clone payload to avoid mutating original object across retries
  let payload: any;
  try {
    payload = JSON.parse(JSON.stringify(parsedBody));
  } catch {
    payload = { ...parsedBody };
  }

  // Parse custom_schema_config if present
  let customConfig: any = null;
  if (upstreamKey.custom_schema_config) {
    try {
      customConfig = JSON.parse(upstreamKey.custom_schema_config);
    } catch {}
  }

  if (customConfig && typeof customConfig === 'object') {
    // 1. Parameter renames (e.g. reasoning_effort -> thinking_effort or thinkingConfig.thinking_level)
    if (customConfig.param_renames && typeof customConfig.param_renames === 'object') {
      for (const [sourceKey, targetKey] of Object.entries(customConfig.param_renames)) {
        if (payload[sourceKey] !== undefined) {
          const val = payload[sourceKey];
          delete payload[sourceKey];
          // Handle nested dot notation like "thinkingConfig.level" with prototype pollution safety
          if (typeof targetKey === 'string' && targetKey.includes('.')) {
            const parts = targetKey.split('.');
            if (parts.some((p) => p === '__proto__' || p === 'constructor' || p === 'prototype')) {
              continue;
            }
            let curr = payload;
            for (let i = 0; i < parts.length - 1; i++) {
              curr[parts[i]] = curr[parts[i]] || {};
              curr = curr[parts[i]];
            }
            curr[parts[parts.length - 1]] = val;
          } else if (typeof targetKey === 'string') {
            payload[targetKey] = val;
          }
        }
      }
    }

    // 2. Value mappings (e.g. { "reasoning_value_map": { "low": "minimal", "high": "max" } })
    if (customConfig.reasoning_value_map && typeof customConfig.reasoning_value_map === 'object') {
      const currentVal = payload.reasoning_effort || payload.thinking_effort;
      if (currentVal && customConfig.reasoning_value_map[currentVal]) {
        const mapped = customConfig.reasoning_value_map[currentVal];
        if (payload.reasoning_effort) payload.reasoning_effort = mapped;
        if (payload.thinking_effort) payload.thinking_effort = mapped;
      }
    }

    // 3. Body overrides (e.g. default parameters injected)
    if (customConfig.body_overrides && typeof customConfig.body_overrides === 'object') {
      Object.assign(payload, customConfig.body_overrides);
    }

    // 4. Header overrides
    if (customConfig.header_overrides && typeof customConfig.header_overrides === 'object') {
      for (const [hKey, hVal] of Object.entries(customConfig.header_overrides)) {
        if (typeof hVal === 'string') {
          customHeaders[hKey] = hVal;
        }
      }
    }
  }

  return {
    body: JSON.stringify(payload),
    headers: customHeaders,
  };
}

/**
 * Mark a key as having an error (e.g. invalid key or bad decryption).
 */
export function markKeyError(keyId: string, errorMsg: string): void {
  const db = getDatabase();
  const now = Date.now();
  db.query(`
    UPDATE upstream_keys
    SET last_error = ?, updated_at = ?
    WHERE id = ?
  `).run(errorMsg, now, keyId);
}

/**
 * Mark key as successful: reset fail_count and clear last_error.
 */
export function markKeySuccess(keyId: string, model?: string): void {
  transientFailures.delete(keyId);
  if (model) consecutiveTimeouts.delete(modelCooldownId(keyId, model));
  const db = getDatabase();
  const now = Date.now();
  db.query(`
    UPDATE upstream_keys
    SET fail_count = 0, last_error = NULL, updated_at = ?
    WHERE id = ?
  `).run(now, keyId);
}

/**
 * Calculates cooldown duration after HTTP 429. Retry-After (seconds or HTTP date) is honoured
 * (capped at 1 hour); otherwise progressive backoff: fail_count 0 -> 20s, 1 -> 60s, >= 2 -> 300s.
 */
export function calculateCooldownMs(failCount: number, retryAfterHeader?: string | null): number {
  const MAX_RETRY_AFTER_MS = 3_600_000;
  if (retryAfterHeader) {
    const seconds = parseInt(retryAfterHeader, 10);
    if (!isNaN(seconds) && seconds > 0) {
      return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
    }
    const parsedDate = Date.parse(retryAfterHeader);
    if (!isNaN(parsedDate) && parsedDate > Date.now()) {
      return Math.min(parsedDate - Date.now(), MAX_RETRY_AFTER_MS);
    }
  }

  if (failCount === 0) return 20_000;
  if (failCount === 1) return 60_000;
  return 300_000;
}

/**
 * Short escalating cooldown after 5xx / network errors so a dead upstream is not retried first
 * on every request: fail_count 0 -> 15s, 1 -> 30s, >= 2 -> 60s.
 */
export function calculateTransientCooldownMs(failCount: number): number {
  if (failCount <= 0) return 15_000;
  if (failCount === 1) return 30_000;
  return 60_000;
}

// In-memory circuit breaker: keyId -> timestamps of recent transient upstream failures.
const transientFailures = new Map<string, number[]>();

export function getBreakerConfig(): { threshold: number; windowMs: number } {
  const t = parseInt(process.env.CAPY_BREAKER_THRESHOLD || '', 10);
  const w = parseInt(process.env.CAPY_BREAKER_WINDOW_MS || '', 10);
  return {
    threshold: Number.isFinite(t) && t > 0 ? t : 3,
    windowMs: Number.isFinite(w) && w > 0 ? w : 30_000,
  };
}

export function clearFailureBreaker(keyId?: string): void {
  if (keyId) {
    transientFailures.delete(keyId);
    for (const id of [...consecutiveTimeouts.keys()]) if (id.startsWith(`${keyId}\n`)) consecutiveTimeouts.delete(id);
  } else {
    transientFailures.clear();
    consecutiveTimeouts.clear();
  }
}

// Consecutive first-byte timeouts per key and model. Counted apart from the breaker: timeouts are too
// far apart to fit in its window. Only the model that hangs is paused, because one caller with very long
// prompts must not take a shared key offline for everybody.
const consecutiveTimeouts = new Map<string, number>();
export const TIMEOUTS_BEFORE_COOLDOWN = 3;
const TIMEOUT_COOLDOWN_MS = 2 * 60_000;

/** Records a first-byte timeout; the third in a row pauses that model on that key. Returns true when paused. */
export function recordUpstreamTimeout(key: UpstreamKey, model: string, reason: string): boolean {
  const id = modelCooldownId(key.id, model);
  const count = (consecutiveTimeouts.get(id) || 0) + 1;
  if (count < TIMEOUTS_BEFORE_COOLDOWN) {
    consecutiveTimeouts.set(id, count);
    markKeyError(key.id, `${model}: ${reason}`);
    return false;
  }
  consecutiveTimeouts.delete(id);
  modelCooldowns.set(id, Date.now() + TIMEOUT_COOLDOWN_MS);
  markKeyError(key.id, `${model}: ${reason}. ${count} timeouts in a row, paused for ${TIMEOUT_COOLDOWN_MS / 60_000} minutes`);
  return true;
}

/**
 * Records a transient upstream failure (5xx or network error before a response) and trips a short
 * cooldown only after `threshold` failures within `windowMs`, so a single caller who provokes one
 * upstream error cannot take a shared key offline. Returns true when the cooldown was applied.
 */
export function recordTransientFailure(key: UpstreamKey, reason: string): boolean {
  const db = getDatabase();
  const now = Date.now();
  const { threshold, windowMs } = getBreakerConfig();
  const recent = (transientFailures.get(key.id) || []).filter((ts) => now - ts < windowMs);
  recent.push(now);

  if (recent.length < threshold) {
    transientFailures.set(key.id, recent);
    try {
      db.query('UPDATE upstream_keys SET last_error = ?, updated_at = ? WHERE id = ?').run(reason, now, key.id);
    } catch {}
    return false;
  }

  transientFailures.delete(key.id);
  const row = db.query('SELECT fail_count FROM upstream_keys WHERE id = ?').get(key.id) as { fail_count?: number } | null;
  const cooldownMs = calculateTransientCooldownMs(row?.fail_count ?? key.fail_count ?? 0);
  const msg = `${reason}. ${recent.length} failures in ${Math.round(windowMs / 1000)}s: cooldown for ${Math.round(cooldownMs / 1000)}s`;
  db.query(`
    UPDATE upstream_keys
    SET cooldown_until = ?, fail_count = fail_count + 1, last_error = ?, updated_at = ?
    WHERE id = ?
  `).run(now + cooldownMs, msg, now, key.id);
  return true;
}

/**
 * Puts an upstream key into cooldown after HTTP 429, incrementing fail_count.
 */
export function markKeyCooldown(key: UpstreamKey, retryAfterHeader?: string | null): void {
  const db = getDatabase();
  const cooldownMs = calculateCooldownMs(key.fail_count, retryAfterHeader);
  const now = Date.now();
  const cooldownUntil = now + cooldownMs;
  const newFailCount = key.fail_count + 1;
  const errorMsg = `Rate limited (HTTP 429). Cooldown for ${Math.round(cooldownMs / 1000)}s until ${new Date(cooldownUntil).toISOString()}`;

  db.query(`
    UPDATE upstream_keys
    SET cooldown_until = ?, fail_count = ?, last_error = ?, updated_at = ?
    WHERE id = ?
  `).run(cooldownUntil, newFailCount, errorMsg, now, key.id);

  notifyKeyCooldownAsync(key, newFailCount, Math.round(cooldownMs / 1000), errorMsg);
}

/**
 * Resets cooldown for a key immediately.
 */
export function resetKeyCooldown(keyId: string): void {
  clearFailureBreaker(keyId);
  clearModelCooldowns(keyId);
  const db = getDatabase();
  const now = Date.now();
  db.query(`
    UPDATE upstream_keys
    SET cooldown_until = 0, fail_count = 0, last_error = NULL, updated_at = ?
    WHERE id = ?
  `).run(now, keyId);
}
