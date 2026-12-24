/**
 * What CapyLLM knows about providers that models.dev does not say: other names, addresses, and what their APIs
 * accept. How OpenRouter names its models is in makers.ts and pool.ts.
 */

/** Other names in use for a provider. The value is its models.dev id. */
const ALIASES: Record<string, string> = {
  gemini: 'google', claude: 'anthropic', together: 'togetherai', together_ai: 'togetherai', fireworks: 'fireworks-ai',
  // As OpenRouter writes them
  mistralai: 'mistral', 'x-ai': 'xai', 'z-ai': 'zai', qwen: 'alibaba',
};

/** One name for each provider: "gemini" and "google" are the same company. */
export function providerId(name: string): string {
  const id = (name || '').toLowerCase().trim();
  return ALIASES[id] ?? id;
}

/** Google's OpenAI-compatible API: only the Authorization header, `reasoning_effort` for every model, no `thinking`. */
export const isGoogle = (provider: string) => providerId(provider) === 'google';

/** The provider's own API, for those models.dev lists without an address. */
export const ADDRESSES: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta/openai',
  groq: 'https://api.groq.com/openai/v1',
  mistral: 'https://api.mistral.ai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  togetherai: 'https://api.together.xyz/v1',
  xai: 'https://api.x.ai/v1',
  cerebras: 'https://api.cerebras.ai/v1',
  cohere: 'https://api.cohere.ai/compatibility/v1',
};

/** Whether an address is the given API or a regional one under it, like "eu.api.openai.com". */
export function isAddressOf(baseUrl: string, api: string | undefined): boolean {
  try {
    const host = new URL(baseUrl).host;
    const official = new URL(api!).host;
    return host === official || host.endsWith(`.${official}`);
  } catch {
    return false;
  }
}

/** OpenAI itself, not a compatible server configured as "openai". */
export const isOpenAiHost = (baseUrl: string) => isAddressOf(baseUrl, ADDRESSES.openai);

/** Providers whose chat/completions endpoint is known to accept stream_options.include_usage. */
const STREAM_USAGE = new Set(['openai', 'openrouter', 'groq', 'deepseek', 'togetherai', 'fireworks-ai', 'xai', 'cerebras', 'azure', 'google']);
export const acceptsStreamUsage = (provider: string) => STREAM_USAGE.has(providerId(provider));

/**
 * The parameters that switch thinking off, for a model that models.dev lists with an on/off switch but no "none"
 * level: sending the lowest level instead would bill reasoning the caller refused. models.dev says that the switch
 * exists, not how each provider writes it. Undefined where "none" is the best known answer.
 */
export function thinkingOffSwitch(provider: string, listsEfforts: boolean): Record<string, unknown> | undefined {
  const id = providerId(provider);
  if (id === 'openrouter' || id === 'fireworks-ai') return { reasoning_effort: 'none' };
  if (id === 'togetherai') return { reasoning: { enabled: false } };
  if (id.startsWith('alibaba')) return { enable_thinking: false };
  if (id === 'google') return undefined;
  if (listsEfforts || /^(deepseek|zai|zhipuai|moonshotai|anthropic)/.test(id)) return { thinking: { type: 'disabled' } };
  return undefined;
}
