import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DriverError } from '../../src/main/drivers/types';
import {
  buildWebDavAuthHeader,
  buildWebDavRequestUrl,
  testWebDavConnection,
  WebDavDriver,
  type WebDavFetch
} from '../../src/main/drivers/webdav-driver';
import {
  decodeXmlEntities,
  MAX_WEBDAV_XML_BYTES,
  parseWebDavPropfindXml
} from '../../src/main/drivers/webdav-xml';
import { normalizeWebDavRootPath, WebDavMountStore } from '../../src/main/store/webdav-store';

const tempDirs: string[] = [];

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-webdav-driver-'));
  tempDirs.push(dir);
  return new WebDavMountStore(join(dir, 'mounts.json'));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('normalizeWebDavRootPath hardening', () => {
  it('rejects oversized input, malformed percent-encoding, and multi-encoded traversal', () => {
    expect(() => normalizeWebDavRootPath('/' + 'a'.repeat(1024))).toThrow();
    expect(() => normalizeWebDavRootPath('/bad%ZZpath')).toThrow();
    expect(() => normalizeWebDavRootPath('/%E0%A4%A')).toThrow();
    expect(() => normalizeWebDavRootPath('/%252e%252e/secret')).toThrow();
    expect(() => normalizeWebDavRootPath('/a/%252f/b')).toThrow();
    expect(() => normalizeWebDavRootPath('/a/%255c/b')).toThrow();
    expect(() => normalizeWebDavRootPath('/%25252e%25252e/etc')).toThrow();
    expect(normalizeWebDavRootPath('/%E6%96%87%E6%A1%A3/sub')).toBe('/%E6%96%87%E6%A1%A3/sub');
  });
});

