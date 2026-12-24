import { BrowserWindow, session } from 'electron';
import {
  REQUIRED_AUTH_COOKIE_NAMES,
  getPanMeta,
  getRequiredAuthCookieNames
} from '../../shared/pans';
import type { DriverAuthStatus, PanId, PanMeta } from '../../shared/types';
import { PAN_SESSION_PARTITION, buildCleanChromeUserAgent } from '../pan/view-manager';
import type { DriverAuthStore } from '../store/driver-auth-store';
import type { GMStore } from '../store/gm-store';
import { CONTROL_CHARS_RE, hostMatchesSuffixes } from './url-guard';

export { REQUIRED_AUTH_COOKIE_NAMES };

export const BAIDU_OAUTH_URL =
  'https://openapi.baidu.com/oauth/2.0/authorize?response_type=token&scope=basic,netdisk&client_id=omiOnr2tYnN9vSyDErcVFWpPU2mZA7YO&redirect_uri=oob&confirm_login=0';

export const TOKEN_AUTH_PANS: ReadonlySet<PanId> = new Set<PanId>([
  'aliyun',
  'pan123',
  'xunlei',
  'guangya'
]);

function getAuthCookieNamesForPan(panMeta: PanMeta): readonly string[] {
  return getRequiredAuthCookieNames(panMeta.id);
}

const BAIDU_TOKEN_KEY = 'baidu_access_token';
const DEFAULT_COOKIE_CONFIRM_DELAY_MS = 500;
const DEFAULT_TOKEN_POLL_INTERVAL_MS = 1000;
const MAX_TOKEN_LENGTH = 4096;
const MAX_TOKEN_META_LENGTH = 256;
const MAX_CAPTURED_LS_ITEMS = 20;
const TOKEN_INVALID_CHARS_RE = /[\s\x00-\x1f\x7f]/;

export interface AuthWindowWebContents {
  on(
    event: 'will-redirect' | 'did-navigate' | 'did-navigate-in-page' | 'did-finish-load',
    listener: (event: unknown, url?: string) => void
  ): void;
  removeListener(
    event: 'will-redirect' | 'did-navigate' | 'did-navigate-in-page' | 'did-finish-load',
    listener: (event: unknown, url?: string) => void
  ): void;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void;
  getURL?(): string;
  executeJavaScript?<T = unknown>(code: string): Promise<T>;
}

export interface AuthWindowLike {
  readonly webContents: AuthWindowWebContents;
  loadURL(url: string): Promise<void>;
  focus(): void;
  destroy(): void;
  isDestroyed(): boolean;
  on(event: 'closed', listener: () => void): void;
  removeListener(event: 'closed', listener: () => void): void;
}

export interface AuthCookieItem {
  domain?: string;
  name?: string;
  value?: string;
}

export interface AuthSessionLike {
  cookies: {
    on(
      event: 'changed',
      listener: (
        event: unknown,
        cookie: AuthCookieItem,
        cause: string,
        removed: boolean
      ) => void
    ): void;
    removeListener(
      event: 'changed',
      listener: (
        event: unknown,
        cookie: AuthCookieItem,
        cause: string,
        removed: boolean
      ) => void
    ): void;
    get(filter: { domain?: string }): Promise<AuthCookieItem[]>;
  };
  clearStorageData?(options: { origin?: string; storages?: string[] }): Promise<void>;
}

export interface AuthWindowCreateOptions {
  title: string;
  width: number;
  height: number;
  partition: string;
}

export interface AuthWindowManagerOptions {
  gmStore: Pick<GMStore, 'get' | 'set' | 'delete'>;
  driverAuthStore?: Pick<DriverAuthStore, 'hasRecord' | 'setRecord' | 'deleteRecord'> &
    Partial<Pick<DriverAuthStore, 'getRecord'>>;
  onGmChanged?: (key: string, value: unknown) => void;
  createWindow?: (options: AuthWindowCreateOptions) => AuthWindowLike;
  getSession?: () => AuthSessionLike;
  cookieConfirmDelayMs?: number;
  tokenPollIntervalMs?: number;
  verifyCookieAuth?: (panId: PanId) => Promise<boolean>;
  clearPanCookies?: (panId: PanId) => Promise<void>;
}

export function extractBaiduAccessTokenFromUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || CONTROL_CHARS_RE.test(rawUrl)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'baidu.com' && !host.endsWith('.baidu.com')) {
    return null;
  }

  let candidate: string | null = null;
  if (parsed.hash.startsWith('#') && parsed.hash.length > 1) {
    const hashParams = new URLSearchParams(parsed.hash.slice(1));
    candidate = hashParams.get('access_token');
  }
  if (!candidate) {
    candidate = parsed.searchParams.get('access_token');
  }

  if (
    typeof candidate !== 'string' ||
    candidate.length < 1 ||
    candidate.length > 512 ||
    TOKEN_INVALID_CHARS_RE.test(candidate)
  ) {
    return null;
  }

  return candidate;
}

function cookieMatchesDomain(cookieDomain: string | undefined, domains: readonly string[]): boolean {
  if (!cookieDomain) return false;
  const normalized = cookieDomain.trim().toLowerCase().replace(/^\.+/, '');
  if (!normalized) return false;
  return domains.some((domain) => {
    const target = domain.trim().toLowerCase().replace(/^\.+/, '');
    return normalized === target || normalized.endsWith(`.${target}`);
  });
}

function matchesPanAuthCookie(cookie: AuthCookieItem, panMeta: PanMeta): boolean {
  const requiredNames = getAuthCookieNamesForPan(panMeta);
  if (!cookie.name || !requiredNames.includes(cookie.name)) return false;
  if (typeof cookie.value !== 'string' || !cookie.value.trim()) return false;
  if (!cookieMatchesDomain(cookie.domain, panMeta.cookieDomains)) return false;
  return true;
}

async function hasExistingPanAuthCookies(
  authSession: AuthSessionLike,
  panMeta: PanMeta
): Promise<boolean> {
  for (const domain of panMeta.cookieDomains) {
    const cookies = await authSession.cookies.get({ domain });
    if (cookies.some((cookie) => matchesPanAuthCookie(cookie, panMeta))) {
      return true;
    }
  }
  return false;
}

function defaultCreateWindow(options: AuthWindowCreateOptions): AuthWindowLike {
  const win = new BrowserWindow({
    title: options.title,
    width: options.width,
    height: options.height,
    autoHideMenuBar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      partition: options.partition
    }
  });
  win.webContents.setUserAgent(buildCleanChromeUserAgent(win.webContents.getUserAgent()));
  return win as unknown as AuthWindowLike;
}

async function clearPanOriginsLocalStorage(
  authSession: AuthSessionLike | undefined,
  panMeta: PanMeta,
  isSettled: () => boolean
): Promise<void> {
  if (!authSession?.clearStorageData) return;
  const origins = new Set<string>();
  try {
    origins.add(new URL(panMeta.homeUrl).origin);
  } catch {
    // Ignore invalid homeUrl if encountered in test fixtures.
  }
  for (const domain of panMeta.domains) {
    const normalized = domain.trim().toLowerCase().replace(/^\.+/, '');
    if (!normalized) continue;
    origins.add(`https://${normalized}`);
    if (!normalized.startsWith('www.')) {
      origins.add(`https://www.${normalized}`);
    }
  }
  for (const origin of origins) {
    if (isSettled()) return;
    try {
      await authSession.clearStorageData({
        origin,
        storages: ['localstorage']
      });
    } catch {
      // Ignore unsupported environments or transient storage clearing failures.
    }
    if (isSettled()) return;
  }
}

function defaultGetSession(): AuthSessionLike {
  return session.fromPartition(PAN_SESSION_PARTITION) as unknown as AuthSessionLike;
}

interface ActiveAuthHandle {
  promise: Promise<DriverAuthStatus>;
  window?: AuthWindowLike;
  cancel: (detail?: string) => void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeParseObject(raw: unknown): Record<string, unknown> | null {
  if (isPlainRecord(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function cleanTokenString(raw: unknown, maxLen = MAX_TOKEN_LENGTH): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen || CONTROL_CHARS_RE.test(trimmed)) return null;
  return trimmed;
}

function cleanOptionalMeta(raw: unknown, maxLen = MAX_TOKEN_META_LENGTH): string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(raw);
  }
  const cleaned = cleanTokenString(raw, maxLen);
  return cleaned ?? undefined;
}

