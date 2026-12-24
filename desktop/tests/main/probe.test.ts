import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DownloadHttpError,
  createPinnedLookup,
  destroyDownloadAgents,
  filterHeadersForOrigin,
  openHttpStream,
  parseRetryAfterMs,
  probeUrl
} from '../../src/main/download/probe';

const activeServers: Server[] = [];
const activeTcpServers: TcpServer[] = [];

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  host = '127.0.0.1'
): Promise<{ baseUrl: string; port: number; server: Server }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  activeServers.push(server);
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://${host}:${port}`, port, server };
}

afterEach(async () => {
  destroyDownloadAgents();
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (activeTcpServers.length > 0) {
    const tcpServer = activeTcpServers.pop()!;
    await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
  }
});

describe('parseRetryAfterMs', () => {
  it('parses numeric seconds (integer, zero, decimal) and caps at 60s', () => {
    expect(parseRetryAfterMs('10')).toBe(10_000);
    expect(parseRetryAfterMs(' 0 ')).toBe(0);
    expect(parseRetryAfterMs('1.5')).toBe(1_500);
    expect(parseRetryAfterMs('120')).toBe(60_000);
    expect(parseRetryAfterMs('Infinity')).toBeUndefined();
    expect(parseRetryAfterMs('-5')).toBeUndefined();
  });

  it('parses HTTP-date relative to nowMs, clamping negative to 0 and max to 60s', () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    const future15s = new Date(now + 15_000).toUTCString();
    const future120s = new Date(now + 120_000).toUTCString();
    const past10s = new Date(now - 10_000).toUTCString();

    expect(parseRetryAfterMs(future15s, now)).toBe(15_000);
    expect(parseRetryAfterMs(future120s, now)).toBe(60_000);
    expect(parseRetryAfterMs(past10s, now)).toBe(0);
  });

  it('handles string[] headers and invalid inputs', () => {
    expect(parseRetryAfterMs(['5', '10'])).toBe(5_000);
    expect(parseRetryAfterMs([])).toBeUndefined();
    expect(parseRetryAfterMs('')).toBeUndefined();
    expect(parseRetryAfterMs('   ')).toBeUndefined();
    expect(parseRetryAfterMs('not-a-date')).toBeUndefined();
    expect(parseRetryAfterMs(undefined)).toBeUndefined();
  });
});

