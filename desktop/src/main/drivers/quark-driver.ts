import type {
  DriverAuthStatus,
  DriverCapabilities,
  NativeBreadcrumb,
  NativeFileEntry,
  NativeListDirOptions,
  NativeListDirResult
} from '../../shared/types';
import { DriverError, type PanDriver, type ResolvedDownloadLink } from './types';

export const QUARK_PC_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 QuarkPC/6.9.7.761 QuarkCloudDrivePC/6.9.7.761 quark-cloud-drive/2.5.40';

export interface QuarkFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type QuarkFetch = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<QuarkFetchResponse>;

export interface QuarkDriverOptions {
  getCookieHeader: (url: string) => Promise<string>;
  hasAuthCookies: () => Promise<boolean>;
  clearAuthCookies?: () => Promise<void>;
  fetchImpl: QuarkFetch;
  timeoutMs?: number;
}

const QUARK_REFERER = 'https://pan.quark.cn/';
const QUARK_API_BASE = 'https://drive-pc.quark.cn/';
const QUARK_SORT_URL = 'https://drive-pc.quark.cn/1/clouddrive/file/sort';
const QUARK_SEARCH_URL = 'https://drive-pc.quark.cn/1/clouddrive/file/search';
const QUARK_DOWNLOAD_URL =
  'https://drive-pc.quark.cn/1/clouddrive/file/download?pr=ucpro&fr=pc&sys=win32&ve=6.9.7.761';
const ALLOWED_QUARK_DL_HOST_SUFFIXES = [
  '.quark.cn',
  '.uc.cn',
  '.myquark.cn',
  '.aliyuncs.com'
] as const;
const COOKIE_FORWARD_HOST_SUFFIXES = ['.quark.cn', '.uc.cn'] as const;
const DIR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;

function hostMatchesSuffixes(hostname: string, suffixes: readonly string[]): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, '');
  return suffixes.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix));
}

function normalizeQuarkPath(rawPath?: string): string {
  const input = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!input || input === '/') return '/';
  if (CONTROL_CHARS_RE.test(input) || input.includes('\\')) {
    throw new DriverError('INVALID_PATH', '夸克网盘目录路径不合法', { retryable: false });
  }
  const withLeadingSlash = input.startsWith('/') ? input : `/${input}`;
  const segments: string[] = [];
  for (const segment of withLeadingSlash.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      throw new DriverError('INVALID_PATH', '夸克网盘目录路径不合法', { retryable: false });
    }
    segments.push(segment);
  }
  return segments.length === 0 ? '/' : `/${segments.join('/')}`;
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

