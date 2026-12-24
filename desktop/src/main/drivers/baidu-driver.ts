import type {
  DriverAuthStatus,
  DriverCapabilities,
  NativeBreadcrumb,
  NativeFileEntry,
  NativeListDirOptions,
  NativeListDirResult
} from '../../shared/types';
import {
  BaiduLinkError,
  BaiduLinkResolver,
  invalidateStaleBaiduToken,
  type BaiduFetch,
  type BaiduFetchResponse
} from '../pan/baidu-link';
import type { GMStore } from '../store/gm-store';
import { DriverError, type PanDriver, type ResolvedDownloadLink } from './types';

export interface BaiduDriverOptions {
  gmStore: Pick<GMStore, 'get' | 'delete'>;
  fetchImpl: BaiduFetch;
  linkResolver?: Pick<BaiduLinkResolver, 'resolve'>;
  onGmChanged?: (key: string, value: unknown) => void;
  timeoutMs?: number;
}

const BAIDU_TOKEN_KEY = 'baidu_access_token';
const BAIDU_XPAN_FILE_URL = 'https://pan.baidu.com/rest/2.0/xpan/file';
const BAIDU_USER_AGENT = 'pan.baidu.com';
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 500;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

function normalizeBaiduPath(rawPath?: string): string {
  const input = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!input || input === '/') return '/';
  if (CONTROL_CHARS_RE.test(input) || input.includes('\\')) {
    throw new DriverError('INVALID_PATH', '百度网盘目录路径不合法', { retryable: false });
  }
  const withLeadingSlash = input.startsWith('/') ? input : `/${input}`;
  const rawSegments = withLeadingSlash.split('/');
  const cleanSegments: string[] = [];
  for (const segment of rawSegments) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      throw new DriverError('INVALID_PATH', '百度网盘目录路径不合法', { retryable: false });
    }
    cleanSegments.push(segment);
  }
  return cleanSegments.length === 0 ? '/' : `/${cleanSegments.join('/')}`;
}

function buildBreadcrumbs(dirPath: string): NativeBreadcrumb[] {
  const breadcrumbs: NativeBreadcrumb[] = [{ label: '全部文件', path: '/' }];
  if (dirPath === '/') return breadcrumbs;
  const segments = dirPath.split('/').filter(Boolean);
  let current = '';
  for (const segment of segments) {
    current = `${current}/${segment}`;
    breadcrumbs.push({ label: segment, path: current });
  }
  return breadcrumbs;
}

