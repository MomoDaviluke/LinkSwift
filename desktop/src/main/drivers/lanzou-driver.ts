import { getPanByUrl, isHttpUrl } from '../../shared/pans';
import type {
  DriverAuthStatus,
  DriverCapabilities,
  NativeFileEntry,
  NativeListDirOptions,
  NativeListDirResult,
  NativeShareResolveResult
} from '../../shared/types';
import {
  LANZOU_ACCEPT_LANGUAGE,
  LANZOU_USER_AGENT,
  LanzouResolver
} from '../pan/lanzou-resolver';
import { DriverError, type PanDriver, type ResolvedDownloadLink } from './types';

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 256;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

interface CachedLanzouEntry {
  downloadUrl?: string;
  filename?: string;
  headers?: Record<string, string>;
  password?: string;
  expiresAt: number;
}

function parseLanzouSizeText(sizeText?: string): number {
  if (!sizeText) return 0;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(B|KB|K|MB|M|GB|G|TB|T)?\s*$/i.exec(sizeText);
  if (!match) return 0;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0) return 0;
  const unit = (match[2] ?? 'B').toUpperCase();
  const multipliers: Record<string, number> = {
    B: 1,
    K: 1024,
    KB: 1024,
    M: 1024 * 1024,
    MB: 1024 * 1024,
    G: 1024 * 1024 * 1024,
    GB: 1024 * 1024 * 1024,
    T: 1024 * 1024 * 1024 * 1024,
    TB: 1024 * 1024 * 1024 * 1024
  };
  return Math.round(value * (multipliers[unit] ?? 1));
}

function isDisallowedHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1'
  ) {
    return true;
  }

  // IPv4 private, loopback, link-local, and unspecified ranges
  if (/^(?:0|10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host)) return true;

  // IPv6 link-local / ULA / IPv4-mapped loopback & private ranges
  if (
    host.startsWith('fe80:') ||
    (host.includes(':') && (host.startsWith('fc') || host.startsWith('fd')))
  ) {
    return true;
  }
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length);
    if (mapped.includes('.')) {
      return isDisallowedHostname(mapped);
    }
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isDisallowedHostname(dotted);
    }
  }

  return false;
}

function isValidLanzouShareUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || CONTROL_CHARS_RE.test(rawUrl)) return false;
  const trimmed = rawUrl.trim();
  if (!isHttpUrl(trimmed)) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  const pan = getPanByUrl(trimmed);
  return pan?.id === 'lanzou';
}

function validateDirectDownloadUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || CONTROL_CHARS_RE.test(rawUrl)) {
    throw new DriverError('INVALID_RESPONSE', '蓝奏云返回的下载直链格式无效', {
      retryable: false
    });
  }
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DriverError('INVALID_RESPONSE', '蓝奏云返回的下载直链格式无效', {
      retryable: false
    });
  }
  if (parsed.protocol !== 'https:') {
    throw new DriverError('INVALID_RESPONSE', '蓝奏云返回的下载直链必须使用 HTTPS 协议', {
      retryable: false
    });
  }
  if (parsed.username || parsed.password) {
    throw new DriverError('INVALID_RESPONSE', '蓝奏云返回的下载直链包含非法凭据', {
      retryable: false
    });
  }
  if (isDisallowedHostname(parsed.hostname)) {
    throw new DriverError('INVALID_RESPONSE', '蓝奏云返回的下载直链指向受限制的内网或本地地址', {
      retryable: false
    });
  }
  return parsed.toString();
}

function toDriverError(err: unknown, fallback: string): DriverError {
  if (err instanceof DriverError) return err;
  const rawMessage = err instanceof Error ? err.message : '';
  if (/密码/.test(rawMessage)) {
    return new DriverError('AUTH_REQUIRED', '蓝奏云提取密码不正确或已失效', {
      retryable: false
    });
  }
  if (/取消|不存在|已删除/.test(rawMessage)) {
    return new DriverError('NOT_FOUND', '蓝奏云文件已取消分享或不存在', { retryable: false });
  }
  if (/域名|仅支持/.test(rawMessage)) {
    return new DriverError('INVALID_PATH', '不是有效的蓝奏云分享链接', { retryable: false });
  }
  if (/超时|ECONN|ENOTFOUND|network|fetch/i.test(rawMessage)) {
    return new DriverError('NETWORK', '蓝奏云网络请求失败，请检查连接后重试', {
      retryable: true
    });
  }
  return new DriverError('UPSTREAM', fallback, { retryable: false });
}

