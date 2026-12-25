import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GMStore, isSensitiveGmKey } from '../../src/main/store/gm-store';
import {
  resetSecretFallbackWarnings,
  type SecretCipher
} from '../../src/main/store/secret-codec';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-gm-store-'));
  tempDirs.push(dir);
  return dir;
}

function makeFakeCipher(available = true): SecretCipher {
  const key = 0x5a;
  return {
    isEncryptionAvailable: () => available,
    encrypt: (plain: string) =>
      Buffer.from(Buffer.from(plain, 'utf8').map((byte) => byte ^ key)).toString('hex'),
    decrypt: (cipherText: string) =>
      Buffer.from(Buffer.from(cipherText, 'hex').map((byte) => byte ^ key)).toString('utf8')
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('GMStore', () => {
  it('initializes empty when file is missing or corrupted', () => {
    const dir = makeTempDir();
    const empty = new GMStore(join(dir, 'missing.json'));
    expect(empty.listKeys()).toEqual([]);
    expect(empty.getAll()).toEqual({});
    expect(empty.get('missing', 'fallback')).toBe('fallback');

    const corruptFile = join(dir, 'corrupt.json');
    writeFileSync(corruptFile, 'not-json', 'utf8');
    expect(new GMStore(corruptFile).getAll()).toEqual({});

    const arrayFile = join(dir, 'array.json');
    writeFileSync(arrayFile, '[1,2,3]', 'utf8');
    expect(new GMStore(arrayFile).getAll()).toEqual({});
  });

  it('supports synchronous get/set/delete/listKeys/getAll with isolated clones', () => {
    const dir = makeTempDir();
    const store = new GMStore(join(dir, 'gm.json'));

    const obj = { nested: [1, 2] };
    store.set('config', obj);
    obj.nested.push(3);

    const read = store.get<{ nested: number[] }>('config');
    expect(read).toEqual({ nested: [1, 2] });
    read.nested.push(99);
    expect(store.get('config')).toEqual({ nested: [1, 2] });

    store.set('flag', false);
    expect(store.get('flag', true)).toBe(false);
    expect(store.listKeys().sort()).toEqual(['config', 'flag']);
    expect(store.getAll()).toEqual({ config: { nested: [1, 2] }, flag: false });

    expect(store.delete('flag')).toBe(true);
    expect(store.delete('flag')).toBe(false);
    expect(store.get('flag', 'gone')).toBe('gone');

    store.set('config', undefined);
    expect(store.listKeys()).toEqual([]);
  });

  it('persists 20 consecutive writes and restores all values on reload', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'gm.json');
    const store = new GMStore(file);

    for (let i = 0; i < 20; i++) {
      store.set(`key_${i}`, { index: i, label: `v${i}` });
    }
    store.delete('key_5');
    store.set('key_19', { index: 19, label: 'updated' });

    await store.flush();

    const reloaded = new GMStore(file);
    expect(reloaded.listKeys()).toHaveLength(19);
    expect(reloaded.get('key_0')).toEqual({ index: 0, label: 'v0' });
    expect(reloaded.get('key_5', null)).toBeNull();
    expect(reloaded.get('key_19')).toEqual({ index: 19, label: 'updated' });
  });

  it('safely ignores circular references and non-serializable values without polluting memory', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'gm.json');
    const store = new GMStore(file);

    store.set('safe', 'initial');

    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;

    expect(() => store.set('safe', circular)).not.toThrow();
    expect(() => store.set('bad_new', circular)).not.toThrow();
    expect(() => store.set('bigint', BigInt(10))).not.toThrow();

    expect(store.get('safe')).toBe('initial');
    expect(store.get('bad_new', 'absent')).toBe('absent');
    expect(store.get('bigint', 'absent')).toBe('absent');

    await store.flush();
    const reloaded = new GMStore(file);
    expect(reloaded.getAll()).toEqual({ safe: 'initial' });
  });

  it('encrypts token keys on disk, hides plaintext, and restores them after reload', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'gm.json');
    const cipher = makeFakeCipher(true);
    const store = new GMStore(file, cipher);

    store.set('baidu_access_token', 'baidu-secret-token-123');
    store.set('quark_refresh_token', 'quark-secret-token-456');
    store.set('setting_init', { version: '1.1.4' });

    expect(store.get('baidu_access_token')).toBe('baidu-secret-token-123');
    expect(store.get('quark_refresh_token')).toBe('quark-secret-token-456');

    await store.flush();
    const rawDisk = readFileSync(file, 'utf8');
    expect(rawDisk).not.toContain('baidu-secret-token-123');
    expect(rawDisk).not.toContain('quark-secret-token-456');
    expect(rawDisk).toContain('"enc:');
    expect(rawDisk).toContain('setting_init');

    const reloaded = new GMStore(file, cipher);
    expect(reloaded.get('baidu_access_token')).toBe('baidu-secret-token-123');
    expect(reloaded.get('quark_refresh_token')).toBe('quark-secret-token-456');
    expect(reloaded.get('setting_init')).toEqual({ version: '1.1.4' });
  });

  it('reads legacy plaintext tokens and migrates them to encrypted storage without losing other keys', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'gm.json');
    writeFileSync(
      file,
      JSON.stringify({
        baidu_access_token: 'legacy-plain-token',
        setting_init: { version: '1.0.0' }
      }),
      'utf8'
    );

    const cipher = makeFakeCipher(true);
    const store = new GMStore(file, cipher);
    expect(store.get('baidu_access_token')).toBe('legacy-plain-token');
    expect(store.get('setting_init')).toEqual({ version: '1.0.0' });

    await store.flush();
    const rawDisk = readFileSync(file, 'utf8');
    expect(rawDisk).not.toContain('legacy-plain-token');
    expect(rawDisk).toContain('"enc:');

    const reloaded = new GMStore(file, cipher);
    expect(reloaded.get('baidu_access_token')).toBe('legacy-plain-token');
    expect(reloaded.get('setting_init')).toEqual({ version: '1.0.0' });
  });

  it('warns once with a de-identified message and uses plain: fallback when encryption is unavailable', async () => {
    resetSecretFallbackWarnings();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const dir = makeTempDir();
      const file = join(dir, 'gm.json');
      const store = new GMStore(file, makeFakeCipher(false));
      store.set('baidu_access_token', 'fallback-secret-token');
      store.set('other_token', 'fallback-secret-token-2');
      await store.flush();

      const rawDisk = readFileSync(file, 'utf8');
      expect(rawDisk).toContain('"plain:');
      expect(rawDisk).not.toContain('fallback-secret-token');

      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain('gm-store.json');
      expect(message).not.toContain('fallback-secret-token');

      const reloaded = new GMStore(file, makeFakeCipher(false));
      expect(reloaded.get('baidu_access_token')).toBe('fallback-secret-token');
      expect(reloaded.get('other_token')).toBe('fallback-secret-token-2');
    } finally {
      warn.mockRestore();
      resetSecretFallbackWarnings();
    }
  });

  it('preserves undecryptable ciphertext across unrelated writes when encryption is unavailable', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'gm.json');
    const writer = new GMStore(file, makeFakeCipher(true));
    writer.set('baidu_access_token', 'encrypted-token-value');
    await writer.flush();
    const before = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
    expect(before.baidu_access_token.startsWith('enc:')).toBe(true);

    const locked = new GMStore(file, makeFakeCipher(false));
    expect(locked.get('baidu_access_token', 'missing')).toBe('missing');
    expect(locked.getAll()).toEqual({});
    expect(locked.listKeys()).toEqual([]);
    locked.set('setting_init', { version: '2.0.0' });
    await locked.flush();

    const after = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(after.baidu_access_token).toBe(before.baidu_access_token);
    expect(after.setting_init).toEqual({ version: '2.0.0' });
  });

  it('encrypts object-valued credentials such as quark_social_token and restores them on reload', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'gm.json');
    const cipher = makeFakeCipher(true);
    const store = new GMStore(file, cipher);
    const social = { token: 'quark-social-secret-token', expired_timestamp: 1893456000000 };

    store.set('quark_social_token', social);
    store.set('setting_init', { version: '1.1.4' });
    expect(store.get('quark_social_token')).toEqual(social);

    await store.flush();
    const rawDisk = readFileSync(file, 'utf8');
    expect(rawDisk).not.toContain('quark-social-secret-token');
    expect(rawDisk).not.toContain('expired_timestamp');
    expect(rawDisk).toContain('__linkswift_enc_json__');
    expect(rawDisk).toContain('"enc:');
    expect(rawDisk).toContain('setting_init');

    const reloaded = new GMStore(file, cipher);
    expect(reloaded.get('quark_social_token')).toEqual(social);
    expect(reloaded.get('setting_init')).toEqual({ version: '1.1.4' });
  });

  it('migrates legacy plaintext object credentials to encrypted envelopes', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'gm.json');
    const legacy = { token: 'legacy-object-token', expired_timestamp: 42 };
    writeFileSync(
      file,
      JSON.stringify({ quark_social_token: legacy, setting_init: { version: '1.0.0' } }),
      'utf8'
    );

    const cipher = makeFakeCipher(true);
    const store = new GMStore(file, cipher);
    expect(store.get('quark_social_token')).toEqual(legacy);
    expect(store.get('setting_init')).toEqual({ version: '1.0.0' });

    await store.flush();
    const rawDisk = readFileSync(file, 'utf8');
    expect(rawDisk).not.toContain('legacy-object-token');
    expect(rawDisk).not.toContain('expired_timestamp');
    expect(rawDisk).toContain('__linkswift_enc_json__');
    expect(rawDisk).toContain('"enc:');

    const reloaded = new GMStore(file, cipher);
    expect(reloaded.get('quark_social_token')).toEqual(legacy);
    expect(reloaded.get('setting_init')).toEqual({ version: '1.0.0' });
  });

  it('preserves undecryptable object credential envelopes and hides them from readable APIs', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'gm.json');
    const writer = new GMStore(file, makeFakeCipher(true));
    writer.set('quark_social_token', { token: 'hidden-object-token', expired_timestamp: 7 });
    await writer.flush();
    const before = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const beforeEnvelope = before.quark_social_token as Record<string, string>;
    expect(beforeEnvelope.__linkswift_enc_json__.startsWith('enc:')).toBe(true);

    const locked = new GMStore(file, makeFakeCipher(false));
    expect(locked.get('quark_social_token', 'missing')).toBe('missing');
    expect(locked.getAll()).toEqual({});
    expect(locked.listKeys()).toEqual([]);
    locked.set('setting_init', { version: '2.0.0' });
    await locked.flush();

    const after = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(after.quark_social_token).toEqual(beforeEnvelope);
    expect(after.setting_init).toEqual({ version: '2.0.0' });
  });

  it('treats camelCase secret keys and RPC compatibility setting keys as sensitive', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'gm.json');
    const cipher = makeFakeCipher(true);
    const store = new GMStore(file, cipher);
    const values: Record<string, unknown> = {
      accessToken: 'camel-access-token',
      refreshToken: 'camel-refresh-token',
      apiKey: 'camel-api-key',
      authToken: 'camel-auth-token',
      authPass: 'camel-auth-pass',
      userPassword: 'camel-user-password',
      setting_aria2_rpc: {
        url: 'http://127.0.0.1:6800/jsonrpc',
        secret: 'rpc-secret-token'
      },
      setting_bitcomet_rpc: { authPass: 'bitcomet-auth-pass' },
      setting_abdm_rpc: 'abdm-rpc-key-material'
    };

    for (const [key, value] of Object.entries(values)) {
      store.set(key, value);
    }
    store.set('setting_init', { version: '1.1.4' });
    expect(store.get('setting_aria2_rpc')).toEqual(values.setting_aria2_rpc);
    await store.flush();

    const rawDisk = readFileSync(file, 'utf8');
    for (const secretValue of [
      'camel-access-token',
      'camel-refresh-token',
      'camel-api-key',
      'camel-auth-token',
      'camel-auth-pass',
      'camel-user-password',
      'rpc-secret-token',
      'bitcomet-auth-pass',
      'abdm-rpc-key-material'
    ]) {
      expect(rawDisk).not.toContain(secretValue);
    }

    const parsed = JSON.parse(rawDisk) as Record<string, unknown>;
    for (const key of Object.keys(values)) {
      const stored = parsed[key];
      if (typeof stored === 'string') {
        expect(stored.startsWith('enc:')).toBe(true);
      } else {
        const envelope = stored as Record<string, string>;
        expect(envelope.__linkswift_enc_json__.startsWith('enc:')).toBe(true);
      }
    }
    expect(parsed.setting_init).toEqual({ version: '1.1.4' });

    const reloaded = new GMStore(file, cipher);
    for (const [key, value] of Object.entries(values)) {
      expect(reloaded.get(key)).toEqual(value);
    }

    expect(isSensitiveGmKey('accessToken')).toBe(true);
    expect(isSensitiveGmKey('refreshToken')).toBe(true);
    expect(isSensitiveGmKey('apiKey')).toBe(true);
    expect(isSensitiveGmKey('authToken')).toBe(true);
    expect(isSensitiveGmKey('authPass')).toBe(true);
    expect(isSensitiveGmKey('userPassword')).toBe(true);
    expect(isSensitiveGmKey('setting_aria2_rpc')).toBe(true);
    expect(isSensitiveGmKey('setting_bitcomet_rpc')).toBe(true);
    expect(isSensitiveGmKey('setting_abdm_rpc')).toBe(true);
    expect(isSensitiveGmKey('setting_init')).toBe(false);
    expect(isSensitiveGmKey('keyboard')).toBe(false);
    expect(isSensitiveGmKey('author')).toBe(false);
  });

  it('upgrades legacy plain: fallback secrets to enc: on load when encryption becomes available', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'gm.json');
    const plain = (value: string): string =>
      `plain:${Buffer.from(value, 'utf8').toString('base64')}`;
    const plainEnvelope = `plain:${Buffer.from(
      JSON.stringify({ token: 'plain-object-token', expired_timestamp: 5 }),
      'utf8'
    ).toString('base64')}`;
    writeFileSync(
      file,
      JSON.stringify({
        baidu_access_token: plain('plain-string-token'),
        quark_social_token: { __linkswift_enc_json__: plainEnvelope },
        setting_init: { version: '1.0.0' }
      }),
      'utf8'
    );

    const cipher = makeFakeCipher(true);
    const store = new GMStore(file, cipher);
    expect(store.get('baidu_access_token')).toBe('plain-string-token');
    expect(store.get('quark_social_token')).toEqual({
      token: 'plain-object-token',
      expired_timestamp: 5
    });

    await store.flush();
    const rawDisk = readFileSync(file, 'utf8');
    expect(rawDisk).not.toContain('plain:');
    const parsed = JSON.parse(rawDisk) as Record<string, unknown>;
    expect((parsed.baidu_access_token as string).startsWith('enc:')).toBe(true);
    const envelope = parsed.quark_social_token as Record<string, string>;
    expect(envelope.__linkswift_enc_json__.startsWith('enc:')).toBe(true);

    const reloaded = new GMStore(file, cipher);
    expect(reloaded.get('baidu_access_token')).toBe('plain-string-token');
    expect(reloaded.get('quark_social_token')).toEqual({
      token: 'plain-object-token',
      expired_timestamp: 5
    });
  });
});
