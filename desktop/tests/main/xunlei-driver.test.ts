import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeXunleiCaptchaSign,
  XUNLEI_CAPTCHA_SALTS,
  XunleiDriver,
  type XunleiCredentials
} from '../../src/main/drivers/xunlei-driver';
import type { DriverFetch } from '../../src/main/drivers/types';

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(body)
  };
}

function createCredsStore(initial: XunleiCredentials | null) {
  let current = initial;
  return {
    getCredentials: vi.fn(() => current),
    saveCredentials: vi.fn(async (next: XunleiCredentials) => {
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

describe('computeXunleiCaptchaSign', () => {
  it('computes deterministic 12-layer MD5 signature with 1. prefix', () => {
    const customSalts = ['saltA', 'saltB', 'saltC'];
    let expected = 'cid1.0pan.xunlei.comdev1231700000000000';
    for (const salt of customSalts) {
      expected = createHash('md5').update(expected + salt).digest('hex');
    }
    expect(
      computeXunleiCaptchaSign(
        'cid',
        '1.0',
        'pan.xunlei.com',
        'dev123',
        '1700000000000',
        customSalts
      )
    ).toBe(`1.${expected}`);

    // Default uses the 12 userscript salts
    expect(XUNLEI_CAPTCHA_SALTS).toHaveLength(12);
    const defaultSig = computeXunleiCaptchaSign(
      'Xclient',
      '1.92.62',
      'pan.xunlei.com',
      'a'.repeat(32),
      '1700000000000'
    );
    expect(defaultSig).toMatch(/^1\.[0-9a-f]{32}$/);
  });
});

describe('XunleiDriver', () => {
  it('reports metadata, auth status, and rejects unauthenticated requests', async () => {
    const store = createCredsStore(null);
    const driver = new XunleiDriver({
      ...store,
      fetchImpl: vi.fn() as unknown as DriverFetch
    });

    expect(driver.id).toBe('xunlei');
    expect(driver.panId).toBe('xunlei');
    expect(driver.name).toBe('迅雷云盘');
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

  it('lists directories with safe query params, headers, sorting, and cursor pagination', async () => {
    const store = createCredsStore({
      accessToken: 'xl_tok_1',
      tokenType: 'Bearer',
      captchaToken: 'xl_cap_1',
      deviceId: 'dev_32_chars_0000000000000000000'
    });
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        files: [
          {
            id: 'file_1',
            kind: 'drive#file',
            name: 'movie.mkv',
            size: '4096',
            modified_time: '2025-05-01T12:00:00.000Z',
            parent_id: 'folder_a'
          },
          {
            id: 'file_2',
            kind: 'drive#file',
            name: 'notes.txt',
            size: 128,
            modified_time: '2025-05-02T00:00:00.000Z',
            parent_id: 'folder_a'
          },
          {
            id: 'sub_1',
            kind: 'drive#folder',
            name: '字幕',
            size: '0',
            modified_time: '2025-05-03T00:00:00.000Z',
            parent_id: 'folder_a'
          }
        ],
        next_page_token: 'next_tok_9'
      })
    );

    const driver = new XunleiDriver({ ...store, fetchImpl });

    await expect(driver.listDir({ dirId: '../evil' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });

    const res = await driver.listDir({
      dirId: 'folder_a',
      path: '/影视',
      cursor: 'page_2',
      pageSize: 999,
      query: 'a"b\\c'
    });

    const calledUrl = new URL(fetchImpl.mock.calls[0][0] as string);
    expect(calledUrl.origin + calledUrl.pathname).toBe('https://api-pan.xunlei.com/drive/v1/files');
    expect(calledUrl.searchParams.get('parent_id')).toBe('folder_a');
    expect(calledUrl.searchParams.get('limit')).toBe('200');
    expect(calledUrl.searchParams.get('page_token')).toBe('page_2');
    expect(JSON.parse(calledUrl.searchParams.get('filters') || '{}')).toEqual({
      trashed: { eq: false },
      name: { contains: 'a"b\\c' }
    });
    expect(fetchImpl.mock.calls[0][1]?.headers).toEqual({
      Authorization: 'Bearer xl_tok_1',
      'X-Captcha-Token': 'xl_cap_1',
      'X-Device-Id': 'dev_32_chars_0000000000000000000',
      Accept: 'application/json'
    });

    expect(res.items.map((i) => i.name)).toEqual(['字幕', 'movie.mkv', 'notes.txt']);
    expect(res.items[0]).toMatchObject({ id: 'sub_1', isDir: true, sizeBytes: 0, panId: 'xunlei' });
    expect(res.items[1]).toMatchObject({
      id: 'file_1',
      isDir: false,
      sizeBytes: 4096,
      updatedAt: Date.parse('2025-05-01T12:00:00.000Z'),
      path: '/影视/movie.mkv'
    });
    expect(res.items[2].sizeBytes).toBe(128);
    expect(res.hasMore).toBe(true);
    expect(res.nextCursor).toBe('next_tok_9');
    expect(res.breadcrumbs).toEqual([
      { label: '全部文件', path: '/', dirId: '' },
      { label: '影视', path: '/影视', dirId: 'folder_a' }
    ]);
  });

  it('refreshes captcha token once on error_code 9, saves credentials, and retries', async () => {
    const store = createCredsStore({
      accessToken: 'xl_tok_1',
      clientId: 'client_xyz',
      userId: 'user_42',
      deviceId: '0123456789abcdef0123456789abcdef',
      captchaToken: 'stale_cap'
    });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error_code: 9, error: 'captcha_invalid' }, 400))
      .mockResolvedValueOnce(
        jsonResponse({
          captcha_token: 'fresh_cap_99',
          expires_in: 300
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          files: [],
          next_page_token: ''
        })
      );

    const driver = new XunleiDriver({ ...store, fetchImpl });
    const res = await driver.listDir();

    expect(res.items).toEqual([]);
    expect(res.hasMore).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl.mock.calls[1][0]).toBe('https://xluser-ssl.xunlei.com/v1/shield/captcha/init');
    const initBody = JSON.parse(fetchImpl.mock.calls[1][1]?.body as string);
    expect(initBody.client_id).toBe('client_xyz');
    expect(initBody.device_id).toBe('0123456789abcdef0123456789abcdef');
    expect(initBody.meta.captcha_sign).toMatch(/^1\.[0-9a-f]{32}$/);
    expect(initBody.meta.user_id).toBe('user_42');
    expect(fetchImpl.mock.calls[2][1]?.headers?.['X-Captcha-Token']).toBe('fresh_cap_99');
    expect(store.saveCredentials).toHaveBeenCalledTimes(1);
    expect(store.getCurrent()?.captchaToken).toBe('fresh_cap_99');
    expect(typeof store.getCurrent()?.captchaExpiresAt).toBe('number');
  });

  it('aborts captcha refresh without looping when interactive url returned, init fails, or retry still returns 9', async () => {
    const baseCreds: XunleiCredentials = {
      accessToken: 'SECRET_XL_TOK',
      clientId: 'client_xyz',
      deviceId: '0123456789abcdef0123456789abcdef',
      captchaToken: 'stale_cap'
    };

    // Interactive captcha URL returned
    const interactiveFetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error_code: 9 }, 400))
      .mockResolvedValueOnce(
        jsonResponse({ url: 'https://verify.xunlei.com/captcha?token=1' })
      );
    const d1 = new XunleiDriver({
      getCredentials: () => baseCreds,
      fetchImpl: interactiveFetch
    });
    await expect(d1.listDir()).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      retryable: false,
      message: '迅雷云盘需要重新验证，请重新登录或在顶栏切换网页兼容模式'
    });
    expect(interactiveFetch).toHaveBeenCalledTimes(2);

    // Retry still returns error_code 9 -> must NOT loop
    const loopFetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error_code: 9 }, 400))
      .mockResolvedValueOnce(jsonResponse({ captcha_token: 'fresh_cap' }))
      .mockResolvedValueOnce(jsonResponse({ error_code: 9 }, 400));
    const d2 = new XunleiDriver({
      getCredentials: () => baseCreds,
      fetchImpl: loopFetch
    });
    await expect(d2.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED', retryable: false });
    expect(loopFetch).toHaveBeenCalledTimes(3);

    // Missing deviceId -> no refresh attempt
    const noDeviceFetch = vi.fn().mockResolvedValueOnce(jsonResponse({ error_code: 9 }, 400));
    const d3 = new XunleiDriver({
      getCredentials: () => ({ accessToken: 'SECRET_XL_TOK', clientId: 'client_xyz' }),
      fetchImpl: noDeviceFetch
    });
    await expect(d3.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED', retryable: false });
    expect(noDeviceFetch).toHaveBeenCalledTimes(1);
  });

  it('resolves download link with empty headers, validates HTTPS mirrors, and rejects unsafe URLs', async () => {
    const store = createCredsStore({
      accessToken: 'SECRET_AUTH',
      captchaToken: 'SECRET_CAP',
      deviceId: 'SECRET_DEV'
    });
    const entry = {
      id: 'xl_file_1',
      name: 'archive.zip',
      path: '/archive.zip',
      isDir: false,
      sizeBytes: 1000,
      updatedAt: 0,
      panId: 'xunlei' as const,
      driverId: 'xunlei'
    };

    const driver = new XunleiDriver({
      ...store,
      fetchImpl: vi.fn().mockResolvedValue(
        jsonResponse({
          web_content_link: 'https://vod001.xunlei.com/dl/archive.zip?sig=1',
          size: '2048',
          mirrors: [
            'https://cdn.sandai.net/dl/archive.zip?sig=2',
            'https://evil.example.com/archive.zip',
            'http://vod002.xlpan.com/insecure.zip',
            'https://oss.aliyuncs.com/archive.zip?sig=3',
            'https://vod001.xunlei.com/dl/archive.zip?sig=1'
          ]
        })
      )
    });

    await expect(driver.getDownloadLink({ ...entry, isDir: true })).rejects.toMatchObject({
      code: 'UNSUPPORTED'
    });
    await expect(driver.getDownloadLink({ ...entry, id: '' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });

    const link = await driver.getDownloadLink(entry);
    expect(link).toEqual({
      url: 'https://vod001.xunlei.com/dl/archive.zip?sig=1',
      filename: 'archive.zip',
      sizeBytes: 2048,
      headers: {},
      mirrorUrls: [
        'https://cdn.sandai.net/dl/archive.zip?sig=2',
        'https://oss.aliyuncs.com/archive.zip?sig=3'
      ],
      sourceRef: { panId: 'xunlei', fileId: 'xl_file_1', scope: 'drive' },
      panId: 'xunlei'
    });
    expect(link.headers.Authorization).toBeUndefined();
    expect(link.headers['X-Captcha-Token']).toBeUndefined();
    expect(link.headers['X-Device-Id']).toBeUndefined();

    // Reject unsafe main URLs
    for (const badUrl of [
      'http://vod001.xunlei.com/archive.zip',
      'https://evil.example.com/archive.zip',
      'https://127.0.0.1/archive.zip'
    ]) {
      const badDriver = new XunleiDriver({
        ...store,
        fetchImpl: vi.fn().mockResolvedValue(jsonResponse({ web_content_link: badUrl }))
      });
      await expect(badDriver.getDownloadLink(entry)).rejects.toMatchObject({
        code: 'INVALID_RESPONSE'
      });
    }
  });

  it('maps HTTP errors, enforces timeout on body parsing, and supports logout', async () => {
    vi.useFakeTimers();
    const store = createCredsStore({ accessToken: 'SECRET_TOK' });

    for (const [status, expectedCode] of [
      [401, 'AUTH_REQUIRED'],
      [403, 'FORBIDDEN'],
      [404, 'NOT_FOUND'],
      [429, 'RATE_LIMITED'],
      [502, 'UPSTREAM']
    ] as const) {
      const d = new XunleiDriver({
        ...store,
        fetchImpl: vi.fn().mockResolvedValue(jsonResponse({ message: 'SECRET_TOK' }, status))
      });
      let err: Error | undefined;
      try {
        await d.listDir();
      } catch (e) {
        err = e as Error;
      }
      expect(err).toMatchObject({ code: expectedCode });
      expect(err?.message).not.toContain('SECRET_TOK');
    }

    let aborted = false;
    const timeoutDriver = new XunleiDriver({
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
