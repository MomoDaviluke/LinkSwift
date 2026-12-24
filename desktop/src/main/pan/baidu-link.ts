import type { DownloadTaskSnapshot } from '../../shared/types';
import { canAutoRefreshBaiduTask } from '../../shared/pan-acceleration';
import type { GMStore } from '../store/gm-store';
import type { LinkRefreshProvider, RefreshedLink } from './link-refresh';

export type BaiduLinkErrorCode =
  | 'TOKEN_MISSING'
  | 'TOKEN_EXPIRED'
  | 'ACCOUNT_RESTRICTED'
  | 'PAGE_EXPIRED'
  | 'FILE_NOT_FOUND'
  | 'INVALID_RESPONSE'
  | 'UPSTREAM'
  | 'NETWORK'
  | 'NOT_REFRESHABLE';

/**
 * Failure raised by the Baidu resolver. Messages are fixed, human-readable strings: never put
 * request URLs, tokens or raw upstream bodies into them.
 */
export class BaiduLinkError extends Error {
  constructor(
    readonly code: BaiduLinkErrorCode,
    message: string,
    readonly retryable: boolean
  ) {
    super(message);
    this.name = 'BaiduLinkError';
  }
}

export interface BaiduFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type BaiduFetch = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }
) => Promise<BaiduFetchResponse>;

export interface BaiduLinkResolverOptions {
  fetchImpl: BaiduFetch;
  timeoutMs?: number;
}

const BAIDU_FILEMETAS_URL = 'https://pan.baidu.com/rest/2.0/xpan/multimedia';
const BAIDU_DOWNLOAD_UA = 'pan.baidu.com';
const FILE_ID_PATTERN = /^\d{1,24}$/;
const DEFAULT_TIMEOUT_MS = 15_000;
const ALLOWED_DLINK_HOST_SUFFIXES = ['.baidu.com', '.baidupcs.com'] as const;

function nonRetryable(code: BaiduLinkErrorCode, message: string): BaiduLinkError {
  return new BaiduLinkError(code, message, false);
}

function retryable(code: BaiduLinkErrorCode, message: string): BaiduLinkError {
  return new BaiduLinkError(code, message, true);
}

function errorForErrno(errno: number): BaiduLinkError | undefined {
  switch (errno) {
    case 9019:
      return nonRetryable('TOKEN_EXPIRED', '百度访问凭据已过期，请重新登录');
    case 112:
      return nonRetryable('PAGE_EXPIRED', '百度下载页面已过期，请重新打开');
    case 9013:
      return nonRetryable('ACCOUNT_RESTRICTED', '百度账号暂时受限，无法获取下载直链');
    case -9:
      return nonRetryable('FILE_NOT_FOUND', '未找到可下载的百度文件');
    default:
      return undefined;
  }
}

function appendAccessToken(dlink: string, accessToken: string): string {
  let validated: URL;
  try {
    validated = new URL(dlink);
  } catch {
    throw retryable('INVALID_RESPONSE', '百度直链服务返回了无效响应');
  }
  const host = validated.hostname.toLowerCase();
  const isBaiduHost = ALLOWED_DLINK_HOST_SUFFIXES.some(
    (suffix) => host === suffix.slice(1) || host.endsWith(suffix)
  );
  if (
    validated.protocol !== 'https:' ||
    validated.username !== '' ||
    validated.password !== '' ||
    !isBaiduHost
  ) {
    // The upstream JSON is untrusted. Never forward our access token (or fetch over plaintext) to
    // a host outside Baidu's own download infrastructure.
    throw retryable('INVALID_RESPONSE', '百度直链服务返回了无效响应');
  }
  if (validated.searchParams.has('access_token')) return dlink;

  const hashIndex = dlink.indexOf('#');
  const base = hashIndex >= 0 ? dlink.slice(0, hashIndex) : dlink;
  const hash = hashIndex >= 0 ? dlink.slice(hashIndex) : '';
  const separator = base.includes('?') ? '&' : '?';
  return `${base}${separator}access_token=${encodeURIComponent(accessToken)}${hash}`;
}

/**
 * Native resolver for a Baidu "my drive" file using the logged-in account's access token.
 * Share links carry different signing parameters and are intentionally not handled here.
 */
export class BaiduLinkResolver {
  private readonly fetchImpl: BaiduFetch;
  private readonly timeoutMs: number;

  constructor(options: BaiduLinkResolverOptions) {
    this.fetchImpl = options.fetchImpl;
    this.timeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS;
  }

