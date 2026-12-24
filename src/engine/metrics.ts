import type { LogPayload } from './logger';

/**
 * Minimal in-process Prometheus metrics. Counters are updated from the request logger hot path
 * (a few Map operations, no SQL); in-flight is tracked by the relay. Reset on process restart.
 */
const requestsTotal = new Map<string, number>(); // "provider|class" -> count
let promptTokensTotal = 0;
let completionTokensTotal = 0;
let costUsdTotal = 0;
let inflight = 0;
const startedAt = Date.now();

function statusClass(code: number): string {
  if (code >= 100 && code < 600) return `${Math.floor(code / 100)}xx`;
  return 'other';
}

export function recordRequestMetrics(p: Pick<LogPayload, 'provider' | 'statusCode' | 'promptTokens' | 'completionTokens' | 'costUsd'>): void {
  const key = `${p.provider || 'none'}|${statusClass(p.statusCode)}`;
  requestsTotal.set(key, (requestsTotal.get(key) || 0) + 1);
  promptTokensTotal += p.promptTokens || 0;
  completionTokensTotal += p.completionTokens || 0;
  costUsdTotal += p.costUsd || 0;
}

/** Marks a request as in flight; the returned function is idempotent. */
export function beginInflight(): () => void {
  inflight++;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    inflight--;
  };
}

export function getInflight(): number {
  return inflight;
}

export function resetMetrics(): void {
  requestsTotal.clear();
  promptTokensTotal = 0;
  completionTokensTotal = 0;
  costUsdTotal = 0;
  inflight = 0;
}

function esc(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

export interface GaugeSnapshot {
  upstreamKeysActive?: number;
  upstreamKeysCooldown?: number;
}

export function renderPrometheus(gauges: GaugeSnapshot = {}): string {
  const lines: string[] = [];
  lines.push('# HELP capyllm_requests_total Upstream attempts and requests logged, by provider and HTTP status class.');
  lines.push('# TYPE capyllm_requests_total counter');
  for (const [key, count] of [...requestsTotal.entries()].sort()) {
    const [provider, cls] = key.split('|');
    lines.push(`capyllm_requests_total{provider="${esc(provider)}",status_class="${cls}"} ${count}`);
  }
  lines.push('# HELP capyllm_tokens_total Tokens processed.');
  lines.push('# TYPE capyllm_tokens_total counter');
  lines.push(`capyllm_tokens_total{type="prompt"} ${promptTokensTotal}`);
  lines.push(`capyllm_tokens_total{type="completion"} ${completionTokensTotal}`);
  lines.push('# HELP capyllm_cost_usd_total Accumulated cost in USD.');
  lines.push('# TYPE capyllm_cost_usd_total counter');
  lines.push(`capyllm_cost_usd_total ${Number(costUsdTotal.toFixed(6))}`);
  lines.push('# HELP capyllm_inflight_requests Relay requests currently in flight.');
  lines.push('# TYPE capyllm_inflight_requests gauge');
  lines.push(`capyllm_inflight_requests ${inflight}`);
  if (gauges.upstreamKeysActive !== undefined) {
    lines.push('# HELP capyllm_upstream_keys_active Active upstream keys.');
    lines.push('# TYPE capyllm_upstream_keys_active gauge');
    lines.push(`capyllm_upstream_keys_active ${gauges.upstreamKeysActive}`);
  }
  if (gauges.upstreamKeysCooldown !== undefined) {
    lines.push('# HELP capyllm_upstream_keys_in_cooldown Upstream keys currently cooling down.');
    lines.push('# TYPE capyllm_upstream_keys_in_cooldown gauge');
    lines.push(`capyllm_upstream_keys_in_cooldown ${gauges.upstreamKeysCooldown}`);
  }
  lines.push('# HELP capyllm_uptime_seconds Process uptime.');
  lines.push('# TYPE capyllm_uptime_seconds gauge');
  lines.push(`capyllm_uptime_seconds ${Math.floor((Date.now() - startedAt) / 1000)}`);
  return lines.join('\n') + '\n';
}
