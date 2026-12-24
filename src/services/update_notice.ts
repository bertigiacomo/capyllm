import type { Database } from 'bun:sqlite';
import type { MigrationResult } from '../db/migrate';
import { APP_VERSION } from '../version';

/** What the dashboard tells the administrator the first time it is opened after an update. */
export interface UpdateNotice {
  from: string;
  to: string;
  at: number;
  /** Copy of the data taken before the schema changed; null when no change was needed. */
  backup: string | null;
}

const VERSION_KEY = 'app_version';
const NOTICE_KEY = 'updated_notice';

const read = (db: Database, key: string) =>
  (db.query('SELECT value FROM system_settings WHERE key = ?').get(key) as { value: string } | null)?.value ?? null;
const write = (db: Database, key: string, value: string) =>
  db.query('INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .run(key, value, Date.now());

/** Called at every start, after the migrations: records the running version and notices when it changed. */
export function recordRunningVersion(db: Database, migration: MigrationResult): void {
  const before = read(db, VERSION_KEY) ?? migration.previousAppVersion;
  if (before === APP_VERSION && read(db, VERSION_KEY)) return;
  if (migration.state === 'current' && before && before !== APP_VERSION) {
    const notice: UpdateNotice = { from: before, to: APP_VERSION, at: Date.now(), backup: migration.backupPath };
    write(db, NOTICE_KEY, JSON.stringify(notice));
  }
  write(db, VERSION_KEY, APP_VERSION);
}

export function getUpdateNotice(db: Database): UpdateNotice | null {
  try {
    return JSON.parse(read(db, NOTICE_KEY) || 'null');
  } catch {
    return null;
  }
}

export function dismissUpdateNotice(db: Database): void {
  db.query('DELETE FROM system_settings WHERE key = ?').run(NOTICE_KEY);
}
