import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  QUARK_PC_UA,
  QuarkDriver,
  type QuarkFetch
} from '../../src/main/drivers/quark-driver';

const QUARK_SOCIAL_TOKEN_URL =
  'https://drive-social-api.quark.cn/1/clouddrive/chat/conv/file/acquire_dl_token?pr=ucpro&fr=pc&sys=win32&ve=6.9.7.761&fr=win&la=zh-CN&ch=pckk%40product_guanwan';
const QUARK_DOWNLOAD_URL =
  'https://drive-pc.quark.cn/1/clouddrive/file/download?pr=ucpro&fr=pc&sys=win32&ve=6.9.7.761';

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(body)
  };
}

function makeFileEntry(id = 'f_ok', name = 'setup.exe', sizeBytes = 123456) {
  return {
    id,
    name,
    path: `/${name}`,
    isDir: false,
    sizeBytes,
    updatedAt: 0,
    panId: 'quark' as const,
    driverId: 'quark'
  };
}

function createDownloadFetch(
  downloadResponse: ReturnType<typeof jsonResponse>,
  tokenResponse = jsonResponse({
    status: 200,
    code: 0,
    data: { token: 'tok_default', expired_timestamp: Date.now() + 600_000 }
  })
) {
  return vi.fn().mockImplementation(async (url: string) => {
    if (url.includes('/acquire_dl_token')) {
      return tokenResponse;
    }
    return downloadResponse;
  });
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
    const fetchImpl = createDownloadFetch(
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

    const link = await driver.getDownloadLink(makeFileEntry('f_ok', 'setup.exe', 123456));
    expect(fetchImpl).toHaveBeenCalledWith(
      QUARK_DOWNLOAD_URL,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ fids: ['f_ok'], speedup_session: '', token: 'tok_default' })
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
        fetchImpl: createDownloadFetch(
          jsonResponse({
            status: 200,
            code: 0,
            data: [{ fid: 'f_bad', download_url: badUrl }]
          })
        )
      });
      await expect(badDriver.getDownloadLink(makeFileEntry('f_bad', 'bad.zip', 0))).rejects.toMatchObject({
        code: 'INVALID_RESPONSE'
      });
    }
  });

  it('omits Cookie header on aliyuncs.com hosts and rejects mismatched fid responses', async () => {
    const cookie = '__pus=ok; __puus=secret';
    const entry = makeFileEntry('f_target', 'bundle.tar', 2048);

    // Allowed third-party Aliyun OSS host MUST NOT receive Quark session Cookie
    const ossDriver = new QuarkDriver({
      getCookieHeader: vi.fn().mockResolvedValue(cookie),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl: createDownloadFetch(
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
      fetchImpl: createDownloadFetch(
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
      fetchImpl: createDownloadFetch(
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

  it('acquires and caches social download token before calling file/download and sends speedup_session + token', async () => {
    vi.useFakeTimers();
    const startMs = 1_700_000_000_000;
    vi.setSystemTime(startMs);

    const cookie = '__pus=abc; __puus=xyz';
    let tokenFetchCount = 0;
    const fetchImpl = vi.fn().mockImplementation(async (url: string) => {
      if (url === QUARK_SOCIAL_TOKEN_URL) {
        tokenFetchCount += 1;
        if (tokenFetchCount === 1) {
          return jsonResponse({
            status: 200,
            code: 0,
            data: { token: 'tok_1', expired_timestamp: startMs + 300_000 }
          });
        }
        return jsonResponse({
          status: 200,
          code: 0,
          data: { token: 'tok_2', expired_timestamp: Math.floor((Date.now() + 300_000) / 1000) }
        });
      }
      if (url === QUARK_DOWNLOAD_URL) {
        return jsonResponse({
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
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const driver = new QuarkDriver({
      getCookieHeader: vi.fn().mockResolvedValue(cookie),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl
    });

    const entry = makeFileEntry('f_ok', 'setup.exe', 123456);

    // 1st call: fetches token then file/download
    await driver.getDownloadLink(entry);
    expect(tokenFetchCount).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const expectedSec = Math.floor(startMs / 1000);
    expect(fetchImpl.mock.calls[0]).toEqual([
      QUARK_SOCIAL_TOKEN_URL,
      expect.objectContaining({
        method: 'POST',
        headers: {
          'User-Agent': QUARK_PC_UA,
          Referer: 'https://pan.quark.cn/',
          Cookie: cookie,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({
          conversation_id: `300000${expectedSec}`,
          conversation_type: 3,
          msg_id: `${expectedSec}000`
        })
      })
    ]);
    expect(fetchImpl.mock.calls[1]).toEqual([
      QUARK_DOWNLOAD_URL,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ fids: ['f_ok'], speedup_session: '', token: 'tok_1' })
      })
    ]);

    // 2nd call within TTL (expired_timestamp > now + 60_000): reuses cached tok_1
    vi.setSystemTime(startMs + 239_000);
    await driver.getDownloadLink(entry);
    expect(tokenFetchCount).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl.mock.calls[2][0]).toBe(QUARK_DOWNLOAD_URL);
    expect(fetchImpl.mock.calls[2][1]?.body).toBe(
      JSON.stringify({ fids: ['f_ok'], speedup_session: '', token: 'tok_1' })
    );

    // 3rd call past expired_timestamp - 60_000: refreshes token -> tok_2 (second-precision timestamp)
    vi.setSystemTime(startMs + 240_001);
    await driver.getDownloadLink(entry);
    expect(tokenFetchCount).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    expect(fetchImpl.mock.calls[3][0]).toBe(QUARK_SOCIAL_TOKEN_URL);
    expect(fetchImpl.mock.calls[4][0]).toBe(QUARK_DOWNLOAD_URL);
    expect(fetchImpl.mock.calls[4][1]?.body).toBe(
      JSON.stringify({ fids: ['f_ok'], speedup_session: '', token: 'tok_2' })
    );

    // 4th call within second-precision TTL: confirms seconds timestamp was normalized to ms and cached
    vi.setSystemTime(startMs + 300_000);
    await driver.getDownloadLink(entry);
    expect(tokenFetchCount).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    expect(fetchImpl.mock.calls[5][1]?.body).toBe(
      JSON.stringify({ fids: ['f_ok'], speedup_session: '', token: 'tok_2' })
    );
  });

  it('clears cached social token on logout() and on 31001 auth error without leaking secrets', async () => {
    const secretCookie = '__pus=SECRET_COOKIE_VAL; __puus=SECRET_PUUS_VAL';
    const secretToken = 'SECRET_SOCIAL_TOKEN_XYZ';
    let tokenPhase: 'ok1' | 'ok2' | 'auth31001' | 'http401' = 'ok1';
    let tokenCalls = 0;

    const fetchImpl = vi.fn().mockImplementation(async (url: string) => {
      if (url === QUARK_SOCIAL_TOKEN_URL) {
        tokenCalls += 1;
        if (tokenPhase === 'ok1') {
          return jsonResponse({
            status: 200,
            code: 0,
            data: { token: secretToken, expired_timestamp: Date.now() + 600_000 }
          });
        }
        if (tokenPhase === 'ok2') {
          return jsonResponse({
            status: 200,
            code: 0,
            data: { token: 'tok_after_logout', expired_timestamp: Date.now() + 600_000 }
          });
        }
        if (tokenPhase === 'auth31001') {
          return jsonResponse({
            status: 200,
            code: 31001,
            message: `${secretCookie} ${secretToken}`
          });
        }
        return jsonResponse({ message: `${secretCookie} ${secretToken}` }, 401);
      }
      return jsonResponse({
        status: 200,
        code: 0,
        data: [
          {
            fid: 'f_ok',
            file_name: 'setup.exe',
            size: 100,
            download_url: 'https://fc-cdn.quark.cn/file/setup.exe?auth=1'
          }
        ]
      });
    });

    const clearAuthCookies = vi.fn().mockResolvedValue(undefined);
    const driver = new QuarkDriver({
      getCookieHeader: vi.fn().mockResolvedValue(secretCookie),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      clearAuthCookies,
      fetchImpl
    });

    const entry = makeFileEntry('f_ok', 'setup.exe', 100);

    // Cache secretToken
    await driver.getDownloadLink(entry);
    expect(tokenCalls).toBe(1);

    // logout() must clear the cached token
    await driver.logout();
    expect(clearAuthCookies).toHaveBeenCalledTimes(1);

    tokenPhase = 'ok2';
    await driver.getDownloadLink(entry);
    expect(tokenCalls).toBe(2);
    const lastDownloadCall = fetchImpl.mock.calls[fetchImpl.mock.calls.length - 1];
    expect(lastDownloadCall[1]?.body).toBe(
      JSON.stringify({ fids: ['f_ok'], speedup_session: '', token: 'tok_after_logout' })
    );

    // Clear cache via logout then verify code 31001 throws AUTH_REQUIRED without leaking secrets
    await driver.logout();
    tokenPhase = 'auth31001';
    let err31001: Error | undefined;
    try {
      await driver.getDownloadLink(entry);
    } catch (err) {
      err31001 = err as Error;
    }
    expect(err31001).toMatchObject({ code: 'AUTH_REQUIRED', retryable: false });
    expect(err31001?.message).not.toContain('SECRET_COOKIE_VAL');
    expect(err31001?.message).not.toContain('SECRET_PUUS_VAL');
    expect(err31001?.message).not.toContain('SECRET_SOCIAL_TOKEN_XYZ');

    // Verify HTTP 401 on acquire_dl_token also throws AUTH_REQUIRED without leaking secrets
    tokenPhase = 'http401';
    let err401: Error | undefined;
    try {
      await driver.getDownloadLink(entry);
    } catch (err) {
      err401 = err as Error;
    }
    expect(err401).toMatchObject({ code: 'AUTH_REQUIRED', retryable: false });
    expect(err401?.message).not.toContain('SECRET_COOKIE_VAL');
    expect(err401?.message).not.toContain('SECRET_PUUS_VAL');
    expect(err401?.message).not.toContain('SECRET_SOCIAL_TOKEN_XYZ');
  });

  it('gracefully falls back to empty token if acquire_dl_token returns transient non-auth error and clears cache on file/download failure', async () => {
    const cookie = '__pus=ok; __puus=ok2';
    const entry = makeFileEntry('f_ok', 'setup.exe', 256);

    // Case 1: HTTP 500 from acquire_dl_token -> falls back to token: ''
    const fetch500 = vi.fn().mockImplementation(async (url: string) => {
      if (url === QUARK_SOCIAL_TOKEN_URL) {
        return jsonResponse({ message: 'internal error' }, 500);
      }
      return jsonResponse({
        status: 200,
        code: 0,
        data: [
          {
            fid: 'f_ok',
            file_name: 'setup.exe',
            size: 256,
            download_url: 'https://fc-cdn.quark.cn/file/setup.exe?auth=500'
          }
        ]
      });
    });
    const driver500 = new QuarkDriver({
      getCookieHeader: vi.fn().mockResolvedValue(cookie),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl: fetch500
    });
    const link500 = await driver500.getDownloadLink(entry);
    expect(link500.url).toBe('https://fc-cdn.quark.cn/file/setup.exe?auth=500');
    expect(fetch500).toHaveBeenCalledWith(
      QUARK_DOWNLOAD_URL,
      expect.objectContaining({
        body: JSON.stringify({ fids: ['f_ok'], speedup_session: '', token: '' })
      })
    );

    // Case 2: network rejection from acquire_dl_token -> falls back to token: ''
    const fetchNetErr = vi.fn().mockImplementation(async (url: string) => {
      if (url === QUARK_SOCIAL_TOKEN_URL) {
        throw new Error('ECONNRESET');
      }
      return jsonResponse({
        status: 200,
        code: 0,
        data: [
          {
            fid: 'f_ok',
            file_name: 'setup.exe',
            size: 256,
            download_url: 'https://fc-cdn.quark.cn/file/setup.exe?auth=net'
          }
        ]
      });
    });
    const driverNetErr = new QuarkDriver({
      getCookieHeader: vi.fn().mockResolvedValue(cookie),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl: fetchNetErr
    });
    const linkNetErr = await driverNetErr.getDownloadLink(entry);
    expect(linkNetErr.url).toBe('https://fc-cdn.quark.cn/file/setup.exe?auth=net');
    expect(fetchNetErr).toHaveBeenCalledWith(
      QUARK_DOWNLOAD_URL,
      expect.objectContaining({
        body: JSON.stringify({ fids: ['f_ok'], speedup_session: '', token: '' })
      })
    );

    // Case 3: file/download throws after cached token was used -> invalidates cache so next call re-fetches token
    let tokenSeq = 0;
    let downloadCallCount = 0;
    const fetchDlFail = vi.fn().mockImplementation(async (url: string) => {
      if (url === QUARK_SOCIAL_TOKEN_URL) {
        tokenSeq += 1;
        return jsonResponse({
          status: 200,
          code: 0,
          data: { token: `tok_seq_${tokenSeq}`, expired_timestamp: Date.now() + 600_000 }
        });
      }
      downloadCallCount += 1;
      if (downloadCallCount === 2) {
        return jsonResponse({ status: 500, code: 50000 }, 500);
      }
      return jsonResponse({
        status: 200,
        code: 0,
        data: [
          {
            fid: 'f_ok',
            file_name: 'setup.exe',
            size: 256,
            download_url: `https://fc-cdn.quark.cn/file/setup.exe?n=${downloadCallCount}`
          }
        ]
      });
    });
    const driverDlFail = new QuarkDriver({
      getCookieHeader: vi.fn().mockResolvedValue(cookie),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl: fetchDlFail
    });

    // 1st call caches tok_seq_1
    await driverDlFail.getDownloadLink(entry);
    expect(tokenSeq).toBe(1);

    // 2nd call uses cached tok_seq_1, file/download fails -> must clear cache
    await expect(driverDlFail.getDownloadLink(entry)).rejects.toMatchObject({ code: 'UPSTREAM' });
    expect(tokenSeq).toBe(1);

    // 3rd call must fetch a fresh token tok_seq_2
    await driverDlFail.getDownloadLink(entry);
    expect(tokenSeq).toBe(2);
    const lastCall = fetchDlFail.mock.calls[fetchDlFail.mock.calls.length - 1];
    expect(lastCall[0]).toBe(QUARK_DOWNLOAD_URL);
    expect(lastCall[1]?.body).toBe(
      JSON.stringify({ fids: ['f_ok'], speedup_session: '', token: 'tok_seq_2' })
    );
  });

  it('does not cache social token when expired_timestamp is missing and rejects control chars in token', async () => {
    const cookie = '__pus=ok; __puus=ok2';
    const entry = makeFileEntry('f_ok', 'setup.exe', 128);
    let tokenCalls = 0;

    const fetchMissingExp = vi.fn().mockImplementation(async (url: string) => {
      if (url === QUARK_SOCIAL_TOKEN_URL) {
        tokenCalls += 1;
        return jsonResponse({
          status: 200,
          code: 0,
          data: { token: tokenCalls === 1 ? 'tok_no_exp' : 'bad\r\ntok' }
        });
      }
      return jsonResponse({
        status: 200,
        code: 0,
        data: [
          {
            fid: 'f_ok',
            file_name: 'setup.exe',
            size: 128,
            download_url: 'https://fc-cdn.quark.cn/file/setup.exe?auth=1'
          }
        ]
      });
    });

    const driver = new QuarkDriver({
      getCookieHeader: vi.fn().mockResolvedValue(cookie),
      hasAuthCookies: vi.fn().mockResolvedValue(true),
      fetchImpl: fetchMissingExp
    });

    await driver.getDownloadLink(entry);
    expect(tokenCalls).toBe(1);
    expect(fetchMissingExp.mock.calls[1][1]?.body).toBe(
      JSON.stringify({ fids: ['f_ok'], speedup_session: '', token: 'tok_no_exp' })
    );

    // Not cached because expired_timestamp was missing; second call fetches again and ignores control-char token
    await driver.getDownloadLink(entry);
    expect(tokenCalls).toBe(2);
    expect(fetchMissingExp.mock.calls[3][1]?.body).toBe(
      JSON.stringify({ fids: ['f_ok'], speedup_session: '', token: '' })
    );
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
