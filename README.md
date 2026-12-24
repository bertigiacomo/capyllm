<div align="center">

  <br />
  <img src="./frontend/public/capy-logo.svg" width="128" height="128" alt="CapyLLM Logo" style="border-radius: 28px;" />
  <br />
  <br />

  <h1>CapyLLM</h1>

  <h3><em>Let the capy handle the routing.</em></h3>

  <p>
    One key for all your model providers, on your own computer.<br />
    Fallback between providers, spending caps per app, a single SQLite file.
  </p>

  <p>
    <a href="#install">Install</a> •
    <a href="#using-it-from-an-app">Using it</a> •
    <a href="#configuration">Configuration</a> •
    <a href="#italiano">Italiano</a> •
    <a href="./CHANGELOG.md">Changelog</a>
  </p>

  <br />

</div>

---

CapyLLM is a small gateway you host yourself. Your apps talk to it as if it were OpenAI, with a key you can revoke and cap; it holds the real provider keys and moves to the next provider when one is rate limited, stuck or refuses the key.

It is made for one person or a small group. Everything lives in one SQLite file: no Postgres, no Redis.

**What it does**
- **Pools:** an ordered list of providers, with automatic fallback on rate limits, errors, timeouts, missing models and refused keys.
- **CapyKeys:** one key per app, with a spending cap (tokens or USD), a request limit and a list of allowed models. If the pool allows falling back to other models, those answer even when they are not in the list. `openai/*` allows the models that models.dev lists as made by OpenAI; a model it does not know yet must be asked for in full, as `openai/name`.
- **Reasoning levels** translated to the format of each model, using [models.dev](https://models.dev/) data.
- **Costs** estimated from models.dev prices or from your own. A model without a known price counts as $0, so set a price for it or use a cap in tokens.
- **Dashboard** in English and Italian, with passkey sign-in and optional Telegram alerts.

**What it does not do**
- Only `/v1/chat/completions`, `/v1/responses`, `/v1/embeddings` and `/v1/models`, towards providers that speak the OpenAI format (not all of them offer `/v1/responses`). No native Anthropic or Gemini format, images, audio or batches.
- One process, one server: limits per minute and pauses are kept in memory.
- Budgets are checked when a request starts, so parallel requests can go slightly over.

If you need those things, or many teams, [LiteLLM](https://docs.litellm.ai/) covers far more ground.

---

## Install

You need [Bun](https://bun.sh/) 1.3 or newer, or Docker.

```bash
git clone https://github.com/bertigiacomo/capyllm.git
cd capyllm
echo "CAPY_MASTER_KEY=$(openssl rand -hex 32)" > .env
```

`CAPY_MASTER_KEY` encrypts the provider keys and the saved answers. **Keep a copy of it outside this computer:** without it neither the database nor its backups can be read.

### With Bun

```bash
bun install
bun install --cwd frontend
bun run build:frontend
bun run start
```

In a second terminal, create the administrator:

```bash
bun run cli add-user you@example.com --admin
```

### With Docker

```bash
docker compose up -d --build
docker compose exec -u bun capyllm bun run cli add-user you@example.com --admin
```

### First answer

1. Open the printed link and create your passkey (Touch ID, Face ID or a security key).
2. **Providers:** add an account with its API key.
3. **Pools:** create a pool and add the provider to it.
4. **CapyKeys:** create a key for your app and copy it. It is shown only once.
5. Try it, with a model your provider offers:

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer YOUR_CAPYKEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "Hello"}]}'
```

With the OpenAI SDKs set `base_url` (Python) or `baseURL` (Node.js) to `http://localhost:3000/v1` and use the CapyKey as API key.

---

## Update and backup

```bash
git pull
bun install && bun install --cwd frontend && bun run build:frontend   # Bun, then restart it
docker compose up -d --build                                          # Docker
```

At startup CapyLLM copies the database to `backups/`, applies the schema changes it does not have yet, each entirely or not at all, and starts. If one fails it does not start and says why; the data stays as it was.

Settings > Backup and logs downloads a backup and restores one, also on another computer started with the same `CAPY_MASTER_KEY`.

