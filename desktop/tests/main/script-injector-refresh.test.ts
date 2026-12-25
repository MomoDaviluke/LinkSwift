import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { buildInjectionBundle } from '../../src/main/pan/script-injector';
import type { PanId } from '../../src/shared/types';

type Snapshot = {
  id: string;
  status: string;
  totalBytes?: number;
  downloadedBytes?: number;
  speedBps?: number;
  errorMessage?: string;
  finalUrl?: string;
};

type RefreshEvent = { taskId: string; panId: string; attempt: number; outcome: string; errorCode?: string };
type ProgressListener = (snapshot: Snapshot) => void;
type RefreshListener = (event: RefreshEvent) => void;
type DownloadResult = { status: number; response: null; finalUrl?: string };

const EMPTY_REFRESH_EVENT: RefreshEvent = { taskId: '', panId: '', attempt: 0, outcome: 'attempt' };

function makeHarness(opts: { panId?: string; page?: string; fsId?: unknown; auto?: boolean; initial?: Snapshot } = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), 'linkswift-injector-refresh-'));
  writeFileSync(resolve(dir, 'jquery.min.js'), 'window.jQuery = { noConflict: () => ({}) };');
  writeFileSync(resolve(dir, 'sweetalert2.min.js'), 'window.Swal = {};');
  writeFileSync(resolve(dir, 'sweetalert2.min.css'), '/* light */');
  writeFileSync(resolve(dir, 'sweetalert2-dark.min.css'), '/* dark */');
  writeFileSync(resolve(dir, 'md5.min.js'), 'window.md5 = () => "";');
  writeFileSync(
    resolve(dir, 'linkswift.user.js'),
    [
      'window.SL = {',
      `  temp: { page: ${JSON.stringify(opts.page ?? 'main')}, files: [[{ fs_id: ${JSON.stringify(opts.fsId ?? 987654321)} }]], request: {} },`,
      '  base: { download: function() { return "original"; } }',
      '};'
    ].join('\n')
  );
  const nonce = 'nonce-download-refresh';
  const bundle = buildInjectionBundle(dir, {
    nonce,
    panId: (opts.panId ?? 'baidu') as PanId,
    isSubWindow: false
  });

  const progressListeners = new Map<string, Set<ProgressListener>>();
  const refreshListeners = new Map<string, Set<RefreshListener>>();
  const unsubscribedProgress = vi.fn();
  const unsubscribedRefresh = vi.fn();
  const controlDownload = vi.fn(async (_id: string, _action: string) => true);
  const button = { textContent: '', disabled: false, onclick: null as null | ((event: Event) => void) };
  const enqueueDownload = vi.fn(async (_input: Record<string, unknown>) => opts.initial ?? { id: 'task-1', status: 'queued', totalBytes: 1024, downloadedBytes: 0 });

  const mockBridge = {
    getStoreSnapshotSync: () => ({}),
    onStoreChanged: () => () => {},
    deleteValue: () => {},
    setValue: () => {},
    setClipboard: () => {},
    openInTab: () => {},
    onTriggerMenu: () => () => {},
    registerMenu: () => {},
    onXhrEvent: () => () => {},
    xhrSend: () => {},
    xhrAbort: () => {},
    getAutoInterceptSync: () => opts.auto ?? true,
    enqueueDownload,
    controlDownload,
    notifyScriptReady: () => {},
    onTaskProgress: (taskId: string, cb: ProgressListener) => {
      let set = progressListeners.get(taskId);
      if (!set) {
        set = new Set();
        progressListeners.set(taskId, set);
      }
      set.add(cb);
      return () => {
        set!.delete(cb);
        unsubscribedProgress(taskId);
      };
    },
    onLinkRefresh: (taskId: string, cb: RefreshListener) => {
      let set = refreshListeners.get(taskId);
      if (!set) {
        set = new Set();
        refreshListeners.set(taskId, set);
      }
      set.add(cb);
      return () => {
        set!.delete(cb);
        unsubscribedRefresh(taskId);
      };
    }
  };

  const sandboxWindow: Record<string, unknown> = {
    __LINKSWIFT_BRIDGE_BOOTSTRAP__: {
      claim: (candidate: string) => (candidate === nonce ? mockBridge : null)
    }
  };
  const context = vm.createContext({
    document: { querySelector: (selector: string) => selector.includes('type="stop"') ? button : null },
    window: sandboxWindow,
    Blob,
    Uint8Array,
    ArrayBuffer,
    URLSearchParams,
    structuredClone,
    console
  });
  vm.runInContext(bundle, context);

  const download = (extra: Record<string, unknown>) =>
    (sandboxWindow.SL as { base: { download: (url: string, headers: Record<string, string>, extra: Record<string, unknown>) => Promise<DownloadResult> & { abort?: () => void } } }).base.download(
      'https://d.pcs.baidu.com/file/fresh',
      { 'User-Agent': 'pan.baidu.com' },
      extra
    );

  return {
    dir,
    enqueueDownload,
    controlDownload,
    button,
    unsubscribedProgress,
    unsubscribedRefresh,
    download,
    progress(taskId: string, snapshot: Snapshot) {
      for (const cb of [...(progressListeners.get(taskId) ?? [])]) cb(snapshot);
    },
    refresh(event: RefreshEvent) {
      for (const cb of [...(refreshListeners.get(event.taskId) ?? [])]) cb(event);
    },
    progressListenerCount(taskId: string) {
      return progressListeners.get(taskId)?.size ?? 0;
    },
    refreshListenerCount(taskId: string) {
      return refreshListeners.get(taskId)?.size ?? 0;
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  };
}

