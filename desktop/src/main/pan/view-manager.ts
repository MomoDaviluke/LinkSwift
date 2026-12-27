import { LoginMonitor } from './login-monitor';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  BrowserWindow,
  WebContentsView,
  session,
  shell,
  type CookiesSetDetails,
  type DownloadItem,
  type Event as ElectronEvent,
  type Session,
  type WebContents
} from 'electron';
import { PANS, getPanByUrl, getPanMeta, isHttpUrl } from '../../shared/pans';
import { applyPanHeaderDefaults, getPanDownloadUserAgent } from '../../shared/pan-acceleration';
import type {
  PanBounds,
  PanHibernateResult,
  PanId,
  PanNavAction,
  PanRuntimeStats,
  PanViewState,
  ToastMessage
} from '../../shared/types';
import type { IDownloadEngine } from '../download/engine-interface';
import type { CookieBridge, GmXhrService } from './gm-xhr';
import { buildInjectionBundle, matchesScriptPattern } from './script-injector';
import { buildExtractCodeAutofillScript, sanitizeExtractCode } from './share-autofill';

export const PAN_SESSION_PARTITION = 'persist:linkswift-pan';
const MAX_CACHED_VIEWS = 3;
const IDLE_SWEEP_INTERVAL_MS = 30_000;
const AUTOFILL_RETRY_DELAY_MS = 900;
const MIN_IDLE_TIMEOUT_MINUTES = 0;
const MAX_IDLE_TIMEOUT_MINUTES = 60;

interface ManagedPanView {
  panId: PanId;
  view: WebContentsView;
  webContentsId: number;
  attached: boolean;
  lastActiveAt: number;
}

interface PendingAutofillRecord {
  code: string;
  token: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retried: boolean;
}

interface PendingNonceRecord {
  nonce: string;
  failedAttempts: number;
}

export interface PanViewManagerOptions {
  mainWindow: BrowserWindow;
  panPreloadPath: string;
  vendorDir: string;
  gmXhrService: GmXhrService;
  downloadManager: IDownloadEngine;
  onPanStateChanged: (state: PanViewState) => void;
  onOpenCommandPalette: () => void;
  onToast: (toast: ToastMessage) => void;
  idleTimeoutMinutes?: number;
}

export function buildCleanChromeUserAgent(baseUa: string): string {
  const cleaned = baseUa
    .replace(/\s*Electron\/[^\s]+/gi, '')
    .replace(/\s*linkswift-desktop\/[^\s]+/gi, '')
    .replace(/\s*LinkSwift[^\s]*/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (/Chrome\/\d+/i.test(cleaned)) {
    return cleaned;
  }
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';
}

function relaxCspPolicy(policy: string): string {
  const directives = policy
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  const rewritten = directives.map((directive) => {
    const tokens = directive.split(/\s+/);
    const name = tokens[0]?.toLowerCase();
    if (name === 'script-src' || name === 'script-src-elem') {
      const filtered = tokens
        .slice(1)
        .filter(
          (tok) =>
            !/^'strict-dynamic'$/i.test(tok) &&
            !/^'nonce-[^']+'$/i.test(tok) &&
            !/^'sha(?:256|384|512)-[^']+'$/i.test(tok)
        );
      if (!filtered.some((tok) => /^'unsafe-inline'$/i.test(tok))) {
        filtered.push("'unsafe-inline'");
      }
      if (!filtered.some((tok) => /^'unsafe-eval'$/i.test(tok))) {
        filtered.push("'unsafe-eval'");
      }
      return `${tokens[0]} ${filtered.join(' ')}`;
    }
    if (name === 'style-src' || name === 'style-src-elem') {
      const filtered = tokens
        .slice(1)
        .filter(
          (tok) =>
            !/^'nonce-[^']+'$/i.test(tok) && !/^'sha(?:256|384|512)-[^']+'$/i.test(tok)
        );
      if (!filtered.some((tok) => /^'unsafe-inline'$/i.test(tok))) {
        filtered.push("'unsafe-inline'");
      }
      return `${tokens[0]} ${filtered.join(' ')}`;
    }
    return directive;
  });

  return rewritten.join('; ');
}

function parseSetCookieHeader(url: string, rawHeader: string): CookiesSetDetails | null {
  const parts = rawHeader
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return null;

  const first = parts[0];
  const eqIdx = first.indexOf('=');
  if (eqIdx <= 0) return null;

  const name = first.slice(0, eqIdx).trim();
  const value = first.slice(eqIdx + 1).trim();
  if (!name) return null;

  const details: CookiesSetDetails = {
    url,
    name,
    value
  };

  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i];
    const attrEq = attr.indexOf('=');
    const attrKey = (attrEq === -1 ? attr : attr.slice(0, attrEq)).trim().toLowerCase();
    const attrVal = attrEq === -1 ? '' : attr.slice(attrEq + 1).trim();

    switch (attrKey) {
      case 'domain':
        if (attrVal) details.domain = attrVal;
        break;
      case 'path':
        if (attrVal) details.path = attrVal;
        break;
      case 'secure':
        details.secure = true;
        break;
      case 'httponly':
        details.httpOnly = true;
        break;
      case 'max-age': {
        const secs = Number(attrVal);
        if (Number.isFinite(secs)) {
          details.expirationDate = Math.floor(Date.now() / 1000) + Math.floor(secs);
        }
        break;
      }
      case 'expires': {
        const ms = Date.parse(attrVal);
        if (Number.isFinite(ms)) {
          details.expirationDate = Math.floor(ms / 1000);
        }
        break;
      }
      case 'samesite': {
        const lower = attrVal.toLowerCase();
        if (lower === 'none') details.sameSite = 'no_restriction';
        else if (lower === 'lax') details.sameSite = 'lax';
        else if (lower === 'strict') details.sameSite = 'strict';
        break;
      }
      default:
        break;
    }
  }

  return details;
}

