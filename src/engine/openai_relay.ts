import type { Context } from 'hono';
import {
  selectKeyFromPools,
  requirementsCanBeMet,
  markRateLimited,
  markKeyRejected,
  recordUpstreamTimeout,
  CREDENTIALS_REFUSED_MESSAGE,
  markKeySuccess,
  markKeyError,
  recordTransientFailure,
  checkPoolBudget,
  recordPoolSpend,
  transformPayloadForUpstream,
  diagnosePoolUnavailable,
  matchModelPattern,
  isValidClientModel,
  resolveModelForUpstream,
} from './pool';
import { acceptsStreamUsage, isGoogle, isOpenAiHost } from './providers';
import { calculateCost } from './pricing';
import { logRequestAsync, type LogPayload } from './logger';
import { parseRequirements, REQUIRE_HEADER, type Requirements } from './requirements';
import { AnswerCollector, answerOf } from './response_text';
import { consumeRpm } from './ratelimit';
import { beginInflight } from './metrics';
import { kindOfEndpoint } from './request_kinds';
import { REASONING_FIELDS } from './reasoning';
import { sanitizeErrorMessage } from '../crypto';
import { adaptPayloadForTargetModel, type AdaptationTrace } from './model_capabilities';
import { estimateTokensFromPayload, extractCompletionText, generatedChars, NO_USAGE, readUsage, streamedText, tokensIn, type Usage } from './usage';
import {
  BREAKER_STATUSES,
  CREDENTIAL_STATUSES,
  extractUpstreamErrorReason,
  FAILOVER_STATUSES,
  isPreProcessingConnectionError,
  isRefusedGoogleKey,
  SAME_KEY_RETRY_STATUSES,
  storedErrorLabel,
} from './upstream_errors';
import { getDatabase, type VirtualKey } from '../db';

/*
 * One request, from the caller to a provider and back:
 *   readRequest      checks it (format, budgets, allowed models, conditions)
 *   relayRequest     tries the routes of the pool in order until one answers
 *   prepare          writes it for the chosen provider
 *   callProvider     sends it, with one retry when that is safe
 *   relayStream / relayWhole   pass the answer on, count tokens, bill and log
 *   noProviderLeft   the error when every route failed
 */

export interface RelayOptions {
  poolId?: string;
  poolIds?: string[];
  virtualKey?: VirtualKey | null;
  endpoint?: string; // '/chat/completions', '/responses', '/embeddings', etc.
  /** Internal: called when a streaming response has fully finished (in-flight accounting). */
  onFinished?: () => void;
}

export interface FailoverRecord {
  provider: string;
  upstream_key_id: string;
  upstream_key_name: string;
  model: string;
  status_code: number;
  reason: string;
  latency_ms: number;
}

/** A checked request of a caller. */
interface Incoming {
  c: Context;
  endpoint: string;
  body: any;
  model: string;
  streaming: boolean;
  poolIds: string[];
  requiredSchema: string;
  requirements: Requirements;
  virtualKey?: VirtualKey | null;
  /** Provider, key and pool names are metadata: only for CapyKeys that allow it. */
  includeMetadata: boolean;
  saveAnswer: boolean;
  onFinished?: () => void;
}

/** One call to one provider. */
interface Attempt {
  selected: NonNullable<ReturnType<typeof selectKeyFromPools>>;
  poolId: string;
  /** The name sent to the provider. */
  model: string;
  startTime: number;
  trace?: AdaptationTrace;
  timeout: FirstByteTimeout;
  /** The connection itself failed, before any answer. */
  fetchFailed: boolean;
}

export async function handleOpenAiRelay(c: Context, options: RelayOptions = {}) {
  const done = beginInflight();
  try {
    const res = await relayRequest(c, { ...options, onFinished: done });
    // Streaming responses stay in flight until the stream is fully logged (see relayStream).
    if (!(res.headers.get('content-type') || '').includes('text/event-stream')) done();
    return res;
  } catch (err) {
    done();
    throw err;
  }
}