function parseStrictErrno(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? value : null;
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function mapBaiduLinkError(err: BaiduLinkError): DriverError {
  switch (err.code) {
    case 'TOKEN_EXPIRED':
      return new DriverError('AUTH_REQUIRED', '百度访问凭据已过期，请重新授权', {
        retryable: false
      });
    case 'TOKEN_MISSING':
      return new DriverError('AUTH_REQUIRED', '请先完成百度网盘授权', {
        retryable: false
      });
    case 'FILE_NOT_FOUND':
      return new DriverError('NOT_FOUND', '未找到可下载的百度文件', {
        retryable: false
      });
    case 'ACCOUNT_RESTRICTED':
      return new DriverError('FORBIDDEN', '百度账号暂时受限，无法获取下载直链', {
        retryable: false
      });
    case 'PAGE_EXPIRED':
      return new DriverError('UPSTREAM', '百度下载信息已过期，请重试', {
        retryable: true
      });
    case 'INVALID_RESPONSE':
      return new DriverError('INVALID_RESPONSE', '百度直链服务返回了无效响应', {
        retryable: true
      });
    case 'NETWORK':
      return new DriverError('NETWORK', '百度直链服务网络异常', {
        retryable: true
      });
    default:
      return new DriverError('UPSTREAM', '百度直链服务暂时不可用，请稍后重试', {
        retryable: true
      });
  }
}

export class BaiduDriver implements PanDriver {
  readonly id = 'baidu';
  readonly panId = 'baidu' as const;
  readonly name = '百度网盘';
  readonly capabilities: DriverCapabilities = {
    browse: true,
    search: true,
    directDownload: true,
    shareResolve: false,
    authKind: 'oauth'
  };

  private readonly gmStore: Pick<GMStore, 'get' | 'delete'>;
  private readonly fetchImpl: BaiduFetch;
  private readonly linkResolver: Pick<BaiduLinkResolver, 'resolve'>;
  private readonly onGmChanged?: (key: string, value: unknown) => void;
  private readonly timeoutMs: number;

  constructor(options: BaiduDriverOptions) {
    this.gmStore = options.gmStore;
    this.fetchImpl = options.fetchImpl;
    this.onGmChanged = options.onGmChanged;
    this.timeoutMs =
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS;
    this.linkResolver =
      options.linkResolver ??
      new BaiduLinkResolver({ fetchImpl: options.fetchImpl, timeoutMs: this.timeoutMs });
  }

  private readAccessToken(): string {
    const raw = this.gmStore.get<unknown>(BAIDU_TOKEN_KEY);
    return typeof raw === 'string' ? raw.trim() : '';
  }

  private invalidateToken(token: string): void {
    if (invalidateStaleBaiduToken(this.gmStore, token)) {
      this.onGmChanged?.(BAIDU_TOKEN_KEY, undefined);
    }
  }

  async getAuthStatus(): Promise<DriverAuthStatus> {
    const token = this.readAccessToken();
    return {
      authenticated: Boolean(token),
      mode: 'native',
      detail: token ? '已通过官方接口授权' : '请先完成百度网盘授权'
    };
  }

  async listDir(options?: NativeListDirOptions): Promise<NativeListDirResult> {
    const token = this.readAccessToken();
    if (!token) {
      throw new DriverError('AUTH_REQUIRED', '请先完成百度网盘授权', { retryable: false });
    }

    const dirPath = normalizeBaiduPath(options?.path);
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
    const isSearch = query.length > 0;

    const endpoint = new URL(BAIDU_XPAN_FILE_URL);
    if (isSearch) {
      endpoint.searchParams.set('method', 'search');
      endpoint.searchParams.set('key', query);
      endpoint.searchParams.set('dir', dirPath);
      endpoint.searchParams.set('recursion', '1');
      endpoint.searchParams.set('page', String(page));
      endpoint.searchParams.set('num', String(pageSize));
      endpoint.searchParams.set('access_token', token);
    } else {
      const order =
        options?.orderBy === 'time' || options?.orderBy === 'size' ? options.orderBy : 'name';
      const desc = options?.orderDir === 'desc' ? '1' : '0';
      const start = (page - 1) * pageSize;
      endpoint.searchParams.set('method', 'list');
      endpoint.searchParams.set('dir', dirPath);
      endpoint.searchParams.set('order', order);
      endpoint.searchParams.set('desc', desc);
      endpoint.searchParams.set('start', String(start));
      endpoint.searchParams.set('limit', String(pageSize));
      endpoint.searchParams.set('showempty', '1');
      endpoint.searchParams.set('access_token', token);
    }

    const record = await this.fetchJsonWithTimeout(endpoint.toString(), token);

    const errno = parseStrictErrno(record.errno);
    if (errno === null) {
      throw new DriverError('INVALID_RESPONSE', '百度网盘返回数据异常', { retryable: true });
    }
    if (errno !== 0) {
      if (errno === 9019 || errno === -6) {
        this.invalidateToken(token);
        throw new DriverError('AUTH_REQUIRED', '百度访问凭据已过期，请重新授权', {
          retryable: false
        });
      }
      if (errno === -9) {
        throw new DriverError('NOT_FOUND', '未找到目标文件或目录', { retryable: false });
      }
      if (errno === 9013) {
        throw new DriverError('FORBIDDEN', '百度账号暂时受限，无法访问该目录', {
          retryable: false
        });
      }
      if (errno === 31034) {
        throw new DriverError('RATE_LIMITED', '请求过于频繁，请稍后重试', { retryable: true });
      }
      throw new DriverError('UPSTREAM', '百度网盘服务暂时不可用，请稍后重试', {
        retryable: true
      });
    }

    const rawList = Array.isArray(record.list) ? record.list : [];
    const items: NativeFileEntry[] = [];
    for (const raw of rawList) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      const fsId = item.fs_id;
      const name = item.server_filename;
      const itemPath = item.path;
      if (
        (typeof fsId !== 'number' && typeof fsId !== 'string') ||
        typeof name !== 'string' ||
        !name ||
        typeof itemPath !== 'string' ||
        !itemPath
      ) {
        continue;
      }
      const isDir = item.isdir === 1 || item.isdir === '1';
      const sizeBytes =
        typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0
          ? Math.floor(item.size)
          : 0;
      const serverMtime =
        typeof item.server_mtime === 'number' &&
        Number.isFinite(item.server_mtime) &&
        item.server_mtime > 0
          ? Math.floor(item.server_mtime * 1000)
          : 0;

      items.push({
        id: String(fsId),
        name,
        path: itemPath,
        isDir,
        sizeBytes: isDir ? 0 : sizeBytes,
        updatedAt: serverMtime,
        panId: 'baidu',
        driverId: this.id
      });
    }

    items.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return 0;
    });

    let hasMore: boolean;
    if (isSearch) {
      if (record.has_more === 1 || record.has_more === '1') {
        hasMore = true;
      } else if (record.has_more === 0 || record.has_more === '0') {
        hasMore = false;
      } else {
        hasMore = rawList.length >= pageSize;
      }
    } else {
      hasMore = rawList.length >= pageSize;
    }

    return {
      driverId: this.id,
      path: dirPath,
      breadcrumbs: buildBreadcrumbs(dirPath),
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

    const token = this.readAccessToken();
    if (!token) {
      throw new DriverError('AUTH_REQUIRED', '请先完成百度网盘授权', { retryable: false });
    }

    let resolved: { url: string };
    try {
      resolved = await this.linkResolver.resolve({ fileId: entry.id, accessToken: token });
    } catch (err) {
      if (err instanceof DriverError) throw err;
      if (err instanceof BaiduLinkError) {
        if (err.code === 'TOKEN_EXPIRED') {
          this.invalidateToken(token);
        }
        throw mapBaiduLinkError(err);
      }
      throw new DriverError('NETWORK', '百度直链获取失败，请稍后重试', { retryable: true });
    }

    return {
      url: resolved.url,
      filename: entry.name.trim() || 'download',
      ...(entry.sizeBytes > 0 ? { sizeBytes: entry.sizeBytes } : {}),
      headers: { 'User-Agent': BAIDU_USER_AGENT },
      panId: 'baidu',
      sourceRef: {
        panId: 'baidu',
        fileId: entry.id,
        scope: 'drive'
      }
    };
  }

  async logout(): Promise<boolean> {
    this.gmStore.delete(BAIDU_TOKEN_KEY);
    this.onGmChanged?.(BAIDU_TOKEN_KEY, undefined);
    return true;
  }

  private async fetchJsonWithTimeout(
    url: string,
    activeToken?: string
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new DriverError('NETWORK', '百度网盘请求超时，请稍后重试', { retryable: true }));
        controller.abort();
      }, this.timeoutMs);
    });

    const work = async (): Promise<Record<string, unknown>> => {
      let response: BaiduFetchResponse;
      try {
        response = await this.fetchImpl(url, {
          method: 'GET',
          headers: {
            'User-Agent': BAIDU_USER_AGENT,
            Accept: 'application/json'
          },
          signal: controller.signal
        });
      } catch (err) {
        if (err instanceof DriverError) throw err;
        throw new DriverError('NETWORK', '百度网盘网络请求失败，请稍后重试', { retryable: true });
      }

      if (!response || typeof response.ok !== 'boolean' || typeof response.json !== 'function') {
        throw new DriverError('INVALID_RESPONSE', '百度网盘返回数据异常', { retryable: true });
      }
      if (response.status === 401) {
        if (activeToken) {
          this.invalidateToken(activeToken);
        }
        throw new DriverError('AUTH_REQUIRED', '百度访问凭据已过期，请重新授权', {
          retryable: false
        });
      }
      if (response.status === 403) {
        throw new DriverError('AUTH_REQUIRED', '百度访问凭据已过期，请重新授权', {
          retryable: false
        });
      }
      if (response.status === 429) {
        throw new DriverError('RATE_LIMITED', '请求过于频繁，请稍后重试', { retryable: true });
      }
      if (!response.ok) {
        throw new DriverError('UPSTREAM', '百度网盘服务暂时不可用，请稍后重试', {
          retryable: true
        });
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch (err) {
        if (err instanceof DriverError) throw err;
        throw new DriverError('INVALID_RESPONSE', '百度网盘返回数据异常', { retryable: true });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new DriverError('INVALID_RESPONSE', '百度网盘返回数据异常', { retryable: true });
      }
      return body as Record<string, unknown>;
    };

    try {
      return await Promise.race([work(), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
