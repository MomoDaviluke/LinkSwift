import { createHash } from 'node:crypto';
import type {
  DriverAuthStatus,
  DriverCapabilities,
  NativeBreadcrumb,
  NativeFileEntry,
  NativeListDirOptions,
  NativeListDirResult
} from '../../shared/types';
import {
  DriverError,
  type DriverFetch,
  type DriverFetchResponse,
  type PanDriver,
  type ResolvedDownloadLink
} from './types';
import { CONTROL_CHARS_RE, normalizeDrivePath, validateHttpsDownloadUrl } from './url-guard';

const XUNLEI_FILES_URL = 'https://api-pan.xunlei.com/drive/v1/files';
const XUNLEI_CAPTCHA_INIT_URL = 'https://xluser-ssl.xunlei.com/v1/shield/captcha/init';
const XUNLEI_CLIENT_VERSION = '1.92.62';
const XUNLEI_PACKAGE_NAME = 'pan.xunlei.com';

const XUNLEI_AUTH_EXPIRED_MESSAGE =
  '迅雷云盘需要重新验证，请重新登录或在顶栏切换网页兼容模式';

export const XUNLEI_CAPTCHA_SALTS = [
  'o6b11ImBwJA1KSNMTALjL0xMkMjTP',
  'oVHCQaox9N6+R91GY63sbxci9K9ymFl',
  'XReS2zbwYB/+vUnYDwZ',
  'O56ssQHYiK5enUTKaV',
  'sGKNxaX7aUzpjJ2n+/2f1I0',
  '1oyQWde2s4zvz',
  'ziq13Yyc6HUXr3477c20PJfwBjg7ux',
  'xKMXTJmlEqamEpkWfp6WeP1qZezdCA',
  'rUA',
  'XVIzRTbY7MGdUXn0+qLjw',
  'aGrpbD3EUDGo0wmvaKPDGxVRaNVN6',
  'ieQk/'
] as const;

const ALLOWED_XUNLEI_DL_HOST_SUFFIXES = [
  '.xunlei.com',
  '.sandai.net',
  '.xlpan.com',
  '.aliyuncs.com'
] as const;

const DIR_ID_RE = /^[A-Za-z0-9_-]{0,64}$/;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;
const MAX_TOKEN_LENGTH = 4096;

export interface XunleiCredentials {
  accessToken: string;
  tokenType?: string;
  refreshToken?: string;
  clientId?: string;
  userId?: string;
  expiresAt?: number;
  captchaToken?: string;
  captchaExpiresAt?: number;
  deviceId?: string;
}

export interface XunleiDriverOptions {
  getCredentials: () => XunleiCredentials | null;
  saveCredentials?: (next: XunleiCredentials) => Promise<void>;
  clearCredentials?: () => Promise<void>;
  fetchImpl: DriverFetch;
  timeoutMs?: number;
}

