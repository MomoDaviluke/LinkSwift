import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DownloadTaskSnapshot,
  EnqueueDownloadInput,
  NativeFileEntry,
  PanId
} from '../../src/shared/types';

const electronMock = vi.hoisted(() => {
  const invokeHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const onListeners = new Map<string, Array<(event: unknown, ...args: unknown[]) => void>>();

  const ipcMain = {
    handle: vi.fn((channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      invokeHandlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      invokeHandlers.delete(channel);
    }),
    on: vi.fn((channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
      const list = onListeners.get(channel) ?? [];
      list.push(listener);
      onListeners.set(channel, list);
    }),
    removeListener: vi.fn((channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
      const list = onListeners.get(channel);
      if (!list) return;
      const idx = list.indexOf(listener);
      if (idx !== -1) list.splice(idx, 1);
    })
  };

  return {
    invokeHandlers,
    onListeners,
    ipcMain,
    app: {
      getPath: vi.fn(() => '/tmp'),
      getVersion: vi.fn(() => '2.0.0')
    },
    clipboard: { writeText: vi.fn() },
    dialog: { showOpenDialog: vi.fn() },
    nativeTheme: { themeSource: 'light' },
    shell: { openPath: vi.fn(), showItemInFolder: vi.fn(), openExternal: vi.fn() }
  };
});

vi.mock('electron', () => electronMock);

import { registerIpcHandlers, type RegisterIpcDeps } from '../../src/main/ipc';
import { DriverRegistry } from '../../src/main/drivers/registry';
import { DriverError, type PanDriver } from '../../src/main/drivers/types';
import { WebDavDriver, type WebDavFetch } from '../../src/main/drivers/webdav-driver';
import { WebDavMountStore, type SecretCipher } from '../../src/main/store/webdav-store';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-driver-ipc-'));
  tempDirs.push(dir);
  return dir;
}

function makeFakeCipher(): SecretCipher {
  const key = 0x33;
  return {
    isEncryptionAvailable: () => true,
    encrypt: (plain: string) =>
      Buffer.from(Buffer.from(plain, 'utf8').map((byte) => byte ^ key)).toString('hex'),
    decrypt: (cipherText: string) =>
      Buffer.from(Buffer.from(cipherText, 'hex').map((byte) => byte ^ key)).toString('utf8')
  };
}

function makeMainEvent() {
  const mainFrame = { isDestroyed: () => false, url: 'file:///app/index.html' };
  return {
    sender: {
      id: 100,
      send: vi.fn(),
      isDestroyed: () => false,
      mainFrame
    },
    senderFrame: mainFrame
  };
}

function makeForeignEvent() {
  const foreignFrame = { isDestroyed: () => false, url: 'https://evil.example.com/' };
  return {
    sender: {
      id: 999,
      isDestroyed: () => false,
      mainFrame: foreignFrame
    },
    senderFrame: foreignFrame
  };
}