async function relayRequest(c: Context, options: RelayOptions): Promise<Response> {
  const req = await readRequest(c, options);
  if (req instanceof Response) return req;

  const failures = new Failures(req);
  // Routing notes (e.g. fallback routes skipped): written to the request log, not sent to the client
  const routingNotes: string[] = [];
  // Holds route ids, and key ids when the fault is of the whole key
  const tried = new Set<string>();

  while (true) {
    const selected = selectKeyFromPools(req.poolIds, tried, req.model, req.requiredSchema, routingNotes, req.requirements);
    if (!selected) return noProviderLeft(req, failures, tried.size > 0, routingNotes);
    tried.add(selected.routeId || selected.key.id);

    const attempt: Attempt = {
      selected,
      poolId: selected.poolId || req.poolIds[0]!,
      // An explicit route target_model is the operator's choice and goes upstream verbatim.
      // Already resolved while choosing the route. Resolving twice could turn "openai/x" into "x" and then into another vendor's x.
      model: selected.targetModel || resolveModelForUpstream(req.model, selected.key.provider, selected.key.discovered_models, selected.key.base_url),
      startTime: Date.now(),
      timeout: new FirstByteTimeout(req.streaming),
      fetchFailed: false,
    };
    try {
      const call = prepare(req, attempt);
      const res = await callProvider(req, attempt, call, failures);
      if (FAILOVER_STATUSES.has(res.status)) {
        if (await providerFailed(attempt, res, failures, req)) tried.add(selected.key.id);
        continue;
      }
      // A stream counts as successful at its first chunk
      if (req.streaming && res.ok && res.body) return relayStream(req, attempt, res, res.body, call.hideUsage, failures);
      if (res.ok) markKeySuccess(selected.key.id, attempt.model);
      return await relayWhole(req, attempt, res, failures);
    } catch (err: any) {
      attempt.timeout.clear();
      if (c.req.raw.signal.aborted) {
        log(req, attempt, { statusCode: 499, errorMessage: 'Client disconnected', aborted: true });
        // 499 (client closed request) is not in Hono's status type; nobody reads this response anyway
        return new Response('Client disconnected', { status: 499 });
      }
      connectionFailed(attempt, err, failures);
      tried.add(selected.key.id);
    }
  }
}

// ---------------------------------------------------------------------------
// The request of the caller
// ---------------------------------------------------------------------------

function refuse(c: Context, status: 400 | 403 | 412 | 429, message: string, type?: string, details: Record<string, unknown> = {}): Response {
  return c.json({ error: { message, ...(type ? { type } : {}), ...details } }, status);
}

/** The model list of a CapyKey, or null when it is malformed: a broken configuration must not open everything. */
function allowedModels(virtualKey: VirtualKey): string[] | null {
  try {
    const list = JSON.parse(virtualKey.allowed_models!);
    return Array.isArray(list) ? list.filter((m) => typeof m === 'string') : null;
  } catch {
    return null;
  }
}

/** Reads and checks a request. A Response is the refusal to send back. */
async function readRequest(c: Context, options: RelayOptions): Promise<Incoming | Response> {
  const rawBody = await c.req.text();
  // A model may think for minutes without sending a byte: Bun must not close this connection meanwhile
  (c.env as { timeout?: (req: Request, seconds: number) => void } | undefined)?.timeout?.(c.req.raw, 0);

  let body: any;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return refuse(c, 400, 'Invalid JSON body');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return refuse(c, 400, 'Request body must be a JSON object', 'invalid_request_error', { param: null, code: null });
  }
  if (!isValidClientModel(body.model)) {
    const message = typeof body.model === 'string' && body.model.trim()
      ? 'Invalid model parameter: wildcards and reserved names are not accepted'
      : 'you must provide a model parameter';
    return refuse(c, 400, message, 'invalid_request_error', { param: 'model', code: null });
  }

  const { virtualKey } = options;
  const model: string = body.model.trim();
  const poolIds = options.poolIds?.length ? options.poolIds : [options.poolId || virtualKey?.pool_id || 'default'];
  if (!poolIds.some((p) => checkPoolBudget(p).allowed)) {
    return c.json({ error: { message: checkPoolBudget(poolIds[0]!).reason, type: 'budget_exceeded_error', code: 'pool_budget_exhausted' } }, 429);
  }

  if (virtualKey?.allowed_models) {
    const allowed = allowedModels(virtualKey);
    if (!allowed) {
      return refuse(c, 403, 'The model allowlist of this API key is invalid. Ask an administrator to fix it.', 'permission_error', { code: 'invalid_model_configuration' });
    }
    if (allowed.length > 0 && !allowed.includes('*') && !allowed.some((a) => matchModelPattern(a, model))) {
      return refuse(c, 403, `Model '${model}' is not allowed for this API key. Allowed models: ${allowed.join(', ')}`, 'permission_error', { code: 'model_not_allowed' });
    }
  }

  const parsed = parseRequirements(c.req.header(REQUIRE_HEADER));
  if ('error' in parsed) return refuse(c, 400, parsed.error, 'invalid_request_error', { param: REQUIRE_HEADER, code: 'unknown_requirement' });

  // Counted against the RPM quota only now that the request is valid
  if (virtualKey && !consumeRpm(virtualKey)) {
    return refuse(c, 429, `Rate limit of ${virtualKey.rate_limit_rpm} requests per minute exceeded`, 'rate_limit_error');
  }

  const endpoint = options.endpoint || '/chat/completions';
  const req: Incoming = {
    c,
    endpoint,
    body,
    model,
    streaming: Boolean(body.stream),
    poolIds,
    requiredSchema: kindOfEndpoint(endpoint),
    requirements: parsed.requirements,
    virtualKey,
    includeMetadata: virtualKey ? virtualKey.include_metadata !== 0 && (virtualKey.include_metadata as any) !== false : true,
    saveAnswer: Boolean(virtualKey?.save_responses),
    onFinished: options.onFinished,
  };
  if (!requirementsCanBeMet(poolIds, model, req.requiredSchema, req.requirements)) {
    const message = `No provider in this pool can answer '${model}' respecting: ${[...req.requirements].join(', ')}. Ask an administrator to change the pool, or send the request without these conditions.`;
    log(req, null, { statusCode: 412, errorMessage: message, latencyMs: 0 });
    return refuse(c, 412, message, 'invalid_request_error', { param: REQUIRE_HEADER, code: 'requirement_not_met' });
  }
  return req;
}

