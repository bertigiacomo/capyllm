# Instructions for AI Agents Working on CapyLLM

This document provides mandatory operational instructions and architectural guidelines for any AI agent working on this codebase.

## 1. Git & Branching Strategy

- **`dev` branch is strictly local and private:**
  - **NEVER** push `dev` to `origin` under any circumstances.
  - All day-to-day work, experimental branches, and granular commit histories belong on `dev`.
- **`main` branch is for public releases only:**
  - Only push clean release squashes to `main`.
  - Every release commit on `main` must be tagged with an annotated semantic version tag (e.g. `v1.0.0`, `v1.1.0`).
  - Release commit format: `release: vX.Y.Z` followed by a concise bulleted summary of included features and fixes.

## 2. Database & Migrations Strategy

- **Runtime & Engine:** CapyLLM runs on Bun native SQLite (`bun:sqlite`) in WAL mode with plain SQL (no ORM). Zero external database dependencies (no PostgreSQL, no Redis).
- **Versioned migrations** (`src/db/migrate.ts`), run by `initDatabase()` at every startup:
  - Migrations are the files `migrations/NNNN_name.sql` (four digits, lowercase name). The number is the schema version; versions start at `0000_initial.sql` (the baseline) and have no gaps.
  - Every applied migration is recorded in `schema_migrations` (version, name, checksum, app version, date).
  - Each file runs in its own transaction: it is applied entirely or not at all. Do not put `BEGIN`/`COMMIT` or `PRAGMA foreign_keys` in a migration file.
  - Before migrating an existing database, a copy is written with `VACUUM INTO` to `<db dir>/backups/` (newest 5 kept).
  - A database whose version is newer than the newest file is refused at startup (downgrade protection).
  - Databases created before versioning (v1.0.0: tables but no `schema_migrations`) are refused with a clear message and left untouched.
- **Adding a schema change:**
  1. Create the next file, e.g. `migrations/0001_pool_route_target_model.sql`, with the SQL (`ALTER TABLE ... ADD COLUMN`, `CREATE INDEX IF NOT EXISTS`, data `UPDATE`s). SQLite cannot drop or alter a column in place: rebuild the table inside the same file if needed.
  2. Update the TypeScript interfaces in `src/db.ts` and the queries that use the new columns.
  3. Add a test in `tests/migrations.test.ts` that starts from the previous version (the `tests/fixtures/schema-v*.sqlite` databases; add the new one at each release) and checks that existing rows survive.
- **Never edit an applied migration.** Files on `main` (and any file already run against a real database) are frozen: the checksum check stops the startup if one changes. Fix mistakes with a new migration.
- **Local instance warning:** the maintainer's own instance runs `bun --watch src/index.ts` from this checkout against `data/capyllm.db`. Saving a new migration file or changing the migrator applies it to that database immediately. Do schema work in a separate git worktree, and run tests and experiments only with an explicit `CAPY_DB_PATH` (tests force `:memory:` through `tests/setup.ts`).

## 3. Code, Architecture & Style Guidelines

- **Strictly No Emojis:** Do not include emojis in commit messages, documentation, API responses, or UI components. Keep the tone professional, clean, and developer-centric.
- **Bilingual Support (EN & IT):**
  - Maintain comprehensive English documentation for the primary technical specification, API reference, and Docker/CLI workflows.
  - Maintain an Italian section in `README.md` and complete bilingual localization in the frontend (`frontend/src/i18n.tsx`).
- **Performance First:**
  - Keep proxy routing overhead strictly sub-millisecond.
  - Do not introduce heavy runtime dependencies or Python services. CapyLLM is a single-binary TypeScript on Bun project.
- **Security Standards:**
  - All upstream provider API keys and sensitive tokens must be encrypted at rest using AES-256-GCM via `src/crypto.ts`.
  - The AES key is `SHA-256(CAPY_MASTER_KEY)` (`getMasterKey()` in `src/crypto.ts`): a plain hash, no KDF and no salt, so `CAPY_MASTER_KEY` must be a long random secret (`openssl rand -hex 32`). Never change the derivation: every stored provider key would become unreadable.
  - Administrative authentication is passwordless via FIDO2 / WebAuthn passkeys (`@simplewebauthn`).
- **Testing & Verification** (the same steps run in CI, `.github/workflows/ci.yml`):
  - `bun run build:frontend` first: `tests/server.test.ts` serves `frontend/dist`.
  - `bun run typecheck` must report zero errors (backend and tests).
  - `bun test` must pass with 0 failures before any commit. Check the pass/fail counts, not only the exit code of a piped command.
- **models.dev first:** what a model accepts (reasoning levels, sampling), its price and who makes it are read from the catalog through `currentCatalog()`, live when loaded and bundled otherwise. Never add rules based on model names: they go stale. Which kinds of request a provider takes is asked to the provider itself when it is added (`src/engine/request_kinds.ts`), never written in a list. Only what neither can tell (other names, addresses missing from models.dev, how to switch thinking off) goes in `src/engine/providers.ts`. What was seen with real providers is in `docs/provider-notes.md`: keep it true when that code changes.
- **Relay:** `src/engine/openai_relay.ts` starts with the list of its steps. Token counts are read in `usage.ts`, the meaning of provider errors is in `upstream_errors.ts`, reasoning levels in `reasoning.ts`, makers in `makers.ts`.
- **Pools:** a CapyKey reaches providers only through `virtual_keys.pool_id`, and upstream keys serve a pool only through `pool_routes`. Do not reintroduce fallbacks to the first pool, to `upstream_keys.pool_id` or to `allowed_pools` (legacy columns, read only by migration `0002`). Test fixtures create pools and routes explicitly (`tests/helpers.ts`).
