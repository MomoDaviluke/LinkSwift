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

const PAN123_LIST_URL = 'https://www.123pan.com/b/api/file/list/new';
const PAN123_DOWNLOAD_INFO_URL = 'https://api.123pan.cn/api/v2/file/download_info';
const PAN123_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const PAN123_APP_VERSION = '323';

const ALLOWED_PAN123_DL_HOST_SUFFIXES = [
  '.123pan.com',
  '.123pan.cn',
  '.123684.com',
  '.123865.com',
  '.123952.com',
  '.123912.com',
  '.123pan.vip',
  '.cjjd19.com',
  '.aliyuncs.com',
  '.myqcloud.com',
  '.b-cdn.net'
] as const;

const DIR_ID_RE = /^\d{1,32}$/;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;
const MAX_TOKEN_LENGTH = 4096;
const MAX_CACHE_ENTRIES = 2000;

export interface Pan123Credentials {
  authorToken: string;
  loginUuid?: string;
}

export interface Pan123DriverOptions {
  getCredentials: () => Pan123Credentials | null;
  clearCredentials?: () => Promise<void>;
  fetchImpl: DriverFetch;
  timeoutMs?: number;
}

interface Pan123CachedMeta {
  etag: string;
  s3KeyFlag: string;
  type: number;
  size: number;
  fileName: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidToken(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_TOKEN_LENGTH && !CONTROL_CHARS_RE.test(trimmed);
}

function sanitizeHeaderValue(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return '';
  return trimmed;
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

function decodeBase64ParamsUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const params = parsed.searchParams.get('params');
    if (!params) return rawUrl;
    const normalized = params.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const decoded = Buffer.from(padded, 'base64').toString('utf8').trim();
    if (!decoded || CONTROL_CHARS_RE.test(decoded)) return rawUrl;
    const decodedUrl = new URL(decoded);
    if (decodedUrl.protocol === 'https:') {
      return decodedUrl.toString();
    }
  } catch {
    // Keep original URL when params is absent or cannot be decoded to an HTTPS URL.
  }
  return rawUrl;
}

function extractRawDownloadUrl(data: Record<string, unknown>): string | null {
  const directCandidate = data.DownloadUrl ?? data.downloadUrl ?? data.DownloadURL;
  if (typeof directCandidate === 'string' && directCandidate.trim()) {
    return decodeBase64ParamsUrl(directCandidate.trim());
  }

  const dispatchList = Array.isArray(data.dispatchList) ? data.dispatchList : [];
  const downloadPath = typeof data.downloadPath === 'string' ? data.downloadPath.trim() : '';
  if (dispatchList.length > 0 && downloadPath) {
    const first = dispatchList[0];
    const prefix =
      isPlainRecord(first) && typeof first.prefix === 'string' ? first.prefix.trim() : '';
    const combined = `${prefix}${downloadPath}`;
    if (combined) {
      return decodeBase64ParamsUrl(combined);
    }
  }

  return null;
}