function clampBounds(bounds: PanBounds): PanBounds {
  const safeNum = (n: number): number =>
    typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
  return {
    x: safeNum(bounds.x),
    y: safeNum(bounds.y),
    width: safeNum(bounds.width),
    height: safeNum(bounds.height)
  };
}

function isSafePage(url: string): boolean {
  if (!isHttpUrl(url)) return false;
  const parsed = new URL(url);
  return !parsed.username && !parsed.password;
}

function isPanPage(url: string, owner?: PanId): boolean {
  if (!isSafePage(url)) return false;
  if (getPanByUrl(url)) return true;
  if (!owner) return false;
  const { hostname, protocol } = new URL(url);
  // Login pages often live on a different subdomain of the owning provider.
  return protocol === 'https:' && getPanMeta(owner).cookieDomains.some(
    (domain) => hostname === domain || hostname.endsWith('.' + domain)
  );
}

function isValidUrlForPan(panId: PanId, url: string): boolean {
  if (!isSafePage(url)) return false;
  if (getPanByUrl(url)?.id === panId) return true;
  return getPanMeta(panId).shareUrlPatterns.some((re) => re.test(url));
}

function isShareUrlForPan(panId: PanId, url: string): boolean {
  if (!isValidUrlForPan(panId, url)) return false;
  return getPanMeta(panId).shareUrlPatterns.some((re) => re.test(url));
}

function clampIdleTimeoutMinutes(minutes: number): number {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return 0;
  return Math.min(MAX_IDLE_TIMEOUT_MINUTES, Math.max(MIN_IDLE_TIMEOUT_MINUTES, minutes));
}

function inferDownloadPanId(downloadUrl: string, panId?: PanId): PanId | undefined {
  if (panId) return panId;
  try {
    const host = new URL(downloadUrl).hostname.toLowerCase();
    if (
      host === 'baidupcs.com' ||
      host.endsWith('.baidupcs.com') ||
      host === 'pcs.baidu.com' ||
      host.endsWith('.pcs.baidu.com')
    ) {
      return 'baidu';
    }
    if (host === 'quark.cn' || host.endsWith('.quark.cn')) {
      return 'quark';
    }
    if (host === 'uc.cn' || host.endsWith('.uc.cn')) {
      return 'uc';
    }
    if (
      host === 'alipan.com' ||
      host.endsWith('.alipan.com') ||
      host === 'aliyundrive.com' ||
      host.endsWith('.aliyundrive.com')
    ) {
      return 'aliyun';
    }
    if (
      /(?:^|\.)(?:lanzou[a-z]?\.com|lanzou\.cn|lanzn\.com|lanzv\.com|woozooo\.com|baidupan\.com|lanrar\.com)$/.test(
        host
      )
    ) {
      return 'lanzou';
    }
  } catch {
    return undefined;
  }
  return getPanByUrl(downloadUrl)?.id;
}

export function buildBrowserDownloadHeaders(options: {
  panId?: PanId;
  downloadUrl: string;
  pageUrl: string;
  cleanUserAgent: string;
  cookieHeader?: string;
}): Record<string, string> {
  const effectivePan = inferDownloadPanId(options.downloadUrl, options.panId);
  const baseHeaders: Record<string, string> = {
    'User-Agent': getPanDownloadUserAgent(effectivePan) || options.cleanUserAgent
  };

  if (isHttpUrl(options.pageUrl)) {
    baseHeaders.Referer = options.pageUrl;
  }

  const headers = applyPanHeaderDefaults(baseHeaders, effectivePan);
  if (options.cookieHeader && options.cookieHeader.trim()) {
    headers.Cookie = options.cookieHeader.trim();
  }

  return headers;
}

export function createPanSessionCookieBridge(panSession?: Session): CookieBridge {
  const targetSession = panSession ?? session.fromPartition(PAN_SESSION_PARTITION);

  return {
    async getCookieHeader(url: string): Promise<string> {
      const cookies = await targetSession.cookies.get({ url });
      if (cookies.length === 0) return '';
      return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    },
    async applySetCookie(url: string, setCookieHeaders: string[]): Promise<void> {
      for (const rawHeader of setCookieHeaders) {
        const details = parseSetCookieHeader(url, rawHeader);
        if (!details) continue;
        try {
          await targetSession.cookies.set(details);
        } catch {
          // Ignore individual malformed or disallowed Set-Cookie headers
        }
      }
    }
  };
}

export class PanViewManager {
  private readonly mainWindow: BrowserWindow;
  private readonly panPreloadPath: string;
  private readonly vendorDir: string;
  private readonly gmXhrService: GmXhrService;
  private readonly downloadManager: IDownloadEngine;
  private readonly onPanStateChanged: (state: PanViewState) => void;
  private readonly onOpenCommandPalette: () => void;
  private readonly onToast: (toast: ToastMessage) => void;

  private readonly panSession: Session;
  private readonly cleanUserAgent: string;
  private readonly views = new Map<PanId, ManagedPanView>();
  private readonly webContentsToPan = new Map<number, PanId>();
  private readonly subWindows = new Map<number, BrowserWindow>();
  private readonly subWindowParentPan = new Map<number, PanId>();
  private readonly subWindowOwners = new Map<BrowserWindow, PanId>();
  private readonly states = new Map<PanId, PanViewState>();
  private readonly lastUrls = new Map<PanId, string>();
  private readonly pendingAutofills = new Map<PanId, PendingAutofillRecord>();
  private readonly pendingNonces = new Map<number, PendingNonceRecord>();
  private readonly injectedWebContents = new Set<number>();
  private readonly injectionEpochs = new Map<number, number>();
  private readonly lruOrder: PanId[] = [];

