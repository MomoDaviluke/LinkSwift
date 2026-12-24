import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TcloudDriver,
  computeTcloudSignature,
  type TcloudFetch,
  type TcloudFetchResponse
} from '../../src/main/drivers/tcloud-driver';
import type { NativeFileEntry } from '../../src/shared/types';

function jsonResponse(
  body: unknown,
  status = 200,
  extra?: Pick<TcloudFetchResponse, 'url' | 'headers'>
): TcloudFetchResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(body),
    ...extra
  };
}

function makeFileEntry(overrides: Partial<NativeFileEntry> = {}): NativeFileEntry {
  return {
    id: '987654321',
    name: 'doc.pdf',
    path: '/doc.pdf',
    isDir: false,
    sizeBytes: 2048,
    updatedAt: 1700000000000,
    parentId: '-11',
    panId: 'tcloud',
    driverId: 'tcloud',
    ...overrides
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('computeTcloudSignature', () => {
  it('computes MD5 over lexicographically sorted key=value pairs joined with &', () => {
    const params = {
      Timestamp: '1700000000000',
      fileId: '12345',
      AccessToken: 'tok_abc'
    };
    const expected = createHash('md5')
      .update('AccessToken=tok_abc&Timestamp=1700000000000&fileId=12345', 'utf8')
      .digest('hex');
    expect(computeTcloudSignature(params)).toBe(expected);
  });
});

describe('TcloudDriver', () => {
  it('exposes metadata, reports auth status, and rejects when unauthenticated', async () => {
    let hasCookies = false;
    const driver = new TcloudDriver({
      getCookieHeader: vi.fn(async () => ''),
      hasAuthCookies: vi.fn(async () => hasCookies),
      fetchImpl: vi.fn() as unknown as TcloudFetch
    });

    expect(driver.id).toBe('tcloud');
    expect(driver.panId).toBe('tcloud');
    expect(driver.name).toBe('天翼云盘');
    expect(driver.capabilities).toEqual({
      browse: true,
      search: true,
      directDownload: true,
      shareResolve: false,
      authKind: 'cookie'
    });

    expect(await driver.getAuthStatus()).toMatchObject({ authenticated: false, mode: 'native' });
    await expect(driver.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });

    hasCookies = true;
    expect(await driver.getAuthStatus()).toMatchObject({ authenticated: true, mode: 'native' });
  });

  it('exchanges accessToken from ssoH5 response.url, Location header, and JSON fallback', async () => {
    // 1. From response.url
    const save1 = vi.fn(async () => {});
    const fetch1 = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        url: 'https://cloud.189.cn/web/main/?accessToken=tok_from_url_1&other=1',
        json: vi.fn().mockRejectedValue(new Error('not json'))
      })
      .mockResolvedValueOnce(jsonResponse({ res_code: 0, fileListAO: { count: 0, folderList: [], fileList: [] } }));

    const d1 = new TcloudDriver({
      getCookieHeader: async () => 'COOKIE_LOGIN_USER=abc',
      hasAuthCookies: async () => true,
      saveCachedToken: save1,
      fetchImpl: fetch1
    });
    await d1.listDir();
    expect(save1).toHaveBeenCalledWith('tok_from_url_1');
    expect(fetch1.mock.calls[0][0]).toBe('https://api.cloud.189.cn/open/oauth2/ssoH5.action');
    expect(fetch1.mock.calls[0][1]?.headers).toMatchObject({ Cookie: 'COOKIE_LOGIN_USER=abc' });

    // 2. From Location header
    const save2 = vi.fn(async () => {});
    const fetch2 = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'location'
              ? 'https://cloud.189.cn/cb?accessToken=tok_from_loc_2'
              : null
        },
        json: vi.fn().mockRejectedValue(new Error('no body'))
      })
      .mockResolvedValueOnce(jsonResponse({ res_code: 0, fileListAO: { count: 0, folderList: [], fileList: [] } }));

    const d2 = new TcloudDriver({
      getCookieHeader: async () => 'COOKIE_LOGIN_USER=abc',
      hasAuthCookies: async () => true,
      saveCachedToken: save2,
      fetchImpl: fetch2
    });
    await d2.listDir();
    expect(save2).toHaveBeenCalledWith('tok_from_loc_2');

    // 3. From JSON body fallback
    const save3 = vi.fn(async () => {});
    const fetch3 = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ accessToken: 'tok_from_json_3' }))
      .mockResolvedValueOnce(jsonResponse({ res_code: 0, fileListAO: { count: 0, folderList: [], fileList: [] } }));

    const d3 = new TcloudDriver({
      getCookieHeader: async () => 'COOKIE_LOGIN_USER=abc',
      hasAuthCookies: async () => true,
      saveCachedToken: save3,
      fetchImpl: fetch3
    });
    await d3.listDir();
    expect(save3).toHaveBeenCalledWith('tok_from_json_3');
  });

  it('lists and searches files with valid signatures and count-based pagination', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          res_code: 0,
          fileListAO: {
            count: 250,
            folderList: [
              { id: 10, name: 'Photos', parentId: -11, lastOpTime: '2025-01-01 08:00:00' }
            ],
            fileList: [
              {
                id: 20,
                name: 'report.xlsx',
                size: 5555,
                parentId: -11,
                lastOpTime: '2025-01-02 09:30:00'
              }
            ]
          }
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          res_code: 0,
          fileListAO: {
            count: 1,
            folderList: [],
            fileList: [{ id: 30, name: 'match.txt', size: 10, parentId: 10 }]
          }
        })
      );

    const driver = new TcloudDriver({
      getCookieHeader: async () => 'COOKIE_LOGIN_USER=abc',
      hasAuthCookies: async () => true,
      getCachedToken: () => 'cached_tok_1',
      fetchImpl
    });

    await expect(driver.listDir({ dirId: '../bad' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });

    const listRes = await driver.listDir({ page: 1, pageSize: 100, orderBy: 'size', orderDir: 'desc' });
    const listUrl = new URL(fetchImpl.mock.calls[0][0] as string);
    expect(`${listUrl.origin}${listUrl.pathname}`).toBe(
      'https://api.cloud.189.cn/open/file/listFiles.action'
    );
    expect(listUrl.searchParams.get('folderId')).toBe('-11');
    expect(listUrl.searchParams.get('orderBy')).toBe('filesize');
    expect(listUrl.searchParams.get('descending')).toBe('true');
    expect(listUrl.searchParams.get('mediaType')).toBe('0');
    expect(listUrl.searchParams.get('iconOption')).toBe('5');

    const listHeaders = fetchImpl.mock.calls[0][1]?.headers as Record<string, string>;
    expect(listHeaders['Sign-Type']).toBe('1');
    expect(listHeaders.Accesstoken).toBe('cached_tok_1');
    expect(listHeaders.Signature).toBe(
      computeTcloudSignature({
        AccessToken: 'cached_tok_1',
        Timestamp: listHeaders.Timestamp,
        folderId: '-11',
        pageNum: '1',
        pageSize: '100',
        orderBy: 'filesize',
        descending: 'true',
        mediaType: '0',
        iconOption: '5'
      })
    );

    expect(listRes.hasMore).toBe(true);
    expect(listRes.nextPage).toBe(2);
    expect(listRes.items.map((i) => ({ name: i.name, isDir: i.isDir }))).toEqual([
      { name: 'Photos', isDir: true },
      { name: 'report.xlsx', isDir: false }
    ]);

    const searchRes = await driver.listDir({ query: 'match', page: 1, pageSize: 50 });
    const searchUrl = new URL(fetchImpl.mock.calls[1][0] as string);
    expect(`${searchUrl.origin}${searchUrl.pathname}`).toBe(
      'https://api.cloud.189.cn/open/file/searchFiles.action'
    );
    expect(searchUrl.searchParams.get('folderId')).toBe('-11');
    expect(searchUrl.searchParams.get('filename')).toBe('match');
    expect(searchUrl.searchParams.get('recursive')).toBe('1');
    expect(searchUrl.searchParams.get('iconOption')).toBe('5');
    expect(searchRes.hasMore).toBe(false);
    expect(searchRes.nextPage).toBeUndefined();
    expect(searchRes.items).toHaveLength(1);
  });

  it('clears cached token and retries ONCE on InvalidSessionKey, then fails if still expired', async () => {
    let cached: string | null = 'stale_tok';
    const clearCachedToken = vi.fn(async () => {
      cached = null;
    });
    const saveCachedToken = vi.fn(async (tok: string) => {
      cached = tok;
    });

    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ errorcode: 'InvalidSessionKey' }))
      .mockResolvedValueOnce(
        jsonResponse({}, 200, { url: 'https://cloud.189.cn/?accessToken=fresh_tok' })
      )
      .mockResolvedValueOnce(
        jsonResponse({ res_code: 0, fileListAO: { count: 0, folderList: [], fileList: [] } })
      );

    const driver = new TcloudDriver({
      getCookieHeader: async () => 'COOKIE=1',
      hasAuthCookies: async () => true,
      getCachedToken: () => cached,
      saveCachedToken,
      clearCachedToken,
      fetchImpl
    });

    const res = await driver.listDir();
    expect(res.items).toEqual([]);
    expect(clearCachedToken).toHaveBeenCalledTimes(1);
    expect(saveCachedToken).toHaveBeenCalledWith('fresh_tok');
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    // Now test persistent InvalidSessionKey only retries once
    const fetchPersistent = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ errorcode: 'InvalidSessionKey' }))
      .mockResolvedValueOnce(
        jsonResponse({}, 200, { url: 'https://cloud.189.cn/?accessToken=fresh_tok_2' })
      )
      .mockResolvedValueOnce(jsonResponse({ errorcode: 'InvalidSessionKey' }, 401));

    const driver2 = new TcloudDriver({
      getCookieHeader: async () => 'COOKIE=1',
      hasAuthCookies: async () => true,
      getCachedToken: () => cached,
      saveCachedToken,
      clearCachedToken,
      fetchImpl: fetchPersistent
    });

    await expect(driver2.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(fetchPersistent).toHaveBeenCalledTimes(3);
  });

  it('resolves download link, validates CDN domain, and never forwards credentials', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          res_code: 0,
          fileDownloadUrl: 'https://download.ctyunxs.cn/file/987654321?sig=ok'
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          res_code: 0,
          fileDownloadUrl: 'https://evil.example.org/file'
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          res_code: 0,
          fileDownloadUrl: 'http://download.189.cn/file'
        })
      );

    const driver = new TcloudDriver({
      getCookieHeader: async () => 'COOKIE=secret',
      hasAuthCookies: async () => true,
      getCachedToken: () => 'tok_dl',
      fetchImpl
    });

    await expect(driver.getDownloadLink(makeFileEntry({ isDir: true }))).rejects.toMatchObject({
      code: 'UNSUPPORTED'
    });
    await expect(driver.getDownloadLink(makeFileEntry({ id: 'bad!' }))).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });

    const link = await driver.getDownloadLink(makeFileEntry());
    expect(link).toEqual({
      url: 'https://download.ctyunxs.cn/file/987654321?sig=ok',
      filename: 'doc.pdf',
      sizeBytes: 2048,
      headers: {},
      sourceRef: { panId: 'tcloud', fileId: '987654321', scope: 'drive' },
      panId: 'tcloud'
    });

    await expect(driver.getDownloadLink(makeFileEntry())).rejects.toMatchObject({
      code: 'INVALID_RESPONSE'
    });
    await expect(driver.getDownloadLink(makeFileEntry())).rejects.toMatchObject({
      code: 'INVALID_RESPONSE'
    });
  });

  it('enforces timeout across both fetch and hanging json() body parsing', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi
      .fn()
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => new Promise(() => {})
      });

    const driver = new TcloudDriver({
      getCookieHeader: async () => 'COOKIE=1',
      hasAuthCookies: async () => true,
      getCachedToken: () => 'tok_1',
      fetchImpl,
      timeoutMs: 100
    });

    const p1 = driver.listDir();
    const assert1 = expect(p1).rejects.toMatchObject({ code: 'NETWORK', retryable: true });
    await vi.advanceTimersByTimeAsync(150);
    await assert1;

    const p2 = driver.listDir();
    const assert2 = expect(p2).rejects.toMatchObject({ code: 'NETWORK', retryable: true });
    await vi.advanceTimersByTimeAsync(150);
    await assert2;
  });

  it('clears cached token and auth cookies on logout', async () => {
    const clearCachedToken = vi.fn(async () => {});
    const clearAuthCookies = vi.fn(async () => {});
    const driver = new TcloudDriver({
      getCookieHeader: async () => 'COOKIE=1',
      hasAuthCookies: async () => true,
      clearCachedToken,
      clearAuthCookies,
      fetchImpl: vi.fn() as unknown as TcloudFetch
    });

    expect(await driver.logout()).toBe(true);
    expect(clearCachedToken).toHaveBeenCalledTimes(1);
    expect(clearAuthCookies).toHaveBeenCalledTimes(1);
  });

  it('HIGH #3: follows trusted 302 hops manually, rejects xaccessToken substring, and blocks cross-origin redirects', async () => {
    // Multi-hop 302 carrying accessToken on the second trusted .189.cn hop
    const saveCachedToken = vi.fn(async () => {});
    const fetchHops = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'location'
              ? 'https://cloud.189.cn/sso/step2?xaccessToken=fake_prefix_match'
              : null
        },
        json: vi.fn().mockRejectedValue(new Error('no body'))
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'location'
              ? 'https://cloud.189.cn/web/main/?accessToken=real_hop_tok_99'
              : null
        },
        json: vi.fn().mockRejectedValue(new Error('no body'))
      })
      .mockResolvedValueOnce(
        jsonResponse({ res_code: 0, fileListAO: { count: 0, folderList: [], fileList: [] } })
      );

    const hopDriver = new TcloudDriver({
      getCookieHeader: async () => 'COOKIE_LOGIN_USER=abc',
      hasAuthCookies: async () => true,
      saveCachedToken,
      fetchImpl: fetchHops
    });

    await hopDriver.listDir();
    expect(fetchHops.mock.calls[0][1]?.redirect).toBe('manual');
    expect(fetchHops.mock.calls[1][0]).toBe(
      'https://cloud.189.cn/sso/step2?xaccessToken=fake_prefix_match'
    );
    expect(fetchHops.mock.calls[1][1]?.redirect).toBe('manual');
    expect(fetchHops.mock.calls[1][1]?.headers).toMatchObject({ Cookie: 'COOKIE_LOGIN_USER=abc' });
    expect(saveCachedToken).toHaveBeenCalledWith('real_hop_tok_99');

    // Reject xaccessToken-only false positive without a real accessToken param
    const fetchFalsePos = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      url: 'https://cloud.189.cn/web/main/?xaccessToken=should_not_match',
      json: vi.fn().mockRejectedValue(new Error('no json'))
    });
    const fpDriver = new TcloudDriver({
      getCookieHeader: async () => 'COOKIE_LOGIN_USER=abc',
      hasAuthCookies: async () => true,
      fetchImpl: fetchFalsePos
    });
    await expect(fpDriver.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });

    // Reject untrusted cross-origin redirect without following or forwarding cookies
    const fetchEvilRedirect = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 302,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'location'
            ? 'https://evil.example.com/steal?accessToken=stolen_tok'
            : null
      },
      json: vi.fn().mockRejectedValue(new Error('no body'))
    });
    const evilDriver = new TcloudDriver({
      getCookieHeader: async () => 'COOKIE_LOGIN_USER=secret',
      hasAuthCookies: async () => true,
      fetchImpl: fetchEvilRedirect
    });
    await expect(evilDriver.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(fetchEvilRedirect).toHaveBeenCalledTimes(1);
  });
});
