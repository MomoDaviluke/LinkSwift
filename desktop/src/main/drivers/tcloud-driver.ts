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
  type DriverFetchResponse,
  type PanDriver,
  type ResolvedDownloadLink
} from './types';
import {
  CONTROL_CHARS_RE,
  hostMatchesSuffixes,
  normalizeDrivePath,
  validateHttpsDownloadUrl
} from './url-guard';

const TCLOUD_ORIGIN = 'https://api.cloud.189.cn/';
const TCLOUD_SSO_URL = 'https://api.cloud.189.cn/open/oauth2/ssoH5.action';
const TCLOUD_LIST_URL = 'https://api.cloud.189.cn/open/file/listFiles.action';
const TCLOUD_SEARCH_URL = 'https://api.cloud.189.cn/open/file/searchFiles.action';
const TCLOUD_DOWNLOAD_URL = 'https://api.cloud.189.cn/open/file/getFileDownloadUrl.action';

const ALLOWED_TCLOUD_DL_HOST_SUFFIXES = [
  '.189.cn',
  '.ctyunxs.cn',
  '.ctyun.cn',
  '.chinatelecom.cn',
  '.aliyuncs.com'
] as const;

const ALLOWED_TCLOUD_SSO_HOST_SUFFIXES = ['.189.cn'] as const;
const MAX_SSO_REDIRECT_HOPS = 5;
const DIR_ID_RE = /^-?\d{1,32}$/;
const ACCESS_TOKEN_VALUE_RE = /^[A-Za-z0-9_-]{1,512}$/;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;

export interface TcloudFetchResponse extends DriverFetchResponse {
  url?: string;
  headers?: {
    get(name: string): string | null;
  };
}

export type TcloudFetch = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    redirect?: 'follow' | 'manual' | 'error';
  }
) => Promise<TcloudFetchResponse>;

export interface TcloudDriverOptions {
  getCookieHeader: (url: string) => Promise<string>;
  hasAuthCookies: () => Promise<boolean>;
  clearAuthCookies?: () => Promise<void>;
  getCachedToken?: () => string | null;
  saveCachedToken?: (token: string) => Promise<void>;
  clearCachedToken?: () => Promise<void>;
  fetchImpl: TcloudFetch;
  timeoutMs?: number;
}

export function computeTcloudSignature(params: Record<string, string>): string {
  const canonical = Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('&');
  return createHash('md5').update(canonical, 'utf8').digest('hex');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidAccessToken(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return ACCESS_TOKEN_VALUE_RE.test(trimmed) && !CONTROL_CHARS_RE.test(trimmed);
}

function parseTimestamp(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.floor(raw * 1000) : Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const normalized = raw.trim().replace(' ', 'T');
    const ms = Date.parse(normalized);
    if (Number.isFinite(ms) && ms > 0) return ms;
    const fallback = Date.parse(raw.trim());
    return Number.isFinite(fallback) && fallback > 0 ? fallback : 0;
  }
  return 0;
}

function isInvalidSessionResponse(status: number, body: Record<string, unknown> | null): boolean {
  if (status === 401) return true;
  if (!body) return false;
  return (
    body.errorcode === 'InvalidSessionKey' ||
    body.errorCode === 'InvalidSessionKey' ||
    body.res_code === 'InvalidSessionKey'
  );
}

function extractHeader(
  headers: TcloudFetchResponse['headers'],
  name: string
): string | null {
  if (!headers || typeof headers.get !== 'function') return null;
  return headers.get(name) ?? headers.get(name.toLowerCase()) ?? null;
}

function isTrustedTcloudSsoUrl(parsed: URL): boolean {
  return (
    parsed.protocol === 'https:' &&
    !parsed.username &&
    !parsed.password &&
    hostMatchesSuffixes(parsed.hostname, ALLOWED_TCLOUD_SSO_HOST_SUFFIXES)
  );
}

