import { describe, expect, it, vi } from 'vitest';
import {
  BaiduLinkError,
  BaiduLinkRefreshProvider,
  BaiduLinkResolver,
  invalidateStaleBaiduToken,
  type BaiduFetch
} from '../../src/main/pan/baidu-link';
import type { DownloadTaskSnapshot } from '../../src/shared/types';

function jsonResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body };
}

function makeTask(overrides: Partial<DownloadTaskSnapshot> = {}): DownloadTaskSnapshot {
  return {
    id: 'task-1',
    url: 'https://d.pcs.baidu.com/file/old?access_token=old-secret',
    filename: 'movie.bin',
    saveDir: '/tmp',
    targetPath: '/tmp/movie.bin.part',
    headers: { 'User-Agent': 'pan.baidu.com' },
    panId: 'baidu',
    sourceRef: { panId: 'baidu', fileId: '123456', scope: 'drive' },
    status: 'expired',
    totalBytes: 4096,
    downloadedBytes: 2048,
    speedBps: 0,
    etaSeconds: null,
    threads: 32,
    supportsRange: true,
    segments: [],
    createdAt: 1,
    updatedAt: 2,
    ...overrides
  };
}

describe('BaiduLinkResolver', () => {
  it('requests filemetas with the download UA and appends the access token', async () => {
    const calls: Array<{ url: string; init?: Parameters<BaiduFetch>[1] }> = [];
    const fetchImpl: BaiduFetch = async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({
        errno: 0,
        list: [{ fs_id: 123456, dlink: 'https://d.pcs.baidu.com/file/fresh?sign=abc#frag' }]
      });
    };
    const resolver = new BaiduLinkResolver({ fetchImpl, timeoutMs: 1000 });
    const result = await resolver.resolve({ fileId: '123456', accessToken: 'abc123' });

    const expectedUrl = 'https://d.pcs.baidu.com/file/fresh?sign=abc&' + 'access_token=' + 'abc123#frag';
    expect(result.url).toBe(expectedUrl);
    expect(calls).toHaveLength(1);
    const endpoint = new URL(calls[0].url);
    expect(endpoint.origin + endpoint.pathname).toBe('https://pan.baidu.com/rest/2.0/xpan/multimedia');
    expect(endpoint.searchParams.get('method')).toBe('filemetas');
    expect(endpoint.searchParams.get('dlink')).toBe('1');
    expect(endpoint.searchParams.get('fsids')).toBe('[123456]');
    expect(endpoint.searchParams.get('access_token')).toBe('abc123');
    expect(calls[0].init?.method).toBe('GET');
    expect(calls[0].init?.headers?.['User-Agent']).toBe('pan.baidu.com');
  });

  it('does not duplicate an access_token already present in dlink', async () => {
    const fetchImpl: BaiduFetch = async () =>
      jsonResponse({
        errno: 0,
        list: [{ fs_id: '123456', dlink: 'https://d.pcs.baidu.com/file/fresh?access_token=already' }]
      });
    const resolver = new BaiduLinkResolver({ fetchImpl });
    const result = await resolver.resolve({ fileId: '123456', accessToken: 'new-token' });
    expect(result.url).toBe('https://d.pcs.baidu.com/file/fresh?access_token=already');
  });
  it('only forwards the token to HTTPS hosts owned by Baidu download infrastructure', async () => {
    const rejected = [
      'http://d.pcs.baidu.com/file/insecure',
      'https://evil.example/file/steal',
      'https://d.pcs.baidu.com.evil.example/file/steal',
      'https://evilbaidu.com/file/steal',
      'https://user:pass@d.pcs.baidu.com/file/steal',
      'not a url'
    ];
    for (const dlink of rejected) {
      const resolver = new BaiduLinkResolver({
        fetchImpl: async () => jsonResponse({ errno: 0, list: [{ fs_id: 42, dlink }] })
      });
      const error = await resolver.resolve({ fileId: '42', accessToken: 'secret-token' }).catch((e) => e);
      expect(error).toBeInstanceOf(BaiduLinkError);
      expect(error).toMatchObject({ code: 'INVALID_RESPONSE', retryable: true });
      expect(error.message).not.toContain('secret-token');
    }

    const cdn = new BaiduLinkResolver({
      fetchImpl: async () =>
        jsonResponse({ errno: 0, list: [{ fs_id: 42, dlink: 'https://bjbgp01.baidupcs.com/file/fresh?sign=abc' }] })
    });
    const result = await cdn.resolve({ fileId: '42', accessToken: 'secret-token' });
    expect(new URL(result.url).origin).toBe('https://bjbgp01.baidupcs.com');
    expect(new URL(result.url).searchParams.get('access_token')).toBe('secret-token');
  });

  it('times out a response whose body stalls, aborts the request and reports a retryable network error', async () => {
    let seenSignal: AbortSignal | undefined;
    const never = new Promise<unknown>(() => undefined);
    const fetchImpl: BaiduFetch = async (_url, init) => {
      seenSignal = init?.signal;
      return { ok: true, status: 200, json: () => never };
    };
    const token = 'stalled-body-fixture';
    const startedAt = Date.now();
    const resolver = new BaiduLinkResolver({ fetchImpl, timeoutMs: 30 });
    const error = await resolver.resolve({ fileId: '42', accessToken: token }).catch((e) => e);
    expect(error).toBeInstanceOf(BaiduLinkError);
    expect(error).toMatchObject({ code: 'NETWORK', retryable: true });
    expect(error.message).not.toContain(token);
    expect(seenSignal?.aborted).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it.each([
    [9019, 'TOKEN_EXPIRED', false],
    [112, 'PAGE_EXPIRED', false],
    [9013, 'ACCOUNT_RESTRICTED', false],
    [-9, 'FILE_NOT_FOUND', false],
    [5000, 'UPSTREAM', true]
  ] as const)('maps errno %i to %s (retryable=%s)', async (errno, code, retryable) => {
    const resolver = new BaiduLinkResolver({
      fetchImpl: async () => jsonResponse({ errno, list: [], errmsg: 'sensitive upstream detail' })
    });
    const error = await resolver.resolve({ fileId: '42', accessToken: 'secret-token' }).catch((e) => e);
    expect(error).toBeInstanceOf(BaiduLinkError);
    expect(error.code).toBe(code);
    expect(error.retryable).toBe(retryable);
    expect(error.message).not.toContain('secret-token');
    expect(error.message).not.toContain('pan.baidu.com');
    expect(error.message).not.toContain('sensitive upstream detail');
  });

  it('classifies transport, non-2xx, malformed JSON and invalid shapes as retryable upstream issues', async () => {
    const cases: BaiduFetch[] = [
      async () => {
        throw new Error('socket exploded https://pan.baidu.com/?access_token=secret-token');
      },
      async () => jsonResponse({}, false, 502),
      async () => ({ ok: true, status: 200, json: async () => { throw new Error('not json'); } }),
      async () => jsonResponse([]),
      async () => jsonResponse({ errno: 'not-a-number' }),
      async () => jsonResponse({ errno: 0, list: [{ fs_id: 42, dlink: 'ftp://evil.example/file' }] })
    ];
    for (const fetchImpl of cases) {
      const error = await new BaiduLinkResolver({ fetchImpl })
        .resolve({ fileId: '42', accessToken: 'secret-token' })
        .catch((e) => e);
      expect(error).toBeInstanceOf(BaiduLinkError);
      expect(error.retryable).toBe(true);
      expect(['NETWORK', 'INVALID_RESPONSE', 'UPSTREAM']).toContain(error.code);
      expect(error.message).not.toContain('secret-token');
      expect(error.message).not.toContain('evil.example');
    }
  });

  it('rejects a missing token or a mismatched file id without issuing a request', async () => {
    const fetchImpl = vi.fn<BaiduFetch>();
    const resolver = new BaiduLinkResolver({ fetchImpl });
    await expect(resolver.resolve({ fileId: '42', accessToken: '   ' })).rejects.toMatchObject({
      code: 'TOKEN_MISSING',
      retryable: false
    });
    await expect(resolver.resolve({ fileId: 'not-a-number', accessToken: 'token' })).rejects.toMatchObject({
      code: 'FILE_NOT_FOUND',
      retryable: false
    });
    expect(fetchImpl).not.toHaveBeenCalled();

    const mismatched = new BaiduLinkResolver({
      fetchImpl: async () =>
        jsonResponse({ errno: 0, list: [{ fs_id: 99, dlink: 'https://d.pcs.baidu.com/file/other' }] })
    });
    await expect(mismatched.resolve({ fileId: '42', accessToken: 'token' })).rejects.toMatchObject({
      code: 'FILE_NOT_FOUND',
      retryable: false
    });
  });
});

describe('BaiduLinkRefreshProvider', () => {
  it('only refreshes eligible Baidu drive tasks and returns a fresh link with the PCS UA', async () => {
    const resolver = { resolve: vi.fn(async () => ({ url: 'https://d.pcs.baidu.com/file/new' })) };
    const provider = new BaiduLinkRefreshProvider(resolver, {
      getAccessToken: () => 'fresh-token'
    });
    const task = makeTask();
    expect(provider.canRefresh(task)).toBe(true);
    expect(provider.canRefresh(makeTask({ sourceRef: { panId: 'baidu', fileId: '1', scope: 'share' } }))).toBe(false);
    expect(provider.canRefresh(makeTask({ panId: 'quark' }))).toBe(false);

    await expect(provider.refresh(task)).resolves.toEqual({
      url: 'https://d.pcs.baidu.com/file/new',
      headers: { 'User-Agent': 'pan.baidu.com' }
    });
    expect(resolver.resolve).toHaveBeenCalledWith({ fileId: '123456', accessToken: 'fresh-token' });

    const ineligible = { resolve: vi.fn() };
    const guarded = new BaiduLinkRefreshProvider(ineligible, { getAccessToken: () => 'fresh-token' });
    await expect(
      guarded.refresh(makeTask({ sourceRef: { panId: 'baidu', fileId: '1', scope: 'share' } }))
    ).rejects.toMatchObject({ code: 'NOT_REFRESHABLE', retryable: false });
    expect(ineligible.resolve).not.toHaveBeenCalled();
  });

  it('fails fast without a token and reports the expired token used for a 9019 result', async () => {
    const resolver = { resolve: vi.fn() };
    const noToken = new BaiduLinkRefreshProvider(resolver, { getAccessToken: async () => undefined });
    await expect(noToken.refresh(makeTask())).rejects.toMatchObject({
      code: 'TOKEN_MISSING',
      retryable: false
    });
    expect(resolver.resolve).not.toHaveBeenCalled();

    const expired = new BaiduLinkError('TOKEN_EXPIRED', '百度访问凭据已过期，请重新登录', false);
    const onTokenExpired = vi.fn();
    const provider = new BaiduLinkRefreshProvider(
      { resolve: async () => { throw expired; } },
      { getAccessToken: () => 'old-token', onTokenExpired }
    );
    await expect(provider.refresh(makeTask())).rejects.toBe(expired);
    expect(onTokenExpired).toHaveBeenCalledTimes(1);
    expect(onTokenExpired).toHaveBeenCalledWith('old-token');
  });

  it('does not invoke the token expiry callback for unrelated failures', async () => {
    const onTokenExpired = vi.fn();
    const error = new BaiduLinkError('UPSTREAM', '百度直链服务暂时不可用', true);
    const provider = new BaiduLinkRefreshProvider(
      { resolve: async () => { throw error; } },
      { getAccessToken: () => 'old-token', onTokenExpired }
    );
    await expect(provider.refresh(makeTask())).rejects.toBe(error);
    expect(onTokenExpired).not.toHaveBeenCalled();
  });
});

describe('invalidateStaleBaiduToken', () => {
  it('deletes only the exact token that was rejected', () => {
    const values = new Map<string, unknown>([['baidu_access_token', 'old-token']]);
    const store = {
      get: vi.fn((key: string) => values.get(key)),
      delete: vi.fn((key: string) => values.delete(key))
    };
    const typedStore = store as unknown as Parameters<typeof invalidateStaleBaiduToken>[0];
    expect(invalidateStaleBaiduToken(typedStore, 'old-token')).toBe(true);
    expect(store.delete).toHaveBeenCalledWith('baidu_access_token');
    expect(values.has('baidu_access_token')).toBe(false);
  });

  it('keeps a newer token when the rejected request used a stale value', () => {
    const store = {
      get: vi.fn(() => 'brand-new-token'),
      delete: vi.fn(() => true)
    };
    const typedStore = store as unknown as Parameters<typeof invalidateStaleBaiduToken>[0];
    expect(invalidateStaleBaiduToken(typedStore, 'old-token')).toBe(false);
    expect(store.delete).not.toHaveBeenCalled();
    expect(invalidateStaleBaiduToken(typedStore, '')).toBe(false);
  });
});
