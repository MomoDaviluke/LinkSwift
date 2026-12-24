import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GuangyaDriver,
  type GuangyaCredentials
} from '../../src/main/drivers/guangya-driver';
import type { DriverFetch } from '../../src/main/drivers/types';

const GUANGYA_DOWNLOAD_UA =
  'Mozilla/5.0 (Linux; Android) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/34.0.1847.131 Safari/537.36';

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(body)
  };
}

function createCredsStore(initial: GuangyaCredentials | null) {
  let current = initial;
  return {
    getCredentials: vi.fn(() => current),
    clearCredentials: vi.fn(async () => {
      current = null;
    }),
    getCurrent: () => current
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('GuangyaDriver', () => {
  it('reports metadata, auth status, and rejects unauthenticated requests', async () => {
    const store = createCredsStore(null);
    const driver = new GuangyaDriver({
      ...store,
      fetchImpl: vi.fn() as unknown as DriverFetch
    });

    expect(driver.id).toBe('guangya');
    expect(driver.panId).toBe('guangya');
    expect(driver.name).toBe('光鸭云盘');
    expect(driver.capabilities).toEqual({
      browse: true,
      search: true,
      directDownload: true,
      shareResolve: false,
      authKind: 'token'
    });
    expect(await driver.getAuthStatus()).toMatchObject({
      authenticated: false,
      mode: 'native'
    });
    await expect(driver.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it('lists directories defensively, sends headers and keyword, sorts folders first, and paginates', async () => {
    const store = createCredsStore({
      accessToken: 'gy_tok_1',
      tokenType: 'Bearer',
      captchaToken: 'gy_cap_1',
      deviceId: 'gy_dev_1'
    });
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        code: 0,
        data: {
          list: [
            {
              fileId: 101,
              fileName: 'report.pdf',
              size: '2048',
              updateTime: 1700000000,
              parentId: '0'
            },
            {
              id: 'dir_1',
              name: '资料',
              type: 1,
              updatedAt: '2025-02-01T00:00:00.000Z',
              parentId: '0'
            },
            {
              id: 'dir_2',
              name: '备份',
              fileType: 0,
              size: 0,
              parentId: '0'
            }
          ],
          total: 10
        }
      })
    );

    const driver = new GuangyaDriver({ ...store, fetchImpl });

    await expect(driver.listDir({ dirId: '../evil' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });

    const res = await driver.listDir({
      cursor: '2',
      pageSize: 2,
      query: 'report'
    });

    expect(fetchImpl.mock.calls[0][0]).toBe(
      'https://api.guangyapan.com/nd.bizuserres.s/v1/get_res_list'
    );
    expect(JSON.parse(fetchImpl.mock.calls[0][1]?.body as string)).toEqual({
      parentId: '0',
      pageNum: 2,
      pageSize: 2,
      keyword: 'report'
    });
    expect(fetchImpl.mock.calls[0][1]?.headers).toEqual({
      Authorization: 'Bearer gy_tok_1',
      'X-Captcha-Token': 'gy_cap_1',
      'X-Device-Id': 'gy_dev_1',
      'Content-Type': 'application/json',
      Accept: 'application/json'
    });

    expect(res.items.map((i) => i.name)).toEqual(['资料', 'report.pdf', '备份']);
    expect(res.items[0]).toMatchObject({ id: 'dir_1', isDir: true, sizeBytes: 0, panId: 'guangya' });
    expect(res.items[1]).toMatchObject({
      id: '101',
      isDir: false,
      sizeBytes: 2048,
      updatedAt: 1700000000 * 1000
    });
    // LOW #11: 0-byte file with fileType === 0 must NOT be misclassified as a folder
    expect(res.items[2]).toMatchObject({ id: 'dir_2', isDir: false, sizeBytes: 0 });
    expect(res.hasMore).toBe(true);
    expect(res.nextCursor).toBe('3');
  });

  it('resolves download links with Android UA only and validates HTTPS allowlist', async () => {
    const store = createCredsStore({
      accessToken: 'SECRET_AUTH',
      captchaToken: 'SECRET_CAP',
      deviceId: 'SECRET_DEV'
    });
    const entry = {
      id: 'gy_file_1',
      name: 'video.mp4',
      path: '/video.mp4',
      isDir: false,
      sizeBytes: 512,
      updatedAt: 0,
      panId: 'guangya' as const,
      driverId: 'guangya'
    };

    const driver = new GuangyaDriver({
      ...store,
      fetchImpl: vi.fn().mockResolvedValue(
        jsonResponse({
          code: 0,
          data: {
            downloadUrl: 'https://cdn.guangyapan.com/dl/video.mp4?sig=1',
            size: 4096
          }
        })
      )
    });

    await expect(driver.getDownloadLink({ ...entry, isDir: true })).rejects.toMatchObject({
      code: 'UNSUPPORTED'
    });
    await expect(driver.getDownloadLink({ ...entry, id: '../bad' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });

    const link = await driver.getDownloadLink(entry);
    expect(link).toEqual({
      url: 'https://cdn.guangyapan.com/dl/video.mp4?sig=1',
      filename: 'video.mp4',
      sizeBytes: 4096,
      headers: {
        'User-Agent': GUANGYA_DOWNLOAD_UA
      },
      sourceRef: { panId: 'guangya', fileId: 'gy_file_1', scope: 'drive' },
      panId: 'guangya'
    });
    expect(link.headers.Authorization).toBeUndefined();
    expect(link.headers['X-Captcha-Token']).toBeUndefined();
    expect(link.headers['X-Device-Id']).toBeUndefined();

    // Alternate field signedURL + allowed CDN host
    const signedDriver = new GuangyaDriver({
      ...store,
      fetchImpl: vi.fn().mockResolvedValue(
        jsonResponse({
          code: 0,
          data: { signedURL: 'https://bucket.myqcloud.com/video.mp4?q=1' }
        })
      )
    });
    expect((await signedDriver.getDownloadLink(entry)).url).toBe(
      'https://bucket.myqcloud.com/video.mp4?q=1'
    );

    // Reject untrusted / insecure URLs
    for (const badUrl of [
      'http://cdn.guangyapan.com/video.mp4',
      'https://evil.example.com/video.mp4',
      'https://192.168.1.10/video.mp4'
    ]) {
      const badDriver = new GuangyaDriver({
        ...store,
        fetchImpl: vi.fn().mockResolvedValue(
          jsonResponse({ code: 0, data: { downloadUrl: badUrl } })
        )
      });
      await expect(badDriver.getDownloadLink(entry)).rejects.toMatchObject({
        code: 'INVALID_RESPONSE'
      });
    }
  });

  it('maps guangya error codes 9/401/254/103 and HTTP statuses accurately', async () => {
    const store = createCredsStore({ accessToken: 'SECRET_GY_TOK' });

    const cases = [
      [
        200,
        { code: 9 },
        'AUTH_REQUIRED',
        false,
        '光鸭云盘登录或人机校验已过期，请重新登录或在顶栏切换网页兼容模式'
      ],
      [
        200,
        { code: 401 },
        'AUTH_REQUIRED',
        false,
        '光鸭云盘登录或人机校验已过期，请重新登录或在顶栏切换网页兼容模式'
      ],
      [
        401,
        {},
        'AUTH_REQUIRED',
        false,
        '光鸭云盘登录或人机校验已过期，请重新登录或在顶栏切换网页兼容模式'
      ],
      [200, { code: 254 }, 'FORBIDDEN', false, '光鸭云盘当前文件超出非会员限制'],
      [200, { code: 103 }, 'NETWORK', true, undefined],
      [429, {}, 'RATE_LIMITED', true, undefined],
      [500, {}, 'UPSTREAM', true, undefined]
    ] as const;

    for (const [status, body, expectedCode, expectedRetryable, expectedMsg] of cases) {
      const d = new GuangyaDriver({
        ...store,
        fetchImpl: vi.fn().mockResolvedValue(jsonResponse(body, status))
      });
      let err: Error | undefined;
      try {
        await d.listDir();
      } catch (e) {
        err = e as Error;
      }
      expect(err).toMatchObject({ code: expectedCode, retryable: expectedRetryable });
      if (expectedMsg) {
        expect(err?.message).toBe(expectedMsg);
      }
      expect(err?.message).not.toContain('SECRET_GY_TOK');
    }
  });

  it('enforces timeout across body parsing and supports logout', async () => {
    vi.useFakeTimers();
    const store = createCredsStore({ accessToken: 'gy_tok' });

    let aborted = false;
    const timeoutDriver = new GuangyaDriver({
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
});
