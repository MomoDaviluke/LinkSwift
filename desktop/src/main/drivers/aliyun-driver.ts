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

const ALIYUN_REFERER = 'https://www.alipan.com/';
const ALIYUN_CANARY = 'client=windows,app=adrive,version=v6.0.0';
const ALIYUN_TOKEN_URL = 'https://auth.alipan.com/v2/account/token';
const ALIYUN_USER_GET_URL = 'https://user.alipan.com/v2/user/get';
const ALIYUN_LIST_URL = 'https://api.alipan.com/adrive/v3/file/list';
const ALIYUN_SEARCH_URL = 'https://api.alipan.com/adrive/v3/file/search';
const ALIYUN_DOWNLOAD_URL = 'https://api.alipan.com/v2/file/get_download_url';

const ALLOWED_ALIYUN_DL_HOST_SUFFIXES = [
  '.alipan.com',
  '.aliyundrive.com',
  '.aliyundrive.net',
  '.aliyuncs.com',
  '.alicdn.com'
] as const;

const DIR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TOKEN_EXPIRED_CODES = new Set(['AccessTokenInvalid', 'AccessTokenExpired']);
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;
const MAX_TOKEN_LENGTH = 4096;

export interface AliyunCredentials {
  accessToken: string;
  tokenType: string;
  refreshToken?: string;
  defaultDriveId?: string;
  resourceDriveId?: string;
  expireTime?: string;
}

export interface AliyunDriverOptions {
  getCredentials: () => AliyunCredentials | null;
  saveCredentials: (next: AliyunCredentials) => Promise<void>;
  clearCredentials: () => Promise<void>;
  fetchImpl: DriverFetch;
  timeoutMs?: number;
}

