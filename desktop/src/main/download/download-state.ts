import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { SecretCipher } from '../store/secret-codec';

// Only the main process can use Electron safeStorage. The private worker init
// channel carries the unwrapped key, never an environment variable or IPC reply.
export function loadDownloadStateKey(path: string, cipher: SecretCipher): string | undefined {
  try {
    if (!cipher.isEncryptionAvailable()) throw new Error();
    if (existsSync(path)) {
      const key = cipher.decrypt(readFileSync(path, 'utf8'));
      if (Buffer.from(key, 'base64').length !== 32) throw new Error();
      return key;
    }
    const key = randomBytes(32).toString('base64');
    const wrapped = cipher.encrypt(key);
    if (!wrapped || wrapped === key) throw new Error();
    writeFileSync(path, wrapped, { flag: 'wx', mode: 0o600 });
    return key;
  } catch {
    console.warn('[LinkSwift] 系统密钥不可用，保留已有加密任务，新任务仅保存脱敏信息。');
    return undefined;
  }
}

export const STATE_PREFIX = 'enc:v1:';

export function encryptTask(task: unknown, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = cipher.update(JSON.stringify(task), 'utf8');
  return STATE_PREFIX + Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()]).toString('base64');
}

export function decryptTask(record: string, key: Buffer): unknown {
  const bytes = Buffer.from(record.slice(STATE_PREFIX.length), 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(-16));
  const plain = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}
