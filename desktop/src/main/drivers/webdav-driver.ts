import type {
  DriverAuthStatus,
  DriverCapabilities,
  NativeBreadcrumb,
  NativeFileEntry,
  NativeListDirOptions,
  NativeListDirResult,
  WebDavTestResult
} from '../../shared/types';
import {
  normalizeWebDavBaseUrl,
  normalizeWebDavRootPath,
  type WebDavMountStore
} from '../store/webdav-store';
import { DriverError, type PanDriver, type ResolvedDownloadLink } from './types';
import { parseDecodedVirtualPathSegments, parseRawEncodedPathEntries } from './webdav-path';
import { MAX_WEBDAV_XML_BYTES, parseWebDavPropfindXml } from './webdav-xml';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_SAME_ORIGIN_REDIRECTS = 2;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const PROPFIND_BODY = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<d:propfind xmlns:d="DAV:">',
  '  <d:prop>',
  '    <d:displayname/>',
  '    <d:getcontentlength/>',
  '    <d:getlastmodified/>',
  '    <d:resourcetype/>',
  '    <d:getcontenttype/>',
  '  </d:prop>',
  '</d:propfind>'
].join('\n');

export interface WebDavBodyReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel?(reason?: unknown): Promise<void>;
}

export interface WebDavResponseBody {
  getReader?(): WebDavBodyReader;
  cancel?(reason?: unknown): Promise<void>;
}

export interface WebDavFetchResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  body?: WebDavResponseBody | null;
  headers?: { get(name: string): string | null } | Record<string, string | string[] | undefined>;
}

export type WebDavFetch = (url: string, init: RequestInit) => Promise<WebDavFetchResponse>;

const defaultWebDavFetch: WebDavFetch = (url, init) => fetch(url, init);

function getResponseHeader(
  headers: WebDavFetchResponse['headers'],
  name: string
): string | undefined {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    const val = headers.get(name);
    return typeof val === 'string' ? val : undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  }
  return undefined;
}

function cancelBodyQuietly(response: WebDavFetchResponse): void {
  try {
    const pending = response.body?.cancel?.();
    if (pending && typeof pending.catch === 'function') {
      pending.catch(() => {});
    }
  } catch {
    // ignore stream cancellation errors
  }
}

async function readBoundedResponseText(
  response: WebDavFetchResponse,
  maxBytes: number
): Promise<string> {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let totalBytes = 0;
    let out = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel?.();
        } catch {
          // ignore cancel errors
        }
        throw new DriverError('INVALID_RESPONSE', 'WebDAV 响应体积超出安全上限，已拒绝读取', {
          retryable: false
        });
      }
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  }

  const body = await response.text();
  if (Buffer.byteLength(body, 'utf8') > maxBytes) {
    throw new DriverError('INVALID_RESPONSE', 'WebDAV 响应体积超出安全上限，已拒绝解析', {
      retryable: false
    });
  }
  return body;
}

function normalizeVirtualPath(rawPath: string | undefined): string {
  if (rawPath === undefined || rawPath === null || rawPath === '') return '/';
  try {
    const segments = parseDecodedVirtualPathSegments(rawPath, '目录路径');
    return segments.length > 0 ? `/${segments.join('/')}` : '/';
  } catch (err) {
    throw new DriverError(
      'INVALID_PATH',
      err instanceof Error ? err.message : '目录路径不合法',
      { retryable: false }
    );
  }
}

export function buildWebDavAuthHeader(username: string, password: string): Record<string, string> {
  if (!username && !password) return {};
  const token = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  return { Authorization: `Basic ${token}` };
}

/**
 * Builds a verified same-origin WebDAV URL from:
 * - raw percent-encoded `mountBaseUrl` & `rootPath`, and
 * - an already-decoded virtual `relativePath` (never re-decoded, so literal `%` and `%20` survive).
 */
