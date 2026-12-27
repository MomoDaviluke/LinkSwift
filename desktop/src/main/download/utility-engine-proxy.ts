import type {
  DownloadTaskSnapshot,
  DownloadTelemetryPayload,
  EnqueueDownloadInput,
  UpdateTaskUrlInput
} from '../../shared/types';
import { DownloadManager } from './download-manager';
import type { LinkTrace } from '../pan/link-diagnostics';
import type {
  DownloadEngineInitConfig,
  DownloadManagerSettingsPatch,
  IDownloadEngine,
  LinkOutcome,
  MainToWorkerMessage,
  WorkerRpcMethod,
  WorkerToMainMessage
} from './engine-interface';

export interface UtilityProcessLike {
  readonly pid?: number;
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  off?(event: 'message' | 'exit', listener: (...args: any[]) => void): unknown;
  removeListener?(event: 'message' | 'exit', listener: (...args: any[]) => void): unknown;
  kill(): boolean;
}

export interface UtilityDownloadEngineProxyOptions extends DownloadEngineInitConfig {
  workerPath: string;
  onTelemetry?: (payload: DownloadTelemetryPayload) => void;
  forkWorker?: (workerPath: string, env: NodeJS.ProcessEnv) => UtilityProcessLike;
  createFallbackManager?: (
    config: DownloadEngineInitConfig,
    onTelemetry: (payload: DownloadTelemetryPayload) => void
  ) => IDownloadEngine;
  restartBackoffMs?: readonly number[];
  crashWindowMs?: number;
  maxRestartsInWindow?: number;
  rpcTimeoutMs?: number;
  readyTimeoutMs?: number;
  now?: () => number;
}

interface PendingRpc {
  method: WorkerRpcMethod;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

type QueuedOperation =
  | { kind: 'settings'; patch: DownloadManagerSettingsPatch }
  | { kind: 'log-link'; trace: LinkTrace; outcome: LinkOutcome }
  | {
      kind: 'rpc';
      method: WorkerRpcMethod;
      args: unknown[];
      timeoutMs: number;
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
    };

const DEFAULT_RESTART_BACKOFF_MS: readonly number[] = [300, 1000, 2500];
const DEFAULT_CRASH_WINDOW_MS = 60_000;
const DEFAULT_MAX_RESTARTS_IN_WINDOW = 3;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_READY_TIMEOUT_MS = 10_000;
const SHUTDOWN_RPC_TIMEOUT_MS = 5_000;

function cloneTaskSnapshot(task: DownloadTaskSnapshot): DownloadTaskSnapshot {
  return {
    ...task,
    headers: { ...task.headers },
    mirrorUrls: Array.isArray(task.mirrorUrls) ? [...task.mirrorUrls] : undefined,
    segments: Array.isArray(task.segments) ? task.segments.map((seg) => ({ ...seg })) : []
  };
}

function isWorkerToMainMessage(value: unknown): value is WorkerToMainMessage {
  if (!value || typeof value !== 'object') return false;
  const type = (value as { type?: unknown }).type;
  return type === 'ready' || type === 'init-error' || type === 'telemetry' || type === 'rpc-res';
}

function defaultForkWorker(workerPath: string, env: NodeJS.ProcessEnv): UtilityProcessLike {
  // Lazy require so Node/Vitest environments without Electron do not fail at import time
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const electron = require('electron') as {
    utilityProcess?: {
      fork(
        modulePath: string,
        args?: string[],
        options?: { serviceName?: string; env?: NodeJS.ProcessEnv }
      ): UtilityProcessLike;
    };
  };
  if (!electron?.utilityProcess || typeof electron.utilityProcess.fork !== 'function') {
    throw new Error('Electron utilityProcess is unavailable');
  }
  return electron.utilityProcess.fork(workerPath, [], {
    serviceName: 'LinkSwift Download Engine',
    env: {
      ...process.env,
      ...env,
      UV_THREADPOOL_SIZE: '16'
    }
  });
}

function defaultCreateFallbackManager(
  config: DownloadEngineInitConfig,
  onTelemetry: (payload: DownloadTelemetryPayload) => void
): IDownloadEngine {
  return new DownloadManager({
    ...config,
    onTelemetry
  });
}

export class UtilityDownloadEngineProxy implements IDownloadEngine {
  private readonly workerPath: string;
  private readonly onTelemetry?: (payload: DownloadTelemetryPayload) => void;
  private readonly forkWorker: (workerPath: string, env: NodeJS.ProcessEnv) => UtilityProcessLike;
  private readonly createFallbackManager: (
    config: DownloadEngineInitConfig,
    onTelemetry: (payload: DownloadTelemetryPayload) => void
  ) => IDownloadEngine;
  private readonly restartBackoffMs: readonly number[];
  private readonly crashWindowMs: number;
  private readonly maxRestartsInWindow: number;
  private readonly rpcTimeoutMs: number;
  private readonly readyTimeoutMs: number;
  private readonly now: () => number;

