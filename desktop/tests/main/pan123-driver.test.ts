import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Pan123Driver,
  type Pan123Credentials
} from '../../src/main/drivers/pan123-driver';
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
    id: '10001',
    name: 'archive.zip',
    path: '/archive.zip',
    isDir: false,
    sizeBytes: 4096,
    updatedAt: 1700000000000,
    parentId: '0',
    panId: 'pan123',
    driverId: 'pan123',
    ...overrides
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Pan123Driver', () => {
  it('reports auth status and rejects unauthenticated requests', async () => {
    let creds: Pan123Credentials | null = null;
    const fetchImpl = vi.fn() as unknown as DriverFetch;
    const driver = new Pan123Driver({
      getCredentials: () => creds,
      fetchImpl
    });

    expect(driver.id).toBe('pan123');
    expect(driver.panId).toBe('pan123');
    expect(driver.name).toBe('123 云盘');
    expect(driver.capabilities).toEqual({
      browse: true,
      search: true,
      directDownload: true,
      shareResolve: false,
      authKind: 'token'
    });

    expect(await driver.getAuthStatus()).toMatchObject({ authenticated: false, mode: 'native' });
    await expect(driver.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(driver.getDownloadLink(makeFileEntry())).rejects.toMatchObject({
      code: 'AUTH_REQUIRED'
    });

    creds = { authorToken: 'tok_123', loginUuid: 'uuid_abc' };
    expect(await driver.getAuthStatus()).toMatchObject({ authenticated: true, mode: 'native' });
  });

  it('rejects invalid dirId and path traversal', async () => {
    const driver = new Pan123Driver({
      getCredentials: () => ({ authorToken: 'tok_123' }),
      fetchImpl: vi.fn() as unknown as DriverFetch
    });

    await expect(driver.listDir({ dirId: '../evil' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });
    await expect(driver.listDir({ dirId: 'abc123' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });
    await expect(driver.listDir({ path: '/foo/../bar' })).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });
  });

  it('lists directories with expected query params, headers, sorting, pagination, and caches metadata', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            Next: '42',
            InfoList: [
              {
                FileId: 2001,
                FileName: 'movie.mp4',
                Type: 0,
                Size: 98765,
                UpdateAt: '2025-02-01T10:20:30Z',
                ParentFileId: 0,
                Etag: 'etag_movie',
                S3KeyFlag: 's3_movie'
              },
              {
                FileId: 1002,
                FileName: 'Videos',
                Type: 1,
                Size: 0,
                UpdateAt: '2025-02-02T00:00:00Z',
                ParentFileId: 0,
                Etag: '',
                S3KeyFlag: ''
              }
            ]
          }
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            DownloadUrl: 'https://cdn.123pan.com/files/movie.mp4?token=ok'
          }
        })
      );

    const driver = new Pan123Driver({
      getCredentials: () => ({ authorToken: 'pan123_tok', loginUuid: 'uuid-999' }),
      fetchImpl
    });

    const result = await driver.listDir({
      page: 2,
      pageSize: 50,
      orderBy: 'time',
      orderDir: 'desc',
      query: 'movie'
    });

    const calledUrl = new URL(fetchImpl.mock.calls[0][0] as string);
    expect(`${calledUrl.origin}${calledUrl.pathname}`).toBe(
      'https://www.123pan.com/b/api/file/list/new'
    );
    expect(calledUrl.searchParams.get('driveId')).toBe('0');
    expect(calledUrl.searchParams.get('limit')).toBe('50');
    expect(calledUrl.searchParams.get('next')).toBe('0');
    expect(calledUrl.searchParams.get('orderBy')).toBe('update_time');
    expect(calledUrl.searchParams.get('orderDirection')).toBe('desc');
    expect(calledUrl.searchParams.get('parentFileId')).toBe('0');
    expect(calledUrl.searchParams.get('trashed')).toBe('false');
    expect(calledUrl.searchParams.get('SearchData')).toBe('movie');
    expect(calledUrl.searchParams.get('Page')).toBe('2');
    expect(calledUrl.searchParams.get('OnlyLookAbnormalFile')).toBe('0');

    expect(fetchImpl.mock.calls[0][1]?.headers).toMatchObject({
      Authorization: 'Bearer pan123_tok',
      Platform: 'web',
      'App-Version': '323',
      LoginUuid: 'uuid-999',
      Accept: 'application/json'
    });

    expect(result.hasMore).toBe(true);
    expect(result.nextPage).toBe(3);
    expect(result.nextCursor).toBe('42');
    expect(result.items.map((item) => item.name)).toEqual(['Videos', 'movie.mp4']);
    expect(result.items[0].isDir).toBe(true);
    expect(result.items[1].isDir).toBe(false);
    expect(result.items[1].sizeBytes).toBe(98765);

    const link = await driver.getDownloadLink(result.items[1]);
    expect(fetchImpl.mock.calls[1][0]).toBe('https://api.123pan.cn/api/v2/file/download_info');
    expect(JSON.parse(fetchImpl.mock.calls[1][1]?.body as string)).toEqual({
      driveId: 0,
      etag: 'etag_movie',
      fileId: 2001,
      s3keyFlag: 's3_movie',
      type: 0,
      fileName: 'movie.mp4',
      size: 98765
    });
    expect(link).toEqual({
      url: 'https://cdn.123pan.com/files/movie.mp4?token=ok',
      filename: 'movie.mp4',
      sizeBytes: 98765,
      headers: {},
      sourceRef: { panId: 'pan123', fileId: '2001', scope: 'drive' },
      panId: 'pan123'
    });
  });

  it('handles lowercase infoList and pagination end when Next is -1 or 0', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            next: '-1',
            infoList: [
              { fileId: '501', fileName: 'readme.txt', type: 0, size: 12 }
            ]
          }
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            Next: '0',
            InfoList: [
              { FileId: 502, FileName: 'last.txt', Type: 0, Size: 24 }
            ]
          }
        })
      );

    const driver = new Pan123Driver({
      getCredentials: () => ({ authorToken: 'tok' }),
      fetchImpl
    });

    const result = await driver.listDir({ pageSize: 10 });
    expect(result.hasMore).toBe(false);
    expect(result.nextPage).toBeUndefined();
    expect(result.items).toHaveLength(1);
    expect(result.items[0].id).toBe('501');

    const resultZero = await driver.listDir({ pageSize: 1, cursor: '9' });
    const zeroUrl = new URL(fetchImpl.mock.calls[1][0] as string);
    expect(zeroUrl.searchParams.get('next')).toBe('9');
    // Terminal Next: '0' MUST return hasMore: false even on a FULL page (rawList.length === pageSize)
    expect(resultZero.items).toHaveLength(1);
    expect(resultZero.hasMore).toBe(false);
    expect(resultZero.nextPage).toBeUndefined();
    expect(resultZero.nextCursor).toBeUndefined();
  });

  it('extracts download URL from dispatchList + downloadPath and prefers decoded base64 params URL', async () => {
    const realUrl = 'https://dl.123684.com/real/file.bin?exp=999';
    const encodedParams = Buffer.from(realUrl, 'utf8').toString('base64');
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            dispatchList: [{ prefix: 'https://dispatch.123pan.cn' }],
            downloadPath: `/redirect?params=${encodeURIComponent(encodedParams)}`
          }
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            downloadUrl: 'https://files.cjjd19.com/direct.zip'
          }
        })
      );

    const driver = new Pan123Driver({
      getCredentials: () => ({ authorToken: 'tok_x', loginUuid: 'uuid_x' }),
      fetchImpl
    });

    const first = await driver.getDownloadLink(makeFileEntry({ id: '99' }));
    expect(first.url).toBe(realUrl);
    expect(first.headers).toEqual({});
    // Fallback payload when metadata is not cached
    expect(JSON.parse(fetchImpl.mock.calls[0][1]?.body as string)).toEqual({
      driveId: 0,
      etag: '',
      fileId: 99,
      s3keyFlag: '',
      type: 0,
      fileName: 'archive.zip',
      size: 4096
    });

    const second = await driver.getDownloadLink(makeFileEntry({ id: '100' }));
    expect(second.url).toBe('https://files.cjjd19.com/direct.zip');
    expect(second.headers).toEqual({});
  });

  it('rejects folders, invalid file IDs, untrusted hosts, HTTP URLs, and localhost URLs', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ code: 0, data: { DownloadUrl: 'https://evil.example.com/a.bin' } })
      )
      .mockResolvedValueOnce(
        jsonResponse({ code: 0, data: { DownloadUrl: 'http://cdn.123pan.com/a.bin' } })
      )
      .mockResolvedValueOnce(
        jsonResponse({ code: 0, data: { DownloadUrl: 'https://127.0.0.1/a.bin' } })
      );

    const driver = new Pan123Driver({
      getCredentials: () => ({ authorToken: 'tok' }),
      fetchImpl
    });

    await expect(driver.getDownloadLink(makeFileEntry({ isDir: true }))).rejects.toMatchObject({
      code: 'UNSUPPORTED'
    });
    await expect(driver.getDownloadLink(makeFileEntry({ id: 'bad-id' }))).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });
    await expect(driver.getDownloadLink(makeFileEntry())).rejects.toMatchObject({
      code: 'INVALID_RESPONSE'
    });
    await expect(driver.getDownloadLink(makeFileEntry())).rejects.toMatchObject({
      code: 'INVALID_RESPONSE'
    });
    await expect(driver.getDownloadLink(makeFileEntry())).rejects.toMatchObject({
      code: 'INVALID_RESPONSE'
    });
  });

  it('evicts oldest entries when metadata cache exceeds 2000 items', async () => {
    const items = Array.from({ length: 2005 }, (_, i) => ({
      FileId: i + 1,
      FileName: `f_${i + 1}.bin`,
      Type: 0,
      Size: 100,
      Etag: `etag_${i + 1}`,
      S3KeyFlag: `s3_${i + 1}`
    }));

    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ code: 0, data: { Next: '-1', InfoList: items } }))
      .mockResolvedValueOnce(
        jsonResponse({ code: 0, data: { DownloadUrl: 'https://cdn.123pan.com/1' } })
      )
      .mockResolvedValueOnce(
        jsonResponse({ code: 0, data: { DownloadUrl: 'https://cdn.123pan.com/2005' } })
      );

    const driver = new Pan123Driver({
      getCredentials: () => ({ authorToken: 'tok' }),
      fetchImpl
    });

    await driver.listDir({ pageSize: 200 });

    await driver.getDownloadLink(makeFileEntry({ id: '1', name: 'f_1.bin', sizeBytes: 100 }));
    expect(JSON.parse(fetchImpl.mock.calls[1][1]?.body as string)).toMatchObject({
      etag: '',
      s3keyFlag: ''
    });

    await driver.getDownloadLink(makeFileEntry({ id: '2005', name: 'f_2005.bin', sizeBytes: 100 }));
    expect(JSON.parse(fetchImpl.mock.calls[2][1]?.body as string)).toMatchObject({
      etag: 'etag_2005',
      s3keyFlag: 's3_2005'
    });
  });

  it('maps auth and free-quota error codes accurately', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ code: 401, message: 'unauth' }, 401))
      .mockResolvedValueOnce(jsonResponse({ code: 5112, message: 'need login' }))
      .mockResolvedValueOnce(jsonResponse({ code: 5113, message: 'quota exhausted' }))
      .mockResolvedValueOnce(jsonResponse({ code: 403 }, 403))
      .mockResolvedValueOnce(jsonResponse({ code: 500 }, 500));

    const driver = new Pan123Driver({
      getCredentials: () => ({ authorToken: 'tok' }),
      fetchImpl
    });

    await expect(driver.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(driver.listDir()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(driver.getDownloadLink(makeFileEntry())).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      message: '123 云盘本月免费流量已用尽',
      retryable: false
    });
    await expect(driver.listDir()).rejects.toMatchObject({ code: 'FORBIDDEN' });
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

    const driver = new Pan123Driver({
      getCredentials: () => ({ authorToken: 'tok' }),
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

  it('clears credentials and cache on logout', async () => {
    const clearCredentials = vi.fn(async () => {});
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            Next: '-1',
            InfoList: [
              { FileId: 77, FileName: 'a.txt', Type: 0, Size: 5, Etag: 'e77', S3KeyFlag: 's77' }
            ]
          }
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({ code: 0, data: { DownloadUrl: 'https://cdn.123pan.com/77' } })
      );

    const driver = new Pan123Driver({
      getCredentials: () => ({ authorToken: 'tok' }),
      clearCredentials,
      fetchImpl
    });

    await driver.listDir();
    expect(await driver.logout()).toBe(true);
    expect(clearCredentials).toHaveBeenCalledTimes(1);

    await driver.getDownloadLink(makeFileEntry({ id: '77', name: 'a.txt', sizeBytes: 5 }));
    expect(JSON.parse(fetchImpl.mock.calls[1][1]?.body as string)).toMatchObject({
      etag: '',
      s3keyFlag: ''
    });
  });
});
