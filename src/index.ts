import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import crypto from 'node:crypto';
import { serveStatic } from 'hono/bun';
import { existsSync } from 'node:fs';
import { initDatabase, getDatabase, resetExpiredBudgets } from './db';
import { MigrationError } from './db/migrate';
import { v1Router } from './api/v1';
import { authRouter } from './api/auth';
import { adminRouter } from './api/admin';
import { assertSecureConfig, isTestRuntime } from './crypto';
import { renderPrometheus } from './engine/metrics';
import { runMaintenanceSweep } from './engine/maintenance';
import { getModelsDevCatalog } from './services/models_dev';
import { startUpdateChecker } from './services/update_check';
import { APP_VERSION } from './version';

// Fail closed on missing/default secrets (skipped under the test runner)
assertSecureConfig();

// Open the SQLite database and bring its schema up to date (backup first when needed)
try {
  initDatabase();
} catch (err) {
  if (err instanceof MigrationError) {
    console.error(`[CapyLLM] Cannot start: ${err.message}`);
    process.exit(1);
  }
  throw err;
}
resetExpiredBudgets();

export const app = new Hono();

// CORS policy:
//  - /v1 (API clients, Bearer auth, no cookies): any origin, never with credentials.
//  - everything else (admin/auth, cookie based): credentialed, only for same-origin,
//    CAPY_ORIGIN and the explicit CAPY_CORS_ORIGINS allowlist (comma separated).
const corsAllowMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const corsAllowHeaders = ['Content-Type', 'Authorization', 'x-api-key', 'x-capy-pool', 'x-goog-api-key', 'x-capyllm-require'];
const corsExposeHeaders = ['x-capyllm-model', 'x-capyllm-upstream-provider', 'x-capyllm-pool', 'x-capyllm-cost-usd', 'x-capyllm-latency-ms', 'Retry-After', 'x-capy-key-id', 'x-capy-provider', 'x-capy-latency-ms', 'x-capy-pool'];