  private currentConfig: DownloadEngineInitConfig;
  private worker: UtilityProcessLike | null = null;
  private boundOnMessage: ((message: unknown) => void) | null = null;
  private boundOnExit: ((code: number) => void) | null = null;
  private ready = false;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  private fallbackManager: IDownloadEngine | null = null;

  private nextRpcId = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private readonly preReadyQueue: QueuedOperation[] = [];
  private readonly cachedTasks = new Map<string, DownloadTaskSnapshot>();
  private readonly crashTimestamps: number[] = [];
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: UtilityDownloadEngineProxyOptions) {
    this.workerPath = options.workerPath;
    this.onTelemetry = options.onTelemetry;
    this.forkWorker = options.forkWorker ?? defaultForkWorker;
    this.createFallbackManager = options.createFallbackManager ?? defaultCreateFallbackManager;
    this.restartBackoffMs =
      options.restartBackoffMs && options.restartBackoffMs.length > 0
        ? options.restartBackoffMs
        : DEFAULT_RESTART_BACKOFF_MS;
    this.crashWindowMs = options.crashWindowMs ?? DEFAULT_CRASH_WINDOW_MS;
    this.maxRestartsInWindow = options.maxRestartsInWindow ?? DEFAULT_MAX_RESTARTS_IN_WINDOW;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());

    this.currentConfig = {
      stateFilePath: options.stateFilePath,
      stateKey: options.stateKey,
      logDir: options.logDir,
      defaultDownloadDir: options.defaultDownloadDir,
      defaultThreads: options.defaultThreads,
      maxConcurrentTasks: options.maxConcurrentTasks,
      speedLimitBps: options.speedLimitBps,
      adaptiveConcurrency: options.adaptiveConcurrency,
      archiveByPan: options.archiveByPan
    };

