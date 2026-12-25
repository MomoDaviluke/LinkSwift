import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DriverAuthStore } from '../../src/main/store/driver-auth-store';
import { resetSecretFallbackWarnings } from '../../src/main/store/secret-codec';
import type { SecretCipher } from '../../src/main/store/webdav-store';

const tempDirs: string[] = [];

function createTempFile(name = 'driver-auth.json'): string {
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-driver-auth-'));
  tempDirs.push(dir);
  return join(dir, name);
}

function createMockCipher(available = true, failDecrypt = false): SecretCipher {
  return {
    isEncryptionAvailable: () => available,
    encrypt: (plain: string) => Buffer.from(`ENC::${plain}`, 'utf8').toString('base64'),
    decrypt: (cipherText: string) => {
      if (failDecrypt) throw new Error('decrypt failed');
      const decoded = Buffer.from(cipherText, 'base64').toString('utf8');
      if (!decoded.startsWith('ENC::')) throw new Error('bad ciphertext');
      return decoded.slice('ENC::'.length);
    }
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('DriverAuthStore', () => {
  it('encrypts records with cipher, hides plaintext on disk, and roundtrips after reload', async () => {
    const filePath = createTempFile();
    const cipher = createMockCipher(true);
    const store = new DriverAuthStore(filePath, cipher);

    await store.setRecord('aliyun', {
      accessToken: 'super_secret_access_tok',
      tokenType: 'Bearer',
      refreshToken: 'super_secret_refresh_tok'
    });
    await store.flush();

    const rawDisk = readFileSync(filePath, 'utf8');
    expect(rawDisk).not.toContain('super_secret_access_tok');
    expect(rawDisk).not.toContain('super_secret_refresh_tok');
    const parsedDisk = JSON.parse(rawDisk) as Record<string, string>;
    expect(parsedDisk.aliyun.startsWith('enc:')).toBe(true);

    const reloaded = new DriverAuthStore(filePath, cipher);
    expect(reloaded.hasRecord('aliyun')).toBe(true);
    expect(reloaded.getRecord('aliyun')).toEqual({
      accessToken: 'super_secret_access_tok',
      tokenType: 'Bearer',
      refreshToken: 'super_secret_refresh_tok'
    });
  });

  it('uses plain: fallback when encryption is unavailable or cipher is omitted', async () => {
    const filePath = createTempFile();
    const store = new DriverAuthStore(filePath);

    await store.setRecord('pan123', { authorToken: 'tok_123', loginUuid: 'uuid_1' });
    await store.flush();

    const parsedDisk = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, string>;
    expect(parsedDisk.pan123.startsWith('plain:')).toBe(true);

    const reloaded = new DriverAuthStore(filePath);
    expect(reloaded.hasRecord('pan123')).toBe(true);
    expect(reloaded.getRecord('pan123')).toEqual({
      authorToken: 'tok_123',
      loginUuid: 'uuid_1'
    });
  });

  it('warns once with a de-identified message when encryption is unavailable', async () => {
    resetSecretFallbackWarnings();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const filePath = createTempFile();
      const store = new DriverAuthStore(filePath, createMockCipher(false));
      await store.setRecord('aliyun', { accessToken: 'driver-fallback-token-one' });
      await store.setRecord('pan123', { authorToken: 'driver-fallback-token-two' });
      await store.flush();

      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain('driver-auth.json');
      expect(message).not.toContain('driver-fallback-token-one');
      expect(message).not.toContain('driver-fallback-token-two');
    } finally {
      warn.mockRestore();
      resetSecretFallbackWarnings();
    }
  });

  it('returns null/false when encrypted record cannot be decrypted', async () => {
    const filePath = createTempFile();
    const writer = new DriverAuthStore(filePath, createMockCipher(true));
    await writer.setRecord('xunlei', { accessToken: 'xl_tok', tokenType: 'Bearer' });
    await writer.flush();

    const unavailable = new DriverAuthStore(filePath, createMockCipher(false));
    expect(unavailable.getRecord('xunlei')).toBeNull();
    expect(unavailable.hasRecord('xunlei')).toBe(false);

    const broken = new DriverAuthStore(filePath, createMockCipher(true, true));
    expect(broken.getRecord('xunlei')).toBeNull();
    expect(broken.hasRecord('xunlei')).toBe(false);
  });

  it('resists corrupted files, invalid prefixes, and reserved keys', () => {
    const filePath = createTempFile();
    writeFileSync(filePath, '{corrupted json', 'utf8');
    const corrupt = new DriverAuthStore(filePath);
    expect(corrupt.hasRecord('aliyun')).toBe(false);
    expect(corrupt.getRecord('aliyun')).toBeNull();

    const mixedFile = createTempFile('mixed.json');
    const validPlain = `plain:${Buffer.from(JSON.stringify({ ok: true }), 'utf8').toString('base64')}`;
    const notObjPlain = `plain:${Buffer.from(JSON.stringify(['array']), 'utf8').toString('base64')}`;
    const badJsonPlain = `plain:${Buffer.from('{bad', 'utf8').toString('base64')}`;
    writeFileSync(
      mixedFile,
      JSON.stringify({
        valid: validPlain,
        badPrefix: 'raw:abc',
        notString: 123,
        notObj: notObjPlain,
        badJson: badJsonPlain,
        constructor: validPlain,
        __proto__: validPlain
      }),
      'utf8'
    );
    const mixed = new DriverAuthStore(mixedFile);
    expect(mixed.getRecord('valid')).toEqual({ ok: true });
    expect(mixed.hasRecord('badPrefix')).toBe(false);
    expect(mixed.hasRecord('notString')).toBe(false);
    expect(mixed.hasRecord('notObj')).toBe(false);
    expect(mixed.hasRecord('badJson')).toBe(false);
    expect(mixed.hasRecord('constructor')).toBe(false);
    expect(mixed.hasRecord('__proto__')).toBe(false);
  });

  it('validates panId, enforces 16 KiB size cap, and supports deleteRecord', async () => {
    const filePath = createTempFile();
    const store = new DriverAuthStore(filePath);

    await expect(store.setRecord('', { a: 1 })).rejects.toThrow();
    await expect(store.setRecord('a'.repeat(33), { a: 1 })).rejects.toThrow();
    await expect(store.setRecord('ali\nyun', { a: 1 })).rejects.toThrow();
    await expect(store.setRecord('__proto__', { a: 1 })).rejects.toThrow();
    await expect(store.setRecord('aliyun', { data: 'x'.repeat(17 * 1024) })).rejects.toThrow();

    await store.setRecord('guangya', { accessToken: 'gy_tok', tokenType: 'Bearer' });
    expect(store.hasRecord('guangya')).toBe(true);
    expect(await store.deleteRecord('missing')).toBe(false);
    expect(await store.deleteRecord('guangya')).toBe(true);
    expect(store.hasRecord('guangya')).toBe(false);
    await store.flush();

    const reloaded = new DriverAuthStore(filePath);
    expect(reloaded.hasRecord('guangya')).toBe(false);
  });

  it('upgrades legacy plain: fallback records to enc: on load when encryption becomes available', async () => {
    const filePath = createTempFile();
    const record = { accessToken: 'driver-legacy-token', tokenType: 'Bearer' };
    const plainValue = `plain:${Buffer.from(JSON.stringify(record), 'utf8').toString('base64')}`;
    writeFileSync(filePath, JSON.stringify({ aliyun: plainValue }), 'utf8');

    const cipher = createMockCipher(true);
    const store = new DriverAuthStore(filePath, cipher);
    expect(store.getRecord('aliyun')).toEqual(record);
    await store.flush();

    const rawDisk = readFileSync(filePath, 'utf8');
    expect(rawDisk).not.toContain('plain:');
    const parsed = JSON.parse(rawDisk) as Record<string, string>;
    expect(parsed.aliyun.startsWith('enc:')).toBe(true);

    const reloaded = new DriverAuthStore(filePath, cipher);
    expect(reloaded.getRecord('aliyun')).toEqual(record);
  });
});