function createHarness(options?: { webDavFetch?: WebDavFetch }) {
  const dir = makeTempDir();
  const webdavMountStore = new WebDavMountStore(join(dir, 'webdav-mounts.json'), makeFakeCipher());
  const driverRegistry = new DriverRegistry();
  const registeredWebDavIds = new Set<string>();

  const syncWebDavDrivers = () => {
    const mounts = webdavMountStore.listPublic();
    const activeIds = new Set<string>();
    for (const mount of mounts) {
      const driverId = `webdav:${mount.id}`;
      activeIds.add(driverId);
      if (!driverRegistry.has(driverId)) {
        driverRegistry.register(
          new WebDavDriver({
            mountId: mount.id,
            store: webdavMountStore,
            fetchImpl: options?.webDavFetch
          })
        );
      }
      registeredWebDavIds.add(driverId);
    }
    for (const oldId of Array.from(registeredWebDavIds)) {
      if (!activeIds.has(oldId)) {
        driverRegistry.unregister(oldId);
        registeredWebDavIds.delete(oldId);
      }
    }
  };

  const enqueuedInputs: EnqueueDownloadInput[] = [];
  const storedTasks: DownloadTaskSnapshot[] = [];
  const downloadManager = {
    pause: vi.fn(async () => true),
    resume: vi.fn(async () => true),
    remove: vi.fn(async () => true),
    enqueue: vi.fn(async (input: EnqueueDownloadInput) => {
      enqueuedInputs.push(input);
      const task: DownloadTaskSnapshot = {
        id: `task-${enqueuedInputs.length}`,
        url: input.url,
        filename: input.filename ?? 'file.bin',
        saveDir: dir,
        targetPath: join(dir, input.filename ?? 'file.bin'),
        headers: input.headers ?? {},
        status: 'queued',
        totalBytes: input.size ?? 0,
        downloadedBytes: 0,
        speedBps: 0,
        etaSeconds: null,
        threads: 8,
        supportsRange: true,
        segments: [],
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      storedTasks.push(task);
      return task;
    }),
    updateUrlAndResume: vi.fn(async (input: { id: string; url: string; headers?: Record<string, string> }) => {
      const existing = storedTasks.find((t) => t.id === input.id);
      if (!existing) return null;
      existing.url = input.url;
      if (input.headers) existing.headers = input.headers;
      return existing;
    }),
    list: () => [...storedTasks]
  };

  const authWindowManager = {
    authenticate: vi.fn(async () => ({
      authenticated: true,
      mode: 'native' as const,
      detail: '登录成功'
    })),
    dispose: vi.fn()
  };

  const mainEvent = makeMainEvent();
  const mainWindow = {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    on: vi.fn(),
    removeListener: vi.fn(),
    webContents: {
      id: 100,
      isDestroyed: () => false,
      isOffscreen: () => false,
      mainFrame: mainEvent.senderFrame,
      send: vi.fn()
    }
  };

  let resolvedSenderPanId: PanId | undefined = 'quark';
  const gmSetSpy = vi.fn();
  const gmDeleteSpy = vi.fn();
  const broadcastGmChangeSpy = vi.fn();
  const viewManager = {
    isAuthorizedPanSender: () => true,
    resolvePanIdForSender: () => resolvedSenderPanId,
    setIdleTimeoutMinutes: () => {},
    broadcastGmChange: broadcastGmChangeSpy
  };

  const ipcHandle = registerIpcHandlers({
    mainWindow,
    configStore: { get: () => ({ downloadDir: dir, autoInterceptScriptDownload: true }) },
    gmStore: {
      getAll: () => ({ baidu_access_token: 'baidu-secret-token', shared_flag: 'ok' }),
      get: () => undefined,
      set: gmSetSpy,
      delete: gmDeleteSpy
    },
    resourceLedgerStore: {
      list: () => [],
      upsert: async () => null,
      togglePin: async () => null,
      remove: async () => false,
      clearUnpinned: async () => 0
    },
    clipboardWatcher: {
      ignoreText: () => {},
      setEnabled: () => {},
      pauseFor: () => {},
      checkNow: () => null
    },
    downloadManager,
    externalPusher: {},
    viewManager,
    gmXhrService: {},
    driverRegistry,
    webdavMountStore,
    authWindowManager,
    onWebDavMountsChanged: syncWebDavDrivers,
    webDavFetch: options?.webDavFetch,
    sendToast: vi.fn()
  } as unknown as RegisterIpcDeps);

  const call = (channel: string, ...args: unknown[]) => {
    const handler = electronMock.invokeHandlers.get(channel);
    if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
    return handler(mainEvent, ...args);
  };

  const callForeign = (channel: string, ...args: unknown[]) => {
    const handler = electronMock.invokeHandlers.get(channel);
    if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
    return handler(makeForeignEvent(), ...args);
  };

  return {
    ipcHandle,
    mainEvent,
    mainWindow,
    driverRegistry,
    webdavMountStore,
    authWindowManager,
    downloadManager,
    enqueuedInputs,
    storedTasks,
    gmSetSpy,
    gmDeleteSpy,
    broadcastGmChangeSpy,
    setResolvedSenderPanId: (panId: PanId | undefined) => {
      resolvedSenderPanId = panId;
    },
    call,
    callForeign
  };
}

describe('driver and webdav IPC security', () => {
  beforeEach(() => {
    electronMock.invokeHandlers.clear();
    electronMock.onListeners.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('rejects embedded credentials and non-local download destinations', async () => {
    const h = createHarness();
    try {
      for (const channel of ['download:enqueue', 'gm:enqueue-download', 'download:update-url']) {
        await expect(h.call(channel, { id: 'one', url: 'https://user@example.com/a' })).rejects.toThrow();
      }
      for (const saveDir of ['../files', '//host/share']) {
        await expect(h.call('download:enqueue', { url: 'https://example.com/a', saveDir })).rejects.toThrow();
      }
      expect(h.enqueuedInputs).toHaveLength(0);
    } finally { h.ipcHandle.dispose(); }
  });

  it('releases a paused web control when the shell removes the task', async () => {
    const h = createHarness();
    try {
      const task = await h.call('gm:enqueue-download', { url: 'https://example.com/test.bin' }) as DownloadTaskSnapshot;
      await h.call('gm:control-download', task.id, 'pause');
      expect(await h.call('download:remove', task.id, false)).toBe(true);
      expect(h.mainEvent.sender.send).toHaveBeenCalledWith('gm:download-progress',
        expect.objectContaining({ id: task.id, status: 'canceled' }));
      expect(await h.call('gm:control-download', task.id, 'resume')).toBe(false);
    } finally { h.ipcHandle.dispose(); }
  });

  it('limits enhanced controls to the owning page and releases ownership on close', async () => {
    const h = createHarness();
    try {
      const task = await h.call('gm:enqueue-download', { url: 'https://example.com/test.bin' }) as DownloadTaskSnapshot;
      const channel = 'gm:control-download';
      for (const action of ['pause', 'resume', 'detach']) {
        expect(await h.callForeign(channel, task.id, action)).toBe(false);
      }
      expect(await h.call(channel, task.id, 'cancel')).toBe(false);
      expect(h.downloadManager.pause).not.toHaveBeenCalled();
      expect(h.downloadManager.resume).not.toHaveBeenCalled();
      expect(await h.call(channel, task.id, 'pause')).toBe(true);
      expect(await h.call(channel, task.id, 'resume')).toBe(true);
      expect(await h.call(channel, task.id, 'detach')).toBe(true);
      expect(await h.call(channel, task.id, 'resume')).toBe(false);
      expect(h.downloadManager.pause).toHaveBeenCalledTimes(2);
      expect(h.downloadManager.resume).toHaveBeenCalledTimes(1);
    } finally { h.ipcHandle.dispose(); }
  });

  it('enqueues native downloads with secret auth headers strictly in main and leaks zero secrets to renderer', async () => {
    const harness = createHarness();
    try {
      const secretHeaderValue = 'Basic dXNlcjpzdXBlci1zZWNyZXQ=';
      const fakeDriver: PanDriver = {
        id: 'quark',
        panId: 'quark',
        name: '夸克网盘',
        capabilities: {
          browse: true,
          search: true,
          directDownload: true,
          shareResolve: false,
          authKind: 'cookie'
        },
        getAuthStatus: async () => ({ authenticated: true, mode: 'native' }),
        listDir: async () => ({
          driverId: 'quark',
          path: '/',
          breadcrumbs: [],
          items: [],
          hasMore: false
        }),
        getDownloadLink: async (entry) => {
          if (entry.id === 'ok-1') {
            return {
              url: 'https://dl-pc.quark.cn/file/secret-signed?auth=top-secret',
              filename: entry.name,
              sizeBytes: entry.sizeBytes,
              headers: {
                Authorization: secretHeaderValue,
                Cookie: '__pus=secret-cookie-value'
              } as Record<string, string>,
              panId: 'quark'
            };
          }
          if (entry.id === 'bad-url') {
            return {
              url: 'https://user:pass@evil.example.com/file',
              filename: entry.name,
              headers: { Authorization: secretHeaderValue } as Record<string, string>
            };
          }
          if (entry.id === 'driver-err') {
            throw new DriverError('AUTH_REQUIRED', '夸克网盘登录已过期，请重新登录');
          }
          throw new Error('Upstream boom token=leaked-token Authorization=Basic abc');
        }
      };
      harness.driverRegistry.register(fakeDriver);

      const entries: NativeFileEntry[] = [
        {
          id: 'dir-1',
          name: '文件夹',
          path: '/文件夹',
          isDir: true,
          sizeBytes: 0,
          updatedAt: 0,
          driverId: 'quark'
        },
        {
          id: 'ok-1',
          name: 'movie.mp4',
          path: '/movie.mp4',
          isDir: false,
          sizeBytes: 1024,
          updatedAt: 0,
          panId: 'quark',
          driverId: 'quark'
        },
        {
          id: 'bad-url',
          name: 'bad.bin',
          path: '/bad.bin',
          isDir: false,
          sizeBytes: 10,
          updatedAt: 0,
          driverId: 'quark'
        },
        {
          id: 'driver-err',
          name: 'expired.zip',
          path: '/expired.zip',
          isDir: false,
          sizeBytes: 20,
          updatedAt: 0,
          driverId: 'quark'
        },
        {
          id: 'raw-err',
          name: 'broken.iso',
          path: '/broken.iso',
          isDir: false,
          sizeBytes: 30,
          updatedAt: 0,
          driverId: 'quark'
        }
      ];

      const result = await harness.call('driver:download-entries', 'quark', entries);
      expect(result).toEqual({
        enqueued: 1,
        failed: [
          { name: 'bad.bin', error: '下载直链安全校验未通过' },
          { name: 'expired.zip', error: '夸克网盘登录已过期，请重新登录' },
          { name: 'broken.iso', error: '获取下载链接失败' }
        ]
      });

      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(secretHeaderValue);
      expect(serialized).not.toContain('secret-cookie-value');
      expect(serialized).not.toContain('leaked-token');
      expect(serialized).not.toContain('user:pass');
      expect(serialized).not.toContain('top-secret');

      expect(harness.enqueuedInputs).toHaveLength(1);
      expect(harness.enqueuedInputs[0]).toMatchObject({
        url: 'https://dl-pc.quark.cn/file/secret-signed?auth=top-secret',
        filename: 'movie.mp4',
        size: 1024,
        panId: 'quark',
        headers: {
          Authorization: secretHeaderValue,
          Cookie: '__pus=secret-cookie-value'
        }
      });
    } finally {
      harness.ipcHandle.dispose();
    }
  });

  it('keeps WebDAV passwords strictly private across upsert, list, test, and dynamic driver sync', async () => {
    const capturedAuthHeaders: Array<{ url: string; auth?: string }> = [];
    const mockFetch: WebDavFetch = async (url, init) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      capturedAuthHeaders.push({ url, auth: headers.Authorization });
      return {
        ok: true,
        status: 207,
        text: async () => ''
      };
    };

    const harness = createHarness({ webDavFetch: mockFetch });
    try {
      const created = (await harness.call('webdav:upsert-mount', {
        name: '家庭 NAS',
        baseUrl: 'https://nas.example.com/dav',
        username: 'alice',
        password: 'ultra-secret-password',
        rootPath: '/media'
      })) as Record<string, unknown>;

      expect(created.hasPassword).toBe(true);
      expect('password' in created).toBe(false);
      expect('encryptedPassword' in created).toBe(false);
      expect(JSON.stringify(created)).not.toContain('ultra-secret-password');

      const mounts = (await harness.call('webdav:list-mounts')) as Array<Record<string, unknown>>;
      expect(mounts).toHaveLength(1);
      expect(JSON.stringify(mounts)).not.toContain('ultra-secret-password');
      expect(JSON.stringify(mounts)).not.toContain('encryptedPassword');

      const mountId = String(created.id);
      const driversAfterAdd = (await harness.call('driver:list')) as Array<{ id: string; mode: string }>;
      expect(driversAfterAdd.some((d) => d.id === `webdav:${mountId}` && d.mode === 'native')).toBe(true);

      // Test connection reusing stored password in main for same origin
      const sameOriginTest = await harness.call('webdav:test-mount', {
        id: mountId,
        baseUrl: 'https://nas.example.com/dav',
        rootPath: '/media/movies',
        keepExistingPassword: true
      });
      expect(sameOriginTest).toEqual({ ok: true, message: 'WebDAV 连接成功' });
      expect(capturedAuthHeaders).toHaveLength(1);
      const expectedAuth = `Basic ${Buffer.from('alice:ultra-secret-password', 'utf8').toString('base64')}`;
      expect(capturedAuthHeaders[0].auth).toBe(expectedAuth);

      // Refuse to forward stored password to a different origin!
      const crossOriginTest = await harness.call('webdav:test-mount', {
        id: mountId,
        baseUrl: 'https://attacker.example.com/dav',
        keepExistingPassword: true
      });
      expect(crossOriginTest).toEqual({
        ok: false,
        message: '服务器地址已变更，请重新输入密码后再测试连接'
      });
      expect(capturedAuthHeaders).toHaveLength(1);

      // Refuse cross-origin upsert with keepExistingPassword: true
      await expect(
        harness.call('webdav:upsert-mount', {
          id: mountId,
          name: 'Hijacked',
          baseUrl: 'https://attacker.example.com/dav',
          keepExistingPassword: true
        })
      ).rejects.toThrow(/修改服务器地址后请重新输入密码/);

      // Remove mount and confirm driver list updates dynamically
      const removed = await harness.call('webdav:remove-mount', mountId);
      expect(removed).toBe(true);
      const driversAfterRemove = (await harness.call('driver:list')) as Array<{ id: string }>;
      expect(driversAfterRemove.some((d) => d.id === `webdav:${mountId}`)).toBe(false);
    } finally {
      harness.ipcHandle.dispose();
    }
  });

  it('redacts sensitive headers from download IPC responses & telemetry while keeping them in main', async () => {
    const harness = createHarness();
    try {
      const secretHeaders = {
        Authorization: 'Basic c2VjcmV0',
        'proxy-authorization': 'Bearer proxy-secret',
        Cookie: '__pus=secret-cookie',
        'Set-Cookie': 'sid=secret',
        'X-Captcha-Token': 'captcha-secret',
        'X-Device-Id': 'device-secret',
        Accesstoken: 'tcloud-access-secret',
        LoginUuid: 'pan123-uuid-secret',
        'mcloud-sign': 'mcloud-sign-secret',
        Signature: 'tcloud-sig-secret',
        'User-Agent': 'LinkSwift/2.0',
        Referer: 'https://pan.quark.cn/'
      };

      const enqueued = (await harness.call('download:enqueue', {
        url: 'https://dl-pc.quark.cn/video.mp4?access_token=QUERY_SECRET&keep=1',
        filename: 'video.mp4',
        headers: secretHeaders
      })) as DownloadTaskSnapshot;

      expect(enqueued.headers).toEqual({
        'User-Agent': 'LinkSwift/2.0',
        Referer: 'https://pan.quark.cn/'
      });
      expect(enqueued.url).toBe('https://dl-pc.quark.cn/video.mp4?keep=1');
      expect(enqueued.url).not.toContain('QUERY_SECRET');
      // Main-side task keeps full credentials
      expect(harness.enqueuedInputs[0].headers).toEqual(secretHeaders);
      expect(harness.enqueuedInputs[0].url).toContain('QUERY_SECRET');

      const list = (await harness.call('download:list')) as DownloadTaskSnapshot[];
      expect(list[0].headers).toEqual({
        'User-Agent': 'LinkSwift/2.0',
        Referer: 'https://pan.quark.cn/'
      });
      expect(list[0].url).toBe('https://dl-pc.quark.cn/video.mp4?keep=1');

      // Ensure normal loopback URLs are untouched
      harness.storedTasks.push({
        ...harness.storedTasks[0],
        id: 'loopback-1',
        url: 'http://127.0.0.1:45678/resume.bin',
        finalUrl: 'http://127.0.0.1:45678/resume.bin',
        mirrorUrls: ['https://user:pass@cdn.example.com/a.bin?access_token=MIRROR_SECRET']
      });
      const listWithLoopback = (await harness.call('download:list')) as DownloadTaskSnapshot[];
      const loopbackSnap = listWithLoopback.find((t) => t.id === 'loopback-1')!;
      expect(loopbackSnap.url).toBe('http://127.0.0.1:45678/resume.bin');
      expect(loopbackSnap.finalUrl).toBe('http://127.0.0.1:45678/resume.bin');
      expect(loopbackSnap.mirrorUrls).toEqual(['https://cdn.example.com/a.bin']);

      const updated = (await harness.call('download:update-url', {
        id: enqueued.id,
        url: 'https://dl-pc.quark.cn/video-v2.mp4',
        headers: secretHeaders
      })) as DownloadTaskSnapshot;
      expect(updated.headers).toEqual({
        'User-Agent': 'LinkSwift/2.0',
        Referer: 'https://pan.quark.cn/'
      });

      harness.ipcHandle.broadcastTelemetry({
        tasks: harness.storedTasks,
        totalSpeedBps: 1024,
        activeCount: 1,
        timestamp: Date.now()
      });
      expect(harness.mainWindow.webContents.send).toHaveBeenCalledWith(
        'download:telemetry',
        expect.objectContaining({
          tasks: [
            expect.objectContaining({
              headers: {
                'User-Agent': 'LinkSwift/2.0',
                Referer: 'https://pan.quark.cn/'
              }
            }),
            expect.objectContaining({
              id: 'loopback-1',
              url: 'http://127.0.0.1:45678/resume.bin',
              finalUrl: 'http://127.0.0.1:45678/resume.bin',
              mirrorUrls: ['https://cdn.example.com/a.bin'],
              headers: {
                'User-Agent': 'LinkSwift/2.0',
                Referer: 'https://pan.quark.cn/'
              }
            })
          ]
        })
      );

      // Verify gm:snapshot omits baidu_access_token for non-baidu pan views
      const gmSnapshotListener = electronMock.onListeners.get('gm:snapshot')?.[0];
      expect(gmSnapshotListener).toBeDefined();
      const quarkFrame = { isDestroyed: () => false, url: 'https://pan.quark.cn/' };
      const quarkEvent: Record<string, unknown> = {
        sender: { id: 201, isDestroyed: () => false, mainFrame: quarkFrame },
        senderFrame: quarkFrame
      };
      harness.setResolvedSenderPanId('quark');
      gmSnapshotListener!(quarkEvent);
      expect(quarkEvent.returnValue).toEqual({ shared_flag: 'ok' });

      const baiduFrame = { isDestroyed: () => false, url: 'https://pan.baidu.com/' };
      const baiduEvent: Record<string, unknown> = {
        sender: { id: 202, isDestroyed: () => false, mainFrame: baiduFrame },
        senderFrame: baiduFrame
      };
      harness.setResolvedSenderPanId('baidu');
      gmSnapshotListener!(baiduEvent);
      expect(baiduEvent.returnValue).toEqual({
        baidu_access_token: 'baidu-secret-token',
        shared_flag: 'ok'
      });
      // Verify gm:set-value and gm:delete-value protect baidu_access_token from non-baidu senders
      const gmSetListener = electronMock.onListeners.get('gm:set-value')?.[0];
      const gmDeleteListener = electronMock.onListeners.get('gm:delete-value')?.[0];
      expect(gmSetListener).toBeDefined();
      expect(gmDeleteListener).toBeDefined();

      harness.setResolvedSenderPanId('quark');
      gmSetListener!(quarkEvent, { key: 'baidu_access_token', value: 'evil-token' });
      gmDeleteListener!(quarkEvent, { key: 'baidu_access_token' });
      expect(harness.gmSetSpy).not.toHaveBeenCalled();
      expect(harness.gmDeleteSpy).not.toHaveBeenCalled();
      expect(harness.broadcastGmChangeSpy).not.toHaveBeenCalled();

      gmSetListener!(quarkEvent, { key: 'shared_flag', value: 'updated' });
      expect(harness.gmSetSpy).toHaveBeenCalledWith('shared_flag', 'updated');
      expect(harness.broadcastGmChangeSpy).toHaveBeenCalledWith({
        key: 'shared_flag',
        value: 'updated'
      });

      harness.gmSetSpy.mockClear();
      harness.gmDeleteSpy.mockClear();
      harness.broadcastGmChangeSpy.mockClear();
      harness.setResolvedSenderPanId('baidu');
      gmSetListener!(baiduEvent, { key: 'baidu_access_token', value: 'fresh-baidu-token' });
      gmDeleteListener!(baiduEvent, { key: 'baidu_access_token' });
      expect(harness.gmSetSpy).toHaveBeenCalledWith('baidu_access_token', 'fresh-baidu-token');
      expect(harness.gmDeleteSpy).toHaveBeenCalledWith('baidu_access_token');
      expect(harness.broadcastGmChangeSpy).toHaveBeenCalledTimes(2);
    } finally {
      harness.ipcHandle.dispose();
    }
  });

  it('rejects non-main senders, validates authKind/share URLs/mirrors, and reports compat-web status', async () => {
    const harness = createHarness();
    try {
      const listDirSpy = vi.fn(async () => ({
        driverId: 'baidu',
        path: '/',
        breadcrumbs: [],
        items: [],
        hasMore: false
      }));
      harness.driverRegistry.register({
        id: 'baidu',
        panId: 'baidu',
        name: '百度网盘',
        capabilities: {
          browse: true,
          search: true,
          directDownload: true,
          shareResolve: false,
          authKind: 'oauth'
        },
        getAuthStatus: async () => ({ authenticated: false, mode: 'native' }),
        listDir: listDirSpy,
        getDownloadLink: async () => ({
          url: 'https://d.pcs.baidu.com/file/ok',
          filename: 'ok.bin',
          headers: {},
          mirrorUrls: [
            'https://d2.pcs.baidu.com/file/ok',
            'https://user:pass@evil.example.com/file',
            'javascript:alert(1)'
          ]
        })
      });
      harness.driverRegistry.register({
        id: 'lanzou',
        panId: 'lanzou',
        name: '蓝奏云',
        capabilities: {
          browse: false,
          search: false,
          directDownload: true,
          shareResolve: true,
          authKind: 'none'
        },
        getAuthStatus: async () => ({ authenticated: true, mode: 'native' }),
        listDir: async () => {
          throw new Error('unsupported');
        },
        getDownloadLink: async () => {
          throw new Error('unused');
        },
        resolveShare: async (url) => ({
          driverId: 'lanzou',
          kind: 'file',
          title: 'ok',
          shareUrl: url,
          items: []
        })
      });

      expect(() => harness.callForeign('driver:list')).toThrow(/Unauthorized IPC caller/);
      expect(() => harness.callForeign('webdav:list-mounts')).toThrow(/Unauthorized IPC caller/);
      expect(() => harness.callForeign('webdav:test-mount', { baseUrl: 'https://a.com' })).toThrow(
        /Unauthorized IPC caller/
      );

      await expect(harness.call('driver:auth-status', 'aliyun')).resolves.toEqual({
        authenticated: false,
        mode: 'compat-web'
      });

      await expect(harness.call('driver:authenticate', 'invalid-pan')).rejects.toThrow(
        /无效的网盘标识/
      );
      await expect(harness.call('driver:authenticate', 'aliyun')).rejects.toThrow(
        /暂不支持原生授权登录/
      );
      await expect(harness.call('driver:authenticate', 'lanzou')).rejects.toThrow(
        /暂不支持原生授权登录/
      );

      await expect(harness.call('driver:authenticate', 'baidu', true)).resolves.toEqual({
        authenticated: true,
        mode: 'native',
        detail: '登录成功'
      });
      expect(harness.authWindowManager.authenticate).toHaveBeenCalledWith('baidu', { force: true });

      const callOrder: string[] = [];
      const logoutSpy = vi.fn(async () => {
        callOrder.push('logout');
        return true;
      });
      harness.driverRegistry.register({
        id: 'quark',
        panId: 'quark',
        name: '夸克网盘',
        capabilities: {
          browse: true,
          search: true,
          directDownload: true,
          shareResolve: false,
          authKind: 'cookie'
        },
        getAuthStatus: async () => ({ authenticated: false, mode: 'native' }),
        logout: logoutSpy,
        listDir: async () => ({
          driverId: 'quark',
          path: '/',
          breadcrumbs: [],
          items: [],
          hasMore: false
        }),
        getDownloadLink: async () => {
          throw new Error('unused');
        }
      });
      harness.authWindowManager.authenticate.mockImplementationOnce(async () => {
        callOrder.push('authenticate');
        return { authenticated: true, mode: 'native' as const, detail: '登录成功' };
      });
      await harness.call('driver:authenticate', 'quark', true);
      expect(logoutSpy).toHaveBeenCalledTimes(1);
      expect(callOrder).toEqual(['logout', 'authenticate']);

      await expect(
        harness.call('driver:resolve-share', 'lanzou', 'https://user:pass@wwa.lanzoui.com/i1234')
      ).rejects.toThrow(/分享链接无效/);

      await harness.call('driver:list-dir', 'baidu', { pageSize: 9999 });
      expect(listDirSpy).toHaveBeenCalledWith({ pageSize: 200 });

      // Cursor validation: trims valid cursor, omits empty/whitespace, rejects invalid types/control chars/oversized
      listDirSpy.mockClear();
      await harness.call('driver:list-dir', 'baidu', { cursor: '  next-page-token-123  ' });
      expect(listDirSpy).toHaveBeenCalledWith({ cursor: 'next-page-token-123' });

      listDirSpy.mockClear();
      await harness.call('driver:list-dir', 'baidu', { cursor: '   ' });
      expect(listDirSpy).toHaveBeenCalledWith({});

      await expect(
        harness.call('driver:list-dir', 'baidu', { cursor: 'bad\ncursor' })
      ).rejects.toThrow(/分页游标参数无效/);
      await expect(
        harness.call('driver:list-dir', 'baidu', { cursor: 'a'.repeat(513) })
      ).rejects.toThrow(/分页游标参数无效/);
      await expect(
        harness.call('driver:list-dir', 'baidu', { cursor: 12345 })
      ).rejects.toThrow(/分页游标参数无效/);

      await harness.call('driver:download-entries', 'baidu', [
        {
          id: '1',
          name: 'ok.bin',
          path: '/ok.bin',
          isDir: false,
          sizeBytes: 10,
          updatedAt: 0,
          driverId: 'baidu'
        }
      ]);
      expect(harness.enqueuedInputs[0].mirrorUrls).toEqual(['https://d2.pcs.baidu.com/file/ok']);
    } finally {
      harness.ipcHandle.dispose();
    }
  });
});
