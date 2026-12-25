import { AtomicJsonWriter, readJsonSafe } from './atomic-json';
import {
  SECRET_PLAIN_PREFIX,
  SecretCodec,
  createFallbackCipher,
  isEncodedSecret,
  type SecretCipher
} from './secret-codec';

const ENCRYPTED_JSON_FIELD = '__linkswift_enc_json__';
const EXPLICIT_SENSITIVE_KEYS = new Set([
  'baidu_access_token',
  'setting_aria2_rpc',
  'setting_bitcomet_rpc',
  'setting_abdm_rpc'
]);
const SENSITIVE_KEY_SEGMENTS = new Set([
  'token',
  'tokens',
  'secret',
  'secrets',
  'password',
  'passwd',
  'pass',
  'cookie',
  'cookies',
  'authorization',
  'auth',
  'credential',
  'credentials',
  'apikey'
]);

function splitKeySegments(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((segment) => segment.length > 0);
}

/**
 * Keys in the injected-page GM store that carry credentials. Covers
 * `baidu_access_token`, the script's RPC compatibility settings and both
 * snake_case and camelCase token/secret/cookie-shaped keys so new script keys
 * are covered by the same encryption envelope.
 */
export function isSensitiveGmKey(key: string): boolean {
  const normalized = key.trim();
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  if (EXPLICIT_SENSITIVE_KEYS.has(lower)) return true;
  const segments = splitKeySegments(normalized);
  for (let i = 0; i < segments.length; i++) {
    if (SENSITIVE_KEY_SEGMENTS.has(segments[i])) return true;
    if (segments[i] === 'api' && segments[i + 1] === 'key') return true;
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEncryptedJsonEnvelope(value: unknown): value is Record<string, string> {
  return (
    isPlainObject(value) &&
    Object.keys(value).length === 1 &&
    typeof value[ENCRYPTED_JSON_FIELD] === 'string' &&
    isEncodedSecret(value[ENCRYPTED_JSON_FIELD])
  );
}

function cloneValue<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

export class GMStore {
  private readonly writer: AtomicJsonWriter;
  private readonly codec: SecretCodec;
  private readonly data: Map<string, unknown>;
  // Ciphertext we could not decrypt right now (e.g. OS keyring temporarily locked).
  // Kept verbatim on write so a later save never silently wipes stored credentials.
  private readonly unreadable: Map<string, unknown>;

  constructor(filePath: string, cipher?: SecretCipher) {
    this.writer = new AtomicJsonWriter(filePath);
    this.codec = new SecretCodec(cipher ?? createFallbackCipher(), 'gm-store.json');
    this.data = new Map();
    this.unreadable = new Map();

    const loaded = readJsonSafe<unknown>(filePath, {});
    if (isPlainObject(loaded)) {
      let needsMigration = false;
      for (const [key, value] of Object.entries(loaded)) {
        if (!isSensitiveGmKey(key)) {
          this.data.set(key, value);
          continue;
        }

        if (typeof value === 'string') {
          if (value.length === 0) {
            this.data.set(key, '');
            continue;
          }
          if (!isEncodedSecret(value)) {
            // Legacy plaintext secret: keep it usable and rewrite as encrypted on migration.
            this.data.set(key, value);
            needsMigration = true;
            continue;
          }
          const decoded = this.codec.decode(value);
          if (decoded === null) {
            this.unreadable.set(key, value);
            continue;
          }
          if (value.startsWith(SECRET_PLAIN_PREFIX) && this.codec.isEncryptionAvailable()) {
            needsMigration = true;
          }
          this.data.set(key, decoded);
          continue;
        }

        if (isEncryptedJsonEnvelope(value)) {
          const rawEnvelope = value[ENCRYPTED_JSON_FIELD];
          const decoded = this.codec.decode(rawEnvelope);
          if (decoded === null) {
            this.unreadable.set(key, cloneValue(value));
            continue;
          }
          let parsed: unknown;
          let parseOk = false;
          try {
            parsed = JSON.parse(decoded);
            parseOk = true;
          } catch {
            parseOk = false;
          }
          if (!parseOk) {
            this.unreadable.set(key, cloneValue(value));
            continue;
          }
          if (rawEnvelope.startsWith(SECRET_PLAIN_PREFIX) && this.codec.isEncryptionAvailable()) {
            needsMigration = true;
          }
          this.data.set(key, parsed);
          continue;
        }

        // Legacy plaintext object/array/primitive value under a sensitive key.
        this.data.set(key, value);
        needsMigration = true;
      }
      if (needsMigration) {
        this.schedulePersist();
      }
    }
  }

  get<T = unknown>(key: string, defaultValue?: T): T {
    if (!this.data.has(key)) {
      return defaultValue as T;
    }
    return cloneValue(this.data.get(key)) as T;
  }

  set(key: string, value: unknown): void {
    if (value === undefined) {
      this.delete(key);
      return;
    }

    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(value);
    } catch {
      // Ignore circular references or non-serializable values (e.g. BigInt) without polluting memory.
      return;
    }

    if (serialized === undefined) {
      return;
    }

    this.unreadable.delete(key);
    this.data.set(key, JSON.parse(serialized) as unknown);
    this.schedulePersist();
  }

  delete(key: string): boolean {
    const existedInData = this.data.delete(key);
    const existedInUnreadable = this.unreadable.delete(key);
    const existed = existedInData || existedInUnreadable;
    if (existed) {
      this.schedulePersist();
    }
    return existed;
  }

  listKeys(): string[] {
    // Only readable entries, matching get()/getAll() while ciphertext is undecryptable.
    return Array.from(this.data.keys());
  }

  getAll(): Record<string, unknown> {
    const snapshot: Record<string, unknown> = {};
    for (const [key, value] of this.data.entries()) {
      Object.defineProperty(snapshot, key, {
        value: cloneValue(value),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return snapshot;
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }

  private encodeValueForPersist(key: string, value: unknown): unknown {
    if (!isSensitiveGmKey(key)) {
      return cloneValue(value);
    }
    if (typeof value === 'string') {
      return value.length > 0 ? this.codec.encode(value) : '';
    }
    let json: string | undefined;
    try {
      json = JSON.stringify(value);
    } catch {
      return cloneValue(value);
    }
    if (typeof json !== 'string') {
      return cloneValue(value);
    }
    return { [ENCRYPTED_JSON_FIELD]: this.codec.encode(json) };
  }

  private snapshotForPersist(): Record<string, unknown> {
    const snapshot: Record<string, unknown> = {};
    for (const [key, value] of this.data.entries()) {
      Object.defineProperty(snapshot, key, {
        value: this.encodeValueForPersist(key, value),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    for (const [key, rawCiphertext] of this.unreadable.entries()) {
      if (Object.prototype.hasOwnProperty.call(snapshot, key)) continue;
      Object.defineProperty(snapshot, key, {
        value: cloneValue(rawCiphertext),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return snapshot;
  }

  private schedulePersist(): void {
    void this.writer.scheduleWrite(() => this.snapshotForPersist()).catch(() => undefined);
  }
}
