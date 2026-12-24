import { net } from 'electron';
import type { TcloudFetch, TcloudFetchResponse } from './tcloud-driver';

const MAX_MANUAL_FETCH_BODY_BYTES = 4 * 1024 * 1024;

export interface DriverFetchOptions {
  fetchImpl?: typeof net.fetch;
  requestImpl?: typeof net.request;
  persistSetCookies?: (url: string, setCookieHeaders: string[]) => Promise<void>;
  shouldPersistCookiesForUrl?: (url: string) => boolean;
}

function readIncomingHeader(
  headers: Record<string, string | string[]> | undefined,
  name: string
): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value[0] ?? null;
    return typeof value === 'string' ? value : null;
  }
  return null;
}

function readIncomingSetCookies(
  headers: Record<string, string | string[]> | undefined
): string[] {
  if (!headers) return [];
  const result: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'set-cookie') continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item.trim().length > 0) {
          result.push(item);
        }
      }
    } else if (typeof value === 'string' && value.trim().length > 0) {
      result.push(value);
    }
  }
  return result;
}

function extractFetchSetCookies(headers: Response['headers']): string[] {
  const maybeHeaders = headers as Response['headers'] & {
    getSetCookie?: () => string[];
  };
  if (typeof maybeHeaders.getSetCookie === 'function') {
    const list = maybeHeaders
      .getSetCookie()
      .filter((item) => typeof item === 'string' && item.trim().length > 0);
    if (list.length > 0) return list;
  }
  const single = headers.get('set-cookie');
  return single && single.trim().length > 0 ? [single] : [];
}

function manualRedirectFetch(
  url: string,
  init: Parameters<TcloudFetch>[1],
  requestImpl: typeof net.request,
  persistIfAllowed: (targetUrl: string, setCookies: string[]) => Promise<void>
): Promise<TcloudFetchResponse> {
  return new Promise((resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }

    const req = requestImpl({
      method: init?.method ?? 'GET',
      url,
      redirect: 'manual',
      useSessionCookies: false
    });

    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      req.abort();
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers)) {
        req.setHeader(k, v);
      }
    }

    req.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        req.abort();
      } catch {
        // Ignore abort errors after manual redirect capture.
      }
      const setCookies = readIncomingSetCookies(responseHeaders);
      void persistIfAllowed(url, setCookies).then(() => {
        resolve({
          ok: false,
          status: statusCode,
          url,
          headers: {
            get: (name: string) =>
              name.toLowerCase() === 'location'
                ? redirectUrl
                : readIncomingHeader(responseHeaders, name)
          },
          json: async () => ({})
        });
      });
    });

    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const statusCode = res.statusCode ?? 0;

      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_MANUAL_FETCH_BODY_BYTES) {
          settled = true;
          cleanup();
          try {
            req.abort();
          } catch {
            // Ignore abort errors on oversized body rejection.
          }
          reject(new Error('Response body exceeded 4 MiB limit'));
          return;
        }
        chunks.push(buf);
      });

      res.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();
        const bodyText = Buffer.concat(chunks).toString('utf8');
        const setCookies = readIncomingSetCookies(res.headers);
        void persistIfAllowed(url, setCookies).then(() => {
          resolve({
            ok: statusCode >= 200 && statusCode < 300,
            status: statusCode,
            url,
            headers: {
              get: (name: string) => readIncomingHeader(res.headers, name)
            },
            json: async () => JSON.parse(bodyText)
          });
        });
      });

      res.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    if (init?.body !== undefined) {
      req.write(init.body);
    }
    req.end();
  });
}

export function createDriverFetch(options?: DriverFetchOptions): TcloudFetch {
  const fetchImpl: typeof net.fetch =
    options?.fetchImpl ?? ((input, init) => net.fetch(input, init));
  const requestImpl: typeof net.request =
    options?.requestImpl ?? ((opts) => net.request(opts));
  const persistSetCookies = options?.persistSetCookies;
  const shouldPersistCookiesForUrl = options?.shouldPersistCookiesForUrl;

  const persistIfAllowed = async (
    targetUrl: string,
    setCookies: string[]
  ): Promise<void> => {
    if (setCookies.length === 0 || !persistSetCookies) return;
    if (shouldPersistCookiesForUrl) {
      let allowed = false;
      try {
        allowed = shouldPersistCookiesForUrl(targetUrl);
      } catch {
        allowed = false;
      }
      if (!allowed) return;
    }
    try {
      await persistSetCookies(targetUrl, setCookies);
    } catch {
      // Ignore Set-Cookie persistence failures so HTTP responses are not disrupted.
    }
  };

  return async (url, init) => {
    if (init?.redirect === 'manual') {
      return manualRedirectFetch(url, init, requestImpl, persistIfAllowed);
    }
    const res = await fetchImpl(url, {
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
      signal: init?.signal,
      credentials: 'omit'
    });
    const setCookies = extractFetchSetCookies(res.headers);
    await persistIfAllowed(res.url || url, setCookies);
    return {
      ok: res.ok,
      status: res.status,
      url: res.url,
      headers: {
        get: (name: string) => res.headers.get(name)
      },
      json: () => res.json()
    };
  };
}
