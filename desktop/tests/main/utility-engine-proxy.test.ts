import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { DownloadManager } from '../../src/main/download/download-manager';
import type {
  DownloadEngineInitConfig,
  IDownloadEngine
} from '../../src/main/download/engine-interface';
import {
  UtilityDownloadEngineProxy,
  type UtilityProcessLike
} from '../../src/main/download/utility-engine-proxy';
import { attachWorkerPort } from '../../src/main/download/worker-entry';
import type { DownloadTaskSnapshot, DownloadTelemetryPayload } from '../../src/shared/types';

const activeEngines: IDownloadEngine[] = [];
const activeDisposers: Array<() => void> = [];
const activeServers: Server[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-utility-proxy-'));
  tempDirs.push(dir);
  return dir;
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<{ baseUrl: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  activeServers.push(server);
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}` };
}

function serveRangeData(
  data: Buffer,
  req: IncomingMessage,
  res: ServerResponse,
  chunkDelayMs = 0
): void {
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
    if (offset >= slice.length) {
      res.end();
    } else {
      timer = setTimeout(pump, chunkDelayMs);
    }
  };
  pump();
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 8000,
  intervalMs = 20
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

interface MockWorkerController {
  proc: UtilityProcessLike;
  crash: (code?: number) => void;
  dispose: () => void;
}

function createChannelMockWorker(options?: {
  pid?: number;
  delayInitMs?: number;
  stallRpcMethods?: Set<string>;
  createManager?: (
    config: DownloadEngineInitConfig,
    onTelemetry: (payload: DownloadTelemetryPayload) => void
  ) => IDownloadEngine;
}): MockWorkerController {
  const { port1, port2 } = new MessageChannel();
  const messageListeners = new Set<(msg: unknown) => void>();
  const exitListeners = new Set<(code: number) => void>();
  let exited = false;
  let delayTimer: ReturnType<typeof setTimeout> | null = null;

  const attached = attachWorkerPort(port2, options?.createManager);

  port1.on('message', (msg) => {
    if (exited) return;
    for (const listener of [...messageListeners]) {
      listener(msg);
    }
  });

  const emitExit = (code: number): void => {
    if (exited) return;
    exited = true;
    if (delayTimer) {
      clearTimeout(delayTimer);
      delayTimer = null;
    }
    attached.dispose();
    port1.close();
    port2.close();
    for (const listener of [...exitListeners]) {
      listener(code);
    }
  };

  const proc: UtilityProcessLike = {
    pid: options?.pid,
    postMessage(message: unknown): void {
      if (exited) return;
      const record = message as { type?: string; method?: string } | null;
      if (
        record &&
        record.type === 'rpc-req' &&
        typeof record.method === 'string' &&
        options?.stallRpcMethods?.has(record.method)
      ) {
        return;
      }
      if (record && record.type === 'init' && (options?.delayInitMs ?? 0) > 0) {
        delayTimer = setTimeout(() => {
          delayTimer = null;
          if (!exited) {
            port1.postMessage(message);
          }
        }, options!.delayInitMs);
        return;
      }
      port1.postMessage(message);
    },
    on(event: 'message' | 'exit', listener: ((arg: any) => void)): void {
      if (event === 'message') {
        messageListeners.add(listener);
      } else if (event === 'exit') {
        exitListeners.add(listener);
      }
    },
    off(event: 'message' | 'exit', listener: ((arg: any) => void)): void {
      if (event === 'message') {
        messageListeners.delete(listener);
      } else if (event === 'exit') {
        exitListeners.delete(listener);
      }
    },
    removeListener(event: 'message' | 'exit', listener: ((arg: any) => void)): void {
      if (event === 'message') {
        messageListeners.delete(listener);
      } else if (event === 'exit') {
        exitListeners.delete(listener);
      }
    },
    kill(): boolean {
      if (exited) return false;
      queueMicrotask(() => emitExit(0));
      return true;
    }
  };

  const dispose = (): void => {
    if (!exited) {
      exited = true;
      if (delayTimer) clearTimeout(delayTimer);
      attached.dispose();
      port1.close();
      port2.close();
    }
  };
  activeDisposers.push(dispose);

  return {
    proc,
    crash: (code = 1) => emitExit(code),
    dispose
  };
}

afterEach(async () => {
  while (activeEngines.length > 0) {
    const engine = activeEngines.pop()!;
    await engine.shutdown().catch(() => undefined);
  }
  while (activeDisposers.length > 0) {
    const dispose = activeDisposers.pop()!;
    dispose();
  }
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('UtilityDownloadEngineProxy', () => {
  it('routes RPC lifecycle methods through worker port and keeps synchronous list() in sync', async () => {
    const slowData = Buffer.alloc(512 * 1024, 0x41);
    const fastData = Buffer.alloc(64 * 1024, 0x42);
    let allowSlow = true;
    let expireMode = true;

    const { baseUrl } = await startServer((req, res) => {
      if (req.url === '/slow' || req.url?.startsWith('/slow?')) {
        serveRangeData(slowData, req, res, allowSlow ? 40 : 0);
        return;
      }
      if (req.url === '/fast') {
        serveRangeData(fastData, req, res, 0);
        return;
      }
      if (req.url === '/expired') {
        if (expireMode) {
          res.writeHead(403);
          res.end('expired');
          return;
        }
        serveRangeData(fastData, req, res, 0);
        return;
      }
      if (req.url === '/fresh' || req.url?.startsWith('/fresh?')) {
        serveRangeData(fastData, req, res, 0);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const dir = makeTempDir();
    const telemetryPayloads: DownloadTelemetryPayload[] = [];
    const proxy = new UtilityDownloadEngineProxy({
      workerPath: 'mock-worker.js',
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 2,
      speedLimitBps: 0,
      adaptiveConcurrency: true,
      onTelemetry: (payload) => telemetryPayloads.push(payload),
      forkWorker: () =>
        createChannelMockWorker({
          createManager: (config, onTelemetry) =>
            new DownloadManager({
              ...config,
              minChunkBytes: 64 * 1024,
              telemetryIntervalMs: 30,
              onTelemetry
            })
        }).proc
    });
    activeEngines.push(proxy);

    // 1. enqueue + pause + resume
    const slowTask = await proxy.enqueue({
      url: `${baseUrl}/slow`,
      mirrorUrls: [`${baseUrl}/slow?m=1`, 'file:///forbidden'],
      filename: 'slow.bin'
    });
    expect(slowTask.mirrorUrls).toEqual([`${baseUrl}/slow?m=1`]);
    expect(proxy.list().some((t) => t.id === slowTask.id)).toBe(true);

    await waitFor(() => {
      const snap = proxy.list().find((t) => t.id === slowTask.id);
      return Boolean(snap && snap.downloadedBytes > 0);
    });

    expect(await proxy.pause(slowTask.id)).toBe(true);
    await waitFor(() => proxy.list().find((t) => t.id === slowTask.id)?.status === 'paused');

    allowSlow = false;
    proxy.updateSettings({ defaultThreads: 4, maxConcurrentTasks: 3, adaptiveConcurrency: false });
    expect(await proxy.resume(slowTask.id)).toBe(true);
    await waitFor(() => proxy.list().find((t) => t.id === slowTask.id)?.status === 'completed');

    // 2. expired + updateUrlAndResume
    const expTask = await proxy.enqueue({ url: `${baseUrl}/expired`, filename: 'exp.bin' });
    await waitFor(() => proxy.list().find((t) => t.id === expTask.id)?.status === 'expired');

    expireMode = false;
    const updated = await proxy.updateUrlAndResume({
      id: expTask.id,
      url: `${baseUrl}/fresh`,
      mirrorUrls: [`${baseUrl}/fresh?m=2`],
      headers: { 'X-Refresh': '1' }
    });
    expect(updated).not.toBeNull();
    expect(updated?.mirrorUrls).toEqual([`${baseUrl}/fresh?m=2`]);
    await waitFor(() => proxy.list().find((t) => t.id === expTask.id)?.status === 'completed');

    // 3. remove
    const toRemove = await proxy.enqueue({ url: `${baseUrl}/fast`, filename: 'remove.bin' });
    await waitFor(() => proxy.list().find((t) => t.id === toRemove.id)?.status === 'completed');
    expect(await proxy.remove(toRemove.id, true)).toBe(true);
    expect(proxy.list().find((t) => t.id === toRemove.id)).toBeUndefined();

    // 4. clearCompleted
    const cleared = await proxy.clearCompleted();
    expect(cleared).toBe(2);
    expect(proxy.list()).toHaveLength(0);
    expect(telemetryPayloads.length).toBeGreaterThan(0);
  });

  it('queues RPC and updateSettings before async ready handshake and hydrates persisted tasks', async () => {
    const data = Buffer.alloc(32 * 1024, 0x55);
    const { baseUrl } = await startServer((req, res) => serveRangeData(data, req, res, 0));

    const dir = makeTempDir();
    const stateFile = join(dir, 'tasks.json');
    const now = Date.now();
    const historicalTask: DownloadTaskSnapshot = {
      id: 'persisted-task-1',
      url: 'http://127.0.0.1:9999/old.bin',
      mirrorUrls: ['http://127.0.0.1:9999/old-mirror.bin'],
      filename: 'old.bin',
      saveDir: dir,
      targetPath: join(dir, 'old.bin'),
      headers: {},
      status: 'completed',
      totalBytes: 1024,
      downloadedBytes: 1024,
      speedBps: 0,
      etaSeconds: 0,
      threads: 4,
      supportsRange: true,
      segments: [],
      createdAt: now,
      updatedAt: now,
      completedAt: now
    };
    writeFileSync(stateFile, JSON.stringify([historicalTask]), 'utf8');

    const proxy = new UtilityDownloadEngineProxy({
      workerPath: 'mock-worker.js',
      stateFilePath: stateFile,
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 1,
      speedLimitBps: 0,
      adaptiveConcurrency: true,
      forkWorker: () => createChannelMockWorker({ delayInitMs: 40 }).proc
    });
    activeEngines.push(proxy);

    // Issue settings update + enqueue BEFORE ready arrives
    proxy.updateSettings({ defaultThreads: 6, maxConcurrentTasks: 2 });
    const queuedPromise = proxy.enqueue({ url: `${baseUrl}/early`, filename: 'early.bin' });

    const enqueued = await queuedPromise;
    expect(enqueued.threads).toBe(6);

    await waitFor(() => proxy.list().find((t) => t.id === enqueued.id)?.status === 'completed');

    const list = proxy.list();
    expect(list.some((t) => t.id === 'persisted-task-1')).toBe(true);
    expect(list.find((t) => t.id === 'persisted-task-1')?.mirrorUrls).toEqual([
      'http://127.0.0.1:9999/old-mirror.bin'
    ]);
    expect(list.some((t) => t.id === enqueued.id)).toBe(true);
  });

  it('rejects in-flight RPC on unexpected worker crash, auto-restarts, and does not restart on shutdown', async () => {
    const data = Buffer.alloc(32 * 1024, 0x66);
    const { baseUrl } = await startServer((req, res) => serveRangeData(data, req, res, 0));

    const dir = makeTempDir();
    let forkCount = 0;
    const controllers: MockWorkerController[] = [];

    const proxy = new UtilityDownloadEngineProxy({
      workerPath: 'mock-worker.js',
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 2,
      speedLimitBps: 0,
      adaptiveConcurrency: true,
      restartBackoffMs: [20, 40, 80],
      forkWorker: () => {
        forkCount++;
        // First worker stalls pause RPC so we can simulate an in-flight crash cleanly
        const ctrl = createChannelMockWorker({
          stallRpcMethods: forkCount === 1 ? new Set(['pause']) : undefined
        });
        controllers.push(ctrl);
        return ctrl.proc;
      }
    });
    activeEngines.push(proxy);

    // Ensure first worker is ready
    const first = await proxy.enqueue({ url: `${baseUrl}/one`, filename: 'one.bin' });
    await waitFor(() => proxy.list().find((t) => t.id === first.id)?.status === 'completed');

    // Start an in-flight RPC that stalls, then crash worker 1
    const inFlightPause = proxy.pause(first.id);
    controllers[0].crash(1);

    await expect(inFlightPause).rejects.toThrow(/worker exited/i);

    // Wait for auto-restart and verify subsequent RPC succeeds on worker 2
    await waitFor(() => forkCount === 2);
    const second = await proxy.enqueue({ url: `${baseUrl}/two`, filename: 'two.bin' });
    await waitFor(() => proxy.list().find((t) => t.id === second.id)?.status === 'completed');
    expect(forkCount).toBe(2);

    // Graceful shutdown must NOT trigger another restart
    await proxy.shutdown();
    await new Promise((r) => setTimeout(r, 80));
    expect(forkCount).toBe(2);
  });

  it('falls back to in-process DownloadManager after repeated crashes exceeding maxRestartsInWindow', async () => {
    const data = Buffer.alloc(32 * 1024, 0x77);
    const { baseUrl } = await startServer((req, res) => serveRangeData(data, req, res, 0));

    const dir = makeTempDir();
    let forkCount = 0;
    let fallbackCreated = 0;
    const controllers: MockWorkerController[] = [];

    const proxy = new UtilityDownloadEngineProxy({
      workerPath: 'mock-worker.js',
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 2,
      speedLimitBps: 0,
      adaptiveConcurrency: true,
      restartBackoffMs: [10, 15, 20],
      crashWindowMs: 60_000,
      maxRestartsInWindow: 3,
      forkWorker: () => {
        forkCount++;
        const ctrl = createChannelMockWorker();
        controllers.push(ctrl);
        return ctrl.proc;
      },
      createFallbackManager: (config, onTelemetry) => {
        fallbackCreated++;
        return new DownloadManager({ ...config, onTelemetry });
      }
    });
    activeEngines.push(proxy);

    // Crash initial worker + 3 restarted workers (4 crashes total > maxRestartsInWindow=3)
    for (let i = 0; i < 4; i++) {
      await waitFor(() => controllers.length === i + 1);
      controllers[i].crash(1);
    }

    await waitFor(() => fallbackCreated === 1);
    expect(forkCount).toBe(4);

    const task = await proxy.enqueue({ url: `${baseUrl}/fallback`, filename: 'fallback.bin' });
    await waitFor(() => proxy.list().find((t) => t.id === task.id)?.status === 'completed');
    expect(proxy.list().find((t) => t.id === task.id)?.status).toBe('completed');

    await proxy.shutdown();
  });

  it('immediately falls back to in-process DownloadManager when forkWorker throws and passes UV_THREADPOOL_SIZE=16', async () => {
    const data = Buffer.alloc(32 * 1024, 0x88);
    const { baseUrl } = await startServer((req, res) => serveRangeData(data, req, res, 0));

    const dir = makeTempDir();
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    let fallbackCreated = 0;

    const proxy = new UtilityDownloadEngineProxy({
      workerPath: 'mock-worker.js',
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 2,
      speedLimitBps: 0,
      adaptiveConcurrency: true,
      forkWorker: (_workerPath, env) => {
        capturedEnv = env;
        throw new Error('utilityProcess unavailable in headless test');
      },
      createFallbackManager: (config, onTelemetry) => {
        fallbackCreated++;
        return new DownloadManager({ ...config, onTelemetry });
      }
    });
    activeEngines.push(proxy);

    expect(capturedEnv?.UV_THREADPOOL_SIZE).toBe('16');
    expect(fallbackCreated).toBe(1);

    const task = await proxy.enqueue({ url: `${baseUrl}/direct`, filename: 'direct.bin' });
    await waitFor(() => proxy.list().find((t) => t.id === task.id)?.status === 'completed');
    expect(proxy.list().find((t) => t.id === task.id)?.status).toBe('completed');

    await proxy.shutdown();
  });

  it('unwraps Electron ParentPort MessageEvent payloads ({ data, ports } and { type: "message", data, ports })', async () => {
    const dir = makeTempDir();
    const listeners = new Set<(event: unknown) => void>();
    const posted: unknown[] = [];

    const mockElectronPort = {
      on(_event: 'message', listener: (event: unknown) => void): void {
        listeners.add(listener);
      },
      off(_event: 'message', listener: (event: unknown) => void): void {
        listeners.delete(listener);
      },
      postMessage(message: unknown): void {
        posted.push(message);
      },
      start(): void {
        // noop
      }
    };

    const attached = attachWorkerPort(mockElectronPort);
    activeDisposers.push(attached.dispose);

    const emit = (payload: unknown): void => {
      for (const listener of [...listeners]) {
        listener(payload);
      }
    };

    // 1. Electron utilityProcess ParentPort style: { data, ports: [] }
    emit({
      data: {
        type: 'init',
        config: {
          stateFilePath: join(dir, 'tasks.json'),
          defaultDownloadDir: dir,
          defaultThreads: 2,
          maxConcurrentTasks: 1,
          speedLimitBps: 0,
          adaptiveConcurrency: true
        }
      },
      ports: []
    });

    expect(posted).toHaveLength(1);
    expect((posted[0] as { type: string; tasks: unknown[] }).type).toBe('ready');

    // 2. DOM-style MessageEvent: { type: 'message', data, ports: [] }
    emit({
      type: 'message',
      data: { type: 'rpc-req', id: 7, method: 'list', args: [] },
      ports: []
    });

    await waitFor(() => posted.length >= 2);
    expect(posted[1]).toEqual({ type: 'rpc-res', id: 7, ok: true, result: [] });
  });

  it('recovers from unresponsive worker via readyTimeoutMs watchdog, kills worker, and resolves queued enqueue via fallback', async () => {
    const data = Buffer.alloc(16 * 1024, 0x91);
    const { baseUrl } = await startServer((req, res) => serveRangeData(data, req, res, 0));
    const dir = makeTempDir();

    let killCount = 0;
    let forkCount = 0;
    let fallbackCreated = 0;

    const createHangingProc = (): UtilityProcessLike => ({
      postMessage(): void {
        // Intentionally never emits ready
      },
      on(): void {
        // noop
      },
      off(): void {
        // noop
      },
      kill(): boolean {
        killCount++;
        return true;
      }
    });

    const proxy = new UtilityDownloadEngineProxy({
      workerPath: 'mock-worker.js',
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 2,
      speedLimitBps: 0,
      adaptiveConcurrency: true,
      readyTimeoutMs: 40,
      restartBackoffMs: [10],
      maxRestartsInWindow: 1,
      forkWorker: () => {
        forkCount++;
        return createHangingProc();
      },
      createFallbackManager: (config, onTelemetry) => {
        fallbackCreated++;
        return new DownloadManager({ ...config, onTelemetry });
      }
    });
    activeEngines.push(proxy);

    const queuedEnqueue = proxy.enqueue({ url: `${baseUrl}/hung`, filename: 'hung.bin' });
    const task = await queuedEnqueue;
    await waitFor(() => proxy.list().find((t) => t.id === task.id)?.status === 'completed');

    expect(forkCount).toBe(2);
    expect(killCount).toBe(2);
    expect(fallbackCreated).toBe(1);
    expect(proxy.list().find((t) => t.id === task.id)?.status).toBe('completed');
  });

  it('handles worker init-error immediately via fallback and resolves queued enqueue', async () => {
    const data = Buffer.alloc(16 * 1024, 0x92);
    const { baseUrl } = await startServer((req, res) => serveRangeData(data, req, res, 0));
    const dir = makeTempDir();

    let fallbackCreated = 0;
    let initAttempts = 0;

    const proxy = new UtilityDownloadEngineProxy({
      workerPath: 'mock-worker.js',
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 2,
      speedLimitBps: 0,
      adaptiveConcurrency: true,
      restartBackoffMs: [10],
      maxRestartsInWindow: 1,
      forkWorker: () =>
        createChannelMockWorker({
          createManager: () => {
            initAttempts++;
            throw new Error('disk state store init failed');
          }
        }).proc,
      createFallbackManager: (config, onTelemetry) => {
        fallbackCreated++;
        return new DownloadManager({ ...config, onTelemetry });
      }
    });
    activeEngines.push(proxy);

    const task = await proxy.enqueue({ url: `${baseUrl}/init-err`, filename: 'init-err.bin' });
    await waitFor(() => proxy.list().find((t) => t.id === task.id)?.status === 'completed');

    expect(initAttempts).toBe(2);
    expect(fallbackCreated).toBe(1);
    expect(proxy.list().find((t) => t.id === task.id)?.status).toBe('completed');
  });

  it('cancels restart backoff on shutdown, rejects queued RPCs, and deduplicates concurrent shutdown() calls', async () => {
    const dir = makeTempDir();
    let forkCount = 0;
    const controllers: MockWorkerController[] = [];

    // 1. Shutdown during restart backoff cancels timer and rejects queued RPCs without respawning
    const proxyBackoff = new UtilityDownloadEngineProxy({
      workerPath: 'mock-worker.js',
      stateFilePath: join(dir, 'tasks-backoff.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 2,
      speedLimitBps: 0,
      adaptiveConcurrency: true,
      restartBackoffMs: [80, 160],
      forkWorker: () => {
        forkCount++;
        const ctrl = createChannelMockWorker();
        controllers.push(ctrl);
        return ctrl.proc;
      }
    });
    activeEngines.push(proxyBackoff);

    await waitFor(() => controllers.length === 1);
    controllers[0].crash(1);

    // Queue an RPC while proxy is in restart backoff window
    const queuedDuringBackoff = proxyBackoff.enqueue({
      url: 'http://127.0.0.1:9999/never.bin',
      filename: 'never.bin'
    });

    await proxyBackoff.shutdown();
    await expect(queuedDuringBackoff).rejects.toThrow(/shutting down/i);
    await new Promise((r) => setTimeout(r, 120));
    expect(forkCount).toBe(1);

    // 2. Concurrent shutdown() calls both await full completion of worker teardown
    let shutdownResolved = false;
    let releaseWorkerShutdown!: () => void;
    const workerShutdownGate = new Promise<void>((resolve) => {
      releaseWorkerShutdown = resolve;
    });

    const proxyConcurrent = new UtilityDownloadEngineProxy({
      workerPath: 'mock-worker.js',
      stateFilePath: join(dir, 'tasks-concurrent.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 2,
      speedLimitBps: 0,
      adaptiveConcurrency: true,
      forkWorker: () =>
        createChannelMockWorker({
          createManager: (config, onTelemetry) => {
            const inner = new DownloadManager({ ...config, onTelemetry });
            return {
              enqueue: (...args) => inner.enqueue(...args),
              pause: (id) => inner.pause(id),
              resume: (id) => inner.resume(id),
              retry: (id) => inner.retry(id),
              updateUrlAndResume: (input) => inner.updateUrlAndResume(input),
              cancel: (id) => inner.cancel(id),
              remove: (id, del) => inner.remove(id, del),
              list: () => inner.list(),
              clearCompleted: () => inner.clearCompleted(),
              updateSettings: (patch) => inner.updateSettings(patch),
              pauseAll: () => inner.pauseAll(),
              resumeAll: () => inner.resumeAll(),
              shutdown: async () => {
                await workerShutdownGate;
                await inner.shutdown();
                shutdownResolved = true;
              }
            };
          }
        }).proc
    });
    activeEngines.push(proxyConcurrent);

    // Ensure worker is ready before calling concurrent shutdowns
    await proxyConcurrent.pauseAll();

    let caller1Done = false;
    let caller2Done = false;
    const p1 = proxyConcurrent.shutdown().then(() => {
      caller1Done = true;
    });
    const p2 = proxyConcurrent.shutdown().then(() => {
      caller2Done = true;
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(caller1Done).toBe(false);
    expect(caller2Done).toBe(false);

    releaseWorkerShutdown();
    await Promise.all([p1, p2]);
    expect(shutdownResolved).toBe(true);
    expect(caller1Done).toBe(true);
    expect(caller2Done).toBe(true);
  });

  it('preserves existing completed and paused tasks in list() when activeOnly telemetry arrives', async () => {
    const dir = makeTempDir();
    const now = Date.now();
    const completedTask: DownloadTaskSnapshot = {
      id: 'task-completed',
      url: 'http://127.0.0.1:9999/done.bin',
      filename: 'done.bin',
      saveDir: dir,
      targetPath: join(dir, 'done.bin'),
      headers: {},
      status: 'completed',
      totalBytes: 1000,
      downloadedBytes: 1000,
      speedBps: 0,
      etaSeconds: 0,
      threads: 2,
      supportsRange: true,
      segments: [],
      createdAt: now,
      updatedAt: now,
      completedAt: now
    };
    const pausedTask: DownloadTaskSnapshot = {
      id: 'task-paused',
      url: 'http://127.0.0.1:9999/paused.bin',
      filename: 'paused.bin',
      saveDir: dir,
      targetPath: join(dir, 'paused.bin'),
      headers: {},
      status: 'paused',
      totalBytes: 2000,
      downloadedBytes: 500,
      speedBps: 0,
      etaSeconds: null,
      threads: 2,
      supportsRange: true,
      segments: [],
      createdAt: now,
      updatedAt: now
    };
    const activeTask: DownloadTaskSnapshot = {
      id: 'task-active',
      url: 'http://127.0.0.1:9999/active.bin',
      filename: 'active.bin',
      saveDir: dir,
      targetPath: join(dir, 'active.bin'),
      headers: {},
      status: 'downloading',
      totalBytes: 4000,
      downloadedBytes: 100,
      speedBps: 1000,
      etaSeconds: 4,
      threads: 2,
      supportsRange: true,
      segments: [],
      createdAt: now,
      updatedAt: now
    };

    const messageListeners = new Set<(msg: unknown) => void>();
    const proc: UtilityProcessLike = {
      postMessage(msg: unknown): void {
        const record = msg as { type?: string } | null;
        if (record?.type === 'init') {
          queueMicrotask(() => {
            for (const listener of [...messageListeners]) {
              listener({ type: 'ready', tasks: [completedTask, pausedTask, activeTask] });
            }
          });
        }
      },
      on(event: 'message' | 'exit', listener: (arg: any) => void): void {
        if (event === 'message') messageListeners.add(listener);
      },
      off(event: 'message' | 'exit', listener: (arg: any) => void): void {
        if (event === 'message') messageListeners.delete(listener);
      },
      kill(): boolean {
        return true;
      }
    };

    const receivedTelemetry: DownloadTelemetryPayload[] = [];
    const proxy = new UtilityDownloadEngineProxy({
      workerPath: 'mock-worker.js',
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 2,
      speedLimitBps: 0,
      adaptiveConcurrency: true,
      onTelemetry: (payload) => receivedTelemetry.push(payload),
      forkWorker: () => proc
    });
    activeEngines.push(proxy);

    await waitFor(() => proxy.list().length === 3);

    // Emit activeOnly telemetry updating only task-active
    const updatedActive: DownloadTaskSnapshot = {
      ...activeTask,
      downloadedBytes: 2500,
      speedBps: 5000,
      etaSeconds: 1
    };
    for (const listener of [...messageListeners]) {
      listener({
        type: 'telemetry',
        payload: {
          activeOnly: true,
          tasks: [updatedActive],
          totalSpeedBps: 5000,
          activeCount: 1,
          timestamp: Date.now()
        }
      });
    }

    const list = proxy.list();
    expect(list).toHaveLength(3);
    expect(list.find((t) => t.id === 'task-completed')?.status).toBe('completed');
    expect(list.find((t) => t.id === 'task-paused')?.status).toBe('paused');
    expect(list.find((t) => t.id === 'task-active')?.downloadedBytes).toBe(2500);
    expect(receivedTelemetry).toHaveLength(1);
  });

  it('rejects unauthorized RPC methods with METHOD_NOT_ALLOWED and preserves updated settings across restart and fallback', async () => {
    const dir = makeTempDir();

    // 1. Unauthorized RPC methods ('constructor', '__proto__') return METHOD_NOT_ALLOWED
    const { port1, port2 } = new MessageChannel();
    const attached = attachWorkerPort(port2);
    activeDisposers.push(() => {
      attached.dispose();
      port1.close();
      port2.close();
    });

    const replies: Array<{ type: string; id?: number; ok?: boolean; code?: string }> = [];
    port1.on('message', (msg) => {
      replies.push(msg as { type: string; id?: number; ok?: boolean; code?: string });
    });

    port1.postMessage({
      type: 'init',
      config: {
        stateFilePath: join(dir, 'sec.json'),
        defaultDownloadDir: dir,
        defaultThreads: 2,
        maxConcurrentTasks: 1,
        speedLimitBps: 0,
        adaptiveConcurrency: true
      }
    });
    await waitFor(() => replies.some((r) => r.type === 'ready'));

    port1.postMessage({ type: 'rpc-req', id: 101, method: 'constructor', args: [] });
    port1.postMessage({ type: 'rpc-req', id: 102, method: '__proto__', args: [] });

    await waitFor(() => replies.filter((r) => r.type === 'rpc-res').length === 2);
    expect(replies.find((r) => r.id === 101)).toMatchObject({
      type: 'rpc-res',
      id: 101,
      ok: false,
      code: 'METHOD_NOT_ALLOWED'
    });
    expect(replies.find((r) => r.id === 102)).toMatchObject({
      type: 'rpc-res',
      id: 102,
      ok: false,
      code: 'METHOD_NOT_ALLOWED'
    });

    // 2. updateSettings is preserved into restarted worker init config and fallback manager config
    const seenWorkerInitConfigs: DownloadEngineInitConfig[] = [];
    let seenFallbackConfig: DownloadEngineInitConfig | null = null;
    const controllers: MockWorkerController[] = [];

    const proxy = new UtilityDownloadEngineProxy({
      workerPath: 'mock-worker.js',
      stateFilePath: join(dir, 'settings-carry.json'),
      stateKey: Buffer.alloc(32, 6).toString('base64'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 2,
      speedLimitBps: 0,
      adaptiveConcurrency: true,
      restartBackoffMs: [10],
      maxRestartsInWindow: 1,
      forkWorker: () => {
        const ctrl = createChannelMockWorker({
          createManager: (config, onTelemetry) => {
            seenWorkerInitConfigs.push({ ...config });
            return new DownloadManager({ ...config, onTelemetry });
          }
        });
        controllers.push(ctrl);
        return ctrl.proc;
      },
      createFallbackManager: (config, onTelemetry) => {
        seenFallbackConfig = { ...config };
        return new DownloadManager({ ...config, onTelemetry });
      }
    });
    activeEngines.push(proxy);

    await waitFor(() => seenWorkerInitConfigs.length === 1);
    proxy.updateSettings({ defaultThreads: 6, adaptiveConcurrency: false });

    // Crash worker 1 -> worker 2 should boot with updated init config
    controllers[0].crash(1);
    await waitFor(() => seenWorkerInitConfigs.length === 2);
    expect(seenWorkerInitConfigs[1]).toMatchObject({
      stateKey: Buffer.alloc(32, 6).toString('base64'),
      defaultThreads: 6,
      adaptiveConcurrency: false
    });

    // Crash worker 2 -> exceeds maxRestartsInWindow=1 -> fallback manager gets updated config
    controllers[1].crash(1);
    await waitFor(() => seenFallbackConfig !== null);
    expect(seenFallbackConfig).toMatchObject({
      stateKey: Buffer.alloc(32, 6).toString('base64'),
      defaultThreads: 6,
      adaptiveConcurrency: false
    });
  });

  it('queues pre-ready logLink calls and forwards them to worker IPC or fallback manager', async () => {
    const dir = makeTempDir();
    const logDir = join(dir, 'logs');
    const preReadyTrace = {
      operation: '11111111-1111-4111-8111-111111111111',
      page: 'home' as const,
      phase: 'preflight' as const
    };
    const postReadyTrace = {
      operation: '22222222-2222-4222-8222-222222222222',
      page: 'share' as const,
      phase: 'link' as const
    };
    const okOutcome = {
      result: 'ok' as const,
      mode: 'session' as const,
      http: 200,
      code: 0 as const,
      elapsedMs: 42
    };
    const errOutcome = {
      result: 'login_required' as const,
      mode: 'explicit' as const,
      http: 200,
      code: 31001 as const,
      elapsedMs: 17
    };

    // 1. Worker path: pre-ready logLink is queued (not dropped) and delivered once ready,
    // and post-ready logLink is forwarded immediately to the worker DownloadManager's DownloadLog.
    let workerCreated = false;
    const workerProxy = new UtilityDownloadEngineProxy({
      workerPath: 'mock-worker.js',
      stateFilePath: join(dir, 'log-worker.json'),
      logDir,
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 1,
      speedLimitBps: 0,
      adaptiveConcurrency: true,
      forkWorker: () =>
        createChannelMockWorker({
          pid: 42424,
          delayInitMs: 60,
          createManager: (config, onTelemetry) => {
            workerCreated = true;
            return new DownloadManager({ ...config, onTelemetry });
          }
        }).proc
    });
    activeEngines.push(workerProxy);

    expect(workerProxy.isUsingFallback()).toBe(false);
    expect(workerProxy.getWorkerPid()).toBe(42424);

    // Call logLink BEFORE worker is ready
    workerProxy.logLink(preReadyTrace, okOutcome);
    await waitFor(() => workerCreated);
    // Ensure worker finished handshake and processed queued messages before post-ready call
    await workerProxy.pauseAll();
    workerProxy.logLink(postReadyTrace, errOutcome);

    // Shutdown flushes worker's DownloadLog to disk
    await workerProxy.shutdown();

    const logText = readFileSync(join(logDir, 'download.jsonl'), 'utf8');
    const lines = logText
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const resolveLines = lines.filter((entry) => entry.event === 'resolve');
    expect(resolveLines).toHaveLength(2);
    expect(resolveLines[0]).toMatchObject({
      event: 'resolve',
      pan: 'quark',
      operation: preReadyTrace.operation,
      page: 'home',
      phase: 'preflight',
      result: 'ok',
      mode: 'session',
      http: 200,
      code: 0,
      elapsedMs: 42
    });
    expect(resolveLines[1]).toMatchObject({
      event: 'resolve',
      pan: 'quark',
      operation: postReadyTrace.operation,
      page: 'share',
      phase: 'link',
      result: 'login_required',
      mode: 'explicit',
      http: 200,
      code: 31001,
      elapsedMs: 17
    });

    // 2. Fallback path: pre-ready queued logLink drains to fallback manager, and post-fallback forwards directly.
    const fallbackLogged: Array<{ trace: typeof preReadyTrace; outcome: typeof okOutcome }> = [];
    const controllers: MockWorkerController[] = [];
    let fallbackActivated = false;

    const fallbackProxy = new UtilityDownloadEngineProxy({
      workerPath: 'mock-worker.js',
      stateFilePath: join(dir, 'log-fallback.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 1,
      speedLimitBps: 0,
      adaptiveConcurrency: true,
      restartBackoffMs: [10],
      maxRestartsInWindow: 0,
      forkWorker: () => {
        const ctrl = createChannelMockWorker({ pid: 51515, delayInitMs: 200 });
        controllers.push(ctrl);
        return ctrl.proc;
      },
      createFallbackManager: (config, onTelemetry) => {
        fallbackActivated = true;
        const inner = new DownloadManager({ ...config, onTelemetry });
        return {
          enqueue: inner.enqueue.bind(inner),
          pause: inner.pause.bind(inner),
          resume: inner.resume.bind(inner),
          retry: inner.retry.bind(inner),
          updateUrlAndResume: inner.updateUrlAndResume.bind(inner),
          cancel: inner.cancel.bind(inner),
          remove: inner.remove.bind(inner),
          list: inner.list.bind(inner),
          clearCompleted: inner.clearCompleted.bind(inner),
          updateSettings: inner.updateSettings.bind(inner),
          logLink: (trace, outcome) => {
            fallbackLogged.push({
              trace: trace as typeof preReadyTrace,
              outcome: outcome as typeof okOutcome
            });
          },
          pauseAll: inner.pauseAll.bind(inner),
          resumeAll: inner.resumeAll.bind(inner),
          shutdown: inner.shutdown.bind(inner)
        };
      }
    });
    activeEngines.push(fallbackProxy);

    expect(fallbackProxy.isUsingFallback()).toBe(false);
    expect(fallbackProxy.getWorkerPid()).toBe(51515);

    // Queue logLink while worker is still pre-ready, then crash worker -> triggers immediate fallback
    fallbackProxy.logLink(preReadyTrace, okOutcome);
    controllers[0].crash(1);

    await waitFor(() => fallbackActivated);
    expect(fallbackProxy.isUsingFallback()).toBe(true);
    expect(fallbackProxy.getWorkerPid()).toBeNull();

    // Post-fallback logLink goes straight to fallback manager
    fallbackProxy.logLink(postReadyTrace, errOutcome);

    expect(fallbackLogged).toHaveLength(2);
    expect(fallbackLogged[0]).toEqual({ trace: preReadyTrace, outcome: okOutcome });
    expect(fallbackLogged[1]).toEqual({ trace: postReadyTrace, outcome: errOutcome });
  });

  it('forwards pauseAll, resumeAll, and archiveByPan settings across worker RPC and restart/fallback', async () => {
    const data = Buffer.alloc(256 * 1024, 0x5a);
    let slow = true;
    const { baseUrl } = await startServer((req, res) =>
      serveRangeData(data, req, res, slow ? 30 : 0)
    );
    const dir = makeTempDir();
    const seenInitConfigs: DownloadEngineInitConfig[] = [];
    const controllers: MockWorkerController[] = [];

    const proxy = new UtilityDownloadEngineProxy({
      workerPath: 'mock-worker.js',
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 1,
      speedLimitBps: 0,
      adaptiveConcurrency: true,
      archiveByPan: false,
      restartBackoffMs: [10],
      maxRestartsInWindow: 2,
      forkWorker: () => {
        const ctrl = createChannelMockWorker({
          createManager: (config, onTelemetry) => {
            seenInitConfigs.push({ ...config });
            return new DownloadManager({
              ...config,
              minChunkBytes: 64 * 1024,
              telemetryIntervalMs: 30,
              onTelemetry
            });
          }
        });
        controllers.push(ctrl);
        return ctrl.proc;
      }
    });
    activeEngines.push(proxy);

    proxy.updateSettings({ archiveByPan: true });
    const t1 = await proxy.enqueue({
      url: `${baseUrl}/a`,
      filename: 'a.bin',
      panId: 'quark'
    });
    const t2 = await proxy.enqueue({
      url: `${baseUrl}/b`,
      filename: 'b.bin'
    });
    expect(t1.saveDir).toBe(join(dir, '夸克网盘'));
    expect(t2.saveDir).toBe(join(dir, '直链下载'));

    await waitFor(() => {
      const s1 = proxy.list().find((t) => t.id === t1.id)?.status;
      return s1 === 'probing' || s1 === 'downloading';
    });

    const pausedCount = await proxy.pauseAll();
    expect(pausedCount).toBe(2);
    await waitFor(() => proxy.list().every((t) => t.status === 'paused'));

    // Crash worker -> restarted worker preserves archiveByPan: true in init config
    controllers[0].crash(1);
    await waitFor(() => seenInitConfigs.length === 2);
    expect(seenInitConfigs[1].archiveByPan).toBe(true);

    slow = false;
    const resumedCount = await proxy.resumeAll();
    expect(resumedCount).toBe(2);
    await waitFor(() => proxy.list().every((t) => t.status === 'completed'));
  });
});
