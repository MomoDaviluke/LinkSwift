import { AtomicJsonWriter, readJsonSafe } from './atomic-json';
import type { SecretCipher } from './webdav-store';

const MAX_PAN_ID_LENGTH = 32;
const MAX_RECORD_BYTES = 16 * 1024;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const ENC_PREFIX = 'enc:';
const PLAIN_PREFIX = 'plain:';
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function createFallbackCipher(): SecretCipher {
  return {
    isEncryptionAvailable: () => false,
    encrypt: (plain: string) => Buffer.from(plain, 'utf8').toString('base64'),
    decrypt: (cipherText: string) => Buffer.from(cipherText, 'base64').toString('utf8')
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validatePanId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('网盘标识格式无效');
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    throw new Error('网盘标识包含非法控制字符');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PAN_ID_LENGTH || RESERVED_KEYS.has(trimmed)) {
    throw new Error(`网盘标识长度需在 1 到 ${MAX_PAN_ID_LENGTH} 个字符之间`);
  }
  return trimmed;
}

function tryNormalizePanId(raw: unknown): string | null {
  try {
    return validatePanId(raw);
  } catch {
    return null;
  }
}

function encodeSecret(plain: string, cipher: SecretCipher): string {
  if (cipher.isEncryptionAvailable()) {
    return `${ENC_PREFIX}${cipher.encrypt(plain)}`;
  }
  return `${PLAIN_PREFIX}${Buffer.from(plain, 'utf8').toString('base64')}`;
}

function decodeSecret(stored: string, cipher: SecretCipher): string | null {
  if (!stored) return null;
  if (stored.startsWith(ENC_PREFIX)) {
    if (!cipher.isEncryptionAvailable()) return null;
    try {
      return cipher.decrypt(stored.slice(ENC_PREFIX.length));
    } catch {
      return null;
    }
  }
  if (stored.startsWith(PLAIN_PREFIX)) {
    try {
      return Buffer.from(stored.slice(PLAIN_PREFIX.length), 'base64').toString('utf8');
    } catch {
      return null;
    }
  }
  return null;
}

export class DriverAuthStore {
  private readonly writer: AtomicJsonWriter;
  private readonly cipher: SecretCipher;
  private readonly records = new Map<string, string>();

  constructor(filePath: string, cipher?: SecretCipher) {
    this.writer = new AtomicJsonWriter(filePath);
    this.cipher = cipher ?? createFallbackCipher();
    this.loadPersisted(filePath);
  }

  getRecord<T extends Record<string, unknown>>(panId: string): T | null {
    const key = tryNormalizePanId(panId);
    if (!key) return null;
    const stored = this.records.get(key);
    if (!stored) return null;
    const decoded = decodeSecret(stored, this.cipher);
    if (decoded === null) return null;
    try {
      const parsed: unknown = JSON.parse(decoded);
      if (!isPlainRecord(parsed)) return null;
      return parsed as T;
    } catch {
      return null;
    }
  }

  hasRecord(panId: string): boolean {
    return this.getRecord(panId) !== null;
  }

  async setRecord(panId: string, record: Record<string, unknown>): Promise<void> {
    const key = validatePanId(panId);
    if (!isPlainRecord(record)) {
      throw new Error('认证凭据记录格式无效');
    }
    const serialized = JSON.stringify(record);
    if (typeof serialized !== 'string') {
      throw new Error('认证凭据记录无法序列化');
    }
    if (Buffer.byteLength(serialized, 'utf8') > MAX_RECORD_BYTES) {
      throw new Error(`认证凭据记录大小不能超过 ${MAX_RECORD_BYTES} 字节`);
    }
    this.records.set(key, encodeSecret(serialized, this.cipher));
    await this.writer.scheduleWrite(() => this.snapshot());
  }

  async deleteRecord(panId: string): Promise<boolean> {
    const key = tryNormalizePanId(panId);
    if (!key || !this.records.has(key)) return false;
    this.records.delete(key);
    await this.writer.scheduleWrite(() => this.snapshot());
    return true;
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }

  private snapshot(): Record<string, string> {
    const out: Record<string, string> = Object.create(null);
    for (const [k, v] of this.records.entries()) {
      out[k] = v;
    }
    return out;
  }

  private loadPersisted(filePath: string): void {
    const raw = readJsonSafe<unknown>(filePath, {});
    if (!isPlainRecord(raw)) return;
    for (const [rawKey, rawVal] of Object.entries(raw)) {
      const key = tryNormalizePanId(rawKey);
      if (!key) continue;
      if (typeof rawVal !== 'string') continue;
      if (!rawVal.startsWith(ENC_PREFIX) && !rawVal.startsWith(PLAIN_PREFIX)) continue;
      this.records.set(key, rawVal);
    }
  }
}