Databases created by v1.0.0 cannot be read by later versions: move the old file away and start with a new one.

---

## Using it from an app

### What really answered

Unless metadata is turned off for the CapyKey, every response names the model, provider and cost actually used, which differ from the request after a fallback.

| Where | What |
| :--- | :--- |
| `capy_meta` | block in every JSON answer and, in chat streams, in the last chunk that carries the token usage (sent by most providers when you ask for `stream_options.include_usage`): `requested_model`, `resolved_model`, `upstream_provider`, `pool`, `cost_usd`, `latency_ms`, `failover` |
| `x-capyllm-model`, `x-capyllm-upstream-provider`, `x-capyllm-pool` | the same, as headers on every response |
| `x-capyllm-cost-usd` | header, on non-streaming responses |
| `: capyllm {"model":…,"provider":…,"cost_usd":…}` | last comment of a stream, right before `[DONE]` |

SSE parsers ignore comment lines, so standard clients are not affected.

Providers that call themselves OpenAI-compatible differ in many details: [docs/provider-notes.md](./docs/provider-notes.md) lists the ones we met and how CapyLLM handles them.

### Conditions on a request

An application that already chooses its model and reasoning level, or that handles sensitive data, can state what CapyLLM must not change:

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer capy_live_ab12cd_your_virtual_key" \
  -H "x-capyllm-require: exact-model, exact-reasoning, no-training" \
  -H "Content-Type: application/json" \
  -d '{"model": "gpt-5.6-terra", "messages": [{"role": "user", "content": "Hello"}]}'
```

| Condition | Meaning |
| :--- | :--- |
| `exact-model` | no fallback to another model and no route that calls a different one |
| `exact-reasoning` | the reasoning level is not overridden by a pool or route policy |
| `no-training` | only providers the administrator marked as not training on the data |

When no provider in the pool can respect the conditions the request is refused with `412` (`requirement_not_met`) and nothing is sent upstream. An unknown condition is refused with `400`. `GET /v1/capyllm` describes what the pool of the key does, so an application can check it once at startup.

---

### With the Vercel AI SDK

```ts
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText } from 'ai';

const capy = createOpenAICompatible({
  name: 'capyllm',
  baseURL: 'http://localhost:3000/v1',
  apiKey: process.env.CAPY_KEY,
  includeUsage: true,
  supportsStructuredOutputs: true,
});

const { text, response } = await generateText({ model: capy('gpt-4o-mini'), prompt: 'Hello' });
console.log(text, response.headers?.['x-capyllm-cost-usd']);
```

Checked on 24 December 2026 with `ai` 7.1.20, `@ai-sdk/openai-compatible` 3.0.112 and `@ai-sdk/openai` 4.0.144, against OpenAI, Groq and OpenRouter: text, streaming, tools over several steps, structured output, embeddings, cancelling and errors.

`createOpenAI` works too. It calls `/v1/responses` unless you write `openai.chat('model')`, so the provider must offer it.

To read model and cost in a stream too, pass a `metadataExtractor`; they arrive in `providerMetadata.capyllm`:

```ts
const read = (meta: any) => meta && { capyllm: { model: meta.resolved_model, costUsd: meta.cost_usd } };