    this.spawnWorker();
  }

  getWorkerPid(): number | null {
    if (this.fallbackManager !== null) return null;
    return typeof this.worker?.pid === 'number' ? this.worker.pid : null;
  }

  isUsingFallback(): boolean {
    return this.fallbackManager !== null;
  }

  async enqueue(
    input: EnqueueDownloadInput,
    source?: 'direct' | 'script' | 'browser',
    operation?: string
  ): Promise<DownloadTaskSnapshot> {
    if (this.fallbackManager) {
      return this.fallbackManager.enqueue(input, source, operation);
    }
    const result = (await this.callRpc('enqueue', [input, source, operation])) as DownloadTaskSnapshot;
    if (result && typeof result === 'object' && typeof result.id === 'string') {
      this.cachedTasks.set(result.id, cloneTaskSnapshot(result));
    }
    return result;
  }

  pause(id: string): Promise<boolean> {
    if (this.fallbackManager) {
      return this.fallbackManager.pause(id);
    }
    return this.callRpc('pause', [id]) as Promise<boolean>;
  }

  resume(id: string): Promise<boolean> {
    if (this.fallbackManager) {
      return this.fallbackManager.resume(id);
    }
    return this.callRpc('resume', [id]) as Promise<boolean>;
  }

  retry(id: string): Promise<boolean> {
    if (this.fallbackManager) {
      return this.fallbackManager.retry(id);
    }
    return this.callRpc('retry', [id]) as Promise<boolean>;
  }

  async updateUrlAndResume(input: UpdateTaskUrlInput): Promise<DownloadTaskSnapshot | null> {
    if (this.fallbackManager) {
      return this.fallbackManager.updateUrlAndResume(input);
    }
    const result = (await this.callRpc(
      'updateUrlAndResume',
      [input]
    )) as DownloadTaskSnapshot | null;
    if (result && typeof result === 'object' && typeof result.id === 'string') {
      this.cachedTasks.set(result.id, cloneTaskSnapshot(result));
    }
    return result;
  }

  cancel(id: string): Promise<boolean> {
    if (this.fallbackManager) {
      return this.fallbackManager.cancel(id);
    }
    return this.callRpc('cancel', [id]) as Promise<boolean>;
  }

  async remove(id: string, deleteFile = false): Promise<boolean> {
    if (this.fallbackManager) {
      return this.fallbackManager.remove(id, deleteFile);
    }
    const removed = (await this.callRpc('remove', [id, deleteFile])) as boolean;
    if (removed) {
      this.cachedTasks.delete(id);
    }
    return removed;
  }

  list(): DownloadTaskSnapshot[] {
    if (this.fallbackManager) {
      return this.fallbackManager.list();
    }
    return Array.from(this.cachedTasks.values(), (task) => cloneTaskSnapshot(task));
  }

  async clearCompleted(): Promise<number> {
    if (this.fallbackManager) {
      return this.fallbackManager.clearCompleted();
    }
    const removed = (await this.callRpc('clearCompleted', [])) as number;
    if (removed > 0) {
      for (const [id, task] of this.cachedTasks.entries()) {
        if (task.status === 'completed') {
          this.cachedTasks.delete(id);
        }
      }
    }
    return removed;
  }

  updateSettings(settings: DownloadManagerSettingsPatch): void {
    this.mergeSettingsIntoConfig(settings);
    if (this.fallbackManager) {
      this.fallbackManager.updateSettings(settings);
      return;
    }
    if (this.shuttingDown) return;
    if (this.ready && this.worker) {
      this.sendMessage({ type: 'settings', patch: settings });
    } else {
      this.preReadyQueue.push({ kind: 'settings', patch: { ...settings } });
    }
  }

  logLink(trace: LinkTrace, outcome: LinkOutcome): void {
    if (this.fallbackManager) {
      this.fallbackManager.logLink?.(trace, outcome);
      return;
    }
    if (this.shuttingDown) return;
    if (this.ready && this.worker) {
      this.safeSendMessage({ type: 'log-link', trace, outcome });
    } else {
      this.preReadyQueue.push({
        kind: 'log-link',
        trace: { ...trace },
        outcome: { ...outcome }
      });
    }
  }

  async pauseAll(): Promise<number> {
    if (this.fallbackManager) {
      return this.fallbackManager.pauseAll();
    }
    return (await this.callRpc('pauseAll', [])) as number;
  }

  async resumeAll(): Promise<number> {
    if (this.fallbackManager) {
      return this.fallbackManager.resumeAll();
    }
    return (await this.callRpc('resumeAll', [])) as number;
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.shutdownPromise = this.performShutdown();
    return this.shutdownPromise;
  }

  private async performShutdown(): Promise<void> {
    this.shuttingDown = true;

    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.clearReadyTimer();

    if (this.fallbackManager) {
      await this.fallbackManager.shutdown();
      return;
    }

    const activeWorker = this.worker;
    const wasReady = this.ready;

    // Reject queued pre-ready operations since we are shutting down
    this.rejectQueuedOperations(new Error('Download engine is shutting down'));

    if (activeWorker && wasReady) {
      try {
        await this.sendRpcDirect('shutdown', [], SHUTDOWN_RPC_TIMEOUT_MS);
      } catch {
        // Ignore shutdown RPC timeout/failure; proceed to terminate worker cleanly
      }
    }

    this.detachWorker();
    this.rejectPendingRpcs(new Error('Download engine is shutting down'));

    if (activeWorker) {
      try {
        activeWorker.kill();
      } catch {
        // Worker may already be exited
      }
    }
  }

  private emitTelemetry = (payload: DownloadTelemetryPayload): void => {
    this.onTelemetry?.(payload);
  };

  private mergeSettingsIntoConfig(patch: DownloadManagerSettingsPatch): void {
    if (patch.defaultDownloadDir !== undefined && patch.defaultDownloadDir.trim()) {
      this.currentConfig.defaultDownloadDir = patch.defaultDownloadDir.trim();
    }
    if (
      patch.defaultThreads !== undefined &&
      typeof patch.defaultThreads === 'number' &&
      Number.isFinite(patch.defaultThreads)
    ) {
      this.currentConfig.defaultThreads = patch.defaultThreads;
    }
    if (
      patch.maxConcurrentTasks !== undefined &&
      typeof patch.maxConcurrentTasks === 'number' &&
      Number.isFinite(patch.maxConcurrentTasks)
    ) {
      this.currentConfig.maxConcurrentTasks = patch.maxConcurrentTasks;
    }
    if (
      patch.speedLimitBps !== undefined &&
      typeof patch.speedLimitBps === 'number' &&
      Number.isFinite(patch.speedLimitBps)
    ) {
      this.currentConfig.speedLimitBps = patch.speedLimitBps;
    }
    if (typeof patch.adaptiveConcurrency === 'boolean') {
      this.currentConfig.adaptiveConcurrency = patch.adaptiveConcurrency;
    }
    if (typeof patch.archiveByPan === 'boolean') {
      this.currentConfig.archiveByPan = patch.archiveByPan;
    }
  }

  private spawnWorker(): void {
    if (this.shuttingDown || this.fallbackManager) return;

    const workerEnv: NodeJS.ProcessEnv = {
      ...process.env,
      UV_THREADPOOL_SIZE: '16'
    };

    let proc: UtilityProcessLike;
    try {
      proc = this.forkWorker(this.workerPath, workerEnv);
    } catch {
      this.activateFallback('utilityProcess fork failed');
      return;
    }

    this.worker = proc;
    this.ready = false;
    this.clearReadyTimer();

    const onMessage = (raw: unknown): void => {
      if (this.worker !== proc) return;
      this.handleWorkerMessage(proc, raw);
    };
    const onExit = (code: number): void => {
      if (this.worker !== proc) return;
      this.handleWorkerExit(code);
    };

    this.boundOnMessage = onMessage;
    this.boundOnExit = onExit;

    proc.on('message', onMessage);
    proc.on('exit', onExit);

    // Prune already-merged settings patches from preReadyQueue before sending fresh init
    for (let i = this.preReadyQueue.length - 1; i >= 0; i--) {
      if (this.preReadyQueue[i].kind === 'settings') {
        this.preReadyQueue.splice(i, 1);
      }
    }

    try {
      this.sendMessage({ type: 'init', config: { ...this.currentConfig } });
    } catch {
      this.detachWorker();
      try {
        proc.kill();
      } catch {
        // Ignore kill error on failed worker
      }
      this.activateFallback('utilityProcess init postMessage failed');
      return;
    }

    const readyTimeout = Math.max(1, this.readyTimeoutMs);
    this.readyTimer = setTimeout(() => {
      if (this.worker !== proc || this.ready || this.shuttingDown || this.fallbackManager) {
        return;
      }
      this.readyTimer = null;
      this.detachWorker();
      try {
        proc.kill();
      } catch {
        // Ignore kill error on unresponsive worker
      }
      this.handleWorkerFailure(
        `Download worker ready handshake timed out after ${readyTimeout}ms`
      );
    }, readyTimeout);
    this.readyTimer.unref?.();
  }

  private clearReadyTimer(): void {
    if (this.readyTimer !== null) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
  }

  private detachWorker(): void {
    this.clearReadyTimer();
    const proc = this.worker;
    if (proc) {
      if (this.boundOnMessage) {
        if (typeof proc.off === 'function') {
          proc.off('message', this.boundOnMessage);
        } else if (typeof proc.removeListener === 'function') {
          proc.removeListener('message', this.boundOnMessage);
        }
      }
      if (this.boundOnExit) {
        if (typeof proc.off === 'function') {
          proc.off('exit', this.boundOnExit);
        } else if (typeof proc.removeListener === 'function') {
          proc.removeListener('exit', this.boundOnExit);
        }
      }
    }
    this.worker = null;
    this.boundOnMessage = null;
    this.boundOnExit = null;
    this.ready = false;
  }

  private handleWorkerMessage(proc: UtilityProcessLike, raw: unknown): void {
    if (!isWorkerToMainMessage(raw)) return;

    if (raw.type === 'ready') {
      this.clearReadyTimer();
      this.replaceCachedTasks(raw.tasks);
      this.ready = true;
      this.flushPreReadyQueueToWorker();
      return;
    }

    if (raw.type === 'init-error') {
      const errMsg = raw.error || 'Download worker initialization failed';
      this.detachWorker();
      try {
        proc.kill();
      } catch {
        // Ignore kill error on failed worker
      }
      this.handleWorkerFailure(`Download worker init failed: ${errMsg}`);
      return;
    }

    if (raw.type === 'telemetry') {
      this.applyTelemetryToCache(raw.payload);
      this.emitTelemetry(raw.payload);
      return;
    }

    if (raw.type === 'rpc-res') {
      const pending = this.pendingRpcs.get(raw.id);
      if (!pending) return;
      this.pendingRpcs.delete(raw.id);
      clearTimeout(pending.timer);
      if (raw.ok) {
        pending.resolve(raw.result);
      } else {
        const err = new Error(raw.error || `RPC ${pending.method} failed`) as Error & {
          code?: string;
        };
        if (raw.code) {
          err.code = raw.code;
        }
        pending.reject(err);
      }
    }
  }

  private handleWorkerExit(code: number): void {
    this.detachWorker();
    this.handleWorkerFailure(`Download worker exited unexpectedly (code=${code})`);
  }

  private handleWorkerFailure(reason: string): void {
    this.rejectPendingRpcs(new Error(reason));

    if (this.shuttingDown || this.fallbackManager) {
      return;
    }

    const nowMs = this.now();
    this.crashTimestamps.push(nowMs);
    const cutoff = nowMs - this.crashWindowMs;
    while (this.crashTimestamps.length > 0 && this.crashTimestamps[0] < cutoff) {
      this.crashTimestamps.shift();
    }

    const crashesInWindow = this.crashTimestamps.length;
    if (crashesInWindow <= this.maxRestartsInWindow) {
      const backoffIdx = Math.min(crashesInWindow - 1, this.restartBackoffMs.length - 1);
      const delayMs = Math.max(0, this.restartBackoffMs[backoffIdx] ?? 300);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.shuttingDown && !this.fallbackManager) {
          this.spawnWorker();
        }
      }, delayMs);
      this.restartTimer.unref?.();
    } else {
      this.activateFallback(`worker crashed ${crashesInWindow} times within window`);
    }
  }

  private activateFallback(reason: string): void {
    if (this.fallbackManager) return;

    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.detachWorker();

    console.warn(`[DownloadEngineProxy] Falling back to in-process DownloadManager (${reason})`);
    const manager = this.createFallbackManager({ ...this.currentConfig }, this.emitTelemetry);
    this.fallbackManager = manager;
    this.replaceCachedTasks(manager.list());

    // Drain any queued operations onto the fallback manager in FIFO order
    const queued = this.preReadyQueue.splice(0, this.preReadyQueue.length);
    for (const op of queued) {
      if (op.kind === 'settings') {
        manager.updateSettings(op.patch);
      } else if (op.kind === 'log-link') {
        manager.logLink?.(op.trace, op.outcome);
      } else {
        void this.invokeOnManager(manager, op.method, op.args).then(op.resolve, op.reject);
      }
    }
  }

  private async invokeOnManager(
    manager: IDownloadEngine,
    method: WorkerRpcMethod,
    args: unknown[]
  ): Promise<unknown> {
    switch (method) {
      case 'enqueue':
        return manager.enqueue(
          args[0] as EnqueueDownloadInput,
          args[1] as 'direct' | 'script' | 'browser' | undefined,
          args[2] as string | undefined
        );
      case 'pause':
        return manager.pause(args[0] as string);
      case 'resume':
        return manager.resume(args[0] as string);
      case 'retry':
        return manager.retry(args[0] as string);
      case 'updateUrlAndResume':
        return manager.updateUrlAndResume(args[0] as UpdateTaskUrlInput);
      case 'cancel':
        return manager.cancel(args[0] as string);
      case 'remove':
        return manager.remove(args[0] as string, args[1] as boolean | undefined);
      case 'list':
        return manager.list();
      case 'clearCompleted':
        return manager.clearCompleted();
      case 'pauseAll':
        return manager.pauseAll();
      case 'resumeAll':
        return manager.resumeAll();
      case 'shutdown':
        return manager.shutdown();
    }
  }

  private callRpc(
    method: WorkerRpcMethod,
    args: unknown[],
    timeoutMs = this.rpcTimeoutMs
  ): Promise<unknown> {
    if (this.fallbackManager) {
      return this.invokeOnManager(this.fallbackManager, method, args);
    }
    if (this.shuttingDown) {
      return Promise.reject(new Error('Download engine is shutting down'));
    }
    if (this.ready && this.worker) {
      return this.sendRpcDirect(method, args, timeoutMs);
    }

    return new Promise<unknown>((resolve, reject) => {
      this.preReadyQueue.push({
        kind: 'rpc',
        method,
        args,
        timeoutMs,
        resolve,
        reject
      });
    });
  }

  private sendRpcDirect(
    method: WorkerRpcMethod,
    args: unknown[],
    timeoutMs: number
  ): Promise<unknown> {
    const proc = this.worker;
    if (!proc) {
      return Promise.reject(new Error('Download worker is not available'));
    }

    const id = this.nextRpcId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRpcs.delete(id)) {
          reject(new Error(`Download worker RPC "${method}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref?.();

      this.pendingRpcs.set(id, { method, resolve, reject, timer });
      try {
        proc.postMessage({
          type: 'rpc-req',
          id,
          method,
          args
        } satisfies MainToWorkerMessage);
      } catch (err) {
        this.pendingRpcs.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private flushPreReadyQueueToWorker(): void {
    const queued = this.preReadyQueue.splice(0, this.preReadyQueue.length);
    for (const op of queued) {
      if (op.kind === 'settings') {
        this.sendMessage({ type: 'settings', patch: op.patch });
      } else if (op.kind === 'log-link') {
        this.safeSendMessage({ type: 'log-link', trace: op.trace, outcome: op.outcome });
      } else {
        void this.sendRpcDirect(op.method, op.args, op.timeoutMs).then(op.resolve, op.reject);
      }
    }
  }

  private sendMessage(message: MainToWorkerMessage): void {
    this.worker?.postMessage(message);
  }

  private safeSendMessage(message: MainToWorkerMessage): void {
    try {
      this.worker?.postMessage(message);
    } catch {
      // Worker port may be closing or disconnected
    }
  }

  private rejectPendingRpcs(err: Error): void {
    const entries = Array.from(this.pendingRpcs.values());
    this.pendingRpcs.clear();
    for (const pending of entries) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  private rejectQueuedOperations(err: Error): void {
    const queued = this.preReadyQueue.splice(0, this.preReadyQueue.length);
    for (const op of queued) {
      if (op.kind === 'rpc') {
        op.reject(err);
      }
    }
  }

  private replaceCachedTasks(tasks: DownloadTaskSnapshot[]): void {
    this.cachedTasks.clear();
    if (!Array.isArray(tasks)) return;
    for (const task of tasks) {
      if (task && typeof task.id === 'string') {
        this.cachedTasks.set(task.id, cloneTaskSnapshot(task));
      }
    }
  }

  private applyTelemetryToCache(payload: DownloadTelemetryPayload): void {
    if (!Array.isArray(payload.tasks)) return;
    if (payload.activeOnly) {
      for (const task of payload.tasks) {
        if (task && typeof task.id === 'string') {
          this.cachedTasks.set(task.id, cloneTaskSnapshot(task));
        }
      }
      return;
    }
    this.replaceCachedTasks(payload.tasks);
  }
}