export function computeXunleiCaptchaSign(
  clientId: string,
  clientVersion: string,
  packageName: string,
  deviceId: string,
  timestamp: string,
  salts: readonly string[] = XUNLEI_CAPTCHA_SALTS
): string {
  let currentHash = `${clientId}${clientVersion}${packageName}${deviceId}${timestamp}`;
  for (const salt of salts) {
    currentHash = createHash('md5').update(currentHash + salt).digest('hex');
  }
  return `1.${currentHash}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidToken(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_TOKEN_LENGTH && !CONTROL_CHARS_RE.test(trimmed);
}

function parseNonNegativeInt(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return 0;
    const num = Number(trimmed);
    return Number.isFinite(num) && num >= 0 ? Math.floor(num) : 0;
  }
  return 0;
}

function parseIsoTimestamp(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  }
  if (typeof raw !== 'string' || !raw.trim()) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function parseErrorCode(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() && /^-?\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export class XunleiDriver implements PanDriver {
  readonly id = 'xunlei';
  readonly panId = 'xunlei' as const;
  readonly name = '迅雷云盘';
  readonly capabilities: DriverCapabilities = {
    browse: true,
    search: true,
    directDownload: true,
    shareResolve: false,
    authKind: 'token'
  };

  private readonly getCredentials: () => XunleiCredentials | null;
  private readonly saveCredentials?: (next: XunleiCredentials) => Promise<void>;
  private readonly clearCredentials?: () => Promise<void>;
  private readonly fetchImpl: DriverFetch;
  private readonly timeoutMs: number;
  private captchaRefreshInFlight: Promise<XunleiCredentials> | null = null;

  constructor(options: XunleiDriverOptions) {
    this.getCredentials = options.getCredentials;
    this.saveCredentials = options.saveCredentials;
    this.clearCredentials = options.clearCredentials;
    this.fetchImpl = options.fetchImpl;
    this.timeoutMs =
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS;
  }

  private requireCredentials(): XunleiCredentials & { tokenType: string } {
    const creds = this.getCredentials();
    if (!creds || !isValidToken(creds.accessToken)) {
      throw new DriverError('AUTH_REQUIRED', '迅雷云盘未登录，请先登录', { retryable: false });
    }
    return {
      ...creds,
      accessToken: creds.accessToken.trim(),
      tokenType:
        typeof creds.tokenType === 'string' &&
        creds.tokenType.trim() &&
        !CONTROL_CHARS_RE.test(creds.tokenType)
          ? creds.tokenType.trim()
          : 'Bearer',
      ...(isValidToken(creds.captchaToken) ? { captchaToken: creds.captchaToken.trim() } : {}),
      ...(isValidToken(creds.deviceId) ? { deviceId: creds.deviceId.trim() } : {})
    };
  }

  async getAuthStatus(): Promise<DriverAuthStatus> {
    const creds = this.getCredentials();
    const authenticated = Boolean(creds && isValidToken(creds.accessToken));
    return {
      authenticated,
      mode: 'native',
      detail: authenticated ? '已登录迅雷云盘' : '迅雷云盘未登录，请先登录'
    };
  }

  async listDir(options?: NativeListDirOptions): Promise<NativeListDirResult> {
    const dirId = typeof options?.dirId === 'string' ? options.dirId.trim() : '';
    if (!DIR_ID_RE.test(dirId)) {
      throw new DriverError('INVALID_PATH', '迅雷云盘目录标识不合法', { retryable: false });
    }
    const normalizedPath = normalizeDrivePath(options?.path, this.name);
    this.requireCredentials();

    const pageSize =
      typeof options?.pageSize === 'number' &&
      Number.isFinite(options.pageSize) &&
      options.pageSize >= 1
        ? Math.min(MAX_PAGE_SIZE, Math.floor(options.pageSize))
        : DEFAULT_PAGE_SIZE;
    const cursor = typeof options?.cursor === 'string' ? options.cursor.trim() : '';
    const query = typeof options?.query === 'string' ? options.query.trim() : '';

    const filters: Record<string, unknown> = {
      trashed: { eq: false }
    };
    if (query.length > 0) {
      filters.name = { contains: query };
    }

    const params = new URLSearchParams();
    params.set('parent_id', dirId);
    params.set('limit', String(pageSize));
    params.set('filters', JSON.stringify(filters));
    if (cursor) {
      params.set('page_token', cursor);
    }

    const record = await this.fetchAuthedGet(`${XUNLEI_FILES_URL}?${params.toString()}`);
    const rawFiles = Array.isArray(record.files) ? record.files : [];
    const basePath = dirId === '' ? '/' : normalizedPath;

    const items: NativeFileEntry[] = [];
    for (const raw of rawFiles) {
      if (!isPlainRecord(raw)) continue;
      const fileId = raw.id;
      const name = raw.name;
      if (typeof fileId !== 'string' || !fileId || typeof name !== 'string' || !name) {
        continue;
      }
      const isDir = raw.kind === 'drive#folder';
      const sizeBytes = isDir ? 0 : parseNonNegativeInt(raw.size);
      const updatedAt = parseIsoTimestamp(raw.modified_time);
      const parentId = typeof raw.parent_id === 'string' ? raw.parent_id : dirId;
      const entryPath = basePath === '/' ? `/${name}` : `${basePath}/${name}`;

      items.push({
        id: fileId,
        name,
        path: entryPath,
        isDir,
        sizeBytes,
        updatedAt,
        parentId,
        panId: 'xunlei',
        driverId: this.id
      });
    }

    items.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return 0;
    });

    const nextPageToken =
      typeof record.next_page_token === 'string' ? record.next_page_token.trim() : '';
    const hasMore = nextPageToken.length > 0;

    const breadcrumbs: NativeBreadcrumb[] = [{ label: '全部文件', path: '/', dirId: '' }];
    if (dirId !== '') {
      const label =
        basePath !== '/'
          ? basePath.split('/').filter(Boolean).pop() || '当前目录'
          : '当前目录';
      breadcrumbs.push({ label, path: basePath, dirId });
    }

    return {
      driverId: this.id,
      path: basePath,
      dirId,
      breadcrumbs,
      items,
      hasMore,
      ...(hasMore ? { nextCursor: nextPageToken } : {})
    };
  }

  async getDownloadLink(entry: NativeFileEntry): Promise<ResolvedDownloadLink> {
    if (entry.isDir) {
      throw new DriverError('UNSUPPORTED', '不支持直接下载文件夹，请进入文件夹选择文件', {
        retryable: false
      });
    }
    if (!entry.id || !DIR_ID_RE.test(entry.id)) {
      throw new DriverError('INVALID_PATH', '迅雷云盘文件标识不合法', { retryable: false });
    }
    this.requireCredentials();

    const record = await this.fetchAuthedGet(
      `${XUNLEI_FILES_URL}/${encodeURIComponent(entry.id)}`
    );

    const rawUrl = record.web_content_link;
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      throw new DriverError('NOT_FOUND', '未找到可下载的迅雷云盘文件直链', { retryable: false });
    }

    const validated = validateHttpsDownloadUrl(rawUrl, {
      panLabel: this.name,
      allowedHostSuffixes: ALLOWED_XUNLEI_DL_HOST_SUFFIXES
    });

    const mirrorUrls: string[] = [];
    if (Array.isArray(record.mirrors)) {
      for (const candidate of record.mirrors) {
        const rawMirror =
          typeof candidate === 'string'
            ? candidate
            : isPlainRecord(candidate) && typeof candidate.url === 'string'
              ? candidate.url
              : null;
        if (!rawMirror) continue;
        try {
          const validMirror = validateHttpsDownloadUrl(rawMirror, {
            panLabel: this.name,
            allowedHostSuffixes: ALLOWED_XUNLEI_DL_HOST_SUFFIXES
          });
          if (validMirror.url !== validated.url && !mirrorUrls.includes(validMirror.url)) {
            mirrorUrls.push(validMirror.url);
          }
        } catch {
          // Drop untrusted or malformed mirror candidates silently.
        }
      }
    }

    const parsedSize = parseNonNegativeInt(record.size);
    const sizeBytes =
      parsedSize > 0 ? parsedSize : entry.sizeBytes > 0 ? entry.sizeBytes : undefined;
    const filename = entry.name.trim() || 'download';

    // Never forward Authorization, X-Captcha-Token, or X-Device-Id to download CDNs.
    return {
      url: validated.url,
      filename,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      headers: {},
      ...(mirrorUrls.length > 0 ? { mirrorUrls } : {}),
      sourceRef: { panId: 'xunlei', fileId: entry.id, scope: 'drive' },
      panId: 'xunlei'
    };
  }

  async logout(): Promise<boolean> {
    await this.clearCredentials?.();
    return true;
  }

  private async refreshCaptchaToken(creds: XunleiCredentials): Promise<XunleiCredentials> {
    const deviceId = isValidToken(creds.deviceId) ? creds.deviceId.trim() : '';
    const clientId = isValidToken(creds.clientId) ? creds.clientId.trim() : '';
    if (!deviceId || !clientId) {
      throw new DriverError('AUTH_REQUIRED', XUNLEI_AUTH_EXPIRED_MESSAGE, { retryable: false });
    }

    if (this.captchaRefreshInFlight) {
      return this.captchaRefreshInFlight;
    }

    const task = (async (): Promise<XunleiCredentials> => {
      const now = Date.now();
      const timestamp = String(now);
      const captchaSign = computeXunleiCaptchaSign(
        clientId,
        XUNLEI_CLIENT_VERSION,
        XUNLEI_PACKAGE_NAME,
        deviceId,
        timestamp,
        XUNLEI_CAPTCHA_SALTS
      );

      const { response, body } = await this.fetchRawJson(XUNLEI_CAPTCHA_INIT_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({
          client_id: clientId,
          action: 'get:/drive/v1/about',
          device_id: deviceId,
          meta: {
            username: '',
            phone_number: '',
            email: '',
            package_name: XUNLEI_PACKAGE_NAME,
            client_version: XUNLEI_CLIENT_VERSION,
            captcha_sign: captchaSign,
            timestamp,
            user_id: typeof creds.userId === 'string' ? creds.userId.trim() : ''
          }
        })
      });

      if (body && typeof body.url === 'string' && body.url.trim().length > 0) {
        throw new DriverError('AUTH_REQUIRED', XUNLEI_AUTH_EXPIRED_MESSAGE, { retryable: false });
      }
      if (!response.ok || !body || !isValidToken(body.captcha_token)) {
        throw new DriverError('AUTH_REQUIRED', XUNLEI_AUTH_EXPIRED_MESSAGE, { retryable: false });
      }

      const expiresIn =
        typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) && body.expires_in > 0
          ? Math.floor(body.expires_in * 1000)
          : undefined;
      const latest = this.getCredentials() ?? creds;
      const updated: XunleiCredentials = {
        ...latest,
        captchaToken: body.captcha_token.trim(),
        ...(expiresIn !== undefined ? { captchaExpiresAt: now + expiresIn } : {})
      };
      await this.saveCredentials?.(updated);
      return updated;
    })();

    this.captchaRefreshInFlight = task;
    try {
      return await task;
    } finally {
      if (this.captchaRefreshInFlight === task) {
        this.captchaRefreshInFlight = null;
      }
    }
  }

  private async fetchAuthedGet(
    url: string,
    allowCaptchaRetry = true,
    overrideCreds?: XunleiCredentials
  ): Promise<Record<string, unknown>> {
    const baseCreds = overrideCreds ?? this.requireCredentials();
    if (!isValidToken(baseCreds.accessToken)) {
      throw new DriverError('AUTH_REQUIRED', '迅雷云盘未登录，请先登录', { retryable: false });
    }
    const tokenType =
      typeof baseCreds.tokenType === 'string' &&
      baseCreds.tokenType.trim() &&
      !CONTROL_CHARS_RE.test(baseCreds.tokenType)
        ? baseCreds.tokenType.trim()
        : 'Bearer';
    const headers: Record<string, string> = {
      Authorization: `${tokenType} ${baseCreds.accessToken.trim()}`,
      Accept: 'application/json'
    };
    if (isValidToken(baseCreds.captchaToken)) {
      headers['X-Captcha-Token'] = baseCreds.captchaToken.trim();
    }
    if (isValidToken(baseCreds.deviceId)) {
      headers['X-Device-Id'] = baseCreds.deviceId.trim();
    }

    const { response, body } = await this.fetchRawJson(url, {
      method: 'GET',
      headers
    });

    const errorCode = parseErrorCode(body?.error_code);
    if (errorCode === 9) {
      if (allowCaptchaRetry && isValidToken(baseCreds.deviceId)) {
        const refreshed = await this.refreshCaptchaToken(baseCreds);
        return this.fetchAuthedGet(url, false, refreshed);
      }
      throw new DriverError('AUTH_REQUIRED', XUNLEI_AUTH_EXPIRED_MESSAGE, { retryable: false });
    }

    if (
      response.status === 401 ||
      errorCode === 401 ||
      errorCode === 16 ||
      body?.error === 'unauthenticated'
    ) {
      throw new DriverError('AUTH_REQUIRED', XUNLEI_AUTH_EXPIRED_MESSAGE, { retryable: false });
    }
    if (response.status === 403) {
      throw new DriverError('FORBIDDEN', '无权限访问该迅雷云盘资源', { retryable: false });
    }
    if (response.status === 404) {
      throw new DriverError('NOT_FOUND', '未找到目标迅雷云盘文件或目录', { retryable: false });
    }
    if (response.status === 429) {
      throw new DriverError('RATE_LIMITED', '请求过于频繁，请稍后重试', { retryable: true });
    }
    if (!response.ok) {
      throw new DriverError('UPSTREAM', '迅雷云盘服务暂时不可用，请稍后重试', { retryable: true });
    }
    if (!body) {
      throw new DriverError('INVALID_RESPONSE', '迅雷云盘返回数据异常', { retryable: true });
    }
    if (errorCode !== null && errorCode !== 0) {
      throw new DriverError('UPSTREAM', '迅雷云盘服务暂时不可用，请稍后重试', { retryable: true });
    }
    return body;
  }

  private async fetchRawJson(
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string }
  ): Promise<{ response: DriverFetchResponse; body: Record<string, unknown> | null }> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new DriverError('NETWORK', '迅雷云盘请求超时，请稍后重试', { retryable: true }));
        controller.abort();
      }, this.timeoutMs);
    });

    const work = async () => {
      let response: DriverFetchResponse;
      try {
        response = await this.fetchImpl(url, {
          ...init,
          signal: controller.signal
        });
      } catch (err) {
        if (err instanceof DriverError) throw err;
        throw new DriverError('NETWORK', '迅雷云盘网络请求失败，请稍后重试', { retryable: true });
      }

      if (!response || typeof response.ok !== 'boolean' || typeof response.json !== 'function') {
        throw new DriverError('INVALID_RESPONSE', '迅雷云盘返回数据异常', { retryable: true });
      }

      let body: Record<string, unknown> | null = null;
      try {
        const parsed = await response.json();
        if (isPlainRecord(parsed)) {
          body = parsed;
        }
      } catch (err) {
        if (err instanceof DriverError) throw err;
        if (response.ok) {
          throw new DriverError('INVALID_RESPONSE', '迅雷云盘返回数据异常', { retryable: true });
        }
      }

      return { response, body };
    };

    try {
      return await Promise.race([work(), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
