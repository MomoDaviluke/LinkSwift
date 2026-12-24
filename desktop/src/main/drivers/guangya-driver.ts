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

const GUANGYA_LIST_URL = 'https://api.guangyapan.com/nd.bizuserres.s/v1/get_res_list';
const GUANGYA_DOWNLOAD_URL = 'https://api.guangyapan.com/nd.bizuserres.s/v1/get_res_download_url';
const GUANGYA_DOWNLOAD_UA =
  'Mozilla/5.0 (Linux; Android) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/34.0.1847.131 Safari/537.36';

const ALLOWED_GUANGYA_DL_HOST_SUFFIXES = [
  '.guangyapan.com',
  '.aliyuncs.com',
  '.myqcloud.com',
  '.qiniucdn.com',
  '.bytecdn.cn'
] as const;

const DIR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;
const MAX_TOKEN_LENGTH = 4096;

export interface GuangyaCredentials {
  accessToken: string;
  tokenType?: string;
  captchaToken?: string;
  deviceId?: string;
}

export interface GuangyaDriverOptions {
  getCredentials: () => GuangyaCredentials | null;
  clearCredentials?: () => Promise<void>;
  fetchImpl: DriverFetch;
  timeoutMs?: number;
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

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return raw < 1e12 ? Math.floor(raw * 1000) : Math.floor(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return 0;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num <= 0) return 0;
      return num < 1e12 ? Math.floor(num * 1000) : Math.floor(num);
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  return 0;
}

function parseCode(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() && /^-?\d+$/.test(raw.trim())) {
    const num = Number(raw.trim());
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function extractStringId(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return String(raw);
  }
  return '';
}

