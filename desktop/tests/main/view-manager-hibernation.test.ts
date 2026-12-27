import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PanViewState } from '../../src/shared/types';

const mockState = vi.hoisted(() => {
  class SimpleEmitter {
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

    on(event: string, fn: (...args: unknown[]) => void) {
      const list = this.listeners.get(event) ?? [];
      list.push(fn);
      this.listeners.set(event, list);
      return this;
    }

    removeListener(event: string, fn: (...args: unknown[]) => void) {
      const list = this.listeners.get(event);
      if (!list) return this;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
      return this;
    }

    removeAllListeners(event?: string) {
      if (event) this.listeners.delete(event);
      else this.listeners.clear();
      return this;
    }

    emit(event: string, ...args: unknown[]) {
      const list = this.listeners.get(event);
      if (!list) return false;
      for (const fn of [...list]) {
        fn(...args);
      }
      return list.length > 0;
    }
  }

  let nextWcId = 1;
  const createdViews: Array<{
    options: Record<string, unknown>;
    webContents: MockWebContents;
    setBounds: ReturnType<typeof vi.fn>;
  }> = [];
  const createdSubWindows: MockBrowserWindow[] = [];

  class MockWebContents extends SimpleEmitter {
    id = nextWcId++;
    url = '';
    title = '';
    destroyed = false;
    muted = false;
    userAgent = '';
    navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: vi.fn(),
      goForward: vi.fn()
    };
    setUserAgent = vi.fn((ua: string) => {
      this.userAgent = ua;
    });
    setAudioMuted = vi.fn((muted: boolean) => {
      this.muted = muted;
    });
    setWindowOpenHandler = vi.fn();
    loadURL = vi.fn(async (url: string) => {
      this.url = url;
    });
    executeJavaScript = vi.fn(async (_code: string, _gesture?: boolean) => 'not-found');
    getURL = () => this.url;
    getTitle = () => this.title;
    isDestroyed = () => this.destroyed;
    close = vi.fn(() => {
      if (!this.destroyed) {
        this.destroyed = true;
        this.emit('destroyed');
      }
    });
    send = vi.fn();
    reload = vi.fn();
    reloadIgnoringCache = vi.fn();
  }

  class MockWebContentsView {
    webContents = new MockWebContents();
    setBounds = vi.fn();
    constructor(public options: Record<string, unknown>) {
      createdViews.push({
        options,
        webContents: this.webContents,
        setBounds: this.setBounds
      });
    }
  }

  class MockBrowserWindow extends SimpleEmitter {
    webContents = new MockWebContents();
    destroyed = false;
    contentView = {
      addChildView: vi.fn(),
      removeChildView: vi.fn()
    };
    constructor(_options?: Record<string, unknown>) {
      super();
      createdSubWindows.push(this);
    }
    isDestroyed = () => this.destroyed;
    loadURL = vi.fn(async (url: string) => {
      this.webContents.url = url;
    });
    close = vi.fn(() => {
      if (!this.destroyed) {
        this.destroyed = true;
        this.emit('closed');
      }
    });
    destroy = vi.fn(() => {
      if (!this.destroyed) {
        this.destroyed = true;
        this.emit('closed');
      }
    });
  }

  class MockCookies extends SimpleEmitter {
    get = vi.fn(async () => []);
    set = vi.fn(async () => undefined);
  }

  const mockSession = {
    cookies: new MockCookies(),
    getUserAgent: () => 'Mozilla/5.0 Electron/34.0.0 Chrome/132.0.0.0 Safari/537.36',
    setUserAgent: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    clearCache: vi.fn(async () => undefined),
    webRequest: {
      onHeadersReceived: vi.fn()
    },
    on: vi.fn(),
    removeListener: vi.fn()
  };

  return {
    reset() {
      nextWcId = 1;
      createdViews.length = 0;
      createdSubWindows.length = 0;
      mockSession.cookies.removeAllListeners();
      mockSession.on.mockClear();
      mockSession.removeListener.mockClear();
      mockSession.webRequest.onHeadersReceived.mockClear();
    },
    createdViews,
    createdSubWindows,
    mockSession,
    MockBrowserWindow,
    MockWebContentsView
  };
});