  private willDownloadListener:
    | ((event: ElectronEvent, item: DownloadItem, webContents: WebContents) => void)
    | null = null;
  private activePanId: PanId | null = null;
  private visible = false;
  private bounds: PanBounds = { x: 0, y: 0, width: 0, height: 0 };
  private disposed = false;
  private idleTimeoutMinutes = 0;
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null;
  private autofillSeq = 0;
  private readonly login: LoginMonitor;

  constructor(options: PanViewManagerOptions) {
    this.mainWindow = options.mainWindow;
    this.panPreloadPath = options.panPreloadPath;
    this.vendorDir = options.vendorDir;
    this.gmXhrService = options.gmXhrService;
    this.downloadManager = options.downloadManager;
    this.onPanStateChanged = options.onPanStateChanged;
    this.onOpenCommandPalette = options.onOpenCommandPalette;
    this.onToast = options.onToast;

    this.panSession = session.fromPartition(PAN_SESSION_PARTITION);
    this.cleanUserAgent = buildCleanChromeUserAgent(this.panSession.getUserAgent());
    this.panSession.setUserAgent(this.cleanUserAgent);
    this.panSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    this.panSession.setPermissionCheckHandler(() => false);

    for (const pan of PANS) {
      this.states.set(pan.id, {
        panId: pan.id,
        url: pan.homeUrl,
        title: pan.name,
        canGoBack: false,
        canGoForward: false,
        isLoading: false,
        loggedIn: false,
        scriptReady: false,
        mounted: false,
        menuCommands: []
      });
    }

    this.configureSessionInterceptors();
    this.login = new LoginMonitor(() => this.panSession.cookies.get({}), (panId, detected) => {
      const state = this.states.get(panId);
      if (state && state.loggedIn !== detected) {
        state.loggedIn = detected;
        this.emitState(panId);
      }
    });
    this.panSession.cookies.on('changed', this.login.changed);
    this.login.schedule();

    if (typeof options.idleTimeoutMinutes === 'number') {
      this.setIdleTimeoutMinutes(options.idleTimeoutMinutes);
    }
  }

  getSession(): Session {
    return this.panSession;
  }

  async getCookieHeader(url: string): Promise<string> {
    if (!isHttpUrl(url)) return '';
    try {
      const cookies = await this.panSession.cookies.get({ url });
      if (cookies.length === 0) return '';
      return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    } catch {
      return '';
    }
  }

  getStates(): PanViewState[] {
    return PANS.map((pan) => this.cloneState(this.states.get(pan.id)!));
  }

  getState(panId: PanId): PanViewState {
    const state = this.states.get(panId);
    if (!state) {
      throw new Error(`Unknown panId: ${panId}`);
    }
    return this.cloneState(state);
  }

  async switchPan(panId: PanId): Promise<PanViewState> {
    return this.switchPanInternal(panId);
  }

  private async switchPanInternal(panId: PanId, initialUrl?: string): Promise<PanViewState> {
    if (this.disposed) {
      return this.getState(panId);
    }

    const now = Date.now();
    const prevPanId = this.activePanId;
    const managed = this.ensureView(panId, initialUrl);
    managed.lastActiveAt = now;
    this.touchLru(panId);
    this.activePanId = panId;

    if (prevPanId && prevPanId !== panId) {
      const prevManaged = this.views.get(prevPanId);
      if (prevManaged) {
        prevManaged.lastActiveAt = now;
        this.detachView(prevManaged);
      }
    }

    if (this.visible) {
      this.attachView(managed);
      this.applyBounds(managed);
    }

    this.login.schedule();
    const snapshot = this.getState(panId);
    this.onPanStateChanged(snapshot);
    return snapshot;
  }

  async openShare(panId: PanId, url: string, extractCode?: string): Promise<PanViewState> {
    if (this.disposed) {
      return this.getState(panId);
    }
    if (!isValidUrlForPan(panId, url)) throw new Error('网盘地址不受信任');

    const sanitizedCode = sanitizeExtractCode(extractCode);
    this.clearPendingAutofill(panId);
    this.lastUrls.set(panId, url);
    if (sanitizedCode) {
      const token = ++this.autofillSeq;
      this.pendingAutofills.set(panId, {
        code: sanitizedCode,
        token,
        retryTimer: null,
        retried: false
      });
    }

    const alreadyMounted = (() => {
      const existing = this.views.get(panId);
      return Boolean(existing && !existing.view.webContents.isDestroyed());
    })();

    const state = await this.switchPanInternal(panId, alreadyMounted ? undefined : url);
    if (alreadyMounted) {
      const managed = this.views.get(panId);
      if (managed && !managed.view.webContents.isDestroyed()) {
        void managed.view.webContents.loadURL(url).catch(() => undefined);
      }
    }
    return state;
  }

  async navigate(panId: PanId, url: string): Promise<void> {
    if (!isValidUrlForPan(panId, url)) throw new Error('网盘地址不受信任');
    this.clearPendingAutofill(panId);
    const managed = this.ensureView(panId);
    managed.lastActiveAt = Date.now();
    this.touchLru(panId);
    this.lastUrls.set(panId, url);
    if (!managed.view.webContents.isDestroyed()) {
      await managed.view.webContents.loadURL(url);
    }
  }

  async performAction(panId: PanId, action: PanNavAction): Promise<void> {
    let managed = this.views.get(panId);
    if (!managed || managed.view.webContents.isDestroyed()) {
      if (
        action === 'reload' &&
        !this.disposed &&
        this.visible &&
        panId === this.activePanId
      ) {
        managed = this.ensureView(panId);
        managed.lastActiveAt = Date.now();
        this.touchLru(panId);
        this.attachView(managed);
        this.applyBounds(managed);
      }
      return;
    }
    const wc = managed.view.webContents;

    switch (action) {
      case 'back':
        this.clearPendingAutofill(panId);
        if (wc.navigationHistory.canGoBack()) {
          wc.navigationHistory.goBack();
        }
        break;
      case 'forward':
        this.clearPendingAutofill(panId);
        if (wc.navigationHistory.canGoForward()) {
          wc.navigationHistory.goForward();
        }
        break;
      case 'reload':
        wc.reload();
        break;
      case 'clear-cache':
        await this.panSession.clearCache();
        wc.reloadIgnoringCache();
        break;
      default:
        break;
    }
  }

