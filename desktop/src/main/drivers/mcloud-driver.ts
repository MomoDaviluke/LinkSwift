import { createHash, randomBytes } from 'node:crypto';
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

const MCLOUD_ORIGIN = 'https://yun.139.com/';
const MCLOUD_LIST_URL = 'https://personal-kd-njs.yun.139.com/hcy/file/list';
const MCLOUD_DOWNLOAD_URL = 'https://personal-kd-njs.yun.139.com/hcy/file/getDownloadUrl';

const ALLOWED_MCLOUD_DL_HOST_SUFFIXES = [
  '.139.com',
  '.mcloud.139.com',
  '.cmcc.cn',
  '.chinamobile.com',
  '.aliyuncs.com'
] as const;

const KEY_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;
const MAX_ID_LENGTH = 256;
const MAX_AUTH_LENGTH = 4096;

export interface McloudDriverOptions {
  getCookieHeader: (url: string) => Promise<string>;
  hasAuthCookies?: () => Promise<boolean>;
  clearAuthCookies?: () => Promise<void>;
  fetchImpl: DriverFetch;
  timeoutMs?: number;
}

export interface McloudSignResult {
  time: string;
  key: string;
  sign: string;
  headerValue: string;
}

function md5Hex(input: string): string {
  return createHash('md5').update(input, 'utf8').digest('hex');
}

function generateAlphanumericKey(length: number): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += KEY_ALPHABET[bytes[i] % KEY_ALPHABET.length];
  }
  return out;
}

function formatUtc8Timestamp(now: Date): string {
  const shifted = new Date(now.getTime() + 8 * 3600 * 1000);
  return shifted.toISOString().slice(0, 19).replace('T', ' ');
}

export function computeMcloudSign(
  body: unknown,
  now?: Date,
  keyOverride?: string
): McloudSignResult {
  const time = formatUtc8Timestamp(now ?? new Date());
  const key = keyOverride !== undefined ? keyOverride : generateAlphanumericKey(16);
  const serialized = JSON.stringify(body).replace(/\s*/g, '');
  const sorted = encodeURIComponent(serialized).split('').sort().join('');
  const bodyDigest = md5Hex(Buffer.from(sorted, 'utf8').toString('base64'));
  const metaDigest = md5Hex(`${time}:${key}`);
  const sign = md5Hex(bodyDigest + metaDigest).toUpperCase();
  return {
    time,
    key,
    sign,
    headerValue: `${time},${key},${sign}`
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractCookieValue(cookieHeader: string, targetName: string): string | null {
  if (!cookieHeader) return null;
  const targetLower = targetName.toLowerCase();
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const name = part.slice(0, eqIndex).trim().toLowerCase();
    if (name === targetLower) {
      const val = part.slice(eqIndex + 1).trim();
      return val.length > 0 ? val : null;
    }
  }
  return null;
}

function isValidDirId(dirId: string): boolean {
  if (dirId === '/') return true;
  if (!dirId || dirId.length > MAX_ID_LENGTH) return false;
  if (CONTROL_CHARS_RE.test(dirId) || dirId.includes('\\')) return false;
  const segments = dirId.split('/');
  return segments.every((seg) => seg !== '..');
}

function isValidFileId(fileId: string): boolean {
  if (!fileId || fileId.length > MAX_ID_LENGTH) return false;
  if (CONTROL_CHARS_RE.test(fileId) || fileId.includes('\\') || fileId.includes('/')) {
    return false;
  }
  return fileId !== '.' && fileId !== '..';
}

function parseTimestamp(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.floor(raw * 1000) : Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim());
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  return 0;
}

export class McloudDriver implements PanDriver {
  readonly id = 'mcloud';
  readonly panId = 'mcloud' as const;
  readonly name = '移动云盘';
  readonly capabilities: DriverCapabilities = {
    browse: true,
    search: true,
    directDownload: true,
    shareResolve: false,
    authKind: 'cookie'
  };

  private readonly getCookieHeader: (url: string) => Promise<string>;
  private readonly hasAuthCookies?: () => Promise<boolean>;
  private readonly clearAuthCookies?: () => Promise<void>;
  private readonly fetchImpl: DriverFetch;
  private readonly timeoutMs: number;

  constructor(options: McloudDriverOptions) {
    this.getCookieHeader = options.getCookieHeader;
    this.hasAuthCookies = options.hasAuthCookies;
    this.clearAuthCookies = options.clearAuthCookies;
    this.fetchImpl = options.fetchImpl;
    this.timeoutMs =
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS;
  }

