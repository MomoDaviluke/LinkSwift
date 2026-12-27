import {
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Readable } from 'node:stream';
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  type BrotliDecompress,
  type Gunzip,
  type Inflate
} from 'node:zlib';

export interface CookieBridge {
  getCookieHeader(url: string): Promise<string>;
  applySetCookie(url: string, setCookieHeaders: string[]): Promise<void>;
}

export interface GmXhrRequestPayload {
  requestId: string;
  method?: string;
  url: string;
  headers?: Record<string, string | string[]>;
  data?: string | Uint8Array | null;
  responseType?: '' | 'text' | 'json' | 'arraybuffer' | 'blob';
  timeout?: number;
  anonymous?: boolean;
}

export type GmXhrEventType =
  | 'loadstart'
  | 'readystatechange'
  | 'progress'
  | 'load'
  | 'error'
  | 'timeout'
  | 'abort';

export interface GmXhrEvent {
  type: GmXhrEventType;
  requestId: string;
  readyState?: number;
  status?: number;
  statusText?: string;
  finalUrl?: string;
  responseHeaders?: string;
  responseText?: string;
  responseJson?: unknown;
  responseBytes?: Uint8Array;
  contentType?: string;
  lengthComputable?: boolean;
  loaded?: number;
  total?: number;
  error?: string;
}

export interface GmXhrServiceOptions {
  maxRedirects?: number;
  defaultTimeoutMs?: number;
  maxResponseBytes?: number;
}

type Decompressor = Gunzip | Inflate | BrotliDecompress;

interface ActiveRequestState {
  requestId: string;
  ownerId?: string;
  currentUrl: string;
  aborted: boolean;
  settled: boolean;
  req?: ClientRequest;
  res?: IncomingMessage;
  decompressor?: Decompressor;
  timer?: ReturnType<typeof setTimeout>;
  emit: (event: GmXhrEvent) => void;
}

const DEFAULT_MAX_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const VALID_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CRLF_RE = /[\r\n\0]+/g;

function sanitizeHeaderValue(value: string): string {
  return value.replace(CONTROL_CRLF_RE, '');
}

function parseHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported protocol "${parsed.protocol}": only http: and https: are allowed`
    );
  }
  return parsed;
}

function formatRawHeaders(rawHeaders: string[]): string {
  const lines: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`);
  }
  return lines.length > 0 ? `${lines.join('\r\n')}\r\n` : '';
}

function parseCookiePairs(header?: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!header) return map;
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (!key) continue;
    map.set(key, value);
  }
  return map;
}

export function mergeCookieHeaders(
  sessionCookieHeader: string,
  explicitCookieHeader?: string
): string {
  const merged = parseCookiePairs(sanitizeHeaderValue(sessionCookieHeader));
  const explicit = parseCookiePairs(
    explicitCookieHeader ? sanitizeHeaderValue(explicitCookieHeader) : undefined
  );

  for (const [key, value] of explicit.entries()) {
    if (value !== '') {
      merged.set(key, value);
    } else if (!merged.has(key) || !merged.get(key)) {
      // Preserve non-empty session cookies (e.g. HttpOnly __pugs) when explicit value is empty.
      continue;
    }
  }

  return Array.from(merged.entries())
    .filter(([, value]) => value !== '')
    .map(([key, value]) => `${key}=${value}`)
    .join('; ');
}

function getHeaderString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return undefined;
}

interface SanitizedHeaders {
  headers: Record<string, string | string[]>;
  suppressed: Set<string>;
  explicitCookieKey: string | null;
}

