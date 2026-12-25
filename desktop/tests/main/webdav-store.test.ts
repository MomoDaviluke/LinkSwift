import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_WEBDAV_MOUNTS,
  normalizeWebDavBaseUrl,
  normalizeWebDavRootPath,
  WebDavMountStore,
  type SecretCipher
} from '../../src/main/store/webdav-store';
import { resetSecretFallbackWarnings } from '../../src/main/store/secret-codec';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-webdav-store-'));
  tempDirs.push(dir);
  return dir;
}

function makeFakeCipher(available = true): SecretCipher {
  const key = 0x5a;
  return {
    isEncryptionAvailable: () => available,
    encrypt: (plain: string) =>
      Buffer.from(
        Buffer.from(plain, 'utf8').map((byte) => byte ^ key)
      ).toString('hex'),
    decrypt: (cipherText: string) =>
      Buffer.from(
        Buffer.from(cipherText, 'hex').map((byte) => byte ^ key)
      ).toString('utf8')
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('WebDavMountStore', () => {
  it('creates, persists, and reloads mounts using encrypted SecretCipher without exposing secrets publicly', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'webdav-mounts.json');
    const cipher = makeFakeCipher(true);
    const store = new WebDavMountStore(file, cipher);

    const created = await store.upsert({
      name: '  家庭 NAS  ',
      baseUrl: '  https://nas.example.com:8443/dav///  ',
      username: '  alice  ',
      password: 'super-secret-password',
      rootPath: '/media//movies/',
      accentColor: '#0EA5E9'
    });

    expect(created.name).toBe('家庭 NAS');
    expect(created.baseUrl).toBe('https://nas.example.com:8443/dav');
    expect(created.username).toBe('alice');
    expect(created.hasPassword).toBe(true);
    expect(created.rootPath).toBe('/media/movies');
    expect(created.accentColor).toBe('#0EA5E9');
    expect('password' in created).toBe(false);
    expect('encryptedPassword' in created).toBe(false);

    const publicList = store.listPublic();
    expect(publicList).toHaveLength(1);
    expect(JSON.stringify(publicList)).not.toContain('super-secret-password');
    expect(JSON.stringify(publicList)).not.toContain('encryptedPassword');
    expect(JSON.stringify(publicList)).not.toContain('enc:');

    const creds = store.getCredentials(created.id);
    expect(creds?.password).toBe('super-secret-password');
    expect('password' in creds!.mount).toBe(false);

    await store.flush();
    const rawDisk = readFileSync(file, 'utf8');
    expect(rawDisk).not.toContain('super-secret-password');
    expect(rawDisk).toContain('"enc:');

    const reloaded = new WebDavMountStore(file, cipher);
    expect(reloaded.getPublic(created.id)?.hasPassword).toBe(true);
    expect(reloaded.getCredentials(created.id)?.password).toBe('super-secret-password');

    // When encryption is unavailable on reload, fail closed without returning ciphertext
    const lockedStore = new WebDavMountStore(file, makeFakeCipher(false));
    expect(lockedStore.getPublic(created.id)?.hasPassword).toBe(true);
    expect(lockedStore.getCredentials(created.id)?.password).toBe('');
  });

  it('uses plain: base64 fallback when SecretCipher encryption is unavailable', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'webdav-mounts.json');
    const store = new WebDavMountStore(file);

    const created = await store.upsert({
      name: 'OpenList',
      baseUrl: 'http://127.0.0.1:5244/dav',
      username: 'admin',
      password: 'fallback-password'
    });

    await store.flush();
    const rawDisk = readFileSync(file, 'utf8');
    expect(rawDisk).toContain('"plain:');
    expect(rawDisk).not.toContain('fallback-password');

    const reloaded = new WebDavMountStore(file);
    expect(reloaded.getCredentials(created.id)?.password).toBe('fallback-password');
  });

  it('warns once with a de-identified message when encryption is unavailable', async () => {
    resetSecretFallbackWarnings();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const dir = makeTempDir();
      const file = join(dir, 'webdav-mounts.json');
      const store = new WebDavMountStore(file, makeFakeCipher(false));
      const first = await store.upsert({
        name: 'NAS One',
        baseUrl: 'https://nas1.example.com/dav',
        username: 'alice',
        password: 'webdav-fallback-secret-one'
      });
      const second = await store.upsert({
        name: 'NAS Two',
        baseUrl: 'https://nas2.example.com/dav',
        username: 'bob',
        password: 'webdav-fallback-secret-two'
      });
      await store.flush();

      expect(store.getCredentials(first.id)?.password).toBe('webdav-fallback-secret-one');
      expect(store.getCredentials(second.id)?.password).toBe('webdav-fallback-secret-two');
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain('webdav-mounts.json');
      expect(message).not.toContain('webdav-fallback-secret-one');
      expect(message).not.toContain('webdav-fallback-secret-two');
    } finally {
      warn.mockRestore();
      resetSecretFallbackWarnings();
    }
  });

  it('updates existing mount with keepExistingPassword and clears password when omitted without flag', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'webdav-mounts.json');
    const cipher = makeFakeCipher(true);
    const store = new WebDavMountStore(file, cipher);

    const created = await store.upsert({
      name: 'NAS',
      baseUrl: 'https://nas.local/dav',
      username: 'u1',
      password: 'initial-password',
      rootPath: '/docs'
    });

    const renamed = await store.upsert({
      id: created.id,
      name: 'NAS 重命名',
      baseUrl: 'https://nas.local/dav2',
      username: 'u2',
      keepExistingPassword: true,
      rootPath: '/docs'
    });

    expect(renamed.id).toBe(created.id);
    expect(renamed.name).toBe('NAS 重命名');
    expect(renamed.baseUrl).toBe('https://nas.local/dav2');
    expect(renamed.username).toBe('u2');
    expect(renamed.hasPassword).toBe(true);
    expect(renamed.createdAt).toBe(created.createdAt);
    expect(store.getCredentials(created.id)?.password).toBe('initial-password');

    const cleared = await store.upsert({
      id: created.id,
      name: 'NAS 匿名',
      baseUrl: 'https://nas.local/dav2',
      username: '',
      rootPath: '/docs'
    });

    expect(cleared.hasPassword).toBe(false);
    expect(store.getCredentials(created.id)?.password).toBe('');

    await expect(
      store.upsert({
        id: 'missing-id',
        name: '幽灵挂载',
        baseUrl: 'https://ghost.local/dav'
      })
    ).rejects.toThrow();
  });

  it('rejects non-HTTP(S) URLs, embedded credentials, control chars, invalid colors, and path traversal', async () => {
    const dir = makeTempDir();
    const store = new WebDavMountStore(join(dir, 'webdav-mounts.json'));

    expect(() => normalizeWebDavBaseUrl('ftp://nas.example.com/dav')).toThrow();
    expect(() => normalizeWebDavBaseUrl('javascript:alert(1)')).toThrow();
    expect(() => normalizeWebDavBaseUrl('file:///etc/passwd')).toThrow();
    expect(() => normalizeWebDavBaseUrl('https://user:pass@nas.example.com/dav')).toThrow();
    expect(() => normalizeWebDavBaseUrl('https://token@nas.example.com/dav')).toThrow();
    expect(() => normalizeWebDavBaseUrl('https://nas.example.com/dav\r\nX: 1')).toThrow();

    expect(normalizeWebDavRootPath('')).toBe('/');
    expect(normalizeWebDavRootPath('media//tv/')).toBe('/media/tv');
    expect(normalizeWebDavRootPath('/./a/./b')).toBe('/a/b');
    expect(() => normalizeWebDavRootPath('/../etc')).toThrow();
    expect(() => normalizeWebDavRootPath('/a/../b')).toThrow();
    expect(() => normalizeWebDavRootPath('/%2e%2e/secret')).toThrow();
    expect(() => normalizeWebDavRootPath('/a\\b')).toThrow();
    expect(() => normalizeWebDavRootPath('/a\0b')).toThrow();

    await expect(
      store.upsert({ name: '', baseUrl: 'https://nas.example.com/dav' })
    ).rejects.toThrow();
    await expect(
      store.upsert({ name: 'x'.repeat(49), baseUrl: 'https://nas.example.com/dav' })
    ).rejects.toThrow();
    await expect(
      store.upsert({ name: 'ok', baseUrl: 'https://nas.example.com/dav', accentColor: 'red' })
    ).rejects.toThrow();
    await expect(
      store.upsert({ name: 'ok', baseUrl: 'https://nas.example.com/dav', username: 'u'.repeat(129) })
    ).rejects.toThrow();
    await expect(
      store.upsert({ name: 'ok', baseUrl: 'https://nas.example.com/dav', rootPath: '/../../etc' })
    ).rejects.toThrow();
    await expect(
      store.upsert({
        name: 'ok',
        baseUrl: 'https://user:pass@nas.example.com/dav'
      })
    ).rejects.toThrow();
  });

  it('rejects duplicate normalized baseUrl + rootPath and enforces the 16-mount cap', async () => {
    const dir = makeTempDir();
    const store = new WebDavMountStore(join(dir, 'webdav-mounts.json'));

    const first = await store.upsert({
      name: 'Mount 1',
      baseUrl: 'https://NAS.EXAMPLE.COM/dav/',
      rootPath: '/data/'
    });

    await expect(
      store.upsert({
        name: 'Duplicate',
        baseUrl: 'https://nas.example.com/dav',
        rootPath: '/data'
      })
    ).rejects.toThrow();

    // Same baseUrl with different rootPath is allowed
    const second = await store.upsert({
      name: 'Mount 2',
      baseUrl: 'https://nas.example.com/dav',
      rootPath: '/backup'
    });
    expect(second.id).not.toBe(first.id);

    for (let i = 3; i <= MAX_WEBDAV_MOUNTS; i++) {
      await store.upsert({
        name: `Mount ${i}`,
        baseUrl: `https://nas-${i}.example.com/dav`
      });
    }

    expect(store.listPublic()).toHaveLength(MAX_WEBDAV_MOUNTS);

    await expect(
      store.upsert({
        name: 'Overflow',
        baseUrl: 'https://nas-overflow.example.com/dav'
      })
    ).rejects.toThrow();

    // Updating an existing mount still works when at the cap
    const updated = await store.upsert({
      id: first.id,
      name: 'Mount 1 Updated',
      baseUrl: 'https://nas.example.com/dav',
      rootPath: '/data'
    });
    expect(updated.name).toBe('Mount 1 Updated');

    // Removing a mount frees capacity
    expect(await store.remove(second.id)).toBe(true);
    expect(await store.remove('non-existent')).toBe(false);
    const added = await store.upsert({
      name: 'Mount Replacement',
      baseUrl: 'https://nas-new.example.com/dav'
    });
    expect(added.name).toBe('Mount Replacement');
  });

  it('recovers gracefully from corrupted or partially invalid JSON on disk', () => {
    const dir = makeTempDir();
    const corruptFile = join(dir, 'corrupt.json');
    writeFileSync(corruptFile, '{not valid json!!!', 'utf8');

    const corruptStore = new WebDavMountStore(corruptFile);
    expect(corruptStore.listPublic()).toEqual([]);

    const mixedFile = join(dir, 'mixed.json');
    writeFileSync(
      mixedFile,
      JSON.stringify([
        null,
        { id: 'bad-url', name: 'Bad', baseUrl: 'ftp://bad.example.com', rootPath: '/' },
        { id: 'bad-path', name: 'Bad', baseUrl: 'https://bad.example.com', rootPath: '/../etc' },
        {
          id: 'good-1',
          name: 'Valid NAS',
          baseUrl: 'https://good.example.com/dav/',
          username: 'bob',
          encryptedPassword: 'unknown-format-value',
          rootPath: '/files/',
          accentColor: 'not-a-color',
          createdAt: 1000,
          updatedAt: 2000
        },
        {
          id: 'dup-key',
          name: 'Dup',
          baseUrl: 'https://good.example.com/dav',
          rootPath: '/files'
        }
      ]),
      'utf8'
    );

    const mixedStore = new WebDavMountStore(mixedFile);
    expect(mixedStore.listPublic()).toEqual([
      {
        id: 'good-1',
        name: 'Valid NAS',
        baseUrl: 'https://good.example.com/dav',
        username: 'bob',
        hasPassword: false,
        rootPath: '/files',
        createdAt: 1000,
        updatedAt: 2000
      }
    ]);
  });

  it('rejects keepExistingPassword when updating a mount to a different origin', async () => {
    const dir = makeTempDir();
    const store = new WebDavMountStore(join(dir, 'webdav-mounts.json'), makeFakeCipher(true));

    const created = await store.upsert({
      name: 'NAS',
      baseUrl: 'https://nas.example.com/dav',
      username: 'alice',
      password: 'original-password',
      rootPath: '/media'
    });

    // Same-origin edit keeps password
    const sameOriginUpdated = await store.upsert({
      id: created.id,
      name: 'NAS Renamed',
      baseUrl: 'https://nas.example.com/other-dav',
      username: 'alice',
      rootPath: '/docs',
      keepExistingPassword: true
    });
    expect(sameOriginUpdated.name).toBe('NAS Renamed');
    expect(store.getCredentials(created.id)?.password).toBe('original-password');

    // Cross-origin edit must fail and preserve original mount intact
    await expect(
      store.upsert({
        id: created.id,
        name: 'Hijacked',
        baseUrl: 'https://evil.example.com/dav',
        username: 'alice',
        rootPath: '/docs',
        keepExistingPassword: true
      })
    ).rejects.toThrow(/修改服务器地址后请重新输入密码/);
    expect(store.getPublic(created.id)?.baseUrl).toBe('https://nas.example.com/other-dav');
    expect(store.getCredentials(created.id)?.password).toBe('original-password');
  });

  it('upgrades legacy plain: fallback passwords to enc: on load when encryption becomes available', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'webdav-mounts.json');
    const plainPassword = `plain:${Buffer.from('webdav-legacy-password', 'utf8').toString('base64')}`;
    writeFileSync(
      file,
      JSON.stringify([
        {
          id: 'm1',
          name: 'NAS',
          baseUrl: 'https://nas.example.com/dav',
          username: 'alice',
          encryptedPassword: plainPassword,
          rootPath: '/',
          createdAt: 1,
          updatedAt: 2
        }
      ]),
      'utf8'
    );

    const cipher = makeFakeCipher(true);
    const store = new WebDavMountStore(file, cipher);
    expect(store.getCredentials('m1')?.password).toBe('webdav-legacy-password');
    await store.flush();

    const rawDisk = readFileSync(file, 'utf8');
    expect(rawDisk).not.toContain('plain:');
    const parsed = JSON.parse(rawDisk) as Array<{ encryptedPassword: string }>;
    expect(parsed[0].encryptedPassword.startsWith('enc:')).toBe(true);

    const reloaded = new WebDavMountStore(file, cipher);
    expect(reloaded.getCredentials('m1')?.password).toBe('webdav-legacy-password');
  });
});
