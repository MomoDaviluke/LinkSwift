import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { net } from 'electron';
import {
  createDriverFetch,
  type DriverFetchOptions
} from '../../src/main/drivers/driver-fetch';

type MockHeaders = {
  get: (name: string) => string | null;
  getSetCookie?: () => string[];
};

function createMockFetchResponse(options: {
  ok?: boolean;
  status?: number;
  url?: string;
  body?: unknown;
  headers?: Record<string, string>;
  setCookies?: string[];
  omitGetSetCookie?: boolean;
}): Response {
  const headerMap = new Map<string, string>();
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    headerMap.set(key.toLowerCase(), value);
  }

  const headers: MockHeaders = {
    get: (name: string) => headerMap.get(name.toLowerCase()) ?? null
  };
  if (!options.omitGetSetCookie) {
    headers.getSetCookie = () => [...(options.setCookies ?? [])];
  }

  return {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    url: options.url ?? '',
    headers,
    json: vi.fn().mockResolvedValue(options.body ?? { ok: true })
  } as unknown as Response;
}

class FakeClientRequest extends EventEmitter {
  readonly setHeader = vi.fn();
  readonly write = vi.fn();
  readonly end = vi.fn();
  readonly abort = vi.fn();
}

describe('createDriverFetch', () => {
  it('passes credentials: "omit" and forwards custom Cookie/User-Agent/Referer headers verbatim', async () => {
    const customHeaders = {
      Cookie: '__pus=token_a; __puus=token_b',
      'User-Agent': 'QuarkCloudDrive/2.5.56',
      Referer: 'https://pan.quark.cn/'
    };
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof net.fetch>().mockResolvedValue(
      createMockFetchResponse({
        ok: true,
        status: 200,
        url: 'https://drive-pc.quark.cn/1/clouddrive/file/sort',
        headers: { 'Content-Type': 'application/json' },
        body: { code: 0, data: { list: [] } }
      })
    );

    const driverFetch = createDriverFetch({ fetchImpl });
    const res = await driverFetch('https://drive-pc.quark.cn/1/clouddrive/file/sort', {
      method: 'POST',
      headers: customHeaders,
      body: '{"fid":"0"}',
      signal: controller.signal
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://drive-pc.quark.cn/1/clouddrive/file/sort',
      {
        method: 'POST',
        headers: customHeaders,
        body: '{"fid":"0"}',
        signal: controller.signal,
        credentials: 'omit'
      }
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.url).toBe('https://drive-pc.quark.cn/1/clouddrive/file/sort');
    expect(res.headers?.get('content-type')).toBe('application/json');
    expect(await res.json()).toEqual({ code: 0, data: { list: [] } });
  });

  it('persists Set-Cookie headers via persistSetCookies for allowed HTTPS pan URLs', async () => {
    const targetUrl = 'https://drive-pc.quark.cn/1/clouddrive/file/sort';
    const refreshedCookie = '__puus=refreshed; Domain=.quark.cn; Path=/; HttpOnly';

    let persistCompleted = false;
    const persistSetCookies = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      persistCompleted = true;
    });

    const fetchImpl = vi.fn<typeof net.fetch>().mockResolvedValue(
      createMockFetchResponse({
        url: targetUrl,
        setCookies: [refreshedCookie],
        body: { code: 0 }
      })
    );

    const driverFetch = createDriverFetch({
      fetchImpl,
      persistSetCookies,
      shouldPersistCookiesForUrl: (url) => url.startsWith('https://drive-pc.quark.cn/')
    });

    const res = await driverFetch(targetUrl);
    expect(persistCompleted).toBe(true);
    expect(persistSetCookies).toHaveBeenCalledTimes(1);
    expect(persistSetCookies).toHaveBeenCalledWith(targetUrl, [refreshedCookie]);
    expect(await res.json()).toEqual({ code: 0 });

    // Fallback when headers.getSetCookie is absent and headers.get('set-cookie') returns a string
    const fallbackPersist = vi.fn().mockResolvedValue(undefined);
    const fallbackFetchImpl = vi.fn<typeof net.fetch>().mockResolvedValue(
      createMockFetchResponse({
        url: '',
        omitGetSetCookie: true,
        headers: {
          'set-cookie': '__puus=fallback; Domain=.quark.cn; Path=/; HttpOnly'
        },
        body: { code: 0 }
      })
    );

    const fallbackDriverFetch = createDriverFetch({
      fetchImpl: fallbackFetchImpl,
      persistSetCookies: fallbackPersist,
      shouldPersistCookiesForUrl: () => true
    });

    await fallbackDriverFetch(targetUrl);
    expect(fallbackPersist).toHaveBeenCalledTimes(1);
    expect(fallbackPersist).toHaveBeenCalledWith(targetUrl, [
      '__puus=fallback; Domain=.quark.cn; Path=/; HttpOnly'
    ]);
  });

  it('skips persistSetCookies when shouldPersistCookiesForUrl returns false or response has no Set-Cookie', async () => {
    const persistSetCookies = vi.fn().mockResolvedValue(undefined);

    const untrustedFetchImpl = vi.fn<typeof net.fetch>().mockResolvedValue(
      createMockFetchResponse({
        url: 'https://evil.example.com/api',
        setCookies: ['__puus=injected; Path=/']
      })
    );

    const untrustedDriverFetch = createDriverFetch({
      fetchImpl: untrustedFetchImpl,
      persistSetCookies,
      shouldPersistCookiesForUrl: () => false
    });

    await untrustedDriverFetch('https://evil.example.com/api');
    expect(persistSetCookies).not.toHaveBeenCalled();

    const emptyFetchImpl = vi.fn<typeof net.fetch>().mockResolvedValue(
      createMockFetchResponse({
        url: 'https://drive-pc.quark.cn/1/clouddrive/file/sort',
        setCookies: []
      })
    );

    const emptyDriverFetch = createDriverFetch({
      fetchImpl: emptyFetchImpl,
      persistSetCookies,
      shouldPersistCookiesForUrl: () => true
    });

    await emptyDriverFetch('https://drive-pc.quark.cn/1/clouddrive/file/sort');
    expect(persistSetCookies).not.toHaveBeenCalled();
  });

  it('swallows persistSetCookies failures without breaking the HTTP response', async () => {
    const persistSetCookies = vi
      .fn()
      .mockRejectedValue(new Error('cookie store write failed'));
    const fetchImpl = vi.fn<typeof net.fetch>().mockResolvedValue(
      createMockFetchResponse({
        url: 'https://drive-pc.quark.cn/1/clouddrive/file/download',
        setCookies: ['__puus=refreshed; Domain=.quark.cn; Path=/; HttpOnly'],
        body: { status: 200, code: 0, data: [{ download_url: 'https://dl.quark.cn/f' }] }
      })
    );

    const driverFetch = createDriverFetch({
      fetchImpl,
      persistSetCookies,
      shouldPersistCookiesForUrl: () => true
    });

    const res = await driverFetch('https://drive-pc.quark.cn/1/clouddrive/file/download');
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 200,
      code: 0,
      data: [{ download_url: 'https://dl.quark.cn/f' }]
    });
    expect(persistSetCookies).toHaveBeenCalledTimes(1);
  });

  it('passes useSessionCookies: false on manual redirect requests and persists Set-Cookie on response/redirect', async () => {
    // 1. Redirect event captures Location header and awaits Set-Cookie persistence
    const redirectUrl = 'https://api.cloud.189.cn/open/oauth2/ssoH5.action';
    const nextLocation = 'https://cloud.189.cn/callback?accessToken=tok_123';
    const redirectReq = new FakeClientRequest();
    redirectReq.end.mockImplementation(() => {
      queueMicrotask(() => {
        redirectReq.emit('redirect', 302, 'GET', nextLocation, {
          'Set-Cookie': ['SSON=refreshed_sso; Domain=.189.cn; Path=/; HttpOnly'],
          'X-Request-Id': 'req-1'
        });
      });
    });

    let redirectPersistDone = false;
    const redirectPersist = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      redirectPersistDone = true;
    });

    const redirectRequestImpl = vi.fn<NonNullable<DriverFetchOptions['requestImpl']>>(
      () => redirectReq as unknown as ReturnType<typeof net.request>
    );

    const redirectDriverFetch = createDriverFetch({
      requestImpl: redirectRequestImpl,
      persistSetCookies: redirectPersist,
      shouldPersistCookiesForUrl: (url) => url.startsWith('https://api.cloud.189.cn/')
    });

    const redirectRes = await redirectDriverFetch(redirectUrl, {
      method: 'GET',
      headers: { Cookie: 'COOKIE_LOGIN_USER=old' },
      redirect: 'manual'
    });

    expect(redirectRequestImpl).toHaveBeenCalledWith({
      method: 'GET',
      url: redirectUrl,
      redirect: 'manual',
      useSessionCookies: false
    });
    expect(redirectReq.setHeader).toHaveBeenCalledWith('Cookie', 'COOKIE_LOGIN_USER=old');
    expect(redirectReq.abort).toHaveBeenCalled();
    expect(redirectPersistDone).toBe(true);
    expect(redirectPersist).toHaveBeenCalledWith(redirectUrl, [
      'SSON=refreshed_sso; Domain=.189.cn; Path=/; HttpOnly'
    ]);
    expect(redirectRes.ok).toBe(false);
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers?.get('location')).toBe(nextLocation);
    expect(redirectRes.headers?.get('x-request-id')).toBe('req-1');

    // 2. Normal response event under manual redirect persists Set-Cookie and parses JSON
    const responseReq = new FakeClientRequest();
    responseReq.end.mockImplementation(() => {
      queueMicrotask(() => {
        const incoming = Object.assign(new EventEmitter(), {
          statusCode: 200,
          headers: {
            'set-cookie': ['COOKIE_LOGIN_USER=updated; Domain=.189.cn; Path=/'],
            'content-type': 'application/json'
          }
        });
        responseReq.emit('response', incoming);
        incoming.emit('data', Buffer.from(JSON.stringify({ res_code: 0 })));
        incoming.emit('end');
      });
    });

    let responsePersistDone = false;
    const responsePersist = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      responsePersistDone = true;
    });

    const responseRequestImpl = vi.fn<NonNullable<DriverFetchOptions['requestImpl']>>(
      () => responseReq as unknown as ReturnType<typeof net.request>
    );

    const responseDriverFetch = createDriverFetch({
      requestImpl: responseRequestImpl,
      persistSetCookies: responsePersist,
      shouldPersistCookiesForUrl: () => true
    });

    const normalRes = await responseDriverFetch(redirectUrl, {
      method: 'GET',
      redirect: 'manual'
    });

    expect(responseRequestImpl).toHaveBeenCalledWith({
      method: 'GET',
      url: redirectUrl,
      redirect: 'manual',
      useSessionCookies: false
    });
    expect(responsePersistDone).toBe(true);
    expect(responsePersist).toHaveBeenCalledWith(redirectUrl, [
      'COOKIE_LOGIN_USER=updated; Domain=.189.cn; Path=/'
    ]);
    expect(normalRes.ok).toBe(true);
    expect(normalRes.status).toBe(200);
    expect(normalRes.headers?.get('content-type')).toBe('application/json');
    expect(await normalRes.json()).toEqual({ res_code: 0 });

    // 3. Disallowed URL under manual redirect skips persistSetCookies
    const blockedReq = new FakeClientRequest();
    blockedReq.end.mockImplementation(() => {
      queueMicrotask(() => {
        blockedReq.emit('redirect', 302, 'GET', 'https://other.example.com/', {
          'set-cookie': ['sid=evil; Path=/']
        });
      });
    });
    const blockedPersist = vi.fn().mockResolvedValue(undefined);
    const blockedDriverFetch = createDriverFetch({
      requestImpl: vi.fn(() => blockedReq as unknown as ReturnType<typeof net.request>),
      persistSetCookies: blockedPersist,
      shouldPersistCookiesForUrl: () => false
    });

    await blockedDriverFetch('https://untrusted.example.com/start', { redirect: 'manual' });
    expect(blockedPersist).not.toHaveBeenCalled();
  });
});
