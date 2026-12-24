# CapyLLM Roadmap and Known Gaps

Items deliberately deferred while the first hardening pass was done (stream accounting, secure defaults, failover, pricing, ops hygiene). Nothing here is a regression; it is what is still missing or soft. Ordered by priority inside each section.

## Soft limits and accounting

- **TPM (tokens per minute) per CapyKey is a soft limit.** The check happens at admission, tokens are charged when the request finishes (`src/api/auth_vk.ts`, `tpmExceeded` / `recordTokens`). Parallel or long requests can overshoot. Fix: reserve an estimated cost at admission (prompt size plus requested output cap), settle against real usage on completion, and count in-flight reservations in the window. Alternative: cap concurrent requests per key when `rate_limit_tpm > 0`.
- **No UI for `expires_at` and `rate_limit_tpm`.** The fields exist in the DB and in the admin API only.
- **Budgets are checked at request start and written at the end.** Concurrent requests can overshoot a budget. Same reservation approach as TPM would fix both.
- **Cache-write tokens** are priced at the normal input price. Cached-read tokens use the models.dev `cache_read` price when known.
- **Metrics are in memory** (`/metrics`) and reset on restart.

## Parameters and model capabilities

- **`max_tokens` vs `max_completion_tokens`.** Translated only for the address `api.openai.com`, where every chat model takes the newer name. Never add rules based on model names: they were removed on purpose because they went stale.
- **A model without a known price costs $0**, so a USD cap never triggers for it. Set a price by hand, or use a token cap.
- **Unknown models pass parameters through unchanged.** Only the operator `reasoning_policy` is still enforced on reasoning params the client sent.
- **`stream_options.include_usage`** is forced only for a static list of providers known to accept it (`src/engine/providers.ts`). models.dev has no signal for this; revisit when it does. Other providers fall back to the token estimate.

## API surface

- **Anthropic-compatible `POST /v1/messages`** (request and streaming translation, tool use, usage mapping).
- **Images, audio (speech, transcription), moderations, rerank** endpoints, with pricing and logging per unit.
- **Gemini-native endpoints** (only Gemini's OpenAI-compatible route works today via `base_url`).
- **`/v1/models`** returns concrete discovered ids for restricted keys; the unrestricted list is still the aggregate of discovered models.

## Routing

- **True model aliases:** a public model name mapped to one or more upstream models per pool (today only wildcard patterns and provider-prefix normalization exist; `custom_schema_config.body_overrides` is a workaround).
- **Routing strategies:** least-busy, lowest-latency, usage-based and weighted selection. Today: priority tiers plus per-pool round robin.
- **Per-route timeouts and retry settings.** Today the first-byte timeout is global (`CAPY_UPSTREAM_TIMEOUT_MS`).
- **Cooldown circuit breaker** is in memory (`CAPY_BREAKER_THRESHOLD`, `CAPY_BREAKER_WINDOW_MS`); it does not survive restarts and is per process.

## Applications that already manage their own models (e.g. Hybridum)

Such an application picks the exact model and reasoning level, counts tokens per user and computes costs from its own price list. CapyLLM works under it today as a plain provider if the pool keeps `reasoning_policy = inherit`, cross-model fallback off, and only providers with the same data terms. What is missing for a real integration:

- **On the application side:** send `x-capyllm-require` and read the model, provider and cost of the response (both exist on the CapyLLM side).
- **Tags:** an optional header (feature name, never a user id) to split usage inside one CapyKey.

## Observability and operations

- OpenTelemetry export and a generic webhook callback (only Telegram alerts exist).
- CSV export of request logs.
- `last_used_at` per CapyKey from the backend (the UI derives it from the latest 50 logs).
- SSRF protection: allow/deny list for private ranges on admin-configured `base_url`.

## UI follow-ups

- Remaining hard-coded strings in `frontend/src/pages/Dashboard.tsx` that are not in `i18n.tsx` (model sheet labels, JSON copy buttons, some error fallbacks).
- A visual regression pass in a real browser for every tab, in light and dark, at mobile width.