// ---------------------------------------------------------------------------
// Log and failures
// ---------------------------------------------------------------------------

/** Writes one row of the request log. Without an attempt the row is about the request, not about a provider. */
function log(req: Incoming, attempt: Attempt | null, entry: Partial<LogPayload> & { statusCode: number; usage?: Usage }): void {
  const { usage = NO_USAGE, ...rest } = entry;
  logRequestAsync({
    virtualKeyId: req.virtualKey?.id,
    upstreamKeyId: attempt?.selected.key.id ?? null,
    poolId: attempt?.poolId ?? req.poolIds[0]!,
    provider: attempt?.selected.key.provider ?? 'none',
    model: attempt?.model ?? req.model,
    promptTokens: usage.prompt,
    completionTokens: usage.completion,
    totalTokens: usage.total,
    costUsd: 0,
    latencyMs: attempt ? Date.now() - attempt.startTime : 0,
    streamed: req.streaming,
    aborted: false,
    endpoint: req.endpoint,
    ...rest,
  });
}

/** What went wrong so far with one request: the history for the caller, and the failure to report at the end. */
class Failures {
  readonly history: FailoverRecord[] = [];
  /** Null until a provider has given its last word. */
  last: { status: number; message: string; label: string } | null = null;

  constructor(private readonly req: Incoming) {}

  /** Logs a failed call. `label` never holds the provider's text, see storedErrorLabel. */
  record(attempt: Attempt, status: number, label: string): void {
    log(this.req, attempt, { statusCode: status, errorMessage: label, isAttempt: true });
    this.history.push({
      provider: attempt.selected.key.provider,
      upstream_key_id: attempt.selected.key.id,
      upstream_key_name: attempt.selected.key.name,
      model: attempt.model,
      status_code: status,
      reason: label,
      latency_ms: Date.now() - attempt.startTime,
    });
  }

  /** "Not found" on one provider says less than a failure of another, which the caller may retry. */
  report(status: number, message: string, label: string): void {
    if (status === 404 && this.last && this.last.status !== 404) return;
    this.last = { status, message, label };
  }

  /** For the body of a response. */
  forCaller(): { failover_history?: FailoverRecord[] } {
    return this.req.includeMetadata && this.history.length > 0 ? { failover_history: this.history } : {};
  }
}

/** A provider refused or failed. Returns true when the whole key is to be skipped, false for this route only. */
async function providerFailed(attempt: Attempt, res: Response, failures: Failures, req: Incoming): Promise<boolean> {
  const { status } = res;
  const { key } = attempt.selected;
  const text = await res.text().catch(() => '');
  attempt.timeout.clear();
  const label = storedErrorLabel(status, text);
  failures.record(attempt, status, label);
  failures.report(status, extractUpstreamErrorReason(text, status === 429 ? 'Rate limit exceeded (HTTP 429)' : `Upstream error (HTTP ${status})`), label);

  if (status === 429) {
    markRateLimited(key, attempt.model, attempt.poolId, req.model, res.headers.get('retry-after'));
    return false;
  }
  if (CREDENTIAL_STATUSES.has(status)) {
    markKeyRejected(key, status, label);
    return true;
  }
  // 403 and 404 may concern one model: the same key may serve the others of the pool
  if (status === 403) markKeyError(key.id, `${label} for ${attempt.model}`);
  if (status === 403 || status === 404) return false;
  // 408 is a client-side status: fail over for this request but do not count it as a key fault
  if (BREAKER_STATUSES.has(status)) recordTransientFailure(key, `Upstream returned HTTP ${status}`);
  return true;
}

