import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SecretCodec,
  createFallbackCipher,
  isEncodedSecret,
  resetSecretFallbackWarnings,
  type SecretCipher
} from '../../src/main/store/secret-codec';

function makeFakeCipher(
  available = true,
  options: { encryptThrows?: boolean; decryptThrows?: boolean } = {}
): SecretCipher {
  const key = 0x5a;
  return {
    isEncryptionAvailable: () => available,
    encrypt: (plain: string) => {
      if (options.encryptThrows) throw new Error('encrypt failed');
      return Buffer.from(Buffer.from(plain, 'utf8').map((byte) => byte ^ key)).toString('hex');
    },
    decrypt: (cipherText: string) => {
      if (options.decryptThrows) throw new Error('decrypt failed');
      return Buffer.from(Buffer.from(cipherText, 'hex').map((byte) => byte ^ key)).toString('utf8');
    }
  };
}

describe('SecretCodec', () => {
  beforeEach(() => {
    resetSecretFallbackWarnings();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetSecretFallbackWarnings();
  });

  it('encodes and decodes secrets with the enc: envelope when encryption is available', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const codec = new SecretCodec(makeFakeCipher(true), 'unit-test-scope');

    const stored = codec.encode('super-secret-value');
    expect(stored.startsWith('enc:')).toBe(true);
    expect(isEncodedSecret(stored)).toBe(true);
    expect(stored).not.toContain('super-secret-value');
    expect(codec.decode(stored)).toBe('super-secret-value');
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns null for empty, legacy plaintext, and malformed envelopes', () => {
    const codec = new SecretCodec(makeFakeCipher(true), 'unit-test-scope');
    expect(codec.decode('')).toBeNull();
    expect(codec.decode('legacy-plaintext-token')).toBeNull();
    expect(codec.decode('raw:abc')).toBeNull();
    const brokenCodec = new SecretCodec(
      makeFakeCipher(true, { decryptThrows: true }),
      'unit-test-scope'
    );
    expect(brokenCodec.decode('enc:deadbeef')).toBeNull();
  });

  it('fails closed when stored ciphertext cannot be decrypted without encryption', () => {
    const lockedCodec = new SecretCodec(makeFakeCipher(false), 'unit-test-scope');
    expect(lockedCodec.decode('enc:deadbeef')).toBeNull();
    // plain: fallback remains readable on platforms without OS encryption.
    const plain = `plain:${Buffer.from('fallback-secret', 'utf8').toString('base64')}`;
    expect(lockedCodec.decode(plain)).toBe('fallback-secret');
  });

  it('downgrades to plain: once per scope with a de-identified warning when encryption is unavailable', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const codec = new SecretCodec(createFallbackCipher(), 'unit-test-scope');

    const first = codec.encode('super-secret-value');
    const second = codec.encode('another-secret-value');

    expect(first.startsWith('plain:')).toBe(true);
    expect(second.startsWith('plain:')).toBe(true);
    expect(first).not.toContain('super-secret-value');
    expect(codec.decode(first)).toBe('super-secret-value');
    expect(warn).toHaveBeenCalledTimes(1);

    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain('unit-test-scope');
    expect(message).not.toContain('super-secret-value');
    expect(message).not.toContain('another-secret-value');

    const otherScope = new SecretCodec(createFallbackCipher(), 'other-test-scope');
    otherScope.encode('third-secret');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[1][0])).toContain('other-test-scope');
  });

  it('does not warn or emit an envelope for an empty secret', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const codec = new SecretCodec(createFallbackCipher(), 'unit-test-scope');
    expect(codec.encode('')).toBe('');
    expect(warn).not.toHaveBeenCalled();
  });

  it('downgrades with a warning when the encryption provider throws at runtime', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const codec = new SecretCodec(
      makeFakeCipher(true, { encryptThrows: true }),
      'unit-test-scope'
    );
    const stored = codec.encode('runtime-secret');
    expect(stored.startsWith('plain:')).toBe(true);
    expect(stored).not.toContain('runtime-secret');
    expect(codec.decode(stored)).toBe('runtime-secret');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