  private async resolveAuthorizationHeader(): Promise<string> {
    if (this.hasAuthCookies) {
      const present = await this.hasAuthCookies();
      if (!present) {
        throw new DriverError('AUTH_REQUIRED', '移动云盘未登录，请先登录', { retryable: false });
      }
    }
    const cookieHeader = await this.getCookieHeader(MCLOUD_ORIGIN);
    const token = extractCookieValue(cookieHeader, 'authorization');
    if (
      !token ||
      token.length > MAX_AUTH_LENGTH ||
      CONTROL_CHARS_RE.test(token)
    ) {
      throw new DriverError('AUTH_REQUIRED', '移动云盘未登录，请先登录', { retryable: false });
    }
    return token;
  }

  async getAuthStatus(): Promise<DriverAuthStatus> {
    let authenticated = false;
    try {
      if (this.hasAuthCookies && !(await this.hasAuthCookies())) {
        authenticated = false;
      } else {
        const cookieHeader = await this.getCookieHeader(MCLOUD_ORIGIN);
        const token = extractCookieValue(cookieHeader, 'authorization');
        authenticated = Boolean(
          token && token.length <= MAX_AUTH_LENGTH && !CONTROL_CHARS_RE.test(token)
        );
      }
    } catch {
      authenticated = false;
    }
    return {
      authenticated,
      mode: 'native',
      detail: authenticated ? '已登录移动云盘' : '移动云盘未登录，请先登录'
    };
  }

