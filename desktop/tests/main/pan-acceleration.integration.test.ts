import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DownloadManager } from '../../src/main/download/download-manager';
import type { DownloadEngineInitConfig, IDownloadEngine } from '../../src/main/download/engine-interface';
import { UtilityDownloadEngineProxy, type UtilityProcessLike } from '../../src/main/download/utility-engine-proxy';
import { attachWorkerPort } from '../../src/main/download/worker-entry';
import {
  BaiduLinkRefreshProvider,
  BaiduLinkResolver,
  invalidateStaleBaiduToken,
  type BaiduFetchResponse
} from '../../src/main/pan/baidu-link';
import {
  LinkRefreshCoordinator,
  type LinkRefreshEvent,
  type LinkRefreshProvider
} from '../../src/main/pan/link-refresh';
import type { DownloadTaskSnapshot, DownloadTelemetryPayload, UpdateTaskUrlInput } from '../../src/shared/types';

const cleanups: Array<() => Promise<void> | void> = [];

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function serveRangeData(data: Buffer, req: IncomingMessage, res: ServerResponse, chunkDelayMs = 0): void {
  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, { 'Content-Length': String(data.length), 'Accept-Ranges': 'bytes' });
    res.end(data);
    return;
  }
  const match = /^bytes=(\d+)-(\d*)$/i.exec(range);
  if (!match) {
    res.writeHead(416, { 'Content-Range': `bytes */${data.length}` });
    res.end();
    return;
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), data.length - 1) : data.length - 1;
  const slice = data.subarray(start, end + 1);
  res.writeHead(206, {
    'Content-Range': `bytes ${start}-${end}/${data.length}`,
    'Content-Length': String(slice.length),
    'Accept-Ranges': 'bytes'
  });
  if (chunkDelayMs <= 0) {
    res.end(slice);
    return;
  }
  let offset = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  res.on('close', () => {
    closed = true;
    if (timer) clearTimeout(timer);
  });
  const pump = (): void => {
    if (closed || res.destroyed || res.writableEnded) return;
    const next = Math.min(offset + 16 * 1024, slice.length);
    res.write(slice.subarray(offset, next));
    offset = next;
    if (offset >= slice.length) res.end();
    else timer = setTimeout(pump, chunkDelayMs);
  };
  pump();
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 12000,
  intervalMs = 15,
  diagnostics?: () => unknown
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const detail = diagnostics ? `: ${JSON.stringify(diagnostics())}` : '';
  throw new Error(`Timed out waiting for condition${detail}`);
}

function makeSourceRef(): { panId: 'baidu'; fileId: string; scope: 'drive' } {
  return { panId: 'baidu', fileId: '123456', scope: 'drive' };
}

