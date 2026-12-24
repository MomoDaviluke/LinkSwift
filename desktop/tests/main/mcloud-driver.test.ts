import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  McloudDriver,
  computeMcloudSign
} from '../../src/main/drivers/mcloud-driver';
import type { DriverFetch } from '../../src/main/drivers/types';
import type { NativeFileEntry } from '../../src/shared/types';

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(body)
  };
}

function makeFileEntry(overrides: Partial<NativeFileEntry> = {}): NativeFileEntry {
  return {
    id: 'file_mcloud_01',
    name: 'video.mkv',
    path: '/video.mkv',
    isDir: false,
    sizeBytes: 8192,
    updatedAt: 1700000000000,
    parentId: '/',
    panId: 'mcloud',
    driverId: 'mcloud',
    ...overrides
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('computeMcloudSign', () => {
  it('computes UTC+8 timestamp, clean 16-char alphanumeric key, and exact MD5 signature', () => {
    const body = { fileId: 'abc123' };
    const now = new Date('2025-05-01T18:30:45.000Z'); // UTC+8 -> 2025-05-02 02:30:45
    const result = computeMcloudSign(body, now, 'TestKey123456789');

    expect(result.time).toBe('2025-05-02 02:30:45');
    expect(result.key).toBe('TestKey123456789');

    const sorted = encodeURIComponent(JSON.stringify(body).replace(/\s*/g, ''))
      .split('')
      .sort()
      .join('');
    const bodyHash = createHash('md5')
      .update(Buffer.from(sorted, 'utf8').toString('base64'), 'utf8')
      .digest('hex');
    const metaHash = createHash('md5')
      .update('2025-05-02 02:30:45:TestKey123456789', 'utf8')
      .digest('hex');
    const expectedSign = createHash('md5')
      .update(bodyHash + metaHash, 'utf8')
      .digest('hex')
      .toUpperCase();

    expect(result.sign).toBe(expectedSign);
    expect(result.headerValue).toBe(`2025-05-02 02:30:45,TestKey123456789,${expectedSign}`);

    // Random key check: clean 16-char alphanumeric, never starts with "undefined"
    const random = computeMcloudSign(body, now);
    expect(random.key).toMatch(/^[A-Za-z0-9]{16}$/);
    expect(random.key.startsWith('undefined')).toBe(false);
    expect(random.headerValue).toBe(`${random.time},${random.key},${random.sign}`);
  });
});

describe('McloudDriver', () => {
  it('exposes metadata, reports auth status, and rejects when authorization cookie is missing', async () => {
    let cookie = 'foo=bar';
    const driver = new McloudDriver({
      getCookieHeader: async () => cookie,
      fetchImpl: vi.fn() as unknown as DriverFetch
    });

    expect(driver.id).toBe('mcloud');
    expect(driver.panId).toBe('mcloud');
    expect(driver.name).toBe('移动云盘');
    expect(driver.capabilities).toEqual({
      browse: true,
      search: true,
      directDownload: true,
      shareResolve: false,
      authKind: 'cookie'
    });

    expect(await driver.getAuthStatus()).toMatchObject({ authenticated: false, mode: 'native' });
    await expect(driver.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });

    cookie = 'foo=bar; authorization=Basic_tok_123';
    expect(await driver.getAuthStatus()).toMatchObject({ authenticated: true, mode: 'native' });
  });

  it('rejects control chars in authorization cookie and invalid dirId values', async () => {
    const driver = new McloudDriver({
      getCookieHeader: async () => 'authorization=bad\r\nheader',
      fetchImpl: vi.fn() as unknown as DriverFetch
    });
    await expect(driver.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });

    const validCookieDriver = new McloudDriver({
      getCookieHeader: async () => 'authorization=ok_token',
      fetchImpl: vi.fn() as unknown as DriverFetch
    });
    await expect(validCookieDriver.listDir({ dirId: '../evil' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });
    await expect(validCookieDriver.listDir({ dirId: 'a\nb' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });
  });

  it('lists directory and searches with signed headers, cursor pagination, and mixed ID fields', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        success: true,
        data: {
          nextPageCursor: 'cursor_next_1',
          items: [
            {
              contentID: 'c_file_1',
              name: 'notes.md',
              type: 'file',
              size: 512,
              updatedAt: '2025-03-01T12:00:00Z',
              parentFileId: '/'
            },
            {
              fileId: 'f_dir_1',
              name: 'Backup',
              type: 'folder',
              updatedAt: '2025-03-02T12:00:00Z',
              parentFileId: '/'
            },
            {
              contentId: 'c_file_2',
              contentName: 'song.flac',
              type: 'file',
              contentSize: 10240,
              parentFileId: '/'
            }
          ]
        }
      })
    );

    const driver = new McloudDriver({
      getCookieHeader: async () => 'other=1; authorization=Bearer_mcloud_xyz',
      fetchImpl
    });

    const result = await driver.listDir({
      cursor: 'cursor_prev_0',
      pageSize: 50,
      orderBy: 'size',
      orderDir: 'desc',
      query: 'song'
    });

    expect(fetchImpl.mock.calls[0][0]).toBe('https://personal-kd-njs.yun.139.com/hcy/file/list');
    const reqBody = JSON.parse(fetchImpl.mock.calls[0][1]?.body as string);
    expect(reqBody).toEqual({
      parentFileId: '/',
      pageInfo: { pageSize: 50, pageCursor: 'cursor_prev_0' },
      orderBy: 'size',
      orderDirection: 'DESC',
      imageThumbnailStyleList: [],
      keyword: 'song'
    });

    const headers = fetchImpl.mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers).toMatchObject({
      Authorization: 'Bearer_mcloud_xyz',
      Caller: 'web',
      'CMS-DEVICE': 'default',
      'Mcloud-Channel': '1000101',
      'Mcloud-Client': '10701',
      'Mcloud-Version': '7.14.0'
    });
    expect(headers['Mcloud-Sign']).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},[A-Za-z0-9]{16},[A-F0-9]{32}$/);

    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBe('cursor_next_1');
    expect(result.items.map((i) => ({ id: i.id, name: i.name, isDir: i.isDir }))).toEqual([
      { id: 'f_dir_1', name: 'Backup', isDir: true },
      { id: 'c_file_1', name: 'notes.md', isDir: false },
      { id: 'c_file_2', name: 'song.flac', isDir: false }
    ]);
    expect(result.items[2].sizeBytes).toBe(10240);
  });

  it('resolves download link from data.url and data.cdnUrl, validates host, and drops credentials', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: { url: 'https://cdn.mcloud.139.com/dl/video.mkv?t=1' }
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: { cdnUrl: 'https://oss.aliyuncs.com/mcloud/video.mkv' }
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: { url: 'https://evil.example.net/steal' }
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: { url: 'http://cdn.139.com/insecure' }
        })
      );

    const driver = new McloudDriver({
      getCookieHeader: async () => 'authorization=secret_auth',
      fetchImpl
    });

    await expect(driver.getDownloadLink(makeFileEntry({ isDir: true }))).rejects.toMatchObject({
      code: 'UNSUPPORTED'
    });
    await expect(driver.getDownloadLink(makeFileEntry({ id: '../bad' }))).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });

    const link1 = await driver.getDownloadLink(makeFileEntry());
    expect(fetchImpl.mock.calls[0][0]).toBe(
      'https://personal-kd-njs.yun.139.com/hcy/file/getDownloadUrl'
    );
    expect(JSON.parse(fetchImpl.mock.calls[0][1]?.body as string)).toEqual({
      fileId: 'file_mcloud_01'
    });
    expect(link1).toEqual({
      url: 'https://cdn.mcloud.139.com/dl/video.mkv?t=1',
      filename: 'video.mkv',
      sizeBytes: 8192,
      headers: {},
      sourceRef: { panId: 'mcloud', fileId: 'file_mcloud_01', scope: 'drive' },
      panId: 'mcloud'
    });

    const link2 = await driver.getDownloadLink(makeFileEntry());
    expect(link2.url).toBe('https://oss.aliyuncs.com/mcloud/video.mkv');
    expect(link2.headers).toEqual({});

    await expect(driver.getDownloadLink(makeFileEntry())).rejects.toMatchObject({
      code: 'INVALID_RESPONSE'
    });
    await expect(driver.getDownloadLink(makeFileEntry())).rejects.toMatchObject({
      code: 'INVALID_RESPONSE'
    });
  });

  it('maps error statuses and success=false properly', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ code: 401 }, 401))
      .mockResolvedValueOnce(jsonResponse({ code: '401', success: false }))
      .mockResolvedValueOnce(jsonResponse({}, 403))
      .mockResolvedValueOnce(jsonResponse({}, 429))
      .mockResolvedValueOnce(jsonResponse({ success: false }));

    const driver = new McloudDriver({
      getCookieHeader: async () => 'authorization=tok',
      fetchImpl
    });

    await expect(driver.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(driver.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(driver.listDir()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(driver.listDir()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await expect(driver.listDir()).rejects.toMatchObject({ code: 'UPSTREAM' });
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

    const driver = new McloudDriver({
      getCookieHeader: async () => 'authorization=tok',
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

  it('calls clearAuthCookies on logout', async () => {
    const clearAuthCookies = vi.fn(async () => {});
    const driver = new McloudDriver({
      getCookieHeader: async () => 'authorization=tok',
      clearAuthCookies,
      fetchImpl: vi.fn() as unknown as DriverFetch
    });

    expect(await driver.logout()).toBe(true);
    expect(clearAuthCookies).toHaveBeenCalledTimes(1);
  });
});
