import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';

export interface ProbeResult {
  finalUrl: string;
  totalBytes: number; // -1 表示未知长度；0 表示 0 字节空文件
  supportsRange: boolean;
  suggestedFilename?: string;
  etag?: string;
  lastModified?: string;
  statusCode: number;
}

export interface ProbeOptions {
  signal?: AbortSignal;
  maxRedirects?: number;
  timeoutMs?: number;
}

export interface OpenHttpStreamOptions {
  signal?: AbortSignal;
  maxRedirects?: number;
  timeoutMs?: number;
}

export interface OpenHttpStreamResult {
  req: ClientRequest;
  res: IncomingMessage;
  finalUrl: string;
  finalHeaders: Record<string, string>;
  statusCode: number;
  headers: IncomingMessage['headers'];
}

export class DownloadHttpError extends Error {
  readonly statusCode: number;
  readonly code: 'LINK_EXPIRED' | 'HTTP_ERROR';

  constructor(message: string, statusCode: number, code?: 'LINK_EXPIRED' | 'HTTP_ERROR') {
    super(message);
    this.name = 'DownloadHttpError';
    this.statusCode = statusCode;
    this.code =
      code ?? (statusCode === 403 || statusCode === 410 ? 'LINK_EXPIRED' : 'HTTP_ERROR');
  }
}

const DEFAULT_MAX_REDIRECTS = 8;
const DEFAULT_TIMEOUT_MS = 20_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string };
  return e.name === 'AbortError' || e.code === 'ABORT_ERR';
}

export function validateHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported protocol "${parsed.protocol}": only http: and https: are allowed`);
  }
  return parsed;
}

function getHeaderString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return undefined;
}

export function parseContentLength(headerValue?: string | string[]): number {
  const raw = getHeaderString(headerValue)?.trim();
  if (!raw || !/^\d+$/.test(raw)) {
    return -1;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : -1;
}

export function parseContentRangeTotal(headerValue?: string | string[]): number | null {
  const raw = getHeaderString(headerValue)?.trim();
  if (!raw) return null;

  const rangeMatch = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(raw);
  if (rangeMatch) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    const total = Number(rangeMatch[3]);
    if (
      Number.isSafeInteger(start) &&
      Number.isSafeInteger(end) &&
      Number.isSafeInteger(total) &&
      start <= end &&
      end < total
    ) {
      return total;
    }
    return null;
  }

  return null;
}

export function isZeroByteContentRange(headerValue?: string | string[]): boolean {
  const raw = getHeaderString(headerValue)?.trim();
  if (!raw) return false;
  return /^bytes\s+\*\/0$/i.test(raw);
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseContentDispositionFilename(
  headerValue?: string | string[]
): string | undefined {
  const raw = getHeaderString(headerValue);
  if (!raw) return undefined;

  // Prefer RFC 5987 filename*=charset'lang'value
  const extMatch = /filename\*\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(raw);
  if (extMatch) {
    const rawExt = (extMatch[1] ?? extMatch[2] ?? '').trim();
    const parts = rawExt.split("'");
    const encoded = parts.length >= 3 ? parts.slice(2).join("'") : rawExt;
    const decoded = safeDecodeURIComponent(encoded).trim();
    if (decoded) {
      return decoded;
    }
  }

  // Fallback: filename="..." or filename=...
  const quotedMatch = /filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(raw);
  if (quotedMatch) {
    const unescaped = quotedMatch[1].replace(/\\(.)/g, '$1').trim();
    if (unescaped) {
      return safeDecodeURIComponent(unescaped);
    }
  }

  const bareMatch = /filename\s*=\s*([^;\r\n]+)/i.exec(raw);
  if (bareMatch) {
    const value = bareMatch[1].trim().replace(/^["']|["']$/g, '').trim();
    if (value) {
      return safeDecodeURIComponent(value);
    }
  }

  return undefined;
}

export function extractFilenameFromUrl(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter((s) => s.length > 0);
    if (segments.length === 0) return undefined;
    const last = safeDecodeURIComponent(segments[segments.length - 1]).trim();
    return last || undefined;
  } catch {
    return undefined;
  }
}

function normalizeHeaders(
  input: Record<string, string> | undefined,
  rangeValue?: string | null
): Record<string, string> {
  const out: Record<string, string> = {};
  if (input) {
    for (const [k, v] of Object.entries(input)) {
      if (v === undefined || v === null) continue;
      const lower = k.toLowerCase();
      if (lower === 'host') continue;
      if (rangeValue !== undefined && lower === 'range') continue;
      out[k] = String(v);
    }
  }
  if (typeof rangeValue === 'string') {
    out.Range = rangeValue;
  }
  return out;
}

export function filterHeadersForOrigin(
  headers: Record<string, string>,
  originalUrl: string,
  targetUrl: string
): Record<string, string> {
  const from = validateHttpUrl(originalUrl);
  const to = validateHttpUrl(targetUrl);
  return buildRedirectHeaders(headers, from, to);
}

function buildRedirectHeaders(
  currentHeaders: Record<string, string>,
  fromUrl: URL,
  toUrl: URL
): Record<string, string> {
  const sameOrigin = fromUrl.origin === toUrl.origin;
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(currentHeaders)) {
    const lower = k.toLowerCase();
    if (lower === 'host') continue;
    if (!sameOrigin && (lower === 'authorization' || lower === 'cookie')) {
      continue;
    }
    next[k] = v;
  }
  return next;
}

export function destroyHttpStream(req: ClientRequest, res?: IncomingMessage): void {
  if (res) {
    if (res.listenerCount('error') === 0) {
      res.on('error', () => undefined);
    }
    res.destroy();
  }
  if (req.listenerCount('error') === 0) {
    req.on('error', () => undefined);
  }
  req.destroy();
}

function singleHttpRequest(
  targetUrl: URL,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<{ req: ClientRequest; res: IncomingMessage }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError(signal.reason));
      return;
    }

    const reqFn = targetUrl.protocol === 'https:' ? httpsRequest : httpRequest;
    let settled = false;

    const req = reqFn(
      targetUrl,
      {
        method: 'GET',
        headers
      },
      (res) => {
        if (settled) {
          destroyHttpStream(req, res);
          return;
        }
        settled = true;
        // Attach persistent noop error guards BEFORE removing onError so there is
        // never a zero-listener microtask gap before the caller binds its handlers.
        req.on('error', () => undefined);
        res.on('error', () => undefined);
        cleanup();
        req.setTimeout(0);
        resolve({ req, res });
      }
    );

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      req.on('error', () => undefined);
      cleanup();
      const abortErr = createAbortError(signal?.reason);
      req.destroy();
      reject(abortErr);
    };

    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      req.on('error', () => undefined);
      cleanup();
      reject(err);
    };

    const onTimeout = (): void => {
      if (settled) return;
      req.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`));
    };

    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
      req.removeListener('error', onError);
      req.removeListener('timeout', onTimeout);
    };

    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, onTimeout);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', onError);
    req.end();
  });
}

