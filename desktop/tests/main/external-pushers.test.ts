import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildBitCometLink,
  buildIdmArgs,
  detectIdmExecutable,
  ExternalPusher,
  generateAria2cCommand,
  generateCurlCommand,
  generateDownloadCommand,
  pushToAbdm,
  pushToAria2,
  pushToBitComet,
  pushToExternal,
  pushToIdm,
  testAbdmConnection,
  testAria2Connection,
  testBitCometConnection,
  testExternalTarget,
  testIdmConfig
} from '../../src/main/external/index';
import { createDefaultConfig } from '../../src/main/store/config-store';

interface CapturedRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

const activeServers: Server[] = [];

async function startMockServer(
  handler: (req: CapturedRequest, res: ServerResponse) => void
): Promise<{ baseUrl: string; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const captured: CapturedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8')
      };
      requests.push(captured);
      handler(captured, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  activeServers.push(server);
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('Aria2 pusher', () => {
  it('sends aria2.addUri with and without secret, mapping out, dir, and headers', async () => {
    const { baseUrl, requests } = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: '1', jsonrpc: '2.0', result: 'gid-2089b05ecca3d829' }));
    });

    const withSecret = await pushToAria2(
      {
        id: 'a1',
        name: 'Local',
        rpcUrl: `${baseUrl}/jsonrpc`,
        secret: 'my-secret',
        dir: 'D:\\Default',
        isDefault: true
      },
      {
        url: 'https://cdn.example.com/file.zip',
        filename: 'bad:name/movie.mp4',
        headers: { 'User-Agent': 'LS/1.0', Referer: 'https://pan.baidu.com/' }
      }
    );

    expect(withSecret).toEqual({
      ok: true,
      message: '已推送至 Aria2',
      taskRef: 'gid-2089b05ecca3d829'
    });
    const body1 = JSON.parse(requests[0].body);
    expect(body1.jsonrpc).toBe('2.0');
    expect(body1.method).toBe('aria2.addUri');
    expect(body1.params).toEqual([
      'token:my-secret',
      ['https://cdn.example.com/file.zip'],
      {
        out: 'movie.mp4',
        dir: 'D:\\Default',
        header: ['User-Agent: LS/1.0', 'Referer: https://pan.baidu.com/']
      }
    ]);

    await pushToAria2(
      {
        id: 'a2',
        name: 'NoSecret',
        rpcUrl: `${baseUrl}/jsonrpc`,
        secret: '',
        dir: '',
        isDefault: true
      },
      {
        url: 'https://cdn.example.com/file2.zip',
        filename: 'file2.zip'
      }
    );
    const body2 = JSON.parse(requests[1].body);
    expect(body2.params).toEqual([['https://cdn.example.com/file2.zip'], { out: 'file2.zip' }]);
  });

  it('handles aria2.getVersion, RPC errors, and invalid URLs', async () => {
    const { baseUrl, requests } = await startMockServer((req, res) => {
      const payload = JSON.parse(req.body);
      if (payload.method === 'aria2.getVersion') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: payload.id, jsonrpc: '2.0', result: { version: '1.37.0' } }));
        return;
      }
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: payload.id, jsonrpc: '2.0', error: { code: 1, message: 'Unauthorized' } }));
    });

    const ver = await testAria2Connection({
      id: 'a1',
      name: 'Local',
      rpcUrl: `${baseUrl}/jsonrpc`,
      secret: 'tok',
      dir: '',
      isDefault: true
    });
    expect(ver.ok).toBe(true);
    expect(ver.version).toBe('1.37.0');
    expect(JSON.parse(requests[0].body).params).toEqual(['token:tok']);

    const errRes = await pushToAria2(
      { id: 'a1', name: 'Local', rpcUrl: `${baseUrl}/jsonrpc`, secret: 'wrong', dir: '', isDefault: true },
      { url: 'https://cdn.example.com/a.bin', filename: 'a.bin' }
    );
    expect(errRes.ok).toBe(false);
    expect(errRes.message).toContain('Unauthorized');

    const badUrl = await pushToAria2(
      { id: 'a1', name: 'Local', rpcUrl: `${baseUrl}/jsonrpc`, secret: '', dir: '', isDefault: true },
      { url: 'file:///C:/Windows/win.ini', filename: 'win.ini' }
    );
    expect(badUrl.ok).toBe(false);
  });
});

