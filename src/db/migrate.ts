import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { APP_VERSION } from '../version';

/**
 * Versioned schema migrations.
 *
 * - Migrations are the files `migrations/NNNN_name.sql`, applied in numeric order.
 *   The number is the schema version; versions start at 0 and have no gaps.
 * - Every applied migration is recorded in `schema_migrations` with its checksum.
 *   An applied file whose content changed stops the startup: migrations are frozen.
 * - Each migration runs in its own transaction: it is applied entirely or not at all.
 * - Before touching an existing database a copy is written with `VACUUM INTO` to
 *   `<db dir>/backups/`; the newest BACKUPS_TO_KEEP copies are kept.
 * - A database with a version newer than the newest known migration is refused.
 * - A database created before this system (v1.0.0: tables but no `schema_migrations`)
 *   is refused and left untouched.
 */

export const MIGRATIONS_DIR = resolve(import.meta.dir, '../../migrations');
export const BACKUPS_TO_KEEP = 5;

const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const TRACKING_TABLE = 'schema_migrations';

export interface Migration {
  version: number;
  name: string;
  sql: string;
  checksum: string;
}

export interface MigrationOptions {
  /** Path of the database file, used to place backups. ':memory:' or undefined disables backups. */
  dbPath?: string;
  /** Migrations to apply instead of the files in MIGRATIONS_DIR (tests). */
  migrations?: Migration[];
  /** Directory for backups, defaults to `<db dir>/backups`. */
  backupDir?: string;
  /** Clock, for deterministic backup names in tests. */
  now?: () => Date;
  /** Logger for progress lines, defaults to console.log. */
  log?: (line: string) => void;
}

export interface MigrationResult {
  /** 'new' empty database, 'current' tracked database. */
  state: 'new' | 'current';
  /** CapyLLM version that made the last schema change found in the database; null when it is new. */
  previousAppVersion: string | null;
  /** Schema version before running, null for a new or legacy database. */
  fromVersion: number | null;
  toVersion: number;
  applied: string[];
  backupPath: string | null;
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

export function checksumOf(sql: string): string {
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
}

export function defineMigration(version: number, name: string, sql: string): Migration {
  return { version, name, sql, checksum: checksumOf(sql) };
}

let cachedDefault: Migration[] | null = null;

/** Read and validate `NNNN_name.sql` files from a directory, sorted by version. */
export function loadMigrations(dir = MIGRATIONS_DIR): Migration[] {
  if (dir === MIGRATIONS_DIR && cachedDefault) return cachedDefault;
  if (!existsSync(dir)) {
    throw new MigrationError(`Migrations directory not found: ${dir}`);
  }
  const migrations = readdirSync(dir)
    .map((file) => ({ file, match: FILE_PATTERN.exec(file) }))
    .filter((f): f is { file: string; match: RegExpExecArray } => f.match !== null)
    .map(({ file, match }) => defineMigration(Number(match[1]), match[2]!, readFileSync(join(dir, file), 'utf8')))
    .sort((a, b) => a.version - b.version);
  validateSequence(migrations);
  if (dir === MIGRATIONS_DIR) cachedDefault = migrations;
  return migrations;
}

function validateSequence(migrations: Migration[]): void {
  if (migrations.length === 0) throw new MigrationError('No migrations found');
  migrations.forEach((m, i) => {
    if (m.version !== i) {
      throw new MigrationError(
        `Migration versions must start at 0 and have no gaps or duplicates; expected ${String(i).padStart(4, '0')}, found ${label(m)}`
      );
    }
  });
}

function label(m: Pick<Migration, 'version' | 'name'>): string {
  return `${String(m.version).padStart(4, '0')}_${m.name}`;
}

function tableExists(db: Database, name: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function userTables(db: Database): string[] {
  return (db.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != ?"
  ).all(TRACKING_TABLE) as { name: string }[]).map((r) => r.name);
}

function ensureTrackingTable(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS ${TRACKING_TABLE} (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      app_version TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    )
  `);
}

function record(db: Database, m: Migration): void {
  db.query(`INSERT INTO ${TRACKING_TABLE} (version, name, checksum, app_version, applied_at) VALUES (?, ?, ?, ?, ?)`)
    .run(m.version, m.name, m.checksum, APP_VERSION, Date.now());
}

/** Current schema version of a tracked database, or null when it is not tracked. */
export function getSchemaVersion(db: Database): number | null {
  if (!tableExists(db, TRACKING_TABLE)) return null;
  const row = db.query(`SELECT MAX(version) AS v FROM ${TRACKING_TABLE}`).get() as { v: number | null };
  return row.v;
}

function verifyApplied(db: Database, migrations: Migration[], backupHint: string): number {
  const applied = db.query(`SELECT version, name, checksum FROM ${TRACKING_TABLE} ORDER BY version`).all() as {
    version: number; name: string; checksum: string;
  }[];
  if (applied.length === 0) {
    throw new MigrationError(`${TRACKING_TABLE} exists but is empty; the database is in an unknown state. ${backupHint}`);
  }
  const latestKnown = migrations[migrations.length - 1]!.version;
  const current = applied[applied.length - 1]!.version;
  if (current > latestKnown) {
    throw new MigrationError(
      `The database is at schema version ${current}, but this CapyLLM build (v${APP_VERSION}) only knows up to version ${latestKnown}. ` +
      `It was last opened by a newer CapyLLM. Run that newer version again, or restore the backup taken before the upgrade. ${backupHint}`
    );
  }
  applied.forEach((row, i) => {
    if (row.version !== i) {
      throw new MigrationError(`${TRACKING_TABLE} is missing version ${i}; the database is in an unknown state. ${backupHint}`);
    }
    const file = migrations[row.version]!;
    if (file.checksum !== row.checksum) {
      throw new MigrationError(
        `Migration ${label(file)} was changed after it was applied to this database (checksum mismatch). ` +
        'Applied migrations must never be edited: restore the original file and add the change as a new migration.'
      );
    }
  });
  return current;
}

function timestamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

function backupPattern(stem: string): RegExp {
  const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}-v(?:legacy|\\d+)-to-v\\d+-(\\d{8}-\\d{6})(?:-\\d+)?\\.db$`);
}