describe('DownloadHttpError & probeUrl retryAfterMs', () => {
  it('preserves optional retryAfterMs on DownloadHttpError and populates it in probeUrl', async () => {
    const errDefault = new DownloadHttpError('HTTP 500', 500);
    expect(errDefault.retryAfterMs).toBeUndefined();

    const errWithRetry = new DownloadHttpError('HTTP 429', 429, 'HTTP_ERROR', 4_500);
    expect(errWithRetry.retryAfterMs).toBe(4_500);

    const { baseUrl } = await startServer((_req, res) => {
      res.writeHead(503, { 'Retry-After': '12' });
      res.end('Busy');
    });

    await expect(probeUrl(`${baseUrl}/rate-limited`)).rejects.toMatchObject({
      name: 'DownloadHttpError',
      statusCode: 503,
      code: 'HTTP_ERROR',
      retryAfterMs: 12_000
    });
  });

  it('populates retryAfterMs on 403/410 and fallback errors in probeUrl', async () => {
    const { baseUrl } = await startServer((req, res) => {
      if (req.url === '/expired') {
        res.writeHead(403, { 'Retry-After': '7' });
        res.end();
        return;
      }
      if (req.url === '/fallback-503') {
        if (req.headers.range) {
          res.writeHead(416, { 'Content-Range': 'bytes */100' });
          res.end();
        } else {
          res.writeHead(503, { 'Retry-After': '9' });
          res.end();
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await expect(probeUrl(`${baseUrl}/expired`)).rejects.toMatchObject({
      statusCode: 403,
      code: 'LINK_EXPIRED',
      retryAfterMs: 7_000
    });

    await expect(probeUrl(`${baseUrl}/fallback-503`)).rejects.toMatchObject({
      statusCode: 503,
      code: 'HTTP_ERROR',
      retryAfterMs: 9_000
    });
  });
});

describe('openHttpStream resolvedIp & redirect behavior', () => {
  it('routes non-existent hostname to resolvedIp while preserving Host header', async () => {
    let seenHost: string | undefined;
    const { port } = await startServer((req, res) => {
      seenHost = req.headers.host;
      res.writeHead(200, { 'Content-Length': '2' });
      res.end('ok');
    }, '127.0.0.1');

    const stream = await openHttpStream(
      `http://mock-cdn.invalid:${port}/file`,
      {},
      { resolvedIp: '127.0.0.1', resolvedFamily: 4 }
    );

    const chunks: Buffer[] = [];
    for await (const chunk of stream.res) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }

    expect(stream.statusCode).toBe(200);
    expect(seenHost).toBe(`mock-cdn.invalid:${port}`);
    expect(Buffer.concat(chunks).toString('utf8')).toBe('ok');
  });

  it('isolates keep-alive agent sockets per resolvedIp for the same hostname and port', async () => {
    let srv1Hits = 0;
    let srv2Hits = 0;

    // Bind two servers on the exact same port across distinct loopback IPs (127.0.0.1 and 127.0.0.2).
    // If the agent pool collided on host:port alone, the second request would reuse srv1's socket!
    const srv1 = createServer((_req, res) => {
      srv1Hits++;
      res.writeHead(200, { 'Content-Length': '4', Connection: 'keep-alive' });
      res.end('srv1');
    });
    await new Promise<void>((resolve) => srv1.listen(0, '127.0.0.1', resolve));
    activeServers.push(srv1);
    const { port } = srv1.address() as AddressInfo;

    const srv2 = createServer((_req, res) => {
      srv2Hits++;
      res.writeHead(200, { 'Content-Length': '4', Connection: 'keep-alive' });
      res.end('srv2');
    });
    await new Promise<void>((resolve, reject) => {
      srv2.once('error', reject);
      srv2.listen(port, '127.0.0.2', () => resolve());
    });
    activeServers.push(srv2);

    const readBody = async (resolvedIp: string): Promise<string> => {
      const stream = await openHttpStream(
        `http://mock-cdn.invalid:${port}/asset`,
        {},
        { resolvedIp, resolvedFamily: 4 }
      );
      const bufs: Buffer[] = [];
      for await (const chunk of stream.res) {
        bufs.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return Buffer.concat(bufs).toString('utf8');
    };

    // First request warms keep-alive socket to 127.0.0.1
    expect(await readBody('127.0.0.1')).toBe('srv1');
    // Second request to same hostname+port but different resolvedIp MUST hit srv2, not reuse srv1's idle socket
    expect(await readBody('127.0.0.2')).toBe('srv2');
    // Third request back to 127.0.0.1 still routes to srv1
    expect(await readBody('127.0.0.1')).toBe('srv1');

    expect(srv1Hits).toBe(2);
    expect(srv2Hits).toBe(1);
  });

  it('drops initial resolvedIp when redirected to a different hostname', async () => {
    const target = await startServer((req, res) => {
      res.writeHead(200, { 'Content-Length': '6' });
      res.end(req.url === '/target' ? 'target' : 'wrong!');
    }, '127.0.0.1');

    // Listen on 127.0.0.2 for the initial host so that if resolvedIp ('127.0.0.2') leaked
    // onto the redirect target (127.0.0.1:<target.port>), connecting to 127.0.0.2:<target.port> would fail or hit the wrong server.
    const redirector = await startServer((_req, res) => {
      res.writeHead(302, { Location: `${target.baseUrl}/target` });
      res.end();
    }, '127.0.0.2');

    const stream = await openHttpStream(
      `http://mock-cdn.invalid:${redirector.port}/start`,
      {},
      { resolvedIp: '127.0.0.2', resolvedFamily: 4 }
    );

    const chunks: Buffer[] = [];
    for await (const chunk of stream.res) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }

    expect(stream.statusCode).toBe(200);
    expect(stream.finalUrl).toBe(`${target.baseUrl}/target`);
    expect(Buffer.concat(chunks).toString('utf8')).toBe('target');
  });

  it('sends hostname SNI on HTTPS + resolvedIp and omits IPv6 literal SNI on https://[::1]', async () => {
    const captureClientHelloSni = async (
      host: string
    ): Promise<{ port: number; sniPromise: Promise<string | null> }> => {
      let resolveSni!: (value: string | null) => void;
      const sniPromise = new Promise<string | null>((resolve) => {
        resolveSni = resolve;
      });
      const tcpServer = createTcpServer((socket) => {
        const chunks: Buffer[] = [];
        socket.once('data', (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          const buf = Buffer.concat(chunks);
          // Parse TLS ClientHello SNI extension (type 0x0000)
          let sni: string | null = null;
          if (buf.length > 43 && buf[0] === 0x16 && buf[5] === 0x01) {
            let offset = 43; // record(5) + handshake(4) + version(2) + random(32)
            if (offset < buf.length) {
              offset += 1 + buf[offset]; // session id
            }
            if (offset + 2 <= buf.length) {
              offset += 2 + buf.readUInt16BE(offset); // cipher suites
            }
            if (offset < buf.length) {
              offset += 1 + buf[offset]; // compression methods
            }
            if (offset + 2 <= buf.length) {
              const extEnd = Math.min(buf.length, offset + 2 + buf.readUInt16BE(offset));
              offset += 2;
              while (offset + 4 <= extEnd) {
                const extType = buf.readUInt16BE(offset);
                const extLen = buf.readUInt16BE(offset + 2);
                offset += 4;
                if (extType === 0x0000 && offset + 5 <= extEnd) {
                  const nameType = buf[offset + 2];
                  const nameLen = buf.readUInt16BE(offset + 3);
                  if (nameType === 0 && offset + 5 + nameLen <= extEnd) {
                    sni = buf.subarray(offset + 5, offset + 5 + nameLen).toString('ascii');
                  }
                  break;
                }
                offset += extLen;
              }
            }
          }
          resolveSni(sni);
          socket.destroy();
        });
      });
      await new Promise<void>((resolve, reject) => {
        tcpServer.once('error', reject);
        tcpServer.listen(0, host, () => resolve());
      });
      activeTcpServers.push(tcpServer);
      const { port } = tcpServer.address() as AddressInfo;
      return { port, sniPromise };
    };

    // 1) HTTPS to domain with resolvedIp: MUST send domain as TLS SNI
    const domainServer = await captureClientHelloSni('127.0.0.1');
    await expect(
      openHttpStream(
        `https://mock-cdn.invalid:${domainServer.port}/file`,
        {},
        { resolvedIp: '127.0.0.1', resolvedFamily: 4, timeoutMs: 3_000 }
      )
    ).rejects.toThrow();
    expect(await domainServer.sniPromise).toBe('mock-cdn.invalid');

    // 2) HTTPS to IPv6 literal [::1]: MUST NOT send "[::1]" or "::1" as TLS SNI
    let ipv6Server: { port: number; sniPromise: Promise<string | null> } | null = null;
    try {
      ipv6Server = await captureClientHelloSni('::1');
    } catch {
      // Skip live ::1 bind only if IPv6 loopback is disabled on host
    }
    if (ipv6Server) {
      await expect(
        openHttpStream(
          `https://[::1]:${ipv6Server.port}/file`,
          {},
          { resolvedIp: '[::1]', timeoutMs: 3_000 }
        )
      ).rejects.toThrow();
      expect(await ipv6Server.sniPromise).toBeNull();
    }
  });

  it('supports Node { all: true } lookup callback shape and bracketed IPv6 in createPinnedLookup', () => {
    const v4Lookup = createPinnedLookup('127.0.0.1');
    let allResult: unknown;
    v4Lookup('mock-cdn.invalid', { all: true }, (_err, addresses) => {
      allResult = addresses;
    });
    expect(allResult).toEqual([{ address: '127.0.0.1', family: 4 }]);

    let singleAddress: unknown;
    let singleFamily: unknown;
    v4Lookup('mock-cdn.invalid', { family: 0 }, (_err, address, family) => {
      singleAddress = address;
      singleFamily = family;
    });
    expect(singleAddress).toBe('127.0.0.1');
    expect(singleFamily).toBe(4);

    let directAddress: unknown;
    let directFamily: unknown;
    v4Lookup('mock-cdn.invalid', (_err: unknown, address: unknown, family: unknown) => {
      directAddress = address;
      directFamily = family;
    });
    expect(directAddress).toBe('127.0.0.1');
    expect(directFamily).toBe(4);

    // Bracketed IPv6 is normalized before net.isIP detection and callback output
    const v6Lookup = createPinnedLookup(' [::1] ');
    let v6AllResult: unknown;
    v6Lookup('mock-cdn.invalid', { all: true }, (_err, addresses) => {
      v6AllResult = addresses;
    });
    expect(v6AllResult).toEqual([{ address: '::1', family: 6 }]);
  });

  it('preserves Cookie across same-pan HTTPS subdomain redirects while stripping Authorization and cross-site/downgraded cookies', () => {
    const baseHeaders = {
      Cookie: '__puus=secret',
      Authorization: 'Bearer top-secret',
      'User-Agent': 'QuarkPC'
    };

    const samePan = filterHeadersForOrigin(
      baseHeaders,
      'https://dl-pc-zb.quark.cn/file',
      'https://pds-dl.quark.cn/real-file'
    );
    expect(samePan.Cookie).toBe('__puus=secret');
    expect(samePan.Authorization).toBeUndefined();
    expect(samePan['User-Agent']).toBe('QuarkPC');

    const downgraded = filterHeadersForOrigin(
      baseHeaders,
      'https://dl-pc-zb.quark.cn/file',
      'http://pds-dl.quark.cn/real-file'
    );
    expect(downgraded.Cookie).toBeUndefined();
    expect(downgraded.Authorization).toBeUndefined();

    const httpToHttps = filterHeadersForOrigin(
      baseHeaders,
      'http://dl-pc-zb.quark.cn/file',
      'https://pds-dl.quark.cn/real-file'
    );
    expect(httpToHttps.Cookie).toBeUndefined();
    expect(httpToHttps.Authorization).toBeUndefined();

    const crossSite = filterHeadersForOrigin(
      baseHeaders,
      'https://dl-pc-zb.quark.cn/file',
      'https://cdn.other.com/real-file'
    );
    expect(crossSite.Cookie).toBeUndefined();
    expect(crossSite.Authorization).toBeUndefined();
  });

  it('MEDIUM #8: strips all SENSITIVE_HEADER_KEYS on cross-origin redirects', () => {
    const sensitiveHeaders = {
      Authorization: 'Bearer secret',
      'Proxy-Authorization': 'Basic proxy-secret',
      Cookie: 'sid=abc',
      'Set-Cookie': 'sid=xyz',
      'X-Captcha-Token': 'cap-tok',
      'X-Device-Id': 'dev-id',
      Accesstoken: 'tcloud-tok',
      LoginUuid: 'pan123-uuid',
      'Mcloud-Sign': 'mcloud-sig',
      Signature: 'sig-123',
      'User-Agent': 'LinkSwift/2.0',
      Referer: 'https://www.example.com/'
    };

    const crossOrigin = filterHeadersForOrigin(
      sensitiveHeaders,
      'https://api.example.com/start',
      'https://cdn.other.org/file'
    );
    expect(crossOrigin).toEqual({
      'User-Agent': 'LinkSwift/2.0',
      Referer: 'https://www.example.com/'
    });

    const sameOrigin = filterHeadersForOrigin(
      sensitiveHeaders,
      'https://api.example.com/start',
      'https://api.example.com/next'
    );
    expect(sameOrigin).toEqual(sensitiveHeaders);
  });
});