describe('ABDM pusher', () => {
  it('tests connection via POST /ping expecting pong', async () => {
    let reply = 'pong';
    const { baseUrl, requests } = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(reply);
    });

    const ok = await testAbdmConnection({ rpcUrl: `${baseUrl}/`, apiKey: 'abdm-key', dir: '' });
    expect(ok.ok).toBe(true);
    expect(requests[0].method).toBe('POST');
    expect(requests[0].url).toBe('/ping');
    expect(requests[0].headers['x-api-key']).toBe('abdm-key');
    expect(/^\d+$/.test(requests[0].body)).toBe(true);

    reply = 'not-pong';
    const fail = await testAbdmConnection({ rpcUrl: baseUrl, apiKey: '', dir: '' });
    expect(fail.ok).toBe(false);
  });

  it('pushes to /start-headless-download with exact LinkSwift payload and checks OK response', async () => {
    let reply = 'OK';
    const { baseUrl, requests } = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(reply);
    });

    const ok = await pushToAbdm(
      { rpcUrl: `${baseUrl}/`, apiKey: 'k-123', dir: 'D:\\ABDM' },
      {
        url: 'https://cdn.example.com/archive.7z',
        filename: 'archive.7z',
        headers: { Cookie: 'a=1', Referer: 'https://pan.quark.cn/' },
        downloadPage: 'https://pan.quark.cn/s/abc'
      }
    );
    expect(ok.ok).toBe(true);
    expect(requests[0].url).toBe('/start-headless-download');
    expect(requests[0].headers['x-api-key']).toBe('k-123');
    expect(JSON.parse(requests[0].body)).toEqual({
      downloadSource: {
        name: 'archive.7z',
        description: 'LinkSwift',
        link: 'https://cdn.example.com/archive.7z',
        headers: { Cookie: 'a=1', Referer: 'https://pan.quark.cn/' },
        downloadPage: 'https://pan.quark.cn/s/abc'
      },
      name: 'archive.7z',
      startDownload: true,
      folder: 'D:\\ABDM'
    });

    reply = 'ERR';
    const fail = await pushToAbdm(
      { rpcUrl: baseUrl, apiKey: '', dir: '' },
      { url: 'https://cdn.example.com/x.bin', filename: 'x.bin' }
    );
    expect(fail.ok).toBe(false);
    const payload2 = JSON.parse(requests[1].body);
    expect(payload2).not.toHaveProperty('folder');
    expect(payload2.downloadSource).not.toHaveProperty('downloadPage');
  });
});