export function buildWebDavRequestUrl(
  mountBaseUrl: string,
  rootPath: string,
  relativePath: string
): string {
  let mountUrl: URL;
  let mountRootSegments: string[];
  let relSegments: string[];
  try {
    mountUrl = new URL(normalizeWebDavBaseUrl(mountBaseUrl));
    const normalizedRoot = normalizeWebDavRootPath(rootPath);
    const baseSegments = parseRawEncodedPathEntries(mountUrl.pathname, 'WebDAV 挂载路径').map(
      (entry) => entry.decoded
    );
    const rootSegments = parseRawEncodedPathEntries(normalizedRoot, '根目录路径').map(
      (entry) => entry.decoded
    );
    mountRootSegments = [...baseSegments, ...rootSegments];
    relSegments = parseDecodedVirtualPathSegments(relativePath, '路径');
  } catch (err) {
    throw new DriverError(
      'INVALID_PATH',
      err instanceof Error ? err.message : 'WebDAV 地址或路径配置无效',
      { retryable: false }
    );
  }

  const fullSegments = [...mountRootSegments, ...relSegments];
  const encodedPath =
    fullSegments.length > 0 ? `/${fullSegments.map(encodeURIComponent).join('/')}` : '/';
  const finalUrl = new URL(`${mountUrl.origin}${encodedPath}`);

  if (
    finalUrl.origin !== mountUrl.origin ||
    (finalUrl.protocol !== 'http:' && finalUrl.protocol !== 'https:') ||
    finalUrl.username ||
    finalUrl.password
  ) {
    throw new DriverError('INVALID_PATH', '目标路径超出 WebDAV 挂载范围', { retryable: false });
  }

  const encodedMountRoot =
    mountRootSegments.length > 0 ? `/${mountRootSegments.map(encodeURIComponent).join('/')}` : '';
  if (
    encodedMountRoot &&
    finalUrl.pathname !== encodedMountRoot &&
    !finalUrl.pathname.startsWith(`${encodedMountRoot}/`)
  ) {
    throw new DriverError('INVALID_PATH', '目标路径超出 WebDAV 挂载范围', { retryable: false });
  }

  return finalUrl.toString();
}

function ensureTrailingSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}

function buildBreadcrumbs(rootLabel: string, currentPath: string): NativeBreadcrumb[] {
  const breadcrumbs: NativeBreadcrumb[] = [{ label: rootLabel, path: '/' }];
  if (currentPath === '/') return breadcrumbs;
  const parts = currentPath.split('/').filter(Boolean);
  let acc = '';
  for (const part of parts) {
    acc += `/${part}`;
    breadcrumbs.push({ label: part, path: acc });
  }
  return breadcrumbs;
}

function sortEntries(
  items: NativeFileEntry[],
  orderBy: NonNullable<NativeListDirOptions['orderBy']>,
  orderDir: NonNullable<NativeListDirOptions['orderDir']>
): NativeFileEntry[] {
  const factor = orderDir === 'desc' ? -1 : 1;
  return [...items].sort((a, b) => {
    if (a.isDir !== b.isDir) {
      return a.isDir ? -1 : 1;
    }
    if (orderBy === 'size') {
      if (a.sizeBytes !== b.sizeBytes) {
        return (a.sizeBytes - b.sizeBytes) * factor;
      }
    } else if (orderBy === 'time') {
      if (a.updatedAt !== b.updatedAt) {
        return (a.updatedAt - b.updatedAt) * factor;
      }
    }
    return a.name.localeCompare(b.name, 'zh-CN', { sensitivity: 'base', numeric: true }) * factor;
  });
}

