import { recordRunningVersion } from './services/update_notice';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { runMigrations } from './db/migrate';

export interface User {
  id: string;
  email: string;
  role: 'admin' | 'user';
  created_at: number;
}

export interface PasskeyCredential {
  id: string;
  user_id: string;
  public_key: string;
  counter: number;
  device_type: string | null;
  backed_up: number;
  transports: string | null;
  created_at: number;
}

export interface UserInvite {
  id: string;
  email: string;
  role: 'admin' | 'user';
  token: string;
  expires_at: number;
  used_at: number | null;
  created_at: number;
}

export interface Pool {
  id: string;
  name: string;
  description: string | null;
  budget_type: BudgetType;
  budget_cadence: BudgetCadence;
  budget_limit: number;
  current_spend_tokens: number;
  current_spend_usd: number;
  spend_reset_at: number;
  allow_cross_model_fallback?: number;
  reasoning_policy?: string; // 'inherit' | 'low' | 'medium' | 'high' | 'none'
  created_at: number;
  updated_at: number;
}

export interface PoolRoute {
  id: string;
  pool_id: string;
  upstream_key_id: string;
  priority: number;
  model_pattern: string; // public model name(s) requested by clients, wildcards allowed
  target_model?: string | null; // model called on the provider; null = the requested model
  token_limit: number;
  current_tokens: number;
  cost_limit: number;
  current_cost: number;
  reasoning_effort?: string | null;
  created_at: number;
}

export interface UpstreamKey {
  id: string;
  pool_id?: string | null;
  provider: string; // 'openai' | 'gemini' | 'groq' | 'mistral' | 'deepseek' | 'openrouter' | 'together' | 'ollama' | 'jev' | 'custom'
  name: string;
  base_url: string;
  encrypted_key: string;
  is_active: number; // 0 or 1
  is_free_tier?: number; // 0 or 1
  data_training?: 'yes' | 'no' | 'unknown'; // may the provider train on the data sent with this key?
  cooldown_until: number; // unix timestamp ms
  fail_count: number;
  last_error: string | null;
  discovered_models?: string | null; // JSON array of string model IDs
  daily_token_limit?: number; // legacy 0 = unlimited, >0 = maximum tokens allowed per day
  current_daily_tokens?: number; // legacy tokens accumulated in current daily window
  daily_tokens_reset_at?: number; // legacy unix timestamp ms when daily tokens counter resets
  budget_type?: BudgetType;
  budget_cadence?: BudgetCadence;
  budget_limit?: number;
  current_spend_tokens?: number;
  current_spend_usd?: number;
  spend_reset_at?: number;
  api_schema: 'chat_completions' | 'responses' | 'decision' | 'custom';
  supported_schemas?: string | null;
  custom_schema_config?: string | null; // Custom JSON mapping or body/header templates
  created_at: number;
  updated_at: number;
}

export type CapyKey = VirtualKey;

export type BudgetCadence = 'daily' | 'weekly' | 'monthly' | 'one-shot';
export type BudgetType = 'usd' | 'tokens';

export interface VirtualKey {
  id: string;
  name: string;
  key_hash: string;
  key_prefix: string;
  pool_id?: string | null;
  rate_limit_rpm: number;
  rate_limit_tpm: number; // 0 = unlimited
  expires_at: number | null; // epoch ms, null = never expires
  budget_type: BudgetType;
  budget_cadence: BudgetCadence;
  budget_limit: number;
  budget_monthly_usd: number;
  current_spend_usd: number;
  current_spend_tokens: number;
  spend_reset_at: number;
  allowed_pools: string | null; // JSON array of pool IDs or null
  allowed_models: string | null; // JSON array of model names or null
  save_responses: number; // 1 = keep the complete answers (encrypted), 0 = numbers only
  include_metadata: number; // 0 = false (pure vanilla OpenAI JSON), 1 = true (inject capy_meta)
  is_active: number;
  created_at: number;
  updated_at: number;
}

export interface SystemSetting {
  key: string;
  value: string;
  updated_at: number;
}