function toNumericCode(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

export class Pan123Driver implements PanDriver {
  readonly id = 'pan123';
  readonly panId = 'pan123' as const;
  readonly name = '123 云盘';
  readonly capabilities: DriverCapabilities = {
    browse: true,
    search: true,
    directDownload: true,
    shareResolve: false,
    authKind: 'token'
  };

  private readonly getCredentials: () => Pan123Credentials | null;
  private readonly clearCredentials?: () => Promise<void>;
  private readonly fetchImpl: DriverFetch;
  private readonly timeoutMs: number;
  private readonly metaCache = new Map<string, Pan123CachedMeta>();

  constructor(options: Pan123DriverOptions) {
    this.getCredentials = options.getCredentials;
    this.clearCredentials = options.clearCredentials;
    this.fetchImpl = options.fetchImpl;
    this.timeoutMs =
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS;
  }

  private requireCredentials(): { authorToken: string; loginUuid: string } {
    const creds = this.getCredentials();
    if (!creds || !isValidToken(creds.authorToken)) {
      throw new DriverError('AUTH_REQUIRED', '123 云盘未登录，请先登录', { retryable: false });
    }
    return {
      authorToken: creds.authorToken.trim(),
      loginUuid: sanitizeHeaderValue(creds.loginUuid)
    };
  }

  private setCachedMeta(id: string, meta: Pan123CachedMeta): void {
    if (this.metaCache.has(id)) {
      this.metaCache.delete(id);
    } else if (this.metaCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.metaCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.metaCache.delete(oldestKey);
      }
    }
    this.metaCache.set(id, meta);
  }

  private getCachedMeta(id: string): Pan123CachedMeta | undefined {
    const cached = this.metaCache.get(id);
    if (!cached) return undefined;
    // Refresh recency for LRU eviction.
    this.metaCache.delete(id);
    this.metaCache.set(id, cached);
    return cached;
  }

  private buildHeaders(creds: { authorToken: string; loginUuid: string }, isJson = false): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${creds.authorToken}`,
      Platform: 'web',
      'App-Version': PAN123_APP_VERSION,
      LoginUuid: creds.loginUuid,
      'User-Agent': PAN123_USER_AGENT,
      Accept: 'application/json'
    };
    if (isJson) {
      headers['Content-Type'] = 'application/json; charset=UTF-8';
    }
    return headers;
  }

  async getAuthStatus(): Promise<DriverAuthStatus> {
    const creds = this.getCredentials();
    const authenticated = Boolean(creds && isValidToken(creds.authorToken));
    return {
      authenticated,
      mode: 'native',
      detail: authenticated ? '已登录 123 云盘' : '123 云盘未登录，请先登录'
    };
  }

  async listDir(options?: NativeListDirOptions): Promise<NativeListDirResult> {
    const dirId = options?.dirId?.trim() || '0';
    if (!DIR_ID_RE.test(dirId)) {
      throw new DriverError('INVALID_PATH', '123 云盘目录标识不合法', { retryable: false });
    }
    const normalizedPath = normalizeDrivePath(options?.path, this.name);
    const creds = this.requireCredentials();

    const page =
      typeof options?.page === 'number' && Number.isFinite(options.page) && options.page >= 1
        ? Math.floor(options.page)
        : 1;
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
          ? 'update_time'
          : 'file_name';
    const orderDirection = options?.orderDir === 'desc' ? 'desc' : 'asc';
    const query = typeof options?.query === 'string' ? options.query.trim() : '';

    const params = new URLSearchParams({
      driveId: '0',
      limit: String(pageSize),
      next: (typeof options?.cursor === 'string' && options.cursor.trim()) || '0',
      orderBy,
      orderDirection,
      parentFileId: dirId,
      trashed: 'false',
      SearchData: query,
      Page: String(page),
      OnlyLookAbnormalFile: '0'
    });

    const record = await this.fetchAuthedJson(`${PAN123_LIST_URL}?${params.toString()}`, {
      method: 'GET',
      headers: this.buildHeaders(creds)
    });

    const data = isPlainRecord(record.data) ? record.data : {};
    const rawList = Array.isArray(data.InfoList)
      ? data.InfoList
      : Array.isArray(data.infoList)
        ? data.infoList
        : [];
    const basePath = dirId === '0' ? '/' : normalizedPath;

    const items: NativeFileEntry[] = [];
    for (const raw of rawList) {
      if (!isPlainRecord(raw)) continue;
      const rawId = raw.FileId ?? raw.fileId;
      const id =
        typeof rawId === 'number' && Number.isFinite(rawId)
          ? String(rawId)
          : typeof rawId === 'string'
            ? rawId.trim()
            : '';
      const rawName = raw.FileName ?? raw.fileName;
      const name = typeof rawName === 'string' ? rawName : '';
      if (!id || !DIR_ID_RE.test(id) || !name) continue;

      const rawType = raw.Type ?? raw.type;
      const typeNum = typeof rawType === 'number' ? rawType : Number(rawType);
      const isDir = typeNum === 1;
      const rawSize = raw.Size ?? raw.size;
      const sizeBytes =
        typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0
          ? Math.floor(rawSize)
          : 0;
      const updatedAt = parseTimestamp(
        raw.UpdateAt ?? raw.updateAt ?? raw.CreateAt ?? raw.createAt
      );
      const rawParentId = raw.ParentFileId ?? raw.parentFileId;
      const parentId =
        typeof rawParentId === 'number' && Number.isFinite(rawParentId)
          ? String(rawParentId)
          : typeof rawParentId === 'string' && rawParentId.trim()
            ? rawParentId.trim()
            : dirId;
      const etag = typeof (raw.Etag ?? raw.etag) === 'string' ? String(raw.Etag ?? raw.etag) : '';
      const s3KeyFlag =
        typeof (raw.S3KeyFlag ?? raw.s3KeyFlag ?? raw.s3keyFlag) === 'string'
          ? String(raw.S3KeyFlag ?? raw.s3KeyFlag ?? raw.s3keyFlag)
          : '';

      this.setCachedMeta(id, {
        etag,
        s3KeyFlag,
        type: Number.isFinite(typeNum) ? typeNum : isDir ? 1 : 0,
        size: sizeBytes,
        fileName: name
      });

      const entryPath = basePath === '/' ? `/${name}` : `${basePath}/${name}`;
      items.push({
        id,
        name,
        path: entryPath,
        isDir,
        sizeBytes: isDir ? 0 : sizeBytes,
        updatedAt,
        parentId,
        panId: 'pan123',
        driverId: this.id
      });
    }

    items.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return 0;
    });

    const nextVal = data.Next ?? data.next;
    const hasExplicitNext = nextVal !== undefined && nextVal !== null;
    const nextStr = hasExplicitNext ? String(nextVal).trim() : '';
    const hasNext = hasExplicitNext && nextStr !== '' && nextStr !== '-1' && nextStr !== '0';
    const hasMore = hasExplicitNext ? hasNext : rawList.length >= pageSize;

    const breadcrumbs: NativeBreadcrumb[] = [{ label: '全部文件', path: '/', dirId: '0' }];
    if (dirId !== '0') {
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
      ...(hasMore ? { nextPage: page + 1 } : {}),
      ...(hasNext ? { nextCursor: nextStr } : {})
    };
  }

  async getDownloadLink(entry: NativeFileEntry): Promise<ResolvedDownloadLink> {
    if (entry.isDir) {
      throw new DriverError('UNSUPPORTED', '不支持直接下载文件夹，请进入文件夹选择文件', {
        retryable: false
      });
    }
    if (!DIR_ID_RE.test(entry.id)) {
      throw new DriverError('INVALID_PATH', '123 云盘文件标识不合法', { retryable: false });
    }

    const creds = this.requireCredentials();
    const cached = this.getCachedMeta(entry.id);
    const meta: Pan123CachedMeta = cached ?? {
      etag: '',
      s3KeyFlag: '',
      type: 0,
      size: entry.sizeBytes > 0 ? Math.floor(entry.sizeBytes) : 0,
      fileName: entry.name
    };

    const numericId = Number(entry.id);
    const payload = {
      driveId: 0,
      etag: meta.etag,
      fileId: Number.isSafeInteger(numericId) ? numericId : entry.id,
      s3keyFlag: meta.s3KeyFlag,
      type: meta.type,
      fileName: meta.fileName,
      size: meta.size
    };

    const record = await this.fetchAuthedJson(PAN123_DOWNLOAD_INFO_URL, {
      method: 'POST',
      headers: this.buildHeaders(creds, true),
      body: JSON.stringify(payload)
    });

    const data = isPlainRecord(record.data) ? record.data : {};
    const rawUrl = extractRawDownloadUrl(data);
    if (!rawUrl) {
      throw new DriverError('NOT_FOUND', '未找到可下载的 123 云盘文件直链', { retryable: false });
    }

    const validated = validateHttpsDownloadUrl(rawUrl, {
      panLabel: this.name,
      allowedHostSuffixes: ALLOWED_PAN123_DL_HOST_SUFFIXES
    });

    const sizeBytes =
      meta.size > 0
        ? meta.size
        : entry.sizeBytes > 0
          ? Math.floor(entry.sizeBytes)
          : undefined;
    const filename = entry.name.trim() || meta.fileName || 'download';

    return {
      url: validated.url,
      filename,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      // Never forward Authorization or LoginUuid headers to CDN download URLs.
      headers: {},
      sourceRef: { panId: 'pan123', fileId: entry.id, scope: 'drive' },
      panId: 'pan123'
    };
  }

  async logout(): Promise<boolean> {
    this.metaCache.clear();
    if (!this.clearCredentials) return false;
    await this.clearCredentials();
    return true;
  }

  private async fetchAuthedJson(
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string }
  ): Promise<Record<string, unknown>> {
    const { response, body } = await this.fetchRawJson(url, init);
    const code = toNumericCode(body?.code);

    if (response.status === 401 || code === 401 || code === 5112) {
      throw new DriverError('AUTH_REQUIRED', '123 云盘登录已过期，请重新登录', {
        retryable: false
      });
    }
    if (code === 5113) {
      throw new DriverError('RATE_LIMITED', '123 云盘本月免费流量已用尽', {
        retryable: false
      });
    }
    if (response.status === 403) {
      throw new DriverError('FORBIDDEN', '无权限访问该 123 云盘资源', { retryable: false });
    }
    if (response.status === 429) {
      throw new DriverError('RATE_LIMITED', '请求过于频繁，请稍后重试', { retryable: true });
    }
    if (response.status === 404) {
      throw new DriverError('NOT_FOUND', '未找到目标 123 云盘文件或目录', { retryable: false });
    }
    if (!response.ok) {
      throw new DriverError('UPSTREAM', '123 云盘服务暂时不可用，请稍后重试', {
        retryable: true
      });
    }
    if (!body) {
      throw new DriverError('INVALID_RESPONSE', '123 云盘返回数据异常', { retryable: true });
    }
    if (code !== null && code !== 0) {
      throw new DriverError('UPSTREAM', '123 云盘服务暂时不可用，请稍后重试', {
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
        reject(new DriverError('NETWORK', '123 云盘请求超时，请稍后重试', { retryable: true }));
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
        throw new DriverError('NETWORK', '123 云盘网络请求失败，请稍后重试', {
          retryable: true
        });
      }

      if (!response || typeof response.ok !== 'boolean' || typeof response.json !== 'function') {
        throw new DriverError('INVALID_RESPONSE', '123 云盘返回数据异常', { retryable: true });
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
          throw new DriverError('INVALID_RESPONSE', '123 云盘返回数据异常', { retryable: true });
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