function extractAccessTokenFromUrl(rawUrl: string, baseUrl?: string): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || CONTROL_CHARS_RE.test(rawUrl)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = baseUrl ? new URL(rawUrl.trim(), baseUrl) : new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (!isTrustedTcloudSsoUrl(parsed)) {
    return null;
  }

  let candidate = parsed.searchParams.get('accessToken');
  if (!candidate && parsed.hash.startsWith('#') && parsed.hash.length > 1) {
    const hashBody = parsed.hash.slice(1);
    const qIdx = hashBody.indexOf('?');
    const hashParams = new URLSearchParams(qIdx !== -1 ? hashBody.slice(qIdx + 1) : hashBody);
    candidate = hashParams.get('accessToken');
  }
  return isValidAccessToken(candidate) ? candidate.trim() : null;
}

export class TcloudDriver implements PanDriver {
  readonly id = 'tcloud';
  readonly panId = 'tcloud' as const;
  readonly name = '天翼云盘';
  readonly capabilities: DriverCapabilities = {
    browse: true,
    search: true,
    directDownload: true,
    shareResolve: false,
    authKind: 'cookie'
  };

  private readonly getCookieHeader: (url: string) => Promise<string>;
  private readonly hasAuthCookies: () => Promise<boolean>;
  private readonly clearAuthCookies?: () => Promise<void>;
  private readonly getCachedToken?: () => string | null;
  private readonly saveCachedToken?: (token: string) => Promise<void>;
  private readonly clearCachedToken?: () => Promise<void>;
  private readonly fetchImpl: TcloudFetch;
  private readonly timeoutMs: number;
  private inMemoryToken: string | null = null;
  private tokenInFlight: Promise<string> | null = null;

  constructor(options: TcloudDriverOptions) {
    this.getCookieHeader = options.getCookieHeader;
    this.hasAuthCookies = options.hasAuthCookies;
    this.clearAuthCookies = options.clearAuthCookies;
    this.getCachedToken = options.getCachedToken;
    this.saveCachedToken = options.saveCachedToken;
    this.clearCachedToken = options.clearCachedToken;
    this.fetchImpl = options.fetchImpl;
    this.timeoutMs =
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS;
  }

  private readCachedToken(): string | null {
    const raw = this.getCachedToken ? this.getCachedToken() : this.inMemoryToken;
    return isValidAccessToken(raw) ? raw.trim() : null;
  }

  private async persistCachedToken(token: string): Promise<void> {
    this.inMemoryToken = token;
    if (this.saveCachedToken) {
      await this.saveCachedToken(token);
    }
  }

  private async dropCachedToken(): Promise<void> {
    this.inMemoryToken = null;
    if (this.clearCachedToken) {
      await this.clearCachedToken();
    }
  }

  async getAuthStatus(): Promise<DriverAuthStatus> {
    const hasToken = this.readCachedToken() !== null;
    const hasCookies = hasToken ? true : await this.hasAuthCookies();
    return {
      authenticated: hasCookies,
      mode: 'native',
      detail: hasCookies ? '已登录天翼云盘' : '天翼云盘未登录，请先登录'
    };
  }

