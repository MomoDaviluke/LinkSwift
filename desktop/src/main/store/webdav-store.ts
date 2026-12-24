import { randomUUID } from 'node:crypto';
import type { WebDavMountInput, WebDavMountPublic } from '../../shared/types';
import { parseRawEncodedPathEntries } from '../drivers/webdav-path';
import { AtomicJsonWriter, readJsonSafe } from './atomic-json';

export const MAX_WEBDAV_MOUNTS = 16;

const MAX_NAME_LENGTH = 48;
const MAX_USERNAME_LENGTH = 128;
const MAX_PASSWORD_LENGTH = 512;
const MAX_URL_LENGTH = 2048;
const MAX_ROOT_PATH_LENGTH = 512;
const MAX_ID_LENGTH = 64;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?$/;
const ENC_PREFIX = 'enc:';
const PLAIN_PREFIX = 'plain:';

export interface SecretCipher {
  isEncryptionAvailable(): boolean;
  encrypt(plain: string): string;
  decrypt(cipherText: string): string;
}

interface WebDavMountRecord {
  id: string;
  name: string;
  baseUrl: string;
  username: string;
  encryptedPassword: string;
  rootPath: string;
  accentColor?: string;
  createdAt: number;
  updatedAt: number;
}

export interface WebDavMountCredentials {
  mount: WebDavMountPublic;
  password: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function createFallbackCipher(): SecretCipher {
  return {
    isEncryptionAvailable: () => false,
    encrypt: (plain: string) => Buffer.from(plain, 'utf8').toString('base64'),
    decrypt: (cipherText: string) => Buffer.from(cipherText, 'base64').toString('utf8')
  };
}

function encodeSecret(plain: string, cipher: SecretCipher): string {
  if (!plain) return '';
  if (cipher.isEncryptionAvailable()) {
    return `${ENC_PREFIX}${cipher.encrypt(plain)}`;
  }
  return `${PLAIN_PREFIX}${Buffer.from(plain, 'utf8').toString('base64')}`;
}

function decodeSecret(stored: string, cipher: SecretCipher): string {
  if (!stored) return '';
  if (stored.startsWith(ENC_PREFIX)) {
    if (!cipher.isEncryptionAvailable()) return '';
    try {
      return cipher.decrypt(stored.slice(ENC_PREFIX.length));
    } catch {
      return '';
    }
  }
  if (stored.startsWith(PLAIN_PREFIX)) {
    try {
      return Buffer.from(stored.slice(PLAIN_PREFIX.length), 'base64').toString('utf8');
    } catch {
      return '';
    }
  }
  return '';
}

function normalizeName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('挂载名称不能为空');
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    throw new Error('挂载名称包含非法控制字符');
  }
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_NAME_LENGTH) {
    throw new Error(`挂载名称长度需在 1 到 ${MAX_NAME_LENGTH} 个字符之间`);
  }
  return trimmed;
}

function normalizeUsername(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new Error('用户名格式不合法');
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    throw new Error('用户名包含非法控制字符');
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_USERNAME_LENGTH) {
    throw new Error(`用户名长度不能超过 ${MAX_USERNAME_LENGTH} 个字符`);
  }
  return trimmed;
}

function validatePassword(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new Error('密码格式不合法');
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    throw new Error('密码包含非法控制字符');
  }
  if (raw.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`密码长度不能超过 ${MAX_PASSWORD_LENGTH} 个字符`);
  }
  return raw;
}

function normalizeAccentColor(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new Error('强调色格式不合法');
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!HEX_COLOR_RE.test(trimmed)) {
    throw new Error('强调色需为 3 位或 6 位十六进制颜色值');
  }
  return trimmed;
}

export function normalizeWebDavBaseUrl(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('WebDAV 地址不能为空');
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    throw new Error('WebDAV 地址包含非法控制字符');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    throw new Error('WebDAV 地址为空或过长');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('WebDAV 地址格式无效');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('WebDAV 地址仅支持 http:// 或 https:// 协议');
  }
  if (parsed.username || parsed.password) {
    throw new Error('请勿在 WebDAV 地址中内嵌用户名或密码');
  }

  const collapsedPath = parsed.pathname.replace(/\/+/g, '/').replace(/\/+$/, '');
  return `${parsed.origin}${collapsedPath}`;
}

export function normalizeWebDavRootPath(raw: unknown): string {
  if (raw === undefined || raw === null) return '/';
  const entries = parseRawEncodedPathEntries(raw as string, '根目录路径');
  const normalized = entries.length > 0 ? `/${entries.map((entry) => entry.raw).join('/')}` : '/';
  if (normalized.length > MAX_ROOT_PATH_LENGTH) {
    throw new Error(`根目录路径长度不能超过 ${MAX_ROOT_PATH_LENGTH} 个字符`);
  }
  return normalized;
}

function makeMountKey(baseUrl: string, rootPath: string): string {
  return `${baseUrl}::${rootPath}`;
}