function sanitizeIncomingHeaders(
  input?: Record<string, string | string[]>
): SanitizedHeaders {
  const headers: Record<string, string | string[]> = {};
  const suppressed = new Set<string>();
  let explicitCookieKey: string | null = null;

  if (!input || typeof input !== 'object') {
    return { headers, suppressed, explicitCookieKey };
  }

  for (const [rawKey, rawVal] of Object.entries(input)) {
    const key = rawKey.trim();
    if (!key || !VALID_HEADER_NAME_RE.test(key)) continue;
    const lower = key.toLowerCase();
    if (lower === 'host') continue;

    if (Array.isArray(rawVal)) {
      const cleaned = rawVal
        .map((item) => sanitizeHeaderValue(String(item ?? '')))
        .filter((item) => item.length > 0);
      if (cleaned.length === 0) {
        suppressed.add(lower);
        deleteHeaderCaseInsensitive(headers, lower);
      } else {
        deleteHeaderCaseInsensitive(headers, lower);
        headers[key] = cleaned;
        if (lower === 'cookie') {
          explicitCookieKey = key;
        }
      }
      continue;
    }

    if (rawVal === undefined || rawVal === null) continue;
    const cleaned = sanitizeHeaderValue(String(rawVal));
    if (cleaned === '') {
      // Explicit empty string suppresses default header (e.g. { Origin: "", Referer: "" })
      suppressed.add(lower);
      deleteHeaderCaseInsensitive(headers, lower);
      if (lower === 'cookie') {
        explicitCookieKey = null;
      }
      continue;
    }

    deleteHeaderCaseInsensitive(headers, lower);
    headers[key] = cleaned;
    if (lower === 'cookie') {
      explicitCookieKey = key;
    }
  }

  return { headers, suppressed, explicitCookieKey };
}

function hasHeaderCaseInsensitive(
  headers: Record<string, string | string[]>,
  lowerName: string
): boolean {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerName) return true;
  }
  return false;
}

function deleteHeaderCaseInsensitive(
  headers: Record<string, string | string[]>,
  lowerName: string
): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerName) {
      delete headers[key];
    }
  }
}

function toBodyBuffer(data?: string | Uint8Array | null): Buffer | null {
  if (data === undefined || data === null) return null;
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(String(data), 'utf8');
}

function safeDestroyStreams(state: ActiveRequestState): void {
  if (state.decompressor) {
    if (state.decompressor.listenerCount('error') === 0) {
      state.decompressor.on('error', () => undefined);
    }
    state.decompressor.destroy();
    state.decompressor = undefined;
  }
  if (state.res) {
    if (state.res.listenerCount('error') === 0) {
      state.res.on('error', () => undefined);
    }
    state.res.destroy();
    state.res = undefined;
  }
  if (state.req) {
    if (state.req.listenerCount('error') === 0) {
      state.req.on('error', () => undefined);
    }
    state.req.destroy();
    state.req = undefined;
  }
}

export class GmXhrService {
  private readonly cookieBridge?: CookieBridge;
  private readonly maxRedirects: number;
  private readonly defaultTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly active = new Map<string, ActiveRequestState>();

  constructor(cookieBridge?: CookieBridge, options: GmXhrServiceOptions = {}) {
    this.cookieBridge = cookieBridge;
    this.maxRedirects = Math.max(0, Math.floor(options.maxRedirects ?? DEFAULT_MAX_REDIRECTS));
    this.defaultTimeoutMs = Math.max(0, Math.floor(options.defaultTimeoutMs ?? 60_000));
    this.maxResponseBytes = options.maxResponseBytes ?? 32 * 1024 * 1024;
  }

  get activeCount(): number {
    return this.active.size;
  }

  send(
    payload: GmXhrRequestPayload,
    emit: (event: GmXhrEvent) => void,
    ownerId?: string
  ): void {
    const requestId = String(payload.requestId || '');
    if (!requestId) {
      emit({ type: 'error', requestId: '', error: 'Missing requestId' });
      return;
    }

    // Abort any existing request reusing the same id
    if (this.active.has(requestId)) {
      this.abort(requestId);
    }

    let initialUrl: URL;
    try {
      initialUrl = parseHttpUrl(payload.url);
    } catch (err) {
      emit({
        type: 'error',
        requestId,
        error: err instanceof Error ? err.message : String(err)
      });
      return;
    }

    const state: ActiveRequestState = {
      requestId,
      ownerId,
      currentUrl: initialUrl.toString(),
      aborted: false,
      settled: false,
      emit
    };
    this.active.set(requestId, state);

    const timeoutMs =
      typeof payload.timeout === 'number' && Number.isFinite(payload.timeout) && payload.timeout > 0
        ? Math.floor(payload.timeout)
        : this.defaultTimeoutMs;

    if (timeoutMs > 0) {
      state.timer = setTimeout(() => {
        if (state.aborted || state.settled) return;
        state.settled = true;
        this.cleanupState(state);
        state.emit({
          type: 'timeout',
          requestId,
          finalUrl: state.currentUrl,
          error: `Request timed out after ${timeoutMs}ms`
        });
      }, timeoutMs);
      state.timer.unref?.();
    }

    state.emit({ type: 'loadstart', requestId });
    if (state.aborted || state.settled) {
      this.cleanupState(state);
      return;
    }

    void this.executeRequest(state, payload, initialUrl);
  }