/** No answer at all: refused connection, timeout, or a response that broke while it was read. */
function connectionFailed(attempt: Attempt, err: any, failures: Failures): void {
  const { key } = attempt.selected;
  const { timeout } = attempt;
  const status = timeout.expired ? 504 : 502;
  const message = sanitizeErrorMessage(timeout.expired ? `Upstream request timed out (${timeout.seconds}s)` : err?.message || 'Upstream fetch network error');
  failures.record(attempt, status, message);
  failures.report(status, message, message);
  // Only genuine network failures count towards the breaker: timeouts are counted apart, and exceptions
  // while reading the response are not a fault of the connection
  if (timeout.expired) recordUpstreamTimeout(key, attempt.model, message);
  else if (attempt.fetchFailed) recordTransientFailure(key, message);
}

/** Every route failed, or none could be tried. */
function noProviderLeft(req: Incoming, failures: Failures, tried: boolean, routingNotes: string[]): Response {
  const { c } = req;
  const { last } = failures;
  const diagnosis = diagnosePoolUnavailable(req.poolIds, req.model, req.requiredSchema);
  // The provider's own 401/402 must not reach the client as if its CapyKey were wrong
  const badCredentials = last ? CREDENTIAL_STATUSES.has(last.status) : !tried && Boolean(diagnosis.credentialError);
  const rateLimited = !badCredentials && last?.status !== 403 && (last?.status === 429 || diagnosis.isCooldown);
  const status = badCredentials ? 502 : rateLimited ? 429 : last?.status ?? 503;
  const message = badCredentials
    ? CREDENTIALS_REFUSED_MESSAGE
    : rateLimited
    ? 'All upstream providers in this pool are currently rate limited / cooling down. Please retry shortly.'
    : sanitizeErrorMessage(last?.message ?? diagnosis.reason);

  const logged = !badCredentials && !rateLimited && last ? last.label : message;
  const notes = [...new Set(routingNotes)];
  log(req, null, { statusCode: status, errorMessage: notes.length > 0 ? `${logged} ${notes.join('. ')}.` : logged });

  if (rateLimited && diagnosis.retryAfterSeconds > 0) c.header('Retry-After', diagnosis.retryAfterSeconds.toString());
  const type = badCredentials ? 'upstream_credentials_error' : rateLimited ? 'rate_limit_error' : status === 404 ? 'invalid_request_error' : 'capy_relay_error';
  return c.json({ error: { message, type, code: status === 404 ? 'model_not_found' : status }, ...failures.forCaller() }, status as any);
}

// ---------------------------------------------------------------------------
// The call to the provider
// ---------------------------------------------------------------------------

/**
 * Connect / first-byte timeout towards the upstream. CAPY_UPSTREAM_TIMEOUT_MS overrides both defaults.
 * Defaults: 60s for streaming (time to first chunk), 300s for non-streaming (headers arrive only when
 * the full completion is ready). Never applied as a cap on an established stream.
 */
export function getUpstreamTimeoutMs(streaming: boolean): number {
  const env = parseInt(process.env.CAPY_UPSTREAM_TIMEOUT_MS || '', 10);
  if (Number.isFinite(env) && env > 0) return env;
  return streaming ? 60_000 : 300_000;
}