function toPublic(record: WebDavMountRecord): WebDavMountPublic {
  return {
    id: record.id,
    name: record.name,
    baseUrl: record.baseUrl,
    username: record.username,
    hasPassword: record.encryptedPassword.length > 0,
    rootPath: record.rootPath,
    ...(record.accentColor ? { accentColor: record.accentColor } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  };
}

function cloneRecord(record: WebDavMountRecord): WebDavMountRecord {
  return { ...record };
}

export class WebDavMountStore {
  private readonly writer: AtomicJsonWriter;
  private readonly cipher: SecretCipher;
  private records: WebDavMountRecord[] = [];

  constructor(filePath: string, cipher?: SecretCipher) {
    this.writer = new AtomicJsonWriter(filePath);
    this.cipher = cipher ?? createFallbackCipher();
    this.loadPersisted(filePath);
  }

  listPublic(): WebDavMountPublic[] {
    return this.records.map(toPublic);
  }

  getPublic(id: string): WebDavMountPublic | undefined {
    const record = this.records.find((item) => item.id === id);
    return record ? toPublic(record) : undefined;
  }

  getCredentials(id: string): WebDavMountCredentials | undefined {
    const record = this.records.find((item) => item.id === id);
    if (!record) return undefined;
    return {
      mount: toPublic(record),
      password: decodeSecret(record.encryptedPassword, this.cipher)
    };
  }

  async upsert(input: WebDavMountInput): Promise<WebDavMountPublic> {
    if (!isRecord(input)) {
      throw new Error('WebDAV 挂载配置格式无效');
    }

    const rawId = typeof input.id === 'string' ? input.id.trim() : '';
    const existingIdx = rawId ? this.records.findIndex((item) => item.id === rawId) : -1;
    if (rawId && existingIdx === -1) {
      throw new Error('目标 WebDAV 挂载点不存在');
    }

    const name = normalizeName(input.name);
    const baseUrl = normalizeWebDavBaseUrl(input.baseUrl);
    const username = normalizeUsername(input.username);
    const rootPath = normalizeWebDavRootPath(input.rootPath);
    const accentColor = normalizeAccentColor(input.accentColor);
    const mountKey = makeMountKey(baseUrl, rootPath);

    const existing = existingIdx !== -1 ? this.records[existingIdx] : undefined;
    const duplicate = this.records.find(
      (item) => item.id !== existing?.id && makeMountKey(item.baseUrl, item.rootPath) === mountKey
    );
    if (duplicate) {
      throw new Error('已存在相同地址和根目录的 WebDAV 挂载点');
    }

    if (!existing && this.records.length >= MAX_WEBDAV_MOUNTS) {
      throw new Error(`最多支持挂载 ${MAX_WEBDAV_MOUNTS} 个 WebDAV 服务`);
    }

    const now = Date.now();
    let encryptedPassword: string;
    if (existing && input.keepExistingPassword === true) {
      if (new URL(baseUrl).origin !== new URL(existing.baseUrl).origin) {
        throw new Error('修改服务器地址后请重新输入密码');
      }
      encryptedPassword = existing.encryptedPassword;
    } else {
      const password = validatePassword(input.password);
      encryptedPassword = encodeSecret(password, this.cipher);
    }

    const saved: WebDavMountRecord = existing
      ? {
          id: existing.id,
          name,
          baseUrl,
          username,
          encryptedPassword,
          rootPath,
          ...(accentColor ? { accentColor } : {}),
          createdAt: existing.createdAt,
          updatedAt: Math.max(now, existing.updatedAt)
        }
      : {
          id: randomUUID(),
          name,
          baseUrl,
          username,
          encryptedPassword,
          rootPath,
          ...(accentColor ? { accentColor } : {}),
          createdAt: now,
          updatedAt: now
        };

    if (existingIdx !== -1) {
      this.records[existingIdx] = saved;
    } else {
      this.records.push(saved);
    }

    const pub = toPublic(saved);
    await this.writer.scheduleWrite(() => this.records.map(cloneRecord));
    return pub;
  }

  async remove(id: string): Promise<boolean> {
    if (typeof id !== 'string') return false;
    const idx = this.records.findIndex((item) => item.id === id);
    if (idx === -1) return false;

    this.records.splice(idx, 1);
    await this.writer.scheduleWrite(() => this.records.map(cloneRecord));
    return true;
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }

  private loadPersisted(filePath: string): void {
    const raw = readJsonSafe<unknown>(filePath, []);
    if (!Array.isArray(raw)) return;

    const seenIds = new Set<string>();
    const seenKeys = new Set<string>();
    const now = Date.now();

    for (const entry of raw) {
      if (this.records.length >= MAX_WEBDAV_MOUNTS) break;
      if (!isRecord(entry)) continue;

      const rawId = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!rawId || rawId.length > MAX_ID_LENGTH || CONTROL_CHARS_RE.test(rawId) || seenIds.has(rawId)) {
        continue;
      }

      try {
        const name = normalizeName(entry.name);
        const baseUrl = normalizeWebDavBaseUrl(entry.baseUrl);
        const username = normalizeUsername(entry.username);
        const rootPath = normalizeWebDavRootPath(entry.rootPath);
        const accentColor =
          typeof entry.accentColor === 'string' && HEX_COLOR_RE.test(entry.accentColor.trim())
            ? entry.accentColor.trim()
            : undefined;
        const encryptedPassword =
          typeof entry.encryptedPassword === 'string' ? entry.encryptedPassword : '';
        const validStoredSecret =
          encryptedPassword === '' ||
          encryptedPassword.startsWith(ENC_PREFIX) ||
          encryptedPassword.startsWith(PLAIN_PREFIX)
            ? encryptedPassword
            : '';

        const key = makeMountKey(baseUrl, rootPath);
        if (seenKeys.has(key)) continue;

        const createdAt =
          typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)
            ? entry.createdAt
            : now;
        const updatedAt =
          typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
            ? entry.updatedAt
            : createdAt;

        seenIds.add(rawId);
        seenKeys.add(key);
        this.records.push({
          id: rawId,
          name,
          baseUrl,
          username,
          encryptedPassword: validStoredSecret,
          rootPath,
          ...(accentColor ? { accentColor } : {}),
          createdAt,
          updatedAt
        });
      } catch {
        // Skip invalid persisted entries without failing startup
      }
    }
  }
}