function withUpdateHook(
  manager: DownloadManager,
  hook: (inner: DownloadManager, input: UpdateTaskUrlInput) => Promise<DownloadTaskSnapshot | null>
): IDownloadEngine {
  return new Proxy(manager, {
    get(target, property) {
      if (property === 'updateUrlAndResume') {
        return (input: UpdateTaskUrlInput) => hook(target, input);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  }) as IDownloadEngine;
}

async function startRig(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  options: {
    provider: LinkRefreshProvider;
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    hookUpdate?: (inner: DownloadManager, input: UpdateTaskUrlInput) => Promise<DownloadTaskSnapshot | null>;
  }
): Promise<{
  proxy: UtilityDownloadEngineProxy;
  coordinator: LinkRefreshCoordinator;
  events: LinkRefreshEvent[];
  telemetry: DownloadTelemetryPayload[];
  baseUrl: string;
  dir: string;
}> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-pan-accel-int-'));
  const telemetry: DownloadTelemetryPayload[] = [];
  const events: LinkRefreshEvent[] = [];
  let coordinator!: LinkRefreshCoordinator;
  let workerProc!: UtilityProcessLike;

  let proxy!: UtilityDownloadEngineProxy;

  const { port1, port2 } = new MessageChannel();
  const messageListeners = new Set<(message: unknown) => void>();
  const exitListeners = new Set<(code: number) => void>();
  let exited = false;
  const mockProc: UtilityProcessLike = {
    pid: 4321,
    postMessage: (message: unknown) => port1.postMessage(message),
    on: ((event: string, listener: (...args: never[]) => void) => {
      if (event === 'message') messageListeners.add(listener as (message: unknown) => void);
      if (event === 'exit') exitListeners.add(listener as (code: number) => void);
      return mockProc;
    }) as UtilityProcessLike['on'],
    kill: () => {
      if (exited) return false;
      exited = true;
      for (const listener of [...exitListeners]) listener(1);
      return true;
    }
  } as UtilityProcessLike;
  port1.on('message', (message) => {
    if (!exited) for (const listener of [...messageListeners]) listener(message);
  });
  workerProc = mockProc;
  attachWorkerPort(port2, (config: DownloadEngineInitConfig, onTelemetry) => {
    const manager = new DownloadManager({
      ...config,
      maxConcurrentTasks: 1,
      minChunkBytes: 64 * 1024,
      maxRetries: 1,
      baseRetryDelayMs: 10,
      adaptiveConcurrency: false,
      telemetryIntervalMs: 30,
      onTelemetry
    });
    return options.hookUpdate ? withUpdateHook(manager, options.hookUpdate) : manager;
  });

  proxy = new UtilityDownloadEngineProxy({
    workerPath: 'mock-worker.js',
    stateFilePath: join(dir, 'tasks.json'),
    defaultDownloadDir: dir,
    defaultThreads: 2,
    maxConcurrentTasks: 1,
    speedLimitBps: 0,
    adaptiveConcurrency: false,
    onTelemetry: (payload) => {
      telemetry.push(payload);
      coordinator.handleTelemetry(payload);
    },
    forkWorker: () => workerProc
  });

  coordinator = new LinkRefreshCoordinator({
    engine: proxy,
    providers: [options.provider],
    maxAttempts: options.maxAttempts,
    baseDelayMs: options.baseDelayMs,
    maxDelayMs: options.maxDelayMs,
    onEvent: (event) => events.push(event)
  });

  cleanups.push(async () => {
    coordinator.stop();
    await proxy.shutdown().catch(() => undefined);
    mockProc.kill?.();
    port1.close();
    port2.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  return { proxy, coordinator, events, telemetry, baseUrl, dir };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('pan acceleration through the real utility worker', () => {
  it('expires after partial progress, refreshes the link and resumes the same .part to an identical hash', async () => {
    const payload = Buffer.alloc(4 * 1024 * 1024);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31 + 7) & 0xff;
    const expectedHash = createHash('sha256').update(payload).digest('hex');
    const freshStarts: number[] = [];
    let expire = false;
    const inFlightResponses = new Set<ServerResponse>();

    let baseUrl = '';
    const provider: LinkRefreshProvider = {
      panId: 'baidu',
      canRefresh: () => true,
      refresh: vi.fn(async () => ({ url: `${baseUrl}/fresh`, headers: { 'User-Agent': 'pan.baidu.com' } }))
    };
    const rig = await startRig(
      (req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        if (pathname === '/fresh') {
          const match = /^bytes=(\d+)-/i.exec(req.headers.range ?? '');
          if (match) freshStarts.push(Number(match[1]));
          serveRangeData(payload, req, res, 0);
          return;
        }
        if (pathname === '/old') {
          if (expire) {
            // 410 is a definitive expired-link response, not a concurrency throttle.
            res.writeHead(410);
            res.end('expired');
            return;
          }
          inFlightResponses.add(res);
          res.on('close', () => inFlightResponses.delete(res));
          serveRangeData(payload, req, res, 8);
          return;
        }
        res.writeHead(404);
        res.end();
      },
      { provider, baseDelayMs: 10, maxDelayMs: 20 }
    );
    baseUrl = rig.baseUrl;
    const task = await rig.proxy.enqueue({
      url: `${baseUrl}/old`,
      filename: 'resume.bin',
      panId: 'baidu',
      sourceRef: makeSourceRef(),
      threads: 2
    });

    await waitFor(() => {
      const current = rig.proxy.list().find((item) => item.id === task.id);
      return !!current && current.downloadedBytes >= 64 * 1024 && current.downloadedBytes < current.totalBytes && current.status !== 'error';
    });
    expire = true;
    // In-flight responses already sent their 206 headers. Cut them off as a CDN would when the
    // signed link dies mid-transfer; subsequent Range requests receive the definitive 410.
    for (const response of inFlightResponses) response.destroy();
    // The local provider answers synchronously, so the expired state can be replaced by queued
    // before a polling interval elapses. Observe it through the worker's ordered telemetry.
    await waitFor(
      () => rig.proxy.list().find((item) => item.id === task.id)?.status === 'completed',
      15000,
      15,
      () => ({
        task: rig.proxy.list().find((item) => item.id === task.id),
        events: rig.events,
        freshStarts,
        telemetryTail: rig.telemetry.slice(-4)
      })
    );
    const expiredSnapshots = rig.telemetry
      .flatMap((payload) => payload.tasks)
      .filter((snapshot) => snapshot.id === task.id && snapshot.status === 'expired');
    expect(expiredSnapshots.length).toBeGreaterThan(0);
    const expired = expiredSnapshots[expiredSnapshots.length - 1];
    expect(expired.downloadedBytes).toBeGreaterThan(0);
    expect(expired.downloadedBytes).toBeLessThan(payload.length);
    const done = rig.proxy.list().find((item) => item.id === task.id)!;
    expect(done.finalUrl).toContain('/fresh');
    expect(freshStarts.some((start) => start > 0)).toBe(true);
    expect(createHash('sha256').update(readFileSync(done.targetPath)).digest('hex')).toBe(expectedHash);
    expect(rig.events.some((event) => event.outcome === 'refreshed')).toBe(true);
  });

  it('does not revive a canceled task when the refreshed link arrives later', async () => {
    const providerRefresh = deferred<{ url: string; headers?: Record<string, string> }>();
    let baseUrl = '';
    const provider: LinkRefreshProvider = {
      panId: 'baidu',
      canRefresh: () => true,
      refresh: vi.fn(() => providerRefresh.promise)
    };
    const rig = await startRig(
      (req, res) => {
        res.writeHead(403);
        res.end('expired');
      },
      { provider, baseDelayMs: 10, maxDelayMs: 20 }
    );
    baseUrl = rig.baseUrl;
    const task = await rig.proxy.enqueue({
      url: `${baseUrl}/expired`,
      filename: 'cancel.bin',
      panId: 'baidu',
      sourceRef: makeSourceRef(),
      threads: 1
    });
    await waitFor(() => rig.events.some((event) => event.outcome === 'attempt'));
    expect(await rig.proxy.cancel(task.id)).toBe(true);
    await waitFor(() => rig.proxy.list().find((item) => item.id === task.id)?.status === 'canceled');

    providerRefresh.resolve({ url: `${baseUrl}/fresh`, headers: { 'User-Agent': 'pan.baidu.com' } });
    // The worker's canceled snapshot is terminal, so the coordinator forgets the task and drops
    // the late resolver result before it can issue another updateUrlAndResume RPC.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(provider.refresh).toHaveBeenCalledTimes(1);
    expect(rig.events).toEqual([expect.objectContaining({ outcome: 'attempt', attempt: 1 })]);
    expect(rig.proxy.list().find((item) => item.id === task.id)?.status).toBe('canceled');
    expect(rig.events.some((event) => event.outcome === 'refreshed')).toBe(false);
  });

  it('bounds repeated expiry without byte progress to three refreshes and one exhausted event', async () => {
    let baseUrl = '';
    let generation = 0;
    const provider: LinkRefreshProvider = {
      panId: 'baidu',
      canRefresh: () => true,
      refresh: vi.fn(async () => ({ url: `${baseUrl}/still-expired?attempt=${++generation}` }))
    };
    const rig = await startRig(
      (req, res) => {
        res.writeHead(403);
        res.end('expired');
      },
      { provider, maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 20 }
    );
    baseUrl = rig.baseUrl;
    const task = await rig.proxy.enqueue({
      url: `${baseUrl}/expired`,
      filename: 'loop.bin',
      panId: 'baidu',
      sourceRef: makeSourceRef(),
      threads: 1
    });
    await waitFor(() => rig.events.some((event) => event.outcome === 'exhausted'), 20000);
    expect(provider.refresh).toHaveBeenCalledTimes(3);
    expect(rig.events.filter((event) => event.outcome === 'attempt').map((event) => event.attempt)).toEqual([1, 2, 3]);
    expect(rig.events.filter((event) => event.outcome === 'exhausted')).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(provider.refresh).toHaveBeenCalledTimes(3);
    expect(rig.proxy.list().find((item) => item.id === task.id)?.status).toBe('expired');
  });

  it('keeps a newer Baidu token when an in-flight refresh fails with 9019', async () => {
    const pendingFetch = deferred<BaiduFetchResponse>();
    const fetchImpl = vi.fn(async () => pendingFetch.promise);
    const tokens = new Map<string, string>([['baidu_access_token', 'old-token']]);
    const remove = vi.fn((key: string) => tokens.delete(key));
    const store = {
      get: (key: string) => tokens.get(key),
      delete: remove
    } as unknown as Parameters<typeof invalidateStaleBaiduToken>[0];
    const broadcasts: string[] = [];
    const onTokenExpired = vi.fn((expiredToken: string) => {
      if (invalidateStaleBaiduToken(store, expiredToken)) broadcasts.push('deleted');
    });
    const resolver = new BaiduLinkResolver({ fetchImpl, timeoutMs: 1000 });
    const provider = new BaiduLinkRefreshProvider(resolver, {
      getAccessToken: () => tokens.get('baidu_access_token'),
      onTokenExpired
    });
    let baseUrl = '';
    const rig = await startRig(
      (req, res) => {
        res.writeHead(403);
        res.end('expired');
      },
      { provider, maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 20 }
    );
    baseUrl = rig.baseUrl;
    const task = await rig.proxy.enqueue({
      url: `${baseUrl}/expired`,
      filename: 'token-race.bin',
      panId: 'baidu',
      sourceRef: makeSourceRef(),
      threads: 1
    });
    await waitFor(() => fetchImpl.mock.calls.length === 1);

    tokens.set('baidu_access_token', 'brand-new-token');
    pendingFetch.resolve({ ok: true, status: 200, json: async () => ({ errno: 9019 }) });
    await waitFor(() => rig.events.some((event) => event.outcome === 'exhausted'));
    expect(onTokenExpired).toHaveBeenCalledWith('old-token');
    expect(tokens.get('baidu_access_token')).toBe('brand-new-token');
    expect(remove).not.toHaveBeenCalled();
    expect(broadcasts).toEqual([]);
    expect(rig.events.at(-1)).toMatchObject({ outcome: 'exhausted', errorCode: 'TOKEN_EXPIRED' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(rig.events.filter((event) => event.outcome === 'exhausted')).toHaveLength(1);
    expect(rig.proxy.list().find((item) => item.id === task.id)?.status).toBe('expired');
  });
});
