import { getSystemSetting, setSystemSetting } from '../db';
import { APP_VERSION } from '../version';

/**
 * Update notice: asks GitHub for the latest published CapyLLM release, at most once
 * every CHECK_INTERVAL_MS, and caches the answer in system_settings. The request
 * carries no data about this installation (generic User-Agent, no query string).
 * Disabled with CAPY_UPDATE_CHECK=false. Failures are recorded and otherwise ignored.
 */

export const RELEASES_API_URL = 'https://api.github.com/repos/bertigiacomo/capyllm/releases/latest';
const RELEASES_PAGE_PREFIX = 'https://github.com/bertigiacomo/capyllm/releases/';
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 5000;
const SETTING_KEY = 'update_check';

interface CachedCheck {
  latest_version: string | null;
  release_url: string | null;
  published_at: string | null;
  checked_at: number;
  error: string | null;
}

export interface UpdateStatus {
  enabled: boolean;
  current_version: string;
  latest_version: string | null;
  update_available: boolean;
  release_url: string | null;
  published_at: string | null;
  checked_at: number | null;
  error: string | null;
}

export function isUpdateCheckEnabled(): boolean {
  const v = (process.env.CAPY_UPDATE_CHECK || '').trim().toLowerCase();
  return !['false', '0', 'no', 'off'].includes(v);
}

function parseVersion(v: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Positive when a is newer than b, negative when older, 0 when equal or not comparable. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  }
  return 0;
}

function readCache(): CachedCheck | null {
  const raw = getSystemSetting(SETTING_KEY, '');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.checked_at === 'number' ? (parsed as CachedCheck) : null;
  } catch {
    return null;
  }
}

function toStatus(cache: CachedCheck | null): UpdateStatus {
  const latest = cache?.latest_version ?? null;
  return {
    enabled: isUpdateCheckEnabled(),
    current_version: APP_VERSION,
    latest_version: latest,
    update_available: !!latest && compareVersions(latest, APP_VERSION) > 0,
    release_url: cache?.release_url ?? null,
    published_at: cache?.published_at ?? null,
    checked_at: cache?.checked_at ?? null,
    error: cache?.error ?? null,
  };
}

/** Last known update status, from the cache only (never calls GitHub). */
export function getUpdateStatus(): UpdateStatus {
  return toStatus(isUpdateCheckEnabled() ? readCache() : null);
}

/**
 * Refresh the cached release information when it is older than CHECK_INTERVAL_MS
 * (or always with force). Never throws.
 */
export async function checkForUpdate(
  opts: { fetchImpl?: typeof fetch; now?: number; force?: boolean } = {}
): Promise<UpdateStatus> {
  if (!isUpdateCheckEnabled()) return toStatus(null);
  const now = opts.now ?? Date.now();
  const previous = readCache();
  if (!opts.force && previous && now - previous.checked_at < CHECK_INTERVAL_MS) {
    return toStatus(previous);
  }

  // On failure the last good answer is kept, so a network outage does not hide a known update.
  const next: CachedCheck = {
    latest_version: previous?.latest_version ?? null,
    release_url: previous?.release_url ?? null,
    published_at: previous?.published_at ?? null,
    checked_at: now,
    error: null,
  };

  try {
    const res = await (opts.fetchImpl || fetch)(RELEASES_API_URL, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'CapyLLM' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 404) {
      // No release published yet.
      next.latest_version = null;
      next.release_url = null;
      next.published_at = null;
    } else if (!res.ok) {
      next.error = `GitHub answered HTTP ${res.status}`;
    } else {
      const body: any = await res.json();
      const tag = typeof body?.tag_name === 'string' ? body.tag_name : '';
      const url = typeof body?.html_url === 'string' ? body.html_url : '';
      if (!parseVersion(tag) || !url.toLowerCase().startsWith(RELEASES_PAGE_PREFIX)) {
        next.error = 'Unexpected release data from GitHub';
      } else {
        next.latest_version = tag.replace(/^v/, '');
        next.release_url = url;
        next.published_at = typeof body.published_at === 'string' ? body.published_at : null;
      }
    }
  } catch (err) {
    next.error = err instanceof Error ? err.message : String(err);
  }

  try {
    setSystemSetting(SETTING_KEY, JSON.stringify(next));
  } catch {
    // The cache is a convenience; a failed write only means the next check runs sooner.
  }
  return toStatus(next);
}

/**
 * Check shortly after startup and then every hour; checkForUpdate() itself limits the
 * calls to GitHub to one per CHECK_INTERVAL_MS. Not used under the test runner.
 */
export function startUpdateChecker(): void {
  if (!isUpdateCheckEnabled()) return;
  const run = () => {
    checkForUpdate().catch(() => {});
  };
  const first = setTimeout(run, 10_000);
  (first as any).unref?.();
  const timer = setInterval(run, 60 * 60 * 1000);
  (timer as any).unref?.();
}