  setBounds(bounds: PanBounds): void {
    this.bounds = clampBounds(bounds);
    if (!this.visible || !this.activePanId) return;
    const managed = this.views.get(this.activePanId);
    if (managed) {
      this.applyBounds(managed);
    }
  }

  restoreActiveIfNeeded(): PanViewState | null {
    if (this.disposed || !this.visible || !this.activePanId) {
      return null;
    }
    if (this.views.has(this.activePanId)) {
      return null;
    }
    const managed = this.ensureView(this.activePanId);
    managed.lastActiveAt = Date.now();
    this.touchLru(this.activePanId);
    this.attachView(managed);
    this.applyBounds(managed);
    this.login.schedule();
    return this.getState(this.activePanId);
  }

  setVisible(visible: boolean): void {
    this.visible = Boolean(visible);
    if (!this.activePanId) return;

    if (this.visible) {
      if (this.disposed) return;
      let managed = this.views.get(this.activePanId);
      if (!managed || managed.view.webContents.isDestroyed()) {
        managed = this.ensureView(this.activePanId);
        this.touchLru(this.activePanId);
      }
      managed.lastActiveAt = Date.now();
      this.attachView(managed);
      this.applyBounds(managed);
    } else {
      const managed = this.views.get(this.activePanId);
      if (!managed) return;
      managed.lastActiveAt = Date.now();
      this.detachView(managed);
    }
  }

  setIdleTimeoutMinutes(minutes: number): void {
    this.idleTimeoutMinutes = clampIdleTimeoutMinutes(minutes);
    if (this.idleTimeoutMinutes <= 0 || this.disposed) {
      if (this.idleSweepTimer) {
        clearInterval(this.idleSweepTimer);
        this.idleSweepTimer = null;
      }
      return;
    }

    if (!this.idleSweepTimer) {
      this.idleSweepTimer = setInterval(() => {
        if (!this.disposed) {
          this.hibernateInactive();
        }
      }, IDLE_SWEEP_INTERVAL_MS);
      this.idleSweepTimer.unref?.();
    }
  }

  hibernateInactive(now: number = Date.now()): PanHibernateResult {
    if (this.disposed || this.idleTimeoutMinutes <= 0) {
      return {
        evictedCount: 0,
        evictedPanIds: [],
        liveViewCount: this.views.size
      };
    }

    const idleTimeoutMs = this.idleTimeoutMinutes * 60_000;
    const evictedPanIds: PanId[] = [];

    for (const [panId, managed] of Array.from(this.views.entries())) {
      const isCurrentlyVisible = this.visible && panId === this.activePanId;
      if (isCurrentlyVisible) continue;
      if (this.hasOpenSubWindow(panId)) continue;
      if (now - managed.lastActiveAt < idleTimeoutMs) continue;
      if (this.evictView(panId)) {
        evictedPanIds.push(panId);
      }
    }

    return {
      evictedCount: evictedPanIds.length,
      evictedPanIds,
      liveViewCount: this.views.size
    };
  }

  hibernateAll(options?: { keepActive?: boolean }): PanHibernateResult {
    const keepActive = options?.keepActive === true;
    const evictedPanIds: PanId[] = [];

    for (const panId of Array.from(this.views.keys())) {
      if (keepActive && this.visible && panId === this.activePanId) continue;
      if (this.hasOpenSubWindow(panId)) continue;
      if (this.evictView(panId)) {
        evictedPanIds.push(panId);
      }
    }

    return {
      evictedCount: evictedPanIds.length,
      evictedPanIds,
      liveViewCount: this.views.size
    };
  }

  getRuntimeStats(): PanRuntimeStats {
    return {
      liveViewCount: this.views.size,
      maxCachedViews: MAX_CACHED_VIEWS,
      livePanIds: Array.from(this.views.keys())
    };
  }

  triggerMenu(panId: PanId, commandId: string): void {
    const managed = this.views.get(panId);
    if (!managed || managed.view.webContents.isDestroyed()) return;
    managed.view.webContents.send('gm:trigger-menu', commandId);
  }

  registerMenuCommand(sender: WebContents, id: string, title: string): void {
    const panId = this.webContentsToPan.get(sender.id);
    if (!panId) return;
    const state = this.states.get(panId);
    if (!state) return;

    const cleanId = String(id || '').trim();
    const cleanTitle = String(title || '').trim();
    if (!cleanId || !cleanTitle) return;

    const existing = state.menuCommands.find((cmd) => cmd.id === cleanId);
    if (existing) {
      existing.title = cleanTitle;
    } else {
      state.menuCommands.push({ id: cleanId, title: cleanTitle });
    }
    this.emitState(panId);
  }

  markScriptReady(sender: WebContents): void {
    const panId = this.webContentsToPan.get(sender.id);
    if (!panId) return;
    const state = this.states.get(panId);
    if (!state || state.scriptReady) return;
    state.scriptReady = true;
    this.emitState(panId);
  }

  openInTab(url: string, opts?: { active?: boolean }, sender?: WebContents): void {
    if (!isSafePage(url)) return;
    if (matchesScriptPattern(url)) {
      const parentPanId = sender ? this.resolvePanIdForSender(sender) : undefined;
      this.openSubWindow(url, parentPanId, opts?.active !== false);
      return;
    }
    void shell.openExternal(url);
  }

