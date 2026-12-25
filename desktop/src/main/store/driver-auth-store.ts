import { AtomicJsonWriter, readJsonSafe } from './atomic-json';
import {
  SECRET_PLAIN_PREFIX,
  SecretCodec,
  createFallbackCipher,
  isEncodedSecret,
  type SecretCipher
} from './secret-codec';

const MAX_PAN_ID_LENGTH = 32;
const MAX_RECORD_BYTES = 16 * 1024;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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

export class DriverAuthStore {
  private readonly writer: AtomicJsonWriter;
  private readonly codec: SecretCodec;
  private readonly records = new Map<string, string>();

  constructor(filePath: string, cipher?: SecretCipher) {
    this.writer = new AtomicJsonWriter(filePath);
    this.codec = new SecretCodec(cipher ?? createFallbackCipher(), 'driver-auth.json');
    this.loadPersisted(filePath);
  }

  getRecord<T extends Record<string, unknown>>(panId: string): T | null {
    const key = tryNormalizePanId(panId);
    if (!key) return null;
    const stored = this.records.get(key);
    if (!stored) return null;
    const decoded = this.codec.decode(stored);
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
    this.records.set(key, this.codec.encode(serialized));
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
    let needsMigration = false;
    for (const [rawKey, rawVal] of Object.entries(raw)) {
      const key = tryNormalizePanId(rawKey);
      if (!key) continue;
      if (typeof rawVal !== 'string') continue;
      if (!isEncodedSecret(rawVal)) continue;
      let stored = rawVal;
      if (rawVal.startsWith(SECRET_PLAIN_PREFIX) && this.codec.isEncryptionAvailable()) {
        const decoded = this.codec.decode(rawVal);
        if (decoded !== null) {
          const upgraded = this.codec.encode(decoded);
          if (upgraded !== rawVal) {
            stored = upgraded;
            needsMigration = true;
          }
        }
      }
      this.records.set(key, stored);
    }
    if (needsMigration) {
      void this.writer.scheduleWrite(() => this.snapshot()).catch(() => undefined);
    }
  }
}