function parsePage(cursor: unknown): number {
  if (typeof cursor === 'string' && /^\d+$/.test(cursor.trim())) {
    const parsed = Number(cursor.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
  }
  return 1;
}

export class GuangyaDriver implements PanDriver {
  readonly id = 'guangya';
  readonly panId = 'guangya' as const;
  readonly name = '光鸭云盘';
  readonly capabilities: DriverCapabilities = {
    browse: true,
    search: true,
    directDownload: true,
    shareResolve: false,
    authKind: 'token'
  };

  private readonly getCredentials: () => GuangyaCredentials | null;
  private readonly clearCredentials?: () => Promise<void>;
  private readonly fetchImpl: DriverFetch;
  private readonly timeoutMs: number;

  constructor(options: GuangyaDriverOptions) {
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

  private requireCredentials(): GuangyaCredentials & { tokenType: string } {
    const creds = this.getCredentials();
    if (!creds || !isValidToken(creds.accessToken)) {
      throw new DriverError('AUTH_REQUIRED', '光鸭云盘未登录，请先登录', { retryable: false });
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
      detail: authenticated ? '已登录光鸭云盘' : '光鸭云盘未登录，请先登录'
    };
  }

  async listDir(options?: NativeListDirOptions): Promise<NativeListDirResult> {
    const dirId = options?.dirId?.trim() || '0';
    if (!DIR_ID_RE.test(dirId)) {
      throw new DriverError('INVALID_PATH', '光鸭云盘目录标识不合法', { retryable: false });
    }
    const normalizedPath = normalizeDrivePath(options?.path, this.name);
    this.requireCredentials();

    const pageSize =
      typeof options?.pageSize === 'number' &&
      Number.isFinite(options.pageSize) &&
      options.pageSize >= 1
        ? Math.min(MAX_PAGE_SIZE, Math.floor(options.pageSize))
        : DEFAULT_PAGE_SIZE;
    const page = parsePage(options?.cursor);
    const query = typeof options?.query === 'string' ? options.query.trim() : '';

    const payload: Record<string, unknown> = {
      parentId: dirId,
      pageNum: page,
      pageSize
    };
    if (query.length > 0) {
      payload.keyword = query;
    }

    const record = await this.fetchAuthedPost(GUANGYA_LIST_URL, payload);
    const data = isPlainRecord(record.data) ? record.data : null;
    const rawItems = Array.isArray(data?.list)
      ? data.list
      : Array.isArray(data?.items)
        ? data.items
        : Array.isArray(record.list)
          ? record.list
          : [];
    const basePath = dirId === '0' ? '/' : normalizedPath;

    const items: NativeFileEntry[] = [];
    for (const raw of rawItems) {
      if (!isPlainRecord(raw)) continue;
      const fileId = extractStringId(raw.fileId ?? raw.id);
      const rawName = raw.fileName ?? raw.name;
      const name = typeof rawName === 'string' ? rawName : '';
      if (!fileId || !name) continue;

      const rawSize = parseNonNegativeInt(raw.size ?? raw.fileSize);
      const isDir =
        raw.isDir === true ||
        raw.type === 1 ||
        raw.resType === 2 ||
        raw.kind === 'folder';
      const updatedAt = parseTimestampMs(
        raw.updateTime ?? raw.updatedAt ?? raw.modifyTime ?? raw.modifiedAt
      );
      const parentId = extractStringId(raw.parentId) || dirId;
      const entryPath = basePath === '/' ? `/${name}` : `${basePath}/${name}`;

      items.push({
        id: fileId,
        name,
        path: entryPath,
        isDir,
        sizeBytes: isDir ? 0 : rawSize,
        updatedAt,
        parentId,
        panId: 'guangya',
        driverId: this.id
      });
    }

    items.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return 0;
    });

    const total = parseCode(data?.total ?? record.total);
    const hasMore =
      typeof data?.hasMore === 'boolean'
        ? data.hasMore
        : total !== null && total >= 0
          ? page * pageSize < total
          : rawItems.length >= pageSize;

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
      ...(hasMore ? { nextCursor: String(page + 1) } : {})
    };
  }

  async getDownloadLink(entry: NativeFileEntry): Promise<ResolvedDownloadLink> {
    if (entry.isDir) {
      throw new DriverError('UNSUPPORTED', '不支持直接下载文件夹，请进入文件夹选择文件', {
        retryable: false
      });
    }
    if (!DIR_ID_RE.test(entry.id)) {
      throw new DriverError('INVALID_PATH', '光鸭云盘文件标识不合法', { retryable: false });
    }
    this.requireCredentials();

    const record = await this.fetchAuthedPost(GUANGYA_DOWNLOAD_URL, {
      fileId: entry.id
    });
    const data = isPlainRecord(record.data) ? record.data : null;

    const rawUrl =
      (typeof data?.downloadUrl === 'string' && data.downloadUrl.trim()) ||
      (typeof data?.signedURL === 'string' && data.signedURL.trim()) ||
      (typeof data?.url === 'string' && data.url.trim()) ||
      (typeof record.downloadUrl === 'string' && record.downloadUrl.trim()) ||
      (typeof record.signedURL === 'string' && record.signedURL.trim()) ||
      (typeof record.url === 'string' && record.url.trim()) ||
      '';

    if (!rawUrl) {
      throw new DriverError('NOT_FOUND', '未找到可下载的光鸭云盘文件直链', { retryable: false });
    }

    const validated = validateHttpsDownloadUrl(rawUrl, {
      panLabel: this.name,
      allowedHostSuffixes: ALLOWED_GUANGYA_DL_HOST_SUFFIXES
    });

    const parsedSize = parseNonNegativeInt(data?.size ?? record.size);
    const sizeBytes =
      parsedSize > 0 ? parsedSize : entry.sizeBytes > 0 ? entry.sizeBytes : undefined;
    const filename = entry.name.trim() || 'download';

    // Never forward Authorization, X-Captcha-Token, or X-Device-Id to download CDNs.
    return {
      url: validated.url,
      filename,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      headers: {
        'User-Agent': GUANGYA_DOWNLOAD_UA
      },
      sourceRef: { panId: 'guangya', fileId: entry.id, scope: 'drive' },
      panId: 'guangya'
    };
  }

  async logout(): Promise<boolean> {
    await this.clearCredentials?.();
    return true;
  }

  private async fetchAuthedPost(
    url: string,
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const creds = this.requireCredentials();
    const headers: Record<string, string> = {
      Authorization: `${creds.tokenType} ${creds.accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    };
    if (creds.captchaToken) {
      headers['X-Captcha-Token'] = creds.captchaToken;
    }
    if (creds.deviceId) {
      headers['X-Device-Id'] = creds.deviceId;
    }

    const { response, body } = await this.fetchRawJson(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });

    const code = parseCode(body?.code);
    if (response.status === 401 || code === 9 || code === 401) {
      throw new DriverError(
        'AUTH_REQUIRED',
        '光鸭云盘登录或人机校验已过期，请重新登录或在顶栏切换网页兼容模式',
        { retryable: false }
      );
    }
    if (code === 254) {
      throw new DriverError('FORBIDDEN', '光鸭云盘当前文件超出非会员限制', {
        retryable: false
      });
    }
    if (code === 103) {
      throw new DriverError('NETWORK', '光鸭云盘后端响应超时，请稍后重试', { retryable: true });
    }
    if (response.status === 403) {
      throw new DriverError('FORBIDDEN', '无权限访问该光鸭云盘资源', { retryable: false });
    }
    if (response.status === 404) {
      throw new DriverError('NOT_FOUND', '未找到目标光鸭云盘文件或目录', { retryable: false });
    }
    if (response.status === 429) {
      throw new DriverError('RATE_LIMITED', '请求过于频繁，请稍后重试', { retryable: true });
    }
    if (!response.ok) {
      throw new DriverError('UPSTREAM', '光鸭云盘服务暂时不可用，请稍后重试', { retryable: true });
    }
    if (!body) {
      throw new DriverError('INVALID_RESPONSE', '光鸭云盘返回数据异常', { retryable: true });
    }
    if (code !== null && code !== 0 && code !== 200) {
      throw new DriverError('UPSTREAM', '光鸭云盘服务暂时不可用，请稍后重试', { retryable: true });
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
        reject(new DriverError('NETWORK', '光鸭云盘请求超时，请稍后重试', { retryable: true }));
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
        throw new DriverError('NETWORK', '光鸭云盘网络请求失败，请稍后重试', { retryable: true });
      }

      if (!response || typeof response.ok !== 'boolean' || typeof response.json !== 'function') {
        throw new DriverError('INVALID_RESPONSE', '光鸭云盘返回数据异常', { retryable: true });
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
          throw new DriverError('INVALID_RESPONSE', '光鸭云盘返回数据异常', { retryable: true });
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
