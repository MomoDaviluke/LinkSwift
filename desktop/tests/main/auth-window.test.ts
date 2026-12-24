import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
  session: { fromPartition: vi.fn() }
}));

import {
  AuthWindowManager,
  BAIDU_OAUTH_URL,
  extractBaiduAccessTokenFromUrl,
  type AuthCookieItem,
  type AuthSessionLike,
  type AuthWindowLike
} from '../../src/main/drivers/auth-window';

function createFakeWindow() {
  const wcEmitter = new EventEmitter();
  const winEmitter = new EventEmitter();
  let destroyed = false;
  let popupHandler: ((details: { url: string }) => { action: 'deny' | 'allow' }) | undefined;

  const win: AuthWindowLike = {
    webContents: {
      on: (event, listener) => {
        wcEmitter.on(event, listener);
      },
      removeListener: (event, listener) => {
        wcEmitter.removeListener(event, listener);
      },
      setWindowOpenHandler: (handler) => {
        popupHandler = handler;
      }
    },
    loadURL: vi.fn().mockResolvedValue(undefined),
    focus: vi.fn(),
    destroy: vi.fn(() => {
      destroyed = true;
    }),
    isDestroyed: () => destroyed,
    on: (event, listener) => {
      winEmitter.on(event, listener);
    },
    removeListener: (event, listener) => {
      winEmitter.removeListener(event, listener);
    }
  };

  return {
    win,
    wcEmitter,
    winEmitter,
    getPopupHandler: () => popupHandler
  };
}

function createFakeSession(initialCookies: AuthCookieItem[] = []) {
  const emitter = new EventEmitter();
  const jar: AuthCookieItem[] = [...initialCookies];
  const emitChanged = (cookie: AuthCookieItem, cause = 'explicit', removed = false) => {
    const idx = jar.findIndex((c) => c.name === cookie.name && c.domain === cookie.domain);
    if (removed) {
      if (idx >= 0) jar.splice(idx, 1);
    } else if (idx >= 0) {
      jar[idx] = { ...cookie };
    } else {
      jar.push({ ...cookie });
    }
    emitter.emit('changed', {}, cookie, cause, removed);
  };
  const fakeSession: AuthSessionLike = {
    cookies: {
      on: (event, listener) => {
        emitter.on(event, listener);
      },
      removeListener: (event, listener) => {
        emitter.removeListener(event, listener);
      },
      get: vi.fn().mockImplementation(async (filter: { domain?: string }) => {
        if (!filter.domain) return [...jar];
        const target = filter.domain.trim().toLowerCase().replace(/^\.+/, '');
        return jar.filter((c) => {
          const dom = (c.domain ?? '').trim().toLowerCase().replace(/^\.+/, '');
          return dom === target || dom.endsWith(`.${target}`);
        });
      })
    }
  };
  return { session: fakeSession, emitter, emitChanged };
}

import type { GMStore } from '../../src/main/store/gm-store';

