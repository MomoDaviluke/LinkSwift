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
import type {
  PanBounds,
  PanId,
  PanNavAction,
  PanViewState,
  ToastMessage
} from '../../shared/types';
import type { DownloadManager } from '../download/download-manager';
import type { CookieBridge, GmXhrService } from './gm-xhr';
import { buildInjectionBundle, matchesScriptPattern } from './script-injector';

export const PAN_SESSION_PARTITION = 'persist:linkswift-pan';
const MAX_CACHED_VIEWS = 4;

interface ManagedPanView {
  panId: PanId;
  view: WebContentsView;
  webContentsId: number;
  attached: boolean;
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
  downloadManager: DownloadManager;
  onPanStateChanged: (state: PanViewState) => void;
  onOpenCommandPalette: () => void;
  onToast: (toast: ToastMessage) => void;
}

function buildCleanChromeUserAgent(baseUa: string): string {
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
  private readonly downloadManager: DownloadManager;
  private readonly onPanStateChanged: (state: PanViewState) => void;
  private readonly onOpenCommandPalette: () => void;
  private readonly onToast: (toast: ToastMessage) => void;

  private readonly panSession: Session;
  private readonly cleanUserAgent: string;
  private readonly views = new Map<PanId, ManagedPanView>();
  private readonly webContentsToPan = new Map<number, PanId>();
  private readonly subWindows = new Map<number, BrowserWindow>();
  private readonly subWindowParentPan = new Map<number, PanId>();
  private readonly states = new Map<PanId, PanViewState>();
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
        menuCommands: []
      });
    }

    this.configureSessionInterceptors();
    void this.refreshAllLoginStatuses();
  }

  getSession(): Session {
    return this.panSession;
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
    if (this.disposed) {
      return this.getState(panId);
    }

    const prevPanId = this.activePanId;
    const managed = this.ensureView(panId);
    this.touchLru(panId);
    this.activePanId = panId;

    if (prevPanId && prevPanId !== panId) {
      const prevManaged = this.views.get(prevPanId);
      if (prevManaged) {
        this.detachView(prevManaged);
      }
    }

    if (this.visible) {
      this.attachView(managed);
      this.applyBounds(managed);
    }

    void this.refreshLoginStatus(panId);
    const snapshot = this.getState(panId);
    this.onPanStateChanged(snapshot);
    return snapshot;
  }

  async openShare(panId: PanId, url: string): Promise<PanViewState> {
    if (!isHttpUrl(url)) {
      throw new Error('Only http:// and https:// URLs are allowed');
    }
    const state = await this.switchPan(panId);
    const managed = this.views.get(panId);
    if (managed && !managed.view.webContents.isDestroyed()) {
      void managed.view.webContents.loadURL(url).catch(() => undefined);
    }
    return state;
  }

  async navigate(panId: PanId, url: string): Promise<void> {
    if (!isHttpUrl(url)) {
      throw new Error('Only http:// and https:// URLs are allowed');
    }
    const managed = this.ensureView(panId);
    this.touchLru(panId);
    if (!managed.view.webContents.isDestroyed()) {
      await managed.view.webContents.loadURL(url);
    }
  }

  async performAction(panId: PanId, action: PanNavAction): Promise<void> {
    const managed = this.views.get(panId);
    if (!managed || managed.view.webContents.isDestroyed()) return;
    const wc = managed.view.webContents;

    switch (action) {
      case 'back':
        if (wc.navigationHistory.canGoBack()) {
          wc.navigationHistory.goBack();
        }
        break;
      case 'forward':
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

  setVisible(visible: boolean): void {
    this.visible = Boolean(visible);
    if (!this.activePanId) return;
    const managed = this.views.get(this.activePanId);
    if (!managed) return;

    if (this.visible) {
      this.attachView(managed);
      this.applyBounds(managed);
    } else {
      this.detachView(managed);
    }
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
    if (!isHttpUrl(url)) return;
    if (matchesScriptPattern(url)) {
      const parentPanId = sender ? this.resolvePanIdForSender(sender) : undefined;
      this.openSubWindow(url, parentPanId, opts?.active !== false);
      return;
    }
    void shell.openExternal(url);
  }

  openSubWindow(url: string, parentPanId?: PanId, active = true): BrowserWindow | null {
    if (this.disposed || !isHttpUrl(url)) return null;

    const subWin = new BrowserWindow({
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
    });

    const wc = subWin.webContents;
    const wcId = wc.id;
    wc.setUserAgent(this.cleanUserAgent);
    this.subWindows.set(wcId, subWin);
    if (parentPanId) {
      this.subWindowParentPan.set(wcId, parentPanId);
    }

    wc.setWindowOpenHandler(({ url: nextUrl }) => {
      if (isHttpUrl(nextUrl)) {
        if (matchesScriptPattern(nextUrl)) {
          this.openSubWindow(nextUrl, parentPanId, true);
        } else {
          void shell.openExternal(nextUrl);
        }
      }
      return { action: 'deny' };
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
      this.pendingNonces.delete(wcId);
      this.injectedWebContents.delete(wcId);
      this.injectionEpochs.delete(wcId);
      this.gmXhrService.abortAllForOwner(String(wcId));
      if (parentPanId) {
        void this.refreshLoginStatus(parentPanId);
      }
    });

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

  broadcastGmChange(change: { key: string; value?: unknown; deleted?: boolean }): void {
    for (const managed of this.views.values()) {
      if (!managed.view.webContents.isDestroyed()) {
        managed.view.webContents.send('gm:changed', change);
      }
    }
    for (const subWin of this.subWindows.values()) {
      if (!subWin.isDestroyed() && !subWin.webContents.isDestroyed()) {
        subWin.webContents.send('gm:changed', change);
      }
    }
  }

  async refreshAllLoginStatuses(): Promise<void> {
    await Promise.allSettled(PANS.map((pan) => this.refreshLoginStatus(pan.id)));
  }

  async refreshLoginStatus(panId: PanId): Promise<void> {
    if (this.disposed) return;
    const meta = getPanMeta(panId);
    const state = this.states.get(panId);
    if (!state) return;

    try {
      const allCookies = await this.panSession.cookies.get({});
      const authNames = new Set(meta.authCookieNames.map((n) => n.toLowerCase()));
      const loggedIn = allCookies.some((cookie) => {
        if (!cookie.value || !cookie.domain) return false;
        const normalizedDomain = cookie.domain.replace(/^\./, '').toLowerCase();
        const domainMatches = meta.cookieDomains.some(
          (d) => normalizedDomain === d || normalizedDomain.endsWith(`.${d}`)
        );
        return domainMatches && authNames.has(cookie.name.toLowerCase());
      });

      if (state.loggedIn !== loggedIn) {
        state.loggedIn = loggedIn;
        this.emitState(panId);
      }
    } catch {
      // Ignore transient cookie query failures
    }
  }

  disposeAll(): void {
    this.disposed = true;
    this.gmXhrService.abortAll();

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

    for (const managed of Array.from(this.views.values())) {
      this.detachView(managed);
      if (!managed.view.webContents.isDestroyed()) {
        managed.view.webContents.close({ waitForBeforeUnload: false });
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
          const headers: Record<string, string> = {
            'User-Agent': this.cleanUserAgent
          };
          if (isHttpUrl(pageUrl)) {
            headers.Referer = pageUrl;
          }
          const cookies = await this.panSession.cookies.get({ url: downloadUrl });
          if (cookies.length > 0) {
            headers.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
          }

          const snap = await this.downloadManager.enqueue({
            url: downloadUrl,
            filename,
            size,
            headers,
            panId
          });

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

  private ensureView(panId: PanId): ManagedPanView {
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
        sandbox: true
      }
    });

    const wc = view.webContents;
    const wcId = wc.id;
    wc.setUserAgent(this.cleanUserAgent);

    const managed: ManagedPanView = {
      panId,
      view,
      webContentsId: wcId,
      attached: false
    };

    this.views.set(panId, managed);
    this.webContentsToPan.set(wcId, panId);
    this.touchLru(panId);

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

    wc.setWindowOpenHandler(({ url }) => {
      if (isHttpUrl(url)) {
        this.openSubWindow(url, panId, true);
      }
      return { action: 'deny' };
    });

    wc.on('did-start-loading', () => {
      const state = this.states.get(panId);
      if (!state) return;
      state.isLoading = true;
      this.emitState(panId);
    });

    wc.on('did-stop-loading', () => {
      this.syncNavMetadata(panId, wc, false);
      void this.refreshLoginStatus(panId);
    });

    wc.on('page-title-updated', (_event, title) => {
      const state = this.states.get(panId);
      if (!state) return;
      state.title = title || meta.name;
      this.emitState(panId);
    });

    wc.on('did-navigate', () => {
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
      void this.refreshLoginStatus(panId);
    });

    wc.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
      if (!isMainFrame) return;
      this.syncNavMetadata(panId, wc);
      const currentUrl = wc.getURL();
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
      }
    });

    void wc.loadURL(meta.homeUrl).catch(() => undefined);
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

  private evictIfNeeded(incomingPanId: PanId): void {
    while (this.views.size >= MAX_CACHED_VIEWS) {
      const candidate = this.lruOrder.find(
        (id) => id !== this.activePanId && id !== incomingPanId && this.views.has(id)
      );
      if (!candidate) break;

      const managed = this.views.get(candidate)!;
      this.views.delete(candidate);
      const idx = this.lruOrder.indexOf(candidate);
      if (idx !== -1) this.lruOrder.splice(idx, 1);

      this.detachView(managed);
      this.webContentsToPan.delete(managed.webContentsId);
      this.pendingNonces.delete(managed.webContentsId);
      this.injectedWebContents.delete(managed.webContentsId);
      this.injectionEpochs.delete(managed.webContentsId);
      this.gmXhrService.abortAllForOwner(String(managed.webContentsId));

      if (!managed.view.webContents.isDestroyed()) {
        managed.view.webContents.close({ waitForBeforeUnload: false });
      }

      const state = this.states.get(candidate);
      if (state) {
        state.isLoading = false;
        state.scriptReady = false;
        state.menuCommands = [];
        this.emitState(candidate);
      }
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
    if (managed.attached || this.mainWindow.isDestroyed()) return;
    try {
      this.mainWindow.contentView.addChildView(managed.view);
      managed.attached = true;
    } catch {
      // Ignore if window is tearing down
    }
  }

  private detachView(managed: ManagedPanView): void {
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
    if (url) state.url = url;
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