export async function openHttpStream(
  url: string,
  headers?: Record<string, string>,
  options: OpenHttpStreamOptions = {}
): Promise<OpenHttpStreamResult> {
  let currentUrl = validateHttpUrl(url);
  let currentHeaders = normalizeHeaders(headers);
  const maxRedirects = Math.max(0, Math.floor(options.maxRedirects ?? DEFAULT_MAX_REDIRECTS));
  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    const { req, res } = await singleHttpRequest(
      currentUrl,
      currentHeaders,
      options.signal,
      timeoutMs
    );
    const statusCode = res.statusCode ?? 0;
    const location = getHeaderString(res.headers.location);

    if (REDIRECT_STATUSES.has(statusCode) && location) {
      destroyHttpStream(req, res);
      if (redirects === maxRedirects) {
        throw new Error(`Too many redirects (exceeded ${maxRedirects})`);
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new Error(`Invalid redirect location: ${location}`);
      }
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new Error(`Unsupported redirect protocol "${nextUrl.protocol}"`);
      }
      currentHeaders = buildRedirectHeaders(currentHeaders, currentUrl, nextUrl);
      currentUrl = nextUrl;
      continue;
    }

    return {
      req,
      res,
      finalUrl: currentUrl.toString(),
      finalHeaders: { ...currentHeaders },
      statusCode,
      headers: res.headers
    };
  }

  throw new Error(`Too many redirects (exceeded ${maxRedirects})`);
}

async function fetchProbeResponse(
  url: string,
  headers: Record<string, string> | undefined,
  includeRange: boolean,
  options: ProbeOptions
): Promise<{
  finalUrl: string;
  finalHeaders: Record<string, string>;
  statusCode: number;
  headers: IncomingMessage['headers'];
}> {
  const reqHeaders = normalizeHeaders(headers, includeRange ? 'bytes=0-0' : null);
  const stream = await openHttpStream(url, reqHeaders, options);
  // Immediately release both response and request without reading body
  destroyHttpStream(stream.req, stream.res);
  return {
    finalUrl: stream.finalUrl,
    finalHeaders: stream.finalHeaders,
    statusCode: stream.statusCode,
    headers: stream.headers
  };
}