describe('parseWebDavPropfindXml', () => {
  it('parses D:, d:, and default namespaces, decodes Chinese hrefs and XML entities, skips self, and sorts folders first', () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/dav/media/</D:href>
    <D:propstat>
      <D:status>HTTP/1.1 200 OK</D:status>
      <D:prop>
        <D:displayname>media</D:displayname>
        <D:resourcetype><D:collection/></D:resourcetype>
      </D:prop>
    </D:propstat>
  </D:response>
  <d:response>
    <d:href>/dav/media/%E6%BC%94%E7%A4%BA%20A%26B.mkv</d:href>
    <d:propstat>
      <d:status>HTTP/1.1 200 OK</d:status>
      <d:prop>
        <d:displayname>A &amp; B &lt;1&gt; &quot;hi&quot; &apos;ok&apos; &#x2713; &amp;lt;</d:displayname>
        <d:getcontentlength>2048</d:getcontentlength>
        <d:getlastmodified>Wed, 21 Oct 2015 07:28:00 GMT</d:getlastmodified>
        <d:getcontenttype>video/x-matroska</d:getcontenttype>
        <d:resourcetype/>
      </d:prop>
    </d:propstat>
    <d:propstat>
      <d:status>HTTP/1.1 404 Not Found</d:status>
      <d:prop>
        <d:getcontentlength>999999</d:getcontentlength>
      </d:prop>
    </d:propstat>
  </d:response>
  <response xmlns="DAV:">
    <href>/dav/media/%E8%B5%84%E6%96%99%E5%A4%B9/</href>
    <propstat>
      <status>HTTP/1.1 200 OK</status>
      <prop>
        <resourcetype><collection/></resourcetype>
        <getlastmodified>Thu, 22 Oct 2015 08:00:00 GMT</getlastmodified>
      </prop>
    </propstat>
  </response>
  <D:response>
    <D:href>/dav/media/%E4%B8%AD%E6%96%87%E6%96%87%E4%BB%B6.zip</D:href>
    <D:propstat>
      <D:status>HTTP/1.1 200 OK</D:status>
      <D:prop>
        <D:getcontentlength>512</D:getcontentlength>
      </D:prop>
    </D:propstat>
  </D:response>
</D:multistatus>`;

    const entries = parseWebDavPropfindXml(xml, {
      driverId: 'webdav:m1',
      mountBaseUrl: 'https://nas.example.com/dav',
      rootPath: '/media',
      currentPath: '/'
    });

    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({
      id: '/资料夹',
      name: '资料夹',
      path: '/资料夹',
      isDir: true,
      sizeBytes: 0,
      driverId: 'webdav:m1'
    });
    expect(entries[1]).toMatchObject({
      id: '/中文文件.zip',
      name: '中文文件.zip',
      path: '/中文文件.zip',
      isDir: false,
      sizeBytes: 512,
      driverId: 'webdav:m1'
    });
    expect(entries[2]).toMatchObject({
      id: '/演示 A&B.mkv',
      name: 'A & B <1> "hi" \'ok\' ✓ &lt;',
      path: '/演示 A&B.mkv',
      isDir: false,
      sizeBytes: 2048,
      mimeType: 'video/x-matroska',
      updatedAt: Date.parse('Wed, 21 Oct 2015 07:28:00 GMT'),
      driverId: 'webdav:m1'
    });
  });

  it('rejects XXE <!DOCTYPE and <!ENTITY declarations and oversized XML payloads', () => {
    expect(() =>
      parseWebDavPropfindXml('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><D:multistatus/>', {
        driverId: 'webdav:m1',
        mountBaseUrl: 'https://nas.example.com/dav',
        rootPath: '/',
        currentPath: '/'
      })
    ).toThrowError(DriverError);

    expect(() =>
      parseWebDavPropfindXml('<!entity test "x"><D:multistatus/>', {
        driverId: 'webdav:m1',
        mountBaseUrl: 'https://nas.example.com/dav',
        rootPath: '/',
        currentPath: '/'
      })
    ).toThrowError(DriverError);

    const huge = 'a'.repeat(MAX_WEBDAV_XML_BYTES + 1);
    expect(() =>
      parseWebDavPropfindXml(huge, {
        driverId: 'webdav:m1',
        mountBaseUrl: 'https://nas.example.com/dav',
        rootPath: '/',
        currentPath: '/'
      })
    ).toThrowError(DriverError);
  });

  it('filters out cross-origin, protocol-relative, traversal, backslash, control-char, and out-of-root hrefs', () => {
    const xml = `<D:multistatus xmlns:D="DAV:">
      <D:response><D:href>https://evil.example.com/dav/media/steal.bin</D:href><D:propstat><D:prop><D:displayname>evil</D:displayname></D:prop></D:propstat></D:response>
      <D:response><D:href>//evil.example.com/dav/media/proto.bin</D:href><D:propstat><D:prop><D:displayname>proto</D:displayname></D:prop></D:propstat></D:response>
      <D:response><D:href>/dav/media/../other/secret.txt</D:href><D:propstat><D:prop><D:displayname>up</D:displayname></D:prop></D:propstat></D:response>
      <D:response><D:href>/dav/media/%2e%2e/secret.txt</D:href><D:propstat><D:prop><D:displayname>enc-up</D:displayname></D:prop></D:propstat></D:response>
      <D:response><D:href>/dav/media/%252e%252e/secret.txt</D:href><D:propstat><D:prop><D:displayname>double-up</D:displayname></D:prop></D:propstat></D:response>
      <D:response><D:href>/dav/other/outside.txt</D:href><D:propstat><D:prop><D:displayname>outside</D:displayname></D:prop></D:propstat></D:response>
      <D:response><D:href>/dav/media/bad\\file.txt</D:href><D:propstat><D:prop><D:displayname>backslash</D:displayname></D:prop></D:propstat></D:response>
      <D:response><D:href>/dav/media/bad\nfile.txt</D:href><D:propstat><D:prop><D:displayname>ctrl</D:displayname></D:prop></D:propstat></D:response>
      <D:response><D:href>/dav/media/safe.txt</D:href><D:propstat><D:prop><D:displayname>safe.txt</D:displayname><D:getcontentlength>42</D:getcontentlength></D:prop></D:propstat></D:response>
    </D:multistatus>`;

    const entries = parseWebDavPropfindXml(xml, {
      driverId: 'webdav:m1',
      mountBaseUrl: 'https://nas.example.com/dav',
      rootPath: '/media',
      currentPath: '/'
    });

    expect(entries).toHaveLength(1);
    expect(entries[0].path).toBe('/safe.txt');
  });

  it('decodes XML entities in a single pass without double-unescaping', () => {
    expect(decodeXmlEntities('&amp;lt;script&amp;gt; &#65; &#x42;')).toBe('&lt;script&gt; A B');
  });
});

describe('WebDavDriver helpers & connection test', () => {
  it('builds safe request URLs preserving literal % and %20 filenames, and builds Basic Auth headers', () => {
    expect(
      buildWebDavRequestUrl('https://nas.example.com/dav/', '/媒体', '/电影/demo file.mkv')
    ).toBe(
      'https://nas.example.com/dav/%E5%AA%92%E4%BD%93/%E7%94%B5%E5%BD%B1/demo%20file.mkv'
    );
    expect(
      buildWebDavRequestUrl('https://nas.example.com/dav', '/media', '/100%.pdf')
    ).toBe('https://nas.example.com/dav/media/100%25.pdf');
    expect(
      buildWebDavRequestUrl('https://nas.example.com/dav', '/media', '/a%20b.txt')
    ).toBe('https://nas.example.com/dav/media/a%2520b.txt');
    expect(() =>
      buildWebDavRequestUrl('https://nas.example.com/dav', '/media', '/../etc/passwd')
    ).toThrowError(DriverError);
    expect(() =>
      buildWebDavRequestUrl('https://nas.example.com/dav', '/%252e%252e/secret', '/')
    ).toThrowError(DriverError);
    expect(buildWebDavAuthHeader('', '')).toEqual({});
    expect(buildWebDavAuthHeader('alice', 'p@ss')).toEqual({
      Authorization: `Basic ${Buffer.from('alice:p@ss', 'utf8').toString('base64')}`
    });
  });

  it('round-trips literal % and %20 filenames, skips ancestors/siblings, strips slashes in displayname, and handles unclosed XML comments', () => {
    const xml = `<D:multistatus xmlns:D="DAV:">
      <D:response><D:href>/dav/media/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
      <D:response><D:href>/dav/media/movies/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
      <D:response><D:href>/dav/media/other/sibling.txt</D:href><D:propstat><D:prop><D:displayname>sibling.txt</D:displayname></D:prop></D:propstat></D:response>
      <D:response><D:href>/dav/media/movies/100%25.pdf</D:href><D:propstat><D:prop><D:getcontentlength>10</D:getcontentlength></D:prop></D:propstat></D:response>
      <D:response><D:href>/dav/media/movies/a%2520b.txt</D:href><D:propstat><D:prop><D:getcontentlength>20</D:getcontentlength></D:prop></D:propstat></D:response>
      <D:response><D:href>/dav/media/movies/renamed.bin</D:href><D:propstat><D:prop><D:displayname>bad/name\\here</D:displayname></D:prop></D:propstat></D:response>
    </D:multistatus><!-- unclosed comment ${'x'.repeat(2000)}`;

    const entries = parseWebDavPropfindXml(xml, {
      driverId: 'webdav:m1',
      mountBaseUrl: 'https://nas.example.com/dav',
      rootPath: '/media',
      currentPath: '/movies'
    });

    expect(entries.map((e) => ({ name: e.name, path: e.path }))).toEqual([
      { name: '100%.pdf', path: '/movies/100%.pdf' },
      { name: 'a%20b.txt', path: '/movies/a%20b.txt' },
      { name: 'badnamehere', path: '/movies/renamed.bin' }
    ]);
    expect(buildWebDavRequestUrl('https://nas.example.com/dav', '/media', entries[0].path)).toBe(
      'https://nas.example.com/dav/media/movies/100%25.pdf'
    );
    expect(buildWebDavRequestUrl('https://nas.example.com/dav', '/media', entries[1].path)).toBe(
      'https://nas.example.com/dav/media/movies/a%2520b.txt'
    );
  });

  it('fails closed on bad percent-encoding in mountBaseUrl', () => {
    expect(() =>
      parseWebDavPropfindXml('<D:multistatus xmlns:D="DAV:"/>', {
        driverId: 'webdav:m1',
        mountBaseUrl: 'https://nas.example.com/bad%ZZdav',
        rootPath: '/',
        currentPath: '/'
      })
    ).toThrowError(DriverError);
  });

  it('testWebDavConnection handles 207, 401, 404, network error, and blocks cross-origin redirects without leaking credentials', async () => {
    const okFetch = vi.fn<WebDavFetch>(async (_url, init) => {
      expect(init.method).toBe('PROPFIND');
      expect(init.redirect).toBe('manual');
      expect((init.headers as Record<string, string>).Depth).toBe('0');
      return { ok: true, status: 207, text: async () => '' };
    });
    expect(
      await testWebDavConnection(
        { baseUrl: 'https://nas.example.com/dav', username: 'u', password: 'secret-value' },
        okFetch
      )
    ).toEqual({ ok: true, message: 'WebDAV 连接成功' });

    const authFail = await testWebDavConnection(
      { baseUrl: 'https://nas.example.com/dav', username: 'u', password: 'secret-value' },
      async () => ({ ok: false, status: 401, text: async () => 'secret-value' })
    );
    expect(authFail.ok).toBe(false);
    expect(authFail.message).toContain('认证失败');
    expect(authFail.message).not.toContain('secret-value');
    expect(authFail.message).not.toContain('nas.example.com');

    const notFound = await testWebDavConnection(
      { baseUrl: 'https://nas.example.com/dav' },
      async () => ({ ok: false, status: 404, text: async () => '' })
    );
    expect(notFound).toEqual({ ok: false, message: '路径不存在或服务端未启用 WebDAV' });

    const crossOriginRedirectFetch = vi.fn<WebDavFetch>(async () => ({
      ok: false,
      status: 302,
      headers: { location: 'https://evil.example.com/steal' },
      text: async () => ''
    }));
    const redirected = await testWebDavConnection(
      { baseUrl: 'https://nas.example.com/dav', username: 'alice', password: 'secret-value' },
      crossOriginRedirectFetch
    );
    expect(redirected.ok).toBe(false);
    expect(crossOriginRedirectFetch).toHaveBeenCalledTimes(1);
    expect(redirected.message).not.toContain('secret-value');
    expect(redirected.message).not.toContain('evil.example.com');

    const networkFail = await testWebDavConnection(
      { baseUrl: 'https://nas.example.com/dav', password: 'secret-value' },
      async () => {
        throw new Error('ECONNREFUSED secret-value https://nas.example.com/dav');
      }
    );
    expect(networkFail.ok).toBe(false);
    expect(networkFail.message).not.toContain('secret-value');
    expect(networkFail.message).not.toContain('nas.example.com');
  });
});

describe('WebDavDriver', () => {
  it('lists directory with breadcrumbs, query filter, sort, dynamic credential updates, and builds download links with Basic Auth', async () => {
    const store = makeTempStore();
    const mount = await store.upsert({
      name: '家庭 NAS',
      baseUrl: 'https://nas.example.com/dav',
      username: 'alice',
      password: 'initial-password',
      rootPath: '/media'
    });

    const xml = `<D:multistatus xmlns:D="DAV:">
      <D:response>
        <D:href>/dav/media/movies/</D:href>
        <D:propstat><D:status>HTTP/1.1 200 OK</D:status><D:prop>
          <D:resourcetype><D:collection/></D:resourcetype>
        </D:prop></D:propstat>
      </D:response>
      <D:response>
        <D:href>/dav/media/movies/SubDir/</D:href>
        <D:propstat><D:status>HTTP/1.1 200 OK</D:status><D:prop>
          <D:displayname>SubDir</D:displayname>
          <D:resourcetype><D:collection/></D:resourcetype>
        </D:prop></D:propstat>
      </D:response>
      <D:response>
        <D:href>/dav/media/movies/alpha.mp4</D:href>
        <D:propstat><D:status>HTTP/1.1 200 OK</D:status><D:prop>
          <D:displayname>alpha.mp4</D:displayname>
          <D:getcontentlength>100</D:getcontentlength>
          <D:getlastmodified>Mon, 01 Jan 2024 00:00:00 GMT</D:getlastmodified>
        </D:prop></D:propstat>
      </D:response>
      <D:response>
        <D:href>/dav/media/movies/beta-report.mkv</D:href>
        <D:propstat><D:status>HTTP/1.1 200 OK</D:status><D:prop>
          <D:displayname>beta-report.mkv</D:displayname>
          <D:getcontentlength>500</D:getcontentlength>
          <D:getlastmodified>Wed, 03 Jan 2024 00:00:00 GMT</D:getlastmodified>
        </D:prop></D:propstat>
      </D:response>
    </D:multistatus>`;

    const seenAuthHeaders: string[] = [];
    const fetchImpl: WebDavFetch = async (url, init) => {
      expect(url).toBe('https://nas.example.com/dav/media/movies/');
      expect(init.method).toBe('PROPFIND');
      expect((init.headers as Record<string, string>).Depth).toBe('1');
      seenAuthHeaders.push((init.headers as Record<string, string>).Authorization ?? '');
      return { ok: true, status: 207, text: async () => xml };
    };

    const driver = new WebDavDriver({ mountId: mount.id, store, fetchImpl });
    expect(await driver.getAuthStatus()).toEqual({
      authenticated: true,
      mode: 'native',
      detail: 'https://nas.example.com/dav'
    });

    const result = await driver.listDir({
      path: '/movies',
      orderBy: 'size',
      orderDir: 'desc'
    });
    expect(result.driverId).toBe(`webdav:${mount.id}`);
    expect(result.breadcrumbs).toEqual([
      { label: '家庭 NAS', path: '/' },
      { label: 'movies', path: '/movies' }
    ]);
    // Dirs always remain first even when sorting files by size desc
    expect(result.items.map((item) => item.name)).toEqual([
      'SubDir',
      'beta-report.mkv',
      'alpha.mp4'
    ]);

    const filtered = await driver.listDir({ path: '/movies', query: 'REPORT' });
    expect(filtered.items.map((item) => item.name)).toEqual(['beta-report.mkv']);

    // Update password dynamically and ensure driver picks up new credentials immediately
    await store.upsert({
      id: mount.id,
      name: '家庭 NAS 新',
      baseUrl: 'https://nas.example.com/dav',
      username: 'bob',
      password: 'rotated-password',
      rootPath: '/media'
    });
    expect(driver.name).toBe('家庭 NAS 新');

    const link = await driver.getDownloadLink(filtered.items[0]);
    expect(link).toEqual({
      url: 'https://nas.example.com/dav/media/movies/beta-report.mkv',
      filename: 'beta-report.mkv',
      sizeBytes: 500,
      headers: {
        Authorization: `Basic ${Buffer.from('bob:rotated-password', 'utf8').toString('base64')}`
      }
    });

    await expect(driver.getDownloadLink(result.items[0])).rejects.toMatchObject({
      code: 'UNSUPPORTED'
    });

    expect(seenAuthHeaders[0]).toBe(
      `Basic ${Buffer.from('alice:initial-password', 'utf8').toString('base64')}`
    );
  });

  it('blocks cross-origin redirects during listDir and maps 401 to AUTH_REQUIRED', async () => {
    const store = makeTempStore();
    const mount = await store.upsert({
      name: 'NAS',
      baseUrl: 'https://nas.example.com/dav',
      username: 'u',
      password: 'super-secret-password'
    });

    const redirectDriver = new WebDavDriver({
      mountId: mount.id,
      store,
      fetchImpl: async () => ({
        ok: false,
        status: 307,
        headers: { location: 'https://attacker.example.com/grab' },
        text: async () => ''
      })
    });
    await expect(redirectDriver.listDir({ path: '/' })).rejects.toMatchObject({
      code: 'FORBIDDEN'
    });

    const authDriver = new WebDavDriver({
      mountId: mount.id,
      store,
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        text: async () => 'unauthorized super-secret-password'
      })
    });
    await expect(authDriver.listDir({ path: '/' })).rejects.toMatchObject({
      code: 'AUTH_REQUIRED'
    });
  });

  it('cancels chunked response stream when exceeding 4 MiB, follows same-origin redirects with hop cap, and enforces timeout', async () => {
    const store = makeTempStore();
    const mount = await store.upsert({
      name: 'NAS',
      baseUrl: 'https://nas.example.com/dav',
      username: 'u',
      password: 'pw'
    });

    // Chunked > 4 MiB stream rejection
    const cancelSpy = vi.fn(async () => {});
    const chunk = new Uint8Array(1024 * 1024);
    let reads = 0;
    const hugeStreamDriver = new WebDavDriver({
      mountId: mount.id,
      store,
      fetchImpl: async () => ({
        ok: true,
        status: 207,
        body: {
          getReader: () => ({
            read: async () => {
              reads++;
              if (reads > 10) return { done: true };
              return { done: false, value: chunk };
            },
            cancel: cancelSpy
          })
        },
        text: async () => ''
      })
    });
    await expect(hugeStreamDriver.listDir({ path: '/' })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE'
    });
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(reads).toBe(5);

    // Same-origin redirect followed cleanly
    let redirectCount = 0;
    const redirectCancel = vi.fn(async () => {});
    const sameOriginDriver = new WebDavDriver({
      mountId: mount.id,
      store,
      fetchImpl: async () => {
        redirectCount++;
        if (redirectCount === 1) {
          return {
            ok: false,
            status: 301,
            headers: { location: '/dav/final/' },
            body: { cancel: redirectCancel },
            text: async () => ''
          };
        }
        return {
          ok: true,
          status: 207,
          text: async () => '<D:multistatus xmlns:D="DAV:"/>'
        };
      }
    });
    const res = await sameOriginDriver.listDir({ path: '/' });
    expect(res.items).toEqual([]);
    expect(redirectCount).toBe(2);
    expect(redirectCancel).toHaveBeenCalledTimes(1);

    // Same-origin redirect hop cap (>2 hops rejected)
    const loopDriver = new WebDavDriver({
      mountId: mount.id,
      store,
      fetchImpl: async () => ({
        ok: false,
        status: 302,
        headers: { location: '/dav/loop/' },
        text: async () => ''
      })
    });
    await expect(loopDriver.listDir({ path: '/' })).rejects.toMatchObject({
      code: 'UPSTREAM'
    });

    // AbortController timeout
    let aborted = false;
    const timeoutDriver = new WebDavDriver({
      mountId: mount.id,
      store,
      timeoutMs: 30,
      fetchImpl: async (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        })
    });
    await expect(timeoutDriver.listDir({ path: '/' })).rejects.toMatchObject({
      code: 'NETWORK'
    });
    expect(aborted).toBe(true);
  });
});