export function getSystemSetting(key: string, defaultValue = ''): string {
  try {
    const db = getDatabase();
    const row = db.query('SELECT value FROM system_settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? row.value : defaultValue;
  } catch {
    return defaultValue;
  }
}

export function setSystemSetting(key: string, value: string): void {
  const db = getDatabase();
  const now = Date.now();
  db.query(`
    INSERT INTO system_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, value, now);
}

export function getDailyResetHour(): number {
  const raw = getSystemSetting('daily_reset_hour', '0');
  const parsed = parseInt(raw, 10);
  return isNaN(parsed) || parsed < 0 || parsed > 23 ? 0 : parsed;
}

export function calculateNextResetAt(cadence: BudgetCadence, fromTime = Date.now(), resetHour?: number): number {
  if (cadence === 'one-shot') {
    return 0; // Never resets automatically
  }
  const h = resetHour !== undefined ? resetHour : getDailyResetHour();
  const d = new Date(fromTime);

  if (cadence === 'daily') {
    const target = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, 0, 0, 0);
    if (target.getTime() <= fromTime) {
      target.setDate(target.getDate() + 1);
    }
    return target.getTime();
  }

  if (cadence === 'weekly') {
    const target = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, 0, 0, 0);
    const day = d.getDay(); // 0 = Sun, 1 = Mon ...
    let daysUntilMonday = (1 - day + 7) % 7;
    if (daysUntilMonday === 0 && target.getTime() <= fromTime) {
      daysUntilMonday = 7;
    }
    target.setDate(target.getDate() + daysUntilMonday);
    return target.getTime();
  }

  // Monthly: 1st of next month at h:00:00.000
  const target = new Date(d.getFullYear(), d.getMonth() + 1, 1, h, 0, 0, 0);
  return target.getTime();
}

/**
 * Start of the current "budget day": the most recent daily reset boundary
 * (server local time, at the configured reset hour) that is <= fromTime.
 */
export function getBudgetDayStart(fromTime = Date.now(), resetHour?: number): number {
  const h = resetHour !== undefined ? resetHour : getDailyResetHour();
  const d = new Date(fromTime);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, 0, 0, 0);
  if (start.getTime() > fromTime) {
    start.setDate(start.getDate() - 1);
  }
  return start.getTime();
}

/**
 * Zero every periodic budget counter whose reset time has passed. Counters were
 * previously reset lazily, only when a request touched the key, so idle keys kept
 * reporting stale usage in the admin dashboard. Safe to call often (cheap UPDATEs
 * guarded by the reset timestamp). One-shot budgets (reset_at = 0) are untouched.
 */
export function resetExpiredBudgets(now = Date.now()): void {
  const db = getDatabase();
  const resetHour = getDailyResetHour();

  const cadences = ['daily', 'weekly', 'monthly'] as const;

  const sweep = (table: string, defaultCadence: string, extraSet: string) => {
    const rows = db.query(
      `SELECT id, budget_cadence FROM ${table} WHERE spend_reset_at > 0 AND spend_reset_at <= ?`
    ).all(now) as Array<{ id: string; budget_cadence: string | null }>;
    for (const r of rows) {
      const cadence = (r.budget_cadence || defaultCadence) as BudgetCadence;
      if (cadence === 'one-shot' || !cadences.includes(cadence as any)) continue;
      const next = calculateNextResetAt(cadence, now, resetHour);
      db.query(
        `UPDATE ${table} SET current_spend_tokens = 0, current_spend_usd = 0, ${extraSet} spend_reset_at = ?, updated_at = ? WHERE id = ?`
      ).run(next, now, r.id);
    }
  };

  try {
    // upstream keys also mirror the reset into the legacy daily columns
    const keys = db.query(
      'SELECT id, budget_cadence FROM upstream_keys WHERE spend_reset_at > 0 AND spend_reset_at <= ?'
    ).all(now) as Array<{ id: string; budget_cadence: string | null }>;
    for (const k of keys) {
      const cadence = (k.budget_cadence || 'daily') as BudgetCadence;
      if (cadence === 'one-shot') continue;
      const next = calculateNextResetAt(cadence, now, resetHour);
      db.query(`
        UPDATE upstream_keys
        SET current_spend_tokens = 0, current_spend_usd = 0, current_daily_tokens = 0,
            spend_reset_at = ?, daily_tokens_reset_at = ?, updated_at = ?
        WHERE id = ?
      `).run(next, next, now, k.id);
    }
    sweep('pools', 'daily', '');
    sweep('virtual_keys', 'monthly', '');
  } catch (err) {
    console.error('[CapyLLM] resetExpiredBudgets failed:', err);
  }
}

export interface ModelPricing {
  id: string;
  model: string;
  provider: string | null;
  upstream_key_id: string | null;
  capy_key_id: string | null;
  prompt_price_per_1m: number;
  completion_price_per_1m: number;
  created_at: number;
  updated_at: number;
}

export interface TelegramSettings {
  id: string;
  is_enabled: number;
  bot_token_encrypted: string | null;
  chat_id: string | null;
  notify_on_budget_warning: number;
  notify_on_budget_exceeded: number;
  notify_on_key_cooldown: number;
  notify_on_key_error: number;
  created_at: number;
  updated_at: number;
}

export interface RequestLog {
  id: string;
  virtual_key_id: string | null;
  upstream_key_id: string | null;
  pool_id: string | null;
  provider: string;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost_usd: number;
  latency_ms: number;
  ttft_ms: number | null;
  status_code: number;
  error_message: string | null;
  streamed: number;
  aborted: number;
  endpoint: string;
  adaptation_meta?: string | null;
  created_at: number;
}

let dbInstance: Database | null = null;
let dbInstancePath: string | null = null;

/** Path of the open database file (':memory:' in tests). */
export function getDatabasePath(): string | null {
  return dbInstancePath;
}

export function initDatabase(customPath?: string): Database {
  const dbPath = customPath || process.env.CAPY_DB_PATH || process.env.DATABASE_URL || './data/capyllm.db';

  if (dbPath !== ':memory:') {
    const dir = dirname(dbPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }

  const db = new Database(dbPath);

  // Requirement: PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;
  db.run('PRAGMA journal_mode = WAL;');
  db.run('PRAGMA busy_timeout = 5000;');
  db.run('PRAGMA synchronous = NORMAL;');
  db.run('PRAGMA foreign_keys = ON;');

  try {
    recordRunningVersion(db, runMigrations(db, { dbPath }));
  } catch (err) {
    db.close();
    throw err;
  }

  dbInstance = db;
  dbInstancePath = dbPath;
  return db;
}

export function getDatabase(): Database {
  if (!dbInstance) {
    return initDatabase();
  }
  return dbInstance;
}

export function closeDatabase(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}
