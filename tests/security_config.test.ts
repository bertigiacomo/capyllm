import { describe, it, expect, afterEach } from 'bun:test';
import { app } from '../src/index';
import { readFileSync } from 'node:fs';
import { assertSecureConfig, getMasterKey, DEFAULT_MASTER_KEY, KNOWN_PLACEHOLDER_SECRETS, isInsecureSecret } from '../src/crypto';
import { getCookieSecret } from '../src/auth/session';

const saved = {
  NODE_ENV: process.env.NODE_ENV,
  CAPY_MASTER_KEY: process.env.CAPY_MASTER_KEY,
  CAPY_COOKIE_SECRET: process.env.CAPY_COOKIE_SECRET,
  CAPY_CORS_ORIGINS: process.env.CAPY_CORS_ORIGINS,
};

function restore() {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

describe('fail-closed secrets', () => {
  afterEach(restore);

  it('refuses to start in production without master key', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.CAPY_MASTER_KEY;
    expect(() => assertSecureConfig()).toThrow(/CAPY_MASTER_KEY/);
    expect(() => getMasterKey()).toThrow();
  });

  it('refuses the built-in default and documentation placeholders', () => {
    process.env.NODE_ENV = 'production';
    process.env.CAPY_MASTER_KEY = DEFAULT_MASTER_KEY;
    expect(() => assertSecureConfig()).toThrow(/CAPY_MASTER_KEY/);
    process.env.CAPY_MASTER_KEY = 'generate-a-strong-random-master-key-here';
    expect(() => assertSecureConfig()).toThrow(/CAPY_MASTER_KEY/);
  });

  it('refuses secrets shorter than 32 characters', () => {
    process.env.NODE_ENV = 'production';
    process.env.CAPY_MASTER_KEY = 'short-but-unique-secret';
    expect(() => assertSecureConfig()).toThrow(/CAPY_MASTER_KEY/);
  });

  it('refuses every placeholder documented in the repo, for master key and cookie secret', () => {
    const docs = ['README.md', 'docker-compose.yml', '.env.example']
      .map((f) => readFileSync(`${import.meta.dir}/../${f}`, 'utf8'))
      .join('\n');
    const documented = [...docs.matchAll(/CAPY_(?:MASTER_KEY|COOKIE_SECRET)=["']?([^"'\s#]+)/g)]
      .map((m) => m[1])
      .filter((v) => !v.startsWith('$('));
    expect(documented.length).toBeGreaterThan(0);
    for (const value of new Set([...documented, ...KNOWN_PLACEHOLDER_SECRETS])) {
      expect(isInsecureSecret(value)).toBe(true);
      process.env.NODE_ENV = 'production';
      process.env.CAPY_MASTER_KEY = value;
      expect(() => assertSecureConfig()).toThrow(/CAPY_MASTER_KEY/);
      process.env.CAPY_MASTER_KEY = 'a'.repeat(48);
      process.env.CAPY_COOKIE_SECRET = value;
      expect(() => assertSecureConfig()).toThrow(/CAPY_COOKIE_SECRET/);
    }
  });

  it('refuses a default cookie secret and accepts a proper configuration', () => {
    process.env.NODE_ENV = 'production';
    process.env.CAPY_MASTER_KEY = 'a'.repeat(48);
    process.env.CAPY_COOKIE_SECRET = 'capyllm-default-session-secret-change-in-prod';
    expect(() => assertSecureConfig()).toThrow(/CAPY_COOKIE_SECRET/);
    expect(() => getCookieSecret()).toThrow();
    process.env.CAPY_COOKIE_SECRET = 'b'.repeat(48);
    expect(() => assertSecureConfig()).not.toThrow();
    expect(getCookieSecret()).toBe('b'.repeat(48));
  });

  it('does not throw under the test runner', () => {
    process.env.NODE_ENV = 'test';
    delete process.env.CAPY_MASTER_KEY;
    expect(() => assertSecureConfig()).not.toThrow();
    expect(getMasterKey().length).toBe(32);
  });
});

describe('CORS policy', () => {
  afterEach(restore);

  it('/v1 is open to any origin without credentials', async () => {
    const res = await app.request('/v1/models', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' } });
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it('admin routes do not reflect foreign origins', async () => {
    delete process.env.CAPY_CORS_ORIGINS;
    const res = await app.request('/api/admin/pools', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' } });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('admin routes allow origins from CAPY_CORS_ORIGINS with credentials', async () => {
    process.env.CAPY_CORS_ORIGINS = 'https://dash.example.com, http://localhost:5173';
    const res = await app.request('/api/admin/pools', { method: 'OPTIONS', headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'GET' } });
    expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
  });
});
