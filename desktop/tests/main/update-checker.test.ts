import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_UPDATE_API_URL,
  UPDATE_CACHE_TTL_MS,
  UpdateChecker,
  compareVersions,
  isNewerVersion,
  normalizeVersionTag,
  parseSemVer,
  sanitizeUpdateUrl,
  type UpdateFetch
} from '../../src/main/update-checker';

const REPO_RELEASE_URL =
  'https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.1.0';
const REPO_ASSET_URL =
  'https://github.com/MomoDaviluke/LinkSwift/releases/download/v2.1.0/LinkSwift-2.1.0-win.exe';

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    headers: { get: () => null }
  };
}

function makeReleasePayload(overrides: Record<string, unknown> = {}) {
  return {
    tag_name: 'v2.1.0',
    name: 'LinkSwift Desktop v2.1.0',
    body: '## 本次更新\n- 新增原生文件夹递归下载\n- 修复若干问题\n',
    html_url: REPO_RELEASE_URL,
    published_at: '2026-02-01T08:00:00Z',
    assets: [
      {
        name: 'LinkSwift-2.1.0-win.exe',
        browser_download_url: REPO_ASSET_URL
      }
    ],
    ...overrides
  };
}

function makeFakeFetch(
  handler: (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => unknown
): { fetchImpl: UpdateFetch; calls: Array<{ url: string; headers?: Record<string, string> }> } {
  const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
  const fetchImpl: UpdateFetch = async (url, init) => {
    calls.push({ url, headers: init?.headers });
    const result = await handler(url, init);
    return result as Awaited<ReturnType<UpdateFetch>>;
  };
  return { fetchImpl, calls };
}

describe('update checker version comparison', () => {
  it('parses strict semantic versions with optional v prefix and prerelease tags', () => {
    expect(parseSemVer('v2.0.0')).toEqual({ major: 2, minor: 0, patch: 0, prerelease: [] });
    expect(parseSemVer('2.0.0-r2')).toEqual({
      major: 2,
      minor: 0,
      patch: 0,
      prerelease: ['r2']
    });
    expect(parseSemVer('2.0.0-rc.1')).toEqual({
      major: 2,
      minor: 0,
      patch: 0,
      prerelease: ['rc', '1']
    });
    expect(parseSemVer('2.0')).toBeNull();
    expect(parseSemVer('v2.0.0.0')).toBeNull();
    expect(parseSemVer('not-a-version')).toBeNull();
    expect(parseSemVer('')).toBeNull();
    expect(parseSemVer('02.0.0')).toBeNull();
  });

  it('normalizes accepted version tags', () => {
    expect(normalizeVersionTag('v2.0.0')).toBe('2.0.0');
    expect(normalizeVersionTag('2.0.0-r2')).toBe('2.0.0-r2');
    expect(normalizeVersionTag('garbage')).toBeNull();
  });

  it('compares versions with strict SemVer precedence rules', () => {
    expect(compareVersions('v2.0.0', '2.0.0')).toBe(0);
    expect(compareVersions('2.1.0', '2.0.0')).toBe(1);
    expect(compareVersions('2.0.0', '2.1.0')).toBe(-1);
    // A release outranks any prerelease of the same core version.
    expect(compareVersions('2.0.0', '2.0.0-r2')).toBe(1);
    expect(compareVersions('2.0.0-r2', '2.0.0')).toBe(-1);
    expect(compareVersions('v2.0.0-r2', '2.0.0-r2')).toBe(0);
    expect(compareVersions('2.0.1', '2.0.0-r2')).toBe(1);
    // Pre-release identifiers: numeric compare numerically, alphanumeric lexically (ASCII),
    // and numeric identifiers always have lower precedence than alphanumeric ones.
    expect(compareVersions('2.0.0-2', '2.0.0-10')).toBe(-1);
    expect(compareVersions('2.0.0-1', '2.0.0-alpha')).toBe(-1);
    expect(compareVersions('2.0.0-alpha.1', '2.0.0-alpha')).toBe(1);
    expect(compareVersions('2.0.0-r2', '2.0.0-r10')).toBe(1);
    expect(compareVersions('2.0.0-r2', '2.0.0-rc.1')).toBe(-1);
    expect(compareVersions('2.0.0', 'invalid')).toBeNull();
    expect(isNewerVersion('v2.1.0', '2.0.0')).toBe(true);
    expect(isNewerVersion('2.0.0', '2.0.0')).toBe(false);
    expect(isNewerVersion('2.0.0-r2', '2.0.0')).toBe(false);
    expect(isNewerVersion('bad', '2.0.0')).toBe(false);
  });
});

describe('update release URL sanitization', () => {
  it('allows only https GitHub whitelist hosts', () => {
    expect(sanitizeUpdateUrl('https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.0.0')).toBe(
      'https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.0.0'
    );
    expect(sanitizeUpdateUrl('https://objects.githubusercontent.com/github-production-release/x.exe')).toBe(
      'https://objects.githubusercontent.com/github-production-release/x.exe'
    );
    expect(sanitizeUpdateUrl('https://release-assets.githubusercontent.com/x/y')).toBe(
      'https://release-assets.githubusercontent.com/x/y'
    );
  });

  it('blocks non-https, look-alike, credentialed, and non-whitelisted hosts', () => {
    expect(sanitizeUpdateUrl('http://github.com/MomoDaviluke/LinkSwift/releases')).toBeNull();
    expect(sanitizeUpdateUrl('https://evil.example.com/release')).toBeNull();
    expect(sanitizeUpdateUrl('https://github.com.evil.example/release')).toBeNull();
    expect(sanitizeUpdateUrl('https://raw.githubusercontent.com/MomoDaviluke/LinkSwift/main/x')).toBeNull();
    expect(sanitizeUpdateUrl('https://api.github.com/repos/MomoDaviluke/LinkSwift/releases/latest')).toBeNull();
    expect(sanitizeUpdateUrl('https://user:pass@github.com/x')).toBeNull();
    expect(sanitizeUpdateUrl('https://github.com:8443/MomoDaviluke/LinkSwift/releases')).toBeNull();
    expect(sanitizeUpdateUrl('https://objects.githubusercontent.com:9000/asset.exe')).toBeNull();
    expect(sanitizeUpdateUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeUpdateUrl('file:///C:/Windows/System32/calc.exe')).toBeNull();
    expect(sanitizeUpdateUrl('')).toBeNull();
    expect(sanitizeUpdateUrl(null)).toBeNull();
    expect(sanitizeUpdateUrl('https://github.com/line\nbreak')).toBeNull();
    // The default https port is normalized away and remains valid.
    expect(
      sanitizeUpdateUrl('https://github.com:443/MomoDaviluke/LinkSwift/releases/tag/v2.0.0')
    ).toBe('https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.0.0');
  });
});

describe('update checker', () => {
  it('reports an available update with sanitized metadata and no hardcoded token', async () => {
    const { fetchImpl, calls } = makeFakeFetch(() => jsonResponse(makeReleasePayload()));
    const checker = new UpdateChecker({ currentVersion: '2.0.0', fetchImpl });

    const result = await checker.check();

    expect(result.status).toBe('update-available');
    expect(result.currentVersion).toBe('2.0.0');
    expect(result.latestVersion).toBe('2.1.0');
    expect(result.releaseName).toBe('LinkSwift Desktop v2.1.0');
    expect(result.releaseUrl).toBe(REPO_RELEASE_URL);
    expect(result.downloadUrl).toBe(REPO_ASSET_URL);
    expect(result.publishedAt).toBe('2026-02-01T08:00:00Z');
    expect(result.releaseNotes).toContain('原生文件夹递归下载');
    expect(result.fromCache).toBe(false);
    expect(result.message).toContain('2.1.0');
    expect(result.checkedAt).toBeGreaterThan(0);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(DEFAULT_UPDATE_API_URL);
    const headers = calls[0].headers ?? {};
    expect(Object.keys(headers).some((key) => key.toLowerCase() === 'authorization')).toBe(false);
    expect(headers.Accept).toContain('github');
  });

  it('reports up-to-date when the latest tag equals the current version', async () => {
    const { fetchImpl } = makeFakeFetch(() =>
      jsonResponse(makeReleasePayload({ tag_name: 'v2.0.0', html_url: 'https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.0.0' }))
    );
    const checker = new UpdateChecker({ currentVersion: '2.0.0', fetchImpl });

    const result = await checker.check();

    expect(result.status).toBe('up-to-date');
    expect(result.latestVersion).toBe('2.0.0');
    expect(result.message).toContain('最新');
  });

  it('treats prerelease tags as older than the matching stable release', async () => {
    const newerStable = makeFakeFetch(() =>
      jsonResponse(makeReleasePayload({ tag_name: '2.0.0' }))
    );
    const fromPrerelease = await new UpdateChecker({
      currentVersion: '2.0.0-r2',
      fetchImpl: newerStable.fetchImpl
    }).check();
    expect(fromPrerelease.status).toBe('update-available');

    const olderPrerelease = makeFakeFetch(() =>
      jsonResponse(makeReleasePayload({ tag_name: '2.0.0-r2' }))
    );
    const fromStable = await new UpdateChecker({
      currentVersion: '2.0.0',
      fetchImpl: olderPrerelease.fetchImpl
    }).check();
    expect(fromStable.status).toBe('up-to-date');
  });

  it('handles HTTP 404 (no release published yet) without throwing', async () => {
    const { fetchImpl } = makeFakeFetch(() => jsonResponse({ message: 'Not Found' }, 404));
    const checker = new UpdateChecker({ currentVersion: '2.0.0', fetchImpl });

    const result = await checker.check();

    expect(result.status).toBe('no-release');
    expect(result.latestVersion).toBeUndefined();
    expect(result.message).toContain('尚未发布');
  });

  it('handles HTTP 403 rate limiting without throwing', async () => {
    const { fetchImpl } = makeFakeFetch(() =>
      jsonResponse({ message: 'API rate limit exceeded' }, 403)
    );
    const checker = new UpdateChecker({ currentVersion: '2.0.0', fetchImpl });

    const result = await checker.check();

    expect(result.status).toBe('rate-limited');
    expect(result.message).toContain('403');
  });

  it('handles network failures and unexpected HTTP errors without throwing', async () => {
    const offline = new UpdateChecker({
      currentVersion: '2.0.0',
      fetchImpl: async () => {
        throw new Error('getaddrinfo ENOTFOUND api.github.com');
      }
    });
    const offlineResult = await offline.check();
    expect(offlineResult.status).toBe('error');
    expect(offlineResult.message).toContain('网络');

    const serverError = new UpdateChecker({
      currentVersion: '2.0.0',
      fetchImpl: async () => jsonResponse({ message: 'boom' }, 502)
    });
    const errorResult = await serverError.check();
    expect(errorResult.status).toBe('error');
    expect(errorResult.message).toContain('502');
  });

  it('returns a sanitized error result for malformed release payloads', async () => {
    const badJson = new UpdateChecker({
      currentVersion: '2.0.0',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token');
        }
      })
    });
    expect((await badJson.check()).status).toBe('error');

    const missingTag = new UpdateChecker({
      currentVersion: '2.0.0',
      fetchImpl: async () => jsonResponse({ name: 'no tag' })
    });
    expect((await missingTag.check()).status).toBe('error');
  });

  it('blocks non-whitelisted hosts in release metadata and drops unsafe asset links', async () => {
    const { fetchImpl } = makeFakeFetch(() =>
      jsonResponse(
        makeReleasePayload({
          html_url: 'https://evil.example.com/LinkSwift/releases/tag/v2.1.0',
          assets: [
            { name: 'malware.exe', browser_download_url: 'http://github.com/a.exe' },
            { name: 'phish.exe', browser_download_url: 'https://github.com.evil.example/a.exe' },
            {
              name: 'ok.exe',
              browser_download_url: 'https://release-assets.githubusercontent.com/asset/ok.exe'
            }
          ]
        })
      )
    );
    const checker = new UpdateChecker({ currentVersion: '2.0.0', fetchImpl });

    const result = await checker.check();

    expect(result.status).toBe('update-available');
    expect(result.releaseUrl).toBeUndefined();
    expect(result.downloadUrl).toBe('https://release-assets.githubusercontent.com/asset/ok.exe');
    expect(JSON.stringify(result)).not.toContain('evil.example');
  });

  it('omits both links when every provided URL fails the whitelist', async () => {
    const { fetchImpl } = makeFakeFetch(() =>
      jsonResponse(
        makeReleasePayload({
          html_url: 'https://evil.example.com/release',
          assets: [{ name: 'x.exe', browser_download_url: 'https://evil.example.com/x.exe' }]
        })
      )
    );
    const result = await new UpdateChecker({ currentVersion: '2.0.0', fetchImpl }).check();
    expect(result.releaseUrl).toBeUndefined();
    expect(result.downloadUrl).toBeUndefined();
  });

  it('caches results for 10 minutes and refetches after expiry or forceRefresh', async () => {
    let clock = 1_000_000;
    let releaseTag = 'v2.1.0';
    const { fetchImpl, calls } = makeFakeFetch(() =>
      jsonResponse(makeReleasePayload({ tag_name: releaseTag }))
    );
    const checker = new UpdateChecker({
      currentVersion: '2.0.0',
      fetchImpl,
      now: () => clock
    });

    expect(UPDATE_CACHE_TTL_MS).toBe(10 * 60 * 1000);

    const first = await checker.check();
    expect(first.fromCache).toBe(false);
    expect(calls).toHaveLength(1);

    clock += 60_000;
    const second = await checker.check();
    expect(second.fromCache).toBe(true);
    expect(second.latestVersion).toBe('2.1.0');
    expect(calls).toHaveLength(1);

    // forceRefresh bypasses the cache and stores the fresh result.
    releaseTag = 'v2.2.0';
    const forced = await checker.check({ forceRefresh: true });
    expect(forced.fromCache).toBe(false);
    expect(forced.latestVersion).toBe('2.2.0');
    expect(calls).toHaveLength(2);

    // Cache expiry after 10 minutes triggers a fresh request.
    clock += UPDATE_CACHE_TTL_MS + 1;
    const expired = await checker.check();
    expect(expired.fromCache).toBe(false);
    expect(calls).toHaveLength(3);

    checker.invalidateCache();
    const invalidated = await checker.check();
    expect(invalidated.fromCache).toBe(false);
    expect(calls).toHaveLength(4);
  });

  it('does not cache network failures so a retry can succeed once online', async () => {
    let online = false;
    const { fetchImpl, calls } = makeFakeFetch(() => {
      if (!online) throw new Error('offline');
      return jsonResponse(makeReleasePayload());
    });
    const checker = new UpdateChecker({ currentVersion: '2.0.0', fetchImpl });

    expect((await checker.check()).status).toBe('error');
    online = true;
    const second = await checker.check();
    expect(second.status).toBe('update-available');
    expect(second.fromCache).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it('supports injecting a custom apiUrl for offline testing', async () => {
    const { fetchImpl, calls } = makeFakeFetch(() => jsonResponse(makeReleasePayload()));
    const checker = new UpdateChecker({
      currentVersion: '2.0.0',
      fetchImpl,
      apiUrl: 'https://updates.test.local/releases/latest'
    });

    await checker.check();
    expect(calls[0].url).toBe('https://updates.test.local/releases/latest');
  });

  it('truncates overly long release notes into a bounded summary', async () => {
    const longBody = `${'更新说明 '.repeat(600)}\n${'x'.repeat(5000)}`;
    const { fetchImpl } = makeFakeFetch(() =>
      jsonResponse(makeReleasePayload({ body: longBody }))
    );
    const result = await new UpdateChecker({ currentVersion: '2.0.0', fetchImpl }).check();
    expect(result.releaseNotes).toBeDefined();
    expect(result.releaseNotes!.length).toBeLessThanOrEqual(1300);
  });

  it('strips every control character from release names', async () => {
    const { fetchImpl } = makeFakeFetch(() =>
      jsonResponse(
        makeReleasePayload({ name: 'Link\u0000Swift\u0007Desktop\u001fNext' })
      )
    );
    const result = await new UpdateChecker({ currentVersion: '2.0.0', fetchImpl }).check();
    expect(result.releaseName).toBe('Link Swift Desktop Next');
    expect(result.releaseName).not.toMatch(/[\x00-\x1f\x7f]/);
  });

  it('applies the same timeout and abort signal while reading the response body', async () => {
    let bodyRequested = false;
    let bodyAborted = false;
    const checker = new UpdateChecker({
      currentVersion: '2.0.0',
      timeoutMs: 25,
      fetchImpl: async (_url, init) => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: () => {
          bodyRequested = true;
          return new Promise<unknown>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              bodyAborted = true;
              reject(new Error('body aborted'));
            });
          });
        }
      })
    });
    const result = await checker.check();
    expect(bodyRequested).toBe(true);
    expect(bodyAborted).toBe(true);
    expect(result.status).toBe('error');
    expect(result.message).toContain('超时');
  });

  it('surfaces timeouts as a friendly error without rejecting', async () => {
    const hangingFetch: UpdateFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const checker = new UpdateChecker({
      currentVersion: '2.0.0',
      fetchImpl: hangingFetch,
      timeoutMs: 25
    });
    const result = await checker.check();
    expect(result.status).toBe('error');
  });
});
