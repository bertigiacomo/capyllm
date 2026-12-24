import type { UpstreamKey } from '../db';

/**
 * The kinds of request a provider takes. Nobody publishes this in a form a program can read, so the provider is
 * asked when it is added, and the answer is kept with its key.
 */
const PATHS: Record<string, string> = {
  chat_completions: '/chat/completions',
  responses: '/responses',
  embeddings: '/embeddings',
  decision: '/systemone',
};
const ALL_KINDS = Object.keys(PATHS);

/** The kind of a request, from the address the application called. */
export function kindOfEndpoint(endpoint: string): string {
  if (endpoint.includes('/decision')) return 'decision';
  return ALL_KINDS.find((kind) => endpoint.includes(PATHS[kind]!)) ?? 'chat_completions';
}

/** A list written by an administrator: an array, JSON or names separated by commas. Null means every kind. */
export function parseKinds(value: string[] | string | null): string[] {
  if (value === null) return ALL_KINDS;
  let list: unknown = value;
  if (typeof value === 'string') {
    try {
      list = JSON.parse(value);
    } catch {
      list = value.split(',');
    }
  }
  return (Array.isArray(list) ? list : [value]).filter((kind) => typeof kind === 'string').map((kind) => kind.trim()).filter(Boolean);
}

/** The kinds saved with a key. Keys from before this list existed have one kind only. */
export function kindsOf(key: Pick<UpstreamKey, 'supported_schemas' | 'api_schema'>): string[] {
  const kinds = key.supported_schemas ? parseKinds(key.supported_schemas) : [];
  return kinds.length > 0 ? kinds : [key.api_schema || 'chat_completions'];
}

/** Whether a key can be used for a kind of request. "custom" is a server that does what its administrator says. */
export function takesKind(key: Pick<UpstreamKey, 'supported_schemas' | 'api_schema'>, kind?: string): boolean {
  if (!kind || kind === '*') return true;
  return kindsOf(key).some((k) => k === kind || k === '*' || k === 'all' || k === 'custom');
}

/**
 * Asks a provider which kinds it takes, without spending tokens: an empty request to an address that exists is
 * refused because the model is missing, one to an address that does not exist gets 404. When nothing can be told,
 * everything is assumed to exist: a wrong guess costs a 404 and a move to the next provider.
 */
export async function discoverKinds(baseUrl: string, apiKey: string, timeoutMs = 5000): Promise<string[]> {
  const base = baseUrl.trim().replace(/\/+$/, '');
  const exists = async (path: string) => {
    try {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.body?.cancel();
      return res.status !== 404 && res.status !== 405;
    } catch {
      return true;
    }
  };
  const found = await Promise.all(ALL_KINDS.map((kind) => exists(PATHS[kind]!)));
  return found.includes(true) ? ALL_KINDS.filter((_, i) => found[i]) : ALL_KINDS;
}
