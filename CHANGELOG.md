# Changelog

## 1.1.0 (24 December 2026)

**Databases created by 1.0.0 cannot be read.** Move the old file away and start with a new one. From this version on, updates keep the data.

### New
- After an update the dashboard says what changed and where the copy of the data is.
- Restore a backup from the settings; schema updates with an automatic copy first.
- Responses say which model, provider and cost were really used: `capy_meta` in the JSON, also in the last chunk of a stream, and HTTP headers.
- `x-capyllm-require`: an app can ask for the exact model, its own reasoning level, or only providers that do not train on the data. `GET /v1/capyllm` describes the pool of a key.
- Complete answers saved in the database, encrypted, with a switch per CapyKey.
- A pool route can call a model with a different name; notice when a new version is out.
- Prices, reasoning levels and makers come from the live models.dev catalog, refreshed every 12 hours.
- Adding a provider asks it which kinds of request it takes (chat, Responses, embeddings), without using tokens.
- Checked with the Vercel AI SDK (`ai` 7.1.20); the example is in the README.
- The guide in the dashboard explains costs, reasoning, fallback and common errors; `docs/provider-notes.md` collects what real providers do differently.
- The dashboard shows paused and refused providers and why, filters the whole log, and warns about settings that override the apps.

### Fixed
- Streams were cut after 10 silent seconds.
- A provider key refused or out of credit blocked the pool instead of moving to the next provider.
- Sessions never expired on the server and survived the removal of the user.
- `openai/*` in a model list allowed every model; a price for one key applied to all.
- Editing a provider, pool or CapyKey could silently change other settings.
- Provider errors saved in the log could quote the prompt: only the status and the error code are kept.
- `max_tokens` reaches OpenAI as `max_completion_tokens`, the name all its models accept.
- Conversations with tools and reasoning failed on providers that do not take earlier thoughts back, for example Groq with the Vercel AI SDK.
- Turning reasoning off could turn it on at the lowest level.
- Usage was undercounted for streamed tool calls and for the Responses API.

### Changed
- The private Jev endpoints are off unless `CAPY_ENABLE_JEV=true`.
- A CapyKey uses exactly one pool.
- The Docker image runs as an unprivileged user.