export class LanzouDriver implements PanDriver {
  readonly id = 'lanzou';
  readonly panId = 'lanzou' as const;
  readonly name = '蓝奏云';
  readonly capabilities: DriverCapabilities = {
    browse: false,
    search: false,
    directDownload: true,
    shareResolve: true,
    authKind: 'none'
  };

  private readonly resolver: LanzouResolver;
  private readonly cache = new Map<string, CachedLanzouEntry>();

  constructor(resolver: LanzouResolver = new LanzouResolver()) {
    this.resolver = resolver;
  }

  async getAuthStatus(): Promise<DriverAuthStatus> {
    return {
      authenticated: true,
      mode: 'native',
      detail: '支持粘贴分享链接原生解析'
    };
  }

  async listDir(_options?: NativeListDirOptions): Promise<NativeListDirResult> {
    throw new DriverError('UNSUPPORTED', '蓝奏云请通过分享链接解析文件列表', {
      retryable: false
    });
  }

  async resolveShare(url: string, password?: string): Promise<NativeShareResolveResult> {
    const trimmedUrl = typeof url === 'string' ? url.trim() : '';
    if (!isValidLanzouShareUrl(trimmedUrl)) {
      throw new DriverError('INVALID_PATH', '不是有效的蓝奏云分享链接', { retryable: false });
    }
    const trimmedPassword = typeof password === 'string' ? password.trim() : '';

    let resolved;
    try {
      resolved = await this.resolver.resolveShare(trimmedUrl, trimmedPassword || undefined);
    } catch (err) {
      throw toDriverError(err, '蓝奏云分享链接解析失败');
    }

    const now = Date.now();
    const items: NativeFileEntry[] = resolved.files.map((file) => {
      this.setCache(file.shareUrl, {
        downloadUrl: file.downloadUrl,
        filename: file.name,
        headers: file.headers ? { ...file.headers } : undefined,
        password: trimmedPassword || undefined,
        expiresAt: now + CACHE_TTL_MS
      });

      return {
        id: file.shareUrl,
        name: file.name,
        path: file.shareUrl,
        isDir: false,
        sizeBytes: parseLanzouSizeText(file.sizeText),
        updatedAt: 0,
        panId: 'lanzou',
        driverId: this.id
      };
    });

    return {
      driverId: this.id,
      kind: resolved.kind,
      title: resolved.title,
      shareUrl: resolved.shareUrl,
      items,
      ...(resolved.error ? { error: resolved.error } : {})
    };
  }

  async getDownloadLink(entry: NativeFileEntry): Promise<ResolvedDownloadLink> {
    const shareUrl = (entry.path || entry.id || '').trim();
    if (!isValidLanzouShareUrl(shareUrl)) {
      throw new DriverError('INVALID_PATH', '不是有效的蓝奏云分享文件链接', {
        retryable: false
      });
    }

    const cached = this.getCache(shareUrl);
    if (cached?.downloadUrl) {
      return {
        url: validateDirectDownloadUrl(cached.downloadUrl),
        filename: entry.name.trim() || cached.filename || 'download',
        ...(entry.sizeBytes > 0 ? { sizeBytes: entry.sizeBytes } : {}),
        headers: cached.headers
          ? { ...cached.headers }
          : {
              'User-Agent': LANZOU_USER_AGENT,
              'Accept-Language': LANZOU_ACCEPT_LANGUAGE
            },
        panId: 'lanzou'
      };
    }

    let direct;
    try {
      direct = await this.resolver.resolveDirectLink(shareUrl, cached?.password);
    } catch (err) {
      throw toDriverError(err, '蓝奏云文件直链解析失败');
    }

    const safeUrl = validateDirectDownloadUrl(direct.url);
    const headers = direct.headers
      ? { ...direct.headers }
      : {
          'User-Agent': LANZOU_USER_AGENT,
          'Accept-Language': LANZOU_ACCEPT_LANGUAGE
        };

    this.setCache(shareUrl, {
      downloadUrl: safeUrl,
      filename: direct.filename,
      headers: { ...headers },
      password: cached?.password,
      expiresAt: Date.now() + CACHE_TTL_MS
    });

    return {
      url: safeUrl,
      filename: entry.name.trim() || direct.filename || 'download',
      ...(entry.sizeBytes > 0 ? { sizeBytes: entry.sizeBytes } : {}),
      headers,
      panId: 'lanzou'
    };
  }

  private getCache(key: string): CachedLanzouEntry | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }
    return entry;
  }

  private setCache(key: string, entry: CachedLanzouEntry): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    this.cache.set(key, entry);
    while (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }
}