vi.mock('electron', () => ({
  BrowserWindow: mockState.MockBrowserWindow,
  WebContentsView: mockState.MockWebContentsView,
  session: {
    fromPartition: () => mockState.mockSession
  },
  shell: {
    openExternal: vi.fn(async () => undefined)
  }
}));

import { BrowserWindow } from 'electron';
import { PanViewManager } from '../../src/main/pan/view-manager';

function createManager(idleTimeoutMinutes = 0) {
  const mainWindow = new BrowserWindow();
  const stateUpdates: PanViewState[] = [];
  const gmXhrService = {
    abortAllForOwner: vi.fn(),
    abortAll: vi.fn()
  };
  const downloadManager = {
    enqueue: vi.fn()
  };
  const manager = new PanViewManager({
    mainWindow,
    panPreloadPath: '/tmp/pan-preload.js',
    vendorDir: '/tmp/vendor',
    gmXhrService: gmXhrService as never,
    downloadManager: downloadManager as never,
    onPanStateChanged: (s) => stateUpdates.push(s),
    onOpenCommandPalette: vi.fn(),
    onToast: vi.fn(),
    idleTimeoutMinutes
  });

  return { manager, mainWindow, gmXhrService, stateUpdates };
}

describe('PanViewManager hibernation & share autofill', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:00:00Z'));
    mockState.reset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('protects embedded views against foreign pages and clears old requests', async () => {
    const { manager, gmXhrService } = createManager();
    await manager.switchPan('baidu');
    const wc = mockState.createdViews[0].webContents;
    const foreign = 'https://pan.baidu.com.example.net/';
    const event = { url: foreign, preventDefault: vi.fn() };
    wc.emit('will-navigate', event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    wc.emit('will-redirect', { ...event, isMainFrame: true });
    wc.emit('will-redirect', { ...event, isMainFrame: false });
    wc.emit('will-navigate', { ...event, url: 'https://passport.baidu.com/' });
    expect(event.preventDefault).toHaveBeenCalledTimes(2);
    await expect(manager.navigate('baidu', foreign)).rejects.toThrow();
    expect(wc.setWindowOpenHandler.mock.calls[0][0]({ url: foreign }).action).toBe('deny');
    expect(mockState.mockSession.setPermissionCheckHandler.mock.calls[0][0](wc, 'media')).toBe(false);
    const permission = vi.fn();
    mockState.mockSession.setPermissionRequestHandler.mock.calls[0][0](wc, 'clipboard-read', permission);
    expect(permission).toHaveBeenCalledWith(false);
    wc.emit('did-navigate');
    expect(gmXhrService.abortAllForOwner).toHaveBeenCalledWith(String(wc.id));
    manager.disposeAll();
  });

  it('enables backgroundThrottling, tracks mounted state, and mutes detached views', async () => {
    const { manager } = createManager(0);
    expect(manager.getState('baidu').mounted).toBe(false);
    expect(manager.getRuntimeStats()).toEqual({
      liveViewCount: 0,
      maxCachedViews: 3,
      livePanIds: []
    });

    manager.setVisible(true);
    await manager.switchPan('baidu');
    const baiduView = mockState.createdViews[0];
    expect((baiduView.options.webPreferences as { backgroundThrottling?: boolean }).backgroundThrottling).toBe(true);
    expect(manager.getState('baidu').mounted).toBe(true);
    expect(baiduView.webContents.muted).toBe(false);

    await manager.switchPan('quark');
    const quarkView = mockState.createdViews[1];
    expect(baiduView.webContents.muted).toBe(true);
    expect(quarkView.webContents.muted).toBe(false);

    manager.setVisible(false);
    expect(quarkView.webContents.muted).toBe(true);

    manager.setVisible(true);
    expect(quarkView.webContents.muted).toBe(false);

    manager.disposeAll();
  });

  it('hibernates only inactive timed-out views and protects active view & subwindow owners', async () => {
    const { manager, gmXhrService } = createManager(5);
    manager.setVisible(true);

    await manager.switchPan('baidu');
    const baiduView = mockState.createdViews[0];

    await manager.switchPan('quark');
    const quarkView = mockState.createdViews[1];

    // Open a child subwindow owned by baidu
    const subWin = manager.openSubWindow('https://passport.baidu.com/', 'baidu');
    expect(subWin).toBeTruthy();

    await manager.switchPan('aliyun');
    const aliyunView = mockState.createdViews[2];

    // Advance 6 minutes (all inactive views past 5-minute timeout)
    const sixMinLater = Date.now() + 6 * 60_000;
    vi.setSystemTime(sixMinLater);

    const firstSweep = manager.hibernateInactive(sixMinLater);
    // baidu protected by subwindow; aliyun protected because visible + active; quark evicted
    expect(firstSweep).toEqual({
      evictedCount: 1,
      evictedPanIds: ['quark'],
      liveViewCount: 2
    });
    expect(quarkView.webContents.close).toHaveBeenCalledTimes(1);
    expect(gmXhrService.abortAllForOwner).toHaveBeenCalledWith(String(quarkView.webContents.id));
    expect(manager.getState('quark').mounted).toBe(false);
    expect(baiduView.webContents.close).not.toHaveBeenCalled();
    expect(aliyunView.webContents.close).not.toHaveBeenCalled();

    // Closing subwindow allows baidu to hibernate on next sweep
    subWin!.close();
    const secondSweep = manager.hibernateInactive(sixMinLater);
    expect(secondSweep).toEqual({
      evictedCount: 1,
      evictedPanIds: ['baidu'],
      liveViewCount: 1
    });
    expect(baiduView.webContents.close).toHaveBeenCalledTimes(1);
    expect(manager.getRuntimeStats().livePanIds).toEqual(['aliyun']);

    manager.disposeAll();
  });

  it('refreshes lastActiveAt on navigation and becoming visible', async () => {
    const { manager } = createManager(5);
    manager.setVisible(true);

    await manager.switchPan('baidu');
    const baiduView = mockState.createdViews[0];

    await manager.switchPan('quark');
    // At t = +4m, baidu navigates in-page
    vi.advanceTimersByTime(4 * 60_000);
    baiduView.webContents.url = 'https://pan.baidu.com/disk/main#/index';
    baiduView.webContents.emit('did-navigate-in-page', {}, baiduView.webContents.url, true);

    // At t = +6m, baidu was only idle 2m -> must NOT be evicted
    const res1 = manager.hibernateInactive(Date.now() + 2 * 60_000);
    expect(res1.evictedCount).toBe(0);

    // At t = +9m, baidu idle 5m -> evicted
    const res2 = manager.hibernateInactive(Date.now() + 5 * 60_000);
    expect(res2.evictedPanIds).toEqual(['baidu']);

    manager.disposeAll();
  });

  it('preserves valid lastUrl across hibernation and ignores foreign URLs', async () => {
    const { manager } = createManager(5);
    manager.setVisible(false);

    await manager.switchPan('baidu');
    const firstView = mockState.createdViews[0];
    firstView.webContents.url = 'https://pan.baidu.com/s/1abcDEF';
    firstView.webContents.emit('did-navigate');

    // Simulate redirect to foreign domain before hibernation
    firstView.webContents.url = 'https://unrelated.example.com/callback';
    const res = manager.hibernateAll({ keepActive: false });
    expect(res.evictedPanIds).toEqual(['baidu']);
    expect(manager.getState('baidu').url).toBe('https://pan.baidu.com/s/1abcDEF');

    // Reopening baidu should restore the preserved pan URL
    await manager.switchPan('baidu');
    const reopenedView = mockState.createdViews[1];
    expect(reopenedView.webContents.loadURL).toHaveBeenCalledWith('https://pan.baidu.com/s/1abcDEF');

    manager.disposeAll();
  });

  it('supports hibernateAll({ keepActive: true | false })', async () => {
    const { manager } = createManager(0);
    manager.setVisible(true);
    await manager.switchPan('baidu');
    await manager.switchPan('quark');
    await manager.switchPan('aliyun');

    const keepActiveRes = manager.hibernateAll({ keepActive: true });
    expect(keepActiveRes.evictedCount).toBe(2);
    expect(keepActiveRes.evictedPanIds.sort()).toEqual(['baidu', 'quark']);
    expect(keepActiveRes.liveViewCount).toBe(1);
    expect(manager.getRuntimeStats().livePanIds).toEqual(['aliyun']);

    const fullRes = manager.hibernateAll({ keepActive: false });
    expect(fullRes).toEqual({
      evictedCount: 1,
      evictedPanIds: ['aliyun'],
      liveViewCount: 0
    });

    manager.disposeAll();
  });

  it('disables idle sweep when idleTimeoutMinutes <= 0 and runs periodic sweep when > 0', async () => {
    const { manager } = createManager(1);
    manager.setVisible(false);
    await manager.switchPan('baidu');

    // Advance 60s (two 30s ticks) -> baidu evicted automatically
    vi.advanceTimersByTime(60_000);
    expect(manager.getRuntimeStats().liveViewCount).toBe(0);

    // Disable idle timeout -> advancing does not evict
    manager.setIdleTimeoutMinutes(0);
    await manager.switchPan('quark');
    const quarkCreatedAt = Date.now();
    expect(manager.hibernateInactive(quarkCreatedAt + 100 * 60_000).evictedCount).toBe(0);
    vi.advanceTimersByTime(10 * 60_000);
    expect(manager.getRuntimeStats().liveViewCount).toBe(1);

    // Clamping > 60 to 60 (quark has already been idle 10 minutes)
    manager.setIdleTimeoutMinutes(120);
    expect(manager.hibernateInactive(quarkCreatedAt + 59 * 60_000).evictedCount).toBe(0);
    expect(manager.hibernateInactive(quarkCreatedAt + 60 * 60_000).evictedCount).toBe(1);

    manager.disposeAll();
  });

  it('runs one-shot extract-code autofill on openShare with at most 1 retry and cleans up on disposeAll', async () => {
    const { manager } = createManager(0);
    manager.setVisible(true);

    // First share: unmounted view should load shareUrl directly, fill immediately on did-finish-load
    await manager.openShare('baidu', 'https://pan.baidu.com/s/1234', 'ab12');
    const view = mockState.createdViews[0];
    expect(view.webContents.loadURL).toHaveBeenCalledTimes(1);
    expect(view.webContents.loadURL).toHaveBeenCalledWith('https://pan.baidu.com/s/1234');

    // Foreign domain does NOT execute autofill
    view.webContents.url = 'https://auth.other.example/login';
    view.webContents.emit('did-finish-load');
    await Promise.resolve();
    expect(view.webContents.executeJavaScript).not.toHaveBeenCalled();

    // Pan domain fills and clears pending code
    view.webContents.executeJavaScript.mockResolvedValueOnce('filled');
    view.webContents.url = 'https://pan.baidu.com/share/init?surl=1234';
    view.webContents.emit('did-finish-load');
    await Promise.resolve();
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(1);
    expect(view.webContents.executeJavaScript.mock.calls[0][0]).toContain('"ab12"');

    // Subsequent load does not re-run
    view.webContents.emit('did-finish-load');
    await Promise.resolve();
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(1);

    // Second share: 'not-found' schedules exactly 1 retry after 900ms, then clears
    view.webContents.executeJavaScript.mockResolvedValue('not-found');
    await manager.openShare('baidu', 'https://pan.baidu.com/s/5678', 'xy89');
    view.webContents.url = 'https://pan.baidu.com/s/5678';
    view.webContents.emit('did-finish-load');
    await Promise.resolve();
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(900);
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(5000);
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(3);

    // Third share: disposeAll cancels pending retry timer cleanly
    await manager.openShare('baidu', 'https://pan.baidu.com/s/9999', 'zz00');
    view.webContents.url = 'https://pan.baidu.com/s/9999';
    view.webContents.emit('did-finish-load');
    await Promise.resolve();
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(4);

    manager.disposeAll();
    await vi.advanceTimersByTimeAsync(5000);
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(4);
  });

  it('does not autofill on same-domain non-share pages and cancels retry on navigation', async () => {
    const { manager } = createManager(0);
    manager.setVisible(true);

    // Non-share page on the same pan domain must NOT run autofill
    await manager.openShare('baidu', 'https://pan.baidu.com/s/1111', 'ab12');
    const view = mockState.createdViews[0];
    view.webContents.url = 'https://pan.baidu.com/disk/main';
    view.webContents.emit('did-finish-load');
    await Promise.resolve();
    expect(view.webContents.executeJavaScript).not.toHaveBeenCalled();

    // Navigating to a non-share URL cancels pending autofill & 900ms retry
    view.webContents.executeJavaScript.mockResolvedValue('not-found');
    await manager.openShare('baidu', 'https://pan.baidu.com/s/2222', 'cd34');
    view.webContents.url = 'https://pan.baidu.com/s/2222';
    view.webContents.emit('did-finish-load');
    await Promise.resolve();
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(1);

    // Simulate redirect to non-share page before 900ms retry fires
    view.webContents.url = 'https://pan.baidu.com/login';
    view.webContents.emit('did-navigate', {}, 'https://pan.baidu.com/login');
    await vi.advanceTimersByTimeAsync(2000);
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(1);

    // Explicit navigate() and back/forward also cancel pending autofill
    await manager.openShare('baidu', 'https://pan.baidu.com/s/3333', 'ef56');
    view.webContents.url = 'https://pan.baidu.com/s/3333';
    view.webContents.emit('did-finish-load');
    await Promise.resolve();
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(2);
    await manager.navigate('baidu', 'https://pan.baidu.com/s/4444');
    await vi.advanceTimersByTimeAsync(2000);
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(2);

    await manager.openShare('baidu', 'https://pan.baidu.com/s/5555', 'gh78');
    view.webContents.url = 'https://pan.baidu.com/s/5555';
    view.webContents.emit('did-finish-load');
    await Promise.resolve();
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(3);
    await manager.performAction('baidu', 'back');
    await vi.advanceTimersByTimeAsync(2000);
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(3);

    // Concurrent did-finish-load while final retry is awaiting must NOT trigger a 3rd run
    let resolveRetry!: (v: string) => void;
    const retryPromise = new Promise<string>((resolve) => {
      resolveRetry = resolve;
    });
    view.webContents.executeJavaScript
      .mockResolvedValueOnce('not-found')
      .mockReturnValueOnce(retryPromise);
    await manager.openShare('baidu', 'https://pan.baidu.com/s/6666', 'jk90');
    view.webContents.url = 'https://pan.baidu.com/s/6666';
    view.webContents.emit('did-finish-load');
    await Promise.resolve();
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(900);
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(5);
    // Fire concurrent did-finish-load while retryPromise is still pending
    view.webContents.emit('did-finish-load');
    await Promise.resolve();
    resolveRetry('not-found');
    await Promise.resolve();
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(5);

    manager.disposeAll();
  });

  it('refreshes lastActiveAt on pan switch leave and setVisible(false)', async () => {
    const { manager } = createManager(5);
    manager.setVisible(true);

    // Active view used for 4 minutes, then switched away -> must get fresh 5-minute grace period
    await manager.switchPan('baidu');
    vi.advanceTimersByTime(4 * 60_000);
    await manager.switchPan('quark');
    // 4 minutes after leaving baidu -> still alive
    expect(manager.hibernateInactive(Date.now() + 4 * 60_000).evictedCount).toBe(0);
    // 5 minutes after leaving baidu -> evicted
    expect(manager.hibernateInactive(Date.now() + 5 * 60_000).evictedPanIds).toEqual(['baidu']);

    // Active quark used for 4 minutes, then hidden -> must get fresh 5-minute grace period
    vi.advanceTimersByTime(4 * 60_000);
    manager.setVisible(false);
    expect(manager.hibernateInactive(Date.now() + 4 * 60_000).evictedCount).toBe(0);
    expect(manager.hibernateInactive(Date.now() + 5 * 60_000).evictedPanIds).toEqual(['quark']);

    manager.disposeAll();
  });

  it('prefers non-subwindow views during LRU eviction, clamps negative/NaN timeouts, and stops sweep timer on disposeAll', async () => {
    const { manager } = createManager(1);
    manager.setVisible(true);

    // Negative and NaN timeouts clamp to 0 (disabled)
    manager.setIdleTimeoutMinutes(-5);
    await manager.switchPan('baidu');
    expect(manager.hibernateInactive(Date.now() + 100 * 60_000).evictedCount).toBe(0);
    manager.setIdleTimeoutMinutes(Number.NaN);
    expect(manager.hibernateInactive(Date.now() + 100 * 60_000).evictedCount).toBe(0);

    // Open subwindow owned by baidu (oldest in LRU)
    const subWin = manager.openSubWindow('https://passport.baidu.com/', 'baidu');
    await manager.switchPan('quark');
    await manager.switchPan('aliyun');
    // Cache is now full [baidu(subWin), quark, aliyun(active)]
    // Adding uc must evict quark instead of baidu
    await manager.switchPan('uc');
    expect(manager.getRuntimeStats().livePanIds).toEqual(['baidu', 'aliyun', 'uc']);
    expect(manager.getState('quark').mounted).toBe(false);
    subWin!.close();

    // Re-enable 1m idle timer and confirm disposeAll stops sweep timer
    manager.setIdleTimeoutMinutes(1);
    manager.disposeAll();
    const clearSpy = vi.spyOn(manager, 'hibernateInactive');
    vi.advanceTimersByTime(10 * 60_000);
    expect(clearSpy).not.toHaveBeenCalled();
  });

  it('restores a hibernated active pan via restoreActiveIfNeeded() at its preserved lastUrl with bounds applied', async () => {
    const { manager, mainWindow } = createManager(0);
    const bounds = { x: 10, y: 20, width: 800, height: 600 };
    manager.setBounds(bounds);
    manager.setVisible(true);

    await manager.switchPan('baidu');
    const firstView = mockState.createdViews[0];
    firstView.webContents.url = 'https://pan.baidu.com/s/1restoreMe';
    firstView.webContents.emit('did-navigate', {}, firstView.webContents.url);

    const evicted = manager.hibernateAll({ keepActive: false });
    expect(evicted).toEqual({
      evictedCount: 1,
      evictedPanIds: ['baidu'],
      liveViewCount: 0
    });
    expect(manager.getState('baidu').mounted).toBe(false);

    const restored = manager.restoreActiveIfNeeded();
    expect(restored?.panId).toBe('baidu');
    expect(restored?.mounted).toBe(true);
    expect(manager.getRuntimeStats().livePanIds).toEqual(['baidu']);
    const secondView = mockState.createdViews[1];
    expect(secondView.webContents.loadURL).toHaveBeenCalledWith('https://pan.baidu.com/s/1restoreMe');
    expect(mainWindow.contentView.addChildView).toHaveBeenLastCalledWith(
      expect.objectContaining({ webContents: secondView.webContents })
    );
    expect(secondView.setBounds).toHaveBeenCalledWith(bounds);

    // Calling again while already live is a no-op
    expect(manager.restoreActiveIfNeeded()).toBeNull();
    expect(mockState.createdViews).toHaveLength(2);

    manager.disposeAll();
  });

  it('wakes a hibernated active pan on setVisible(true) after idle hibernation', async () => {
    const { manager, mainWindow } = createManager(1);
    const bounds = { x: 0, y: 40, width: 1000, height: 700 };
    manager.setBounds(bounds);
    manager.setVisible(true);

    await manager.switchPan('quark');
    const firstView = mockState.createdViews[0];
    firstView.webContents.url = 'https://pan.quark.cn/s/abc999';
    firstView.webContents.emit('did-navigate', {}, firstView.webContents.url);

    manager.setVisible(false);
    vi.advanceTimersByTime(60_000);
    expect(manager.getRuntimeStats().liveViewCount).toBe(0);

    manager.setVisible(true);
    expect(manager.getRuntimeStats().livePanIds).toEqual(['quark']);
    const wokenView = mockState.createdViews[1];
    expect(wokenView.webContents.loadURL).toHaveBeenCalledWith('https://pan.quark.cn/s/abc999');
    expect(mainWindow.contentView.addChildView).toHaveBeenLastCalledWith(
      expect.objectContaining({ webContents: wokenView.webContents })
    );
    expect(wokenView.setBounds).toHaveBeenCalledWith(bounds);

    manager.disposeAll();
  });

  it('wakes a hibernated active pan on performAction(activePanId, "reload")', async () => {
    const { manager, mainWindow } = createManager(0);
    const bounds = { x: 5, y: 15, width: 900, height: 650 };
    manager.setBounds(bounds);
    manager.setVisible(true);

    await manager.switchPan('aliyun');
    const firstView = mockState.createdViews[0];
    firstView.webContents.url = 'https://www.alipan.com/s/wake123';
    firstView.webContents.emit('did-navigate', {}, firstView.webContents.url);

    manager.hibernateAll({ keepActive: false });
    expect(manager.getRuntimeStats().liveViewCount).toBe(0);

    await manager.performAction('aliyun', 'reload');
    expect(manager.getRuntimeStats().livePanIds).toEqual(['aliyun']);
    const wokenView = mockState.createdViews[1];
    expect(wokenView.webContents.loadURL).toHaveBeenCalledWith('https://www.alipan.com/s/wake123');
    expect(mainWindow.contentView.addChildView).toHaveBeenLastCalledWith(
      expect.objectContaining({ webContents: wokenView.webContents })
    );
    expect(wokenView.setBounds).toHaveBeenCalledWith(bounds);

    // Reloading a non-active hibernated pan stays a no-op
    await manager.performAction('baidu', 'reload');
    expect(manager.getRuntimeStats().livePanIds).toEqual(['aliyun']);

    manager.disposeAll();
  });

  it('keeps restoreActiveIfNeeded() as a no-op on Hub cold start or when hidden', async () => {
    const { manager } = createManager(0);
    // Cold start: visible === false, activePanId === null
    expect(manager.restoreActiveIfNeeded()).toBeNull();
    expect(manager.getRuntimeStats().liveViewCount).toBe(0);

    // Visible with activePanId === null
    manager.setVisible(true);
    expect(manager.restoreActiveIfNeeded()).toBeNull();
    expect(manager.getRuntimeStats().liveViewCount).toBe(0);

    // Active pan hibernated while hidden (visible === false)
    await manager.switchPan('baidu');
    manager.setVisible(false);
    manager.hibernateAll({ keepActive: false });
    expect(manager.restoreActiveIfNeeded()).toBeNull();
    expect(manager.getRuntimeStats().liveViewCount).toBe(0);

    manager.disposeAll();
  });

  it('scopes baidu_access_token broadcasts strictly to baidu views and sub-windows', async () => {
    const { manager } = createManager(0);
    await manager.switchPan('baidu');
    await manager.switchPan('quark');

    const baiduView = mockState.createdViews[0];
    const quarkView = mockState.createdViews[1];
    const baiduSubWin = manager.openSubWindow('https://pan.baidu.com/disk/main', 'baidu', true)!;
    const quarkSubWin = manager.openSubWindow('https://pan.quark.cn/', 'quark', true)!;

    manager.broadcastGmChange({ key: 'baidu_access_token', value: 'secret-token' });

    expect(baiduView.webContents.send).toHaveBeenCalledWith('gm:changed', {
      key: 'baidu_access_token',
      value: 'secret-token'
    });
    expect(baiduSubWin.webContents.send).toHaveBeenCalledWith('gm:changed', {
      key: 'baidu_access_token',
      value: 'secret-token'
    });
    expect(quarkView.webContents.send).not.toHaveBeenCalled();
    expect(quarkSubWin.webContents.send).not.toHaveBeenCalled();

    manager.broadcastGmChange({ key: 'shared_setting', value: 'ok' });
    expect(quarkView.webContents.send).toHaveBeenCalledWith('gm:changed', {
      key: 'shared_setting',
      value: 'ok'
    });
    expect(quarkSubWin.webContents.send).toHaveBeenCalledWith('gm:changed', {
      key: 'shared_setting',
      value: 'ok'
    });

    manager.disposeAll();
  });
});
