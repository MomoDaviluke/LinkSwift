import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DownloadTaskSnapshot,
  EnqueueDownloadInput,
  NativeFileEntry,
  NativeFolderDownloadProgress,
  NativeFolderDownloadResult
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
    removeListener: vi.fn()
  };
  return {
    invokeHandlers,
    ipcMain,
    app: {
      getPath: vi.fn(() => '/tmp'),
      getVersion: vi.fn(() => '2.0.0')
    },
    clipboard: { writeText: vi.fn() },
    dialog: { showOpenDialog: vi.fn() },
    nativeTheme: { themeSource: 'light' },
    shell: { openPath: vi.fn(), showItemInFolder: vi.fn(), openExternal: vi.fn(async () => undefined) }
  };
});

vi.mock('electron', () => electronMock);

import { registerIpcHandlers, type RegisterIpcDeps } from '../../src/main/ipc';
import { DriverRegistry } from '../../src/main/drivers/registry';
import { DriverError, type PanDriver } from '../../src/main/drivers/types';
import { UpdateChecker, type UpdateFetch } from '../../src/main/update-checker';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-folder-ipc-'));
  tempDirs.push(dir);
  return dir;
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

function entry(
  id: string,
  name: string,
  path: string,
  isDir: boolean,
  sizeBytes = 0
): NativeFileEntry {
  return { id, name, path, isDir, sizeBytes, updatedAt: 0, driverId: 'quark' };
}

interface HarnessOptions {
  listings?: Record<
    string,
    | NativeFileEntry[]
    | ((options: { dirId?: string; page?: number }) => Promise<NativeFileEntry[]> | NativeFileEntry[])
  >;
  updateChecker?: UpdateChecker;
  getDownloadLink?: (
    node: NativeFileEntry
  ) => Promise<Awaited<ReturnType<PanDriver['getDownloadLink']>>>;
}

function createHarness(options: HarnessOptions = {}) {
  const dir = makeTempDir();
  const driverRegistry = new DriverRegistry();
  const enqueuedInputs: EnqueueDownloadInput[] = [];
  const storedTasks: DownloadTaskSnapshot[] = [];
  const downloadManager = {
    enqueue: vi.fn(async (input: EnqueueDownloadInput) => {
      enqueuedInputs.push(input);
      const task: DownloadTaskSnapshot = {
        id: `task-${enqueuedInputs.length}`,
        url: input.url,
        filename: input.filename ?? 'file.bin',
        saveDir: input.saveDir ?? dir,
        targetPath: join(input.saveDir ?? dir, input.filename ?? 'file.bin'),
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
        updatedAt: Date.now(),
        ...(input.panId ? { panId: input.panId } : {}),
        ...(input.sourceRef ? { sourceRef: input.sourceRef } : {})
      };
      storedTasks.push(task);
      return task;
    }),
    list: () => [...storedTasks],
    pause: vi.fn(async () => true),
    resume: vi.fn(async () => true),
    remove: vi.fn(async () => true)
  };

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
    listDir: async (opts = {}) => {
      const key = opts.dirId ?? opts.path ?? '/';
      const listing = options.listings?.[key];
      let items: NativeFileEntry[] = [];
      if (typeof listing === 'function') {
        items = await listing({ dirId: opts.dirId, page: opts.page });
      } else if (Array.isArray(listing)) {
        items = listing;
      }
      return {
        driverId: 'quark',
        path: opts.path ?? '/',
        dirId: opts.dirId,
        breadcrumbs: [],
        items,
        hasMore: false
      };
    },
    getDownloadLink: async (node) => {
      if (options.getDownloadLink) {
        return options.getDownloadLink(node);
      }
      if (node.id === 'f-bad') {
        throw new DriverError('AUTH_REQUIRED', '夸克网盘登录已过期，请重新登录');
      }
      return {
        url: `https://dl-pc.quark.cn/file/${node.id}?token=secret-token-value`,
        filename: node.name,
        sizeBytes: node.sizeBytes || 1,
        headers: { Cookie: 'cookie-value-from-driver' },
        panId: 'quark'
      } as Awaited<ReturnType<PanDriver['getDownloadLink']>>;
    }
  };
  driverRegistry.register(fakeDriver);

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

  const ipcHandle = registerIpcHandlers({
    mainWindow,
    configStore: { get: () => ({ downloadDir: dir, autoInterceptScriptDownload: true }) },
    gmStore: { getAll: () => ({}), get: () => undefined, set: vi.fn(), delete: vi.fn() },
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
    viewManager: {
      isAuthorizedPanSender: () => true,
      resolvePanIdForSender: () => 'quark',
      setIdleTimeoutMinutes: () => {},
      broadcastGmChange: () => {}
    },
    gmXhrService: {},
    driverRegistry,
    webdavMountStore: {},
    authWindowManager: { authenticate: vi.fn(), dispose: vi.fn() },
    updateChecker: options.updateChecker,
    sendToast: vi.fn()
  } as unknown as RegisterIpcDeps);

  const call = (channel: string, ...args: unknown[]) => {
    const handler = electronMock.invokeHandlers.get(channel);
    if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
    return handler(mainEvent, ...args);
  };

  return { dir, ipcHandle, mainWindow, mainEvent, enqueuedInputs, call, downloadManager };
}

