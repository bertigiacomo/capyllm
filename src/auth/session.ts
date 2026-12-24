import type { Context } from 'hono';
import { getDatabase, type User } from '../db';
import { isInsecureSecret, isTestRuntime, DEFAULT_COOKIE_SECRET } from '../crypto';
import { getSignedCookie, setSignedCookie, deleteCookie } from 'hono/cookie';

const SESSION_COOKIE_NAME = 'capy_session';
const CHALLENGE_COOKIE_NAME = 'capy_challenge';

/** Sessions end 7 days after sign-in, checked here and not only through the cookie's own expiry. */
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

export interface SessionData {
  userId: string;
  email: string;
  role: 'admin' | 'user';
  createdAt: number;
}

export function getCookieSecret(): string {
  const secret = process.env.CAPY_COOKIE_SECRET || process.env.CAPY_MASTER_KEY;
  if (isInsecureSecret(secret)) {
    if (!isTestRuntime()) {
      throw new Error('CAPY_COOKIE_SECRET is not set or uses a built-in/placeholder value or is shorter than 32 characters. Refusing to sign cookies with an insecure secret.');
    }
    return secret || DEFAULT_COOKIE_SECRET;
  }
  return secret as string;
}

export async function setChallengeCookie(c: Context, challenge: string): Promise<void> {
  const secret = getCookieSecret();
  const isSecure = c.req.url.startsWith('https://') || c.req.header('x-forwarded-proto') === 'https';
  await setSignedCookie(c, CHALLENGE_COOKIE_NAME, challenge, secret, {
    path: '/',
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Lax',
    maxAge: 300, // 5 minutes
  });
}

export async function getChallengeCookie(c: Context): Promise<string | null> {
  const secret = getCookieSecret();
  const val = await getSignedCookie(c, secret, CHALLENGE_COOKIE_NAME);
  return typeof val === 'string' ? val : null;
}

export async function clearChallengeCookie(c: Context): Promise<void> {
  deleteCookie(c, CHALLENGE_COOKIE_NAME, { path: '/' });
}

export async function setSessionCookie(c: Context, session: SessionData): Promise<void> {
  const secret = getCookieSecret();
  const isSecure = c.req.url.startsWith('https://') || c.req.header('x-forwarded-proto') === 'https';
  const val = JSON.stringify(session);
  await setSignedCookie(c, SESSION_COOKIE_NAME, val, secret, {
    path: '/',
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Lax',
    maxAge: SESSION_MAX_AGE_SECONDS,
  });
}

export async function getSessionCookie(c: Context): Promise<SessionData | null> {
  const secret = getCookieSecret();
  const val = await getSignedCookie(c, secret, SESSION_COOKIE_NAME);
  if (typeof val !== 'string') return null;

  try {
    const data = JSON.parse(val);
    if (!data?.userId || typeof data.createdAt !== 'number') return null;
    if (Date.now() - data.createdAt > SESSION_MAX_AGE_SECONDS * 1000) return null;
    // Identity and role come from the database: a removed or demoted user loses access at once
    const user = getDatabase().query('SELECT id, email, role FROM users WHERE id = ?').get(data.userId) as User | null;
    if (!user) return null;
    return { userId: user.id, email: user.email, role: user.role, createdAt: data.createdAt };
  } catch {}
  return null;
}

export async function clearSessionCookie(c: Context): Promise<void> {
  deleteCookie(c, SESSION_COOKIE_NAME, { path: '/' });
}

export async function createTestSessionCookie(session: SessionData): Promise<string> {
  const { generateSignedCookie } = await import('hono/cookie');
  // Sessions are checked against the users table, so a test session needs its user
  if (isTestRuntime()) {
    getDatabase().query('INSERT OR IGNORE INTO users (id, email, role, created_at) VALUES (?, ?, ?, ?)')
      .run(session.userId, session.email, session.role, session.createdAt);
  }
  const secret = getCookieSecret();
  const val = JSON.stringify(session);
  return await generateSignedCookie(SESSION_COOKIE_NAME, val, secret);
}