  private createSubWindowOptions(active = true): Electron.BrowserWindowConstructorOptions {
    return {
      width: 980,
      height: 700,
      show: active,
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: {
        preload: this.panPreloadPath,
        partition: PAN_SESSION_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    };
  }

  private guardNavigation(wc: WebContents, owner?: PanId): void {
    wc.on('will-navigate', (event) => {
      const { url } = event;
      if (url === 'about:blank' || isPanPage(url, owner)) return;
      event.preventDefault();
      if (isSafePage(url)) void shell.openExternal(url).catch(() => undefined);
    });
    wc.on('will-redirect', (event) => {
      if (event.isMainFrame && !isPanPage(event.url, owner)) event.preventDefault();
    });
    wc.on('did-navigate', () => this.gmXhrService.abortAllForOwner(String(wc.id)));
    wc.setWindowOpenHandler(this.buildPopupWindowOpenHandler(owner));
  }

  private buildPopupWindowOpenHandler(owner?: PanId) {
    return ({ url: nextUrl }: Electron.HandlerDetails): Electron.WindowOpenHandlerResponse => {
      if (nextUrl === '' || nextUrl === 'about:blank' || isPanPage(nextUrl, owner)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: this.createSubWindowOptions(true)
        };
      }
      if (isSafePage(nextUrl)) void shell.openExternal(nextUrl).catch(() => undefined);
      return { action: 'deny' };
    };
  }

