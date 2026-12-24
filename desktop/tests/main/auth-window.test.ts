import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
  WebContentsView: vi.fn(),
  session: { fromPartition: vi.fn() },
  shell: { openExternal: vi.fn() }
}));

import {
  AuthWindowManager,
  BAIDU_OAUTH_URL,
  REQUIRED_AUTH_COOKIE_NAMES,
  extractBaiduAccessTokenFromUrl,
  getTokenCaptureScript,
  parseCapturedTokenRecord,
  type AuthCookieItem,
  type AuthSessionLike,
  type AuthWindowLike
} from '../../src/main/drivers/auth-window';
import { buildCleanChromeUserAgent } from '../../src/main/pan/view-manager';
import { getRequiredAuthCookieNames } from '../../src/shared/pans';

function createFakeWindow(options?: {
  initialUrl?: string;
  executeJavaScript?: (code: string) => Promise<unknown>;
}) {
  const wcEmitter = new EventEmitter();
  const winEmitter = new EventEmitter();
  let destroyed = false;
  let currentUrl = options?.initialUrl ?? '';
  let popupHandler: ((details: { url: string }) => { action: 'deny' | 'allow' }) | undefined;

  const execJs = options?.executeJavaScript
    ? vi.fn(options.executeJavaScript)
    : vi.fn().mockResolvedValue(null);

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
      },
      getURL: () => currentUrl,
      executeJavaScript: execJs as NonNullable<AuthWindowLike['webContents']['executeJavaScript']>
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
    setUrl: (url: string) => {
      currentUrl = url;
    },
    getPopupHandler: () => popupHandler
  };
}

import type { DriverAuthStore } from '../../src/main/store/driver-auth-store';

