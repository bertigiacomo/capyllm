import type { UpstreamKey } from '../db';

/**
 * Conditions a client can put on one request with the `x-capyllm-require` header, for applications that
 * choose model and reasoning level themselves, or handle data that must not be used for training.
 * CapyLLM either respects them or refuses the request: it never relaxes them silently.
 */
export const REQUIREMENTS = {
  'exact-model': 'Only the requested model: no fallback to another one, no route that calls a different model',
  'exact-reasoning': 'The reasoning level of the request is not overridden by a pool or route policy',
  'no-training': 'Only providers declared by the administrator as not training on the data',
} as const;

export type Requirement = keyof typeof REQUIREMENTS;
export type Requirements = ReadonlySet<Requirement>;
export const NO_REQUIREMENTS: Requirements = new Set();
export const REQUIRE_HEADER = 'x-capyllm-require';

/** Parses the header. An unknown condition is an error: the client must know it would not be respected. */
export function parseRequirements(header: string | undefined): { requirements: Requirements } | { error: string } {
  const names = (header || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const unknown = names.filter((n) => !Object.hasOwn(REQUIREMENTS, n));
  if (unknown.length > 0) {
    return { error: `Unknown condition in ${REQUIRE_HEADER}: ${unknown.join(', ')}. Supported: ${Object.keys(REQUIREMENTS).join(', ')}` };
  }
  return { requirements: new Set(names as Requirement[]) };
}

/** Body fields a key's custom schema config writes over the client's request. */
function overriddenFields(key: UpstreamKey): string[] {
  try {
    const config = JSON.parse(key.custom_schema_config || '{}');
    return [...Object.keys(config?.body_overrides || {}), ...(config?.reasoning_value_map ? ['reasoning'] : [])];
  } catch {
    return [];
  }
}

/** Providers write the same model with different paths (accounts/fireworks/models/kimi-k2, moonshotai/kimi-k2). */
const baseName = (model: string) => model.trim().toLowerCase().split('/').pop()!;

/** Whether a route respects the conditions, given the model it would call and the policy in force on it. */
export function routeMeets(
  key: UpstreamKey,
  requirements: Requirements,
  route: { requestedModel: string; targetModel: string; reasoningPolicy: string }
): boolean {
  if (requirements.size === 0) return true;
  const overridden = overriddenFields(key);
  if (requirements.has('no-training') && key.data_training !== 'no') return false;
  if (requirements.has('exact-model')) {
    if (baseName(route.targetModel) !== baseName(route.requestedModel) || overridden.includes('model')) return false;
  }
  if (requirements.has('exact-reasoning')) {
    if (route.reasoningPolicy && route.reasoningPolicy !== 'inherit') return false;
    if (overridden.some((f) => ['reasoning', 'reasoning_effort', 'thinking', 'budget_tokens'].includes(f))) return false;
  }
  return true;
}
