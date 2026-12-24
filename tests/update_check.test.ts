import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { initDatabase, closeDatabase } from '../src/db';
import {
  CHECK_INTERVAL_MS,
  RELEASES_API_URL,
  checkForUpdate,
  compareVersions,
  getUpdateStatus,
} from '../src/services/update_check';
import { APP_VERSION } from '../src/version';
import { loadMigrations } from '../src/db/migrate';
import pkg from '../package.json';
import { app } from '../src/index';
import { createTestSessionCookie } from '../src/auth/session';

const RELEASE_URL = 'https://github.com/bertigiacomo/capyllm/releases/tag/';

function bump(v: string): string {
  const [maj, min] = v.split('.').map(Number);
  return `${maj}.${min! + 1}.0`;
}

/** A fake fetch that records its calls and returns the given response (or throws it). */
function fakeFetch(response: Response | Error) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const impl = (async (url: any, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (response instanceof Error) throw response;
    return response.clone();
  }) as unknown as typeof fetch;
  return { impl, calls };
}

function release(tag: string, url = `${RELEASE_URL}${tag}`): Response {
  return Response.json({ tag_name: tag, html_url: url, published_at: '2026-11-20T10:00:00Z', body: 'notes' });
}

describe('update check', () => {
  beforeEach(() => {
    delete process.env.CAPY_UPDATE_CHECK;
    initDatabase(':memory:');
  });

  afterEach(() => {
    delete process.env.CAPY_UPDATE_CHECK;
    closeDatabase();
  });

  it('reads the version from package.json', () => {
    expect(APP_VERSION).toBe(pkg.version);
  });

  it('compares semantic versions numerically', () => {
    expect(compareVersions('1.10.0', '1.9.3')).toBeGreaterThan(0);
    expect(compareVersions('v1.1.0', '1.1.0')).toBe(0);
    expect(compareVersions('1.0.0', '1.0.1')).toBeLessThan(0);
    expect(compareVersions('nightly', '1.0.0')).toBe(0);
  });

  it('reports a newer release and sends nothing but the request', async () => {
    const newer = bump(APP_VERSION);
    const { impl, calls } = fakeFetch(release(`v${newer}`));
    const status = await checkForUpdate({ fetchImpl: impl, now: 1000 });
    expect(status).toMatchObject({
      enabled: true,
      current_version: APP_VERSION,
      latest_version: newer,
      update_available: true,
      release_url: `${RELEASE_URL}v${newer}`,
      checked_at: 1000,
      error: null,
    });
    expect(calls.length).toBe(1);
    expect(calls[0]!.url).toBe(RELEASES_API_URL);
    expect(calls[0]!.init?.method ?? 'GET').toBe('GET');
    expect(calls[0]!.init?.body).toBeUndefined();
    expect((calls[0]!.init?.headers as Record<string, string>)['User-Agent']).toBe('CapyLLM');
    // The API endpoint serves the cached result.
    expect(getUpdateStatus().latest_version).toBe(newer);
  });

  it('reports no update when the latest release is the running version', async () => {
    const { impl } = fakeFetch(release(`v${APP_VERSION}`));
    const status = await checkForUpdate({ fetchImpl: impl, now: 1000 });
    expect(status.latest_version).toBe(APP_VERSION);
    expect(status.update_available).toBe(false);
  });

  it('treats a repository without releases as no information', async () => {
    const { impl } = fakeFetch(new Response('{"message":"Not Found"}', { status: 404 }));
    const status = await checkForUpdate({ fetchImpl: impl, now: 1000 });
    expect(status).toMatchObject({ latest_version: null, update_available: false, checked_at: 1000, error: null });
  });

  it('ignores invalid release data and keeps the last good answer', async () => {
    const newer = bump(APP_VERSION);
    await checkForUpdate({ fetchImpl: fakeFetch(release(`v${newer}`)).impl, now: 1000 });

    const badTag = await checkForUpdate({ fetchImpl: fakeFetch(release('latest-build')).impl, force: true, now: 2000 });
    expect(badTag.error).toBe('Unexpected release data from GitHub');
    expect(badTag.latest_version).toBe(newer);

    const foreignUrl = await checkForUpdate({
      fetchImpl: fakeFetch(release('v9.9.9', 'https://example.com/evil')).impl, force: true, now: 3000,
    });
    expect(foreignUrl.latest_version).toBe(newer);
    expect(foreignUrl.release_url).toBe(`${RELEASE_URL}v${newer}`);

    const notJson = await checkForUpdate({ fetchImpl: fakeFetch(new Response('<html>', { status: 200 })).impl, force: true, now: 4000 });
    expect(notJson.error).toBeTruthy();
    expect(notJson.latest_version).toBe(newer);
  });

  it('accepts the release URL whatever the case of owner and repository', async () => {
    const newer = bump(APP_VERSION);
    const url = `https://github.com/BertiGiacomo/CapyLLM/releases/tag/v${newer}`;
    const status = await checkForUpdate({ fetchImpl: fakeFetch(release(`v${newer}`, url)).impl, now: 1000 });
    expect(status).toMatchObject({ latest_version: newer, release_url: url, error: null });
  });

  it('survives a network failure', async () => {
    const status = await checkForUpdate({ fetchImpl: fakeFetch(new TypeError('Unable to connect')).impl, now: 1000 });
    expect(status).toMatchObject({ latest_version: null, update_available: false, checked_at: 1000, error: 'Unable to connect' });
    const rateLimited = await checkForUpdate({ fetchImpl: fakeFetch(new Response('', { status: 403 })).impl, force: true, now: 2000 });
    expect(rateLimited.error).toBe('GitHub answered HTTP 403');
  });

  it('asks GitHub at most once per interval', async () => {
    const first = fakeFetch(release(`v${APP_VERSION}`));
    await checkForUpdate({ fetchImpl: first.impl, now: 1000 });
    const second = fakeFetch(release(`v${bump(APP_VERSION)}`));
    const cached = await checkForUpdate({ fetchImpl: second.impl, now: 1000 + CHECK_INTERVAL_MS - 1 });
    expect(second.calls.length).toBe(0);
    expect(cached.update_available).toBe(false);
    const refreshed = await checkForUpdate({ fetchImpl: second.impl, now: 1000 + CHECK_INTERVAL_MS });
    expect(second.calls.length).toBe(1);
    expect(refreshed.update_available).toBe(true);
  });

  it('does nothing when CAPY_UPDATE_CHECK=false', async () => {
    process.env.CAPY_UPDATE_CHECK = 'false';
    const { impl, calls } = fakeFetch(release(`v${bump(APP_VERSION)}`));
    const status = await checkForUpdate({ fetchImpl: impl, now: 1000 });
    expect(calls.length).toBe(0);
    expect(status).toMatchObject({ enabled: false, latest_version: null, update_available: false, checked_at: null });
    expect(getUpdateStatus().enabled).toBe(false);
  });

  it('exposes the version and the cached status through the API', async () => {
    const health: any = await (await app.request('/health')).json();
    expect(health.version).toBe(APP_VERSION);

    const cookie = await createTestSessionCookie({ userId: 'u1', email: 'a@b.c', role: 'admin', createdAt: Date.now() });
    const info: any = await (await app.request('/api/admin/system/info', { headers: { Cookie: cookie } })).json();
    expect(info.version).toBe(APP_VERSION);
    expect(info.schema_version).toBe(loadMigrations().length - 1);

    expect((await app.request('/api/admin/system/update')).status).toBe(401);
    const newer = bump(APP_VERSION);
    await checkForUpdate({ fetchImpl: fakeFetch(release(`v${newer}`)).impl, now: 1000 });
    const update: any = await (await app.request('/api/admin/system/update', { headers: { Cookie: cookie } })).json();
    expect(update).toMatchObject({ current_version: APP_VERSION, latest_version: newer, update_available: true, checked_at: 1000 });
  });
});
