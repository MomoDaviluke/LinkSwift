import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AliyunDriver,
  type AliyunCredentials
} from '../../src/main/drivers/aliyun-driver';
import type { DriverFetch } from '../../src/main/drivers/types';

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(body)
  };
}

function createCredsStore(initial: AliyunCredentials | null) {
  let current = initial;
  return {
    getCredentials: vi.fn(() => current),
    saveCredentials: vi.fn(async (next: AliyunCredentials) => {
      current = next;
    }),
    clearCredentials: vi.fn(async () => {
      current = null;
    }),
    getCurrent: () => current
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('AliyunDriver', () => {
  it('reports auth status and rejects unauthenticated requests', async () => {
    const store = createCredsStore(null);
    const driver = new AliyunDriver({
      ...store,
      fetchImpl: vi.fn() as unknown as DriverFetch
    });

    expect(driver.id).toBe('aliyun');
    expect(driver.panId).toBe('aliyun');
    expect(driver.capabilities).toEqual({
      browse: true,
      search: true,
      directDownload: true,
      shareResolve: false,
      authKind: 'token'
    });
    expect(await driver.getAuthStatus()).toMatchObject({ authenticated: false, mode: 'native' });
    await expect(driver.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it('resolves and caches default_drive_id via user/get and lists dir with cursor pagination', async () => {
    const store = createCredsStore({
      accessToken: 'ali_tok_1',
      tokenType: 'Bearer'
    });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          default_drive_id: 'drv_default',
          resource_drive_id: 'drv_resource'
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          items: [
            {
              file_id: 'file_1',
              name: 'photo.jpg',
              type: 'file',
              size: 2048,
              updated_at: '2025-01-02T03:04:05.000Z',
              parent_file_id: 'root'
            },
            {
              file_id: 'dir_1',
              name: '视频',
              type: 'folder',
              updated_at: '2025-01-03T00:00:00.000Z',
              parent_file_id: 'root'
            }
          ],
          next_marker: 'cursor_abc'
        })
      );

    const driver = new AliyunDriver({ ...store, fetchImpl });

    await expect(driver.listDir({ dirId: '../evil' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });

    const result = await driver.listDir({
      cursor: 'cursor_prev',
      orderBy: 'size',
      orderDir: 'desc',
      pageSize: 50
    });

    expect(store.saveCredentials).toHaveBeenCalledWith({
      accessToken: 'ali_tok_1',
      tokenType: 'Bearer',
      defaultDriveId: 'drv_default',
      resourceDriveId: 'drv_resource'
    });
    expect(fetchImpl.mock.calls[0][0]).toBe('https://user.alipan.com/v2/user/get');
    expect(fetchImpl.mock.calls[1][0]).toBe('https://api.alipan.com/adrive/v3/file/list');
    expect(JSON.parse(fetchImpl.mock.calls[1][1]?.body as string)).toEqual({
      drive_id: 'drv_default',
      parent_file_id: 'root',
      limit: 50,
      marker: 'cursor_prev',
      order_by: 'size',
      order_direction: 'DESC'
    });
    expect(fetchImpl.mock.calls[1][1]?.headers).toMatchObject({
      Authorization: 'Bearer ali_tok_1',
      'X-Canary': 'client=windows,app=adrive,version=v6.0.0',
      Referer: 'https://www.alipan.com/'
    });

    expect(result.items.map((i) => i.name)).toEqual(['视频', 'photo.jpg']);
    expect(result.items[1]).toMatchObject({
      id: 'file_1',
      sizeBytes: 2048,
      updatedAt: Date.parse('2025-01-02T03:04:05.000Z'),
      panId: 'aliyun'
    });
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBe('cursor_abc');
  });

  it('escapes backslashes and quotes in search queries', async () => {
    const store = createCredsStore({
      accessToken: 'ali_tok_1',
      tokenType: 'Bearer',
      resourceDriveId: 'drv_res'
    });
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({ items: [], next_marker: '' })
    );

    const driver = new AliyunDriver({ ...store, fetchImpl });
    const res = await driver.listDir({ query: 'test"\\quote', cursor: 'm1' });
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.alipan.com/adrive/v3/file/search');
    const body = JSON.parse(fetchImpl.mock.calls[0][1]?.body as string);
    expect(body).toEqual({
      drive_id: 'drv_res',
      limit: 100,
      marker: 'm1',
      query: 'name match "test\\"\\\\quote" and status = "available"',
      order_by: 'updated_at DESC'
    });
    expect(res.hasMore).toBe(false);
    expect(res.nextCursor).toBeUndefined();
  });

  it('refreshes expired token once, persists it, and retries the original request', async () => {
    const store = createCredsStore({
      accessToken: 'expired_tok',
      tokenType: 'Bearer',
      refreshToken: 'refresh_tok_1',
      resourceDriveId: 'drv_res'
    });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ code: 'AccessTokenExpired', message: 'expired_tok' }, 401)
      )
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: 'fresh_tok',
          token_type: 'Bearer',
          refresh_token: 'refresh_tok_2',
          expire_time: '2099-01-01T00:00:00Z'
        })
      )
      .mockResolvedValueOnce(jsonResponse({ items: [], next_marker: '' }));

    const driver = new AliyunDriver({ ...store, fetchImpl });
    const res = await driver.listDir();

    expect(res.items).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl.mock.calls[1][0]).toBe('https://auth.alipan.com/v2/account/token');
    expect(fetchImpl.mock.calls[2][1]?.headers?.Authorization).toBe('Bearer fresh_tok');
    expect(store.getCurrent()).toEqual({
      accessToken: 'fresh_tok',
      tokenType: 'Bearer',
      refreshToken: 'refresh_tok_2',
      resourceDriveId: 'drv_res',
      expireTime: '2099-01-01T00:00:00Z'
    });
  });

  it('throws AUTH_REQUIRED without leaking tokens when refresh fails or refreshToken is missing', async () => {
    const storeNoRefresh = createCredsStore({
      accessToken: 'SECRET_TOKEN_NO_REFRESH',
      tokenType: 'Bearer',
      resourceDriveId: 'drv_res'
    });
    const d1 = new AliyunDriver({
      ...storeNoRefresh,
      fetchImpl: vi.fn().mockResolvedValue(
        jsonResponse({ code: 'AccessTokenInvalid', message: 'SECRET_TOKEN_NO_REFRESH' }, 401)
      )
    });
    let err1: Error | undefined;
    try {
      await d1.listDir();
    } catch (err) {
      err1 = err as Error;
    }
    expect(err1).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(err1?.message).not.toContain('SECRET_TOKEN_NO_REFRESH');

    const storeFailRefresh = createCredsStore({
      accessToken: 'OLD_SECRET_TOK',
      tokenType: 'Bearer',
      refreshToken: 'BAD_REFRESH_TOK',
      resourceDriveId: 'drv_res'
    });
    const d2 = new AliyunDriver({
      ...storeFailRefresh,
      fetchImpl: vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ code: 'AccessTokenExpired' }, 401))
        .mockResolvedValueOnce(jsonResponse({ code: 'RefreshTokenExpired' }, 400))
    });
    await expect(d2.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it('resolves download links without forwarding Authorization and rejects unsafe URLs', async () => {
    const store = createCredsStore({
      accessToken: 'SECRET_AUTH_HEADER_VALUE',
      tokenType: 'Bearer',
      resourceDriveId: 'drv_res'
    });
    const entry = {
      id: 'ali_file_1',
      name: 'setup.iso',
      path: '/setup.iso',
      isDir: false,
      sizeBytes: 12345,
      updatedAt: 0,
      panId: 'aliyun' as const,
      driverId: 'aliyun'
    };

    const driver = new AliyunDriver({
      ...store,
      fetchImpl: vi.fn().mockResolvedValue(
        jsonResponse({
          url: 'https://cn-beijing-data.aliyundrive.net/dl/setup.iso?sig=1',
          size: 54321
        })
      )
    });

    await expect(driver.getDownloadLink({ ...entry, isDir: true })).rejects.toMatchObject({
      code: 'UNSUPPORTED'
    });

    const link = await driver.getDownloadLink(entry);
    expect(link).toEqual({
      url: 'https://cn-beijing-data.aliyundrive.net/dl/setup.iso?sig=1',
      filename: 'setup.iso',
      sizeBytes: 54321,
      headers: {
        Referer: 'https://www.alipan.com/'
      },
      sourceRef: { panId: 'aliyun', fileId: 'ali_file_1', scope: 'drive' },
      panId: 'aliyun'
    });
    expect(link.headers.Authorization).toBeUndefined();

    // VPC-only internal_url must NOT be used as fallback
    const fallbackDriver = new AliyunDriver({
      ...store,
      fetchImpl: vi.fn().mockResolvedValue(
        jsonResponse({
          internal_url: 'https://oss-cn-beijing.aliyuncs.com/setup.iso?sig=2'
        })
      )
    });
    await expect(fallbackDriver.getDownloadLink(entry)).rejects.toMatchObject({
      code: 'NOT_FOUND'
    });

    // Unsafe URLs rejected
    for (const badUrl of [
      'http://cn-beijing-data.aliyundrive.net/insecure.iso',
      'https://evil.example.com/setup.iso',
      'https://10.0.0.5/setup.iso'
    ]) {
      const badDriver = new AliyunDriver({
        ...store,
        fetchImpl: vi.fn().mockResolvedValue(jsonResponse({ url: badUrl }))
      });
      await expect(badDriver.getDownloadLink(entry)).rejects.toMatchObject({
        code: 'INVALID_RESPONSE'
      });
    }
  });

  it('maps 403/429/404, enforces timeout, and supports logout', async () => {
    vi.useFakeTimers();
    const store = createCredsStore({
      accessToken: 'tok',
      tokenType: 'Bearer',
      resourceDriveId: 'drv_res'
    });

    for (const [status, expectedCode] of [
      [403, 'FORBIDDEN'],
      [429, 'RATE_LIMITED'],
      [404, 'NOT_FOUND']
    ] as const) {
      const d = new AliyunDriver({
        ...store,
        fetchImpl: vi.fn().mockResolvedValue(jsonResponse({}, status))
      });
      await expect(d.listDir()).rejects.toMatchObject({ code: expectedCode });
    }

    let aborted = false;
    const timeoutDriver = new AliyunDriver({
      ...store,
      fetchImpl: vi.fn().mockImplementation((_url, init) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
        });
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => new Promise(() => undefined)
        });
      }),
      timeoutMs: 100
    });

    const pending = timeoutDriver.listDir();
    const assertion = expect(pending).rejects.toMatchObject({ code: 'NETWORK', retryable: true });
    await vi.advanceTimersByTimeAsync(101);
    await assertion;
    expect(aborted).toBe(true);

    expect(await timeoutDriver.logout()).toBe(true);
    expect(store.clearCredentials).toHaveBeenCalledTimes(1);
    expect(store.getCurrent()).toBeNull();
  });

  it('MEDIUM #7: avoids stale refreshToken reuse on concurrent 401 and preserves defaultDriveId saved during refresh', async () => {
    const store = createCredsStore({
      accessToken: 'old_tok',
      tokenType: 'Bearer',
      refreshToken: 'old_refresh',
      defaultDriveId: 'drv_def'
    });

    let resolveFirst401!: (value: ReturnType<typeof jsonResponse>) => void;
    const first401Promise = new Promise<ReturnType<typeof jsonResponse>>((resolve) => {
      resolveFirst401 = resolve;
    });

    const fetchImpl = vi.fn().mockImplementation(async (url: string, init) => {
      const auth = init?.headers?.Authorization;
      if (url.includes('/v2/account/token')) {
        // Simulate concurrent save of resourceDriveId while refresh is in flight
        await store.saveCredentials({
          ...(store.getCurrent() as AliyunCredentials),
          defaultDriveId: 'drv_def_updated',
          resourceDriveId: 'drv_res_concurrent'
        });
        return jsonResponse({
          access_token: 'new_tok_1',
          token_type: 'Bearer',
          refresh_token: 'new_refresh_1'
        });
      }
      if (auth === 'Bearer old_tok') {
        if (fetchImpl.mock.calls.filter((c) => c[0].includes('/file/list')).length === 2) {
          return first401Promise;
        }
        return jsonResponse({ code: 'AccessTokenExpired' }, 401);
      }
      return jsonResponse({ items: [], next_marker: '' });
    });

    const driver = new AliyunDriver({ ...store, fetchImpl });

    // Launch two concurrent listDir calls with old_tok
    const p1 = driver.listDir();
    const p2 = driver.listDir();
    // Let p1 finish refreshing before p2 receives its 401 response
    await p1;
    resolveFirst401(jsonResponse({ code: 'AccessTokenExpired' }, 401));
    await p2;

    const refreshCalls = fetchImpl.mock.calls.filter((c) => c[0].includes('/v2/account/token'));
    expect(refreshCalls).toHaveLength(1);
    expect(store.getCurrent()).toMatchObject({
      accessToken: 'new_tok_1',
      refreshToken: 'new_refresh_1',
      defaultDriveId: 'drv_def_updated',
      resourceDriveId: 'drv_res_concurrent'
    });
  });

  it('MEDIUM #7: deduplicates concurrent resolveDriveId calls into one user/get request', async () => {
    const store = createCredsStore({
      accessToken: 'ali_tok_1',
      tokenType: 'Bearer'
    });
    let resolveUserGet!: (v: ReturnType<typeof jsonResponse>) => void;
    const userGetPromise = new Promise<ReturnType<typeof jsonResponse>>((resolve) => {
      resolveUserGet = resolve;
    });

    const fetchImpl = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/v2/user/get')) return userGetPromise;
      return Promise.resolve(jsonResponse({ items: [], next_marker: '' }));
    });

    const driver = new AliyunDriver({ ...store, fetchImpl });
    const p1 = driver.listDir();
    const p2 = driver.listDir();
    resolveUserGet(
      jsonResponse({
        default_drive_id: 'drv_default_sf',
        resource_drive_id: 'drv_resource_sf'
      })
    );
    await Promise.all([p1, p2]);

    const userGetCalls = fetchImpl.mock.calls.filter((c) => c[0].includes('/v2/user/get'));
    expect(userGetCalls).toHaveLength(1);
  });
});