function isTrustedPanUrl(rawUrl: string | undefined, panMeta: PanMeta): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || CONTROL_CHARS_RE.test(rawUrl)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  return hostMatchesSuffixes(parsed.hostname, panMeta.domains);
}

export function getTokenCaptureScript(panId: PanId, allowedDomains?: readonly string[]): string {
  const domains = (allowedDomains ?? getPanMeta(panId).domains)
    .map((d) => d.trim().toLowerCase().replace(/^\.+/, ''))
    .filter(Boolean);
  const originGuard = `const __allowed = ${JSON.stringify(domains)}; const __host = (location.hostname || '').toLowerCase(); if (location.protocol !== 'https:' || !__allowed.some((d) => __host === d || __host.endsWith('.' + d))) { return null; }`;
  switch (panId) {
    case 'aliyun':
      return `(() => { try { ${originGuard} return localStorage.getItem('token'); } catch { return null; } })()`;
    case 'pan123':
      return `(() => { try { ${originGuard} return { authorToken: localStorage.getItem('authorToken'), loginUuid: localStorage.getItem('LoginUuid') }; } catch { return null; } })()`;
    case 'xunlei':
    case 'guangya':
      return `(() => {
        try {
          ${originGuard}
          const credentialsList = [];
          const captchaList = [];
          for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key) continue;
            if (key.startsWith('credentials_') && credentialsList.length < ${MAX_CAPTURED_LS_ITEMS}) {
              const v = localStorage.getItem(key);
              if (v) credentialsList.push(v);
            } else if (key.startsWith('captcha_') && captchaList.length < ${MAX_CAPTURED_LS_ITEMS}) {
              const v = localStorage.getItem(key);
              if (v) captchaList.push(v);
            }
          }
          return {
            deviceId: localStorage.getItem('deviceid'),
            credentialsList,
            captchaList
          };
        } catch {
          return null;
        }
      })()`;
    default:
      return 'null';
  }
}

function parseExpiryMs(obj: Record<string, unknown>): number | null {
  const raw = obj.expires_at ?? obj.expiresAt;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.floor(raw * 1000) : Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return num < 1e12 ? Math.floor(num * 1000) : Math.floor(num);
      }
      return null;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  return null;
}

function selectBestExpiringEntry(
  rawList: unknown[],
  hasToken: (obj: Record<string, unknown>) => boolean,
  nowMs: number
): Record<string, unknown> | null {
  let bestObj: Record<string, unknown> | null = null;
  let bestExpired = true;
  let bestExpiresAt: number | null = null;

  for (const item of rawList) {
    const parsed = safeParseObject(item);
    if (!parsed || !hasToken(parsed)) continue;
    const expiresAt = parseExpiryMs(parsed);
    const expired = expiresAt !== null && expiresAt <= nowMs;

    if (!bestObj) {
      bestObj = parsed;
      bestExpired = expired;
      bestExpiresAt = expiresAt;
      continue;
    }

    // Non-expired always beats expired
    if (!expired && bestExpired) {
      bestObj = parsed;
      bestExpired = expired;
      bestExpiresAt = expiresAt;
      continue;
    }
    if (expired && !bestExpired) continue;

    // Both non-expired or both expired: prefer valid expiry and highest timestamp
    if (expiresAt !== null && bestExpiresAt === null) {
      if (!expired) {
        bestObj = parsed;
        bestExpiresAt = expiresAt;
      }
      continue;
    }
    if (expiresAt !== null && bestExpiresAt !== null && expiresAt > bestExpiresAt) {
      bestObj = parsed;
      bestExpiresAt = expiresAt;
    }
  }

  return bestObj;
}

