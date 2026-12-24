import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  QUARK_PC_UA,
  QuarkDriver,
  type QuarkFetch
} from '../../src/main/drivers/quark-driver';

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

describe('QuarkDriver', () => {
  it('reports auth status and rejects unauthenticated requests', async () => {
    const unauthed = new QuarkDriver({
      getCookieHeader: vi.fn().mockResolvedValue(''),
      hasAuthCookies: vi.fn().mockResolvedValue(false),
      fetchImpl: vi.fn() as unknown as QuarkFetch
    });

    expect(unauthed.id).toBe('quark');
    expect(unauthed.panId).toBe('quark');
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

  it('lists directory with sort, folders first, pagination, and rejects invalid dirId', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        status: 200,
        code: 0,
        data: {
          list: [
            {
              fid: 'file_1',
              file_name: 'video.mkv',
              dir: false,
              size: 8192,
              updated_at: 1700005000000,
              pdir_fid: 'dir_root'
            },
            {
              fid: 'folder_1',
              file_name: '资料夹',
              dir: true,
              size: 0,
              updated_at: 1700006000000,
              pdir_fid: 'dir_root'
            }
          ]
        },
        metadata: { _total: 5 }
      })
    );

    const driver = new QuarkDriver({
      getCookieHeader: vi.fn().mockResolvedValue('__pus=abc; __puus=xyz'),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl
    });

    await expect(driver.listDir({ dirId: '../evil' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });

    const result = await driver.listDir({
      dirId: 'dir_root',
      path: '/文档',
      orderBy: 'size',
      orderDir: 'desc',
      page: 1,
      pageSize: 2
    });

    const calledUrl = new URL(fetchImpl.mock.calls[0][0] as string);
    expect(calledUrl.origin + calledUrl.pathname).toBe(
      'https://drive-pc.quark.cn/1/clouddrive/file/sort'
    );
    expect(calledUrl.searchParams.get('pdir_fid')).toBe('dir_root');
    expect(calledUrl.searchParams.get('_sort')).toBe('file_type:asc,file_size:desc');
    expect(fetchImpl.mock.calls[0][1]?.headers).toMatchObject({
      'User-Agent': QUARK_PC_UA,
      Referer: 'https://pan.quark.cn/',
      Cookie: '__pus=abc; __puus=xyz'
    });

    expect(result.items.map((item) => item.name)).toEqual(['资料夹', 'video.mkv']);
    expect(result.items[0]).toMatchObject({ id: 'folder_1', isDir: true, path: '/文档/资料夹' });
    expect(result.items[1]).toMatchObject({
      id: 'file_1',
      isDir: false,
      sizeBytes: 8192,
      updatedAt: 1700005000000
    });
    expect(result.hasMore).toBe(true);
    expect(result.nextPage).toBe(2);
  });

  it('uses search endpoint when query is provided', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        status: 200,
        code: 0,
        data: { list: [] },
        metadata: { _total: 0 }
      })
    );

    const driver = new QuarkDriver({
      getCookieHeader: vi.fn().mockResolvedValue('__pus=abc'),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl
    });

    const res = await driver.listDir({ query: 'invoice', page: 2, pageSize: 30 });
    const calledUrl = new URL(fetchImpl.mock.calls[0][0] as string);
    expect(calledUrl.origin + calledUrl.pathname).toBe(
      'https://drive-pc.quark.cn/1/clouddrive/file/search'
    );
    expect(calledUrl.searchParams.get('q')).toBe('invoice');
    expect(calledUrl.searchParams.get('_page')).toBe('2');
    expect(calledUrl.searchParams.get('_size')).toBe('30');
    expect(res.hasMore).toBe(false);
  });

  it('rejects traversal or control characters in options.path', async () => {
    const driver = new QuarkDriver({
      getCookieHeader: vi.fn().mockResolvedValue('__pus=abc'),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl: vi.fn() as unknown as QuarkFetch
    });

    await expect(driver.listDir({ path: '/../secret' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });
    await expect(driver.listDir({ path: '/foo\\bar' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });
    await expect(driver.listDir({ path: '/foo\nbar' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });
  });

  it('maps HTTP 401/403, 429, and body code 31001/41001 cleanly without leaking cookies', async () => {
    const secretCookie = '__pus=SUPER_SECRET_QUARK_COOKIE';
    const cases = [
      { res: jsonResponse({ message: secretCookie }, 401), code: 'AUTH_REQUIRED' },
      { res: jsonResponse({ message: secretCookie }, 403), code: 'AUTH_REQUIRED' },
      { res: jsonResponse({ message: secretCookie }, 429), code: 'RATE_LIMITED' },
      { res: jsonResponse({ status: 401, code: 0 }), code: 'AUTH_REQUIRED' },
      { res: jsonResponse({ status: 403, code: 0 }), code: 'FORBIDDEN', retryable: false },
      { res: jsonResponse({ status: 200, code: 31001 }), code: 'AUTH_REQUIRED' },
      { res: jsonResponse({ status: 200, code: 41001 }), code: 'AUTH_REQUIRED' }
    ];

    for (const c of cases) {
      const driver = new QuarkDriver({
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
      expect(caught?.message).not.toContain('SUPER_SECRET_QUARK_COOKIE');
    }
  });

  it('resolves download links with Quark UA/Cookie and rejects unsafe URLs', async () => {
    const cookie = '__pus=ok; __puus=ok2';
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        status: 200,
        code: 0,
        data: [
          {
            fid: 'f_ok',
            file_name: 'setup.exe',
            size: 123456,
            download_url: 'https://fc-cdn.quark.cn/file/setup.exe?auth=1'
          }
        ]
      })
    );

    const driver = new QuarkDriver({
      getCookieHeader: vi.fn().mockResolvedValue(cookie),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl
    });

    await expect(
      driver.getDownloadLink({
        id: 'd_1',
        name: 'folder',
        path: '/folder',
        isDir: true,
        sizeBytes: 0,
        updatedAt: 0,
        panId: 'quark',
        driverId: 'quark'
      })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });

    const link = await driver.getDownloadLink({
      id: 'f_ok',
      name: 'setup.exe',
      path: '/setup.exe',
      isDir: false,
      sizeBytes: 123456,
      updatedAt: 0,
      panId: 'quark',
      driverId: 'quark'
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://drive-pc.quark.cn/1/clouddrive/file/download?pr=ucpro&fr=pc&sys=win32&ve=6.9.7.761',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ fids: ['f_ok'] })
      })
    );
    expect(link).toEqual({
      url: 'https://fc-cdn.quark.cn/file/setup.exe?auth=1',
      filename: 'setup.exe',
      sizeBytes: 123456,
      headers: {
        'User-Agent': QUARK_PC_UA,
        Referer: 'https://pan.quark.cn/',
        Cookie: cookie
      },
      sourceRef: { panId: 'quark', fileId: 'f_ok', scope: 'drive' },
      panId: 'quark'
    });

    const unsafeUrls = [
      'http://dl-pc-zb.drive.quark.cn/insecure.zip',
      'https://user:pass@dl-pc-zb.drive.quark.cn/cred.zip',
      'https://attacker.example.com/file.exe',
      'https://fakequark.cn/file.exe',
      'https://localhost/file.zip',
      'https://127.0.0.1/file.zip',
      'https://10.0.0.1/file.zip',
      'https://192.168.1.2/file.zip',
      'https://[fc00::1]/file.zip',
      'https://[fd00::1]/file.zip',
      'https://[::1]/file.zip'
    ];
    for (const badUrl of unsafeUrls) {
      const badDriver = new QuarkDriver({
        getCookieHeader: vi.fn().mockResolvedValue(cookie),
        hasAuthCookies: vi.fn().mockResolvedValue(true),
        fetchImpl: vi.fn().mockResolvedValue(
          jsonResponse({
            status: 200,
            code: 0,
            data: [{ fid: 'f_bad', download_url: badUrl }]
          })
        )
      });
      await expect(
        badDriver.getDownloadLink({
          id: 'f_bad',
          name: 'bad.zip',
          path: '/bad.zip',
          isDir: false,
          sizeBytes: 0,
          updatedAt: 0,
          panId: 'quark',
          driverId: 'quark'
        })
      ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    }
  });

  it('omits Cookie header on aliyuncs.com hosts and rejects mismatched fid responses', async () => {
    const cookie = '__pus=ok; __puus=secret';
    const entry = {
      id: 'f_target',
      name: 'bundle.tar',
      path: '/bundle.tar',
      isDir: false,
      sizeBytes: 2048,
      updatedAt: 0,
      panId: 'quark' as const,
      driverId: 'quark'
    };

    // Allowed third-party Aliyun OSS host MUST NOT receive Quark session Cookie
    const ossDriver = new QuarkDriver({
      getCookieHeader: vi.fn().mockResolvedValue(cookie),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl: vi.fn().mockResolvedValue(
        jsonResponse({
          status: 200,
          code: 0,
          data: [
            {
              fid: 'f_target',
              download_url: 'https://quark-bucket.oss-cn-hangzhou.aliyuncs.com/bundle.tar?sig=1'
            }
          ]
        })
      )
    });
    const ossLink = await ossDriver.getDownloadLink(entry);
    expect(ossLink.url).toBe('https://quark-bucket.oss-cn-hangzhou.aliyuncs.com/bundle.tar?sig=1');
    expect(ossLink.headers.Cookie).toBeUndefined();
    expect(ossLink.headers['User-Agent']).toBe(QUARK_PC_UA);
    expect(ossLink.headers.Referer).toBe('https://pan.quark.cn/');

    // Missing fid falls back to first item
    const missingFidDriver = new QuarkDriver({
      getCookieHeader: vi.fn().mockResolvedValue(cookie),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl: vi.fn().mockResolvedValue(
        jsonResponse({
          status: 200,
          code: 0,
          data: [{ download_url: 'https://dl-pc-zb.drive.quark.cn/bundle.tar?auth=1' }]
        })
      )
    });
    const missingFidLink = await missingFidDriver.getDownloadLink(entry);
    expect(missingFidLink.headers.Cookie).toBe(cookie);

    // Mismatched fid MUST be rejected
    const mismatchDriver = new QuarkDriver({
      getCookieHeader: vi.fn().mockResolvedValue(cookie),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl: vi.fn().mockResolvedValue(
        jsonResponse({
          status: 200,
          code: 0,
          data: [
            {
              fid: 'f_other',
              download_url: 'https://dl-pc-zb.drive.quark.cn/other.tar'
            }
          ]
        })
      )
    });
    await expect(mismatchDriver.getDownloadLink(entry)).rejects.toMatchObject({
      code: 'INVALID_RESPONSE'
    });
  });

  it('enforces timeout covering fetch + response.json() and supports logout', async () => {
    vi.useFakeTimers();
    const clearAuthCookies = vi.fn().mockResolvedValue(undefined);
    let aborted = false;
    const fetchImpl: QuarkFetch = vi.fn().mockImplementation((_url, init) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => new Promise(() => undefined)
      });
    });

    const driver = new QuarkDriver({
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