const metadataExtractor = {
  extractMetadata: async ({ parsedBody }: any) => read(parsedBody?.capy_meta),
  createStreamExtractor: () => {
    let meta: any;
    return {
      processChunk: (chunk: any) => { meta = chunk?.capy_meta ?? meta; },
      buildMetadata: () => read(meta),
    };
  },
};
```

---

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `CAPY_MASTER_KEY` | required | Secret that encrypts upstream API keys at rest: the AES-256-GCM key is its SHA-256 hash, with no slow key derivation, so use a long random value (`openssl rand -hex 32`), not a passphrase. Changing it makes stored provider keys unreadable. The server refuses to start if it is unset or a built-in default. |
| `CAPY_COOKIE_SECRET` | falls back to `CAPY_MASTER_KEY` | Secret used to sign admin session cookies. Must not be a built-in default. |
| `CAPY_CORS_ORIGINS` | empty | Comma separated list of origins allowed to call the admin/auth API with credentials (e.g. a separate dashboard host or `http://localhost:5173` in development). Same-origin and `CAPY_ORIGIN` are always allowed. `/v1` stays callable from any origin, never with credentials. |
| `CAPY_ORIGIN`, `CAPY_RP_ID` | taken from the request | Public address of the dashboard (e.g. `https://capy.example.com`) and its host name, for passkeys. Set both when CapyLLM is behind a domain. |
| `CAPY_DB_PATH` | `./data/capyllm.db` | SQLite database path. Before a schema upgrade a copy is written to `backups/` next to it (newest 5 kept). |
| `CAPY_ENABLE_JEV` | `false` | Enables the private Jev decision endpoints `POST /v1/systemone` and `POST /v1/decisions`. When off they answer 404. |
| `CAPY_UPDATE_CHECK` | `true` | Once a day, asks the GitHub releases API whether a newer CapyLLM exists and shows a notice in the dashboard. No data about the installation is sent. `false` disables it. |
| `CAPY_RETRY_BACKOFF_MS` | `250` | Backoff before the single same-key retry (only for connection errors before any response and HTTP 503/529). |
| `CAPY_BREAKER_THRESHOLD`, `CAPY_BREAKER_WINDOW_MS` | `3`, `30000` | An upstream key is put in a short cooldown only after this many 5xx/network failures within the window; a single failure only fails over for that request. |
| `CAPY_LOG_RETENTION_DAYS` | `30` | Request logs older than this are pruned automatically (hourly, in small batches). `0` disables pruning. |
| `CAPY_MAX_BODY_MB` | `32` | Maximum request body size on `/v1`; larger bodies get HTTP 413 in OpenAI error format. |
| `CAPY_METRICS_TOKEN` | unset | Enables `GET /metrics` (Prometheus text format) protected by `Authorization: Bearer <token>`. When unset the endpoint returns 404. |
| `CAPY_UPSTREAM_TIMEOUT_MS` | `60000` streaming / `300000` non-streaming | Connect and first-byte timeout towards upstream providers. It is cleared once data starts flowing: established streams are never cut. |

Other endpoints: `GET /health`, `GET /ready` (checks the database), `GET /metrics` (see `CAPY_METRICS_TOKEN`).

What it downloads: the public catalog of [models.dev](https://models.dev/) (prices, reasoning levels, who makes each model), at startup and every 12 hours. If it cannot, it uses the last copy or the one included. Nothing about your installation is sent.

What is stored: the numbers of every request and, unless turned off for the CapyKey, the complete answer, encrypted. The messages sent by apps are never stored.

---

## Italiano

CapyLLM è un piccolo gateway da tenere sul proprio computer o server. Le app lo usano come se fosse OpenAI, con una chiave che puoi limitare e revocare; le chiavi vere restano lì, e se un fornitore è al limite, bloccato o rifiuta la chiave la richiesta passa al successivo. È pensato per una persona o pochi amici e tiene tutto in un file SQLite.

```bash
git clone https://github.com/bertigiacomo/capyllm.git
cd capyllm
echo "CAPY_MASTER_KEY=$(openssl rand -hex 32)" > .env
bun install && bun install --cwd frontend && bun run build:frontend
bun run start
# in un secondo terminale:
bun run cli add-user tu@example.com --admin
```

Conserva una copia di `CAPY_MASTER_KEY` altrove: senza, né il database né i backup si possono leggere. Poi apri il link stampato, crea la passkey, aggiungi un fornitore, un pool e una CapyKey. La pagina **Guida & Docs** del pannello spiega il resto in italiano.

I database della 1.0.0 non sono leggibili dalle versioni successive: metti da parte il vecchio file e riparti da uno nuovo.

---

## Development

```bash
bun run typecheck
bun test
```

TypeScript on [Bun](https://bun.sh/), [Hono](https://hono.dev/), `bun:sqlite`, React and Tailwind. Schema changes are numbered SQL files in `migrations/`.

## License

MIT. See [LICENSE](./LICENSE). Copyright (c) 2026 Giacomo Berti.
