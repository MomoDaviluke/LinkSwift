/**
 * Shared encode/decode helper for locally persisted secrets.
 *
 * Every store that keeps credentials on disk (WebDAV mounts, driver auth records,
 * GM store tokens and external downloader secrets in config.json) uses the same
 * `enc:` / `plain:` envelope so ciphertext, fallback encoding and legacy
 * plaintext are recognized consistently.
 *
 * When the OS encryption provider (Electron `safeStorage`) is unavailable the
 * value is downgraded to `plain:<base64>`; that downgrade is never silent: a
 * de-identified warning (no secret material, no file paths) is emitted once per
 * scope per session.
 */

export interface SecretCipher {
  isEncryptionAvailable(): boolean;
  encrypt(plain: string): string;
  decrypt(cipherText: string): string;
}

export const SECRET_ENC_PREFIX = 'enc:';
export const SECRET_PLAIN_PREFIX = 'plain:';

/** Base64-only fallback used when no OS cipher is injected (tests, headless runs). */
export function createFallbackCipher(): SecretCipher {
  return {
    isEncryptionAvailable: () => false,
    encrypt: (plain: string) => Buffer.from(plain, 'utf8').toString('base64'),
    decrypt: (cipherText: string) => Buffer.from(cipherText, 'base64').toString('utf8')
  };
}

const warnedScopes = new Set<string>();

/** Test-only hook so warning dedupe state does not leak between test cases. */
export function resetSecretFallbackWarnings(): void {
  warnedScopes.clear();
}

export function isEncodedSecret(stored: string): boolean {
  return stored.startsWith(SECRET_ENC_PREFIX) || stored.startsWith(SECRET_PLAIN_PREFIX);
}

function warnEncryptionFallback(scope: string): void {
  if (warnedScopes.has(scope)) return;
  warnedScopes.add(scope);
  console.warn(
    `[LinkSwift] 系统安全存储不可用，${scope} 中的敏感凭据已降级为本地可逆编码（plain:）保存，未获得系统级加密保护。`
  );
}

export class SecretCodec {
  constructor(
    private readonly cipher: SecretCipher,
    private readonly scope: string
  ) {}

  isEncryptionAvailable(): boolean {
    return this.cipher.isEncryptionAvailable();
  }

  /** Encodes a non-empty secret (`''` stays empty so optional secrets never emit empty envelopes). */
  encode(plain: string): string {
    if (!plain) return '';
    if (this.cipher.isEncryptionAvailable()) {
      try {
        return `${SECRET_ENC_PREFIX}${this.cipher.encrypt(plain)}`;
      } catch {
        // Encryption provider failed at runtime: fall through to the explicit downgrade below.
      }
    }
    warnEncryptionFallback(this.scope);
    return `${SECRET_PLAIN_PREFIX}${Buffer.from(plain, 'utf8').toString('base64')}`;
  }

  /**
   * Decodes a stored `enc:`/`plain:` envelope. Returns null for empty, malformed,
   * legacy-plaintext, or undecryptable values (callers decide how to migrate).
   */
  decode(stored: string): string | null {
    if (!stored) return null;
    if (stored.startsWith(SECRET_ENC_PREFIX)) {
      if (!this.cipher.isEncryptionAvailable()) return null;
      try {
        return this.cipher.decrypt(stored.slice(SECRET_ENC_PREFIX.length));
      } catch {
        return null;
      }
    }
    if (stored.startsWith(SECRET_PLAIN_PREFIX)) {
      try {
        return Buffer.from(stored.slice(SECRET_PLAIN_PREFIX.length), 'base64').toString('utf8');
      } catch {
        return null;
      }
    }
    return null;
  }
}