beforeEach(() => {
  electronMock.invokeHandlers.clear();
  vi.clearAllMocks();
});

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function countFolderProgressEvents(h: ReturnType<typeof createHarness>): number {
  return h.mainWindow.webContents.send.mock.calls.filter(
    ([channel]) => channel === 'driver:folder-download-progress'
  ).length;
}

describe('native folder download IPC', () => {
  it('expands a folder, creates sanitized subdirectories and enqueues tasks with renewal metadata', async () => {
    const h = createHarness({
      listings: {
        'dir-root': [
          entry('f-root', 'cover.jpg', '/相册/cover.jpg', false, 100),
          entry('dir-sub', 'CON', '/相册/CON', true),
          entry('f-bad', 'bad.bin', '/相册/bad.bin', false, 10)
        ],
        'dir-sub': [entry('f-deep', 'deep.txt', '/相册/CON/deep.txt', false, 200)]
      }
    });
    try {
      const rootEntry: NativeFileEntry = {
        ...entry('dir-root', '相册', '/相册', true),
        driverId: 'quark'
      };
      const result = (await h.call(
        'driver:download-folder',
        'quark',
        rootEntry,
        { jobId: 'job-1', saveDir: h.dir }
      )) as NativeFolderDownloadResult;

      expect(result.canceled).toBe(false);
      expect(result.jobId).toBe('job-1');
      expect(result.totalFiles).toBe(3);
      expect(result.totalBytes).toBe(310);
      expect(result.enqueued).toBe(2);
      expect(result.failed).toEqual([
        { name: 'bad.bin', error: '夸克网盘登录已过期，请重新登录' }
      ]);
      expect(result.saveDir).toBe(h.dir);

      expect(h.enqueuedInputs).toHaveLength(2);
      const rootTask = h.enqueuedInputs.find((input) => input.filename === 'cover.jpg')!;
      expect(rootTask.saveDir).toBe(h.dir);
      expect(rootTask.sourceRef).toEqual({
        panId: 'quark',
        fileId: 'f-root',
        scope: 'drive'
      });
      expect(rootTask.panId).toBe('quark');
      expect(rootTask.headers).toEqual({ Cookie: 'cookie-value-from-driver' });

      const deepTask = h.enqueuedInputs.find((input) => input.filename === 'deep.txt')!;
      expect(deepTask.saveDir).toBe(join(h.dir, '_CON'));
      expect(existsSync(join(h.dir, '_CON'))).toBe(true);
      expect(deepTask.sourceRef).toEqual({
        panId: 'quark',
        fileId: 'f-deep',
        scope: 'drive'
      });
      expect(deepTask.size).toBe(200);

      // Main process must never leak secrets/URLs in IPC results, only progress events were sent.
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('cookie-value-from-driver');
      expect(serialized).not.toContain('secret-token-value');
      const progressEvents = h.mainWindow.webContents.send.mock.calls
        .filter(([channel]) => channel === 'driver:folder-download-progress')
        .map(([, payload]) => payload as NativeFolderDownloadProgress);
      expect(progressEvents.length).toBeGreaterThan(0);
      expect(progressEvents.every((event) => event.jobId === 'job-1')).toBe(true);
      expect(progressEvents.some((event) => event.phase === 'expanding')).toBe(true);
      expect(progressEvents.some((event) => event.phase === 'enqueueing')).toBe(true);
    } finally {
      h.ipcHandle.dispose();
    }
  });

  it('defaults the target root to downloadDir/<folder name> and truncates at maxFiles', async () => {
    const h = createHarness({
      listings: {
        'dir-root': [
          entry('f1', 'a.txt', '/Folder/a.txt', false, 1),
          entry('f2', 'b.txt', '/Folder/b.txt', false, 1),
          entry('f3', 'c.txt', '/Folder/c.txt', false, 1)
        ]
      }
    });
    try {
      const rootEntry = entry('dir-root', 'Folder', '/Folder', true);
      const result = (await h.call('driver:download-folder', 'quark', rootEntry, {
        maxFiles: 2
      })) as NativeFolderDownloadResult;

      expect(result.totalFiles).toBe(2);
      expect(result.truncated).toBe(true);
      expect(result.truncationReasons).toContain('max-files');
      expect(result.saveDir).toBe(join(h.dir, 'Folder'));
      expect(h.enqueuedInputs.every((input) => input.saveDir === join(h.dir, 'Folder'))).toBe(true);
      expect(existsSync(join(h.dir, 'Folder'))).toBe(true);
    } finally {
      h.ipcHandle.dispose();
    }
  });

  it('rejects invalid save roots, non-directory entries, and unknown drivers', async () => {
    const h = createHarness({ listings: {} });
    try {
      const rootEntry = entry('dir-root', 'Folder', '/Folder', true);
      await expect(
        h.call('driver:download-folder', 'quark', rootEntry, { saveDir: 'relative/path' })
      ).rejects.toThrow('保存目录无效');
      await expect(
        h.call('driver:download-folder', 'quark', entry('f1', 'a.txt', '/a.txt', false), {})
      ).rejects.toThrow('请选择一个文件夹进行下载');
      await expect(
        h.call('driver:download-folder', 'missing-driver', rootEntry, {})
      ).rejects.toThrow('未找到对应的网盘驱动');
      await expect(
        h.call('driver:download-folder', 'quark', rootEntry, { jobId: '../../bad job' })
      ).rejects.toThrow('任务标识无效');
    } finally {
      h.ipcHandle.dispose();
    }
  });

  it('cancels an in-flight folder expansion through driver:cancel-folder-download', async () => {
    let releaseSubdir!: () => void;
    const subdirGate = new Promise<void>((resolve) => {
      releaseSubdir = resolve;
    });
    let enteredSubdir = false;
    const h = createHarness({
      listings: {
        'dir-root': [entry('dir-sub', 'sub', '/Root/sub', true)],
        'dir-sub': async () => {
          enteredSubdir = true;
          await subdirGate;
          return [entry('f1', 'a.txt', '/Root/sub/a.txt', false, 1)];
        }
      }
    });
    try {
      const rootEntry = entry('dir-root', 'Root', '/Root', true);
      const pending = h.call('driver:download-folder', 'quark', rootEntry, {
        jobId: 'cancel-job'
      }) as Promise<NativeFolderDownloadResult>;

      const deadline = Date.now() + 5000;
      while (!enteredSubdir && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(enteredSubdir).toBe(true);

      expect(await h.call('driver:cancel-folder-download', 'cancel-job')).toBe(true);
      expect(await h.call('driver:cancel-folder-download', 'unknown-job')).toBe(false);
      expect(await h.call('driver:cancel-folder-download', 123)).toBe(false);

      releaseSubdir();
      const result = await pending;
      expect(result.canceled).toBe(true);
      expect(result.enqueued).toBe(0);
      expect(h.enqueuedInputs).toHaveLength(0);
      // Job ids are released once settled so they can be reused safely.
      expect(await h.call('driver:cancel-folder-download', 'cancel-job')).toBe(false);
    } finally {
      h.ipcHandle.dispose();
    }
  });

  it('stops mkdir, enqueue, and progress events when cancelled while links are resolving', async () => {
    let enteredLink = false;
    let releaseLink!: () => void;
    const linkGate = new Promise<void>((resolve) => {
      releaseLink = resolve;
    });
    const h = createHarness({
      listings: {
        'dir-root': [
          entry('dir-sub', 'sub', '/Root/sub', true),
          entry('f-root', 'root.txt', '/Root/root.txt', false, 1)
        ],
        'dir-sub': [entry('f-sub', 'sub.txt', '/Root/sub/sub.txt', false, 2)]
      },
      getDownloadLink: async (node) => {
        enteredLink = true;
        await linkGate;
        if (node.id === 'f-root') {
          // Simulates a driver failing after the user already cancelled.
          throw new Error('upstream failed after cancel');
        }
        return {
          url: `https://dl-pc.quark.cn/file/${node.id}`,
          filename: node.name,
          sizeBytes: node.sizeBytes,
          headers: {},
          panId: 'quark'
        };
      }
    });
    try {
      const rootEntry = entry('dir-root', 'Root', '/Root', true);
      const pending = h.call('driver:download-folder', 'quark', rootEntry, {
        jobId: 'enqueue-cancel-job'
      }) as Promise<NativeFolderDownloadResult>;

      const deadline = Date.now() + 5000;
      while (!enteredLink && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(enteredLink).toBe(true);

      const progressBeforeCancel = countFolderProgressEvents(h);
      const enqueueCallsBeforeCancel = h.downloadManager.enqueue.mock.calls.length;
      expect(await h.call('driver:cancel-folder-download', 'enqueue-cancel-job')).toBe(true);

      releaseLink();
      const result = await pending;

      expect(result.canceled).toBe(true);
      expect(result.enqueued).toBe(0);
      // Aborted link resolutions must not be reported as per-file failures.
      expect(result.failed).toEqual([]);
      expect(h.enqueuedInputs).toHaveLength(0);
      expect(h.downloadManager.enqueue).toHaveBeenCalledTimes(enqueueCallsBeforeCancel);
      // No subdirectories may be created after the abort, and no progress storm may follow it.
      expect(existsSync(join(h.dir, 'Root'))).toBe(false);
      expect(existsSync(join(h.dir, 'Root', 'sub'))).toBe(false);
      expect(countFolderProgressEvents(h)).toBe(progressBeforeCancel);
      // The job slot must be released once settled.
      expect(await h.call('driver:cancel-folder-download', 'enqueue-cancel-job')).toBe(false);
    } finally {
      h.ipcHandle.dispose();
    }
  });
});

describe('update checker IPC', () => {
  it('checks updates through the injected checker and never leaks the API fetch into renderer', async () => {
    const fetchCalls: string[] = [];
    const fetchImpl: UpdateFetch = async (url) => {
      fetchCalls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v2.1.0',
          name: 'LinkSwift v2.1.0',
          body: '- 新功能',
          html_url: 'https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.1.0',
          assets: []
        }),
        headers: { get: () => null }
      };
    };
    const h = createHarness({
      listings: {},
      updateChecker: new UpdateChecker({ currentVersion: '2.0.0', fetchImpl })
    });
    try {
      const result = (await h.call('update:check', true)) as Record<string, unknown>;
      expect(result).toMatchObject({
        status: 'update-available',
        currentVersion: '2.0.0',
        latestVersion: '2.1.0',
        releaseUrl: 'https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.1.0'
      });
      expect(fetchCalls).toHaveLength(1);
    } finally {
      h.ipcHandle.dispose();
    }
  });

  it('only opens whitelisted GitHub https release links through shell.openExternal', async () => {
    const h = createHarness({ listings: {} });
    try {
      expect(
        await h.call(
          'update:open-release',
          'https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.1.0'
        )
      ).toBe(true);
      expect(electronMock.shell.openExternal).toHaveBeenCalledWith(
        'https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.1.0'
      );

      electronMock.shell.openExternal.mockClear();
      for (const unsafe of [
        'http://github.com/x',
        'https://evil.example.com/x',
        'https://github.com.evil.example/x',
        'javascript:alert(1)',
        'file:///C:/Windows/System32/calc.exe'
      ]) {
        expect(await h.call('update:open-release', unsafe)).toBe(false);
      }
      expect(electronMock.shell.openExternal).not.toHaveBeenCalled();
    } finally {
      h.ipcHandle.dispose();
    }
  });
});