describe('BitComet pusher', () => {
  it('encodes bc://http link safely with UTF-8 Chinese filenames and headers', () => {
    const link = buildBitCometLink('https://cdn.example.com/v.mp4?id=1', '中文 电影.mp4', {
      referer: 'https://pan.baidu.com/',
      'USER-AGENT': 'TestUA',
      Cookie: 'sid=42'
    });
    expect(link.startsWith('bc://http/')).toBe(true);
    const decoded = Buffer.from(link.slice('bc://http/'.length), 'base64').toString('utf8');
    expect(decoded.startsWith(`AA/${encodeURIComponent('中文 电影.mp4')}/?`)).toBe(true);
    expect(decoded.endsWith('ZZ')).toBe(true);
    const query = decoded.slice(decoded.indexOf('?') + 1, -2);
    const params = new URLSearchParams(query);
    expect(params.get('url')).toBe('https://cdn.example.com/v.mp4?id=1');
    expect(params.get('referrer')).toBe('https://pan.baidu.com/');
    expect(params.get('user_agent')).toBe('TestUA');
    expect(params.get('cookie')).toBe('sid=42');
  });

  it('posts form-urlencoded fields with Basic Auth, Origin, Referer and detects Add task failed!', async () => {
    let reply = '<html>Task added</html>';
    const { baseUrl, requests } = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(reply);
    });

    const ok = await pushToBitComet(
      {
        rpcUrl: `${baseUrl}/panel/task_add_httpftp_result`,
        username: 'user',
        password: 'testpass',
        dir: 'D:\\BC'
      },
      {
        url: 'https://cdn.example.com/iso.iso',
        filename: 'ubuntu.iso',
        headers: {
          referer: 'https://example.org/',
          'user-agent': 'UA/2',
          COOKIE: 'k=v'
        }
      }
    );
    expect(ok.ok).toBe(true);
    expect(requests[0].headers['content-type']).toContain('application/x-www-form-urlencoded');
    expect(requests[0].headers['authorization']).toBe(
      `Basic ${Buffer.from('user:testpass', 'utf8').toString('base64')}`
    );
    expect(requests[0].headers['origin']).toBe(baseUrl);
    expect(requests[0].headers['referer']).toBe(`${baseUrl}/panel/task_add_httpftp`);

    const params = new URLSearchParams(requests[0].body);
    expect(params.get('url')).toBe('https://cdn.example.com/iso.iso');
    expect(params.get('save_path')).toBe('D:\\BC');
    expect(params.get('file_name')).toBe('ubuntu.iso');
    expect(params.get('connection')).toBe('200');
    expect(params.get('referrer')).toBe('https://example.org/');
    expect(params.get('user_agent')).toBe('UA/2');
    expect(params.get('cookie')).toBe('k=v');

    reply = 'Add task failed! Invalid URL';
    const fail = await pushToBitComet(
      { rpcUrl: `${baseUrl}/panel/task_add_httpftp_result`, username: '', password: '', dir: '' },
      { url: 'https://cdn.example.com/iso.iso', filename: 'ubuntu.iso' }
    );
    expect(fail.ok).toBe(false);
    expect(requests[1].headers['authorization']).toBeUndefined();
  });

  it('tests BitComet connection including auth failure handling', async () => {
    let status = 200;
    const { baseUrl } = await startMockServer((_req, res) => {
      res.writeHead(status);
      res.end();
    });

    const ok = await testBitCometConnection({
      rpcUrl: `${baseUrl}/panel/task_add_httpftp_result`,
      username: 'u',
      password: 'p',
      dir: ''
    });
    expect(ok.ok).toBe(true);

    status = 401;
    const unauth = await testBitCometConnection({
      rpcUrl: `${baseUrl}/panel/task_add_httpftp_result`,
      username: 'u',
      password: 'bad',
      dir: ''
    });
    expect(unauth.ok).toBe(false);
  });
});

describe('IDM pusher', () => {
  it('builds strict argument array and rejects non-http/https URLs', () => {
    expect(
      buildIdmArgs({
        url: 'https://cdn.example.com/a.zip',
        filename: '../../my file.zip',
        dir: 'D:\\Downloads'
      })
    ).toEqual(['/d', 'https://cdn.example.com/a.zip', '/p', 'D:\\Downloads', '/f', 'my file.zip', '/n', '/a']);

    expect(buildIdmArgs({ url: 'http://cdn.example.com/b.zip', filename: 'b.zip' })).toEqual([
      '/d',
      'http://cdn.example.com/b.zip',
      '/f',
      'b.zip',
      '/n',
      '/a'
    ]);

    expect(() => buildIdmArgs({ url: 'javascript:alert(1)', filename: 'x' })).toThrow();
    expect(() => buildIdmArgs({ url: 'file:///C:/a.exe', filename: 'x' })).toThrow();
    expect(() => buildIdmArgs({ url: 'https://a.com/x\r\n&calc', filename: 'x' })).toThrow();
  });

  it('detects IDM executable, tests config, and invokes execFileFn with header warning', async () => {
    const x86Path = 'C:\\Program Files (x86)\\Internet Download Manager\\IDMan.exe';
    const existsFn = (p: string) => p === x86Path;
    expect(detectIdmExecutable(existsFn)).toBe(x86Path);
    expect(testIdmConfig({ exePath: '', dir: '' }, existsFn).ok).toBe(true);
    expect(testIdmConfig({ exePath: 'Z:\\nope\\IDMan.exe', dir: '' }, existsFn).ok).toBe(false);

    const execFileFn = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
    const res = await pushToIdm(
      { exePath: '', dir: 'D:\\IDM' },
      {
        url: 'https://cdn.example.com/f.bin',
        filename: 'f.bin',
        headers: { Cookie: 'secret=1' }
      },
      { existsFn, execFileFn }
    );

    expect(res.ok).toBe(true);
    expect(res.message).toContain('请求头');
    expect(execFileFn).toHaveBeenCalledWith(
      x86Path,
      ['/d', 'https://cdn.example.com/f.bin', '/p', 'D:\\IDM', '/f', 'f.bin', '/n', '/a'],
      { windowsHide: true }
    );
  });
});

