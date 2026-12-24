import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  BACKUPS_TO_KEEP,
  MigrationError,
  backupDatabase,
  checksumOf,
  defineMigration,
  getSchemaVersion,
  loadMigrations,
  runMigrations,
} from '../src/db/migrate';
import { closeDatabase, initDatabase } from '../src/db';
import { decryptSecret } from '../src/crypto';

const FIXTURES = path.resolve(import.meta.dir, 'fixtures');
const FIXTURE_MASTER_KEY = 'capyllm-fixture-master-key-not-secret-0123456789';
const quiet = { log: () => {} };

const DATA_TABLES = [
  'users', 'passkey_credentials', 'user_invites', 'pools', 'upstream_keys', 'pool_routes',
  'virtual_keys', 'request_logs', 'model_pricing', 'telegram_settings', 'system_settings',
];

// Shipped migrations: the tests follow them as new files are added.
const SHIPPED = loadMigrations();
const LATEST = SHIPPED.length - 1;
const SHIPPED_LABELS = SHIPPED.map((m) => `${String(m.version).padStart(4, '0')}_${m.name}`);

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'capyllm-migrations-'));
});

afterEach(() => {
  closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

function counts(db: Database): Record<string, number> {
  return Object.fromEntries(
    DATA_TABLES.map((t) => [t, (db.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n])
  );
}

// Legacy tables declare `id TEXT PRIMARY KEY` without NOT NULL; SQLite cannot add the
// constraint with ALTER TABLE and the application always sets ids, so it is ignored here.
// An explicit `DEFAULT NULL` is the same as no default.
function columns(db: Database, table: string): string[] {
  return (db.query(`PRAGMA table_info(${table})`).all() as any[])
    .map((c) => `${c.name} ${String(c.type).toLowerCase()} notnull=${c.pk ? '-' : c.notnull} pk=${c.pk} default=${c.dflt_value === 'NULL' ? null : c.dflt_value}`)
    .sort();
}

function indexes(db: Database): string[] {
  return (db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'").all() as any[])
    .map((r) => r.name)
    .sort();
}

function backups(): string[] {
  const b = path.join(dir, 'backups');
  return existsSync(b) ? readdirSync(b).sort() : [];
}

describe('migration files', () => {
  it('loads the shipped migrations starting at version 0', () => {
    const migrations = loadMigrations();
    expect(migrations[0]!.version).toBe(0);
    expect(migrations[0]!.name).toBe('initial');
    migrations.forEach((m, i) => expect(m.version).toBe(i));
  });

  it('rejects a gap in the version sequence', () => {
    writeFileSync(path.join(dir, '0000_a.sql'), 'CREATE TABLE a (x);');
    writeFileSync(path.join(dir, '0002_b.sql'), 'CREATE TABLE b (x);');
    writeFileSync(path.join(dir, 'notes.txt'), 'ignored');
    expect(() => loadMigrations(dir)).toThrow(/expected 0001, found 0002_b/);
  });

  it('computes the same checksum for LF and CRLF line endings', () => {
    expect(checksumOf('CREATE TABLE a (x);\r\nCREATE TABLE b (y);\r\n')).toBe(checksumOf('CREATE TABLE a (x);\nCREATE TABLE b (y);\n'));
  });
});

describe('new database', () => {
  it('applies every migration, records the latest version and takes no backup', () => {
    const file = path.join(dir, 'capyllm.db');
    const db = new Database(file);
    const result = runMigrations(db, { dbPath: file, ...quiet });
    expect(result.state).toBe('new');
    expect(result.applied).toEqual(SHIPPED_LABELS);
    expect(result.backupPath).toBeNull();
    expect(getSchemaVersion(db)).toBe(LATEST);
    const rows = db.query('SELECT name, checksum FROM schema_migrations ORDER BY version').all() as any[];
    expect(rows).toEqual(SHIPPED.map((m) => ({ name: m.name, checksum: m.checksum })));
    for (const t of DATA_TABLES) expect(db.query(`SELECT COUNT(*) AS n FROM ${t}`).get()).toEqual({ n: 0 });
    db.close();
    expect(backups()).toEqual([]);
  });

  it('is a no-op on the next start', () => {
    const file = path.join(dir, 'capyllm.db');
    initDatabase(file);
    closeDatabase();
    const db = new Database(file);
    const result = runMigrations(db, { dbPath: file, ...quiet });
    expect(result.state).toBe('current');
    expect(result.applied).toEqual([]);
    expect(result.backupPath).toBeNull();
    expect((db.query('SELECT COUNT(*) AS n FROM schema_migrations').get() as any).n).toBe(LATEST + 1);
    db.close();
    expect(backups()).toEqual([]);
  });
});

describe('updates from every released schema', () => {
  // One database per released version, made by that version. Add the new one at each release.
  const released = readdirSync(FIXTURES).filter((f) => /^schema-v\d+\.sqlite$/.test(f));

  it('has at least one database to start from', () => {
    expect(released.length).toBeGreaterThan(0);
  });

  for (const name of released) {
    it(`${name} reaches the latest version without losing rows, and starts again`, () => {
      const file = path.join(dir, 'capyllm.db');
      copyFileSync(path.join(FIXTURES, name), file);
      let db = new Database(file);
      const from = getSchemaVersion(db)!;
      const before = counts(db);
      db.close();

      db = initDatabase(file);
      expect(getSchemaVersion(db)).toBe(LATEST);
      // The start itself writes settings (running version, update notice)
      expect({ ...counts(db), system_settings: 0 }).toEqual({ ...before, system_settings: 0 });
      expect(counts(db).system_settings).toBeGreaterThanOrEqual(before.system_settings!);
      if (from < LATEST) {
        const copy = new Database(path.join(dir, 'backups', backups()[0]!), { readonly: true });
        expect(getSchemaVersion(copy)).toBe(from);
        expect(counts(copy)).toEqual(before);
        copy.close();
      }
      closeDatabase();
      expect(getSchemaVersion(initDatabase(file))).toBe(LATEST);
    });
  }

  it('refuses a v1.0.0 database with a clear message and leaves it untouched', () => {
    const file = path.join(dir, 'capyllm.db');
    const old = new Database(file);
    old.run(readFileSync(path.join(FIXTURES, 'v1.0.0.sql'), 'utf8'));
    const before = counts(old);
    expect(() => runMigrations(old, { dbPath: file, ...quiet })).toThrow(/v1\.0\.0, which this version cannot read/);
    expect(counts(old)).toEqual(before);
    expect(getSchemaVersion(old)).toBeNull();
    old.close();
  });
});

describe('0002 single pool assignment', () => {
  it('makes explicit every pool the gateway used to pick at request time', () => {
    const db = new Database(':memory:');
    runMigrations(db, { migrations: [SHIPPED[0]!, SHIPPED[1]!], ...quiet });
    const vk = (id: string, allowed: string | null, monthly = 0) =>
      db.query(`INSERT INTO virtual_keys (id, name, key_hash, key_prefix, allowed_pools, budget_monthly_usd, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, 1, 1)`).run(id, id, `hash-${id}`, id, allowed, monthly);
    db.run("INSERT INTO pools (id, name, created_at, updated_at) VALUES ('pool-old', 'old', 100, 100), ('pool-b', 'b', 200, 200)");
    vk('vk-list', '["missing", "pool-b"]');
    vk('vk-none', null);
    vk('vk-star', '["*"]');
    vk('vk-star-first', '["*", "pool-b"]');
    vk('vk-empty', '[]');
    vk('vk-broken', '[broken');
    vk('vk-scalar', '"pool-b"');
    vk('vk-gone', '["missing"]', 7);
    db.run(`INSERT INTO upstream_keys (id, pool_id, provider, name, base_url, encrypted_key, daily_token_limit, current_daily_tokens, created_at, updated_at)
            VALUES ('up-ghost', 'ghost', 'openai', 'Ghost', 'https://x/v1', 'enc', 0, 0, 1, 1),
                   ('up-b', 'pool-b', 'openai', 'B', 'https://x/v1', 'enc', 1000, 400, 1, 1)`);

    const result = runMigrations(db, quiet);
    expect(result.applied).toContain('0002_single_pool_assignment');

    const pools = Object.fromEntries((db.query('SELECT id, pool_id FROM virtual_keys').all() as any[]).map((r) => [r.id, r.pool_id]));
    expect(pools).toEqual({
      'vk-list': 'pool-b', // first listed pool that exists
      'vk-none': 'pool-old', // oldest pool, as the gateway did
      'vk-star': 'pool-old',
      'vk-star-first': 'pool-old', // '*' first meant "any pool": the oldest one
      'vk-empty': 'pool-old',
      'vk-broken': null, // was refused before, stays refused
      'vk-scalar': null,
      'vk-gone': null,
    });
    expect((db.query("SELECT budget_limit FROM virtual_keys WHERE id = 'vk-gone'").get() as any).budget_limit).toBe(7);

    // The pool referenced only by an upstream key now exists, and both keys have their route.
    expect(db.query("SELECT name FROM pools WHERE id = 'ghost'").get()).toEqual({ name: 'ghost' });
    const routes = db.query('SELECT pool_id, upstream_key_id, priority, model_pattern FROM pool_routes ORDER BY upstream_key_id').all();
    expect(routes).toEqual([
      { pool_id: 'pool-b', upstream_key_id: 'up-b', priority: 0, model_pattern: '*' },
      { pool_id: 'ghost', upstream_key_id: 'up-ghost', priority: 0, model_pattern: '*' },
    ]);
    const budget = db.query("SELECT budget_limit, current_spend_tokens FROM upstream_keys WHERE id = 'up-b'").get();
    expect(budget).toEqual({ budget_limit: 1000, current_spend_tokens: 400 });
    db.close();
  });
});

describe('pending migrations', () => {
  const baseline = () => loadMigrations()[0]!;

  it('applies a new migration on a tracked database after a backup', () => {
    const file = path.join(dir, 'capyllm.db');
    const db = new Database(file);
    runMigrations(db, { dbPath: file, migrations: [baseline()], ...quiet });
    db.run("INSERT INTO pools (id, name, created_at, updated_at) VALUES ('p1', 'one', 1, 1)");

    const next = defineMigration(1, 'pool_note', 'ALTER TABLE pools ADD COLUMN note TEXT;\nUPDATE pools SET note = \'kept\';');
    const result = runMigrations(db, { dbPath: file, migrations: [baseline(), next], ...quiet });
    expect(result.fromVersion).toBe(0);
    expect(result.applied).toEqual(['0001_pool_note']);
    expect(getSchemaVersion(db)).toBe(1);
    expect((db.query("SELECT note FROM pools WHERE id = 'p1'").get() as any).note).toBe('kept');
    expect(path.basename(result.backupPath!)).toMatch(/^capyllm-v0-to-v1-/);
    db.close();
  });

  it('rolls back a migration that fails halfway and leaves the version unchanged', () => {
    const file = path.join(dir, 'capyllm.db');
    const db = new Database(file);
    runMigrations(db, { dbPath: file, migrations: [baseline()], ...quiet });

    const broken = defineMigration(1, 'broken', 'ALTER TABLE pools ADD COLUMN note TEXT;\nINSERT INTO missing_table VALUES (1);');
    let error: unknown;
    try {
      runMigrations(db, { dbPath: file, migrations: [baseline(), broken], ...quiet });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(MigrationError);
    expect(String((error as Error).message)).toContain('Migration 0001_broken failed: no such table: missing_table');
    expect(String((error as Error).message)).toContain(path.join(dir, 'backups'));
    expect(getSchemaVersion(db)).toBe(0);
    const cols = (db.query('PRAGMA table_info(pools)').all() as any[]).map((c) => c.name);
    expect(cols).not.toContain('note');
    db.close();
  });

  it('refuses a database written by a newer version', () => {
    const file = path.join(dir, 'capyllm.db');
    const db = new Database(file);
    const future = defineMigration(LATEST + 1, 'future', 'CREATE TABLE future (x);');
    runMigrations(db, { dbPath: file, migrations: [...SHIPPED, future], ...quiet });
    expect(() => runMigrations(db, { dbPath: file, ...quiet })).toThrow(
      new RegExp(`schema version ${LATEST + 1}, but this CapyLLM build .* only knows up to version ${LATEST}`)
    );
    db.close();
    closeDatabase();
    expect(() => initDatabase(file)).toThrow(MigrationError);
  });

  it('refuses an applied migration whose file changed', () => {
    const db = new Database(':memory:');
    runMigrations(db, { migrations: [baseline(), defineMigration(1, 'a', 'CREATE TABLE a (x);')], ...quiet });
    expect(() =>
      runMigrations(db, { migrations: [baseline(), defineMigration(1, 'a', 'CREATE TABLE a (x, y);')], ...quiet })
    ).toThrow(/0001_a was changed after it was applied/);
    db.close();
  });
});

describe('backups', () => {
  it(`keeps only the newest ${BACKUPS_TO_KEEP} copies and leaves other files alone`, () => {
    const file = path.join(dir, 'capyllm.db');
    const db = new Database(file);
    runMigrations(db, { dbPath: file, ...quiet });
    const backupDir = path.join(dir, 'backups');
    for (let i = 0; i < 7; i++) {
      backupDatabase(db, file, String(i), i + 1, { now: () => new Date(Date.UTC(2026, 0, 1, 10, 0, i)) });
    }
    writeFileSync(path.join(backupDir, 'manual-copy.db'), '');
    backupDatabase(db, file, '7', 8, { now: () => new Date(Date.UTC(2026, 0, 1, 10, 0, 7)) });
    db.close();
    expect(backups()).toEqual([
      'capyllm-v3-to-v4-20260101-100003.db',
      'capyllm-v4-to-v5-20260101-100004.db',
      'capyllm-v5-to-v6-20260101-100005.db',
      'capyllm-v6-to-v7-20260101-100006.db',
      'capyllm-v7-to-v8-20260101-100007.db',
      'manual-copy.db',
    ]);
  });

  it('does not overwrite a backup taken in the same second', () => {
    const file = path.join(dir, 'capyllm.db');
    const db = new Database(file);
    runMigrations(db, { dbPath: file, ...quiet });
    const now = () => new Date(Date.UTC(2026, 0, 1, 10, 0, 0));
    const first = backupDatabase(db, file, '0', 1, { now });
    const second = backupDatabase(db, file, '0', 1, { now });
    db.close();
    expect(path.basename(first)).toBe('capyllm-v0-to-v1-20260101-100000.db');
    expect(path.basename(second)).toBe('capyllm-v0-to-v1-20260101-100000-2.db');
  });
});