  async listDir(options?: NativeListDirOptions): Promise<NativeListDirResult> {
    const dirId = options?.dirId?.trim() || '-11';
    if (!DIR_ID_RE.test(dirId)) {
      throw new DriverError('INVALID_PATH', '天翼云盘目录标识不合法', { retryable: false });
    }
    const normalizedPath = normalizeDrivePath(options?.path, this.name);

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
    const query = typeof options?.query === 'string' ? options.query.trim() : '';

    let record: Record<string, unknown>;
    if (query) {
      record = await this.fetchSignedJson(TCLOUD_SEARCH_URL, {
        folderId: '-11',
        filename: query,
        pageNum: String(page),
        pageSize: String(pageSize),
        recursive: '1',
        iconOption: '5'
      });
    } else {
      const orderBy =
        options?.orderBy === 'size'
          ? 'filesize'
          : options?.orderBy === 'time'
            ? 'lastOpTime'
            : 'filename';
      const descending = options?.orderDir === 'desc' ? 'true' : 'false';
      record = await this.fetchSignedJson(TCLOUD_LIST_URL, {
        folderId: dirId,
        pageNum: String(page),
        pageSize: String(pageSize),
        orderBy,
        descending,
        mediaType: '0',
        iconOption: '5'
      });
    }

    const fileListAO = isPlainRecord(record.fileListAO) ? record.fileListAO : {};
    const folderList = Array.isArray(fileListAO.folderList) ? fileListAO.folderList : [];
    const fileList = Array.isArray(fileListAO.fileList) ? fileListAO.fileList : [];
    const basePath = dirId === '-11' ? '/' : normalizedPath;

    const items: NativeFileEntry[] = [];
    for (const raw of folderList) {
      if (!isPlainRecord(raw)) continue;
      const rawId = raw.id ?? raw.fileId;
      const id =
        typeof rawId === 'number' && Number.isFinite(rawId)
          ? String(rawId)
          : typeof rawId === 'string'
            ? rawId.trim()
            : '';
      const name = typeof raw.name === 'string' ? raw.name : '';
      if (!id || !DIR_ID_RE.test(id) || !name) continue;
      const rawParentId = raw.parentId;
      const parentId =
        typeof rawParentId === 'number' && Number.isFinite(rawParentId)
          ? String(rawParentId)
          : typeof rawParentId === 'string' && rawParentId.trim()
            ? rawParentId.trim()
            : dirId;
      items.push({
        id,
        name,
        path: basePath === '/' ? `/${name}` : `${basePath}/${name}`,
        isDir: true,
        sizeBytes: 0,
        updatedAt: parseTimestamp(raw.lastOpTime ?? raw.createDate),
        parentId,
        panId: 'tcloud',
        driverId: this.id
      });
    }

    for (const raw of fileList) {
      if (!isPlainRecord(raw)) continue;
      const rawId = raw.id ?? raw.fileId;
      const id =
        typeof rawId === 'number' && Number.isFinite(rawId)
          ? String(rawId)
          : typeof rawId === 'string'
            ? rawId.trim()
            : '';
      const name = typeof raw.name === 'string' ? raw.name : '';
      if (!id || !DIR_ID_RE.test(id) || !name) continue;
      const rawSize = raw.size;
      const sizeBytes =
        typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0
          ? Math.floor(rawSize)
          : 0;
      const rawParentId = raw.parentId;
      const parentId =
        typeof rawParentId === 'number' && Number.isFinite(rawParentId)
          ? String(rawParentId)
          : typeof rawParentId === 'string' && rawParentId.trim()
            ? rawParentId.trim()
            : dirId;
      items.push({
        id,
        name,
        path: basePath === '/' ? `/${name}` : `${basePath}/${name}`,
        isDir: false,
        sizeBytes,
        updatedAt: parseTimestamp(raw.lastOpTime ?? raw.createDate),
        parentId,
        panId: 'tcloud',
        driverId: this.id
      });
    }

    const totalCount =
      typeof fileListAO.count === 'number' && Number.isFinite(fileListAO.count)
        ? fileListAO.count
        : typeof fileListAO.count === 'string' && /^\d+$/.test(fileListAO.count.trim())
          ? Number(fileListAO.count.trim())
          : 0;
    const hasMore = totalCount > 0 && page * pageSize < totalCount;

    const breadcrumbs: NativeBreadcrumb[] = [{ label: '全部文件', path: '/', dirId: '-11' }];
    if (dirId !== '-11') {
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
      ...(hasMore ? { nextPage: page + 1 } : {})
    };
  }

