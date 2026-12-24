import { Database } from 'bun:sqlite';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { decryptSecret } from '../crypto';
import { closeDatabase, getDatabase, getDatabasePath, initDatabase, type PasskeyCredential, type User } from '../db';
import { MigrationError, backupDatabase, checkUsable, getSchemaVersion } from './migrate';

/** The uploaded file cannot replace the database; the message is meant for the administrator. */
export class RestoreError extends Error {}

export interface RestoreResult {
  /** Copy of the database that was replaced. */
  previousBackup: string;
  /** The administrator who asked for the restore, as stored in the restored database. */
  admin: User;
}

/** Refuses anything that is not a healthy CapyLLM database readable with the current master key. */
export function validateBackup(file: string): void {
  let db: Database;
  try {
    db = new Database(file, { readonly: true });
    const check = db.query('PRAGMA integrity_check').get() as { integrity_check: string };
    if (check.integrity_check !== 'ok') throw new Error(check.integrity_check);
  } catch {
    throw new RestoreError('This file is not a readable SQLite database.');
  }
  try {
    try {
      checkUsable(db);
    } catch (err) {
      if (err instanceof MigrationError) throw new RestoreError(err.message);
      throw err;
    }
    // CapyLLM creates neither: they would run inside later queries
    const schema = db.query('SELECT type, sql FROM sqlite_master').all() as { type: string; sql: string | null }[];
    const expected: Record<string, RegExp> = { table: /^CREATE TABLE\b/i, index: /^CREATE (UNIQUE )?INDEX\b/i };
    if (schema.some((o) => !Object.hasOwn(expected, o.type) || (o.sql !== null && !expected[o.type]!.test(o.sql)))) {
      throw new RestoreError('This database contains triggers or views that CapyLLM did not create.');
    }
    const keys = db.query('SELECT name, encrypted_key FROM upstream_keys').all() as { name: string; encrypted_key: string }[];
    const unreadable = keys.filter((k) => !decryptSecret(k.encrypted_key).success);
    if (unreadable.length > 0) {
      throw new RestoreError(
        `The provider keys in this backup were encrypted with a different CAPY_MASTER_KEY (${unreadable.map((k) => k.name).join(', ')}). ` +
        'Start CapyLLM with the CAPY_MASTER_KEY of the installation that made the backup, then restore it.'
      );
    }
  } finally {
    db.close();
  }
}

/**
 * Passkeys work only on the address where they were created, so a backup from another installation would
 * lock its new owner out: the administrator doing the restore keeps their own way in.
 */
function keepAdminAccess(admin: User, passkeys: PasskeyCredential[]): User {
  const db = getDatabase();
  let user = db.query('SELECT * FROM users WHERE email = ?').get(admin.email) as User | null;
  if (!user) {
    db.query('INSERT INTO users (id, email, role, created_at) VALUES (?, ?, ?, ?)').run(admin.id, admin.email, 'admin', admin.created_at);
    user = { ...admin, role: 'admin' };
  } else if (user.role !== 'admin') {
    db.query("UPDATE users SET role = 'admin' WHERE id = ?").run(user.id);
    user = { ...user, role: 'admin' };
  }
  // Invite links that were pending when the backup was made must not come back to life
  db.query('UPDATE user_invites SET used_at = ? WHERE used_at IS NULL').run(Date.now());
  for (const p of passkeys) {
    db.query(`
      INSERT OR IGNORE INTO passkey_credentials (id, user_id, public_key, counter, device_type, backed_up, transports, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(p.id, user.id, p.public_key, p.counter, p.device_type ?? null, p.backed_up ?? 0, p.transports ?? null, p.created_at);
  }
  return user;
}

const removeSidecars = (path: string) => ['-wal', '-shm'].forEach((s) => rmSync(path + s, { force: true }));

/** Replaces the running database with an uploaded copy. On any failure the previous database is put back. */
export function restoreDatabase(uploaded: string, adminId: string): RestoreResult {
  const path = getDatabasePath();
  if (!path || path === ':memory:') throw new RestoreError('This installation keeps its database in memory: there is nothing to replace.');
  validateBackup(uploaded);

  const current = getDatabase();
  const admin = current.query('SELECT * FROM users WHERE id = ?').get(adminId) as User;
  const passkeys = current.query('SELECT * FROM passkey_credentials WHERE user_id = ?').all(adminId) as PasskeyCredential[];
  const previousBackup = backupDatabase(current, path, String(getSchemaVersion(current)), getSchemaVersion(current) ?? 0);

  const aside = `${path}.before-restore`;
  current.run('PRAGMA wal_checkpoint(TRUNCATE)');
  closeDatabase();
  removeSidecars(path);
  renameSync(path, aside);
  try {
    renameSync(uploaded, path);
    initDatabase(path);
    const kept = keepAdminAccess(admin, passkeys);
    rmSync(aside, { force: true });
    return { previousBackup, admin: kept };
  } catch (err) {
    closeDatabase();
    if (existsSync(aside)) {
      rmSync(path, { force: true });
      removeSidecars(path);
      renameSync(aside, path);
    }
    initDatabase(path);
    throw new RestoreError(`The backup could not be opened, so the previous database is back in place: ${err instanceof Error ? err.message : String(err)}`);
  }
}