function createMemoryGmStore() {
  const map = new Map<string, unknown>();
  const get = vi.fn((key: string) => map.get(key)) as unknown as GMStore['get'];
  return {
    get,
    set: vi.fn((key: string, value: unknown) => {
      map.set(key, value);
    }),
    delete: vi.fn((key: string) => map.delete(key)),
    map
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('extractBaiduAccessTokenFromUrl', () => {
  it('extracts valid tokens from baidu.com hash fragment and query fallback', () => {
    expect(
      extractBaiduAccessTokenFromUrl(
        'https://openapi.baidu.com/oauth/2.0/login_success#expires_in=2592000&access_token=abc.123_XYZ&scope=basic'
      )
    ).toBe('abc.123_XYZ');

    expect(
      extractBaiduAccessTokenFromUrl('https://pan.baidu.com/callback?access_token=query_tok_99')
    ).toBe('query_tok_99');
  });

  it('rejects foreign hosts, malformed URLs, empty/oversized/whitespace tokens', () => {
    expect(
      extractBaiduAccessTokenFromUrl('https://evil.com/oauth#access_token=steal_me')
    ).toBeNull();
    expect(
      extractBaiduAccessTokenFromUrl('http://openapi.baidu.com/oauth#access_token=plaintext_tok')
    ).toBeNull();
    expect(
      extractBaiduAccessTokenFromUrl('https://baidu.com.evil.com/oauth#access_token=steal_me')
    ).toBeNull();
    expect(extractBaiduAccessTokenFromUrl('javascript:alert(1)#access_token=abc')).toBeNull();
    expect(extractBaiduAccessTokenFromUrl('not-a-url')).toBeNull();
    expect(
      extractBaiduAccessTokenFromUrl('https://openapi.baidu.com/cb#access_token=')
    ).toBeNull();
    expect(
      extractBaiduAccessTokenFromUrl(
        `https://openapi.baidu.com/cb#access_token=${'a'.repeat(513)}`
      )
    ).toBeNull();
    expect(
      extractBaiduAccessTokenFromUrl('https://openapi.baidu.com/cb#access_token=bad%20token')
    ).toBeNull();
  });
});

describe('AuthWindowManager', () => {
  it('captures Baidu OAuth token, writes to GMStore, notifies onGmChanged, and destroys window', async () => {
    const gmStore = createMemoryGmStore();
    const onGmChanged = vi.fn();
    const fake = createFakeWindow();
    const createWindow = vi.fn().mockReturnValue(fake.win);

    const manager = new AuthWindowManager({
      gmStore,
      onGmChanged,
      createWindow
    });

    const authPromise = manager.authenticate('baidu');
    await Promise.resolve();

    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(fake.win.loadURL).toHaveBeenCalledWith(BAIDU_OAUTH_URL);
    expect(fake.getPopupHandler()?.({ url: 'https://evil.example.com' })).toEqual({
      action: 'deny'
    });

    fake.wcEmitter.emit(
      'did-navigate',
      {},
      'https://openapi.baidu.com/oauth/2.0/login_success#access_token=baidu_tok_ok&expires_in=100'
    );

    const result = await authPromise;
    expect(result).toEqual({
      authenticated: true,
      mode: 'native',
      detail: '百度网盘授权成功'
    });
    expect(gmStore.set).toHaveBeenCalledWith('baidu_access_token', 'baidu_tok_ok');
    expect(onGmChanged).toHaveBeenCalledWith('baidu_access_token', 'baidu_tok_ok');
    expect(fake.win.destroy).toHaveBeenCalledTimes(1);
    expect(fake.wcEmitter.listenerCount('will-redirect')).toBe(0);
    expect(fake.wcEmitter.listenerCount('did-navigate')).toBe(0);
    expect(fake.wcEmitter.listenerCount('did-navigate-in-page')).toBe(0);
    expect(fake.winEmitter.listenerCount('closed')).toBe(0);
  });

  it('deduplicates single-flight authenticate calls and focuses the existing window', async () => {
    const gmStore = createMemoryGmStore();
    const fake = createFakeWindow();
    const createWindow = vi.fn().mockReturnValue(fake.win);

    const manager = new AuthWindowManager({ gmStore, createWindow });
    const p1 = manager.authenticate('baidu');
    await Promise.resolve();
    const p2 = manager.authenticate('baidu');

    expect(p1).toBe(p2);
    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(fake.win.focus).toHaveBeenCalledTimes(1);

    fake.winEmitter.emit('closed');
    expect(await p1).toEqual({
      authenticated: false,
      mode: 'native',
      detail: '已取消登录'
    });
  });

  it('returns immediately for cookie pan when already logged in unless force is set', async () => {
    const gmStore = createMemoryGmStore();
    const fakeWin = createFakeWindow();
    const createWindow = vi.fn().mockReturnValue(fakeWin.win);
    const fakeSession = createFakeSession([
      { name: '__pus', value: 'existing-cookie', domain: '.quark.cn' }
    ]);

    const manager = new AuthWindowManager({
      gmStore,
      createWindow,
      getSession: () => fakeSession.session,
      cookieConfirmDelayMs: 500
    });

    const immediate = await manager.authenticate('quark');
    expect(immediate).toMatchObject({ authenticated: true, mode: 'native' });
    expect(createWindow).not.toHaveBeenCalled();
  });

  it('captures Quark auth cookie after confirmation delay and cleans up cookie listener', async () => {
    vi.useFakeTimers();
    const gmStore = createMemoryGmStore();
    const fakeWin = createFakeWindow();
    const createWindow = vi.fn().mockReturnValue(fakeWin.win);
    const fakeSession = createFakeSession([]);

    const manager = new AuthWindowManager({
      gmStore,
      createWindow,
      getSession: () => fakeSession.session,
      cookieConfirmDelayMs: 500
    });

    const authPromise = manager.authenticate('quark');
    await Promise.resolve();
    await Promise.resolve();

    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(fakeWin.win.loadURL).toHaveBeenCalledWith('https://pan.quark.cn/');
    expect(fakeSession.emitter.listenerCount('changed')).toBe(1);

    // Unrelated cookie should be ignored
    fakeSession.emitChanged({ name: '__pus', value: 'fake', domain: 'evil.com' });
    await vi.advanceTimersByTimeAsync(600);
    expect(fakeWin.win.destroy).not.toHaveBeenCalled();

    // Matching Quark cookie triggers 500ms confirmation timer
    fakeSession.emitChanged({ name: '__pus', value: 'valid-token', domain: '.quark.cn' });
    await vi.advanceTimersByTimeAsync(499);
    expect(fakeWin.win.destroy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    const result = await authPromise;
    expect(result).toEqual({
      authenticated: true,
      mode: 'native',
      detail: '夸克网盘登录成功'
    });
    expect(fakeWin.win.destroy).toHaveBeenCalledTimes(1);
    expect(fakeSession.emitter.listenerCount('changed')).toBe(0);
    expect(fakeWin.winEmitter.listenerCount('closed')).toBe(0);
  });

  it('cancels confirmation when auth cookie is removed during 500ms wait and recovers from createWindow errors', async () => {
    vi.useFakeTimers();
    const gmStore = createMemoryGmStore();
    const fakeWin = createFakeWindow();
    const createWindow = vi.fn().mockReturnValue(fakeWin.win);
    const fakeSession = createFakeSession([]);

    const manager = new AuthWindowManager({
      gmStore,
      createWindow,
      getSession: () => fakeSession.session,
      cookieConfirmDelayMs: 500
    });

    const authPromise = manager.authenticate('quark');
    await Promise.resolve();
    await Promise.resolve();

    // Transient set then delete before 500ms must NOT authenticate
    fakeSession.emitChanged({ name: '__pus', value: 'transient', domain: '.quark.cn' });
    await vi.advanceTimersByTimeAsync(200);
    fakeSession.emitChanged(
      { name: '__pus', value: '', domain: '.quark.cn' },
      'expired',
      true
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(fakeWin.win.destroy).not.toHaveBeenCalled();

    // Subsequent valid cookie succeeds
    fakeSession.emitChanged({ name: '__pus', value: 'real-cookie', domain: '.quark.cn' });
    await vi.advanceTimersByTimeAsync(500);
    expect(await authPromise).toMatchObject({ authenticated: true, mode: 'native' });

    // Synchronous throw in createWindow() settles cleanly and clears active state
    const recoveryWin = createFakeWindow();
    const flakyCreateWindow = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('window creation failed');
      })
      .mockReturnValueOnce(recoveryWin.win);
    const flakyManager = new AuthWindowManager({
      gmStore,
      createWindow: flakyCreateWindow
    });

    const failResult = await flakyManager.authenticate('baidu');
    expect(failResult).toEqual({
      authenticated: false,
      mode: 'native',
      detail: '登录窗口初始化失败，请稍后重试'
    });

    // Must not remain stuck in-flight; next attempt creates a fresh window
    const retryPromise = flakyManager.authenticate('baidu');
    await Promise.resolve();
    expect(flakyCreateWindow).toHaveBeenCalledTimes(2);
    recoveryWin.winEmitter.emit('closed');
    expect(await retryPromise).toEqual({
      authenticated: false,
      mode: 'native',
      detail: '已取消登录'
    });
  });

  it('cleans up pending auth windows, listeners, and timers on dispose()', async () => {
    vi.useFakeTimers();
    const gmStore = createMemoryGmStore();
    const baiduWin = createFakeWindow();
    const quarkWin = createFakeWindow();
    const createWindow = vi
      .fn()
      .mockReturnValueOnce(baiduWin.win)
      .mockReturnValueOnce(quarkWin.win);
    const fakeSession = createFakeSession([]);

    const manager = new AuthWindowManager({
      gmStore,
      createWindow,
      getSession: () => fakeSession.session,
      cookieConfirmDelayMs: 500
    });

    const pBaidu = manager.authenticate('baidu');
    const pQuark = manager.authenticate('quark');
    await Promise.resolve();
    await Promise.resolve();

    // Start cookie confirmation timer before dispose
    fakeSession.emitter.emit(
      'changed',
      {},
      { name: '__puus', value: 'abc', domain: 'pan.quark.cn' },
      'explicit',
      false
    );

    manager.dispose();

    expect(await pBaidu).toEqual({ authenticated: false, mode: 'native', detail: '已取消登录' });
    expect(await pQuark).toEqual({ authenticated: false, mode: 'native', detail: '已取消登录' });
    expect(baiduWin.win.destroy).toHaveBeenCalledTimes(1);
    expect(quarkWin.win.destroy).toHaveBeenCalledTimes(1);
    expect(fakeSession.emitter.listenerCount('changed')).toBe(0);
    expect(baiduWin.wcEmitter.listenerCount('did-navigate')).toBe(0);
  });
});