export function parseCapturedTokenRecord(
  panId: PanId,
  raw: unknown,
  nowMs = Date.now()
): Record<string, unknown> | null {
  if (panId === 'aliyun') {
    const obj = safeParseObject(raw);
    if (!obj) return null;
    const accessToken = cleanTokenString(obj.access_token);
    const tokenType = cleanTokenString(obj.token_type, 64);
    if (!accessToken || !tokenType) return null;
    const refreshToken = cleanOptionalMeta(obj.refresh_token, MAX_TOKEN_LENGTH);
    const defaultDriveId = cleanOptionalMeta(obj.default_drive_id, 64);
    const resourceDriveId = cleanOptionalMeta(obj.resource_drive_id, 64);
    const expireTime = cleanOptionalMeta(obj.expire_time, 64);
    return {
      accessToken,
      tokenType,
      ...(refreshToken ? { refreshToken } : {}),
      ...(defaultDriveId ? { defaultDriveId } : {}),
      ...(resourceDriveId ? { resourceDriveId } : {}),
      ...(expireTime ? { expireTime } : {})
    };
  }

  if (panId === 'pan123') {
    const obj = safeParseObject(raw);
    if (!obj) return null;
    const authorToken = cleanTokenString(obj.authorToken);
    if (!authorToken) return null;
    const loginUuid = cleanOptionalMeta(obj.loginUuid);
    return {
      authorToken,
      ...(loginUuid ? { loginUuid } : {})
    };
  }

  if (panId === 'xunlei') {
    const container = safeParseObject(raw);
    if (!container) return null;
    const credsArr = Array.isArray(container.credentialsList) ? container.credentialsList : [];
    const matchedCred = selectBestExpiringEntry(
      credsArr,
      (obj) => cleanTokenString(obj.access_token) !== null,
      nowMs
    );
    const accessToken = matchedCred ? cleanTokenString(matchedCred.access_token) : null;
    if (!matchedCred || !accessToken) return null;
    const tokenType = cleanOptionalMeta(matchedCred.token_type, 64) ?? 'Bearer';
    const refreshToken = cleanOptionalMeta(matchedCred.refresh_token, MAX_TOKEN_LENGTH);
    const clientId = cleanOptionalMeta(matchedCred.client_id);
    const userId =
      cleanOptionalMeta(matchedCred.sub) ?? cleanOptionalMeta(matchedCred.user_id);
    const expiresAt =
      cleanOptionalMeta(matchedCred.expires_at, 64) ??
      cleanOptionalMeta(matchedCred.expires_in, 64);
    const deviceId = cleanOptionalMeta(container.deviceId);

    const captchaArr = Array.isArray(container.captchaList) ? container.captchaList : [];
    const bestCaptcha = selectBestExpiringEntry(
      captchaArr,
      (obj) => cleanOptionalMeta(obj.token, MAX_TOKEN_LENGTH) !== undefined,
      nowMs
    );
    const captchaToken = bestCaptcha
      ? cleanOptionalMeta(bestCaptcha.token, MAX_TOKEN_LENGTH)
      : undefined;
    const captchaExpiresAt = bestCaptcha
      ? cleanOptionalMeta(bestCaptcha.expires_at, 64)
      : undefined;

    return {
      accessToken,
      tokenType,
      ...(refreshToken ? { refreshToken } : {}),
      ...(clientId ? { clientId } : {}),
      ...(userId ? { userId } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(captchaToken ? { captchaToken } : {}),
      ...(captchaExpiresAt ? { captchaExpiresAt } : {}),
      ...(deviceId ? { deviceId } : {})
    };
  }

  if (panId === 'guangya') {
    const container = safeParseObject(raw);
    if (!container) return null;
    const credsArr = Array.isArray(container.credentialsList) ? container.credentialsList : [];
    const matchedCred = selectBestExpiringEntry(
      credsArr,
      (obj) => cleanTokenString(obj.access_token) !== null,
      nowMs
    );
    const accessToken = matchedCred ? cleanTokenString(matchedCred.access_token) : null;
    if (!matchedCred || !accessToken) return null;
    const tokenType = cleanOptionalMeta(matchedCred.token_type, 64) ?? 'Bearer';
    const deviceId = cleanOptionalMeta(container.deviceId);

    const captchaArr = Array.isArray(container.captchaList) ? container.captchaList : [];
    const bestCaptcha = selectBestExpiringEntry(
      captchaArr,
      (obj) =>
        (cleanOptionalMeta(obj.captcha_token, MAX_TOKEN_LENGTH) ??
          cleanOptionalMeta(obj.token, MAX_TOKEN_LENGTH)) !== undefined,
      nowMs
    );
    const captchaToken = bestCaptcha
      ? cleanOptionalMeta(bestCaptcha.captcha_token, MAX_TOKEN_LENGTH) ??
        cleanOptionalMeta(bestCaptcha.token, MAX_TOKEN_LENGTH)
      : undefined;

    return {
      accessToken,
      tokenType,
      ...(captchaToken ? { captchaToken } : {}),
      ...(deviceId ? { deviceId } : {})
    };
  }

  return null;
}

export class AuthWindowManager {
  private readonly gmStore: Pick<GMStore, 'get' | 'set' | 'delete'>;
  private readonly driverAuthStore?: Pick<
    DriverAuthStore,
    'hasRecord' | 'setRecord' | 'deleteRecord'
  > &
    Partial<Pick<DriverAuthStore, 'getRecord'>>;
  private readonly onGmChanged?: (key: string, value: unknown) => void;
  private readonly createWindow: (options: AuthWindowCreateOptions) => AuthWindowLike;
  private readonly getSession: () => AuthSessionLike;
  private readonly cookieConfirmDelayMs: number;
  private readonly tokenPollIntervalMs: number;
  private readonly verifyCookieAuth?: (panId: PanId) => Promise<boolean>;
  private readonly clearPanCookies?: (panId: PanId) => Promise<void>;
  private readonly active = new Map<PanId, ActiveAuthHandle>();

  constructor(options: AuthWindowManagerOptions) {
    this.gmStore = options.gmStore;
    this.driverAuthStore = options.driverAuthStore;
    this.onGmChanged = options.onGmChanged;
    this.createWindow = options.createWindow ?? defaultCreateWindow;
    this.getSession = options.getSession ?? defaultGetSession;
    this.verifyCookieAuth = options.verifyCookieAuth;
    this.clearPanCookies = options.clearPanCookies;
    this.cookieConfirmDelayMs =
      typeof options.cookieConfirmDelayMs === 'number' &&
      Number.isFinite(options.cookieConfirmDelayMs) &&
      options.cookieConfirmDelayMs >= 0
        ? options.cookieConfirmDelayMs
        : DEFAULT_COOKIE_CONFIRM_DELAY_MS;
    this.tokenPollIntervalMs =
      typeof options.tokenPollIntervalMs === 'number' &&
      Number.isFinite(options.tokenPollIntervalMs) &&
      options.tokenPollIntervalMs > 0
        ? options.tokenPollIntervalMs
        : DEFAULT_TOKEN_POLL_INTERVAL_MS;
  }

  authenticate(panId: PanId, options?: { force?: boolean }): Promise<DriverAuthStatus> {
    const existing = this.active.get(panId);
    if (existing) {
      try {
        if (existing.window && !existing.window.isDestroyed()) {
          existing.window.focus();
        }
      } catch {
        // Ignore window focus errors during teardown.
      }
      return existing.promise;
    }

    const panMeta = getPanMeta(panId);
    let settled = false;
    let confirmTimer: ReturnType<typeof setTimeout> | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let cleanupFns: Array<() => void> = [];
    let resolvePromise!: (status: DriverAuthStatus) => void;

    const promise = new Promise<DriverAuthStatus>((resolve) => {
      resolvePromise = resolve;
    });

    const handle: ActiveAuthHandle = {
      promise,
      cancel: (detail = '已取消登录') => {
        settle({ authenticated: false, mode: 'native', detail });
      }
    };

    const settle = (status: DriverAuthStatus) => {
      if (settled) return;
      settled = true;

      if (confirmTimer !== undefined) {
        clearTimeout(confirmTimer);
        confirmTimer = undefined;
      }
      if (pollTimer !== undefined) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }

      for (const cleanup of cleanupFns) {
        try {
          cleanup();
        } catch {
          // Ignore listener cleanup errors.
        }
      }
      cleanupFns = [];

      if (this.active.get(panId) === handle) {
        this.active.delete(panId);
      }

      const win = handle.window;
      handle.window = undefined;
      if (win) {
        try {
          if (!win.isDestroyed()) {
            win.destroy();
          }
        } catch {
          // Ignore window destroy errors.
        }
      }

      resolvePromise(status);
    };

    this.active.set(panId, handle);

    void (async () => {
      try {
        let targetSession: AuthSessionLike | undefined;
        let previousToken: string | null = null;

        const isTokenPan = TOKEN_AUTH_PANS.has(panId);

        if (isTokenPan) {
          if (!options?.force && this.driverAuthStore?.hasRecord(panId)) {
            settle({
              authenticated: true,
              mode: 'native',
              detail: `已登录${panMeta.name}`
            });
            return;
          }
          if (options?.force) {
            if (this.driverAuthStore) {
              const prevRecord =
                this.driverAuthStore.getRecord?.<Record<string, unknown>>(panId) ?? null;
              const rawPrev = prevRecord
                ? panId === 'pan123'
                  ? prevRecord.authorToken
                  : prevRecord.accessToken
                : null;
              previousToken = cleanTokenString(rawPrev);
              await this.driverAuthStore.deleteRecord(panId);
              if (settled) return;
            }
            let authSession: AuthSessionLike | undefined;
            try {
              authSession = this.getSession();
            } catch {
              authSession = undefined;
            }
            await clearPanOriginsLocalStorage(authSession, panMeta, () => settled);
            if (settled) return;
          }
        } else if (panId !== 'baidu') {
          targetSession = this.getSession();
          if (options?.force) {
            if (this.clearPanCookies) {
              try {
                await this.clearPanCookies(panId);
              } catch {
                // Best-effort full cookie cleanup before force re-auth.
              }
              if (settled) return;
            }
            await clearPanOriginsLocalStorage(targetSession, panMeta, () => settled);
            if (settled) return;
          } else {
            try {
              const alreadyAuthed = await hasExistingPanAuthCookies(targetSession, panMeta);
              if (settled) return;
              if (alreadyAuthed) {
                settle({
                  authenticated: true,
                  mode: 'native',
                  detail: `已登录${panMeta.name}`
                });
                return;
              }
            } catch {
              if (settled) return;
            }
          }
        }

        if (settled) return;

        const win = this.createWindow({
          title: panId === 'baidu' ? '授权登录百度网盘' : `登录${panMeta.name}`,
          width: panId === 'baidu' ? 520 : 960,
          height: panId === 'baidu' ? 680 : 720,
          partition: PAN_SESSION_PARTITION
        });
        handle.window = win;

        try {
          win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        } catch {
          // Best-effort popup denial.
        }

        const onClosed = () => {
          settle({ authenticated: false, mode: 'native', detail: '已取消登录' });
        };
        win.on('closed', onClosed);
        cleanupFns.push(() => win.removeListener('closed', onClosed));

        if (panId === 'baidu') {
          const onNav = (_event: unknown, url?: string) => {
            if (settled || typeof url !== 'string') return;
            const token = extractBaiduAccessTokenFromUrl(url);
            if (!token) return;
            this.gmStore.set(BAIDU_TOKEN_KEY, token);
            this.onGmChanged?.(BAIDU_TOKEN_KEY, token);
            settle({
              authenticated: true,
              mode: 'native',
              detail: '百度网盘授权成功'
            });
          };

          win.webContents.on('will-redirect', onNav);
          win.webContents.on('did-navigate', onNav);
          win.webContents.on('did-navigate-in-page', onNav);
          cleanupFns.push(() => {
            win.webContents.removeListener('will-redirect', onNav);
            win.webContents.removeListener('did-navigate', onNav);
            win.webContents.removeListener('did-navigate-in-page', onNav);
          });

          try {
            await win.loadURL(BAIDU_OAUTH_URL);
          } catch {
            if (!settled) {
              settle({
                authenticated: false,
                mode: 'native',
                detail: '授权页面加载失败，请稍后重试'
              });
            }
          }
          return;
        }

        if (isTokenPan) {
          const captureScript = getTokenCaptureScript(panId, panMeta.domains);
          let capturing = false;

          const tryCaptureToken = async (): Promise<void> => {
            if (settled || capturing || win.isDestroyed()) return;
            if (typeof win.webContents.executeJavaScript !== 'function') return;
            const currentUrl =
              typeof win.webContents.getURL === 'function' ? win.webContents.getURL() : undefined;
            if (!isTrustedPanUrl(currentUrl, panMeta)) return;

            capturing = true;
            try {
              const rawResult = await win.webContents.executeJavaScript(captureScript);
              if (settled) return;
              const record = parseCapturedTokenRecord(panId, rawResult);
              if (!record) return;
              if (options?.force && previousToken) {
                const capturedToken = cleanTokenString(
                  panId === 'pan123' ? record.authorToken : record.accessToken
                );
                if (capturedToken && capturedToken === previousToken) {
                  return;
                }
              }
              if (this.driverAuthStore) {
                await this.driverAuthStore.setRecord(panId, record);
                if (settled) return;
              }
              settle({
                authenticated: true,
                mode: 'native',
                detail: `${panMeta.name}登录成功`
              });
            } catch {
              // Ignore transient page execution errors while the user is signing in.
            } finally {
              capturing = false;
            }
          };

          const onNavTrigger = () => {
            void tryCaptureToken();
          };
          win.webContents.on('did-finish-load', onNavTrigger);
          win.webContents.on('did-navigate', onNavTrigger);
          win.webContents.on('did-navigate-in-page', onNavTrigger);
          cleanupFns.push(() => {
            win.webContents.removeListener('did-finish-load', onNavTrigger);
            win.webContents.removeListener('did-navigate', onNavTrigger);
            win.webContents.removeListener('did-navigate-in-page', onNavTrigger);
          });

          pollTimer = setInterval(() => {
            void tryCaptureToken();
          }, this.tokenPollIntervalMs);

          try {
            await win.loadURL(panMeta.homeUrl);
            if (!settled) {
              void tryCaptureToken();
            }
          } catch {
            if (!settled) {
              settle({
                authenticated: false,
                mode: 'native',
                detail: '登录页面加载失败，请稍后重试'
              });
            }
          }
          return;
        }

        const cookieSession = targetSession ?? this.getSession();
        const requiredAuthCookieNames = getAuthCookieNamesForPan(panMeta);
        const onCookieChanged = (
          _event: unknown,
          cookie: AuthCookieItem,
          _cause: string,
          removed: boolean
        ) => {
          if (settled) return;
          const isAuthCookieIdentity =
            Boolean(cookie.name) &&
            requiredAuthCookieNames.includes(cookie.name as string) &&
            cookieMatchesDomain(cookie.domain, panMeta.cookieDomains);
          if (!isAuthCookieIdentity) return;

          if (removed) {
            if (confirmTimer !== undefined) {
              clearTimeout(confirmTimer);
              confirmTimer = undefined;
            }
            return;
          }

          if (!matchesPanAuthCookie(cookie, panMeta)) return;
          if (confirmTimer !== undefined) return;
          confirmTimer = setTimeout(() => {
            confirmTimer = undefined;
            void (async () => {
              if (settled) return;
              try {
                const stillAuthed = await hasExistingPanAuthCookies(cookieSession, panMeta);
                if (settled || !stillAuthed) return;
                if (this.verifyCookieAuth) {
                  const verified = await this.verifyCookieAuth(panId);
                  if (settled || !verified) return;
                }
                settle({
                  authenticated: true,
                  mode: 'native',
                  detail: `${panMeta.name}登录成功`
                });
              } catch {
                // Keep window open if cookie re-verification fails transiently.
              }
            })();
          }, this.cookieConfirmDelayMs);
        };

        cookieSession.cookies.on('changed', onCookieChanged);
        cleanupFns.push(() => {
          cookieSession.cookies.removeListener('changed', onCookieChanged);
        });

        try {
          await win.loadURL(panMeta.homeUrl);
        } catch {
          if (!settled) {
            settle({
              authenticated: false,
              mode: 'native',
              detail: '登录页面加载失败，请稍后重试'
            });
          }
        }
      } catch {
        settle({
          authenticated: false,
          mode: 'native',
          detail: '登录窗口初始化失败，请稍后重试'
        });
      }
    })();

    return promise;
  }

  dispose(): void {
    const entries = Array.from(this.active.values());
    for (const entry of entries) {
      entry.cancel('已取消登录');
    }
  }
}