  async listDir(options?: NativeListDirOptions): Promise<NativeListDirResult> {
    const dirId = options?.dirId?.trim() || '/';
    if (!isValidDirId(dirId)) {
      throw new DriverError('INVALID_PATH', '移动云盘目录标识不合法', { retryable: false });
    }
    const normalizedPath = normalizeDrivePath(options?.path, this.name);

    const pageSize =
      typeof options?.pageSize === 'number' &&
      Number.isFinite(options.pageSize) &&
      options.pageSize >= 1
        ? Math.min(MAX_PAGE_SIZE, Math.floor(options.pageSize))
        : DEFAULT_PAGE_SIZE;
    const orderBy =
      options?.orderBy === 'size'
        ? 'size'
        : options?.orderBy === 'time'
          ? 'updated_at'
          : 'name';
    const orderDirection = options?.orderDir === 'desc' ? 'DESC' : 'ASC';
    const query = typeof options?.query === 'string' ? options.query.trim() : '';

    const payload: Record<string, unknown> = {
      parentFileId: dirId,
      pageInfo: {
        pageSize,
        pageCursor: typeof options?.cursor === 'string' ? options.cursor.trim() : ''
      },
      orderBy,
      orderDirection,
      imageThumbnailStyleList: [],
      ...(query ? { keyword: query } : {})
    };

    const record = await this.fetchSignedPost(MCLOUD_LIST_URL, payload);
    const data = isPlainRecord(record.data) ? record.data : {};
    const rawItems = Array.isArray(data.items) ? data.items : [];
    const basePath = dirId === '/' ? '/' : normalizedPath;

    const items: NativeFileEntry[] = [];
    for (const raw of rawItems) {
      if (!isPlainRecord(raw)) continue;
      const rawId = raw.fileId ?? raw.contentId ?? raw.contentID;
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      const rawName = raw.name ?? raw.contentName;
      const name = typeof rawName === 'string' ? rawName : '';
      if (!id || !name) continue;

      const isDir = raw.type === 'folder';
      const rawSize = raw.size ?? raw.contentSize;
      const sizeBytes =
        typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0
          ? Math.floor(rawSize)
          : 0;
      const updatedAt = parseTimestamp(
        raw.updatedAt ?? raw.updateTime ?? raw.lastUpdateTime
      );
      const parentId = typeof raw.parentFileId === 'string' ? raw.parentFileId : dirId;
      const entryPath = basePath === '/' ? `/${name}` : `${basePath}/${name}`;

      items.push({
        id,
        name,
        path: entryPath,
        isDir,
        sizeBytes: isDir ? 0 : sizeBytes,
        updatedAt,
        parentId,
        panId: 'mcloud',
        driverId: this.id
      });
    }

    items.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return 0;
    });

    const nextCursor =
      typeof data.nextPageCursor === 'string' ? data.nextPageCursor.trim() : '';
    const hasMore = nextCursor.length > 0;

    const breadcrumbs: NativeBreadcrumb[] = [{ label: '全部文件', path: '/', dirId: '/' }];
    if (dirId !== '/') {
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
      ...(hasMore ? { nextCursor } : {})
    };
  }

  async getDownloadLink(entry: NativeFileEntry): Promise<ResolvedDownloadLink> {
    if (entry.isDir) {
      throw new DriverError('UNSUPPORTED', '不支持直接下载文件夹，请进入文件夹选择文件', {
        retryable: false
      });
    }
    if (!isValidFileId(entry.id)) {
      throw new DriverError('INVALID_PATH', '移动云盘文件标识不合法', { retryable: false });
    }

    const record = await this.fetchSignedPost(MCLOUD_DOWNLOAD_URL, {
      fileId: entry.id
    });

    const data = isPlainRecord(record.data) ? record.data : {};
    const rawUrl =
      typeof data.url === 'string' && data.url.trim()
        ? data.url.trim()
        : typeof data.cdnUrl === 'string' && data.cdnUrl.trim()
          ? data.cdnUrl.trim()
          : '';
    if (!rawUrl) {
      throw new DriverError('NOT_FOUND', '未找到可下载的移动云盘文件直链', { retryable: false });
    }

    const validated = validateHttpsDownloadUrl(rawUrl, {
      panLabel: this.name,
      allowedHostSuffixes: ALLOWED_MCLOUD_DL_HOST_SUFFIXES
    });

    const sizeBytes = entry.sizeBytes > 0 ? Math.floor(entry.sizeBytes) : undefined;
    const filename = entry.name.trim() || 'download';

    return {
      url: validated.url,
      filename,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      // Never forward Authorization or Cookie headers to CDN download URLs.
      headers: {},
      sourceRef: { panId: 'mcloud', fileId: entry.id, scope: 'drive' },
      panId: 'mcloud'
    };
  }

  async logout(): Promise<boolean> {
    if (!this.clearAuthCookies) return false;
    await this.clearAuthCookies();
    return true;
  }

  private async fetchSignedPost(
    url: string,
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const authToken = await this.resolveAuthorizationHeader();
    const { headerValue } = computeMcloudSign(payload);

    const { response, body } = await this.fetchRawJson(url, {
      method: 'POST',
      headers: {
        Authorization: authToken,
        'Mcloud-Sign': headerValue,
        Caller: 'web',
        'CMS-DEVICE': 'default',
        'Mcloud-Channel': '1000101',
        'Mcloud-Client': '10701',
        'Mcloud-Version': '7.14.0',
        'Content-Type': 'application/json;charset=UTF-8',
        Accept: 'application/json, text/plain, */*'
      },
      body: JSON.stringify(payload)
    });

    if (response.status === 401 || body?.code === 401 || body?.code === '401') {
      throw new DriverError('AUTH_REQUIRED', '移动云盘登录已过期，请重新登录', {
        retryable: false
      });
    }
    if (response.status === 403) {
      throw new DriverError('FORBIDDEN', '无权限访问该移动云盘资源', { retryable: false });
    }
    if (response.status === 429) {
      throw new DriverError('RATE_LIMITED', '请求过于频繁，请稍后重试', { retryable: true });
    }
    if (response.status === 404) {
      throw new DriverError('NOT_FOUND', '未找到目标移动云盘文件或目录', { retryable: false });
    }
    if (!response.ok) {
      throw new DriverError('UPSTREAM', '移动云盘服务暂时不可用，请稍后重试', {
        retryable: true
      });
    }
    if (!body) {
      throw new DriverError('INVALID_RESPONSE', '移动云盘返回数据异常', { retryable: true });
    }
    if (body.success === false) {
      throw new DriverError('UPSTREAM', '移动云盘服务暂时不可用，请稍后重试', {
        retryable: true
      });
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
        reject(new DriverError('NETWORK', '移动云盘请求超时，请稍后重试', { retryable: true }));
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
        throw new DriverError('NETWORK', '移动云盘网络请求失败，请稍后重试', {
          retryable: true
        });
      }

      if (!response || typeof response.ok !== 'boolean' || typeof response.json !== 'function') {
        throw new DriverError('INVALID_RESPONSE', '移动云盘返回数据异常', { retryable: true });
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
          throw new DriverError('INVALID_RESPONSE', '移动云盘返回数据异常', { retryable: true });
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