/** Copy the database with VACUUM INTO (must run outside a transaction), then prune old copies. */
export function backupDatabase(
  db: Database,
  dbPath: string,
  from: string,
  to: number,
  opts: { backupDir?: string; now?: () => Date } = {}
): string {
  const dir = opts.backupDir || join(dirname(dbPath), 'backups');
  mkdirSync(dir, { recursive: true });
  const stem = basename(dbPath, extname(dbPath));
  const base = `${stem}-v${from}-to-v${to}-${timestamp((opts.now || (() => new Date()))())}`;
  let target = join(dir, `${base}.db`);
  for (let n = 2; existsSync(target); n++) target = join(dir, `${base}-${n}.db`);

  db.query('VACUUM INTO ?').run(target);

  // The copy must open and contain the same tables, or it is not a backup. SQLite's own tables do not
  // count: VACUUM drops an empty sqlite_sequence, which databases born in the v1.0.0 image still carry.
  const copy = new Database(target, { readonly: true });
  try {
    const tables = (copy.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").get() as { n: number }).n;
    const expected = (db.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").get() as { n: number }).n;
    if (tables !== expected) throw new MigrationError(`Backup ${target} is incomplete (${tables} of ${expected} tables)`);
  } finally {
    copy.close();
  }

  pruneBackups(dir, stem);
  return target;
}

function pruneBackups(dir: string, stem: string): void {
  const pattern = backupPattern(stem);
  const backups = readdirSync(dir)
    .map((file) => ({ file, match: pattern.exec(file) }))
    .filter((b): b is { file: string; match: RegExpExecArray } => b.match !== null)
    .sort((a, b) => (a.match[1]! < b.match[1]! ? 1 : a.match[1]! > b.match[1]! ? -1 : b.file.localeCompare(a.file)));
  for (const old of backups.slice(BACKUPS_TO_KEEP)) {
    try {
      unlinkSync(join(dir, old.file));
    } catch {
      // A backup we cannot delete is not a reason to stop the startup.
    }
  }
}

const TOO_OLD =
  'This database was created by CapyLLM v1.0.0, which this version cannot read. It was left untouched. ' +
  'Move the file elsewhere (or set CAPY_DB_PATH to a new one) and start again to create a new database.';

/** Throws MigrationError unless the database is one that this build can open, upgrading it if needed. */
export function checkUsable(db: Database): void {
  if (!tableExists(db, TRACKING_TABLE)) {
    throw new MigrationError(tableExists(db, 'upstream_keys') ? TOO_OLD : 'This file is not a CapyLLM database.');
  }
  verifyApplied(db, loadMigrations(), '');
}

/** Bring the database schema up to the newest migration. Throws MigrationError on any problem. */
export function runMigrations(db: Database, opts: MigrationOptions = {}): MigrationResult {
  const migrations = opts.migrations || loadMigrations();
  if (opts.migrations) validateSequence(migrations);
  const log = opts.log || ((line: string) => console.log(line));
  const latest = migrations[migrations.length - 1]!.version;
  const fileBacked = !!opts.dbPath && opts.dbPath !== ':memory:' && !opts.dbPath.startsWith('file::memory:');
  const backupDir = opts.backupDir || (fileBacked ? join(dirname(opts.dbPath!), 'backups') : '');
  const backupHint = fileBacked ? `Backups are in ${backupDir}.` : '';

  const tracked = tableExists(db, TRACKING_TABLE);
  if (!tracked && userTables(db).length > 0) throw new MigrationError(TOO_OLD);
  const state: MigrationResult['state'] = tracked ? 'current' : 'new';
  const fromVersion = tracked ? verifyApplied(db, migrations, backupHint) : null;
  const previousAppVersion = tracked
    ? (db.query(`SELECT app_version AS v FROM ${TRACKING_TABLE} ORDER BY version DESC LIMIT 1`).get() as { v: string }).v
    : null;
  const pending = migrations.filter((m) => state === 'new' || m.version > fromVersion!);

  if (state === 'current' && pending.length === 0) {
    return { state, previousAppVersion, fromVersion, toVersion: latest, applied: [], backupPath: null };
  }

  let backupPath: string | null = null;
  if (state !== 'new' && fileBacked) {
    backupPath = backupDatabase(db, opts.dbPath!, String(fromVersion), latest, {
      backupDir,
      now: opts.now,
    });
    log(`[CapyLLM] Database backup written to ${backupPath}`);
  }

  const applied: string[] = [];
  const fail = (what: string, err: unknown): never => {
    const reason = err instanceof Error ? err.message : String(err);
    const restore = backupPath ? ` The database was left unchanged by this step; a copy taken before the upgrade is at ${backupPath}.` : '';
    throw new MigrationError(`${what} failed: ${reason}.${restore}`);
  };

  for (const m of pending) {
    try {
      db.transaction(() => {
        db.run(m.sql);
        ensureTrackingTable(db);
        record(db, m);
      }).immediate();
    } catch (err) {
      fail(`Migration ${label(m)}`, err);
    }
    applied.push(label(m));
    if (state !== 'new') log(`[CapyLLM] Applied migration ${label(m)}`);
  }

  if (state === 'current') {
    log(`[CapyLLM] Database schema at version ${latest}`);
  }
  return { state, previousAppVersion, fromVersion, toVersion: latest, applied, backupPath };
}