async function settleState(promise: Promise<DownloadResult>): Promise<'pending' | 'resolved' | 'rejected'> {
  let state: 'pending' | 'resolved' | 'rejected' = 'pending';
  void promise.then(
    () => {
      state = 'resolved';
    },
    () => {
      state = 'rejected';
    }
  );
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  return state;
}

describe('script-injector download bridge refresh lifecycle', () => {
  it.each([true, false])('pauses on dialog close even before enqueue resolves (%s)', async early => {
    const h = makeHarness();
    try {
      const task = h.download({ index: '0', name: 'movie.bin' });
      if (!early) await settleState(task);
      task.abort!();
      task.abort!();
      await settleState(task);
      expect(h.controlDownload).toHaveBeenCalledExactlyOnceWith('task-1', 'detach');
      expect(h.progressListenerCount('task-1')).toBe(0);
    } finally { h.cleanup(); }
  });

  it('toggles pause and resume on the same enhanced task without another enqueue', async () => {
    const h = makeHarness();
    try {
      const task = h.download({ index: '0', name: 'movie.bin' });
      await settleState(task);
      expect(h.button.textContent).toBe('暂停');
      await h.button.onclick!(new Event('click'));
      expect(h.controlDownload).toHaveBeenCalledWith('task-1', 'pause');
      h.progress('task-1', { id: 'task-1', status: 'paused', downloadedBytes: 512 });
      expect(h.button.textContent).toBe('继续');
      await h.button.onclick!(new Event('click'));
      expect(h.controlDownload).toHaveBeenCalledWith('task-1', 'resume');
      h.progress('task-1', { id: 'task-1', status: 'completed' });
      await expect(task).resolves.toMatchObject({ status: 200 });
      expect(h.enqueueDownload).toHaveBeenCalledTimes(1);
    } finally { h.cleanup(); }
  });
  it('passes sourceRef for a Baidu drive file and waits through expired until completed', async () => {
    const harness = makeHarness({ fsId: 123456789 });
    try {
      const onProgress = vi.fn();
      const pending = harness.download({ index: '0', name: 'movie.bin', size: 100, onProgress });
      expect(await settleState(pending)).toBe('pending');
      expect(harness.enqueueDownload).toHaveBeenCalledTimes(1);
      expect(harness.enqueueDownload.mock.calls[0][0]).toMatchObject({
        panId: 'baidu',
        sourceRef: { panId: 'baidu', fileId: '123456789', scope: 'drive' },
        headers: { 'User-Agent': 'pan.baidu.com' }
      });
      expect(harness.refreshListenerCount('task-1')).toBe(1);

      harness.progress('task-1', { id: 'task-1', status: 'expired', totalBytes: 100, downloadedBytes: 10 });
      expect(await settleState(pending)).toBe('pending');
      expect(onProgress).toHaveBeenCalled();
      expect(harness.unsubscribedProgress).not.toHaveBeenCalled();
      expect(harness.unsubscribedRefresh).not.toHaveBeenCalled();

      harness.refresh({ taskId: 'task-1', panId: 'baidu', attempt: 1, outcome: 'refreshed' });
      expect(await settleState(pending)).toBe('pending');
      harness.progress('task-1', { id: 'task-1', status: 'downloading', totalBytes: 100, downloadedBytes: 60, speedBps: 2048 });
      expect(await settleState(pending)).toBe('pending');
      harness.progress('task-1', { id: 'task-1', status: 'completed', totalBytes: 100, downloadedBytes: 100, finalUrl: 'https://cdn.example/final' });

      await expect(pending).resolves.toMatchObject({ status: 200, response: null, finalUrl: 'https://cdn.example/final' });
      expect(harness.unsubscribedProgress).toHaveBeenCalledWith('task-1');
      expect(harness.unsubscribedRefresh).toHaveBeenCalledWith('task-1');
      expect(harness.progressListenerCount('task-1')).toBe(0);
      expect(harness.refreshListenerCount('task-1')).toBe(0);
    } finally {
      harness.cleanup();
    }
  });

  it('rejects with a generic error when refresh is exhausted', async () => {
    const harness = makeHarness();
    try {
      const pending = harness.download({ index: '0', size: 100 });
      await settleState(pending);
      harness.progress('task-1', { id: 'task-1', status: 'expired', totalBytes: 100, downloadedBytes: 0 });
      harness.refresh({ taskId: 'task-1', panId: 'baidu', attempt: 3, outcome: 'exhausted', errorCode: 'UPSTREAM' });
      await expect(pending).rejects.toThrow('下载直链刷新失败，请重新打开网盘页面后重试');
      expect(harness.unsubscribedProgress).toHaveBeenCalledTimes(1);
      expect(harness.unsubscribedRefresh).toHaveBeenCalledTimes(1);
    } finally {
      harness.cleanup();
    }
  });

  it('rejects when a waiting task is removed and ignores later events', async () => {
    const harness = makeHarness();
    try {
      const pending = harness.download({ index: '0', size: 100 });
      await settleState(pending);
      harness.progress('task-1', { id: 'task-1', status: 'expired', totalBytes: 100, downloadedBytes: 0 });
      expect(await settleState(pending)).toBe('pending');
      harness.refresh({ taskId: 'task-1', panId: 'baidu', attempt: 0, outcome: 'aborted', errorCode: 'TASK_REMOVED' });
      await expect(pending).rejects.toThrow('下载任务已被取消或移除，请重新发起下载');
      harness.refresh({ taskId: 'task-1', panId: 'baidu', attempt: 1, outcome: 'exhausted' });
      harness.progress('task-1', { id: 'task-1', status: 'completed', totalBytes: 100, downloadedBytes: 100 });
      expect(harness.unsubscribedProgress).toHaveBeenCalledTimes(1);
      expect(harness.unsubscribedRefresh).toHaveBeenCalledTimes(1);
    } finally {
      harness.cleanup();
    }
  });

  it('extracts share scope but rejects expired immediately without waiting for refresh', async () => {
    const harness = makeHarness({ page: 'share', fsId: '555666777' });
    try {
      const pending = harness.download({ index: '0', size: 100 });
      await settleState(pending);
      expect(harness.enqueueDownload.mock.calls[0][0]).toMatchObject({
        sourceRef: { panId: 'baidu', fileId: '555666777', scope: 'share' }
      });
      expect(harness.refreshListenerCount('task-1')).toBe(0);
      harness.progress('task-1', { id: 'task-1', status: 'expired', totalBytes: 100, downloadedBytes: 0, errorMessage: 'expired link' });
      await expect(pending).rejects.toThrow('expired link');
      expect(harness.unsubscribedProgress).toHaveBeenCalledTimes(1);
    } finally {
      harness.cleanup();
    }
  });

  it('does not attach sourceRef or wait for refresh on non-Baidu pans', async () => {
    const harness = makeHarness({ panId: 'quark', page: 'main', fsId: 987654321 });
    try {
      const pending = harness.download({ index: '0', size: 100 });
      await settleState(pending);
      expect(harness.enqueueDownload.mock.calls[0][0]).not.toHaveProperty('sourceRef');
      expect(harness.refreshListenerCount('task-1')).toBe(0);
      harness.progress('task-1', { id: 'task-1', status: 'expired', totalBytes: 100, downloadedBytes: 0, errorMessage: 'quark expired' });
      await expect(pending).rejects.toThrow('quark expired');
      expect(harness.unsubscribedProgress).toHaveBeenCalledTimes(1);
    } finally {
      harness.cleanup();
    }
  });

  it('drops malformed fs_id metadata and still falls back to immediate expiry rejection', async () => {
    const harness = makeHarness({ fsId: 'not-a-number' });
    try {
      const pending = harness.download({ index: '0', size: 100 });
      await settleState(pending);
      expect(harness.enqueueDownload.mock.calls[0][0]).not.toHaveProperty('sourceRef');
      expect(harness.refreshListenerCount('task-1')).toBe(0);
      harness.progress('task-1', { id: 'task-1', status: 'expired', totalBytes: 100, downloadedBytes: 0, errorMessage: 'expired link' });
      await expect(pending).rejects.toThrow('expired link');
    } finally {
      harness.cleanup();
    }
  });
});
