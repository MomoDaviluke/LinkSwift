import { afterEach, describe, expect, it, vi } from 'vitest';
import { LanzouDriver } from '../../src/main/drivers/lanzou-driver';
import type { LanzouResolver } from '../../src/main/pan/lanzou-resolver';

afterEach(() => {
  vi.useRealTimers();
});

function createMockResolver(overrides: Partial<LanzouResolver> = {}): LanzouResolver {
  return {
    resolveShare: vi.fn(),
    resolveDirectLink: vi.fn(),
    ...overrides
  } as unknown as LanzouResolver;
}

describe('LanzouDriver', () => {
  it('exposes native shareResolve capabilities and marks listDir unsupported', async () => {
    const driver = new LanzouDriver(createMockResolver());
    expect(driver.id).toBe('lanzou');
    expect(driver.panId).toBe('lanzou');
    expect(driver.capabilities).toEqual({
      browse: false,
      search: false,
      directDownload: true,
      shareResolve: true,
      authKind: 'none'
    });
    expect(await driver.getAuthStatus()).toMatchObject({ authenticated: true, mode: 'native' });
    await expect(driver.listDir()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('resolves single-file share and returns cached direct link without a second HTTP round-trip', async () => {
    const resolveShare = vi.fn().mockResolvedValue({
      kind: 'file',
      title: 'tool.zip',
      shareUrl: 'https://wwa.lanzouo.com/iABC123',
      files: [
        {
          id: 'iABC123',
          name: 'tool.zip',
          sizeText: '12.5 M',
          shareUrl: 'https://wwa.lanzouo.com/iABC123',
          downloadUrl: 'https://developer-oss.lanrar.com/file/tool.zip',
          headers: { Referer: 'https://wwa.lanzouo.com/' }
        }
      ]
    });
    const resolveDirectLink = vi.fn();
    const driver = new LanzouDriver(createMockResolver({ resolveShare, resolveDirectLink }));

    const result = await driver.resolveShare('https://wwa.lanzouo.com/iABC123');
    expect(result.driverId).toBe('lanzou');
    expect(result.kind).toBe('file');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      id: 'https://wwa.lanzouo.com/iABC123',
      path: 'https://wwa.lanzouo.com/iABC123',
      name: 'tool.zip',
      isDir: false,
      sizeBytes: Math.round(12.5 * 1024 * 1024),
      panId: 'lanzou',
      driverId: 'lanzou'
    });

    const link = await driver.getDownloadLink(result.items[0]);
    expect(link).toEqual({
      url: 'https://developer-oss.lanrar.com/file/tool.zip',
      filename: 'tool.zip',
      sizeBytes: Math.round(12.5 * 1024 * 1024),
      headers: { Referer: 'https://wwa.lanzouo.com/' },
      panId: 'lanzou'
    });
    expect(resolveDirectLink).not.toHaveBeenCalled();

    // Mutating returned headers must not corrupt cached headers
    link.headers.Referer = 'https://mutated.example.com/';
    const linkAgain = await driver.getDownloadLink(result.items[0]);
    expect(linkAgain.headers.Referer).toBe('https://wwa.lanzouo.com/');
  });

  it('resolves folder share entries and reuses cached folder password for getDownloadLink', async () => {
    const resolveShare = vi.fn().mockResolvedValue({
      kind: 'folder',
      title: '资源合集',
      shareUrl: 'https://wwa.lanzouo.com/b00folder',
      files: [
        {
          id: 'iFileOne',
          name: 'one.pdf',
          sizeText: '500 K',
          shareUrl: 'https://wwa.lanzouo.com/iFileOne'
        },
        {
          id: 'iFileTwo',
          name: 'two.7z',
          sizeText: '1.2 G',
          shareUrl: 'https://wwa.lanzouo.com/iFileTwo'
        }
      ]
    });
    const resolveDirectLink = vi.fn().mockResolvedValue({
      url: 'https://developer-oss.lanrar.com/file/one.pdf',
      filename: 'one.pdf',
      headers: { 'User-Agent': 'test-ua' }
    });
    const driver = new LanzouDriver(createMockResolver({ resolveShare, resolveDirectLink }));

    const result = await driver.resolveShare('https://wwa.lanzouo.com/b00folder', 'pw99');
    expect(result.kind).toBe('folder');
    expect(result.items).toHaveLength(2);

    const link = await driver.getDownloadLink(result.items[0]);
    expect(resolveDirectLink).toHaveBeenCalledWith('https://wwa.lanzouo.com/iFileOne', 'pw99');
    expect(link.url).toBe('https://developer-oss.lanrar.com/file/one.pdf');
    expect(link.panId).toBe('lanzou');

    // Subsequent call uses cached direct link
    resolveDirectLink.mockClear();
    const cachedLink = await driver.getDownloadLink(result.items[0]);
    expect(resolveDirectLink).not.toHaveBeenCalled();
    expect(cachedLink.url).toBe('https://developer-oss.lanrar.com/file/one.pdf');
  });

  it('handles password_required and browser_required results cleanly', async () => {
    const resolveShare = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'password_required',
        title: '加密文件',
        shareUrl: 'https://wwa.lanzouo.com/iLocked',
        files: []
      })
      .mockResolvedValueOnce({
        kind: 'browser_required',
        title: '需要内置浏览器校验',
        shareUrl: 'https://wwa.lanzouo.com/iWaf',
        files: []
      });
    const driver = new LanzouDriver(createMockResolver({ resolveShare }));

    const pwdRes = await driver.resolveShare('https://wwa.lanzouo.com/iLocked');
    expect(pwdRes).toMatchObject({ kind: 'password_required', driverId: 'lanzou', items: [] });

    const wafRes = await driver.resolveShare('https://wwa.lanzouo.com/iWaf');
    expect(wafRes).toMatchObject({ kind: 'browser_required', driverId: 'lanzou', items: [] });
  });

  it('rejects non-lanzou share URLs and embedded credentials in direct links', async () => {
    const resolveDirectLink = vi.fn().mockResolvedValue({
      url: 'https://user:pass@developer-oss.lanrar.com/file/bad.zip',
      filename: 'bad.zip',
      headers: {}
    });
    const driver = new LanzouDriver(createMockResolver({ resolveDirectLink }));

    await expect(driver.resolveShare('https://example.com/not-lanzou')).rejects.toMatchObject({
      code: 'INVALID_PATH'
    });
    await expect(
      driver.getDownloadLink({
        id: 'https://evil.example.com/file',
        name: 'bad.zip',
        path: 'https://evil.example.com/file',
        isDir: false,
        sizeBytes: 0,
        updatedAt: 0,
        driverId: 'lanzou'
      })
    ).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(
      driver.getDownloadLink({
        id: 'https://wwa.lanzouo.com/iCred',
        name: 'bad.zip',
        path: 'https://wwa.lanzouo.com/iCred',
        isDir: false,
        sizeBytes: 0,
        updatedAt: 0,
        driverId: 'lanzou'
      })
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('sanitizes upstream error text, blocks http/private/loopback direct URLs, rejects share URL credentials, expires cache after TTL, and keeps 180-item folder passwords', async () => {
    const entryFor = (shareUrl: string) => ({
      id: shareUrl,
      name: 'f.zip',
      path: shareUrl,
      isDir: false,
      sizeBytes: 0,
      updatedAt: 0,
      driverId: 'lanzou'
    });

    // Fixed error sanitization (raw upstream error must NOT leak)
    const leakingResolver = createMockResolver({
      resolveShare: vi
        .fn()
        .mockRejectedValue(new Error('upstream crash token=SECRET_RAW_DETAIL https://internal.host/x'))
    });
    const leakingDriver = new LanzouDriver(leakingResolver);
    await expect(
      leakingDriver.resolveShare('https://wwa.lanzouo.com/iLeak')
    ).rejects.toThrow('蓝奏云分享链接解析失败');

    // Embedded credentials in share URL rejected
    await expect(
      leakingDriver.resolveShare('https://user:pass@wwa.lanzouo.com/iCredShare')
    ).rejects.toMatchObject({ code: 'INVALID_PATH' });

    // Non-HTTPS and private/loopback direct download URLs rejected
    const blockedUrls = [
      'http://developer-oss.lanrar.com/file/insecure.zip',
      'https://localhost/file/a.zip',
      'https://127.0.0.1/file/a.zip',
      'https://10.0.0.5/file/a.zip',
      'https://192.168.1.10/file/a.zip',
      'https://169.254.169.254/latest/meta-data',
      'https://172.16.0.1/file/a.zip',
      'https://[::1]/file/a.zip',
      'https://[::ffff:127.0.0.1]/file/a.zip',
      'https://0.0.0.0/file/a.zip'
    ];
    for (let i = 0; i < blockedUrls.length; i++) {
      const url = blockedUrls[i];
      const badDriver = new LanzouDriver(
        createMockResolver({
          resolveDirectLink: vi.fn().mockResolvedValue({ url, filename: 'a.zip', headers: {} })
        })
      );
      await expect(
        badDriver.getDownloadLink(entryFor(`https://wwa.lanzouo.com/iBlk${i}`))
      ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    }

    // Cache TTL expiry triggers re-resolution
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T00:00:00Z'));
    const resolveShare = vi.fn().mockResolvedValue({
      kind: 'file',
      title: 'ttl.zip',
      shareUrl: 'https://wwa.lanzouo.com/iTtl',
      files: [
        {
          id: 'iTtl',
          name: 'ttl.zip',
          shareUrl: 'https://wwa.lanzouo.com/iTtl',
          downloadUrl: 'https://developer-oss.lanrar.com/file/ttl-1.zip',
          headers: { Referer: 'https://wwa.lanzouo.com/' }
        }
      ]
    });
    const resolveDirectLink = vi.fn().mockResolvedValue({
      url: 'https://developer-oss.lanrar.com/file/ttl-2.zip',
      filename: 'ttl.zip',
      headers: { Referer: 'https://wwa.lanzouo.com/' }
    });
    const ttlDriver = new LanzouDriver(createMockResolver({ resolveShare, resolveDirectLink }));
    const res = await ttlDriver.resolveShare('https://wwa.lanzouo.com/iTtl');
    expect((await ttlDriver.getDownloadLink(res.items[0])).url).toBe(
      'https://developer-oss.lanrar.com/file/ttl-1.zip'
    );
    expect(resolveDirectLink).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    expect((await ttlDriver.getDownloadLink(res.items[0])).url).toBe(
      'https://developer-oss.lanrar.com/file/ttl-2.zip'
    );
    expect(resolveDirectLink).toHaveBeenCalledTimes(1);

    // 180-item folder retains password for the very first entry (MAX_CACHE_ENTRIES >= 256)
    const manyFiles = Array.from({ length: 180 }, (_, idx) => ({
      id: `iItem${idx}`,
      name: `item-${idx}.zip`,
      shareUrl: `https://wwa.lanzouo.com/iItem${idx}`
    }));
    const folderResolveShare = vi.fn().mockResolvedValue({
      kind: 'folder',
      title: '大合集',
      shareUrl: 'https://wwa.lanzouo.com/bBigFolder',
      files: manyFiles
    });
    const folderResolveDirect = vi.fn().mockResolvedValue({
      url: 'https://developer-oss.lanrar.com/file/item-0.zip',
      filename: 'item-0.zip',
      headers: {}
    });
    const folderDriver = new LanzouDriver(
      createMockResolver({
        resolveShare: folderResolveShare,
        resolveDirectLink: folderResolveDirect
      })
    );
    const folderRes = await folderDriver.resolveShare('https://wwa.lanzouo.com/bBigFolder', 'bigpw');
    await folderDriver.getDownloadLink(folderRes.items[0]);
    expect(folderResolveDirect).toHaveBeenCalledWith(
      'https://wwa.lanzouo.com/iItem0',
      'bigpw'
    );
  });

  it('allows DNS hostnames starting with fc/fd while blocking IPv6 ULA literals', async () => {
    const allowedHosts = [
      'https://fc-cdn.example.com/file/ok.zip',
      'https://fd01.example.com/file/ok2.zip'
    ];
    for (let i = 0; i < allowedHosts.length; i++) {
      const url = allowedHosts[i];
      const driver = new LanzouDriver(
        createMockResolver({
          resolveDirectLink: vi.fn().mockResolvedValue({ url, filename: 'ok.zip', headers: {} })
        })
      );
      const link = await driver.getDownloadLink({
        id: `https://wwa.lanzouo.com/iOk${i}`,
        name: 'ok.zip',
        path: `https://wwa.lanzouo.com/iOk${i}`,
        isDir: false,
        sizeBytes: 0,
        updatedAt: 0,
        driverId: 'lanzou'
      });
      expect(link.url).toBe(url);
    }

    const blockedUla = ['https://[fc00::1]/file/bad.zip', 'https://[fd12:3456::1]/file/bad.zip'];
    for (let i = 0; i < blockedUla.length; i++) {
      const url = blockedUla[i];
      const driver = new LanzouDriver(
        createMockResolver({
          resolveDirectLink: vi.fn().mockResolvedValue({ url, filename: 'bad.zip', headers: {} })
        })
      );
      await expect(
        driver.getDownloadLink({
          id: `https://wwa.lanzouo.com/iUla${i}`,
          name: 'bad.zip',
          path: `https://wwa.lanzouo.com/iUla${i}`,
          isDir: false,
          sizeBytes: 0,
          updatedAt: 0,
          driverId: 'lanzou'
        })
      ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    }
  });
});
