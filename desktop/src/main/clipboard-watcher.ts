import { randomUUID } from 'node:crypto';
import { detectShareLink } from '../shared/pans';
import type { ClipboardLinkEvent, DetectedLink } from '../shared/types';

export type LinkMatcher = (text: string) => DetectedLink | null;

export interface ClipboardWatcherOptions {
  readText: () => string;
  onLink: (event: ClipboardLinkEvent) => void;
  matcher?: LinkMatcher;
  intervalMs?: number;
  maxLength?: number;
  enabled?: boolean;
}

const DEFAULT_INTERVAL_MS = 900;
const MIN_INTERVAL_MS = 100;
const DEFAULT_MAX_LENGTH = 2048;
const MAX_PAUSE_MS = 3_600_000;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

const SENSITIVE_QUERY_PARAMS = new Set([
  'access_token',
  'token',
  'stoken',
  'bduss',
  'sig',
  'sign',
  'signature',
  'auth',
  'authorization',
  'sessionid',
  'session',
  'refresh_token',
  'id_token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'password',
  'pwd',
  'cookie',
  'x-amz-signature',
  'x-amz-security-token',
  'x-amz-credential',
  'x-oss-signature',
  'x-oss-security-token',
  'x-oss-access-key-id',
  'x-oss-credential',
  'x-goog-signature',
  'x-cos-signature',
  'x-cos-security-token',
  'q-signature',
  'auth_key',
  'src_auth_key',
  'passcode'
]);

const SENSITIVE_PARAM_PREFIXES = ['x-oss-', 'x-cos-', 'x-amz-', 'x-goog-'];

export const SENSITIVE_HEADER_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-captcha-token',
  'x-device-id',
  'accesstoken',
  'loginuuid',
  'mcloud-sign',
  'signature'
]);

export function redactSensitiveHeaders(
  headers: Record<string, string> | undefined
): { headers: Record<string, string>; changed: boolean } {
  if (!headers) {
    return { headers: {}, changed: false };
  }
  const sanitized: Record<string, string> = {};
  let changed = false;
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_KEYS.has(key.toLowerCase())) {
      changed = true;
      continue;
    }
    sanitized[key] = value;
  }
  return { headers: changed ? sanitized : headers, changed };
}

function isSensitiveParamKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (SENSITIVE_QUERY_PARAMS.has(lower)) return true;
  if (SENSITIVE_PARAM_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
  if (lower.endsWith('_token') || lower.endsWith('-token')) return true;
  if (lower.endsWith('_auth_key') || lower.endsWith('-auth-key')) return true;
  return false;
}

function scrubSearchParams(params: URLSearchParams): boolean {
  const keysToDelete = new Set<string>();
  for (const key of params.keys()) {
    if (isSensitiveParamKey(key)) {
      keysToDelete.add(key);
    }
  }
  if (keysToDelete.size === 0) return false;
  for (const key of keysToDelete) {
    params.delete(key);
  }
  return true;
}

function scrubHashParams(parsed: URL): void {
  if (parsed.hash.length <= 1) return;
  const hashBody = parsed.hash.slice(1);
  const qIdx = hashBody.indexOf('?');
  if (qIdx !== -1) {
    const hashPrefix = hashBody.slice(0, qIdx);
    const hashParams = new URLSearchParams(hashBody.slice(qIdx + 1));
    if (scrubSearchParams(hashParams)) {
      const remaining = hashParams.toString();
      parsed.hash = remaining ? `${hashPrefix}?${remaining}` : hashPrefix;
    }
  } else if (hashBody.includes('=')) {
    const hashParams = new URLSearchParams(hashBody);
    if (scrubSearchParams(hashParams)) {
      const remaining = hashParams.toString();
      parsed.hash = remaining ? `#${remaining}` : '';
    }
  }
}

/**
 * Parses an http(s) URL, rejects embedded credentials and control characters,
 * removes sensitive query parameters (including inside hash fragments), and
 * returns the sanitized URL string.
 */
export function stripSensitiveQueryParams(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }

  scrubSearchParams(parsed.searchParams);
  scrubHashParams(parsed);

  return parsed.toString();
}

/**
 * Scrubs sensitive query/hash parameters and embedded URL credentials for safe
 * IPC egress and disk persistence. Falls back to the original string only if
 * the input cannot be parsed as a URL.
 */