  async getDownloadLink(entry: NativeFileEntry): Promise<ResolvedDownloadLink> {
    if (entry.isDir) {
      throw new DriverError('UNSUPPORTED', '不支持直接下载文件夹，请进入文件夹选择文件', {
        retryable: false
      });
    }
    if (!DIR_ID_RE.test(entry.id)) {
      throw new DriverError('INVALID_PATH', '天翼云盘文件标识不合法', { retryable: false });
    }

    const record = await this.fetchSignedJson(TCLOUD_DOWNLOAD_URL, {
      fileId: entry.id
    });

    const rawUrl = typeof record.fileDownloadUrl === 'string' ? record.fileDownloadUrl.trim() : '';
    if (!rawUrl) {
      throw new DriverError('NOT_FOUND', '未找到可下载的天翼云盘文件直链', { retryable: false });
    }

    const validated = validateHttpsDownloadUrl(rawUrl, {
      panLabel: this.name,
      allowedHostSuffixes: ALLOWED_TCLOUD_DL_HOST_SUFFIXES
    });

    const sizeBytes = entry.sizeBytes > 0 ? Math.floor(entry.sizeBytes) : undefined;
    const filename = entry.name.trim() || 'download';

    return {
      url: validated.url,
      filename,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      // Never forward Accesstoken or Cookie headers to CDN download URLs.
      headers: {},
      sourceRef: { panId: 'tcloud', fileId: entry.id, scope: 'drive' },
      panId: 'tcloud'
    };
  }

  async logout(): Promise<boolean> {
    await this.dropCachedToken();
    if (this.clearAuthCookies) {
      await this.clearAuthCookies();
    }
    return true;
  }