  private attachSubWindowLifecycle(subWin: BrowserWindow, parentPanId?: PanId): void {
    const wc = subWin.webContents;
    const wcId = wc.id;
    wc.setUserAgent(this.cleanUserAgent);
    this.subWindows.set(wcId, subWin);
    if (parentPanId) {
      this.subWindowParentPan.set(wcId, parentPanId);
      this.subWindowOwners.set(subWin, parentPanId);
    }

    this.guardNavigation(wc, parentPanId);
    wc.on('did-create-window', (childWin) => {
      this.attachSubWindowLifecycle(childWin, parentPanId);
    });

    wc.on('did-navigate', () => {
      this.bumpEpoch(wcId);
      this.injectedWebContents.delete(wcId);
      this.pendingNonces.delete(wcId);
    });

    wc.on('dom-ready', () => {
      const currentUrl = wc.getURL();
      if (matchesScriptPattern(currentUrl) && !this.injectedWebContents.has(wcId)) {
        void this.injectIntoWebContents(wc, parentPanId ?? getPanByUrl(currentUrl)?.id, true);
      }
    });

    wc.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
      if (!isMainFrame) return;
      const currentUrl = wc.getURL();
      if (matchesScriptPattern(currentUrl) && !this.injectedWebContents.has(wcId)) {
        void this.injectIntoWebContents(wc, parentPanId ?? getPanByUrl(currentUrl)?.id, true);
      }
    });

    subWin.on('closed', () => {
      this.subWindows.delete(wcId);
      this.subWindowParentPan.delete(wcId);
      this.subWindowOwners.delete(subWin);
      this.pendingNonces.delete(wcId);
      this.injectedWebContents.delete(wcId);
      this.injectionEpochs.delete(wcId);
      this.gmXhrService.abortAllForOwner(String(wcId));
      this.login.schedule();
    });
  }

  openSubWindow(url: string, parentPanId?: PanId, active = true): BrowserWindow | null {
    if (this.disposed || !isPanPage(url, parentPanId)) return null;

    const subWin = new BrowserWindow(this.createSubWindowOptions(active));
    this.attachSubWindowLifecycle(subWin, parentPanId);
    void subWin.loadURL(url).catch(() => undefined);
    return subWin;
  }

  closeSubWindow(sender: WebContents): boolean {
    const subWin = this.subWindows.get(sender.id);
    if (!subWin) {
      return false;
    }
    if (!subWin.isDestroyed()) {
      subWin.close();
    }
    return true;
  }

  isSubWindowSender(sender: WebContents): boolean {
    return this.subWindows.has(sender.id);
  }

  isRegisteredPanSender(sender: WebContents): boolean {
    return this.webContentsToPan.has(sender.id) || this.subWindows.has(sender.id);
  }

  isAuthorizedPanSender(sender: WebContents, frameUrl?: string): boolean {
    if (!this.isRegisteredPanSender(sender)) {
      return false;
    }
    const candidateUrl = frameUrl || (sender.isDestroyed() ? '' : sender.getURL());
    return matchesScriptPattern(candidateUrl);
  }

  resolvePanIdForSender(sender: WebContents): PanId | undefined {
    const direct = this.webContentsToPan.get(sender.id);
    if (direct) return direct;
    const fromSub = this.subWindowParentPan.get(sender.id);
    if (fromSub) return fromSub;
    if (!sender.isDestroyed()) {
      return getPanByUrl(sender.getURL())?.id;
    }
    return undefined;
  }

  claimNonce(sender: WebContents, candidateNonce: unknown, frameUrl?: string): boolean {
    if (!this.isAuthorizedPanSender(sender, frameUrl)) {
      return false;
    }
    if (typeof candidateNonce !== 'string' || candidateNonce.length < 16) {
      return false;
    }

    const record = this.pendingNonces.get(sender.id);
    if (!record) {
      return false;
    }

    const expectedBuf = Buffer.from(record.nonce, 'utf8');
    const actualBuf = Buffer.from(candidateNonce, 'utf8');
    const matched =
      expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);

    if (matched) {
      this.pendingNonces.delete(sender.id);
      return true;
    }

    record.failedAttempts++;
    if (record.failedAttempts >= 5) {
      this.pendingNonces.delete(sender.id);
    }
    return false;
  }

  broadcastGmChange(
    change: { key: string; value?: unknown; deleted?: boolean },
    scopePanId?: PanId
  ): void {
    const effectiveScope =
      scopePanId ?? (change.key === 'baidu_access_token' ? 'baidu' : undefined);
    for (const [panId, managed] of this.views.entries()) {
      if (effectiveScope && panId !== effectiveScope) continue;
      if (!managed.view.webContents.isDestroyed()) {
        managed.view.webContents.send('gm:changed', change);
      }
    }
    for (const [wcId, subWin] of this.subWindows.entries()) {
      if (effectiveScope && this.subWindowParentPan.get(wcId) !== effectiveScope) continue;
      if (!subWin.isDestroyed() && !subWin.webContents.isDestroyed()) {
        subWin.webContents.send('gm:changed', change);
      }
    }
  }

  disposeAll(): void {
    this.panSession.cookies.removeListener('changed', this.login.changed);
    this.login.dispose();
    this.disposed = true;
    this.gmXhrService.abortAll();

    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
    for (const panId of Array.from(this.pendingAutofills.keys())) {
      this.clearPendingAutofill(panId);
    }

    if (this.willDownloadListener) {
      this.panSession.removeListener('will-download', this.willDownloadListener);
      this.willDownloadListener = null;
    }
    this.panSession.webRequest.onHeadersReceived(null);

    for (const subWin of Array.from(this.subWindows.values())) {
      if (!subWin.isDestroyed()) {
        subWin.destroy();
      }
    }
    this.subWindows.clear();
    this.subWindowParentPan.clear();
    this.subWindowOwners.clear();

    for (const [panId, managed] of Array.from(this.views.entries())) {
      this.detachView(managed);
      if (!managed.view.webContents.isDestroyed()) {
        managed.view.webContents.close({ waitForBeforeUnload: false });
      }
      const state = this.states.get(panId);
      if (state) {
        state.mounted = false;
        state.isLoading = false;
        state.scriptReady = false;
        state.menuCommands = [];
      }
    }
    this.views.clear();
    this.webContentsToPan.clear();
    this.pendingNonces.clear();
    this.injectedWebContents.clear();
    this.injectionEpochs.clear();
    this.lruOrder.length = 0;
  }

  private bumpEpoch(wcId: number): number {
    const next = (this.injectionEpochs.get(wcId) ?? 0) + 1;
    this.injectionEpochs.set(wcId, next);
    return next;
  }

  private configureSessionInterceptors(): void {
    this.panSession.webRequest.onHeadersReceived((details, callback) => {
      if (
        details.resourceType !== 'mainFrame' ||
        !details.responseHeaders ||
        !matchesScriptPattern(details.url)
      ) {
        callback({ responseHeaders: details.responseHeaders });
        return;
      }

      const updatedHeaders: Record<string, string[]> = {};
      for (const [key, values] of Object.entries(details.responseHeaders)) {
        if (key.toLowerCase() === 'content-security-policy') {
          updatedHeaders[key] = values.map(relaxCspPolicy);
        } else {
          updatedHeaders[key] = values;
        }
      }
      callback({ responseHeaders: updatedHeaders });
    });

    this.willDownloadListener = (event, item, webContents) => {
      const downloadUrl = item.getURL();
      if (!isHttpUrl(downloadUrl)) {
        return;
      }

      // Read DownloadItem metadata BEFORE canceling the native download
      const filename = item.getFilename() || undefined;
      const totalBytes = item.getTotalBytes();
      const size = totalBytes > 0 ? totalBytes : undefined;
      const pageUrl = !webContents.isDestroyed() ? webContents.getURL() : '';
      const panId =
        this.resolvePanIdForSender(webContents) ??
        getPanByUrl(pageUrl)?.id ??
        getPanByUrl(downloadUrl)?.id;

      event.preventDefault();
      item.cancel();

      void (async () => {
        try {
          const cookieHeader = await this.getCookieHeader(downloadUrl);
          const headers = buildBrowserDownloadHeaders({
            panId,
            downloadUrl,
            pageUrl,
            cleanUserAgent: this.cleanUserAgent,
            cookieHeader
          });

          const snap = await this.downloadManager.enqueue({
            url: downloadUrl,
            filename,
            size,
            headers,
            panId
          }, 'browser');

          this.onToast({
            id: randomUUID(),
            level: 'success',
            text: `已接管下载：${snap.filename}`,
            actionLabel: '查看下载',
            actionRoute: 'downloads'
          });
        } catch (err) {
          this.onToast({
            id: randomUUID(),
            level: 'error',
            text: `接管下载失败：${err instanceof Error ? err.message : String(err)}`
          });
        }
      })();
    };

    this.panSession.on('will-download', this.willDownloadListener);
  }

  private ensureView(panId: PanId, initialUrl?: string): ManagedPanView {
    const existing = this.views.get(panId);
    if (existing && !existing.view.webContents.isDestroyed()) {
      return existing;
    }

    this.evictIfNeeded(panId);

    const meta = getPanMeta(panId);
    const view = new WebContentsView({
      webPreferences: {
        preload: this.panPreloadPath,
        partition: PAN_SESSION_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: true
      }
    });

    const wc = view.webContents;
    const wcId = wc.id;
    wc.setUserAgent(this.cleanUserAgent);
    if (!wc.isDestroyed()) {
      wc.setAudioMuted(true);
    }

    const managed: ManagedPanView = {
      panId,
      view,
      webContentsId: wcId,
      attached: false,
      lastActiveAt: Date.now()
    };

    this.views.set(panId, managed);
    this.webContentsToPan.set(wcId, panId);
    this.touchLru(panId);

    const state = this.states.get(panId);
    if (state) {
      state.mounted = true;
      this.emitState(panId);
    }

    wc.on('before-input-event', (event, input) => {
      if (
        input.type === 'keyDown' &&
        !input.isAutoRepeat &&
        (input.control || input.meta) &&
        !input.alt &&
        !input.shift &&
        input.key.toLowerCase() === 'k'
      ) {
        event.preventDefault();
        this.onOpenCommandPalette();
      }
    });

    this.guardNavigation(wc, panId);
    wc.on('did-create-window', (childWin) => {
      this.attachSubWindowLifecycle(childWin, panId);
    });

    wc.on('did-start-loading', () => {
      const state = this.states.get(panId);
      if (!state) return;
      state.isLoading = true;
      this.emitState(panId);
    });

    wc.on('did-stop-loading', () => {
      this.syncNavMetadata(panId, wc, false);
      this.login.schedule();
    });

    wc.on('did-finish-load', () => {
      void this.tryAutofillPendingShare(panId, wc);
    });

    wc.on('page-title-updated', (_event, title) => {
      const state = this.states.get(panId);
      if (!state) return;
      state.title = title || meta.name;
      this.emitState(panId);
    });

    wc.on('did-navigate', (_event, url) => {
      managed.lastActiveAt = Date.now();
      const nextUrl = (typeof url === 'string' && url) || wc.getURL();
      if (nextUrl && !isShareUrlForPan(panId, nextUrl)) {
        this.clearPendingAutofill(panId);
      }
      this.bumpEpoch(wcId);
      this.injectedWebContents.delete(wcId);
      this.pendingNonces.delete(wcId);
      const state = this.states.get(panId);
      if (state) {
        state.menuCommands = [];
        state.scriptReady = false;
      }
      this.syncNavMetadata(panId, wc);
    });

    wc.on('dom-ready', () => {
      this.syncNavMetadata(panId, wc);

      const currentUrl = wc.getURL();
      if (matchesScriptPattern(currentUrl) && !this.injectedWebContents.has(wcId)) {
        void this.injectIntoWebContents(wc, panId, false);
      }
      this.login.schedule();
    });

    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (!isMainFrame) return;
      managed.lastActiveAt = Date.now();
      const currentUrl = (typeof url === 'string' && url) || wc.getURL();
      if (currentUrl && !isShareUrlForPan(panId, currentUrl)) {
        this.clearPendingAutofill(panId);
      }
      this.login.schedule();
      this.syncNavMetadata(panId, wc);
      if (matchesScriptPattern(currentUrl) && !this.injectedWebContents.has(wcId)) {
        void this.injectIntoWebContents(wc, panId, false);
      }
    });

    wc.on('destroyed', () => {
      this.webContentsToPan.delete(wcId);
      this.pendingNonces.delete(wcId);
      this.injectedWebContents.delete(wcId);
      this.injectionEpochs.delete(wcId);
      this.gmXhrService.abortAllForOwner(String(wcId));
      if (this.views.get(panId)?.webContentsId === wcId) {
        this.views.delete(panId);
        const idx = this.lruOrder.indexOf(panId);
        if (idx !== -1) this.lruOrder.splice(idx, 1);
        this.clearPendingAutofill(panId);
        const curState = this.states.get(panId);
        if (curState) {
          curState.mounted = false;
          curState.isLoading = false;
          curState.scriptReady = false;
          curState.menuCommands = [];
          this.emitState(panId);
        }
      }
    });

    const targetUrl =
      initialUrl && isHttpUrl(initialUrl)
        ? initialUrl
        : this.lastUrls.get(panId) ?? meta.homeUrl;
    void wc.loadURL(targetUrl).catch(() => undefined);
    return managed;
  }

  private async injectIntoWebContents(
    wc: WebContents,
    panId: PanId | undefined,
    isSubWindow: boolean
  ): Promise<void> {
    if (this.disposed || wc.isDestroyed()) return;

    const wcId = wc.id;
    const epoch = this.bumpEpoch(wcId);
    const nonce = randomBytes(24).toString('hex');
    this.pendingNonces.set(wcId, { nonce, failedAttempts: 0 });
    this.injectedWebContents.add(wcId);

    try {
      const bundle = buildInjectionBundle(this.vendorDir, {
        nonce,
        panId,
        isSubWindow
      });
      if (wc.isDestroyed() || this.injectionEpochs.get(wcId) !== epoch) {
        if (this.pendingNonces.get(wcId)?.nonce === nonce) {
          this.pendingNonces.delete(wcId);
        }
        return;
      }
      await wc.executeJavaScript(bundle, true);
    } catch {
      if (this.pendingNonces.get(wcId)?.nonce === nonce) {
        this.pendingNonces.delete(wcId);
      }
      if (this.injectionEpochs.get(wcId) === epoch) {
        this.injectedWebContents.delete(wcId);
      }
    }
  }

  private hasOpenSubWindow(panId: PanId): boolean {
    for (const [subWin, ownerPanId] of this.subWindowOwners.entries()) {
      if (ownerPanId === panId && !subWin.isDestroyed()) {
        return true;
      }
    }
    return false;
  }

  private clearPendingAutofill(panId: PanId): void {
    const record = this.pendingAutofills.get(panId);
    if (!record) return;
    if (record.retryTimer) {
      clearTimeout(record.retryTimer);
      record.retryTimer = null;
    }
    this.pendingAutofills.delete(panId);
  }

  private async tryAutofillPendingShare(panId: PanId, wc: WebContents): Promise<void> {
    const pending = this.pendingAutofills.get(panId);
    if (!pending || this.disposed || wc.isDestroyed()) return;
    if (this.views.get(panId)?.webContentsId !== wc.id) return;

    const currentUrl = wc.getURL();
    if (!currentUrl || !isShareUrlForPan(panId, currentUrl)) {
      return;
    }

    const script = buildExtractCodeAutofillScript(pending.code);
    if (!script) {
      this.clearPendingAutofill(panId);
      return;
    }

    const { token } = pending;
    if (pending.retryTimer) {
      return;
    }

    try {
      const result = await wc.executeJavaScript(script, true);
      const latest = this.pendingAutofills.get(panId);
      if (!latest || latest.token !== token) return;

      if (result === 'filled' || latest.retried) {
        this.clearPendingAutofill(panId);
        return;
      }

      latest.retried = true;
      latest.retryTimer = setTimeout(() => {
        latest.retryTimer = null;
        if (this.disposed) return;
        const current = this.pendingAutofills.get(panId);
        if (!current || current.token !== token) return;
        const live = this.views.get(panId);
        if (!live || live.view.webContents.isDestroyed() || live.webContentsId !== wc.id) {
          this.clearPendingAutofill(panId);
          return;
        }
        void this.runAutofillRetry(panId, live.view.webContents, token);
      }, AUTOFILL_RETRY_DELAY_MS);
      latest.retryTimer.unref?.();
    } catch {
      const latest = this.pendingAutofills.get(panId);
      if (latest && latest.token === token) {
        this.clearPendingAutofill(panId);
      }
    }
  }

  private async runAutofillRetry(
    panId: PanId,
    wc: WebContents,
    token: number
  ): Promise<void> {
    const pending = this.pendingAutofills.get(panId);
    if (!pending || pending.token !== token || this.disposed || wc.isDestroyed()) {
      return;
    }

    // Clear before awaiting so a concurrent did-finish-load cannot trigger a 3rd run
    this.clearPendingAutofill(panId);

    try {
      const currentUrl = wc.getURL();
      if (currentUrl && isShareUrlForPan(panId, currentUrl)) {
        const script = buildExtractCodeAutofillScript(pending.code);
        if (script) {
          await wc.executeJavaScript(script, true);
        }
      }
    } catch {
      // Best-effort retry; silent fallback
    }
  }

  private evictView(panId: PanId): boolean {
    const managed = this.views.get(panId);
    if (!managed) return false;

    const wc = managed.view.webContents;
    if (!wc.isDestroyed()) {
      const currentUrl = wc.getURL();
      if (currentUrl && isValidUrlForPan(panId, currentUrl)) {
        this.lastUrls.set(panId, currentUrl);
      }
    }

    this.views.delete(panId);
    const idx = this.lruOrder.indexOf(panId);
    if (idx !== -1) this.lruOrder.splice(idx, 1);

    this.clearPendingAutofill(panId);
    this.detachView(managed);
    this.webContentsToPan.delete(managed.webContentsId);
    this.pendingNonces.delete(managed.webContentsId);
    this.injectedWebContents.delete(managed.webContentsId);
    this.injectionEpochs.delete(managed.webContentsId);
    this.gmXhrService.abortAllForOwner(String(managed.webContentsId));

    if (!wc.isDestroyed()) {
      wc.close({ waitForBeforeUnload: false });
    }

    const state = this.states.get(panId);
    if (state) {
      const preservedUrl = this.lastUrls.get(panId);
      if (preservedUrl) {
        state.url = preservedUrl;
      }
      state.mounted = false;
      state.isLoading = false;
      state.scriptReady = false;
      state.menuCommands = [];
      this.emitState(panId);
    }

    return true;
  }

  private evictIfNeeded(incomingPanId: PanId): void {
    while (this.views.size >= MAX_CACHED_VIEWS) {
      const candidate =
        this.lruOrder.find(
          (id) =>
            id !== this.activePanId &&
            id !== incomingPanId &&
            this.views.has(id) &&
            !this.hasOpenSubWindow(id)
        ) ??
        this.lruOrder.find(
          (id) => id !== this.activePanId && id !== incomingPanId && this.views.has(id)
        );
      if (!candidate) break;
      this.evictView(candidate);
    }
  }

  private touchLru(panId: PanId): void {
    const idx = this.lruOrder.indexOf(panId);
    if (idx !== -1) {
      this.lruOrder.splice(idx, 1);
    }
    this.lruOrder.push(panId);
  }

  private attachView(managed: ManagedPanView): void {
    const wc = managed.view.webContents;
    if (!wc.isDestroyed()) {
      wc.setAudioMuted(false);
    }
    if (managed.attached || this.mainWindow.isDestroyed()) return;
    try {
      this.mainWindow.contentView.addChildView(managed.view);
      managed.attached = true;
    } catch {
      // Ignore if window is tearing down
    }
  }

  private detachView(managed: ManagedPanView): void {
    const wc = managed.view.webContents;
    if (!wc.isDestroyed()) {
      wc.setAudioMuted(true);
    }
    if (!managed.attached || this.mainWindow.isDestroyed()) return;
    try {
      this.mainWindow.contentView.removeChildView(managed.view);
    } catch {
      // Ignore if already removed or window destroyed
    }
    managed.attached = false;
  }

  private applyBounds(managed: ManagedPanView): void {
    if (this.mainWindow.isDestroyed() || managed.view.webContents.isDestroyed()) return;
    managed.view.setBounds(this.bounds);
  }

  private syncNavMetadata(panId: PanId, wc: WebContents, isLoading?: boolean): void {
    if (wc.isDestroyed()) return;
    const state = this.states.get(panId);
    if (!state) return;
    const meta = getPanMeta(panId);

    const url = wc.getURL();
    if (url) {
      state.url = url;
      if (isValidUrlForPan(panId, url)) {
        this.lastUrls.set(panId, url);
      }
    }
    const title = wc.getTitle();
    if (title) state.title = title;
    else if (!state.title) state.title = meta.name;

    state.canGoBack = wc.navigationHistory.canGoBack();
    state.canGoForward = wc.navigationHistory.canGoForward();
    if (typeof isLoading === 'boolean') {
      state.isLoading = isLoading;
    }
    this.emitState(panId);
  }

  private emitState(panId: PanId): void {
    const state = this.states.get(panId);
    if (!state) return;
    this.onPanStateChanged(this.cloneState(state));
  }

  private cloneState(state: PanViewState): PanViewState {
    return {
      ...state,
      menuCommands: state.menuCommands.map((cmd) => ({ ...cmd }))
    };
  }
}
