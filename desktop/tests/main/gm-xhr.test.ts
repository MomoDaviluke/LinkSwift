import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GmXhrService,
  mergeCookieHeaders,
  type CookieBridge,
  type GmXhrEvent,
  type GmXhrRequestPayload
} from '../../src/main/pan/gm-xhr';

interface TestServer {
  server: Server;
  baseUrl: string;
}

function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<TestServer> {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind test server'));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function createMemoryCookieBridge() {
  const store = new Map<string, Map<string, string>>(); // origin -> (name -> value)
  const getCalls: string[] = [];
  const setCalls: Array<{ url: string; cookies: string[] }> = [];

  const bridge: CookieBridge = {
    async getCookieHeader(url: string): Promise<string> {
      getCalls.push(url);
      const origin = new URL(url).origin;
      const jar = store.get(origin);
      if (!jar || jar.size === 0) return '';
      return Array.from(jar.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    },
    async applySetCookie(url: string, setCookieHeaders: string[]): Promise<void> {
      setCalls.push({ url, cookies: [...setCookieHeaders] });
      const origin = new URL(url).origin;
      let jar = store.get(origin);
      if (!jar) {
        jar = new Map();
        store.set(origin, jar);
      }
      for (const raw of setCookieHeaders) {
        const pair = raw.split(';')[0]?.trim();
        if (!pair) continue;
        const eq = pair.indexOf('=');
        if (eq > 0) {
          jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
        }
      }
    }
  };

  return { bridge, store, getCalls, setCalls };
}

function runXhr(
  service: GmXhrService,
  payload: GmXhrRequestPayload,
  onEvent?: (ev: GmXhrEvent) => void
): Promise<GmXhrEvent[]> {
  return new Promise((resolve) => {
    const events: GmXhrEvent[] = [];
    service.send(payload, (ev) => {
      events.push(ev);
      onEvent?.(ev);
      if (ev.type === 'load' || ev.type === 'error' || ev.type === 'timeout' || ev.type === 'abort') {
        resolve(events);
      }
    });
  });
}

describe('GmXhrService', () => {
  let primary: TestServer;
  let secondary: TestServer;
  const binaryPayload = Buffer.alloc(128 * 1024);
  for (let i = 0; i < binaryPayload.length; i++) {
    binaryPayload[i] = (i * 31 + 17) & 0xff;
  }
  const binarySha256 = createHash('sha256').update(binaryPayload).digest('hex');

  beforeAll(async () => {
    secondary = await startServer((req, res) => {
      if (req.url === '/cross-target') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            authorization: req.headers.authorization ?? null,
            cookie: req.headers.cookie ?? null,
            custom: req.headers['x-keep'] ?? null
          })
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    primary = await startServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (reqUrl.pathname === '/echo') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'X-Server-Header': 'LinkSwift-Test'
          });
          res.end(
            JSON.stringify({
              method: req.method,
              headers: req.headers,
              body: Buffer.concat(chunks).toString('utf8')
            })
          );
        });
        return;
      }

      if (reqUrl.pathname === '/redirect-1') {
        res.writeHead(302, {
          Location: '/redirect-2',
          'Set-Cookie': ['hop1=alpha; Path=/']
        });
        res.end();
        return;
      }

      if (reqUrl.pathname === '/redirect-2') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': ['hop2=beta; Path=/']
        });
        res.end(
          JSON.stringify({
            receivedCookie: req.headers.cookie ?? ''
          })
        );
        return;
      }

      if (reqUrl.pathname === '/redirect-cross') {
        res.writeHead(302, {
          Location: `${secondary.baseUrl}/cross-target`
        });
        res.end();
        return;
      }

      if (reqUrl.pathname === '/gzip-json') {
        const body = gzipSync(Buffer.from(JSON.stringify({ ok: true, msg: '你好LinkSwift' }), 'utf8'));
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Encoding': 'gzip',
          'X-Trace-Id': 'trace-42'
        });
        res.end(body);
        return;
      }

      if (reqUrl.pathname === '/deflate-text') {
        const body = deflateSync(Buffer.from('hello-deflate-linkswift', 'utf8'));
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Encoding': 'deflate'
        });
        res.end(body);
        return;
      }

      if (reqUrl.pathname === '/br-json') {
        const body = brotliCompressSync(Buffer.from(JSON.stringify({ codec: 'br', ok: true }), 'utf8'));
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Encoding': 'br'
        });
        res.end(body);
        return;
      }

      if (reqUrl.pathname === '/bad-gzip') {
        res.writeHead(200, {
          'Content-Type': 'text/plain',
          'Content-Encoding': 'gzip'
        });
        res.end(Buffer.from('not-actually-gzip-bytes', 'utf8'));
        return;
      }

      if (reqUrl.pathname === '/truncated-with-cookie') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': '1000',
          'Set-Cookie': ['trunc=1; Path=/']
        });
        res.write(Buffer.alloc(100, 0x58));
        // Send partial bytes and prematurely FIN-close socket while Set-Cookie is being persisted
        res.socket?.end();
        return;
      }

      if (reqUrl.pathname === '/binary') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(binaryPayload.length)
        });
        res.end(binaryPayload);
        return;
      }

      if (reqUrl.pathname === '/slow-stream') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(1024 * 1024),
          'X-Final-Marker': 'headers-received'
        });
        res.flushHeaders();
        const timer = setInterval(() => {
          if (!res.destroyed) {
            res.write(Buffer.alloc(16 * 1024, 0x41));
          }
        }, 50);
        res.on('close', () => clearInterval(timer));
        return;
      }

      if (reqUrl.pathname === '/hang') {
        // Intentionally never responds to test timeout
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    });
  });

  afterAll(async () => {
    await Promise.all([closeServer(primary.server), closeServer(secondary.server)]);
  });

  it('handles GET/POST with custom headers, empty-string header suppression, and array headers', async () => {
    const service = new GmXhrService();

    const events = await runXhr(service, {
      requestId: 'req-post-1',
      method: 'POST',
      url: `${primary.baseUrl}/echo`,
      headers: {
        'User-Agent': 'LinkSwift-UA/1.0',
        Origin: '',
        Referer: '',
        'X-Multi': ['val1', 'val2'],
        'Content-Type': 'text/plain'
      },
      data: 'hello-world',
      responseType: 'json'
    });

    const types = events.map((e) => e.type);
    expect(types[0]).toBe('loadstart');
    expect(types).toContain('readystatechange');
    expect(types[types.length - 1]).toBe('load');

    const load = events.find((e) => e.type === 'load')!;
    expect(load.status).toBe(200);
    expect(load.responseText).toBeTruthy();
    expect(load.responseJson).toBeTruthy();
    expect(load.responseHeaders).toContain('X-Server-Header: LinkSwift-Test');

    const parsed = load.responseJson as {
      method: string;
      headers: Record<string, string>;
      body: string;
    };
    expect(parsed.method).toBe('POST');
    expect(parsed.body).toBe('hello-world');
    expect(parsed.headers['user-agent']).toBe('LinkSwift-UA/1.0');
    expect(parsed.headers.origin).toBeUndefined();
    expect(parsed.headers.referer).toBeUndefined();
    expect(parsed.headers['x-multi']).toContain('val1');
    expect(parsed.headers['x-multi']).toContain('val2');
  });

  it('follows 302 redirects with per-hop cookie read/write and preserves #hash in finalUrl', async () => {
    const { bridge, getCalls, setCalls, store } = createMemoryCookieBridge();
    const service = new GmXhrService(bridge);

    const events = await runXhr(service, {
      requestId: 'req-redir-1',
      method: 'GET',
      url: `${primary.baseUrl}/redirect-1#access_token=xyz123`,
      responseType: 'json'
    });

    const load = events.find((e) => e.type === 'load')!;
    expect(load.status).toBe(200);
    expect(load.finalUrl).toBe(`${primary.baseUrl}/redirect-2#access_token=xyz123`);
    expect(getCalls.length).toBe(2);
    expect(setCalls.length).toBe(2);

    const parsed = load.responseJson as { receivedCookie: string };
    expect(parsed.receivedCookie).toContain('hop1=alpha');

    const jar = store.get(primary.baseUrl);
    expect(jar?.get('hop1')).toBe('alpha');
    expect(jar?.get('hop2')).toBe('beta');
  });

  it('strips Authorization and Cookie headers on cross-origin redirects', async () => {
    const { bridge, store } = createMemoryCookieBridge();
    store.set(secondary.baseUrl, new Map([['sec_cookie', 'target-val']]));
    const service = new GmXhrService(bridge);

    const events = await runXhr(service, {
      requestId: 'req-cross-1',
      method: 'GET',
      url: `${primary.baseUrl}/redirect-cross`,
      headers: {
        Authorization: 'Bearer secret-token',
        Cookie: 'orig=1',
        'X-Keep': 'kept'
      },
      responseType: 'json'
    });

    const load = events.find((e) => e.type === 'load')!;
    expect(load.status).toBe(200);
    const parsed = load.responseJson as {
      authorization: string | null;
      cookie: string | null;
      custom: string | null;
    };
    expect(parsed.authorization).toBeNull();
    expect(parsed.cookie).toBe('sec_cookie=target-val');
    expect(parsed.custom).toBe('kept');
  });

  it('bounds decoded response size and clears the owner request', async () => {
    const service = new GmXhrService(undefined, { maxResponseBytes: 8 });
    const events = await runXhr(service, { requestId: 'limit', method: 'GET', url: primary.baseUrl + '/gzip-json' });
    expect(events.at(-1)?.type).toBe('error');
    expect(service.activeCount).toBe(0);
  });

  it('auto-decompresses gzip and populates both responseText and responseJson', async () => {
    const service = new GmXhrService();

    const events = await runXhr(service, {
      requestId: 'req-gzip-1',
      method: 'GET',
      url: `${primary.baseUrl}/gzip-json`,
      responseType: 'json'
    });

    const load = events.find((e) => e.type === 'load')!;
    expect(load.status).toBe(200);
    expect(load.responseHeaders).toContain('X-Trace-Id: trace-42\r\n');
    expect(load.responseText).toBe('{"ok":true,"msg":"你好LinkSwift"}');
    expect(load.responseJson).toEqual({ ok: true, msg: '你好LinkSwift' });
  });

  it('transfers exact binary bytes for arraybuffer and blob responseTypes', async () => {
    const service = new GmXhrService();

    for (const responseType of ['arraybuffer', 'blob'] as const) {
      const events = await runXhr(service, {
        requestId: `req-bin-${responseType}`,
        method: 'GET',
        url: `${primary.baseUrl}/binary`,
        responseType
      });

      const load = events.find((e) => e.type === 'load')!;
      expect(load.status).toBe(200);
      expect(load.responseBytes).toBeInstanceOf(Uint8Array);
      expect(load.responseBytes?.byteLength).toBe(binaryPayload.length);
      expect(load.contentType).toContain('application/octet-stream');

      const hash = createHash('sha256').update(load.responseBytes!).digest('hex');
      expect(hash).toBe(binarySha256);
    }
  });

  it('silently stops without error or load when abort() is called inside readyState === 2 (base.getFinal pattern)', async () => {
    const service = new GmXhrService();
    const events: GmXhrEvent[] = [];

    await new Promise<void>((resolve) => {
      service.send(
        {
          requestId: 'req-rs2-abort',
          method: 'GET',
          url: `${primary.baseUrl}/slow-stream`
        },
        (ev) => {
          events.push(ev);
          if (ev.type === 'readystatechange' && ev.readyState === 2) {
            expect(ev.responseHeaders).toContain('X-Final-Marker: headers-received');
            const aborted = service.abort('req-rs2-abort');
            expect(aborted).toBe(true);
            setTimeout(resolve, 120);
          }
        }
      );
    });

    const types = events.map((e) => e.type);
    expect(types).toContain('loadstart');
    expect(types).toContain('readystatechange');
    expect(types).not.toContain('error');
    expect(types).not.toContain('load');
  });

  it('rejects non-http(s) URLs with error event', async () => {
    const service = new GmXhrService();
    const events = await runXhr(service, {
      requestId: 'req-bad-proto',
      method: 'GET',
      url: 'file:///C:/Windows/win.ini'
    });

    const errEv = events.find((e) => e.type === 'error');
    expect(errEv).toBeDefined();
    expect(errEv?.error).toMatch(/protocol|http/i);
  });

  it('emits timeout event when request exceeds timeout', async () => {
    const service = new GmXhrService();
    const events = await runXhr(service, {
      requestId: 'req-timeout',
      method: 'GET',
      url: `${primary.baseUrl}/hang`,
      timeout: 80
    });

    const types = events.map((e) => e.type);
    expect(types).toContain('timeout');
    expect(types).not.toContain('load');
  });

  it('emits error without hanging and zeroes activeCount when peer sends partial body and closes during async Set-Cookie', async () => {
    const slowCookieBridge: CookieBridge = {
      async getCookieHeader(): Promise<string> {
        return '';
      },
      async applySetCookie(): Promise<void> {
        await new Promise((r) => setTimeout(r, 80));
      }
    };
    const service = new GmXhrService(slowCookieBridge);

    const events = await runXhr(service, {
      requestId: 'req-trunc-cookie',
      method: 'GET',
      url: `${primary.baseUrl}/truncated-with-cookie`
    });

    const types = events.map((e) => e.type);
    expect(types).toContain('error');
    expect(types).not.toContain('load');
    expect(service.activeCount).toBe(0);
  });

  it('auto-decompresses deflate and br, and emits error on corrupted gzip stream', async () => {
    const service = new GmXhrService();

    const deflateEvents = await runXhr(service, {
      requestId: 'req-deflate',
      method: 'GET',
      url: `${primary.baseUrl}/deflate-text`,
      responseType: 'text'
    });
    const deflateLoad = deflateEvents.find((e) => e.type === 'load')!;
    expect(deflateLoad.status).toBe(200);
    expect(deflateLoad.responseText).toBe('hello-deflate-linkswift');

    const brEvents = await runXhr(service, {
      requestId: 'req-br',
      method: 'GET',
      url: `${primary.baseUrl}/br-json`,
      responseType: 'json'
    });
    const brLoad = brEvents.find((e) => e.type === 'load')!;
    expect(brLoad.status).toBe(200);
    expect(brLoad.responseJson).toEqual({ codec: 'br', ok: true });

    const badGzipEvents = await runXhr(service, {
      requestId: 'req-bad-gzip',
      method: 'GET',
      url: `${primary.baseUrl}/bad-gzip`,
      responseType: 'text'
    });
    const badTypes = badGzipEvents.map((e) => e.type);
    expect(badTypes).toContain('error');
    expect(badTypes).not.toContain('load');
    expect(service.activeCount).toBe(0);
  });

  it('handles consecutive reuse of the same requestId cleanly without breaking the new request', async () => {
    const service = new GmXhrService();
    const firstEvents: GmXhrEvent[] = [];

    // Start a hanging request with reused id
    service.send(
      {
        requestId: 'reused-id',
        method: 'GET',
        url: `${primary.baseUrl}/hang`
      },
      (ev) => firstEvents.push(ev)
    );

    // Immediately reuse the same requestId for a real request that should succeed
    const secondEvents = await runXhr(service, {
      requestId: 'reused-id',
      method: 'GET',
      url: `${primary.baseUrl}/gzip-json`,
      responseType: 'json'
    });

    expect(firstEvents.map((e) => e.type)).toContain('abort');
    const secondLoad = secondEvents.find((e) => e.type === 'load');
    expect(secondLoad).toBeDefined();
    expect(secondLoad?.responseJson).toEqual({ ok: true, msg: '你好LinkSwift' });

    // Also verify a reused requestId can still be aborted cleanly
    const thirdEvents: GmXhrEvent[] = [];
    service.send(
      {
        requestId: 'reused-id',
        method: 'GET',
        url: `${primary.baseUrl}/hang`
      },
      (ev) => thirdEvents.push(ev)
    );
    expect(service.abort('reused-id')).toBe(true);
    expect(thirdEvents.map((e) => e.type)).toContain('abort');
    expect(service.activeCount).toBe(0);
  });

  it('silently stops without error or load when abort() is called in a microtask from readyState === 2', async () => {
    const service = new GmXhrService();
    const events: GmXhrEvent[] = [];

    await new Promise<void>((resolve) => {
      service.send(
        {
          requestId: 'req-rs2-microtask-abort',
          method: 'GET',
          url: `${primary.baseUrl}/slow-stream`
        },
        (ev) => {
          events.push(ev);
          if (ev.type === 'readystatechange' && ev.readyState === 2) {
            void Promise.resolve().then(() => {
              const aborted = service.abort('req-rs2-microtask-abort');
              expect(aborted).toBe(true);
              setTimeout(resolve, 120);
            });
          }
        }
      );
    });

    const types = events.map((e) => e.type);
    expect(types).toContain('loadstart');
    expect(types).toContain('readystatechange');
    expect(types).toContain('abort');
    expect(types).not.toContain('error');
    expect(types).not.toContain('load');
    expect(service.activeCount).toBe(0);
  });

  it('merges session HttpOnly cookies with explicit Cookie header and preserves non-empty session values on empty explicit entries', async () => {
    expect(
      mergeCookieHeaders('__puus=secret; __pugs=real; vis=old', 'vis=1; __pugs=; extra=yes')
    ).toBe('__puus=secret; __pugs=real; vis=1; extra=yes');

    const { bridge, store } = createMemoryCookieBridge();
    store.set(
      primary.baseUrl,
      new Map([
        ['__puus', 'http-only-puus'],
        ['__pugs', 'http-only-pugs'],
        ['vis', 'old-vis']
      ])
    );
    const service = new GmXhrService(bridge);

    const events = await runXhr(service, {
      requestId: 'req-cookie-merge',
      method: 'GET',
      url: `${primary.baseUrl}/echo`,
      headers: {
        Cookie: 'vis=new-vis; __pugs='
      },
      responseType: 'json'
    });

    const load = events.find((e) => e.type === 'load')!;
    expect(load.status).toBe(200);
    const parsed = load.responseJson as { headers: Record<string, string> };
    expect(parsed.headers.cookie).toContain('__puus=http-only-puus');
    expect(parsed.headers.cookie).toContain('__pugs=http-only-pugs');
    expect(parsed.headers.cookie).toContain('vis=new-vis');
    expect(parsed.headers.cookie).not.toContain('vis=old-vis');
  });
});
