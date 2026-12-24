import { BrowserWindow, session } from 'electron';
import { getPanMeta } from '../../shared/pans';
import type { DriverAuthStatus, PanId, PanMeta } from '../../shared/types';
import { PAN_SESSION_PARTITION } from '../pan/view-manager';
import type { GMStore } from '../store/gm-store';

export const BAIDU_OAUTH_URL =
  'https://openapi.baidu.com/oauth/2.0/authorize?response_type=token&scope=basic,netdisk&client_id=omiOnr2tYnN9vSyDErcVFWpPU2mZA7YO&redirect_uri=oob&confirm_login=0';

const BAIDU_TOKEN_KEY = 'baidu_access_token';
const DEFAULT_COOKIE_CONFIRM_DELAY_MS = 500;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const TOKEN_INVALID_CHARS_RE = /[\s\x00-\x1f\x7f]/;

export interface AuthWindowWebContents {
  on(
    event: 'will-redirect' | 'did-navigate' | 'did-navigate-in-page',
    listener: (event: unknown, url: string) => void
  ): void;
  removeListener(
    event: 'will-redirect' | 'did-navigate' | 'did-navigate-in-page',
    listener: (event: unknown, url: string) => void
  ): void;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void;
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
}

export interface AuthWindowCreateOptions {
  title: string;
  width: number;
  height: number;
  partition: string;
}

export interface AuthWindowManagerOptions {
  gmStore: Pick<GMStore, 'get' | 'set' | 'delete'>;
  onGmChanged?: (key: string, value: unknown) => void;
  createWindow?: (options: AuthWindowCreateOptions) => AuthWindowLike;
  getSession?: () => AuthSessionLike;
  cookieConfirmDelayMs?: number;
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
  if (!cookie.name || !panMeta.authCookieNames.includes(cookie.name)) return false;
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
  return new BrowserWindow({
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
  }) as unknown as AuthWindowLike;
}

function defaultGetSession(): AuthSessionLike {
  return session.fromPartition(PAN_SESSION_PARTITION) as unknown as AuthSessionLike;
}

interface ActiveAuthHandle {
  promise: Promise<DriverAuthStatus>;
  window?: AuthWindowLike;
  cancel: (detail?: string) => void;
}

export class AuthWindowManager {
  private readonly gmStore: Pick<GMStore, 'get' | 'set' | 'delete'>;
  private readonly onGmChanged?: (key: string, value: unknown) => void;
  private readonly createWindow: (options: AuthWindowCreateOptions) => AuthWindowLike;
  private readonly getSession: () => AuthSessionLike;
  private readonly cookieConfirmDelayMs: number;
  private readonly active = new Map<PanId, ActiveAuthHandle>();

  constructor(options: AuthWindowManagerOptions) {
    this.gmStore = options.gmStore;
    this.onGmChanged = options.onGmChanged;
    this.createWindow = options.createWindow ?? defaultCreateWindow;
    this.getSession = options.getSession ?? defaultGetSession;
    this.cookieConfirmDelayMs =
      typeof options.cookieConfirmDelayMs === 'number' &&
      Number.isFinite(options.cookieConfirmDelayMs) &&
      options.cookieConfirmDelayMs >= 0
        ? options.cookieConfirmDelayMs
        : DEFAULT_COOKIE_CONFIRM_DELAY_MS;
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

        if (panId !== 'baidu') {
          targetSession = this.getSession();
          if (!options?.force) {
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
          const onNav = (_event: unknown, url: string) => {
            if (settled) return;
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

        const cookieSession = targetSession ?? this.getSession();
        const onCookieChanged = (
          _event: unknown,
          cookie: AuthCookieItem,
          _cause: string,
          removed: boolean
        ) => {
          if (settled) return;
          const isAuthCookieIdentity =
            Boolean(cookie.name) &&
            panMeta.authCookieNames.includes(cookie.name as string) &&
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
                if (settled) return;
                if (stillAuthed) {
                  settle({
                    authenticated: true,
                    mode: 'native',
                    detail: `${panMeta.name}登录成功`
                  });
                }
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