  private async resolveAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh) {
      const cached = this.readCachedToken();
      if (cached) return cached;
    }

    if (this.tokenInFlight) {
      return this.tokenInFlight;
    }

    const task = (async (): Promise<string> => {
      const hasCookies = await this.hasAuthCookies();
      if (!hasCookies) {
        throw new DriverError('AUTH_REQUIRED', '天翼云盘未登录，请先登录', { retryable: false });
      }
      const cookieHeader = (await this.getCookieHeader(TCLOUD_ORIGIN)).trim();
      if (!cookieHeader || CONTROL_CHARS_RE.test(cookieHeader)) {
        throw new DriverError('AUTH_REQUIRED', '天翼云盘未登录，请先登录', { retryable: false });
      }

      const response = await this.executeWithTimeout(async (signal) => {
        let currentUrl = TCLOUD_SSO_URL;
        let lastStatus = 0;
        let extracted: string | null = null;

        for (let hop = 0; hop <= MAX_SSO_REDIRECT_HOPS; hop++) {
          let currentParsed: URL;
          try {
            currentParsed = new URL(currentUrl);
          } catch {
            throw new DriverError('AUTH_REQUIRED', '天翼云盘登录跳转地址异常，请重新登录', {
              retryable: false
            });
          }
          if (!isTrustedTcloudSsoUrl(currentParsed)) {
            throw new DriverError('AUTH_REQUIRED', '天翼云盘登录跳转地址不受信任，请重新登录', {
              retryable: false
            });
          }

          const res = await this.fetchImpl(currentUrl, {
            method: 'GET',
            headers: {
              Cookie: cookieHeader,
              Accept: 'application/json;charset=UTF-8'
            },
            redirect: 'manual',
            signal
          });
          if (!res || typeof res.ok !== 'boolean') {
            throw new DriverError('INVALID_RESPONSE', '天翼云盘返回数据异常', { retryable: true });
          }

          lastStatus = res.status;

          if (typeof res.url === 'string') {
            extracted = extractAccessTokenFromUrl(res.url, currentUrl);
          }
          const location = extractHeader(res.headers, 'Location');
          if (!extracted && location) {
            extracted = extractAccessTokenFromUrl(location, currentUrl);
          }
          if (extracted) {
            break;
          }

          if (res.status >= 300 && res.status < 400 && location) {
            if (hop >= MAX_SSO_REDIRECT_HOPS) {
              break;
            }
            let nextParsed: URL;
            try {
              nextParsed = new URL(location.trim(), currentUrl);
            } catch {
              throw new DriverError('AUTH_REQUIRED', '天翼云盘登录跳转地址异常，请重新登录', {
                retryable: false
              });
            }
            if (!isTrustedTcloudSsoUrl(nextParsed)) {
              throw new DriverError('AUTH_REQUIRED', '天翼云盘登录跳转地址不受信任，请重新登录', {
                retryable: false
              });
            }
            currentUrl = nextParsed.toString();
            continue;
          }

          if (res.status !== 401 && typeof res.json === 'function') {
            try {
              const parsed = await res.json();
              if (isPlainRecord(parsed) && typeof parsed.accessToken === 'string') {
                extracted = parsed.accessToken.trim();
              }
            } catch {
              // Redirect or empty body is expected when token is carried in URL/Location.
            }
          }
          break;
        }

        return { status: lastStatus, extracted };
      });

      if (response.status === 401 || !isValidAccessToken(response.extracted)) {
        throw new DriverError('AUTH_REQUIRED', '天翼云盘登录已过期，请重新登录', {
          retryable: false
        });
      }

      const token = response.extracted.trim();
      await this.persistCachedToken(token);
      return token;
    })();

    this.tokenInFlight = task;
    try {
      return await task;
    } finally {
      if (this.tokenInFlight === task) {
        this.tokenInFlight = null;
      }
    }
  }

  private async fetchSignedJson(
    baseUrl: string,
    queryParams: Record<string, string>,
    allowRetry = true
  ): Promise<Record<string, unknown>> {
    const token = await this.resolveAccessToken(false);
    const timestamp = String(Date.now());
    const signature = computeTcloudSignature({
      AccessToken: token,
      Timestamp: timestamp,
      ...queryParams
    });

    const params = new URLSearchParams(queryParams);
    const url = `${baseUrl}?${params.toString()}`;

    const { response, body } = await this.executeWithTimeout(async (signal) => {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json;charset=UTF-8',
          'Sign-Type': '1',
          Accesstoken: token,
          Timestamp: timestamp,
          Signature: signature
        },
        signal
      });
      if (!res || typeof res.ok !== 'boolean' || typeof res.json !== 'function') {
        throw new DriverError('INVALID_RESPONSE', '天翼云盘返回数据异常', { retryable: true });
      }
      let parsedBody: Record<string, unknown> | null = null;
      try {
        const parsed = await res.json();
        if (isPlainRecord(parsed)) {
          parsedBody = parsed;
        }
      } catch (err) {
        if (err instanceof DriverError) throw err;
        if (res.ok) {
          throw new DriverError('INVALID_RESPONSE', '天翼云盘返回数据异常', { retryable: true });
        }
      }
      return { response: res, body: parsedBody };
    });

    if (isInvalidSessionResponse(response.status, body)) {
      if (allowRetry) {
        await this.dropCachedToken();
        await this.resolveAccessToken(true);
        return this.fetchSignedJson(baseUrl, queryParams, false);
      }
      throw new DriverError('AUTH_REQUIRED', '天翼云盘登录已过期，请重新登录', {
        retryable: false
      });
    }

    if (response.status === 403) {
      throw new DriverError('FORBIDDEN', '无权限访问该天翼云盘资源', { retryable: false });
    }
    if (response.status === 429) {
      throw new DriverError('RATE_LIMITED', '请求过于频繁，请稍后重试', { retryable: true });
    }
    if (
      response.status === 404 ||
      body?.res_code === 'ShareNotFoundFlatDir' ||
      body?.res_code === 'FileNotFound'
    ) {
      throw new DriverError('NOT_FOUND', '未找到目标天翼云盘文件或目录', { retryable: false });
    }
    if (!response.ok) {
      throw new DriverError('UPSTREAM', '天翼云盘服务暂时不可用，请稍后重试', {
        retryable: true
      });
    }
    if (!body) {
      throw new DriverError('INVALID_RESPONSE', '天翼云盘返回数据异常', { retryable: true });
    }
    const resCode = body.res_code;
    if (resCode !== undefined && resCode !== 0 && resCode !== '0') {
      throw new DriverError('UPSTREAM', '天翼云盘服务暂时不可用，请稍后重试', {
        retryable: true
      });
    }
    return body;
  }

  private async executeWithTimeout<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new DriverError('NETWORK', '天翼云盘请求超时，请稍后重试', { retryable: true }));
        controller.abort();
      }, this.timeoutMs);
    });

    const work = async () => {
      try {
        return await fn(controller.signal);
      } catch (err) {
        if (err instanceof DriverError) throw err;
        throw new DriverError('NETWORK', '天翼云盘网络请求失败，请稍后重试', {
          retryable: true
        });
      }
    };

    try {
      return await Promise.race([work(), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