  async resolve(input: { fileId: string; accessToken: string }): Promise<{ url: string }> {
    const fileId = typeof input.fileId === 'string' ? input.fileId : '';
    if (!FILE_ID_PATTERN.test(fileId)) {
      throw nonRetryable('FILE_NOT_FOUND', '未找到可下载的百度文件');
    }
    const accessToken = typeof input.accessToken === 'string' ? input.accessToken.trim() : '';
    if (!accessToken) {
      throw nonRetryable('TOKEN_MISSING', '缺少百度访问凭据，请重新登录');
    }

    const endpoint = new URL(BAIDU_FILEMETAS_URL);
    endpoint.searchParams.set('method', 'filemetas');
    endpoint.searchParams.set('dlink', '1');
    endpoint.searchParams.set('fsids', `[${fileId}]`);
    endpoint.searchParams.set('access_token', accessToken);

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // One deadline covers both the fetch and reading its JSON body. Some fetch implementations
    // abort the request but not a body that already received its headers, so race the whole
    // operation against the same timer instead of clearing it after fetch resolves.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(retryable('NETWORK', '百度直链服务网络异常'));
        controller.abort();
      }, this.timeoutMs);
    });

    const work = async (): Promise<{ url: string }> => {
      let response: BaiduFetchResponse;
      try {
        response = await this.fetchImpl(endpoint.toString(), {
          method: 'GET',
          headers: {
            'User-Agent': BAIDU_DOWNLOAD_UA,
            Accept: 'application/json'
          },
          signal: controller.signal
        });
      } catch (error) {
        if (error instanceof BaiduLinkError) throw error;
        throw retryable('NETWORK', '百度直链服务网络异常');
      }

      if (!response || typeof response.ok !== 'boolean' || typeof response.json !== 'function') {
        throw retryable('INVALID_RESPONSE', '百度直链服务返回了无效响应');
      }
      if (!response.ok) {
        throw retryable('UPSTREAM', '百度直链服务暂时不可用');
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        if (error instanceof BaiduLinkError) throw error;
        throw retryable('INVALID_RESPONSE', '百度直链服务返回了无效响应');
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw retryable('INVALID_RESPONSE', '百度直链服务返回了无效响应');
      }
      const record = body as Record<string, unknown>;
      const errno = typeof record.errno === 'number' ? record.errno : Number(record.errno);
      if (!Number.isFinite(errno)) {
        throw retryable('INVALID_RESPONSE', '百度直链服务返回了无效响应');
      }
      if (errno !== 0) {
        throw errorForErrno(errno) ?? retryable('UPSTREAM', '百度直链服务暂时不可用');
      }

      const list = Array.isArray(record.list) ? record.list : [];
      const entry = list.find((item): item is Record<string, unknown> => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
        const candidate = item as Record<string, unknown>;
        return String(candidate.fs_id ?? '') === fileId;
      });
      if (!entry || typeof entry.dlink !== 'string' || !entry.dlink) {
        throw nonRetryable('FILE_NOT_FOUND', '未找到可下载的百度文件');
      }

      let finalUrl: string;
      try {
        finalUrl = appendAccessToken(entry.dlink, accessToken);
      } catch (error) {
        if (error instanceof BaiduLinkError) throw error;
        throw retryable('INVALID_RESPONSE', '百度直链服务返回了无效响应');
      }
      return { url: finalUrl };
    };

    try {
      return await Promise.race([work(), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

export interface BaiduLinkRefreshProviderOptions {
  getAccessToken(): Promise<string | undefined> | string | undefined;
  onTokenExpired?(expiredToken: string): Promise<void> | void;
  timeoutMs?: number;
}

export class BaiduLinkRefreshProvider implements LinkRefreshProvider {
  readonly panId = 'baidu' as const;

  constructor(
    private readonly resolver: Pick<BaiduLinkResolver, 'resolve'>,
    private readonly options: BaiduLinkRefreshProviderOptions
  ) {}

  canRefresh(task: DownloadTaskSnapshot): boolean {
    return canAutoRefreshBaiduTask(task);
  }

  async refresh(task: DownloadTaskSnapshot): Promise<RefreshedLink> {
    if (!canAutoRefreshBaiduTask(task) || !task.sourceRef) {
      throw nonRetryable('NOT_REFRESHABLE', '该任务不支持自动刷新下载直链');
    }
    const rawToken = await this.options.getAccessToken();
    const accessToken = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!accessToken) {
      throw nonRetryable('TOKEN_MISSING', '缺少百度访问凭据，请重新登录');
    }

    try {
      const { url } = await this.resolver.resolve({ fileId: task.sourceRef.fileId, accessToken });
      return { url, headers: { 'User-Agent': BAIDU_DOWNLOAD_UA } };
    } catch (error) {
      if (error instanceof BaiduLinkError && error.code === 'TOKEN_EXPIRED') {
        try {
          await this.options.onTokenExpired?.(accessToken);
        } catch {
          // Token invalidation is best-effort; the original TOKEN_EXPIRED result still stands.
        }
      }
      throw error;
    }
  }
}

export function invalidateStaleBaiduToken(
  store: Pick<GMStore, 'get' | 'delete'>,
  expiredToken: string
): boolean {
  if (!expiredToken) return false;
  if (store.get<string>('baidu_access_token') !== expiredToken) return false;
  store.delete('baidu_access_token');
  return true;
}