function resolveSuggestedFilename(
  headers: IncomingMessage['headers'],
  finalUrl: string
): string | undefined {
  return (
    parseContentDispositionFilename(headers['content-disposition']) ??
    extractFilenameFromUrl(finalUrl)
  );
}

export async function probeUrl(
  url: string,
  headers?: Record<string, string>,
  options: ProbeOptions = {}
): Promise<ProbeResult> {
  validateHttpUrl(url);

  const first = await fetchProbeResponse(url, headers, true, options);
  const status = first.statusCode;

  if (status === 403 || status === 410) {
    throw new DownloadHttpError(`HTTP ${status}: download link expired or forbidden`, status, 'LINK_EXPIRED');
  }

  const firstSuggested = resolveSuggestedFilename(first.headers, first.finalUrl);
  const firstEtag = getHeaderString(first.headers.etag);
  const firstLastMod = getHeaderString(first.headers['last-modified']);

  // 206 Partial Content
  if (status === 206) {
    const total = parseContentRangeTotal(first.headers['content-range']);
    if (total !== null) {
      return {
        finalUrl: first.finalUrl,
        totalBytes: total,
        supportsRange: true,
        suggestedFilename: firstSuggested,
        etag: firstEtag,
        lastModified: firstLastMod,
        statusCode: 206
      };
    }

    // 206 without valid Content-Range: NEVER trust Content-Length: 1 as total size.
    // Fallback to a probe without Range header (using post-redirect headers) and disable range mode.
    const fallback = await fetchProbeResponse(first.finalUrl, first.finalHeaders, false, options);
    if (fallback.statusCode === 403 || fallback.statusCode === 410) {
      throw new DownloadHttpError(
        `HTTP ${fallback.statusCode}: download link expired or forbidden`,
        fallback.statusCode,
        'LINK_EXPIRED'
      );
    }
    if (fallback.statusCode < 200 || fallback.statusCode >= 300) {
      throw new DownloadHttpError(`HTTP ${fallback.statusCode}`, fallback.statusCode, 'HTTP_ERROR');
    }

    return {
      finalUrl: fallback.finalUrl,
      totalBytes: parseContentLength(fallback.headers['content-length']),
      supportsRange: false,
      suggestedFilename: resolveSuggestedFilename(fallback.headers, fallback.finalUrl) ?? firstSuggested,
      etag: getHeaderString(fallback.headers.etag) ?? firstEtag,
      lastModified: getHeaderString(fallback.headers['last-modified']) ?? firstLastMod,
      statusCode: fallback.statusCode
    };
  }

  // 416 Range Not Satisfiable
  if (status === 416) {
    if (isZeroByteContentRange(first.headers['content-range'])) {
      return {
        finalUrl: first.finalUrl,
        totalBytes: 0,
        supportsRange: false,
        suggestedFilename: firstSuggested,
        etag: firstEtag,
        lastModified: firstLastMod,
        statusCode: 416
      };
    }

    // Non-empty resource where server rejected Range: bytes=0-0 -> fallback without Range
    const fallback = await fetchProbeResponse(first.finalUrl, first.finalHeaders, false, options);
    if (fallback.statusCode === 403 || fallback.statusCode === 410) {
      throw new DownloadHttpError(
        `HTTP ${fallback.statusCode}: download link expired or forbidden`,
        fallback.statusCode,
        'LINK_EXPIRED'
      );
    }
    if (fallback.statusCode < 200 || fallback.statusCode >= 300) {
      throw new DownloadHttpError(`HTTP ${fallback.statusCode}`, fallback.statusCode, 'HTTP_ERROR');
    }

    return {
      finalUrl: fallback.finalUrl,
      totalBytes: parseContentLength(fallback.headers['content-length']),
      supportsRange: false,
      suggestedFilename: resolveSuggestedFilename(fallback.headers, fallback.finalUrl) ?? firstSuggested,
      etag: getHeaderString(fallback.headers.etag) ?? firstEtag,
      lastModified: getHeaderString(fallback.headers['last-modified']) ?? firstLastMod,
      statusCode: fallback.statusCode
    };
  }

  // Reject any non-2xx status (e.g. 302 without Location, 304, 4xx, 5xx)
  if (status < 200 || status >= 300) {
    throw new DownloadHttpError(`HTTP ${status}`, status, 'HTTP_ERROR');
  }

  // 200 OK (or other 2xx): server ignored Range: bytes=0-0, safely disable multi-range splitting
  const totalBytes = parseContentLength(first.headers['content-length']);
  return {
    finalUrl: first.finalUrl,
    totalBytes,
    supportsRange: false,
    suggestedFilename: firstSuggested,
    etag: firstEtag,
    lastModified: firstLastMod,
    statusCode: status
  };
}
