import { sanitizeErrorMessage } from '../crypto';
import { isGoogle } from './providers';

/** What the answers and failures of a provider mean for the request, for the key and for the log. */

/** Statuses that make the relay try the next key: refused key, model not found there, rate limit, timeouts, server errors. */
export const FAILOVER_STATUSES = new Set([401, 402, 403, 404, 408, 429, 500, 502, 503, 504, 529]);
/** The provider refused the key itself or its credit. 403 may concern one model or one prompt: it only fails over. */
export const CREDENTIAL_STATUSES = new Set([401, 402]);

/** Server-side statuses that count towards the per-key circuit breaker. */
export const BREAKER_STATUSES = new Set([500, 502, 503, 504, 529]);
/**
 * Statuses safe for a single same-key retry: explicit overload signals that occur before any
 * generation is processed. 500/502/504 may follow a processed (and billed) generation: never retried.
 */
export const SAME_KEY_RETRY_STATUSES = new Set([503, 529]);

/** Connection-level failures that happen before the request reaches the model (no response headers). */
export function isPreProcessingConnectionError(err: any): boolean {
  const code = String(err?.code || '');
  if (['ECONNREFUSED', 'ConnectionRefused', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'FailedToOpenSocket'].includes(code)) return true;
  const msg = String(err?.message || '');
  return /ECONNREFUSED|ConnectionRefused|ENOTFOUND|EAI_AGAIN|ECONNRESET|Unable to connect|connection (was )?reset|getaddrinfo/i.test(msg);
}

/** The provider's own words, for the caller. */
export function extractUpstreamErrorReason(errText: string, fallback: string): string {
  let reason = sanitizeErrorMessage(errText || fallback);
  try {
    const p = JSON.parse(errText);
    if (typeof p.error === 'string') reason = sanitizeErrorMessage(p.error);
    else if (p.error?.message) reason = sanitizeErrorMessage(p.error.message);
    else if (p.message) reason = sanitizeErrorMessage(p.message);
  } catch {}
  return reason;
}

/**
 * What is stored about a provider's error: the status and its short code, never the text. Providers quote the
 * prompt in their messages, and prompts are never written to the database. The caller still gets the full text.
 */
export function storedErrorLabel(status: number, error: unknown): string {
  let e: any = error;
  if (typeof e === 'string') {
    try { e = JSON.parse(e); } catch { e = null; }
  }
  if (Array.isArray(e)) e = e[0];
  if (e?.error && typeof e.error === 'object') e = e.error;
  const parts = [e?.code, e?.status, e?.type].filter((v) => typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,59}$/.test(v));
  return `HTTP ${status}${parts.length > 0 ? ` (${[...new Set(parts)].join(', ')})` : ''}`;
}

/** Google refuses a wrong key with 400 instead of 401. Only its own message counts, not a prompt quoted in it. */
export function isRefusedGoogleKey(provider: string, body: string): boolean {
  if (!isGoogle(provider)) return false;
  try {
    const parsed = JSON.parse(body);
    const error = (Array.isArray(parsed) ? parsed[0] : parsed)?.error;
    return /^(please pass a valid api key|api key (not valid|expired|not found))/i.test(error?.message || '')
      || (Array.isArray(error?.details) && error.details.some((d: any) => d?.reason === 'API_KEY_INVALID'));
  } catch {
    return false;
  }
}