export function scrubUrlSecrets(rawUrl: string): string {
  if (typeof rawUrl !== 'string') return rawUrl;
  const scrubbed = stripSensitiveQueryParams(rawUrl);
  if (scrubbed !== null) {
    return scrubbed;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }
    scrubSearchParams(parsed.searchParams);
    scrubHashParams(parsed);
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export class ClipboardWatcher {
  private readonly readText: () => string;
  private readonly onLink: (event: ClipboardLinkEvent) => void;
  private readonly matcher: LinkMatcher;
  private readonly intervalMs: number;
  private readonly maxLength: number;

  private enabled: boolean;
  private started = false;
  private disposed = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastSeenText = '';
  private ignoredText: string | null = null;
  private pausedUntil = 0;

  constructor(options: ClipboardWatcherOptions) {
    this.readText = options.readText;
    this.onLink = options.onLink;
    this.matcher = options.matcher ?? detectShareLink;

    const rawInterval = options.intervalMs;
    this.intervalMs =
      typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval > 0
        ? Math.max(MIN_INTERVAL_MS, Math.floor(rawInterval))
        : DEFAULT_INTERVAL_MS;

    const rawMaxLen = options.maxLength;
    this.maxLength =
      typeof rawMaxLen === 'number' && Number.isFinite(rawMaxLen) && rawMaxLen > 0
        ? Math.floor(rawMaxLen)
        : DEFAULT_MAX_LENGTH;

    this.enabled = options.enabled !== false;
  }

  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    this.seedFromCurrentClipboard();
    if (this.enabled) {
      this.startTimer();
    }
  }

  stop(): void {
    this.started = false;
    this.clearTimer();
  }

  setEnabled(enabled: boolean): void {
    if (this.disposed) return;
    const next = Boolean(enabled);
    const wasEnabled = this.enabled;
    this.enabled = next;

    if (!next) {
      this.clearTimer();
      return;
    }

    if (!wasEnabled) {
      this.seedFromCurrentClipboard();
    }

    if (this.started && !this.timer) {
      this.startTimer();
    }
  }

  ignoreText(text: string): void {
    if (typeof text !== 'string' || text.length > this.maxLength) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    this.ignoredText = trimmed;
    this.lastSeenText = trimmed;
  }

  pauseFor(ms: number): void {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
      this.pausedUntil = 0;
      return;
    }
    const clamped = Math.min(MAX_PAUSE_MS, Math.floor(ms));
    this.pausedUntil = Date.now() + clamped;
  }

  checkNow(force = false): ClipboardLinkEvent | null {
    if (this.disposed) return null;

    if (!force) {
      if (!this.enabled) return null;
      if (this.pausedUntil > 0 && Date.now() < this.pausedUntil) return null;
    }

    const raw = this.safeReadText();
    if (raw === null) return null;
    if (raw.length === 0) {
      if (!force) this.lastSeenText = '';
      return null;
    }
    if (raw.length > this.maxLength) {
      return null;
    }

    const trimmed = raw.trim();
    if (!trimmed) {
      if (!force) this.lastSeenText = '';
      return null;
    }

    if (!force) {
      if (trimmed === this.lastSeenText) return null;
      if (this.ignoredText !== null) {
        if (trimmed === this.ignoredText) {
          this.lastSeenText = trimmed;
          return null;
        }
        this.ignoredText = null;
      }
    }

    this.lastSeenText = trimmed;

    let detected: DetectedLink | null = null;
    try {
      detected = this.matcher(trimmed);
    } catch {
      return null;
    }
    if (!detected) return null;

    const event: ClipboardLinkEvent = {
      id: randomUUID(),
      detected,
      rawText: trimmed,
      capturedAt: Date.now()
    };

    if (!force) {
      try {
        this.onLink(event);
      } catch {
        // Keep interval polling alive if listener throws
      }
    }

    return event;
  }

  dispose(): void {
    this.disposed = true;
    this.started = false;
    this.enabled = false;
    this.clearTimer();
  }

  private safeReadText(): string | null {
    try {
      const value = this.readText();
      return typeof value === 'string' ? value : null;
    } catch {
      return null;
    }
  }

  private seedFromCurrentClipboard(): void {
    const raw = this.safeReadText();
    if (raw === null || raw.length === 0 || raw.length > this.maxLength) {
      this.lastSeenText = '';
      return;
    }
    this.lastSeenText = raw.trim();
  }

  private startTimer(): void {
    if (this.timer || this.disposed) return;
    this.timer = setInterval(() => {
      if (!this.disposed) {
        this.checkNow(false);
      }
    }, this.intervalMs);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
