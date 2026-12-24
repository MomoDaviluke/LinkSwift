import { afterEach, describe, expect, it, vi } from 'vitest';
import { BaiduDriver } from '../../src/main/drivers/baidu-driver';
import { BaiduLinkError, type BaiduFetch } from '../../src/main/pan/baidu-link';

import type { GMStore } from '../../src/main/store/gm-store';

function createMemoryGmStore(initial: Record<string, unknown> = {}) {
  const map = new Map<string, unknown>(Object.entries(initial));
  const get = vi.fn((key: string) => map.get(key)) as unknown as GMStore['get'];
  return {
    get,
    delete: vi.fn((key: string) => map.delete(key)),
    map
  };
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(body)
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('BaiduDriver', () => {
  it('exposes oauth native capabilities and reflects auth status', async () => {
    const emptyStore = createMemoryGmStore();
    const driver = new BaiduDriver({
      gmStore: emptyStore,
      fetchImpl: vi.fn() as unknown as BaiduFetch
    });

    expect(driver.id).toBe('baidu');
    expect(driver.panId).toBe('baidu');
    expect(driver.capabilities).toEqual({
      browse: true,
      search: true,
      directDownload: true,
      shareResolve: false,
      authKind: 'oauth'
    });
    expect(await driver.getAuthStatus()).toMatchObject({ authenticated: false, mode: 'native' });
    await expect(driver.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });

    const authedStore = createMemoryGmStore({ baidu_access_token: 'tok-123' });
    const authedDriver = new BaiduDriver({
      gmStore: authedStore,
      fetchImpl: vi.fn() as unknown as BaiduFetch
    });
    expect(await authedDriver.getAuthStatus()).toMatchObject({
      authenticated: true,
      mode: 'native'
    });
  });

  it('lists directory entries with folders sorted first, breadcrumbs, and pagination', async () => {
    const gmStore = createMemoryGmStore({ baidu_access_token: 'secret-token-abc' });
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        errno: 0,
        list: [
          {
            fs_id: 1001,
            server_filename: 'movie.mp4',
            path: '/资料/电影/movie.mp4',
            isdir: 0,
            size: 2048,
            server_mtime: 1700000000
          },
          {
            fs_id: 1002,
            server_filename: '字幕',
            path: '/资料/电影/字幕',
            isdir: 1,
            size: 0,
            server_mtime: 1700000100
          }
        ]
      })
    );

    const driver = new BaiduDriver({ gmStore, fetchImpl });
    const result = await driver.listDir({
      path: '/资料/电影/',
      orderBy: 'size',
      orderDir: 'desc',
      page: 2,
      pageSize: 2
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const calledUrl = new URL(fetchImpl.mock.calls[0][0] as string);
    expect(calledUrl.origin + calledUrl.pathname).toBe('https://pan.baidu.com/rest/2.0/xpan/file');
    expect(calledUrl.searchParams.get('method')).toBe('list');
    expect(calledUrl.searchParams.get('dir')).toBe('/资料/电影');
    expect(calledUrl.searchParams.get('order')).toBe('size');
    expect(calledUrl.searchParams.get('desc')).toBe('1');
    expect(calledUrl.searchParams.get('start')).toBe('2');
    expect(calledUrl.searchParams.get('limit')).toBe('2');
    expect(calledUrl.searchParams.get('showempty')).toBe('1');
    expect(calledUrl.searchParams.get('access_token')).toBe('secret-token-abc');

    expect(result.driverId).toBe('baidu');
    expect(result.path).toBe('/资料/电影');
    expect(result.breadcrumbs).toEqual([
      { label: '全部文件', path: '/' },
      { label: '资料', path: '/资料' },
      { label: '电影', path: '/资料/电影' }
    ]);
    expect(result.items.map((item) => item.name)).toEqual(['字幕', 'movie.mp4']);
    expect(result.items[0]).toMatchObject({ id: '1002', isDir: true, sizeBytes: 0, panId: 'baidu' });
    expect(result.items[1]).toMatchObject({
      id: '1001',
      isDir: false,
      sizeBytes: 2048,
      updatedAt: 1700000000 * 1000,
      panId: 'baidu'
    });
    expect(result.hasMore).toBe(true);
    expect(result.nextPage).toBe(3);
  });

  it('uses search endpoint when query is provided and rejects invalid paths', async () => {
    const gmStore = createMemoryGmStore({ baidu_access_token: 'tok-search' });
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        errno: 0,
        has_more: 1,
        list: [
          {
            fs_id: 2001,
            server_filename: 'report.pdf',
            path: '/work/report.pdf',
            isdir: 0,
            size: 512,
            server_mtime: 1700000200
          }
        ]
      })
    );

    const driver = new BaiduDriver({ gmStore, fetchImpl });
    await expect(driver.listDir({ path: '/../secret' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });
    await expect(driver.listDir({ path: '/foo\\bar' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });
    await expect(driver.listDir({ path: '/foo\nbar' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });

    const result = await driver.listDir({
      path: '/work',
      query: 'report',
      page: 1,
      pageSize: 20
    });
    const calledUrl = new URL(fetchImpl.mock.calls[0][0] as string);
    expect(calledUrl.searchParams.get('method')).toBe('search');
    expect(calledUrl.searchParams.get('key')).toBe('report');
    expect(calledUrl.searchParams.get('dir')).toBe('/work');
    expect(calledUrl.searchParams.get('recursion')).toBe('1');
    expect(calledUrl.searchParams.get('page')).toBe('1');
    expect(calledUrl.searchParams.get('num')).toBe('20');
    expect(result.hasMore).toBe(true);
    expect(result.nextPage).toBe(2);
    expect(result.items).toHaveLength(1);
  });

  it('invalidates stale token on errno 9019 and -6 and never leaks secrets', async () => {
    const secretToken = 'ULTRA_SECRET_BAIDU_TOKEN_999';
    for (const errno of [9019, -6]) {
      const gmStore = createMemoryGmStore({ baidu_access_token: secretToken });
      const onGmChanged = vi.fn();
      const fetchImpl = vi.fn().mockResolvedValue(
        jsonResponse({
          errno,
          errmsg: `raw leak ${secretToken} https://pan.baidu.com/?access_token=${secretToken}`
        })
      );

      const driver = new BaiduDriver({ gmStore, fetchImpl, onGmChanged });
      let caught: Error | undefined;
      try {
        await driver.listDir();
      } catch (err) {
        caught = err as Error;
      }

      expect(caught).toMatchObject({ code: 'AUTH_REQUIRED', retryable: false });
      expect(caught?.message).not.toContain(secretToken);
      expect(caught?.message).not.toContain('https://');
      expect(gmStore.delete).toHaveBeenCalledWith('baidu_access_token');
      expect(onGmChanged).toHaveBeenCalledWith('baidu_access_token', undefined);
    }
  });

  it('maps errno -9, 9013, 31034, and other non-zero codes cleanly', async () => {
    const cases: Array<[number, string]> = [
      [-9, 'NOT_FOUND'],
      [9013, 'FORBIDDEN'],
      [31034, 'RATE_LIMITED'],
      [12345, 'UPSTREAM']
    ];
    for (const [errno, expectedCode] of cases) {
      const gmStore = createMemoryGmStore({ baidu_access_token: 'tok-map' });
      const fetchImpl = vi.fn().mockResolvedValue(
        jsonResponse({ errno, errmsg: 'internal-secret-body' })
      );
      const driver = new BaiduDriver({ gmStore, fetchImpl });
      let caught: Error | undefined;
      try {
        await driver.listDir();
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).toMatchObject({ code: expectedCode });
      expect(caught?.message).not.toContain('internal-secret-body');
    }
  });

  it('rejects null/empty/boolean errno, honors search has_more=0, and invalidates token on HTTP 401', async () => {
    for (const badErrno of [null, '', false, 'abc', 1.5]) {
      const gmStore = createMemoryGmStore({ baidu_access_token: 'tok-bad-errno' });
      const driver = new BaiduDriver({
        gmStore,
        fetchImpl: vi.fn().mockResolvedValue(jsonResponse({ errno: badErrno, list: [] }))
      });
      await expect(driver.listDir()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    }

    // Explicit has_more: 0 / '0' overrides list.length >= pageSize in search
    for (const hasMoreFlag of [0, '0']) {
      const gmStore = createMemoryGmStore({ baidu_access_token: 'tok-search-end' });
      const driver = new BaiduDriver({
        gmStore,
        fetchImpl: vi.fn().mockResolvedValue(
          jsonResponse({
            errno: 0,
            has_more: hasMoreFlag,
            list: [
              {
                fs_id: 1,
                server_filename: 'only.txt',
                path: '/only.txt',
                isdir: 0,
                size: 10,
                server_mtime: 1700000000
              }
            ]
          })
        )
      });
      const res = await driver.listDir({ query: 'only', page: 1, pageSize: 1 });
      expect(res.hasMore).toBe(false);
      expect(res.nextPage).toBeUndefined();
    }

    // HTTP 401 invalidates stale token and fires onGmChanged
    const gmStore401 = createMemoryGmStore({ baidu_access_token: 'tok-401' });
    const onGmChanged = vi.fn();
    const driver401 = new BaiduDriver({
      gmStore: gmStore401,
      onGmChanged,
      fetchImpl: vi.fn().mockResolvedValue(jsonResponse({}, 401))
    });
    await expect(driver401.listDir()).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      retryable: false
    });
    expect(gmStore401.delete).toHaveBeenCalledWith('baidu_access_token');
    expect(onGmChanged).toHaveBeenCalledWith('baidu_access_token', undefined);
  });

  it('resolves download links with User-Agent and sourceRef, and invalidates token on TOKEN_EXPIRED', async () => {
    const gmStore = createMemoryGmStore({ baidu_access_token: 'tok-dl' });
    const onGmChanged = vi.fn();
    const resolve = vi
      .fn()
      .mockResolvedValueOnce({ url: 'https://d.pcs.baidu.com/file/demo?access_token=tok-dl' })
      .mockRejectedValueOnce(new BaiduLinkError('TOKEN_EXPIRED', 'expired', false));

    const driver = new BaiduDriver({
      gmStore,
      fetchImpl: vi.fn() as unknown as BaiduFetch,
      linkResolver: { resolve },
      onGmChanged
    });

    await expect(
      driver.getDownloadLink({
        id: '100',
        name: 'folder',
        path: '/folder',
        isDir: true,
        sizeBytes: 0,
        updatedAt: 0,
        panId: 'baidu',
        driverId: 'baidu'
      })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });

    const fileEntry = {
      id: '987654',
      name: 'archive.zip',
      path: '/archive.zip',
      isDir: false,
      sizeBytes: 4096,
      updatedAt: 0,
      panId: 'baidu' as const,
      driverId: 'baidu'
    };

    const link = await driver.getDownloadLink(fileEntry);
    expect(resolve).toHaveBeenCalledWith({ fileId: '987654', accessToken: 'tok-dl' });
    expect(link).toEqual({
      url: 'https://d.pcs.baidu.com/file/demo?access_token=tok-dl',
      filename: 'archive.zip',
      sizeBytes: 4096,
      headers: { 'User-Agent': 'pan.baidu.com' },
      panId: 'baidu',
      sourceRef: { panId: 'baidu', fileId: '987654', scope: 'drive' }
    });

    await expect(driver.getDownloadLink(fileEntry)).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      retryable: false
    });
    expect(gmStore.delete).toHaveBeenCalledWith('baidu_access_token');
    expect(onGmChanged).toHaveBeenCalledWith('baidu_access_token', undefined);
  });

  it('enforces timeout covering both fetch and response.json()', async () => {
    vi.useFakeTimers();
    const gmStore = createMemoryGmStore({ baidu_access_token: 'tok-slow' });
    let aborted = false;
    const fetchImpl: BaiduFetch = vi.fn().mockImplementation((_url, init) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => new Promise(() => undefined)
      });
    });

    const driver = new BaiduDriver({ gmStore, fetchImpl, timeoutMs: 100 });
    const pending = driver.listDir();
    const assertion = expect(pending).rejects.toMatchObject({ code: 'NETWORK', retryable: true });
    await vi.advanceTimersByTimeAsync(101);
    await assertion;
    expect(aborted).toBe(true);
  });

  it('logs out by clearing token and firing onGmChanged', async () => {
    const gmStore = createMemoryGmStore({ baidu_access_token: 'tok-logout' });
    const onGmChanged = vi.fn();
    const driver = new BaiduDriver({
      gmStore,
      fetchImpl: vi.fn() as unknown as BaiduFetch,
      onGmChanged
    });

    expect(await driver.logout()).toBe(true);
    expect(gmStore.map.has('baidu_access_token')).toBe(false);
    expect(onGmChanged).toHaveBeenCalledWith('baidu_access_token', undefined);
  });
});