describe('Command generators', () => {
  it('generates safely escaped curl and aria2c commands', () => {
    const curl = generateCurlCommand(
      'https://cdn.example.com/dl?a=1&b=2\r\n',
      '报告 "2026" 终版.pdf',
      {
        'User-Agent': 'UA "quoted" \\ path',
        Cookie: 'a=1;\r\nrm -rf /\0'
      }
    );
    expect(curl).not.toMatch(/[\r\n\0]/);
    expect(curl).toContain('curl -L -C - "https://cdn.example.com/dl?a=1&b=2"');
    expect(curl).toContain('-o "报告 _2026_ 终版.pdf"');
    expect(curl).toContain('-H "User-Agent: UA \\"quoted\\" \\\\ path"');
    expect(curl).toContain('-H "Cookie: a=1;rm -rf /"');

    const aria2c = generateAria2cCommand(
      'https://cdn.example.com/file.mp4',
      'my movie.mp4',
      {
        Referer: 'https://pan.baidu.com/"test"\n$(whoami)'
      }
    );
    expect(aria2c).not.toMatch(/[\r\n\0]/);
    expect(aria2c).toContain('aria2c "https://cdn.example.com/file.mp4" --out "my movie.mp4"');
    expect(aria2c).toContain('--header="Referer: https://pan.baidu.com/\\"test\\"\\$(whoami)"');

    expect(() => generateCurlCommand('ftp://example.com/a', 'a')).toThrow();
    expect(() => generateAria2cCommand('file:///etc/passwd', 'passwd')).toThrow();
  });

  it('dispatches via ExternalPusher, pushToExternal, testExternalTarget, and generateDownloadCommand', async () => {
    const { baseUrl } = await startMockServer((req, res) => {
      if (req.url === '/ping') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('pong');
        return;
      }
      if (req.url === '/start-headless-download') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('OK');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const cfg = createDefaultConfig('C:\\DL').external;
    cfg.abdm.rpcUrl = baseUrl;

    expect((await testExternalTarget(cfg, 'abdm')).ok).toBe(true);
    expect(
      (await pushToExternal(cfg, { target: 'abdm', url: 'https://e.com/a', filename: 'a.bin' })).ok
    ).toBe(true);

    const pusher = new ExternalPusher();
    expect(pusher.generateCommand('curl', 'https://e.com/a', 'a.bin')).toMatch(/^curl /);
    expect(generateDownloadCommand('aria2c', 'https://e.com/a', 'a.bin')).toMatch(/^aria2c /);
    expect(generateDownloadCommand('bitcomet', 'https://e.com/a', 'a.bin')).toMatch(/^bc:\/\/http\//);

    // Missing aria2 server
    expect(
      (await pushToExternal({ ...cfg, aria2: [] }, { target: 'aria2', url: 'https://e.com/a', filename: 'a' })).ok
    ).toBe(false);
  });
});