  abort(requestId: string): boolean {
    const state = this.active.get(requestId);
    if (!state) return false;
    if (state.aborted || state.settled) {
      this.active.delete(requestId);
      return false;
    }

    state.aborted = true;
    state.settled = true;
    this.cleanupState(state);
    state.emit({ type: 'abort', requestId, finalUrl: state.currentUrl });
    return true;
  }

  abortAllForOwner(ownerId: string): void {
    for (const [id, state] of this.active.entries()) {
      if (state.ownerId === ownerId) {
        this.abort(id);
      }
    }
  }

  abortAll(): void {
    for (const id of Array.from(this.active.keys())) {
      this.abort(id);
    }
  }

  private cleanupState(state: ActiveRequestState): void {
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    safeDestroyStreams(state);
    if (this.active.get(state.requestId) === state) {
      this.active.delete(state.requestId);
    }
  }

  private failState(state: ActiveRequestState, err: unknown, finalUrl?: string): void {
    if (state.aborted || state.settled) return;
    state.settled = true;
    this.cleanupState(state);
    state.emit({
      type: 'error',
      requestId: state.requestId,
      finalUrl: finalUrl ?? state.currentUrl,
      error: err instanceof Error ? err.message : String(err)
    });
  }

  private async executeRequest(
    state: ActiveRequestState,
    payload: GmXhrRequestPayload,
    initialUrl: URL
  ): Promise<void> {
    const anonymous = payload.anonymous === true;
    const responseType = payload.responseType ?? '';
    let method = (payload.method || 'GET').trim().toUpperCase() || 'GET';
    let currentUrl = new URL(initialUrl.toString());
    let preservedHash = currentUrl.hash;
    let bodyBuffer = toBodyBuffer(payload.data);

    const { headers: baseHeaders, suppressed, explicitCookieKey } = sanitizeIncomingHeaders(
      payload.headers
    );
    const currentHeaders: Record<string, string | string[]> = { ...baseHeaders };
    let hasExplicitCookie = explicitCookieKey !== null;

    try {
      for (let redirects = 0; redirects <= this.maxRedirects; redirects++) {
        if (state.aborted || state.settled) return;
        state.currentUrl = currentUrl.toString();

        const hopHeaders: OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(currentHeaders)) {
          hopHeaders[k] = Array.isArray(v) ? [...v] : v;
        }

        if (
          !suppressed.has('accept-encoding') &&
          !hasHeaderCaseInsensitive(currentHeaders, 'accept-encoding')
        ) {
          hopHeaders['Accept-Encoding'] = 'gzip, deflate, br';
        }

        if (
          bodyBuffer !== null &&
          !suppressed.has('content-length') &&
          !hasHeaderCaseInsensitive(currentHeaders, 'content-length')
        ) {
          hopHeaders['Content-Length'] = String(bodyBuffer.byteLength);
        }

        if (!anonymous && this.cookieBridge && !suppressed.has('cookie')) {
          const sessionCookieHeader = await this.cookieBridge.getCookieHeader(currentUrl.toString());
          if (state.aborted || state.settled) return;
          if (hasExplicitCookie) {
            let explicitCookieStr = '';
            for (const [k, v] of Object.entries(hopHeaders)) {
              if (k.toLowerCase() === 'cookie') {
                explicitCookieStr = Array.isArray(v)
                  ? v.map((item) => String(item ?? '')).join('; ')
                  : String(v ?? '');
                delete hopHeaders[k];
              }
            }
            const mergedCookie = mergeCookieHeaders(sessionCookieHeader, explicitCookieStr);
            if (mergedCookie) {
              hopHeaders.Cookie = mergedCookie;
            }
          } else {
            const sanitizedCookie = sanitizeHeaderValue(sessionCookieHeader).trim();
            if (sanitizedCookie) {
              hopHeaders.Cookie = sanitizedCookie;
            }
          }
        }

        const { req, res } = await this.performSingleHop(
          state,
          currentUrl,
          method,
          hopHeaders,
          bodyBuffer
        );

        if (state.aborted || state.settled) {
          safeDestroyStreams(state);
          return;
        }

        const setCookies = res.headers['set-cookie'];
        if (!anonymous && this.cookieBridge && Array.isArray(setCookies) && setCookies.length > 0) {
          await this.cookieBridge.applySetCookie(currentUrl.toString(), setCookies);
          if (state.aborted || state.settled) {
            safeDestroyStreams(state);
            return;
          }
        }

        const status = res.statusCode ?? 0;
        const location = getHeaderString(res.headers.location);

        if (REDIRECT_STATUSES.has(status) && location) {
          safeDestroyStreams(state);

          if (redirects === this.maxRedirects) {
            this.failState(
              state,
              new Error(`Too many redirects (exceeded ${this.maxRedirects})`),
              currentUrl.toString()
            );
            return;
          }

          let nextUrl: URL;
          try {
            nextUrl = parseHttpUrl(new URL(location, currentUrl).toString());
          } catch (err) {
            this.failState(state, err, currentUrl.toString());
            return;
          }

          if (nextUrl.hash) {
            preservedHash = nextUrl.hash;
          } else if (preservedHash) {
            nextUrl.hash = preservedHash;
          }

          // Strip sensitive headers on cross-origin redirects
          if (currentUrl.origin !== nextUrl.origin) {
            deleteHeaderCaseInsensitive(currentHeaders, 'authorization');
            deleteHeaderCaseInsensitive(currentHeaders, 'cookie');
            hasExplicitCookie = false;
          }

          // Adjust HTTP method & body per RFC 9110 redirect semantics (303 preserves HEAD)
          if (
            (status === 303 && method !== 'GET' && method !== 'HEAD') ||
            ((status === 301 || status === 302) && method === 'POST')
          ) {
            method = 'GET';
            bodyBuffer = null;
            deleteHeaderCaseInsensitive(currentHeaders, 'content-length');
            deleteHeaderCaseInsensitive(currentHeaders, 'content-type');
            deleteHeaderCaseInsensitive(currentHeaders, 'transfer-encoding');
          }

          currentUrl = nextUrl;
          state.currentUrl = currentUrl.toString();
          continue;
        }

        // Final non-redirect response
        if (preservedHash && !currentUrl.hash) {
          currentUrl.hash = preservedHash;
        }
        const finalUrl = currentUrl.toString();
        state.currentUrl = finalUrl;
        const statusText = res.statusMessage ?? '';
        const responseHeaders = formatRawHeaders(res.rawHeaders);
        const contentType = getHeaderString(res.headers['content-type']) ?? '';

        // Emit readyState === 2 (HEADERS_RECEIVED) synchronously before reading body
        state.emit({
          type: 'readystatechange',
          requestId: state.requestId,
          readyState: 2,
          status,
          statusText,
          finalUrl,
          responseHeaders
        });

        // If caller aborted synchronously in readyState === 2 (e.g. base.getFinal), stop cleanly
        if (state.aborted || state.settled) {
          safeDestroyStreams(state);
          return;
        }

        await this.readResponseBody(
          state,
          req,
          res,
          method,
          responseType,
          status,
          statusText,
          finalUrl,
          responseHeaders,
          contentType
        );
        return;
      }
    } catch (err) {
      this.failState(state, err, currentUrl.toString());
    }
  }

  private performSingleHop(
    state: ActiveRequestState,
    targetUrl: URL,
    method: string,
    headers: OutgoingHttpHeaders,
    body: Buffer | null
  ): Promise<{ req: ClientRequest; res: IncomingMessage }> {
    return new Promise((resolve, reject) => {
      if (state.aborted || state.settled) {
        reject(new Error('Aborted'));
        return;
      }

      const reqFn = targetUrl.protocol === 'https:' ? httpsRequest : httpRequest;
      let resolved = false;

      const req = reqFn(
        targetUrl,
        {
          method,
          headers
        },
        (res) => {
          // Immediately bind res error guard on the very first line so there is zero uncaught window
          // (including while async cookieBridge.applySetCookie is in flight).
          res.on('error', (err) => {
            if (state.res === res) {
              this.failState(state, err, state.currentUrl);
            }
          });

          if (resolved || state.aborted || state.settled) {
            res.destroy();
            return;
          }

          resolved = true;
          state.res = res;
          req.removeListener('error', onError);
          req.on('error', (err) => {
            if (state.req !== req) return;
            this.failState(state, err, state.currentUrl);
          });
          resolve({ req, res });
        }
      );

      state.req = req;

      const onError = (err: Error): void => {
        if (resolved) return;
        resolved = true;
        reject(err);
      };

      req.on('error', onError);

      if (body !== null && body.byteLength > 0) {
        req.write(body);
      }
      req.end();
    });
  }

  private readResponseBody(
    state: ActiveRequestState,
    _req: ClientRequest,
    res: IncomingMessage,
    method: string,
    responseType: '' | 'text' | 'json' | 'arraybuffer' | 'blob',
    status: number,
    statusText: string,
    finalUrl: string,
    responseHeaders: string,
    contentType: string
  ): Promise<void> {
    return new Promise((resolve) => {
      // Detect stream errors or premature peer close that occurred during async Set-Cookie persistence
      if (res.errored) {
        this.failState(state, res.errored, finalUrl);
        resolve();
        return;
      }
      if ((res.destroyed && !res.complete) || res.aborted) {
        this.failState(state, new Error('Response stream closed prematurely'), finalUrl);
        resolve();
        return;
      }

      const encoding = (getHeaderString(res.headers['content-encoding']) ?? '')
        .trim()
        .toLowerCase();
      const rawContentLength = getHeaderString(res.headers['content-length']);
      const parsedTotal =
        rawContentLength && /^\d+$/.test(rawContentLength.trim())
          ? Number(rawContentLength.trim())
          : 0;
      const isCompressed =
        method !== 'HEAD' &&
        status !== 204 &&
        status !== 304 &&
        (encoding === 'gzip' || encoding === 'x-gzip' || encoding === 'deflate' || encoding === 'br');

      const lengthComputable = !isCompressed && parsedTotal > 0;
      const total = lengthComputable ? parsedTotal : 0;

      const onError = (err: Error): void => {
        if (!state.aborted && !state.settled) {
          this.failState(state, err, finalUrl);
        }
        resolve();
      };

      const onPrematureClose = (): void => {
        if (!state.aborted && !state.settled) {
          this.failState(state, new Error('Response stream closed prematurely'), finalUrl);
        }
        resolve();
      };

      let stream: Readable = res;
      if (isCompressed) {
        let decompressor: Decompressor;
        if (encoding === 'br') {
          decompressor = createBrotliDecompress();
        } else if (encoding === 'deflate') {
          decompressor = createInflate();
        } else {
          decompressor = createGunzip();
        }
        state.decompressor = decompressor;
        // Bind decompressor error handler BEFORE piping res into decompressor
        decompressor.on('error', onError);
        res.on('error', onError);
        res.on('aborted', onPrematureClose);
        res.pipe(decompressor);
        stream = decompressor;
      } else {
        res.on('error', onError);
        res.on('aborted', onPrematureClose);
      }

      const chunks: Buffer[] = [];
      let loaded = 0;

      stream.on('data', (chunk: Buffer | string) => {
        if (state.aborted || state.settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (loaded + buf.byteLength > this.maxResponseBytes) {
          onError(new Error('Response exceeds configured size limit'));
          return;
        }
        chunks.push(buf);
        loaded += buf.byteLength;
        state.emit({
          type: 'progress',
          requestId: state.requestId,
          readyState: 3,
          status,
          statusText,
          finalUrl,
          responseHeaders,
          lengthComputable,
          loaded,
          total
        });
      });

      stream.on('end', () => {
        if (state.aborted || state.settled) {
          resolve();
          return;
        }
        // Guard against truncated response where peer closed before Content-Length was satisfied
        if (!res.complete) {
          this.failState(state, new Error('Response stream truncated before completion'), finalUrl);
          resolve();
          return;
        }

        state.settled = true;
        this.cleanupState(state);

        const fullBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        const event: GmXhrEvent = {
          type: 'load',
          requestId: state.requestId,
          readyState: 4,
          status,
          statusText,
          finalUrl,
          responseHeaders,
          contentType
        };

        if (responseType === 'arraybuffer' || responseType === 'blob') {
          event.responseBytes = new Uint8Array(
            fullBuf.buffer.slice(fullBuf.byteOffset, fullBuf.byteOffset + fullBuf.byteLength)
          );
        } else {
          const text = fullBuf.toString('utf8');
          event.responseText = text;
          if (responseType === 'json') {
            try {
              event.responseJson = JSON.parse(text) as unknown;
            } catch {
              // Keep responseJson undefined when response body is not valid JSON
            }
          }
        }

        state.emit(event);
        resolve();
      });

      stream.on('close', onPrematureClose);
    });
  }
}
