import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTaskSnapshot, DownloadTelemetryPayload, UpdateTaskUrlInput } from '../../src/shared/types';
import {
  LinkRefreshCoordinator,
  type LinkRefreshEvent,
  type LinkRefreshProvider
} from '../../src/main/pan/link-refresh';

function makeTask(overrides: Partial<DownloadTaskSnapshot> = {}): DownloadTaskSnapshot {
  return {
    id: 'task-1',
    url: 'https://old.example/file',
    filename: 'file.bin',
    saveDir: 'C:\\Downloads',
    targetPath: 'C:\\Downloads\\file.bin',
    headers: { 'User-Agent': 'legacy-ua', Referer: 'https://pan.baidu.com/' },
    panId: 'baidu',
    sourceRef: { panId: 'baidu', fileId: '123456', scope: 'drive' },
    status: 'expired',
    totalBytes: 1000,
    downloadedBytes: 0,
    speedBps: 0,
    etaSeconds: null,
    threads: 32,
    supportsRange: true,
    segments: [],
    controlEpoch: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  };
}

function payload(tasks: DownloadTaskSnapshot[], activeOnly = false): DownloadTelemetryPayload {
  return { tasks, totalSpeedBps: 0, activeCount: 0, timestamp: 0, activeOnly };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup() {
  const refresh = vi.fn<LinkRefreshProvider['refresh']>(async () => ({
    url: 'https://new.example/file',
    headers: { 'user-agent': 'pan.baidu.com' }
  }));
  const provider: LinkRefreshProvider = {
    panId: 'baidu',
    canRefresh: () => true,
    refresh
  };
  const updateUrlAndResume = vi.fn<(input: UpdateTaskUrlInput) => Promise<DownloadTaskSnapshot | null>>(async (input) =>
    makeTask({ id: input.id, url: input.url, headers: input.headers ?? {}, status: 'queued' })
  );
  const events: LinkRefreshEvent[] = [];
  const coordinator = new LinkRefreshCoordinator({
    engine: { updateUrlAndResume },
    providers: [provider],
    onEvent: (event) => events.push(event)
  });
  return { coordinator, refresh, updateUrlAndResume, events };
}

describe('LinkRefreshCoordinator', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('refreshes with expectedStatus and case-insensitively merges headers without mutation', async () => {
    const { coordinator, refresh, updateUrlAndResume, events } = setup();
    const original = makeTask();
    coordinator.handleTelemetry(payload([original]));
    await flush();

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(updateUrlAndResume).toHaveBeenCalledWith({
      id: 'task-1',
      url: 'https://new.example/file',
      headers: { Referer: 'https://pan.baidu.com/', 'user-agent': 'pan.baidu.com' },
      expectedStatus: 'expired'
    });
    expect(original.headers).toEqual({ 'User-Agent': 'legacy-ua', Referer: 'https://pan.baidu.com/' });
    expect(events.map((event) => event.outcome)).toEqual(['attempt', 'refreshed']);
  });

  it('runs one refresh for repeated expired telemetry while the provider is pending', async () => {
    const { coordinator, refresh, updateUrlAndResume, events } = setup();
    const pending = deferred<{ url: string }>();
    refresh.mockReturnValueOnce(pending.promise);
    const original = makeTask();
    coordinator.handleTelemetry(payload([original]));
    coordinator.handleTelemetry(payload([original]));
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
    pending.resolve({ url: 'https://new.example/file' });
    await flush();
    expect(updateUrlAndResume).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.outcome === 'attempt')).toHaveLength(1);
  });

  it('backs off 2s then 4s and invokes the provider exactly three times before succeeding', async () => {
    const { coordinator, refresh, updateUrlAndResume } = setup();
    refresh
      .mockRejectedValueOnce({ code: 'UPSTREAM', retryable: true })
      .mockRejectedValueOnce({ code: 'UPSTREAM', retryable: true })
      .mockResolvedValueOnce({ url: 'https://new.example/file' });
    const original = makeTask();
    coordinator.handleTelemetry(payload([original]));
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
    coordinator.handleTelemetry(payload([original]));
    await vi.advanceTimersByTimeAsync(1999);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3999);
    expect(refresh).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(3);
    await flush();
    expect(updateUrlAndResume).toHaveBeenCalledTimes(1);
  });

  it('stops on a non-retryable error and emits exhausted once', async () => {
    const { coordinator, refresh, events } = setup();
    refresh.mockRejectedValue({ code: 'TOKEN_EXPIRED', retryable: false });
    const original = makeTask();
    coordinator.handleTelemetry(payload([original]));
    await flush();
    coordinator.handleTelemetry(payload([original]));
    await vi.advanceTimersByTimeAsync(20000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.outcome === 'exhausted')).toEqual([
      { taskId: 'task-1', panId: 'baidu', attempt: 1, outcome: 'exhausted', errorCode: 'TOKEN_EXPIRED' }
    ]);
  });

  it('bounds a success followed immediately by another expiry to three provider calls without progress', async () => {
    const { coordinator, refresh, events } = setup();
    coordinator.handleTelemetry(payload([makeTask()]));
    for (let i = 0; i < 5; i++) {
      await flush();
      coordinator.handleTelemetry(payload([makeTask({ status: 'queued' })]));
      coordinator.handleTelemetry(payload([makeTask()]));
    }
    await flush();
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(events.filter((event) => event.outcome === 'exhausted')).toHaveLength(1);
  });

  it('refills the budget only after real downloadedBytes growth', async () => {
    const { coordinator, refresh } = setup();
    refresh.mockResolvedValue({ url: 'https://new.example/file' });
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    coordinator.handleTelemetry(payload([makeTask({ status: 'queued' })]));
    coordinator.handleTelemetry(payload([makeTask({ downloadedBytes: 10 })]));
    await flush();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('cancels a backoff timer on an external retry without refilling the budget', async () => {
    const { coordinator, refresh } = setup();
    refresh.mockRejectedValue({ code: 'UPSTREAM', retryable: true });
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
    coordinator.handleTelemetry(payload([makeTask({ status: 'queued', controlEpoch: 1 })]));
    await vi.advanceTimersByTimeAsync(20000);
    expect(refresh).toHaveBeenCalledTimes(1);
    coordinator.handleTelemetry(payload([makeTask({ controlEpoch: 1 })]));
    await flush();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('treats queued telemetry plus a rejected RPC receipt as a committed update', async () => {
    const { coordinator, refresh, updateUrlAndResume, events } = setup();
    const pendingRpc = deferred<DownloadTaskSnapshot | null>();
    updateUrlAndResume
      .mockReturnValueOnce(pendingRpc.promise)
      .mockResolvedValueOnce(makeTask({ status: 'queued' }));
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    expect(updateUrlAndResume).toHaveBeenCalledTimes(1);
    coordinator.handleTelemetry(payload([makeTask({ status: 'queued' })]));
    pendingRpc.reject(new Error('rpc timeout'));
    await flush();
    await vi.advanceTimersByTimeAsync(20000);
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(updateUrlAndResume).toHaveBeenCalledTimes(1);
    expect(events.some((event) => event.outcome === 'aborted' || event.outcome === 'exhausted')).toBe(false);

    // A later genuine expiry continues with the remaining budget (the first call was consumed).
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(updateUrlAndResume).toHaveBeenCalledTimes(2);
    expect(events.filter((event) => event.outcome === 'attempt').map((event) => event.attempt)).toEqual([1, 2]);
    expect(events.filter((event) => event.outcome === 'refreshed')).toHaveLength(1);
  });

  it('drops a stale early expiry when queued telemetry arrives before a successful RPC receipt', async () => {
    const { coordinator, refresh, updateUrlAndResume, events } = setup();
    const pendingRpc = deferred<DownloadTaskSnapshot | null>();
    updateUrlAndResume.mockReturnValueOnce(pendingRpc.promise).mockResolvedValue(makeTask({ status: 'queued' }));
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    expect(updateUrlAndResume).toHaveBeenCalledTimes(1);
    coordinator.handleTelemetry(payload([makeTask()]));
    coordinator.handleTelemetry(payload([makeTask({ status: 'queued' })]));
    pendingRpc.resolve(makeTask({ status: 'queued' }));
    await flush();
    await vi.advanceTimersByTimeAsync(20000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(updateUrlAndResume).toHaveBeenCalledTimes(1);
    expect(events.map((event) => event.outcome)).toEqual(['attempt', 'refreshed']);

    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(events.filter((event) => event.outcome === 'attempt').map((event) => event.attempt)).toEqual([1, 2]);
  });

  it('drops a stale early expiry when queued telemetry arrives before a rejected RPC receipt', async () => {
    const { coordinator, refresh, updateUrlAndResume, events } = setup();
    const pendingRpc = deferred<DownloadTaskSnapshot | null>();
    updateUrlAndResume.mockReturnValueOnce(pendingRpc.promise).mockResolvedValue(makeTask({ status: 'queued' }));
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    expect(updateUrlAndResume).toHaveBeenCalledTimes(1);
    coordinator.handleTelemetry(payload([makeTask()]));
    coordinator.handleTelemetry(payload([makeTask({ status: 'queued' })]));
    pendingRpc.reject(new Error('rpc timeout'));
    await flush();
    await vi.advanceTimersByTimeAsync(20000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(updateUrlAndResume).toHaveBeenCalledTimes(1);
    expect(events.map((event) => event.outcome)).toEqual(['attempt']);

    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(events.filter((event) => event.outcome === 'attempt').map((event) => event.attempt)).toEqual([1, 2]);
  });

  it('exhausts after three consecutive RPC rejections and emits one terminal event', async () => {
    const { coordinator, refresh, updateUrlAndResume, events } = setup();
    updateUrlAndResume.mockRejectedValue(new Error('rpc timeout'));
    coordinator.handleTelemetry(payload([makeTask()]));
    for (let i = 0; i < 2; i++) {
      await flush();
      await vi.advanceTimersByTimeAsync(10000);
    }
    await flush();
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(updateUrlAndResume).toHaveBeenCalledTimes(3);
    expect(events.filter((event) => event.outcome === 'exhausted')).toHaveLength(1);
    coordinator.handleTelemetry(payload([makeTask()]));
    await vi.advanceTimersByTimeAsync(20000);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it('does not refill the budget when an RPC rejection is followed by telemetry from a committed update', async () => {
    const { coordinator, refresh, updateUrlAndResume, events } = setup();
    updateUrlAndResume.mockRejectedValue(new Error('rpc timeout'));
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    coordinator.handleTelemetry(payload([makeTask({ status: 'queued' })]));
    coordinator.handleTelemetry(payload([makeTask({ status: 'downloading' })]));
    await vi.advanceTimersByTimeAsync(20000);
    expect(refresh).toHaveBeenCalledTimes(1);
    for (let round = 0; round < 3; round++) {
      coordinator.handleTelemetry(payload([makeTask({ status: 'queued' })]));
      coordinator.handleTelemetry(payload([makeTask({ status: 'downloading' })]));
      coordinator.handleTelemetry(payload([makeTask()]));
      await flush();
      await vi.advanceTimersByTimeAsync(20000);
    }
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(events.filter((event) => event.outcome === 'exhausted')).toHaveLength(1);
  });

  it('discards an old RPC result after an external retry bumped controlEpoch', async () => {
    const { coordinator, updateUrlAndResume, events } = setup();
    const pending = deferred<DownloadTaskSnapshot | null>();
    updateUrlAndResume.mockReturnValueOnce(pending.promise);
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    coordinator.handleTelemetry(payload([makeTask({ status: 'queued', controlEpoch: 1 })]));
    pending.resolve(null);
    await flush();
    expect(events.some((event) => event.outcome === 'aborted' || event.outcome === 'exhausted')).toBe(false);
  });

  it('discards an old RPC rejection after an external retry without scheduling a timer', async () => {
    const { coordinator, updateUrlAndResume, refresh, events } = setup();
    const pending = deferred<DownloadTaskSnapshot | null>();
    updateUrlAndResume.mockReturnValueOnce(pending.promise);
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    coordinator.handleTelemetry(payload([makeTask({ status: 'queued', controlEpoch: 1 })]));
    pending.reject(new Error('late timeout'));
    await flush();
    await vi.advanceTimersByTimeAsync(20000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(events.some((event) => event.outcome === 'aborted' || event.outcome === 'exhausted')).toBe(false);
  });

  it('stores an early expiry during a pending RPC and consumes it with progress after success', async () => {
    const { coordinator, refresh, updateUrlAndResume, events } = setup();
    const pending = deferred<DownloadTaskSnapshot | null>();
    updateUrlAndResume.mockReturnValueOnce(pending.promise);
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    coordinator.handleTelemetry(payload([makeTask({ downloadedBytes: 250 })]));
    expect(refresh).toHaveBeenCalledTimes(1);
    pending.resolve(makeTask({ status: 'queued' }));
    await flush();
    expect(events.filter((event) => event.outcome === 'refreshed')).toHaveLength(2);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('reconciles an early expiry with byte progress when the RPC rejects', async () => {
    const { coordinator, refresh, updateUrlAndResume } = setup();
    const pending = deferred<DownloadTaskSnapshot | null>();
    updateUrlAndResume.mockReturnValueOnce(pending.promise);
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    coordinator.handleTelemetry(payload([makeTask({ downloadedBytes: 250 })]));
    pending.reject(new Error('rpc timeout'));
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('aborts without retrying when the conditional update returns null', async () => {
    const { coordinator, refresh, updateUrlAndResume, events } = setup();
    updateUrlAndResume.mockResolvedValueOnce(null);
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    await vi.advanceTimersByTimeAsync(20000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toMatchObject({ outcome: 'aborted', errorCode: 'UPDATE_REJECTED' });
  });

  it('clears state on an error snapshot without emitting a refresh terminal event', async () => {
    const { coordinator, refresh, events } = setup();
    refresh.mockRejectedValue({ code: 'UPSTREAM', retryable: true });
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    coordinator.handleTelemetry(payload([makeTask({ status: 'error' })]));
    await vi.advanceTimersByTimeAsync(20000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(events.some((event) => event.outcome === 'exhausted' || event.outcome === 'aborted')).toBe(false);
  });

  it('never leaks URLs, filenames or credentials through refresh events', async () => {
    const { coordinator, refresh, events } = setup();
    refresh.mockRejectedValue({
      code: 'UPSTREAM',
      retryable: true,
      message: 'https://secret.example/private?access_token=abc123 file.bin'
    });
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    await vi.advanceTimersByTimeAsync(20000);

    expect(refresh).toHaveBeenCalledTimes(3);
    expect(events.at(-1)).toMatchObject({ outcome: 'exhausted', errorCode: 'UPSTREAM' });
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('secret.example');
    expect(serialized).not.toContain('access_token');
    expect(serialized).not.toContain('abc123');
    expect(serialized).not.toContain('file.bin');
    expect(serialized).not.toContain('https://');
  });

  it('ignores late provider and telemetry results after stop()', async () => {
    const { coordinator, refresh, updateUrlAndResume, events } = setup();
    const pendingRefresh = deferred<{ url: string; headers?: Record<string, string> }>();
    refresh.mockReturnValueOnce(pendingRefresh.promise);
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
    const eventCount = events.length;

    coordinator.stop();
    pendingRefresh.resolve({ url: 'https://new.example/after-stop' });
    await flush();
    await vi.advanceTimersByTimeAsync(30000);
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();

    expect(updateUrlAndResume).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(eventCount);
  });

  it('ignores a late RPC settlement after stop()', async () => {
    const { coordinator, refresh, updateUrlAndResume, events } = setup();
    const pendingRpc = deferred<DownloadTaskSnapshot | null>();
    updateUrlAndResume.mockReturnValueOnce(pendingRpc.promise);
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    expect(updateUrlAndResume).toHaveBeenCalledTimes(1);
    const eventCount = events.length;

    coordinator.stop();
    pendingRpc.resolve(null);
    await flush();
    await vi.advanceTimersByTimeAsync(30000);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(eventCount);
  });

  it('cancels a pending retry timer on stop()', async () => {
    const { coordinator, refresh, events } = setup();
    refresh.mockRejectedValue({ code: 'UPSTREAM', retryable: true });
    coordinator.handleTelemetry(payload([makeTask()]));
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
    const eventCount = events.length;

    coordinator.stop();
    await vi.advanceTimersByTimeAsync(30000);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(eventCount);
  });
});