function createMemoryDriverAuthStore() {
  const map = new Map<string, Record<string, unknown>>();
  const getRecord = vi.fn((panId: string) => {
    const rec = map.get(panId);
    return rec ? { ...rec } : null;
  }) as unknown as DriverAuthStore['getRecord'];
  return {
    map,
    getRecord,
    hasRecord: vi.fn((panId: string) => map.has(panId)),
    setRecord: vi.fn(async (panId: string, record: Record<string, unknown>) => {
      map.set(panId, { ...record });
    }),
    deleteRecord: vi.fn(async (panId: string) => map.delete(panId))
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
      { name: '__puus', value: 'existing-cookie', domain: '.quark.cn' }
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

    // __pus alone must NOT short-circuit cookie auth
    const pusOnlySession = createFakeSession([
      { name: '__pus', value: 'only-pus-cookie', domain: '.quark.cn' }
    ]);
    const pusOnlyWin = createFakeWindow();
    const pusOnlyCreate = vi.fn().mockReturnValue(pusOnlyWin.win);
    const pusOnlyManager = new AuthWindowManager({
      gmStore,
      createWindow: pusOnlyCreate,
      getSession: () => pusOnlySession.session,
      cookieConfirmDelayMs: 500
    });
    const pending = pusOnlyManager.authenticate('quark');
    await Promise.resolve();
    await Promise.resolve();
    expect(pusOnlyCreate).toHaveBeenCalledTimes(1);
    pusOnlyWin.winEmitter.emit('closed');
    expect(await pending).toEqual({
      authenticated: false,
      mode: 'native',
      detail: '已取消登录'
    });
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

    // __pus alone must NOT trigger confirmation or destroy auth window
    fakeSession.emitChanged({ name: '__pus', value: 'pus-only-token', domain: '.quark.cn' });
    await vi.advanceTimersByTimeAsync(600);
    expect(fakeWin.win.destroy).not.toHaveBeenCalled();

    // Unrelated domain cookie should be ignored
    fakeSession.emitChanged({ name: '__puus', value: 'fake', domain: 'evil.com' });
    await vi.advanceTimersByTimeAsync(600);
    expect(fakeWin.win.destroy).not.toHaveBeenCalled();

    // Matching Quark __puus cookie triggers 500ms confirmation timer
    fakeSession.emitChanged({ name: '__puus', value: 'valid-token', domain: '.quark.cn' });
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
    fakeSession.emitChanged({ name: '__puus', value: 'transient', domain: '.quark.cn' });
    await vi.advanceTimersByTimeAsync(200);
    fakeSession.emitChanged(
      { name: '__puus', value: '', domain: '.quark.cn' },
      'expired',
      true
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(fakeWin.win.destroy).not.toHaveBeenCalled();

    // Subsequent valid __puus cookie succeeds
    fakeSession.emitChanged({ name: '__puus', value: 'real-cookie', domain: '.quark.cn' });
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

  it('captures token-auth records for aliyun, pan123, xunlei, and guangya', async () => {
    vi.useFakeTimers();
    const gmStore = createMemoryGmStore();
    const driverAuthStore = createMemoryDriverAuthStore();

    const aliyunWin = createFakeWindow({
      initialUrl: 'https://www.alipan.com/drive/file/backup',
      executeJavaScript: async () =>
        JSON.stringify({
          access_token: 'ali_access_1',
          token_type: 'Bearer',
          refresh_token: 'ali_refresh_1',
          default_drive_id: 'drv_def',
          resource_drive_id: 'drv_res',
          expire_time: '2099-01-01T00:00:00Z'
        })
    });
    const pan123Win = createFakeWindow({
      initialUrl: 'https://www.123pan.com/',
      executeJavaScript: async () => ({
        authorToken: 'p123_tok',
        loginUuid: 'uuid_99'
      })
    });
    const xunleiWin = createFakeWindow({
      initialUrl: 'https://pan.xunlei.com/',
      executeJavaScript: async () => ({
        deviceId: 'dev_xl',
        credentialsList: [
          '{broken',
          JSON.stringify({
            access_token: 'xl_access',
            token_type: 'Bearer',
            refresh_token: 'xl_refresh',
            client_id: 'xl_cid',
            sub: 'xl_uid',
            expires_at: '2099-01-01T00:00:00Z'
          })
        ],
        captchaList: [JSON.stringify({ token: 'xl_cap', expires_at: '2099-01-02T00:00:00Z' })]
      })
    });
    const guangyaWin = createFakeWindow({
      initialUrl: 'https://www.guangyapan.com/',
      executeJavaScript: async () => ({
        deviceId: 'dev_gy',
        credentialsList: [JSON.stringify({ access_token: 'gy_access', token_type: 'Bearer' })],
        captchaList: [JSON.stringify({ captcha_token: 'gy_cap' })]
      })
    });

    const createWindow = vi
      .fn()
      .mockReturnValueOnce(aliyunWin.win)
      .mockReturnValueOnce(pan123Win.win)
      .mockReturnValueOnce(xunleiWin.win)
      .mockReturnValueOnce(guangyaWin.win);

    const manager = new AuthWindowManager({
      gmStore,
      driverAuthStore,
      createWindow,
      tokenPollIntervalMs: 100
    });

    expect(await manager.authenticate('aliyun')).toEqual({
      authenticated: true,
      mode: 'native',
      detail: '阿里云盘登录成功'
    });
    expect(driverAuthStore.map.get('aliyun')).toEqual({
      accessToken: 'ali_access_1',
      tokenType: 'Bearer',
      refreshToken: 'ali_refresh_1',
      defaultDriveId: 'drv_def',
      resourceDriveId: 'drv_res',
      expireTime: '2099-01-01T00:00:00Z'
    });
    expect(aliyunWin.win.destroy).toHaveBeenCalledTimes(1);

    expect(await manager.authenticate('pan123')).toEqual({
      authenticated: true,
      mode: 'native',
      detail: '123 云盘登录成功'
    });
    expect(driverAuthStore.map.get('pan123')).toEqual({
      authorToken: 'p123_tok',
      loginUuid: 'uuid_99'
    });

    expect(await manager.authenticate('xunlei')).toEqual({
      authenticated: true,
      mode: 'native',
      detail: '迅雷云盘登录成功'
    });
    expect(driverAuthStore.map.get('xunlei')).toEqual({
      accessToken: 'xl_access',
      tokenType: 'Bearer',
      refreshToken: 'xl_refresh',
      clientId: 'xl_cid',
      userId: 'xl_uid',
      expiresAt: '2099-01-01T00:00:00Z',
      captchaToken: 'xl_cap',
      captchaExpiresAt: '2099-01-02T00:00:00Z',
      deviceId: 'dev_xl'
    });

    expect(await manager.authenticate('guangya')).toEqual({
      authenticated: true,
      mode: 'native',
      detail: '光鸭云盘登录成功'
    });
    expect(driverAuthStore.map.get('guangya')).toEqual({
      accessToken: 'gy_access',
      tokenType: 'Bearer',
      captchaToken: 'gy_cap',
      deviceId: 'dev_gy'
    });
  });

  it('rejects untrusted origins, respects force:true deletion, and clears poll timer on close', async () => {
    vi.useFakeTimers();
    const gmStore = createMemoryGmStore();
    const driverAuthStore = createMemoryDriverAuthStore();
    driverAuthStore.map.set('aliyun', { accessToken: 'old_tok', tokenType: 'Bearer' });

    const fakeWin = createFakeWindow({
      initialUrl: 'https://alipan.com.evil.com/login',
      executeJavaScript: async () =>
        JSON.stringify({ access_token: 'new_tok', token_type: 'Bearer' })
    });
    const createWindow = vi.fn().mockReturnValue(fakeWin.win);
    const manager = new AuthWindowManager({
      gmStore,
      driverAuthStore,
      createWindow,
      tokenPollIntervalMs: 100
    });

    // Without force, existing record resolves immediately
    expect(await manager.authenticate('aliyun')).toEqual({
      authenticated: true,
      mode: 'native',
      detail: '已登录阿里云盘'
    });
    expect(createWindow).not.toHaveBeenCalled();

    // With force:true, old record is deleted before opening window
    const authPromise = manager.authenticate('aliyun', { force: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(driverAuthStore.deleteRecord).toHaveBeenCalledWith('aliyun');
    expect(driverAuthStore.map.has('aliyun')).toBe(false);
    expect(createWindow).toHaveBeenCalledTimes(1);

    // Untrusted lookalike host must NOT execute capture script
    fakeWin.wcEmitter.emit('did-finish-load');
    await vi.advanceTimersByTimeAsync(250);
    expect(fakeWin.win.webContents.executeJavaScript).not.toHaveBeenCalled();

    // HTTP downgrade on real domain must NOT execute capture script
    fakeWin.setUrl('http://www.alipan.com/drive/file/backup');
    fakeWin.wcEmitter.emit('did-navigate');
    await vi.advanceTimersByTimeAsync(250);
    expect(fakeWin.win.webContents.executeJavaScript).not.toHaveBeenCalled();

    // Closing cleans up poll timer and listeners
    fakeWin.winEmitter.emit('closed');
    expect(await authPromise).toEqual({
      authenticated: false,
      mode: 'native',
      detail: '已取消登录'
    });
    expect(fakeWin.wcEmitter.listenerCount('did-finish-load')).toBe(0);
    expect(fakeWin.wcEmitter.listenerCount('did-navigate')).toBe(0);
    expect(fakeWin.wcEmitter.listenerCount('did-navigate-in-page')).toBe(0);

    await vi.advanceTimersByTimeAsync(500);
    expect(fakeWin.win.webContents.executeJavaScript).not.toHaveBeenCalled();
  });

  it('HIGH #1: force:true clears localStorage for token pans and ignores stale identical token until fresh token appears', async () => {
    vi.useFakeTimers();
    const gmStore = createMemoryGmStore();
    const driverAuthStore = createMemoryDriverAuthStore();
    driverAuthStore.map.set('aliyun', { accessToken: 'stale_tok_1', tokenType: 'Bearer' });

    const clearStorageData = vi.fn().mockResolvedValue(undefined);
    const fakeSession = createFakeSession([]);
    fakeSession.session.clearStorageData = clearStorageData;

    let returnedToken = 'stale_tok_1';
    const fakeWin = createFakeWindow({
      initialUrl: 'https://www.alipan.com/drive/file/backup',
      executeJavaScript: async () =>
        JSON.stringify({ access_token: returnedToken, token_type: 'Bearer' })
    });
    const createWindow = vi.fn().mockReturnValue(fakeWin.win);

    const manager = new AuthWindowManager({
      gmStore,
      driverAuthStore,
      createWindow,
      getSession: () => fakeSession.session,
      tokenPollIntervalMs: 100
    });

    const authPromise = manager.authenticate('aliyun', { force: true });
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(50);

    expect(driverAuthStore.deleteRecord).toHaveBeenCalledWith('aliyun');
    expect(clearStorageData).toHaveBeenCalledWith({
      origin: 'https://www.alipan.com',
      storages: ['localstorage']
    });
    expect(clearStorageData).toHaveBeenCalledWith({
      origin: 'https://alipan.com',
      storages: ['localstorage']
    });

    // Polling with stale identical token must NOT settle
    await vi.advanceTimersByTimeAsync(250);
    expect(fakeWin.win.destroy).not.toHaveBeenCalled();
    expect(driverAuthStore.map.has('aliyun')).toBe(false);

    // Once a fresh token appears, it captures and settles cleanly
    returnedToken = 'fresh_tok_2';
    await vi.advanceTimersByTimeAsync(150);
    expect(await authPromise).toEqual({
      authenticated: true,
      mode: 'native',
      detail: '阿里云盘登录成功'
    });
    expect(driverAuthStore.map.get('aliyun')).toEqual({
      accessToken: 'fresh_tok_2',
      tokenType: 'Bearer'
    });
    expect(fakeWin.win.destroy).toHaveBeenCalledTimes(1);

    // pan123.homeUrl is https://www.123pan.com/ while domains only has 123pan.com
    const pan123Clear = vi.fn().mockResolvedValue(undefined);
    const pan123Session = createFakeSession([]);
    pan123Session.session.clearStorageData = pan123Clear;
    driverAuthStore.map.set('pan123', { authorToken: 'old_p123' });
    const pan123Win = createFakeWindow({
      initialUrl: 'https://www.123pan.com/',
      executeJavaScript: async () => ({ authorToken: 'new_p123' })
    });
    const pan123Manager = new AuthWindowManager({
      gmStore,
      driverAuthStore,
      createWindow: vi.fn().mockReturnValue(pan123Win.win),
      getSession: () => pan123Session.session,
      tokenPollIntervalMs: 100
    });
    const pan123Res = await pan123Manager.authenticate('pan123', { force: true });
    expect(pan123Res).toMatchObject({ authenticated: true, mode: 'native' });
    expect(pan123Clear).toHaveBeenCalledWith({
      origin: 'https://www.123pan.com',
      storages: ['localstorage']
    });
    expect(pan123Clear).toHaveBeenCalledWith({
      origin: 'https://123pan.com',
      storages: ['localstorage']
    });
  });

  it('HIGH #2: mcloud requires authorization cookie and does not settle on ORCHES-C-TOKEN alone', async () => {
    vi.useFakeTimers();
    const gmStore = createMemoryGmStore();
    const fakeWin = createFakeWindow();
    const createWindow = vi.fn().mockReturnValue(fakeWin.win);
    const fakeSession = createFakeSession([
      { name: 'ORCHES-C-TOKEN', value: 'only-orches', domain: '.139.com' }
    ]);

    const manager = new AuthWindowManager({
      gmStore,
      createWindow,
      getSession: () => fakeSession.session,
      cookieConfirmDelayMs: 300
    });

    const authPromise = manager.authenticate('mcloud');
    await Promise.resolve();
    await Promise.resolve();

    // Existing ORCHES-C-TOKEN alone must NOT short-circuit or skip window
    expect(createWindow).toHaveBeenCalledTimes(1);

    // Updating ORCHES-C-TOKEN must NOT settle
    fakeSession.emitChanged({
      name: 'ORCHES-C-TOKEN',
      value: 'updated-orches',
      domain: '.139.com'
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(fakeWin.win.destroy).not.toHaveBeenCalled();

    // Setting authorization cookie DOES settle after confirmation delay
    fakeSession.emitChanged({
      name: 'authorization',
      value: 'real-mcloud-auth',
      domain: '.139.com'
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(await authPromise).toEqual({
      authenticated: true,
      mode: 'native',
      detail: '移动云盘登录成功'
    });
    expect(fakeWin.win.destroy).toHaveBeenCalledTimes(1);
  });

  it('MEDIUM #9: embeds synchronous HTTPS origin guard in capture script and picks best non-expired credential', () => {
    const script = getTokenCaptureScript('aliyun', ['www.alipan.com', 'alipan.com']);
    expect(script).toContain("location.protocol !== 'https:'");
    expect(script).toContain('www.alipan.com');

    // Simulate TOCTOU execution on an untrusted origin
    const evilFn = new Function('location', 'localStorage', `return ${script};`);
    const storage = {
      length: 1,
      key: () => 'token',
      getItem: () => JSON.stringify({ access_token: 'secret', token_type: 'Bearer' })
    };
    expect(evilFn({ protocol: 'https:', hostname: 'alipan.com.evil.com' }, storage)).toBeNull();
    expect(evilFn({ protocol: 'http:', hostname: 'www.alipan.com' }, storage)).toBeNull();
    expect(evilFn({ protocol: 'https:', hostname: 'www.alipan.com' }, storage)).toBe(
      JSON.stringify({ access_token: 'secret', token_type: 'Bearer' })
    );

    const nowMs = Date.parse('2026-06-01T00:00:00Z');
    const xlRecord = parseCapturedTokenRecord(
      'xunlei',
      {
        deviceId: 'dev_1',
        credentialsList: [
          JSON.stringify({
            access_token: 'expired_tok',
            expires_at: '2026-05-01T00:00:00Z'
          }),
          JSON.stringify({
            access_token: 'sooner_tok',
            expires_at: '2026-06-10T00:00:00Z'
          }),
          JSON.stringify({
            access_token: 'latest_tok',
            expires_at: '2026-07-01T00:00:00Z'
          })
        ],
        captchaList: [
          JSON.stringify({ token: 'old_cap', expires_at: '2026-05-01T00:00:00Z' }),
          JSON.stringify({ token: 'best_cap', expires_at: '2026-07-01T00:00:00Z' }),
          JSON.stringify({ token: 'mid_cap', expires_at: '2026-06-15T00:00:00Z' })
        ]
      },
      nowMs
    );
    expect(xlRecord).toMatchObject({
      accessToken: 'latest_tok',
      captchaToken: 'best_cap'
    });

    const gyRecord = parseCapturedTokenRecord(
      'guangya',
      {
        credentialsList: [
          JSON.stringify({ access_token: 'gy_expired', expiresAt: nowMs - 10_000 }),
          JSON.stringify({ access_token: 'gy_best', expiresAt: nowMs + 60_000 }),
          JSON.stringify({ access_token: 'gy_shorter', expiresAt: nowMs + 10_000 })
        ]
      },
      nowMs
    );
    expect(gyRecord).toMatchObject({ accessToken: 'gy_best' });
  });

  it('defines REQUIRED_AUTH_COOKIE_NAMES and getRequiredAuthCookieNames for quark, uc, and mcloud', () => {
    expect(REQUIRED_AUTH_COOKIE_NAMES).toMatchObject({
      quark: ['__puus'],
      uc: ['__puus'],
      mcloud: ['authorization']
    });
    expect(getRequiredAuthCookieNames('quark')).toEqual(['__puus']);
    expect(getRequiredAuthCookieNames('uc')).toEqual(['__puus']);
    expect(getRequiredAuthCookieNames('mcloud')).toEqual(['authorization']);
    expect(getRequiredAuthCookieNames('tcloud')).toEqual(['COOKIE_LOGIN_USER', 'SSON']);
  });

  it('keeps auth window open when __pus arrives first and closes only after __puus arrives and passes verifyCookieAuth', async () => {
    vi.useFakeTimers();
    const gmStore = createMemoryGmStore();
    const fakeWin = createFakeWindow();
    const createWindow = vi.fn().mockReturnValue(fakeWin.win);
    const fakeSession = createFakeSession([]);
    const verifyCookieAuth = vi
      .fn<(panId: string) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const manager = new AuthWindowManager({
      gmStore,
      createWindow,
      getSession: () => fakeSession.session,
      cookieConfirmDelayMs: 500,
      verifyCookieAuth
    });

    const authPromise = manager.authenticate('quark');
    await Promise.resolve();
    await Promise.resolve();

    expect(createWindow).toHaveBeenCalledTimes(1);

    // 1) __pus arrives first -> window must stay open, verifyCookieAuth not called
    fakeSession.emitChanged({ name: '__pus', value: 'pus-first', domain: '.quark.cn' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(fakeWin.win.destroy).not.toHaveBeenCalled();
    expect(verifyCookieAuth).not.toHaveBeenCalled();

    // 2) __puus arrives, but verifyCookieAuth returns false -> window must stay open
    fakeSession.emitChanged({ name: '__puus', value: 'stale-puus', domain: '.quark.cn' });
    await vi.advanceTimersByTimeAsync(500);
    expect(verifyCookieAuth).toHaveBeenCalledTimes(1);
    expect(verifyCookieAuth).toHaveBeenCalledWith('quark');
    expect(fakeWin.win.destroy).not.toHaveBeenCalled();

    // 3) Updated __puus arrives and passes verifyCookieAuth -> settles and destroys window
    fakeSession.emitChanged({ name: '__puus', value: 'fresh-puus', domain: '.quark.cn' });
    await vi.advanceTimersByTimeAsync(500);
    const result = await authPromise;
    expect(result).toEqual({
      authenticated: true,
      mode: 'native',
      detail: '夸克网盘登录成功'
    });
    expect(verifyCookieAuth).toHaveBeenCalledTimes(2);
    expect(verifyCookieAuth).toHaveBeenLastCalledWith('quark');
    expect(fakeWin.win.destroy).toHaveBeenCalledTimes(1);
  });

  it('clears all pan cookies via clearPanCookies and origin storage on force re-auth for cookie pans', async () => {
    const gmStore = createMemoryGmStore();
    const fakeWin = createFakeWindow();
    const callOrder: string[] = [];
    const clearPanCookies = vi.fn(async (panId: string) => {
      callOrder.push(`clearPanCookies:${panId}`);
    });
    const clearStorageData = vi.fn(async () => {
      callOrder.push('clearStorageData');
    });
    const createWindow = vi.fn(() => {
      callOrder.push('createWindow');
      return fakeWin.win;
    });
    const fakeSession = createFakeSession([
      { name: '__puus', value: 'existing-puus', domain: '.quark.cn' }
    ]);
    fakeSession.session.clearStorageData = clearStorageData;

    const manager = new AuthWindowManager({
      gmStore,
      createWindow,
      getSession: () => fakeSession.session,
      clearPanCookies,
      cookieConfirmDelayMs: 500
    });

    const authPromise = manager.authenticate('quark', { force: true });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(clearPanCookies).toHaveBeenCalledTimes(1);
    expect(clearPanCookies).toHaveBeenCalledWith('quark');
    expect(clearStorageData).toHaveBeenCalledWith({
      origin: 'https://pan.quark.cn',
      storages: ['localstorage']
    });
    expect(callOrder[0]).toBe('clearPanCookies:quark');
    expect(callOrder[callOrder.length - 1]).toBe('createWindow');
    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(fakeWin.win.loadURL).toHaveBeenCalledWith('https://pan.quark.cn/');
    expect(fakeWin.win.destroy).not.toHaveBeenCalled();

    fakeWin.winEmitter.emit('closed');
    expect(await authPromise).toEqual({
      authenticated: false,
      mode: 'native',
      detail: '已取消登录'
    });
  });
});

describe('buildCleanChromeUserAgent', () => {
  it('strips Electron, linkswift-desktop, and LinkSwift tokens while preserving Chrome UA', () => {
    const rawUa =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) linkswift-desktop/2.0.0 LinkSwift Chrome/132.0.6834.210 Electron/34.5.8 Safari/537.36';
    expect(buildCleanChromeUserAgent(rawUa)).toBe(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.6834.210 Safari/537.36'
    );
  });

  it('falls back to a clean Chrome UA when no Chrome/ token is present', () => {
    const fallback =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';
    expect(buildCleanChromeUserAgent('Electron/34.5.8 linkswift-desktop/2.0.0 LinkSwift')).toBe(
      fallback
    );
    expect(buildCleanChromeUserAgent('')).toBe(fallback);
  });
});