/** Cleared at the first chunk of a stream or at the end of a whole answer: long streams are never cut. */
class FirstByteTimeout {
  expired = false;
  readonly seconds: number;
  private readonly controller = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(streaming: boolean) {
    const ms = getUpstreamTimeoutMs(streaming);
    this.seconds = Math.round(ms / 1000);
    this.timer = setTimeout(() => {
      this.expired = true;
      this.controller.abort();
    }, ms);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  clear(): void {
    clearTimeout(this.timer);
  }
}

/**
 * Whether include_usage must be forced on the upstream request. Always true for streaming
 * /chat/completions on providers known to support it, even if the client set stream_options
 * itself (a client must not be able to disable authoritative usage accounting).
 */
export function shouldInjectStreamUsage(endpoint: string, isStreaming: boolean, provider: string): boolean {
  return isStreaming && endpoint === '/chat/completions' && acceptsStreamUsage(provider);
}

interface ProviderCall {
  url: string;
  headers: Record<string, string>;
  body: any;
  /** The caller did not ask for the usage chunk: it is read for billing and not passed on. */
  hideUsage: boolean;
}

/** The request as this provider and this model accept it. */
function prepare(req: Incoming, attempt: Attempt): ProviderCall {
  const { selected } = attempt;
  const { key } = selected;
  const collector: { trace?: AdaptationTrace } = {};
  const payload = adaptPayloadForTargetModel(req.body, attempt.model, key.provider, selected.reasoningPolicy || 'inherit', collector);
  attempt.trace = collector.trace;

  if (req.requirements.has('exact-reasoning')) {
    // Exactly what the client wrote, even if this model may refuse it: its error is the honest answer
    for (const field of [...REASONING_FIELDS, 'enable_thinking']) {
      if (req.body[field] === undefined) delete payload[field];
      else payload[field] = req.body[field];
    }
  }

  // Decided by address and not by model name: OpenAI takes max_completion_tokens for every chat model and
  // refuses max_tokens for the recent ones, while a compatible server may only know max_tokens.
  if (req.endpoint === '/chat/completions' && isOpenAiHost(key.base_url) && payload.max_tokens !== undefined) {
    payload.max_completion_tokens ??= payload.max_tokens;
    delete payload.max_tokens;
  }

  // Merged with the stream_options of the client. Unknown providers fail safe: tokens are estimated instead.
  const askUsage = shouldInjectStreamUsage(req.endpoint, req.streaming, key.provider);
  if (askUsage) {
    const options = payload.stream_options;
    payload.stream_options = { ...(options && typeof options === 'object' ? options : {}), include_usage: true };
  }

  const { body, headers } = transformPayloadForUpstream(payload, key);
  return {
    url: `${key.base_url.replace(/\/+$/, '')}${req.endpoint.startsWith('/') ? '' : '/'}${req.endpoint}`,
    headers: {
      Authorization: `Bearer ${selected.apiKey}`,
      ...(isGoogle(key.provider) ? {} : { 'x-api-key': selected.apiKey }),
      'Content-Type': 'application/json',
      ...headers,
    },
    body,
    hideUsage: askUsage && req.body.stream_options?.include_usage !== true,
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function getRetryBackoffMs(): number {
  const env = parseInt(process.env.CAPY_RETRY_BACKOFF_MS || '', 10);
  return Number.isFinite(env) && env >= 0 ? env : 250;
}

/** Re-checks pool and virtual-key budgets (they may have been consumed by concurrent requests). */
function budgetsStillAllow(poolId: string, virtualKeyId?: string | null): boolean {
  if (!checkPoolBudget(poolId).allowed) return false;
  if (!virtualKeyId) return true;
  try {
    const vk = getDatabase().query('SELECT * FROM virtual_keys WHERE id = ?').get(virtualKeyId) as VirtualKey | null;
    if (!vk) return false;
    const limit = vk.budget_limit > 0 ? vk.budget_limit : 0;
    if (limit <= 0) return true;
    const current = (vk.budget_type || 'usd') === 'tokens' ? (vk.current_spend_tokens || 0) : (vk.current_spend_usd || 0);
    return current < limit;
  } catch {
    return true;
  }
}

/**
 * Sends the request. At most one retry on the same key, only for failures known to happen before the model
 * processed it (connection refused/DNS/reset before headers, explicit 503/529 overload).
 */
async function callProvider(req: Incoming, attempt: Attempt, call: ProviderCall, failures: Failures): Promise<Response> {
  const clientSignal = req.c.req.raw.signal;
  const send = () => fetch(call.url, {
    method: 'POST',
    headers: call.headers,
    body: call.body,
    signal: AbortSignal.any([clientSignal, attempt.timeout.signal]),
    // Bun gives up after 5 minutes on its own; the limit here is CAPY_UPSTREAM_TIMEOUT_MS
    timeout: false,
  } as RequestInit);
  const mayRetry = () => !attempt.timeout.expired && !clientSignal.aborted && budgetsStillAllow(attempt.poolId, req.virtualKey?.id);

  let res: Response | null = null;
  try {
    res = await send();
  } catch (err: any) {
    attempt.fetchFailed = true;
    if (!isPreProcessingConnectionError(err) || !mayRetry()) throw err;
    failures.record(attempt, 502, sanitizeErrorMessage(err?.message || 'Connection error before response'));
  }
  if (res && SAME_KEY_RETRY_STATUSES.has(res.status) && mayRetry()) {
    failures.record(attempt, res.status, storedErrorLabel(res.status, await res.text().catch(() => '')));
    res = null;
  }
  if (!res) {
    await sleep(getRetryBackoffMs());
    attempt.fetchFailed = true;
    res = await send();
    attempt.fetchFailed = false;
  }

  if (res.status !== 400) return res;
  const text = await res.text().catch(() => '');
  return new Response(text, { status: isRefusedGoogleKey(attempt.selected.key.provider, text) ? 401 : 400, headers: res.headers });
}

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

/** Header values must be ASCII: a provider named with an emoji or an accent is percent-encoded, not refused. */
function headerValue(value: string): string {
  return /^[\x20-\x7e]*$/.test(value) ? value : encodeURIComponent(value);
}

function answerHeaders(req: Incoming, attempt: Attempt, failures: Failures): Headers {
  const headers = new Headers();
  const latency = String(Date.now() - attempt.startTime);
  headers.set('x-capyllm-latency-ms', latency);
  headers.set('x-capy-latency-ms', latency);
  if (!req.includeMetadata) return headers;
  const { key } = attempt.selected;
  headers.set('x-capyllm-upstream-provider', headerValue(key.provider));
  // The model that really answers: it differs from the requested one after a fallback
  headers.set('x-capyllm-model', headerValue(attempt.model));
  headers.set('x-capyllm-upstream-key', headerValue(key.name));
  headers.set('x-capyllm-pool', headerValue(attempt.poolId));
  headers.set('x-capy-key-id', key.id);
  headers.set('x-capy-provider', headerValue(key.provider));
  if (failures.history.length > 0) {
    headers.set('x-capyllm-failover', 'true');
    headers.set('x-capyllm-failover-count', String(failures.history.length));
  }
  return headers;
}

function costOf(req: Incoming, attempt: Attempt, answeredBy: string, usage: Usage): number {
  return calculateCost(answeredBy, usage.prompt, usage.completion, {
    calledModel: attempt.model,
    provider: attempt.selected.key.provider,
    upstreamKeyId: attempt.selected.key.id,
    capyKeyId: req.virtualKey?.id,
  }, { cachedTokens: usage.cached });
}

/** How the request was changed for the model, for the log and for the caller. */
function finishedTrace(attempt: Attempt, usage: Usage, failures: Failures): AdaptationTrace | undefined {
  if (!attempt.trace) return undefined;
  if (failures.history.length > 0) attempt.trace.failover_history = failures.history;
  if (usage.reasoning > 0) attempt.trace.reasoning_tokens = usage.reasoning;
  return attempt.trace;
}

/** The `capy_meta` block: who answered and what it cost. */
function metadataOf(req: Incoming, attempt: Attempt, answeredBy: string, cost: number, latencyMs: number, failures: Failures): Record<string, unknown> {
  const { key } = attempt.selected;
  return {
    requested_model: req.model,
    resolved_model: answeredBy,
    upstream_provider: key.provider,
    upstream_key: key.name,
    pool: attempt.poolId,
    key_id: key.id,
    provider: key.provider,
    latency_ms: latencyMs,
    cost_usd: cost,
    failover: failures.history.length > 0,
    ...failures.forCaller(),
  };
}

/** Counts, bills and logs a stream while it passes by. */
class StreamMeter {
  usage: Usage = { ...NO_USAGE };
  answeredBy: string;
  /** An error the provider sent inside the stream, as it is stored. */
  error: string | null = null;
  complete = false;
  firstByteMs: number | null = null;
  private characters = 0;
  private reasoningCharacters = 0;
  private closed = false;
  private summarySent = false;
  private readonly answer: AnswerCollector | null;

  constructor(private readonly req: Incoming, private readonly attempt: Attempt, private readonly status: number, private readonly failures: Failures) {
    this.answeredBy = attempt.model;
    this.answer = req.saveAnswer ? new AnswerCollector() : null;
  }

  /** Reads one line. Returns the event in it, or null for anything else. */
  read(line: string): any {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return null;
    const data = trimmed.slice(5).trim();
    if (data === '[DONE]') this.complete = true;
    if (!data || data === '[DONE]') return null;
    try {
      const event = JSON.parse(data);
      if (event.model && typeof event.model === 'string') this.answeredBy = event.model;
      this.usage = readUsage(event, this.usage);
      const failure = event.error ?? (event.type === 'response.failed' ? event.response?.error : null);
      if (failure) this.error = `Error inside the stream: ${storedErrorLabel(502, failure)}`;
      const { output, hidden } = streamedText(event);
      this.characters += output.length + hidden.length;
      this.answer?.addText(output);
      this.answer?.addToolEvents(event);
      const thought = event.choices?.[0]?.delta?.reasoning_content;
      if (typeof thought === 'string') this.reasoningCharacters += thought.length;
      return event;
    } catch {
      return null;
    }
  }

  /** Final counts, estimated where the provider sent none, and their cost. */
  private settle(statusCode: number): number {
    const u = this.usage;
    if (this.error && this.characters === 0 && u.total === 0) return 0;
    if (u.prompt === 0) u.prompt = estimateTokensFromPayload(this.req.body);
    if (u.completion === 0) {
      if (this.characters > 0) u.completion = tokensIn(this.characters);
      else if (statusCode >= 200 && statusCode < 300) u.completion = 1;
    }
    if (u.reasoning === 0 && this.reasoningCharacters > 0) u.reasoning = tokensIn(this.reasoningCharacters);
    if (u.total === 0) u.total = u.prompt + u.completion;
    return costOf(this.req, this.attempt, this.answeredBy, u);
  }

  /**
   * Model, provider and cost of a stream are known only at its end, too late for headers: they travel as an
   * SSE comment, which every SSE parser must ignore.
   */
  summary(): string {
    if (!this.req.includeMetadata || this.summarySent) return '';
    this.summarySent = true;
    const cost = this.settle(this.status);
    return `: capyllm ${JSON.stringify({
      model: this.answeredBy,
      provider: this.attempt.selected.key.provider,
      pool: this.attempt.poolId,
      cost_usd: cost,
      prompt_tokens: this.usage.prompt,
      completion_tokens: this.usage.completion,
      failover: this.failures.history.length > 0,
    })}\n\n`;
  }

  /** The same block that whole answers carry, for the event that brings the final counts. */
  metadata(): Record<string, unknown> {
    const cost = this.settle(this.status);
    return metadataOf(this.req, this.attempt, this.answeredBy, cost, Date.now() - this.attempt.startTime, this.failures);
  }

  /** Bills and logs, once, whoever ends the stream. */
  close(statusCode: number, error?: string): void {
    if (this.closed) return;
    this.closed = true;
    const { req, attempt } = this;
    req.onFinished?.();
    attempt.timeout.clear();
    const cost = this.settle(statusCode);
    recordPoolSpend(attempt.poolId, this.usage.total, cost, attempt.selected.routeId);
    const trace = finishedTrace(attempt, this.usage, this.failures);
    log(req, attempt, {
      model: this.answeredBy,
      usage: this.usage,
      costUsd: cost,
      ttftMs: this.firstByteMs,
      statusCode,
      errorMessage: error ? sanitizeErrorMessage(error) : undefined,
      aborted: statusCode === 499,
      adaptationMeta: trace ? JSON.stringify(trace) : null,
      responseText: this.answer?.toString(),
    });
  }

  /** Clients hang up right after [DONE], often before the provider closes: that is a complete answer. */
  clientLeft(): void {
    if (this.complete && !this.error) this.close(this.status);
    else this.close(499, 'Client disconnected');
  }
}

function relayStream(req: Incoming, attempt: Attempt, res: Response, upstream: ReadableStream<Uint8Array>, hideUsage: boolean, failures: Failures): Response {
  const { key } = attempt.selected;
  const { timeout } = attempt;
  const clientSignal = req.c.req.raw.signal;
  const meter = new StreamMeter(req, attempt, res.status, failures);
  const reader = upstream.getReader();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  // Whole events are needed to drop the usage chunk and to add the summary; otherwise bytes pass as they come
  const wholeEvents = hideUsage || req.includeMetadata;
  let buffer = '';

  const onAbort = () => {
    meter.clientLeft();
    reader.cancel().catch(() => {});
  };
  clientSignal.addEventListener('abort', onAbort);
  const close = (status: number, error?: string) => {
    clientSignal.removeEventListener('abort', onAbort);
    meter.close(status, error);
  };

  /** An event as it goes to the client: empty when it only carries a usage the client did not ask for. */
  const passOn = (event: string): string => {
    let hidden = false;
    const lines = event.split('\n').map((line) => {
      const chunk = meter.read(line);
      if (!chunk?.usage || !Array.isArray(chunk.choices)) return line;
      const usageOnly = chunk.choices.length === 0;
      if (usageOnly && hideUsage) hidden = true;
      // The final counts come in a chunk of their own (OpenAI) or with the end of the text (OpenRouter)
      const final = usageOnly || chunk.choices.some((choice: any) => choice?.finish_reason);
      return final && req.includeMetadata ? `data: ${JSON.stringify({ ...chunk, capy_meta: meter.metadata() })}` : line;
    });
    return hidden ? '' : `${lines.join('\n')}\n\n`;
  };

  /** Reads a chunk; returns what to send, or null at the end of the stream. */
  const next = async (): Promise<Uint8Array | null> => {
    const { done, value } = await reader.read();
    if (done) return null;
    if (meter.firstByteMs === null) {
      meter.firstByteMs = Date.now() - attempt.startTime;
      timeout.clear();
      markKeySuccess(key.id, attempt.model);
    }
    buffer += decoder.decode(value, { stream: true });
    if (!wholeEvents) {
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) meter.read(line);
      return value;
    }
    // Normalized on the whole buffer: a CRLF may be split between two network chunks
    const events = buffer.replace(/\r\n/g, '\n').split('\n\n');
    buffer = events.pop()!;
    // Clients stop reading at [DONE], so the summary goes right before it
    return encoder.encode(events.map((e) => (/^data:\s*\[DONE\]\s*$/m.test(e) ? meter.summary() : '') + passOn(e)).join(''));
  };

  const finish = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    let rest = '';
    if (buffer.trim()) {
      if (wholeEvents) rest = passOn(buffer.replace(/\n*$/, ''));
      else meter.read(buffer);
    }
    rest += meter.summary();
    if (rest) controller.enqueue(encoder.encode(rest));
    if (meter.error) markKeyError(key.id, meter.error);
    close(meter.error ? 502 : res.status, meter.error ?? undefined);
    controller.close();
  };

  /** The provider failed or disconnected midway, or the client left. */
  const interrupted = (controller: ReadableStreamDefaultController<Uint8Array>, err: any) => {
    if (clientSignal.aborted) return close(499, 'Client disconnected');
    const reason = timeout.expired ? `Upstream produced no data within ${timeout.seconds}s` : err?.message || 'Upstream stream interrupted';
    const code = timeout.expired ? 504 : 502;
    close(code, `Stream interrupted: ${reason}`);
    if (timeout.expired) recordUpstreamTimeout(key, attempt.model, reason);
    else markKeyError(key.id, sanitizeErrorMessage(`Stream interrupted: ${reason}`));
    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: sanitizeErrorMessage(`Upstream stream interrupted: ${reason}`), type: 'upstream_error', code } })}\n\n`));
  };

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // Until something can be sent: a chunk may hold half an event, or only what is hidden
        while (true) {
          const chunk = await next();
          if (chunk === null) return finish(controller);
          if (chunk.length > 0) return controller.enqueue(chunk);
        }
      } catch (err) {
        try {
          interrupted(controller, err);
          controller.close();
        } catch {}
      }
    },
    cancel(reason) {
      meter.clientLeft();
      reader.cancel(reason).catch(() => {});
    },
  });

  const headers = answerHeaders(req, attempt, failures);
  headers.set('Content-Type', 'text/event-stream; charset=utf-8');
  headers.set('Cache-Control', 'no-cache');
  headers.set('Connection', 'keep-alive');
  return new Response(body, { status: res.status, headers });
}

/** An answer that arrives in one piece, or an error to pass on as it is. */
async function relayWhole(req: Incoming, attempt: Attempt, res: Response, failures: Failures): Promise<Response> {
  const { c } = req;
  const text = await res.text();
  attempt.timeout.clear();
  const headers = answerHeaders(req, attempt, failures);
  const latency = Number(headers.get('x-capyllm-latency-ms'));

  let answer: any = null;
  try {
    answer = JSON.parse(text);
  } catch {}
  // The model that answered: OpenRouter's "free" returns a concrete one
  const answeredBy = answer && typeof answer.model === 'string' && answer.model ? answer.model : attempt.model;
  const errorLabel = res.ok ? undefined : storedErrorLabel(res.status, text);

  if (!answer || typeof answer !== 'object') {
    const safeText = sanitizeErrorMessage(text);
    log(req, attempt, { model: answeredBy, statusCode: res.status, errorMessage: errorLabel, streamed: false, latencyMs: latency });
    if (res.ok) return new Response(safeText, { status: res.status, headers });
    const error = { message: safeText || `Upstream provider returned HTTP ${res.status}`, type: 'upstream_error', code: res.status };
    return c.json({ error, ...failures.forCaller() }, res.status as any, Object.fromEntries(headers.entries()));
  }

  const usage = readUsage(answer);
  const content = extractCompletionText(answer);
  const errorInside = res.ok && answer.error && !content && !answer.choices?.length && !answer.output?.length ? storedErrorLabel(502, answer) : undefined;
  if (usage.total === 0 && res.ok && !errorInside) {
    usage.prompt = estimateTokensFromPayload(req.body);
    usage.completion = tokensIn(generatedChars(answer, content) || 4);
    usage.total = usage.prompt + usage.completion;
  }
  const cost = costOf(req, attempt, answeredBy, usage);
  recordPoolSpend(attempt.poolId, usage.total, cost, attempt.selected.routeId);
  const trace = finishedTrace(attempt, usage, failures);
  // Before anything is added to the answer
  const responseText = req.saveAnswer && res.ok ? answerOf(answer) : undefined;

  if (typeof answer.error === 'string') answer.error = { message: sanitizeErrorMessage(answer.error) };
  else if (answer.error?.message) answer.error.message = sanitizeErrorMessage(answer.error.message);
  if (req.includeMetadata) {
    headers.set('x-capyllm-model', headerValue(answeredBy));
    headers.set('x-capyllm-cost-usd', cost.toFixed(10).replace(/\.?0+$/, ''));
    answer.capy_meta = {
      ...metadataOf(req, attempt, answeredBy, cost, latency, failures),
      ...(trace ? { adaptation: trace } : {}),
    };
  }

  log(req, attempt, {
    model: answeredBy,
    usage,
    costUsd: cost,
    latencyMs: latency,
    statusCode: errorInside ? 502 : res.status,
    errorMessage: errorInside ?? errorLabel,
    streamed: false,
    adaptationMeta: trace ? JSON.stringify(trace) : null,
    responseText,
  });
  return c.json(answer, res.status as any, Object.fromEntries(headers.entries()));
}