function validateQuarkDownloadUrl(rawUrl: string): { url: string; forwardCookie: boolean } {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || CONTROL_CHARS_RE.test(rawUrl)) {
    throw new DriverError('INVALID_RESPONSE', '夸克网盘返回的下载直链格式无效', {
      retryable: false
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new DriverError('INVALID_RESPONSE', '夸克网盘返回的下载直链格式无效', {
      retryable: false
    });
  }
  if (parsed.protocol !== 'https:') {
    throw new DriverError('INVALID_RESPONSE', '夸克网盘返回的下载直链必须使用 HTTPS 协议', {
      retryable: false
    });
  }
  if (parsed.username || parsed.password) {
    throw new DriverError('INVALID_RESPONSE', '夸克网盘返回的下载直链包含非法凭据', {
      retryable: false
    });
  }
  if (isDisallowedHostname(parsed.hostname)) {
    throw new DriverError('INVALID_RESPONSE', '夸克网盘返回的下载直链指向受限制的内网或本地地址', {
      retryable: false
    });
  }
  if (!hostMatchesSuffixes(parsed.hostname, ALLOWED_QUARK_DL_HOST_SUFFIXES)) {
    throw new DriverError('INVALID_RESPONSE', '夸克网盘返回的下载直链域名不受信任', {
      retryable: false
    });
  }
  return {
    url: parsed.toString(),
    forwardCookie: hostMatchesSuffixes(parsed.hostname, COOKIE_FORWARD_HOST_SUFFIXES)
  };
}

export class QuarkDriver implements PanDriver {
  readonly id = 'quark';
  readonly panId = 'quark' as const;
  readonly name = '夸克网盘';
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
  private readonly fetchImpl: QuarkFetch;
  private readonly timeoutMs: number;

  constructor(options: QuarkDriverOptions) {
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

  private async requireCookieHeader(): Promise<string> {
    const authed = await this.hasAuthCookies();
    if (!authed) {
      throw new DriverError('AUTH_REQUIRED', '夸克网盘未登录，请先登录', { retryable: false });
    }
    const rawCookie = await this.getCookieHeader(QUARK_API_BASE);
    const cookieHeader = typeof rawCookie === 'string' ? rawCookie.trim() : '';
    if (!cookieHeader || CONTROL_CHARS_RE.test(cookieHeader)) {
      throw new DriverError('AUTH_REQUIRED', '夸克网盘未登录，请先登录', { retryable: false });
    }
    return cookieHeader;
  }

  async getAuthStatus(): Promise<DriverAuthStatus> {
    const authenticated = Boolean(await this.hasAuthCookies());
    return {
      authenticated,
      mode: 'native',
      detail: authenticated ? '已登录夸克网盘' : '夸克网盘未登录，请先登录'
    };
  }

  async listDir(options?: NativeListDirOptions): Promise<NativeListDirResult> {
    const dirId = options?.dirId?.trim() || '0';
    if (!DIR_ID_RE.test(dirId)) {
      throw new DriverError('INVALID_PATH', '夸克网盘目录标识不合法', { retryable: false });
    }
    const normalizedPath = normalizeQuarkPath(options?.path);

    const cookieHeader = await this.requireCookieHeader();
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

    let endpointUrl: string;
    if (isSearch) {
      const url = new URL(QUARK_SEARCH_URL);
      url.searchParams.set('pr', 'ucpro');
      url.searchParams.set('fr', 'pc');
      url.searchParams.set('q', query);
      url.searchParams.set('_page', String(page));
      url.searchParams.set('_size', String(pageSize));
      url.searchParams.set('_fetch_total', '1');
      endpointUrl = url.toString();
    } else {
      const sortField =
        options?.orderBy === 'time'
          ? 'updated_at'
          : options?.orderBy === 'size'
            ? 'file_size'
            : 'file_name';
      const sortDir = options?.orderDir === 'desc' ? 'desc' : 'asc';
      const url = new URL(QUARK_SORT_URL);
      url.searchParams.set('pr', 'ucpro');
      url.searchParams.set('fr', 'pc');
      url.searchParams.set('uc_param_str', '');
      url.searchParams.set('pdir_fid', dirId);
      url.searchParams.set('_page', String(page));
      url.searchParams.set('_size', String(pageSize));
      url.searchParams.set('_fetch_total', '1');
      url.searchParams.set('_fetch_sub_dirs', '0');
      url.searchParams.set('_sort', `file_type:asc,${sortField}:${sortDir}`);
      endpointUrl = url.toString();
    }

    const record = await this.fetchJsonWithTimeout(endpointUrl, {
      method: 'GET',
      headers: {
        'User-Agent': QUARK_PC_UA,
        Referer: QUARK_REFERER,
        Cookie: cookieHeader,
        Accept: 'application/json'
      }
    });

    const data =
      record.data && typeof record.data === 'object' && !Array.isArray(record.data)
        ? (record.data as Record<string, unknown>)
        : {};
    const rawList = Array.isArray(data.list) ? data.list : [];
    const basePath = dirId === '0' ? '/' : normalizedPath;

    const items: NativeFileEntry[] = [];
    for (const raw of rawList) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      const fid = item.fid;
      const name = item.file_name;
      if (typeof fid !== 'string' || !fid || typeof name !== 'string' || !name) {
        continue;
      }
      const isDir = Boolean(item.dir);
      const sizeBytes =
        typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0
          ? Math.floor(item.size)
          : 0;
      const updatedAt =
        typeof item.updated_at === 'number' &&
        Number.isFinite(item.updated_at) &&
        item.updated_at > 0
          ? Math.floor(item.updated_at)
          : 0;
      const parentId = typeof item.pdir_fid === 'string' ? item.pdir_fid : dirId;
      const entryPath = basePath === '/' ? `/${name}` : `${basePath}/${name}`;

      items.push({
        id: fid,
        name,
        path: entryPath,
        isDir,
        sizeBytes: isDir ? 0 : sizeBytes,
        updatedAt,
        parentId,
        panId: 'quark',
        driverId: this.id
      });
    }

    items.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return 0;
    });

    const metadata =
      record.metadata && typeof record.metadata === 'object' && !Array.isArray(record.metadata)
        ? (record.metadata as Record<string, unknown>)
        : {};
    const total = metadata._total;
    const hasMore =
      typeof total === 'number' && Number.isFinite(total) && total >= 0
        ? page * pageSize < total
        : rawList.length >= pageSize;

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
      throw new DriverError('INVALID_PATH', '夸克网盘文件标识不合法', { retryable: false });
    }

    const cookieHeader = await this.requireCookieHeader();
    const record = await this.fetchJsonWithTimeout(QUARK_DOWNLOAD_URL, {
      method: 'POST',
      headers: {
        'User-Agent': QUARK_PC_UA,
        Referer: QUARK_REFERER,
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ fids: [entry.id] })
    });

    const dataList = Array.isArray(record.data) ? record.data : [];
    const objectItems = dataList.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object' && !Array.isArray(item)
    );
    let matched = objectItems.find((item) => item.fid === entry.id);
    if (!matched && objectItems.length > 0) {
      const first = objectItems[0];
      const firstFid = first.fid;
      if (firstFid === undefined || firstFid === null || firstFid === '') {
        matched = first;
      } else {
        throw new DriverError('INVALID_RESPONSE', '夸克网盘返回的下载文件标识不匹配', {
          retryable: false
        });
      }
    }

    const rawDownloadUrl = matched?.download_url;
    if (typeof rawDownloadUrl !== 'string' || !rawDownloadUrl.trim()) {
      throw new DriverError('NOT_FOUND', '未找到可下载的夸克文件直链', { retryable: false });
    }

    const validated = validateQuarkDownloadUrl(rawDownloadUrl);
    const sizeBytes =
      typeof matched?.size === 'number' && Number.isFinite(matched.size) && matched.size > 0
        ? Math.floor(matched.size)
        : entry.sizeBytes > 0
          ? entry.sizeBytes
          : undefined;
    const filename =
      entry.name.trim() ||
      (typeof matched?.file_name === 'string' && matched.file_name.trim()) ||
      'download';

    const headers: Record<string, string> = {
      'User-Agent': QUARK_PC_UA,
      Referer: QUARK_REFERER
    };
    if (validated.forwardCookie) {
      headers.Cookie = cookieHeader;
    }

    return {
      url: validated.url,
      filename,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      headers,
      panId: 'quark'
    };
  }

  async logout(): Promise<boolean> {
    await this.clearAuthCookies?.();
    return true;
  }

  private async fetchJsonWithTimeout(
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string }
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new DriverError('NETWORK', '夸克网盘请求超时，请稍后重试', { retryable: true }));
        controller.abort();
      }, this.timeoutMs);
    });

    const work = async (): Promise<Record<string, unknown>> => {
      let response: QuarkFetchResponse;
      try {
        response = await this.fetchImpl(url, {
          ...init,
          signal: controller.signal
        });
      } catch (err) {
        if (err instanceof DriverError) throw err;
        throw new DriverError('NETWORK', '夸克网盘网络请求失败，请稍后重试', { retryable: true });
      }

      if (!response || typeof response.ok !== 'boolean' || typeof response.json !== 'function') {
        throw new DriverError('INVALID_RESPONSE', '夸克网盘返回数据异常', { retryable: true });
      }
      if (response.status === 401 || response.status === 403) {
        throw new DriverError('AUTH_REQUIRED', '夸克网盘登录已过期，请重新登录', {
          retryable: false
        });
      }
      if (response.status === 429) {
        throw new DriverError('RATE_LIMITED', '请求过于频繁，请稍后重试', { retryable: true });
      }
      if (!response.ok) {
        throw new DriverError('UPSTREAM', '夸克网盘服务暂时不可用，请稍后重试', {
          retryable: true
        });
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch (err) {
        if (err instanceof DriverError) throw err;
        throw new DriverError('INVALID_RESPONSE', '夸克网盘返回数据异常', { retryable: true });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new DriverError('INVALID_RESPONSE', '夸克网盘返回数据异常', { retryable: true });
      }

      const record = body as Record<string, unknown>;
      const status = typeof record.status === 'number' ? record.status : undefined;
      const code = typeof record.code === 'number' ? record.code : undefined;

      if (status === 401 || code === 31001 || code === 41001) {
        throw new DriverError('AUTH_REQUIRED', '夸克网盘登录已过期，请重新登录', {
          retryable: false
        });
      }
      if (status === 403) {
        throw new DriverError('FORBIDDEN', '无权限访问该夸克网盘资源', {
          retryable: false
        });
      }
      if (status === 429) {
        throw new DriverError('RATE_LIMITED', '请求过于频繁，请稍后重试', { retryable: true });
      }
      if ((status !== undefined && status >= 400) || (code !== undefined && code !== 0)) {
        throw new DriverError('UPSTREAM', '夸克网盘服务暂时不可用，请稍后重试', {
          retryable: true
        });
      }

      return record;
    };

    try {
      return await Promise.race([work(), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