function escapeAliyunSearchQuery(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidToken(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_TOKEN_LENGTH && !CONTROL_CHARS_RE.test(trimmed);
}

function parseIsoTimestamp(raw: unknown): number {
  if (typeof raw !== 'string' || !raw.trim()) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

export class AliyunDriver implements PanDriver {
  readonly id = 'aliyun';
  readonly panId = 'aliyun' as const;
  readonly name = '阿里云盘';
  readonly capabilities: DriverCapabilities = {
    browse: true,
    search: true,
    directDownload: true,
    shareResolve: false,
    authKind: 'token'
  };

  private readonly getCredentials: () => AliyunCredentials | null;
  private readonly saveCredentials: (next: AliyunCredentials) => Promise<void>;
  private readonly clearCredentials: () => Promise<void>;
  private readonly fetchImpl: DriverFetch;
  private readonly timeoutMs: number;
  private refreshInFlight: Promise<AliyunCredentials> | null = null;
  private driveIdInFlight: Promise<string> | null = null;

  constructor(options: AliyunDriverOptions) {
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

  private requireCredentials(): AliyunCredentials {
    const creds = this.getCredentials();
    if (!creds || !isValidToken(creds.accessToken)) {
      throw new DriverError('AUTH_REQUIRED', '阿里云盘未登录，请先登录', { retryable: false });
    }
    return {
      ...creds,
      accessToken: creds.accessToken.trim(),
      tokenType:
        typeof creds.tokenType === 'string' &&
        creds.tokenType.trim() &&
        !CONTROL_CHARS_RE.test(creds.tokenType)
          ? creds.tokenType.trim()
          : 'Bearer'
    };
  }

  async getAuthStatus(): Promise<DriverAuthStatus> {
    const creds = this.getCredentials();
    const authenticated = Boolean(creds && isValidToken(creds.accessToken));
    return {
      authenticated,
      mode: 'native',
      detail: authenticated ? '已登录阿里云盘' : '阿里云盘未登录，请先登录'
    };
  }

  async listDir(options?: NativeListDirOptions): Promise<NativeListDirResult> {
    const dirId = options?.dirId?.trim() || 'root';
    if (!DIR_ID_RE.test(dirId)) {
      throw new DriverError('INVALID_PATH', '阿里云盘目录标识不合法', { retryable: false });
    }
    const normalizedPath = normalizeDrivePath(options?.path, this.name);
    const creds = this.requireCredentials();
    const driveId = await this.resolveDriveId(creds);

    const pageSize =
      typeof options?.pageSize === 'number' &&
      Number.isFinite(options.pageSize) &&
      options.pageSize >= 1
        ? Math.min(MAX_PAGE_SIZE, Math.floor(options.pageSize))
        : DEFAULT_PAGE_SIZE;
    const marker = typeof options?.cursor === 'string' ? options.cursor.trim() : '';
    const query = typeof options?.query === 'string' ? options.query.trim() : '';
    const isSearch = query.length > 0;

    let record: Record<string, unknown>;
    if (isSearch) {
      const escaped = escapeAliyunSearchQuery(query);
      record = await this.fetchAuthedJson(ALIYUN_SEARCH_URL, {
        drive_id: driveId,
        limit: pageSize,
        marker,
        query: `name match "${escaped}" and status = "available"`,
        order_by: 'updated_at DESC'
      });
    } else {
      const orderBy =
        options?.orderBy === 'time'
          ? 'updated_at'
          : options?.orderBy === 'size'
            ? 'size'
            : 'name';
      const orderDirection = options?.orderDir === 'desc' ? 'DESC' : 'ASC';
      record = await this.fetchAuthedJson(ALIYUN_LIST_URL, {
        drive_id: driveId,
        parent_file_id: dirId,
        limit: pageSize,
        marker,
        order_by: orderBy,
        order_direction: orderDirection
      });
    }

    const rawItems = Array.isArray(record.items) ? record.items : [];
    const basePath = dirId === 'root' ? '/' : normalizedPath;

    const items: NativeFileEntry[] = [];
    for (const raw of rawItems) {
      if (!isPlainRecord(raw)) continue;
      const fileId = raw.file_id;
      const name = raw.name;
      if (typeof fileId !== 'string' || !fileId || typeof name !== 'string' || !name) {
        continue;
      }
      const isDir = raw.type === 'folder';
      const sizeBytes =
        typeof raw.size === 'number' && Number.isFinite(raw.size) && raw.size >= 0
          ? Math.floor(raw.size)
          : 0;
      const updatedAt = parseIsoTimestamp(raw.updated_at);
      const parentId = typeof raw.parent_file_id === 'string' ? raw.parent_file_id : dirId;
      const entryPath = basePath === '/' ? `/${name}` : `${basePath}/${name}`;

      items.push({
        id: fileId,
        name,
        path: entryPath,
        isDir,
        sizeBytes: isDir ? 0 : sizeBytes,
        updatedAt,
        parentId,
        panId: 'aliyun',
        driverId: this.id
      });
    }

    items.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return 0;
    });

    const nextMarker = typeof record.next_marker === 'string' ? record.next_marker.trim() : '';
    const hasMore = nextMarker.length > 0;

    const breadcrumbs: NativeBreadcrumb[] = [{ label: '全部文件', path: '/', dirId: 'root' }];
    if (dirId !== 'root') {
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
      ...(hasMore ? { nextCursor: nextMarker } : {})
    };
  }

  async getDownloadLink(entry: NativeFileEntry): Promise<ResolvedDownloadLink> {
    if (entry.isDir) {
      throw new DriverError('UNSUPPORTED', '不支持直接下载文件夹，请进入文件夹选择文件', {
        retryable: false
      });
    }
    if (!DIR_ID_RE.test(entry.id)) {
      throw new DriverError('INVALID_PATH', '阿里云盘文件标识不合法', { retryable: false });
    }

    const creds = this.requireCredentials();
    const driveId = await this.resolveDriveId(creds);
    const record = await this.fetchAuthedJson(ALIYUN_DOWNLOAD_URL, {
      drive_id: driveId,
      file_id: entry.id
    });

    if (typeof record.url !== 'string' || !record.url.trim()) {
      throw new DriverError('NOT_FOUND', '未找到可下载的阿里云盘文件直链', { retryable: false });
    }
    const validated = validateHttpsDownloadUrl(record.url, {
      panLabel: this.name,
      allowedHostSuffixes: ALLOWED_ALIYUN_DL_HOST_SUFFIXES
    });

    const sizeBytes =
      typeof record.size === 'number' && Number.isFinite(record.size) && record.size > 0
        ? Math.floor(record.size)
        : entry.sizeBytes > 0
          ? entry.sizeBytes
          : undefined;
    const filename = entry.name.trim() || 'download';

    return {
      url: validated.url,
      filename,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      headers: {
        Referer: ALIYUN_REFERER
      },
      sourceRef: { panId: 'aliyun', fileId: entry.id, scope: 'drive' },
      panId: 'aliyun'
    };
  }

  async logout(): Promise<boolean> {
    await this.clearCredentials();
    return true;
  }

  private async resolveDriveId(initialCreds: AliyunCredentials): Promise<string> {
    const cached = initialCreds.defaultDriveId?.trim() || initialCreds.resourceDriveId?.trim();
    if (cached && DIR_ID_RE.test(cached)) {
      return cached;
    }

    if (this.driveIdInFlight) {
      return this.driveIdInFlight;
    }

    const task = (async (): Promise<string> => {
      const record = await this.fetchAuthedJson(ALIYUN_USER_GET_URL, {});
      const defaultDriveId =
        typeof record.default_drive_id === 'string' && record.default_drive_id.trim()
          ? record.default_drive_id.trim()
          : undefined;
      const resourceDriveId =
        typeof record.resource_drive_id === 'string' && record.resource_drive_id.trim()
          ? record.resource_drive_id.trim()
          : undefined;
      const chosen = defaultDriveId || resourceDriveId;
      if (!chosen || !DIR_ID_RE.test(chosen)) {
        throw new DriverError('INVALID_RESPONSE', '未能获取阿里云盘空间标识', { retryable: false });
      }

      const latest = this.getCredentials() ?? initialCreds;
      await this.saveCredentials({
        ...latest,
        ...(defaultDriveId ? { defaultDriveId } : {}),
        ...(resourceDriveId ? { resourceDriveId } : {})
      });

      return chosen;
    })();

    this.driveIdInFlight = task;
    try {
      return await task;
    } finally {
      if (this.driveIdInFlight === task) {
        this.driveIdInFlight = null;
      }
    }
  }

  private async refreshAccessToken(creds: AliyunCredentials): Promise<AliyunCredentials> {
    const refreshToken = creds.refreshToken?.trim();
    if (!refreshToken || CONTROL_CHARS_RE.test(refreshToken)) {
      throw new DriverError('AUTH_REQUIRED', '阿里云盘登录已过期，请重新登录', {
        retryable: false
      });
    }

    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    const task = (async (): Promise<AliyunCredentials> => {
      const { response, body } = await this.fetchRawJson(ALIYUN_TOKEN_URL, {
        method: 'POST',
        headers: {
          'X-Canary': ALIYUN_CANARY,
          Referer: ALIYUN_REFERER,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: refreshToken
        })
      });

      if (!response.ok || !body || !isValidToken(body.access_token)) {
        throw new DriverError('AUTH_REQUIRED', '阿里云盘登录已过期，请重新登录', {
          retryable: false
        });
      }

      const nextTokenType =
        typeof body.token_type === 'string' &&
        body.token_type.trim() &&
        !CONTROL_CHARS_RE.test(body.token_type)
          ? body.token_type.trim()
          : creds.tokenType || 'Bearer';
      const nextRefreshToken = isValidToken(body.refresh_token)
        ? body.refresh_token.trim()
        : refreshToken;
      const nextExpireTime =
        typeof body.expire_time === 'string' && body.expire_time.trim()
          ? body.expire_time.trim()
          : creds.expireTime;

      const latestCreds = this.getCredentials() ?? creds;
      const updated: AliyunCredentials = {
        ...latestCreds,
        accessToken: body.access_token.trim(),
        tokenType: nextTokenType,
        refreshToken: nextRefreshToken,
        ...(nextExpireTime ? { expireTime: nextExpireTime } : {})
      };
      await this.saveCredentials(updated);
      return updated;
    })();

    this.refreshInFlight = task;
    try {
      return await task;
    } finally {
      if (this.refreshInFlight === task) {
        this.refreshInFlight = null;
      }
    }
  }

  private async fetchAuthedJson(
    url: string,
    payload: Record<string, unknown>,
    allowRefresh = true
  ): Promise<Record<string, unknown>> {
    const creds = this.requireCredentials();
    const { response, body } = await this.fetchRawJson(url, {
      method: 'POST',
      headers: {
        Authorization: `${creds.tokenType} ${creds.accessToken}`,
        'X-Canary': ALIYUN_CANARY,
        Referer: ALIYUN_REFERER,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const upstreamCode = typeof body?.code === 'string' ? body.code : '';
    const isTokenExpired =
      response.status === 401 || TOKEN_EXPIRED_CODES.has(upstreamCode);

    if (isTokenExpired) {
      if (allowRefresh) {
        const latest = this.getCredentials();
        if (
          latest &&
          isValidToken(latest.accessToken) &&
          latest.accessToken.trim() !== creds.accessToken
        ) {
          return this.fetchAuthedJson(url, payload, false);
        }
        if (creds.refreshToken) {
          await this.refreshAccessToken(creds);
          return this.fetchAuthedJson(url, payload, false);
        }
      }
      throw new DriverError('AUTH_REQUIRED', '阿里云盘登录已过期，请重新登录', {
        retryable: false
      });
    }

    if (response.status === 403 || upstreamCode.startsWith('Forbidden') || upstreamCode.startsWith('AccessDenied')) {
      throw new DriverError('FORBIDDEN', '无权限访问该阿里云盘资源', { retryable: false });
    }
    if (response.status === 429) {
      throw new DriverError('RATE_LIMITED', '请求过于频繁，请稍后重试', { retryable: true });
    }
    if (response.status === 404 || upstreamCode.startsWith('NotFound')) {
      throw new DriverError('NOT_FOUND', '未找到目标阿里云盘文件或目录', { retryable: false });
    }
    if (!response.ok) {
      throw new DriverError('UPSTREAM', '阿里云盘服务暂时不可用，请稍后重试', { retryable: true });
    }
    if (!body) {
      throw new DriverError('INVALID_RESPONSE', '阿里云盘返回数据异常', { retryable: true });
    }
    if (upstreamCode && upstreamCode !== 'OK') {
      throw new DriverError('UPSTREAM', '阿里云盘服务暂时不可用，请稍后重试', { retryable: true });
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
        reject(new DriverError('NETWORK', '阿里云盘请求超时，请稍后重试', { retryable: true }));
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
        throw new DriverError('NETWORK', '阿里云盘网络请求失败，请稍后重试', { retryable: true });
      }

      if (!response || typeof response.ok !== 'boolean' || typeof response.json !== 'function') {
        throw new DriverError('INVALID_RESPONSE', '阿里云盘返回数据异常', { retryable: true });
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
          throw new DriverError('INVALID_RESPONSE', '阿里云盘返回数据异常', { retryable: true });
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
