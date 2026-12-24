import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DriverFetch } from '../../src/main/drivers/types';
import { UC_PC_UA, UcDriver } from '../../src/main/drivers/uc-driver';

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

describe('UcDriver', () => {
  it('reports auth status and rejects unauthenticated requests', async () => {
    const unauthed = new UcDriver({
      getCookieHeader: vi.fn().mockResolvedValue(''),
      hasAuthCookies: vi.fn().mockResolvedValue(false),
      fetchImpl: vi.fn() as unknown as DriverFetch
    });

    expect(unauthed.id).toBe('uc');
    expect(unauthed.panId).toBe('uc');
    expect(unauthed.capabilities).toEqual({
      browse: true,
      search: true,
      directDownload: true,
      shareResolve: false,
      authKind: 'cookie'
    });
    expect(await unauthed.getAuthStatus()).toMatchObject({ authenticated: false, mode: 'native' });
    await expect(unauthed.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it('lists directory with sort, folders first, pagination, and UC headers', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        status: 200,
        code: 0,
        data: {
          list: [
            {
              fid: 'file_1',
              file_name: 'movie.mp4',
              dir: false,
              size: 4096,
              updated_at: 1700005000000,
              pdir_fid: 'dir_1'
            },
            {
              fid: 'folder_1',
              file_name: '学习资料',
              dir: true,
              size: 0,
              updated_at: 1700006000000,
              pdir_fid: 'dir_1'
            }
          ]
        },
        metadata: { _total: 5 }
      })
    );

    const driver = new UcDriver({
      getCookieHeader: vi.fn().mockResolvedValue('__pus=uc1; __puus=uc2'),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl
    });

    await expect(driver.listDir({ dirId: '../evil' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });
    await expect(driver.listDir({ path: '/../secret' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });

    const result = await driver.listDir({
      dirId: 'dir_1',
      path: '/文档',
      orderBy: 'size',
      orderDir: 'desc',
      page: 1,
      pageSize: 2
    });

    const calledUrl = new URL(fetchImpl.mock.calls[0][0] as string);
    expect(calledUrl.origin + calledUrl.pathname).toBe(
      'https://pc-api.uc.cn/1/clouddrive/file/sort'
    );
    expect(calledUrl.searchParams.get('pr')).toBe('UCBrowser');
    expect(calledUrl.searchParams.get('fr')).toBe('pc');
    expect(calledUrl.searchParams.get('pdir_fid')).toBe('dir_1');
    expect(calledUrl.searchParams.get('_sort')).toBe('file_type:asc,file_size:desc');
    expect(fetchImpl.mock.calls[0][1]?.headers).toMatchObject({
      'User-Agent': UC_PC_UA,
      'Sec-Ch-Ua': '"Not=A?Brand";v="99", "Chromium";v="100", "Google Chrome";v="100"',
      Referer: 'https://drive.uc.cn/',
      Cookie: '__pus=uc1; __puus=uc2'
    });

    expect(result.items.map((i) => i.name)).toEqual(['学习资料', 'movie.mp4']);
    expect(result.items[0]).toMatchObject({ id: 'folder_1', isDir: true, path: '/文档/学习资料', panId: 'uc' });
    expect(result.hasMore).toBe(true);
    expect(result.nextPage).toBe(2);
  });

  it('uses UC search endpoint when query is provided', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        status: 200,
        code: 0,
        data: { list: [] },
        metadata: { _total: 0 }
      })
    );

    const driver = new UcDriver({
      getCookieHeader: vi.fn().mockResolvedValue('__pus=uc1'),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl
    });

    const res = await driver.listDir({ query: 'report', page: 2, pageSize: 20 });
    const calledUrl = new URL(fetchImpl.mock.calls[0][0] as string);
    expect(calledUrl.origin + calledUrl.pathname).toBe(
      'https://pc-api.uc.cn/1/clouddrive/file/search'
    );
    expect(calledUrl.searchParams.get('pr')).toBe('UCBrowser');
    expect(calledUrl.searchParams.get('q')).toBe('report');
    expect(calledUrl.searchParams.get('_page')).toBe('2');
    expect(res.hasMore).toBe(false);
  });

  it('maps auth, rate-limit, and 23018 forbidden errors cleanly without leaking cookies', async () => {
    const secretCookie = '__pus=TOP_SECRET_UC_COOKIE';
    const cases = [
      { res: jsonResponse({ message: secretCookie }, 401), code: 'AUTH_REQUIRED' },
      { res: jsonResponse({ message: secretCookie }, 403), code: 'AUTH_REQUIRED' },
      { res: jsonResponse({ message: secretCookie }, 429), code: 'RATE_LIMITED' },
      { res: jsonResponse({ status: 401, code: 0 }), code: 'AUTH_REQUIRED' },
      { res: jsonResponse({ status: 200, code: 31001 }), code: 'AUTH_REQUIRED' },
      { res: jsonResponse({ status: 200, code: 41001 }), code: 'AUTH_REQUIRED' },
      { res: jsonResponse({ status: 200, code: 23018 }), code: 'FORBIDDEN', retryable: false }
    ];

    for (const c of cases) {
      const driver = new UcDriver({
        getCookieHeader: vi.fn().mockResolvedValue(secretCookie),
        hasAuthCookies: vi.fn().mockResolvedValue(true),
        fetchImpl: vi.fn().mockResolvedValue(c.res)
      });
      let caught: Error | undefined;
      try {
        await driver.listDir();
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).toMatchObject({
        code: c.code,
        ...(c.retryable !== undefined ? { retryable: c.retryable } : {})
      });
      expect(caught?.message).not.toContain('TOP_SECRET_UC_COOKIE');
    }
  });

  it('resolves download links, limits Cookie forwarding, and rejects unsafe URLs or mismatched fids', async () => {
    const cookie = '__pus=ok; __puus=ok2';
    const entry = {
      id: 'f_uc_1',
      name: 'archive.zip',
      path: '/archive.zip',
      isDir: false,
      sizeBytes: 9999,
      updatedAt: 0,
      panId: 'uc' as const,
      driverId: 'uc'
    };

    const ucHostFetch = vi.fn().mockResolvedValue(
      jsonResponse({
        status: 200,
        code: 0,
        data: [
          {
            fid: 'f_uc_1',
            file_name: 'archive.zip',
            size: 9999,
            download_url: 'https://dl-pc.drive.uc.cn/file/archive.zip?auth=1'
          }
        ]
      })
    );
    const ucDriver = new UcDriver({
      getCookieHeader: vi.fn().mockResolvedValue(cookie),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl: ucHostFetch
    });

    await expect(
      ucDriver.getDownloadLink({ ...entry, isDir: true })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });

    const link = await ucDriver.getDownloadLink(entry);
    expect(ucHostFetch).toHaveBeenCalledWith(
      'https://pc-api.uc.cn/1/clouddrive/file/download?pr=UCBrowser&fr=pc&sys=win32&ve=1.8.8',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ fids: ['f_uc_1'] })
      })
    );
    expect(link).toEqual({
      url: 'https://dl-pc.drive.uc.cn/file/archive.zip?auth=1',
      filename: 'archive.zip',
      sizeBytes: 9999,
      headers: {
        'User-Agent': UC_PC_UA,
        'Sec-Ch-Ua': '"Not=A?Brand";v="99", "Chromium";v="100", "Google Chrome";v="100"',
        Referer: 'https://drive.uc.cn/',
        Cookie: cookie
      },
      sourceRef: { panId: 'uc', fileId: 'f_uc_1', scope: 'drive' },
      panId: 'uc'
    });

    // Third-party Aliyun OSS host MUST NOT receive UC Cookie
    const ossDriver = new UcDriver({
      getCookieHeader: vi.fn().mockResolvedValue(cookie),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl: vi.fn().mockResolvedValue(
        jsonResponse({
          status: 200,
          code: 0,
          data: [
            {
              fid: 'f_uc_1',
              download_url: 'https://uc-bucket.oss-cn-hangzhou.aliyuncs.com/archive.zip?sig=1'
            }
          ]
        })
      )
    });
    const ossLink = await ossDriver.getDownloadLink(entry);
    expect(ossLink.headers.Cookie).toBeUndefined();

    // Unsafe URLs rejected
    for (const badUrl of [
      'http://dl-pc.drive.uc.cn/insecure.zip',
      'https://attacker.example.com/archive.zip',
      'https://127.0.0.1/archive.zip'
    ]) {
      const badDriver = new UcDriver({
        getCookieHeader: vi.fn().mockResolvedValue(cookie),
        hasAuthCookies: vi.fn().mockResolvedValue(true),
        fetchImpl: vi.fn().mockResolvedValue(
          jsonResponse({
            status: 200,
            code: 0,
            data: [{ fid: 'f_uc_1', download_url: badUrl }]
          })
        )
      });
      await expect(badDriver.getDownloadLink(entry)).rejects.toMatchObject({
        code: 'INVALID_RESPONSE'
      });
    }

    // Mismatched fid rejected
    const mismatchDriver = new UcDriver({
      getCookieHeader: vi.fn().mockResolvedValue(cookie),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl: vi.fn().mockResolvedValue(
        jsonResponse({
          status: 200,
          code: 0,
          data: [{ fid: 'other_fid', download_url: 'https://dl-pc.drive.uc.cn/other.zip' }]
        })
      )
    });
    await expect(mismatchDriver.getDownloadLink(entry)).rejects.toMatchObject({
      code: 'INVALID_RESPONSE'
    });
  });

  it('enforces timeout and supports logout', async () => {
    vi.useFakeTimers();
    const clearAuthCookies = vi.fn().mockResolvedValue(undefined);
    let aborted = false;
    const fetchImpl: DriverFetch = vi.fn().mockImplementation((_url, init) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => new Promise(() => undefined)
      });
    });

    const driver = new UcDriver({
      getCookieHeader: vi.fn().mockResolvedValue('__pus=abc'),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      clearAuthCookies,
      fetchImpl,
      timeoutMs: 100
    });

    const pending = driver.listDir();
    const assertion = expect(pending).rejects.toMatchObject({ code: 'NETWORK', retryable: true });
    await vi.advanceTimersByTimeAsync(101);
    await assertion;
    expect(aborted).toBe(true);
    expect(await driver.logout()).toBe(true);
    expect(clearAuthCookies).toHaveBeenCalledTimes(1);
  });
});