async function performPropfind(
  initialUrl: string,
  expectedOrigin: string,
  depth: '0' | '1',
  authHeaders: Record<string, string>,
  fetchImpl: WebDavFetch,
  timeoutMs: number,
  readBody: boolean
): Promise<{ status: number; body: string }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new DriverError('NETWORK', 'WebDAV 请求超时，请检查服务器状态', { retryable: true }));
    }, timeoutMs);
  });

  const execute = async (): Promise<{ status: number; body: string }> => {
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= MAX_SAME_ORIGIN_REDIRECTS; hop++) {
      const response = await fetchImpl(currentUrl, {
        method: 'PROPFIND',
        headers: {
          Depth: depth,
          'Content-Type': 'application/xml; charset=utf-8',
          Accept: 'application/xml, text/xml;q=0.9, */*;q=0.1',
          ...authHeaders
        },
        body: PROPFIND_BODY,
        redirect: 'manual',
        signal: controller.signal
      });

      if (REDIRECT_STATUSES.has(response.status)) {
        cancelBodyQuietly(response);
        const location = getResponseHeader(response.headers, 'location');
        if (!location) {
          throw new DriverError('UPSTREAM', 'WebDAV 服务器返回异常重定向', { retryable: false });
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new DriverError('FORBIDDEN', 'WebDAV 重定向地址无效，已拦截', { retryable: false });
        }
        if (
          (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') ||
          nextUrl.origin !== expectedOrigin ||
          nextUrl.username ||
          nextUrl.password
        ) {
          throw new DriverError('FORBIDDEN', 'WebDAV 重定向到非同源地址，已出于安全原因拦截', {
            retryable: false
          });
        }
        if (hop === MAX_SAME_ORIGIN_REDIRECTS) {
          throw new DriverError('UPSTREAM', 'WebDAV 重定向次数过多', { retryable: false });
        }
        currentUrl = nextUrl.toString();
        continue;
      }

      if (!readBody || (response.status !== 207 && response.status !== 200)) {
        cancelBodyQuietly(response);
        return { status: response.status, body: '' };
      }

      const contentLength = getResponseHeader(response.headers, 'content-length');
      if (contentLength && /^\d+$/.test(contentLength.trim())) {
        const declaredSize = Number(contentLength.trim());
        if (Number.isFinite(declaredSize) && declaredSize > MAX_WEBDAV_XML_BYTES) {
          cancelBodyQuietly(response);
          throw new DriverError('INVALID_RESPONSE', 'WebDAV 响应体积超出安全上限，已拒绝读取', {
            retryable: false
          });
        }
      }

      const body = await readBoundedResponseText(response, MAX_WEBDAV_XML_BYTES);
      return { status: response.status, body };
    }
    throw new DriverError('UPSTREAM', 'WebDAV 重定向次数过多', { retryable: false });
  };

  try {
    return await Promise.race([execute(), timeoutPromise]);
  } catch (err) {
    if (err instanceof DriverError) throw err;
    if (timedOut) {
      throw new DriverError('NETWORK', 'WebDAV 请求超时，请检查服务器状态', { retryable: true });
    }
    throw new DriverError('NETWORK', '无法连接到 WebDAV 服务器，请检查地址和网络', {
      retryable: true
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function testWebDavConnection(
  input: { baseUrl: string; rootPath?: string; username?: string; password?: string },
  fetchImpl: WebDavFetch = defaultWebDavFetch,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<WebDavTestResult> {
  let requestUrl: string;
  let expectedOrigin: string;
  try {
    const normalizedBase = normalizeWebDavBaseUrl(input.baseUrl);
    const normalizedRoot = normalizeWebDavRootPath(input.rootPath);
    expectedOrigin = new URL(normalizedBase).origin;
    requestUrl = ensureTrailingSlash(buildWebDavRequestUrl(normalizedBase, normalizedRoot, '/'));
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'WebDAV 地址或根目录配置无效'
    };
  }

  const authHeaders = buildWebDavAuthHeader(input.username ?? '', input.password ?? '');

  try {
    const res = await performPropfind(
      requestUrl,
      expectedOrigin,
      '0',
      authHeaders,
      fetchImpl,
      timeoutMs,
      false
    );
    if (res.status === 207 || res.status === 200) {
      return { ok: true, message: 'WebDAV 连接成功' };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, message: '认证失败，请检查用户名或密码' };
    }
    if (res.status === 404 || res.status === 405) {
      return { ok: false, message: '路径不存在或服务端未启用 WebDAV' };
    }
    return { ok: false, message: `WebDAV 服务返回异常状态（HTTP ${res.status}）` };
  } catch (err) {
    if (err instanceof DriverError && err.code === 'FORBIDDEN') {
      return { ok: false, message: '服务器尝试重定向到其他域名，已出于安全原因拦截' };
    }
    return { ok: false, message: '无法连接到 WebDAV 服务器，请检查地址和网络' };
  }
}

export interface WebDavDriverOptions {
  mountId: string;
  store: WebDavMountStore;
  fetchImpl?: WebDavFetch;
  timeoutMs?: number;
}

export class WebDavDriver implements PanDriver {
  readonly id: string;
  readonly mountId: string;
  readonly capabilities: DriverCapabilities = {
    browse: true,
    search: true,
    directDownload: true,
    shareResolve: false,
    authKind: 'basic'
  };

  private readonly store: WebDavMountStore;
  private readonly fetchImpl: WebDavFetch;
  private readonly timeoutMs: number;
  private readonly fallbackName: string;

  constructor(options: WebDavDriverOptions) {
    this.mountId = options.mountId;
    this.id = `webdav:${options.mountId}`;
    this.store = options.store;
    this.fetchImpl = options.fetchImpl ?? defaultWebDavFetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fallbackName = options.store.getPublic(options.mountId)?.name ?? 'WebDAV';
  }

  get name(): string {
    return this.store.getPublic(this.mountId)?.name ?? this.fallbackName;
  }

  async getAuthStatus(): Promise<DriverAuthStatus> {
    const creds = this.store.getCredentials(this.mountId);
    if (!creds) {
      return { authenticated: false, mode: 'native', detail: '挂载配置不存在' };
    }
    return { authenticated: true, mode: 'native', detail: creds.mount.baseUrl };
  }

  async listDir(options: NativeListDirOptions = {}): Promise<NativeListDirResult> {
    const creds = this.store.getCredentials(this.mountId);
    if (!creds) {
      throw new DriverError('NOT_FOUND', 'WebDAV 挂载配置不存在', { retryable: false });
    }

    const { mount, password } = creds;
    const currentPath = normalizeVirtualPath(options.path);
    const requestUrl = ensureTrailingSlash(
      buildWebDavRequestUrl(mount.baseUrl, mount.rootPath, currentPath)
    );
    const expectedOrigin = new URL(normalizeWebDavBaseUrl(mount.baseUrl)).origin;
    const authHeaders = buildWebDavAuthHeader(mount.username, password);

    const res = await performPropfind(
      requestUrl,
      expectedOrigin,
      '1',
      authHeaders,
      this.fetchImpl,
      this.timeoutMs,
      true
    );

    if (res.status === 401 || res.status === 403) {
      throw new DriverError('AUTH_REQUIRED', '认证失败，请检查 WebDAV 用户名或密码', {
        retryable: false
      });
    }
    if (res.status === 404 || res.status === 405) {
      throw new DriverError('NOT_FOUND', '路径不存在或服务端未启用 WebDAV', { retryable: false });
    }
    if (res.status === 429) {
      throw new DriverError('RATE_LIMITED', '请求过于频繁，请稍后重试', { retryable: true });
    }
    if (res.status !== 207 && res.status !== 200) {
      throw new DriverError('UPSTREAM', `WebDAV 目录读取失败（HTTP ${res.status}）`, {
        retryable: res.status >= 500
      });
    }

    let items = parseWebDavPropfindXml(res.body, {
      driverId: this.id,
      mountBaseUrl: mount.baseUrl,
      rootPath: mount.rootPath,
      currentPath
    });

    const query = options.query?.trim().toLowerCase() ?? '';
    if (query) {
      items = items.filter((entry) => entry.name.toLowerCase().includes(query));
    }

    const orderBy = options.orderBy ?? 'name';
    const orderDir = options.orderDir ?? 'asc';
    items = sortEntries(items, orderBy, orderDir);

    return {
      driverId: this.id,
      path: currentPath,
      breadcrumbs: buildBreadcrumbs(mount.name, currentPath),
      items,
      hasMore: false
    };
  }

  async getDownloadLink(entry: NativeFileEntry): Promise<ResolvedDownloadLink> {
    if (entry.isDir) {
      throw new DriverError('UNSUPPORTED', '暂不支持直接下载整个 WebDAV 文件夹，请进入目录选择文件', {
        retryable: false
      });
    }

    const creds = this.store.getCredentials(this.mountId);
    if (!creds) {
      throw new DriverError('NOT_FOUND', 'WebDAV 挂载配置不存在', { retryable: false });
    }

    const { mount, password } = creds;
    const url = buildWebDavRequestUrl(mount.baseUrl, mount.rootPath, entry.path);
    const segments = entry.path.split('/').filter(Boolean);
    const fallbackName = segments[segments.length - 1] ?? 'download';

    return {
      url,
      filename: entry.name.trim() || fallbackName,
      ...(entry.sizeBytes > 0 ? { sizeBytes: entry.sizeBytes } : {}),
      headers: buildWebDavAuthHeader(mount.username, password)
    };
  }
}