export function parseCorsAllowlist(raw: string | undefined = process.env.CAPY_CORS_ORIGINS): string[] {
  return (raw || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

const publicCors = cors({
  origin: '*',
  credentials: false,
  allowMethods: corsAllowMethods,
  // No list: the requested headers are allowed as they are (the OpenAI SDK adds its own x-stainless-*)
  exposeHeaders: corsExposeHeaders,
});

const credentialedCors = cors({
  origin: (origin, c) => {
    if (!origin) return null;
    const allowed = parseCorsAllowlist();
    if (process.env.CAPY_ORIGIN) allowed.push(process.env.CAPY_ORIGIN.replace(/\/+$/, ''));
    if (allowed.includes(origin)) return origin;
    try {
      const host = c.req.header('x-forwarded-host') || c.req.header('host');
      if (host && new URL(origin).host === host) return origin;
    } catch {}
    return null;
  },
  credentials: true,
  allowMethods: corsAllowMethods,
  allowHeaders: corsAllowHeaders,
  exposeHeaders: corsExposeHeaders,
});

app.use('*', (c, next) => {
  const p = c.req.path;
  return p === '/v1' || p.startsWith('/v1/') ? publicCors(c, next) : credentialedCors(c, next);
});
// Request body size limit on /v1 (CAPY_MAX_BODY_MB, default 32), OpenAI error format on overflow
export function getMaxBodyBytes(): number {
  const mb = parseFloat(process.env.CAPY_MAX_BODY_MB || '');
  return Math.floor((Number.isFinite(mb) && mb > 0 ? mb : 32) * 1024 * 1024);
}

app.use('/v1/*', (c, next) =>
  bodyLimit({
    maxSize: getMaxBodyBytes(),
    onError: (ctx) =>
      ctx.json(
        {
          error: {
            message: `Request body too large (maximum ${Math.round(getMaxBodyBytes() / 1024 / 1024 * 100) / 100} MB)`,
            type: 'invalid_request_error',
            param: null,
            code: 'request_too_large',
          },
        },
        413
      ),
  })(c, next)
);

// Health check (liveness)
app.get('/health', (c) => c.json({ status: 'ok', service: 'CapyLLM', version: APP_VERSION, time: Date.now() }));

// Readiness: verifies the database answers
app.get('/ready', (c) => {
  try {
    getDatabase().query('SELECT 1').get();
    return c.json({ status: 'ready', service: 'CapyLLM', time: Date.now() });
  } catch {
    return c.json({ status: 'unavailable', service: 'CapyLLM', time: Date.now() }, 503);
  }
});

// Prometheus metrics: disabled (404) unless CAPY_METRICS_TOKEN is set; requires that bearer token
function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

app.get('/metrics', (c) => {
  const token = process.env.CAPY_METRICS_TOKEN;
  if (!token) return c.notFound();
  const auth = c.req.header('authorization') || '';
  const provided = auth.replace(/^Bearer\s+/i, '').trim();
  if (!provided || !safeEqual(provided, token)) {
    return c.text('Unauthorized', 401, { 'WWW-Authenticate': 'Bearer' });
  }
  let gauges = {};
  try {
    const db = getDatabase();
    const now = Date.now();
    const row = db.query(
      'SELECT COUNT(*) AS active, SUM(CASE WHEN cooldown_until > ? THEN 1 ELSE 0 END) AS cooling FROM upstream_keys WHERE is_active = 1'
    ).get(now) as { active: number; cooling: number | null };
    gauges = { upstreamKeysActive: row.active || 0, upstreamKeysCooldown: row.cooling || 0 };
  } catch {}
  return c.text(renderPrometheus(gauges), 200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
});

// Mount API Routers
app.route('/v1', v1Router);
app.route('/api/auth', authRouter);
app.route('/api/admin', adminRouter);

// Frontend static serving if dist exists
const distPath = './frontend/dist';
if (existsSync(distPath)) {
  app.use('/*', serveStatic({ root: distPath }));
  // Fallback to index.html for SPA client-side routes (like /auth/setup, /dashboard, etc.)
  app.get('*', serveStatic({ path: `${distPath}/index.html` }));
} else {
  app.get('/', (c) => {
    return c.html(`
      <!DOCTYPE html>
      <html>
        <head><title>CapyLLM</title><meta charset="utf-8"></head>
        <body style="font-family: system-ui, sans-serif; max-width: 600px; margin: 40px auto; padding: 20px; line-height: 1.6;">
          <h1>CapyLLM Gateway</h1>
          <p>The backend is running. Frontend has not been built yet.</p>
          <p>Run <code>bun run build:frontend</code> to build the React dashboard.</p>
        </body>
      </html>
    `);
  });
}

// Periodic housekeeping (60s): rate-limit state cleanup and hourly log pruning (CAPY_LOG_RETENTION_DAYS).
// Not started under the test runner.
if (!isTestRuntime()) {
  const sweep = setInterval(() => runMaintenanceSweep(), 60_000);
  (sweep as any).unref?.();
  // Prices, reasoning levels and makers of new models come from the models.dev catalog: keep it fresh
  const refreshCatalog = () => getModelsDevCatalog().catch(() => {});
  refreshCatalog();
  (setInterval(refreshCatalog, 12 * 60 * 60_000) as any).unref?.();
  // Daily check for a newer release on GitHub (CAPY_UPDATE_CHECK=false disables it)
  startUpdateChecker();
}

const port = parseInt(process.env.PORT || '3000', 10);

export default {
  port,
  // Silent connections are closed. Requests with a valid CapyKey are exempt while a provider is thinking
  // (see relayRequest), where the wait is bounded by CAPY_UPSTREAM_TIMEOUT_MS.
  idleTimeout: 30,
  // Each router has its own, lower limit; this one only has to let a database backup through.
  maxRequestBodySize: Math.max(getMaxBodyBytes(), 2 * 1024 ** 3),
  fetch: app.fetch,
};

if (import.meta.main) {
  console.log(`CapyLLM v${APP_VERSION} running on http://localhost:${port}`);
}
