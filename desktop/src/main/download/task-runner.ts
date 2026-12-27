import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, rename, stat, unlink, type FileHandle } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  clamp,
  MAX_DOWNLOAD_THREADS,
  resolveUniqueName,
  sanitizeFilename
} from '../../shared/format';
import type { DownloadTaskSnapshot, SegmentProgress } from '../../shared/types';
import { scrubUrlSecrets } from '../clipboard-watcher';
import { AtomicJsonWriter, readJsonSafe } from '../store/atomic-json';
import {
  DEFAULT_MIN_CHUNK_BYTES,
  DEFAULT_MIN_SPLIT_REMAINING,
  planSegments,
  stealSegment
} from './chunk-scheduler';
import {
  createAbortError,
  destroyHttpStream,
  DownloadHttpError,
  filterHeadersForOrigin,
  isAbortError,
  openHttpStream,
  parseRetryAfterMs,
  probeUrl,
  validateHttpUrl,
  type ProbeResult
} from './probe';
import {
  AdaptiveConcurrencyController,
  type AdaptiveConcurrencyOptions
} from './adaptive-concurrency';
import { EndpointPool, type EndpointCandidate, type EndpointPoolOptions } from './endpoint-pool';
import { TransferLog, type DownloadLog } from './download-log';
import type { TokenBucketRateLimiter } from './rate-limiter';

export interface TaskRunnerOptions {
  minChunkBytes?: number;
  minSplitRemaining?: number;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  maxRedirects?: number;
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
  metaFlushIntervalMs?: number;
  preferSuggestedFilename?: boolean;
  enableSlowStreamRecycle?: boolean;
  slowStreamGraceMs?: number;
  adaptiveConcurrency?: boolean;
  endpointPoolOptions?: Partial<EndpointPoolOptions>;
  adaptiveOptions?: Partial<AdaptiveConcurrencyOptions>;
  preallocateFile?: (fh: FileHandle, totalBytes: number) => Promise<void>;
  log?: DownloadLog;
  rateLimiter?: TokenBucketRateLimiter;
  onSnapshot?: (snapshot: DownloadTaskSnapshot) => void;
}

function resumeIdentity(task: DownloadTaskSnapshot): string {
  return createHash('sha256').update(JSON.stringify([task.url, task.finalUrl])).digest('hex');
}

interface TaskMetaFile {
  resumeIdentity?: string;
  version: 1;
  id: string;
  url: string;
  finalUrl?: string;
  filename: string;
  totalBytes: number;
  supportsRange: boolean;
  etag?: string;
  lastModified?: string;
  threads: number;
  segments: SegmentProgress[];
  updatedAt: number;
}

const DEFAULT_MAX_RETRIES = 6;
const RETRY_PROGRESS_BYTES = 64 * 1024;
const DEFAULT_BASE_RETRY_DELAY_MS = 300;
const DEFAULT_META_FLUSH_INTERVAL_MS = 2500;
const PROGRESS_EMIT_INTERVAL_MS = 40;
const SPEED_SAMPLE_INTERVAL_MS = 250;
const SPEED_STALL_DECAY_MS = 2000;
const SPEED_NOISE_FLOOR_BPS = 128;
const EMA_ALPHA = 0.3;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const NON_RETRYABLE_FS_CODES = new Set(['ENOSPC', 'EROFS', 'EISDIR', 'ENAMETOOLONG', 'EDQUOT']);
const PREALLOC_SPACE_ERROR_CODES = new Set(['ENOSPC', 'EDQUOT']);
const PREALLOC_DEGRADE_CODES = new Set(['EOPNOTSUPP', 'EINVAL', 'EPERM']);
const PREALLOC_MIN_BYTES = 4 * 1024 * 1024;
const MAX_RENAME_RETRIES = 8;
const WRITE_COALESCE_BYTES = 1024 * 1024; // 1 MiB batched vectored writes
const WRITE_COALESCE_MAX_AGE_MS = 2000; // Flush slow streams at least every ~2s
const MAX_WRITEV_BUFFERS = 128; // Safely below POSIX IOV_MAX (1024)
const MAX_TASK_BUFFER_BYTES = 128 * 1024 * 1024; // Hard cap across all segments
const MIN_SEGMENT_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_SEGMENT_BUFFER_BYTES = 8 * 1024 * 1024;
const WRITE_LATENCY_RING_SIZE = 64;
const HEALTHY_STREAM_WINDOW_MS = 3000;
const CONSECUTIVE_NO_ACTIVE_403_THRESHOLD = 3;
const RESET_STORM_WINDOW_MS = 5000;
const RESET_STORM_THRESHOLD = 3;
const RESET_STORM_CODES = new Set(['ECONNRESET', 'ETIMEDOUT']);
const KEEP_ALIVE_END_GRACE_MS = 150;
const DEFAULT_SLOW_STREAM_GRACE_MS = 4000;
const SLOW_STREAM_STALL_MS = 8000;
const SLOW_STREAM_MEDIAN_FLOOR_BPS = 256 * 1024;
const SLOW_STREAM_ABSOLUTE_CAP_BPS = 512 * 1024;
const SLOW_STREAM_RATIO = 0.15;
const SLOW_STREAM_MIN_REMAINING_BYTES = 256 * 1024;
const MAX_SLOW_RECYCLES_PER_SEGMENT = 3;
const STREAM_SPEED_ALPHA = 0.35;

class SlowStreamRecycleError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'SlowStreamRecycleError';
  }
}

class ConcurrentLimitThrottleError extends Error {
  readonly statusCode: number;
  readonly retryAfterMs?: number;

  constructor(statusCode: number, retryAfterMs?: number) {
    super(`HTTP ${statusCode}: concurrent connection limit`);
    this.name = 'ConcurrentLimitThrottleError';
    this.statusCode = statusCode;
    this.retryAfterMs = retryAfterMs;
  }
}

class Provisional403Error extends Error {
  readonly statusCode = 403;
  readonly retryAfterMs?: number;
  readonly hasHealthyAlternatives: boolean;

  constructor(retryAfterMs?: number, hasHealthyAlternatives = false) {
    super('HTTP 403: provisional rejection');
    this.name = 'Provisional403Error';
    this.retryAfterMs = retryAfterMs;
    this.hasHealthyAlternatives = hasHealthyAlternatives;
  }
}

class PreallocSpaceError extends Error {
  readonly code: string;

  constructor(code: string) {
    super('磁盘空间不足，无法预分配目标文件');
    this.name = 'PreallocSpaceError';
    this.code = code;
  }
}

function normalizeUrlString(rawUrl: string): string {
  try {
    return new URL(rawUrl).toString();
  } catch {
    return rawUrl;
  }
}

interface ActiveStreamMonitor {
  readonly key: number;
  readonly segmentIndex?: number;
  readonly startedAt: number;
  lastActivityAt: number;
  lastByteAt: number;
  lastSampleTime: number;
  lastSampleBytes: number;
  ewmaBps: number;
  hasSpeedSample: boolean;
  getBytes: () => number;
  getRemaining: () => number;
  canRecycle: () => boolean;
  isPaused: () => boolean;
  maybeFlushAged?: () => void;
  triggerIdleTimeout: () => void;
  triggerSlowRecycle: (reason: string) => void;
}

// In-process directory mutex to guarantee atomic unique target naming + rename when
// two tasks with identical filenames finish simultaneously.
const dirFinalizationLocks = new Map<string, Promise<void>>();

async function withDirLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(dir).toLowerCase();
  const prev = dirFinalizationLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((r) => {
    release = r;
  });
  const chained = prev.then(() => current);
  dirFinalizationLocks.set(key, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (dirFinalizationLocks.get(key) === chained) {
      dirFinalizationLocks.delete(key);
    }
  }
}

export function getTaskPartPath(saveDir: string, filename: string, taskId: string): string {
  const safe = sanitizeFilename(filename || 'download');
  return join(saveDir, `${safe}.lswift-${taskId}.part`);
}

export function getTaskMetaPath(saveDir: string, filename: string, taskId: string): string {
  const safe = sanitizeFilename(filename || 'download');
  return join(saveDir, `${safe}.lswift-${taskId}.meta.json`);
}

function cloneSnapshot(snapshot: DownloadTaskSnapshot): DownloadTaskSnapshot {
  return {
    ...snapshot,
    headers: { ...snapshot.headers },
    mirrorUrls: snapshot.mirrorUrls ? [...snapshot.mirrorUrls] : undefined,
    segments: snapshot.segments.map((seg) => ({ ...seg }))
  };
}

function sleepInterruptible(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(createAbortError(signal.reason));
      return;
    }
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(createAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  for (let attempt = 0; attempt <= MAX_RENAME_RETRIES; attempt++) {
    try {
      await rename(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt === MAX_RENAME_RETRIES) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 25 * 2 ** attempt));
    }
  }
}

async function writeFullBuffer(fh: FileHandle, buf: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await fh.write(buf, offset, buf.length - offset, position + offset);
    if (bytesWritten <= 0) {
      throw new Error('File write made no progress');
    }
    offset += bytesWritten;
  }
}

export async function writeFullBuffers(
  fh: FileHandle,
  buffers: Buffer[],
  position: number
): Promise<void> {
  const nonEmpty = buffers.filter((b) => b.length > 0);
  if (nonEmpty.length === 0) return;
  if (nonEmpty.length === 1) {
    await writeFullBuffer(fh, nonEmpty[0], position);
    return;
  }

  let pos = position;
  let idx = 0;
  let firstOffset = 0;

  while (idx < nonEmpty.length) {
    const batchEnd = Math.min(nonEmpty.length, idx + MAX_WRITEV_BUFFERS);
    const views: Buffer[] =
      firstOffset === 0
        ? nonEmpty.slice(idx, batchEnd)
        : [nonEmpty[idx].subarray(firstOffset), ...nonEmpty.slice(idx + 1, batchEnd)];
    const { bytesWritten } = await fh.writev(views, pos);
    if (bytesWritten <= 0) {
      throw new Error('File writev made no progress');
    }
    pos += bytesWritten;
    let remaining = bytesWritten;
    while (remaining > 0 && idx < batchEnd) {
      const avail = nonEmpty[idx].length - firstOffset;
      if (remaining >= avail) {
        remaining -= avail;
        idx++;
        firstOffset = 0;
      } else {
        firstOffset += remaining;
        remaining = 0;
      }
    }
  }
}

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function isRetryableError(err: unknown): boolean {
  if (isAbortError(err)) return false;
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  if (typeof code === 'string' && NON_RETRYABLE_FS_CODES.has(code)) {
    return false;
  }
  if (err instanceof DownloadHttpError) {
    if (err.code === 'LINK_EXPIRED' || err.statusCode === 403 || err.statusCode === 410) {
      return false;
    }
    return err.statusCode === 429 || err.statusCode >= 500;
  }
  return true;
}

function validateSavedSegments(segments: SegmentProgress[], totalBytes: number): boolean {
  if (!Array.isArray(segments) || segments.length === 0 || totalBytes <= 0) {
    return false;
  }
  const sorted = [...segments].sort((a, b) => a.start - b.start);
  if (sorted[0].start !== 0 || sorted[sorted.length - 1].end !== totalBytes - 1) {
    return false;
  }
  for (let i = 0; i < sorted.length; i++) {
    const seg = sorted[i];
    if (
      !Number.isSafeInteger(seg.start) ||
      !Number.isSafeInteger(seg.end) ||
      !Number.isSafeInteger(seg.downloaded) ||
      seg.start < 0 ||
      seg.end < seg.start
    ) {
      return false;
    }
    const size = seg.end - seg.start + 1;
    if (seg.downloaded < 0 || seg.downloaded > size) {
      return false;
    }
    if (i > 0 && sorted[i - 1].end + 1 !== seg.start) {
      return false;
    }
  }
  return true;
}

export class TaskRunner {
  private snapshot: DownloadTaskSnapshot;
  private readonly minChunkBytes: number;
  private readonly minSplitRemaining: number;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly maxRedirects: number;
  private readonly probeTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly metaFlushIntervalMs: number;
  private readonly preferSuggestedFilename: boolean;
  private readonly enableSlowStreamRecycle: boolean;
  private readonly slowStreamGraceMs: number;
  private readonly adaptiveConcurrency: boolean;
  private readonly endpointPoolOptions?: Partial<EndpointPoolOptions>;
  private readonly adaptiveOptions?: Partial<AdaptiveConcurrencyOptions>;
  private readonly preallocateFile: (fh: FileHandle, totalBytes: number) => Promise<void>;
  private readonly log?: TransferLog;
  private readonly rateLimiter?: TokenBucketRateLimiter;
  private readonly onSnapshot?: (snapshot: DownloadTaskSnapshot) => void;

  private controller: AdaptiveConcurrencyController;
  private endpointPool: EndpointPool;
  private partPath: string;
  private metaPath: string;
  private metaWriter: AtomicJsonWriter;

  private etag?: string;
  private lastModified?: string;

  // Confirmed on-disk byte counts per segment index (distinct from synchronously reserved seg.downloaded)
  private readonly persistedDownloaded = new Map<number, number>();
  private readonly segmentSpeeds = new Map<number, number>();
  private readonly segmentRecycles = new Map<number, number>();
  private readonly activeStreams = new Map<number, ActiveStreamMonitor>();
  private readonly workWaiters = new Set<() => void>();
  private readonly activeWorkerPromises = new Set<Promise<void>>();
  private activeWorkerCount = 0;
  private activeDownloadSignal: AbortSignal | null = null;
  private streamMonitorSeq = 0;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  private readonly writeLatencies = new Float64Array(WRITE_LATENCY_RING_SIZE);
  private writeLatencyCount = 0;
  private writeLatencyCursor = 0;
  private consecutiveNoActive403 = 0;
  private readonly failedProbeUrls = new Set<string>();
  private readonly resetStormTimestamps: number[] = [];

  private intent: 'run' | 'pause' | 'cancel' = 'run';
  private deletePartOnCancel = true;
  private runAbortController: AbortController | null = null;
  private runPromise: Promise<DownloadTaskSnapshot> | null = null;
  private fh: FileHandle | null = null;
  private readonly inFlightWrites = new Set<Promise<void>>();
  private fatalError: unknown = null;

  private lastMetaFlushMs = 0;
  private lastProgressEmitMs = 0;
  private speedTimer: ReturnType<typeof setInterval> | null = null;
  private lastSpeedSampleBytes = 0;
  private lastSpeedSampleTime = 0;
  private lastProgressAtMs = 0;
  private downloadStartedAtMs = 0;
  private lastStealScaleAtMs = 0;

  constructor(initialSnapshot: DownloadTaskSnapshot, options: TaskRunnerOptions = {}) {
    this.snapshot = cloneSnapshot(initialSnapshot);
    this.snapshot.filename = sanitizeFilename(this.snapshot.filename || 'download');
    this.snapshot.threads = clamp(
      Math.floor(this.snapshot.threads || 1),
      1,
      MAX_DOWNLOAD_THREADS
    );
    this.snapshot.targetPath = join(this.snapshot.saveDir, this.snapshot.filename);

    this.minChunkBytes = Math.max(1, Math.floor(options.minChunkBytes ?? DEFAULT_MIN_CHUNK_BYTES));
    this.minSplitRemaining = Math.max(
      2,
      Math.floor(options.minSplitRemaining ?? DEFAULT_MIN_SPLIT_REMAINING)
    );
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES));
    this.baseRetryDelayMs = Math.max(0, options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS);
    this.maxRedirects = Math.max(0, Math.floor(options.maxRedirects ?? 8));
    this.probeTimeoutMs = Math.max(20, options.probeTimeoutMs ?? 20_000);
    this.requestTimeoutMs = Math.max(20, options.requestTimeoutMs ?? 30_000);
    this.metaFlushIntervalMs = Math.max(
      50,
      options.metaFlushIntervalMs ?? DEFAULT_META_FLUSH_INTERVAL_MS
    );
    this.preferSuggestedFilename = options.preferSuggestedFilename ?? false;
    this.enableSlowStreamRecycle = options.enableSlowStreamRecycle ?? true;
    this.slowStreamGraceMs = Math.max(
      200,
      Math.floor(options.slowStreamGraceMs ?? DEFAULT_SLOW_STREAM_GRACE_MS)
    );
    this.adaptiveConcurrency = options.adaptiveConcurrency ?? true;
    this.endpointPoolOptions = options.endpointPoolOptions;
    this.adaptiveOptions = options.adaptiveOptions;
    this.preallocateFile = options.preallocateFile ?? ((fh, totalBytes) => fh.truncate(totalBytes));
    this.rateLimiter = options.rateLimiter;
    this.controller = this.createConcurrencyController();
    this.endpointPool = this.createEndpointPool(this.snapshot.url, this.snapshot.mirrorUrls);
    if (options.log) {
      this.log = new TransferLog(options.log, this.snapshot);
      this.log.setMetricsProvider(() => ({
        targetThreads: this.controller.getTargetThreads(),
        endpoints: this.endpointPool.getEndpointCount(),
        throttleCount: this.controller.getThrottleCount(),
        writeP95Ms: this.getWriteP95Ms()
      }));
    }
    this.onSnapshot = options.onSnapshot;

    this.partPath = getTaskPartPath(this.snapshot.saveDir, this.snapshot.filename, this.snapshot.id);
    this.metaPath = getTaskMetaPath(this.snapshot.saveDir, this.snapshot.filename, this.snapshot.id);
    this.metaWriter = new AtomicJsonWriter(this.metaPath);

    for (const seg of this.snapshot.segments) {
      this.persistedDownloaded.set(seg.index, seg.downloaded);
    }
  }

  private createConcurrencyController(): AdaptiveConcurrencyController {
    return new AdaptiveConcurrencyController({
      ...this.adaptiveOptions,
      enabled: this.adaptiveOptions?.enabled ?? this.adaptiveConcurrency,
      maxThreads: this.snapshot.threads
    });
  }

  private createEndpointPool(primaryUrl: string, mirrorUrls?: string[]): EndpointPool {
    return new EndpointPool({
      ...this.endpointPoolOptions,
      primaryUrl,
      mirrorUrls
    });
  }

  getWriteP95Ms(): number {
    if (this.writeLatencyCount === 0) return 0;
    const sampleCount = Math.min(this.writeLatencyCount, WRITE_LATENCY_RING_SIZE);
    const sorted = Array.from(this.writeLatencies.subarray(0, sampleCount)).sort((a, b) => a - b);
    const p95Index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
    return Math.round(sorted[p95Index] * 100) / 100;
  }

  private recordWriteLatency(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    this.writeLatencies[this.writeLatencyCursor] = durationMs;
    this.writeLatencyCursor = (this.writeLatencyCursor + 1) % WRITE_LATENCY_RING_SIZE;
    if (this.writeLatencyCount < WRITE_LATENCY_RING_SIZE) {
      this.writeLatencyCount += 1;
    }
  }

  private async writeBuffersMeasured(
    fh: FileHandle,
    buffers: Buffer[],
    position: number
  ): Promise<void> {
    const start = performance.now();
    await writeFullBuffers(fh, buffers, position);
    this.recordWriteLatency(performance.now() - start);
  }

  private hasHealthyActiveStream(now: number, excludeStreamId?: number): boolean {
    for (const [id, monitor] of this.activeStreams) {
      if (id === excludeStreamId) continue;
      if (monitor.lastByteAt > 0 && now - monitor.lastByteAt <= HEALTHY_STREAM_WINDOW_MS) {
        return true;
      }
    }
    return false;
  }

  private applyBackoff(error?: DownloadHttpError | ConcurrentLimitThrottleError): void {
    const previousTarget = this.controller.getTargetThreads();
    const targetThreads = this.controller.onSignal(error
      ? { type: 'throttle', retryAfterMs: error.retryAfterMs }
      : { type: 'reset_storm' });
    if (targetThreads !== previousTarget) {
      this.log?.record('concurrency', {
        reason: error ? 'throttle' : 'reset_storm', http: error?.statusCode, previousTarget, targetThreads
      });
    }
  }

  private recordResetStormError(err: unknown): void {
    const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
    if (typeof code !== 'string' || !RESET_STORM_CODES.has(code)) {
      return;
    }
    this.log?.networkError(code);
    const now = Date.now();
    this.resetStormTimestamps.push(now);
    const cutoff = now - RESET_STORM_WINDOW_MS;
    while (this.resetStormTimestamps.length > 0 && this.resetStormTimestamps[0] < cutoff) {
      this.resetStormTimestamps.shift();
    }
    if (this.resetStormTimestamps.length >= RESET_STORM_THRESHOLD) {
      this.applyBackoff();
      this.resetStormTimestamps.length = 0;
    }
  }

  getSnapshot(): DownloadTaskSnapshot {
    const snapshot = cloneSnapshot(this.snapshot);
    snapshot.activeTargetThreads = this.controller.getTargetThreads();
    snapshot.throttleCount = this.controller.getThrottleCount();
    snapshot.endpointCount = this.endpointPool.getEndpointCount();
    this.log?.annotate(snapshot);
    return snapshot;
  }

  updateUrl(
    newUrl: string,
    newHeaders?: Record<string, string>,
    newMirrorUrls?: string[]
  ): void {
    validateHttpUrl(newUrl);
    this.snapshot.url = newUrl;
    this.snapshot.finalUrl = undefined;
    if (newHeaders !== undefined) {
      this.snapshot.headers = { ...newHeaders };
    }
    if (newMirrorUrls !== undefined) {
      this.snapshot.mirrorUrls = [...newMirrorUrls];
    }
    this.controller = this.createConcurrencyController();
    this.endpointPool = this.createEndpointPool(this.snapshot.url, this.snapshot.mirrorUrls);
    this.failedProbeUrls.clear();
    this.consecutiveNoActive403 = 0;
    this.resetStormTimestamps.length = 0;
    this.snapshot.errorMessage = undefined;
    this.snapshot.updatedAt = Date.now();
    this.emitSnapshot(true);
  }

  start(): Promise<DownloadTaskSnapshot> {
    if (this.runPromise) {
      return this.runPromise;
    }

    this.intent = 'run';
    this.fatalError = null;
    this.runAbortController = new AbortController();

    this.runPromise = this.execute(this.runAbortController.signal).finally(() => {
      this.stopSpeedSampler();
      this.stopWatchdog();
      this.wakeWorkers();
      this.runAbortController = null;
      this.runPromise = null;
    });

    return this.runPromise;
  }

  async pause(): Promise<DownloadTaskSnapshot> {
    if (
      this.snapshot.status === 'completed' ||
      this.snapshot.status === 'canceled' ||
      this.snapshot.status === 'paused'
    ) {
      return this.getSnapshot();
    }

    this.intent = 'pause';
    this.runAbortController?.abort();

    if (this.runPromise) {
      await this.runPromise.catch(() => undefined);
    } else {
      await this.waitAndCloseFileHandle(true);
      this.normalizeActiveSegmentsToPending();
      await this.persistMetaNow().catch(() => undefined);
      this.snapshot.status = 'paused';
      this.snapshot.speedBps = 0;
      this.snapshot.etaSeconds = null;
      this.snapshot.updatedAt = Date.now();
      this.emitSnapshot(true);
    }

    return this.getSnapshot();
  }

  async cancel(deletePart = true): Promise<DownloadTaskSnapshot> {
    if (this.isCompleted()) {
      return this.getSnapshot();
    }

    this.intent = 'cancel';
    this.deletePartOnCancel = deletePart;
    this.stopSpeedSampler();
    this.runAbortController?.abort();

    if (this.runPromise) {
      await this.runPromise.catch(() => undefined);
    } else {
      await this.waitAndCloseFileHandle(false);
    }

    // Never overwrite a task that finished completing while cancel was racing with finalization
    if (this.isCompleted()) {
      return this.getSnapshot();
    }

    await this.metaWriter.flush().catch(() => undefined);
    if (deletePart) {
      await unlink(this.partPath).catch(() => undefined);
      await unlink(this.metaPath).catch(() => undefined);
    }

    this.snapshot.status = 'canceled';
    this.snapshot.speedBps = 0;
    this.snapshot.etaSeconds = null;
    this.snapshot.updatedAt = Date.now();
    this.emitSnapshot(true);
    return this.getSnapshot();
  }

  private async execute(signal: AbortSignal): Promise<DownloadTaskSnapshot> {
    try {
      await mkdir(this.snapshot.saveDir, { recursive: true });
      this.failedProbeUrls.clear();

      const resumeState = await this.loadValidResumeState();
      let openingExistingPart = false;

      if (resumeState && this.snapshot.finalUrl && resumeState.resumeIdentity === resumeIdentity(this.snapshot)) {
        // Same URL + valid .meta.json & .part -> resume directly without redundant probe
        this.applyResumeState(resumeState, this.snapshot.finalUrl);
        openingExistingPart = true;
      } else {
        this.snapshot.status = 'probing';
        this.snapshot.errorMessage = undefined;
        this.snapshot.updatedAt = Date.now();
        this.emitSnapshot(true);

        const probe = await this.probeWithRetry(signal);
        this.log?.record('probe', { http: probe.statusCode });
        this.etag = probe.etag;
        this.lastModified = probe.lastModified;

        if (
          resumeState &&
          probe.supportsRange &&
          probe.totalBytes > 0 &&
          probe.totalBytes === resumeState.totalBytes
        ) {
          // URL was refreshed (e.g. after 403 expiration) and matches existing partial file
          this.applyResumeState(resumeState, probe.finalUrl);
          openingExistingPart = true;
        } else {
          // Fresh download
          if (this.preferSuggestedFilename && probe.suggestedFilename) {
            this.updateSafeFilename(probe.suggestedFilename);
          }
          this.snapshot.finalUrl = probe.finalUrl;
          this.snapshot.totalBytes = probe.totalBytes;
          this.snapshot.supportsRange = probe.supportsRange;
          this.resetSegmentsForFreshDownload();
          openingExistingPart = false;
        }
      }

      if (this.intent !== 'run' || signal.aborted) {
        return await this.handleInterrupted(false);
      }

      // 0-byte empty file fast path
      if (this.snapshot.totalBytes === 0) {
        this.snapshot.status = 'downloading';
        this.snapshot.downloadedBytes = 0;
        this.snapshot.segments = [];
        this.persistedDownloaded.clear();
        this.snapshot.updatedAt = Date.now();
        this.emitSnapshot(true);

        this.fh = await open(this.partPath, 'w+');
        return await this.finalizeCompleted();
      }

      // Refresh endpoint pool DNS & register redirected finalUrl
      await this.endpointPool.refresh().catch(() => undefined);
      if (this.snapshot.finalUrl && this.snapshot.finalUrl !== this.snapshot.url) {
        this.endpointPool.addDynamicUrl(this.snapshot.finalUrl);
        await this.endpointPool.refresh().catch(() => undefined);
      }
      this.penalizeFailedProbeEndpoints();

      // Open .part file ('r+' for resume with ENOENT fallback to fresh 'w+')
      let isFreshPartFile = false;
      if (openingExistingPart) {
        try {
          const existingStats = await stat(this.partPath);
          this.fh = await open(this.partPath, 'r+');
          const hasRestoredProgress =
            this.snapshot.downloadedBytes > 0 ||
            this.snapshot.segments.some((seg) => seg.downloaded > 0);
          isFreshPartFile = existingStats.size === 0 && !hasRestoredProgress;
        } catch (openErr) {
          const code = (openErr as NodeJS.ErrnoException | null)?.code;
          if (code !== 'ENOENT') {
            throw openErr;
          }
          // .part vanished during probe -> reset progress and start fresh
          this.resetSegmentsForFreshDownload();
          this.fh = await open(this.partPath, 'w+');
          isFreshPartFile = true;
        }
      } else {
        this.fh = await open(this.partPath, 'w+');
        isFreshPartFile = true;
      }

      if (isFreshPartFile && this.snapshot.totalBytes >= PREALLOC_MIN_BYTES && this.fh) {
        await this.tryPreallocatePartFile(this.fh, this.snapshot.totalBytes);
      }

      this.consecutiveNoActive403 = 0;
      this.resetStormTimestamps.length = 0;
      this.snapshot.status = 'downloading';
      this.snapshot.errorMessage = undefined;
      this.snapshot.updatedAt = Date.now();
      this.startSpeedSampler();
      this.startWatchdog();
      this.emitSnapshot(true);
      await this.persistMetaNow();

      if (this.snapshot.supportsRange && this.snapshot.totalBytes > 0) {
        await this.runMultiSegmentDownload(signal);
      } else {
        await this.runSingleStreamDownload(signal);
      }

      if (this.fatalError) {
        throw this.fatalError;
      }

      if (this.intent !== 'run' || signal.aborted) {
        return await this.handleInterrupted(true);
      }

      return await this.finalizeCompleted();
    } catch (err) {
      if (this.snapshot.status === 'completed') {
        return this.getSnapshot();
      }

      if (this.intent === 'pause' || this.intent === 'cancel') {
        return await this.handleInterrupted(true);
      }

      this.stopSpeedSampler();
      await this.waitAndCloseFileHandle(true);
      this.normalizeActiveSegmentsToPending();

      if (err instanceof DownloadHttpError && err.code === 'LINK_EXPIRED') {
        await this.persistMetaNow().catch(() => undefined);
        this.snapshot.status = 'expired';
        this.snapshot.errorMessage = err.message;
        this.snapshot.speedBps = 0;
        this.snapshot.etaSeconds = null;
        this.snapshot.updatedAt = Date.now();
        this.emitSnapshot(true, err);
        return this.getSnapshot();
      }

      if (err instanceof PreallocSpaceError) {
        await this.metaWriter.flush().catch(() => undefined);
        await unlink(this.metaPath).catch(() => undefined);
      } else {
        await this.persistMetaNow().catch(() => undefined);
      }
      this.snapshot.status = 'error';
      this.snapshot.errorMessage = err instanceof Error ? err.message : String(err);
      this.snapshot.speedBps = 0;
      this.snapshot.etaSeconds = null;
      this.snapshot.updatedAt = Date.now();
      this.emitSnapshot(true, err);
      return this.getSnapshot();
    }
  }

  private async handleInterrupted(hasOpenedPart: boolean): Promise<DownloadTaskSnapshot> {
    this.stopSpeedSampler();
    this.stopWatchdog();
    this.wakeWorkers();
    if (this.snapshot.status === 'completed') {
      return this.getSnapshot();
    }

    if (this.intent === 'cancel') {
      await this.waitAndCloseFileHandle(false);
      await this.metaWriter.flush().catch(() => undefined);
      if (this.deletePartOnCancel) {
        await unlink(this.partPath).catch(() => undefined);
        await unlink(this.metaPath).catch(() => undefined);
      }
      this.snapshot.status = 'canceled';
      this.snapshot.speedBps = 0;
      this.snapshot.etaSeconds = null;
      this.snapshot.updatedAt = Date.now();
      this.emitSnapshot(true);
      return this.getSnapshot();
    }

    // Pause path: wait for all in-flight writes, datasync, close fh, persist confirmed metadata
    await this.waitAndCloseFileHandle(true);
    this.normalizeActiveSegmentsToPending();
    if (hasOpenedPart || this.snapshot.segments.length > 0) {
      await this.persistMetaNow().catch(() => undefined);
    }
    this.snapshot.status = 'paused';
    this.snapshot.speedBps = 0;
    this.snapshot.etaSeconds = null;
    this.snapshot.updatedAt = Date.now();
    this.emitSnapshot(true);
    return this.getSnapshot();
  }

  private penalizeFailedProbeEndpoints(): void {
    if (this.failedProbeUrls.size === 0) return;
    const total = this.endpointPool.getEndpointCount();
    if (total <= 1) return;

    const inspected = new Set<string>();
    const matchedIds: string[] = [];
    for (let i = 0; i < total; i++) {
      const candidate = this.endpointPool.acquire(inspected);
      this.endpointPool.release(candidate.id);
      if (inspected.has(candidate.id)) {
        break;
      }
      inspected.add(candidate.id);
      if (this.failedProbeUrls.has(candidate.url)) {
        matchedIds.push(candidate.id);
      }
    }

    if (matchedIds.length > 0 && matchedIds.length < inspected.size) {
      for (const id of matchedIds) {
        this.endpointPool.reportFailure(id, 60_000);
      }
    }
  }

  private async tryPreallocatePartFile(fh: FileHandle, totalBytes: number): Promise<void> {
    try {
      await this.preallocateFile(fh, totalBytes);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
      if (typeof code === 'string' && PREALLOC_SPACE_ERROR_CODES.has(code)) {
        const handle = this.fh;
        this.fh = null;
        await handle?.close().catch(() => undefined);
        await unlink(this.partPath).catch(() => undefined);
        await unlink(this.metaPath).catch(() => undefined);
        throw new PreallocSpaceError(code);
      }
      if (typeof code === 'string' && PREALLOC_DEGRADE_CODES.has(code)) {
        console.warn(`文件预分配已降级 (${code})，继续正常写入`);
        return;
      }
      throw err;
    }
  }

  private async finalizeCompleted(): Promise<DownloadTaskSnapshot> {
    this.stopSpeedSampler();
    this.stopWatchdog();
    this.wakeWorkers();
    this.snapshot.status = 'merging';
    this.snapshot.updatedAt = Date.now();
    this.emitSnapshot(true);

    // Strictly await every in-flight write, datasync, and ALWAYS close handle even if datasync fails
    await Promise.all([...this.inFlightWrites]);
    if (this.fh) {
      const handle = this.fh;
      this.fh = null;
      try {
        await handle.datasync();
      } finally {
        await handle.close();
      }
    }

    const partStats = await stat(this.partPath);
    if (this.snapshot.totalBytes >= 0 && partStats.size !== this.snapshot.totalBytes) {
      throw new Error(
        `File integrity check failed: expected ${this.snapshot.totalBytes} bytes, got ${partStats.size}`
      );
    }

    if (this.snapshot.totalBytes < 0) {
      this.snapshot.totalBytes = partStats.size;
    }
    this.snapshot.downloadedBytes = partStats.size;

    const finalFilename = await withDirLock(this.snapshot.saveDir, async () => {
      const uniqueName = resolveUniqueName(this.snapshot.filename, (candidate) =>
        existsSync(join(this.snapshot.saveDir, candidate))
      );
      const finalPath = join(this.snapshot.saveDir, uniqueName);
      await renameWithRetry(this.partPath, finalPath);
      return uniqueName;
    });

    await this.metaWriter.flush().catch(() => undefined);
    await unlink(this.metaPath).catch(() => undefined);

    const now = Date.now();
    this.snapshot.filename = finalFilename;
    this.snapshot.targetPath = join(this.snapshot.saveDir, finalFilename);
    this.snapshot.status = 'completed';
    this.snapshot.speedBps = 0;
    this.snapshot.etaSeconds = 0;
    this.snapshot.completedAt = now;
    this.snapshot.updatedAt = now;
    this.snapshot.errorMessage = undefined;
    this.emitSnapshot(true);
    return this.getSnapshot();
  }

  private async probeWithRetry(signal: AbortSignal): Promise<ProbeResult> {
    const candidateUrls: string[] = [this.snapshot.url];
    if (this.snapshot.mirrorUrls) {
      for (const mirror of this.snapshot.mirrorUrls) {
        if (typeof mirror === 'string' && mirror && !candidateUrls.includes(mirror)) {
          candidateUrls.push(mirror);
        }
      }
    }

    let lastError: unknown;
    let lastRetryableError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (signal.aborted || this.intent !== 'run') {
        throw createAbortError(signal.reason);
      }

      let sawRetryableError = false;
      let retryAfterMs: number | undefined;

      for (let urlIdx = 0; urlIdx < candidateUrls.length; urlIdx++) {
        if (signal.aborted || this.intent !== 'run') {
          throw createAbortError(signal.reason);
        }
        const targetUrl = candidateUrls[urlIdx];
        const normalizedTargetUrl = normalizeUrlString(targetUrl);
        const scopedHeaders =
          urlIdx === 0
            ? this.snapshot.headers
            : filterHeadersForOrigin(this.snapshot.headers, this.snapshot.url, targetUrl);
        try {
          const result = await probeUrl(targetUrl, scopedHeaders, {
            signal,
            maxRedirects: this.maxRedirects,
            timeoutMs: this.probeTimeoutMs
          });
          this.failedProbeUrls.delete(normalizedTargetUrl);
          if (result.finalUrl && result.finalUrl !== this.snapshot.url) {
            this.endpointPool.addDynamicUrl(result.finalUrl);
          }
          return result;
        } catch (err) {
          lastError = err;
          this.failedProbeUrls.add(normalizedTargetUrl);
          if (signal.aborted || this.intent !== 'run') {
            throw err;
          }
          const retryable = isRetryableError(err);
          if (retryable) {
            sawRetryableError = true;
            lastRetryableError = err;
            if (err instanceof DownloadHttpError && err.retryAfterMs !== undefined) {
              retryAfterMs =
                retryAfterMs === undefined
                  ? err.retryAfterMs
                  : Math.min(retryAfterMs, err.retryAfterMs);
            }
            continue;
          }
          // Non-retryable error (e.g. 403/410): continue trying remaining mirrors or retryable primary backoff
          if (urlIdx < candidateUrls.length - 1 || sawRetryableError) {
            continue;
          }
          throw err;
        }
      }

      if (!sawRetryableError || attempt === this.maxRetries) {
        throw lastRetryableError ?? lastError;
      }
      const backoffDelay = this.baseRetryDelayMs * 2 ** attempt;
      const delay = retryAfterMs !== undefined ? Math.max(backoffDelay, retryAfterMs) : backoffDelay;
      this.log?.record('retry', {
        phase: 'probe',
        attempt: attempt + 1,
        delayMs: delay,
        error: lastRetryableError ?? lastError
      });
      await sleepInterruptible(delay, signal);
    }
    throw lastRetryableError ?? lastError;
  }

  private splitPendingSegmentsBeforeLaunch(targetWorkers: number): void {
    const minSplitSize = Math.max(2, this.minChunkBytes * 2);
    while (true) {
      let pendingCount = 0;
      let best: SegmentProgress | null = null;
      let bestRemaining = 0;

      for (const seg of this.snapshot.segments) {
        if (seg.state !== 'pending') continue;
        pendingCount++;
        const remaining = seg.end - (seg.start + seg.downloaded) + 1;
        if (remaining >= minSplitSize && remaining > bestRemaining) {
          best = seg;
          bestRemaining = remaining;
        }
      }

      if (pendingCount >= targetWorkers || !best) {
        return;
      }

      const currentPos = best.start + best.downloaded;
      const splitOffset = currentPos + Math.floor(bestRemaining / 2);
      if (splitOffset <= currentPos || splitOffset > best.end) {
        return;
      }

      const newSeg: SegmentProgress = {
        index: this.snapshot.segments.length,
        start: splitOffset,
        end: best.end,
        downloaded: 0,
        state: 'pending'
      };
      best.end = splitOffset - 1;
      this.snapshot.segments.push(newSeg);
      this.persistedDownloaded.set(newSeg.index, 0);
    }
  }

  private hasPendingOrStealableWork(): boolean {
    if (this.snapshot.segments.some((s) => s.state === 'pending')) {
      return true;
    }
    return this.snapshot.segments.some((s) => {
      if (s.state !== 'active') return false;
      const remaining = s.end - (s.start + s.downloaded) + 1;
      return remaining >= this.minSplitRemaining * 2;
    });
  }

  private ensureWorkers(signal: AbortSignal, maxNewWorkers?: number): void {
    if (this.intent !== 'run' || signal.aborted || this.fatalError) {
      return;
    }
    const targetThreads = Math.max(1, this.controller.getTargetThreads());
    const deficit = targetThreads - this.activeWorkerCount;
    if (deficit <= 0) {
      return;
    }
    const spawnCount = maxNewWorkers !== undefined ? Math.min(deficit, maxNewWorkers) : deficit;
    for (let i = 0; i < spawnCount; i++) {
      const staggerDelayMs = this.controller.getStaggerDelayMs(i);
      this.activeWorkerCount += 1;
      let slotReleased = false;
      const releaseSlot = (): void => {
        if (slotReleased) return;
        slotReleased = true;
        this.activeWorkerCount = Math.max(0, this.activeWorkerCount - 1);
      };
      let workerPromise!: Promise<void>;
      workerPromise = this.runStaggeredWorker(signal, staggerDelayMs, releaseSlot).finally(() => {
        releaseSlot();
        this.activeWorkerPromises.delete(workerPromise);
      });
      this.activeWorkerPromises.add(workerPromise);
    }
  }

  private tryYieldWorkerSlotForScaleDown(releaseSlot: () => void): boolean {
    const targetThreads = Math.max(1, this.controller.getTargetThreads());
    if (this.activeWorkerCount > targetThreads) {
      releaseSlot();
      return true;
    }
    return false;
  }

  private async runStaggeredWorker(
    signal: AbortSignal,
    staggerDelayMs: number,
    releaseSlot: () => void
  ): Promise<void> {
    if (staggerDelayMs > 0) {
      try {
        await sleepInterruptible(staggerDelayMs, signal);
      } catch {
        return;
      }
    }
    if (this.intent !== 'run' || signal.aborted || this.fatalError) {
      return;
    }
    await this.workerLoop(signal, releaseSlot);
  }

  private async runMultiSegmentDownload(signal: AbortSignal): Promise<void> {
    const maxThreads = clamp(this.snapshot.threads, 1, MAX_DOWNLOAD_THREADS);
    this.controller.setMaxThreads(maxThreads);
    this.splitPendingSegmentsBeforeLaunch(maxThreads);
    const pendingCount = this.snapshot.segments.filter((s) => s.state === 'pending').length;
    if (pendingCount === 0 && !this.snapshot.segments.some((s) => s.state === 'active')) {
      return;
    }

    this.activeDownloadSignal = signal;
    this.downloadStartedAtMs = performance.now();
    this.lastStealScaleAtMs = this.downloadStartedAtMs;
    const initialCap = Math.max(1, pendingCount);
    this.ensureWorkers(signal, initialCap);

    let unexpectedError: unknown = null;
    try {
      while (true) {
        if (this.activeWorkerPromises.size === 0) {
          const hasUnfinished = this.snapshot.segments.some((s) => s.state === 'pending');
          if (
            hasUnfinished &&
            this.intent === 'run' &&
            !signal.aborted &&
            !this.fatalError &&
            !unexpectedError
          ) {
            this.ensureWorkers(signal, 1);
          }
          if (this.activeWorkerPromises.size === 0) {
            break;
          }
        }
        const snapshotPromises = [...this.activeWorkerPromises];
        const results = await Promise.allSettled(snapshotPromises);
        for (const res of results) {
          if (res.status === 'rejected' && !unexpectedError) {
            unexpectedError = res.reason;
            if (!this.fatalError) {
              this.fatalError = res.reason;
            }
            this.runAbortController?.abort(res.reason);
          }
        }
      }
    } finally {
      this.activeDownloadSignal = null;
    }

    if (unexpectedError) {
      throw unexpectedError;
    }
  }

  private async workerLoop(signal: AbortSignal, releaseSlot: () => void): Promise<void> {
    while (this.intent === 'run' && !signal.aborted && !this.fatalError) {
      // Scale down gracefully without discarding already-downloaded bytes
      if (this.tryYieldWorkerSlotForScaleDown(releaseSlot)) {
        return;
      }

      let seg = this.snapshot.segments.find((s) => s.state === 'pending') ?? null;
      if (!seg) {
        seg = stealSegment(this.snapshot.segments, this.minSplitRemaining, this.segmentSpeeds);
        if (seg) {
          this.persistedDownloaded.set(seg.index, 0);
        }
      }
      if (!seg) {
        const hasRemainingWork = this.snapshot.segments.some(
          (s) => s.state === 'pending' || s.state === 'active'
        );
        if (!hasRemainingWork) {
          return;
        }
        await this.waitForWork(signal);
        continue;
      }

      // Synchronously claim segment before awaiting I/O
      seg.state = 'active';
      this.emitSnapshot(false);

      try {
        const yieldedForScaleDown = await this.downloadSegmentWithRetry(seg, signal, releaseSlot);
        if (yieldedForScaleDown) {
          this.segmentSpeeds.delete(seg.index);
          this.wakeWorkers();
          return;
        }
      } catch (err) {
        this.segmentSpeeds.delete(seg.index);
        if (this.intent !== 'run' || signal.aborted) {
          if (seg.state === 'active') {
            seg.state = 'pending';
          }
          this.wakeWorkers();
          return;
        }
        seg.state = 'error';
        if (!this.fatalError) {
          this.fatalError = err;
          this.runAbortController?.abort();
        }
        this.wakeWorkers();
        return;
      }
      this.segmentSpeeds.delete(seg.index);
      this.wakeWorkers();
    }
  }

  private async downloadSegmentWithRetry(
    seg: SegmentProgress,
    signal: AbortSignal,
    releaseSlot: () => void
  ): Promise<boolean> {
    const failedEndpointIds = new Set<string>();
    let lastError: unknown;
    let attempt = 0;
    let retryCheckpoint = this.persistedDownloaded.get(seg.index) ?? 0;
    let throttleRetries = 0;
    let provisional403Retries = 0;
    const maxThrottleRetries = Math.max(this.maxRetries * 4, 24);
    const maxProvisional403Retries = Math.max(this.endpointPool.getEndpointCount() * 3, 9);

    while (attempt <= this.maxRetries) {
      if (signal.aborted || this.intent !== 'run' || this.fatalError) {
        throw createAbortError(signal.reason);
      }

      // Other workers can lower the target while this segment waits to retry.
      if (this.tryYieldWorkerSlotForScaleDown(releaseSlot)) {
        seg.state = 'pending';
        this.emitSnapshot(false);
        return true;
      }
      const confirmedBeforeAttempt = this.persistedDownloaded.get(seg.index) ?? 0;
      seg.downloaded = confirmedBeforeAttempt;
      this.recalcDownloadedBytes();
      const startOffset = seg.start + confirmedBeforeAttempt;
      if (startOffset > seg.end) {
        seg.state = 'done';
        this.emitSnapshot(false);
        return false;
      }

      const candidate = this.endpointPool.acquire(failedEndpointIds);
      const streamStartMs = performance.now();
      let streamSuccess = false;

      try {
        await this.streamSegmentOnce(seg, candidate, startOffset, signal);
        const confirmed = this.persistedDownloaded.get(seg.index) ?? 0;
        const transferred = Math.max(0, confirmed - confirmedBeforeAttempt);
        const elapsedMs = Math.max(1, performance.now() - streamStartMs);
        if (transferred > 0) {
          this.endpointPool.reportThroughput(candidate.id, (transferred * 1000) / elapsedMs);
        }
        if (seg.start + confirmed > seg.end) {
          streamSuccess = true;
          this.endpointPool.reportSuccess(candidate.id);
          seg.state = 'done';
          this.emitSnapshot(false);
          return false;
        }
        throw new Error(`Segment ${seg.index} stream closed prematurely`);
      } catch (err) {
        const confirmedAfter = this.persistedDownloaded.get(seg.index) ?? 0;
        const transferred = Math.max(0, confirmedAfter - confirmedBeforeAttempt);
        const elapsedMs = Math.max(1, performance.now() - streamStartMs);
        if (transferred > 0 && !streamSuccess) {
          this.endpointPool.reportThroughput(candidate.id, (transferred * 1000) / elapsedMs);
        }

        if (err instanceof SlowStreamRecycleError) {
          if (signal.aborted || this.intent !== 'run' || this.fatalError) {
            throw createAbortError(signal.reason);
          }
          failedEndpointIds.add(candidate.id);
          const prevRecycles = this.segmentRecycles.get(seg.index) ?? 0;
          this.segmentRecycles.set(seg.index, prevRecycles + 1);
          this.log?.record('retry', {
            phase: 'segment',
            attempt: prevRecycles + 1,
            delayMs: 0,
            error: err
          });
          this.wakeWorkers();
          continue;
        }

        if (err instanceof ConcurrentLimitThrottleError) {
          if (signal.aborted || this.intent !== 'run' || this.fatalError) {
            throw createAbortError(signal.reason);
          }
          failedEndpointIds.add(candidate.id);
          this.endpointPool.reportThrottle(candidate.id, err.retryAfterMs);
          this.applyBackoff(err);

          // If we are above target concurrency, release segment cleanly back to pending and exit worker
          if (this.tryYieldWorkerSlotForScaleDown(releaseSlot)) {
            seg.state = 'pending';
            this.emitSnapshot(false);
            return true;
          }

          throttleRetries++;
          if (throttleRetries > maxThrottleRetries) {
            throw new DownloadHttpError(
              `HTTP ${err.statusCode}: throttled repeatedly`,
              err.statusCode,
              'HTTP_ERROR',
              err.retryAfterMs
            );
          }
          const delay =
            err.retryAfterMs !== undefined
              ? err.retryAfterMs
              : this.baseRetryDelayMs * 2 ** Math.min(attempt, 4);
          this.log?.record('retry', {
            phase: 'segment',
            attempt: throttleRetries,
            delayMs: delay,
            http: err.statusCode,
            error: err
          });
          await sleepInterruptible(delay, signal);
          continue;
        }

        if (err instanceof Provisional403Error) {
          if (signal.aborted || this.intent !== 'run' || this.fatalError) {
            throw createAbortError(signal.reason);
          }
          failedEndpointIds.add(candidate.id);
          provisional403Retries++;
          if (provisional403Retries > maxProvisional403Retries) {
            throw new DownloadHttpError(
              'HTTP 403: download link expired or forbidden',
              403,
              'LINK_EXPIRED',
              err.retryAfterMs
            );
          }
          const delay = err.hasHealthyAlternatives
            ? 0
            : err.retryAfterMs !== undefined
              ? err.retryAfterMs
              : Math.max(10, this.baseRetryDelayMs);
          this.log?.record('retry', {
            phase: 'segment',
            attempt: provisional403Retries,
            delayMs: delay,
            http: 403,
            error: err
          });
          if (delay > 0) {
            await sleepInterruptible(delay, signal);
          }
          continue;
        }

        lastError = err;
        if (err instanceof DownloadHttpError && err.code === 'LINK_EXPIRED') {
          this.endpointPool.reportFailure(candidate.id);
          throw err;
        }
        if (signal.aborted || this.intent !== 'run' || this.fatalError) {
          throw err;
        }

        this.recordResetStormError(err);

        const isThrottleStatus =
          err instanceof DownloadHttpError && (err.statusCode === 429 || err.statusCode === 503);
        if (isThrottleStatus) {
          failedEndpointIds.add(candidate.id);
          this.endpointPool.reportThrottle(candidate.id, err.retryAfterMs);
          this.applyBackoff(err);
          if (this.tryYieldWorkerSlotForScaleDown(releaseSlot)) {
            seg.state = 'pending';
            this.emitSnapshot(false);
            return true;
          }
        } else {
          failedEndpointIds.add(candidate.id);
          this.endpointPool.reportFailure(candidate.id);
        }

        // Count consecutive stalls, not every disconnect across a multi-GiB range.
        // Only durable progress earns a new budget; tiny responses cannot keep it alive.
        if (transferred > 0 && confirmedAfter - retryCheckpoint >= RETRY_PROGRESS_BYTES &&
            RESET_STORM_CODES.has((err as NodeJS.ErrnoException)?.code ?? '')) {
          retryCheckpoint = confirmedAfter;
          attempt = 0;
        }
        if (!isRetryableError(err) || attempt === this.maxRetries) {
          throw err;
        }

        const backoffDelay = this.baseRetryDelayMs * 2 ** attempt;
        const delay =
          err instanceof DownloadHttpError && err.retryAfterMs !== undefined
            ? Math.max(backoffDelay, err.retryAfterMs)
            : backoffDelay;
        attempt++;
        this.log?.record('retry', { phase: 'segment', attempt, delayMs: delay, error: err });
        await sleepInterruptible(delay, signal);
      } finally {
        this.endpointPool.release(candidate.id);
      }
    }

    throw lastError;
  }

  private async streamSegmentOnce(
    seg: SegmentProgress,
    candidate: EndpointCandidate,
    startOffset: number,
    signal: AbortSignal
  ): Promise<void> {
    const fh = this.fh;
    if (!fh) {
      throw new Error('File handle is not open');
    }

    const downloadUrl = candidate.url;
    const scopedHeaders = filterHeadersForOrigin(
      this.snapshot.headers,
      this.snapshot.url,
      downloadUrl
    );
    const requestedEnd = seg.end;
    const reqHeaders: Record<string, string> = {
      ...scopedHeaders,
      Range: `bytes=${startOffset}-${requestedEnd}`
    };

    this.log?.requestStarted();
    const { req, res, finalUrl, statusCode } = await openHttpStream(downloadUrl, reqHeaders, {
      signal,
      maxRedirects: this.maxRedirects,
      timeoutMs: this.requestTimeoutMs,
      resolvedIp: candidate.ip,
      resolvedFamily: candidate.family
    });
    this.log?.responseReceived(statusCode);

    if (finalUrl && finalUrl !== downloadUrl) {
      const prevCount = this.endpointPool.getEndpointCount();
      this.endpointPool.addDynamicUrl(finalUrl);
      if (this.endpointPool.getEndpointCount() > prevCount) {
        void this.endpointPool.refresh().catch(() => undefined);
      }
    }

    // Guard the microtask gap between openHttpStream resolving and abort listener registration
    if (signal.aborted) {
      destroyHttpStream(req, res);
      throw createAbortError(signal.reason);
    }
    if (res.errored) {
      destroyHttpStream(req, res);
      throw res.errored;
    }
    if (req.errored) {
      destroyHttpStream(req, res);
      throw req.errored;
    }

    if (statusCode === 410) {
      destroyHttpStream(req, res);
      throw new DownloadHttpError(
        `HTTP ${statusCode}: download link expired or forbidden`,
        statusCode,
        'LINK_EXPIRED',
        parseRetryAfterMs(res.headers['retry-after'])
      );
    }

    if (statusCode === 403) {
      const retryAfterMs = parseRetryAfterMs(res.headers['retry-after']);
      destroyHttpStream(req, res);
      if (this.hasHealthyActiveStream(Date.now())) {
        throw new ConcurrentLimitThrottleError(403, retryAfterMs);
      }
      this.endpointPool.reportFailure(candidate.id);
      if (this.endpointPool.getHealthyCount() > 0) {
        throw new Provisional403Error(retryAfterMs, true);
      }
      this.consecutiveNoActive403 += 1;
      if (this.consecutiveNoActive403 >= CONSECUTIVE_NO_ACTIVE_403_THRESHOLD) {
        throw new DownloadHttpError(
          `HTTP 403: download link expired or forbidden`,
          403,
          'LINK_EXPIRED',
          retryAfterMs
        );
      }
      throw new Provisional403Error(retryAfterMs, false);
    }

    if (statusCode >= 400) {
      const retryAfterMs = parseRetryAfterMs(res.headers['retry-after']);
      destroyHttpStream(req, res);
      throw new DownloadHttpError(`HTTP ${statusCode}`, statusCode, 'HTTP_ERROR', retryAfterMs);
    }

    if (statusCode !== 206 && !(statusCode === 200 && startOffset === 0)) {
      destroyHttpStream(req, res);
      throw new DownloadHttpError(
        `Unexpected HTTP ${statusCode} for range bytes=${startOffset}-${seg.end}`,
        statusCode,
        'HTTP_ERROR'
      );
    }

    this.log?.track(res, () => seg.downloaded);
    const activeTargetThreads = Math.max(1, this.controller.getTargetThreads());
    const segHighWater = clamp(
      Math.floor(MAX_TASK_BUFFER_BYTES / activeTargetThreads),
      MIN_SEGMENT_BUFFER_BYTES,
      MAX_SEGMENT_BUFFER_BYTES
    );
    const segLowWater = Math.max(256 * 1024, Math.floor(segHighWater / 2));
    const coalesceBytes = Math.min(WRITE_COALESCE_BYTES, segLowWater);

    return await new Promise<void>((resolvePromise, reject) => {
      let settled = false;
      let streamReachedEnd = false;
      let endedNormally = false;
      let writeFailed = false;
      let diskWriteError: unknown = null;
      let streamError: unknown = null;
      let pendingBuffers: Buffer[] = [];
      let pendingStartOffset = startOffset;
      let pendingBytes = 0;
      let pendingFirstChunkAt = 0;
      let inFlightBytes = 0;
      let pausedForBackpressure = false;
      let pausedForRateLimit = false;
      let pendingRateLimitOps = 0;
      let segWriteChain: Promise<void> = Promise.resolve();
      let rateLimitChain: Promise<void> = Promise.resolve();
      let graceEndTimer: ReturnType<typeof setTimeout> | null = null;
      const streamAbortController = new AbortController();
      const monitorKey = ++this.streamMonitorSeq;
      const nowMs = performance.now();

      const clearGraceEndTimer = (): void => {
        if (graceEndTimer !== null) {
          clearTimeout(graceEndTimer);
          graceEndTimer = null;
        }
      };

      const maybeResumeStream = (): void => {
        if (
          !settled &&
          !streamReachedEnd &&
          !signal.aborted &&
          !res.destroyed &&
          !streamError &&
          !writeFailed &&
          !pausedForRateLimit &&
          pendingBytes + inFlightBytes <= segLowWater
        ) {
          if (pausedForBackpressure || res.isPaused()) {
            pausedForBackpressure = false;
            const now = performance.now();
            monitor.lastActivityAt = now;
            monitor.lastSampleTime = now;
            monitor.lastSampleBytes = monitor.getBytes();
            res.resume();
          }
        }
      };

      const flushPending = (): void => {
        if (pendingBytes <= 0 || writeFailed) return;
        const batch = pendingBuffers;
        const batchOffset = pendingStartOffset;
        const batchBytes = pendingBytes;
        pendingBuffers = [];
        pendingStartOffset += batchBytes;
        pendingBytes = 0;
        pendingFirstChunkAt = 0;
        inFlightBytes += batchBytes;

        const prevWrite = segWriteChain;
        const writeTask = prevWrite.then(async () => {
          if (writeFailed) {
            inFlightBytes = Math.max(0, inFlightBytes - batchBytes);
            throw diskWriteError ?? new Error('Skipped queued write after prior disk failure');
          }
          try {
            await this.writeBuffersMeasured(fh, batch, batchOffset);
            inFlightBytes = Math.max(0, inFlightBytes - batchBytes);
            const prevPersisted = this.persistedDownloaded.get(seg.index) ?? 0;
            this.persistedDownloaded.set(seg.index, prevPersisted + batchBytes);
            this.maybeScheduleMetaFlush();
            this.emitSnapshot(false);
            maybeResumeStream();
          } catch (err) {
            writeFailed = true;
            inFlightBytes = Math.max(0, inFlightBytes - batchBytes);
            if (!diskWriteError) {
              diskWriteError = err;
            }
            if (!streamError) {
              streamError = err;
            }
            streamAbortController.abort();
            destroyHttpStream(req, res);
            throw err;
          }
        });
        segWriteChain = writeTask.catch(() => undefined);
        this.trackWrite(writeTask);
      };

      const monitor: ActiveStreamMonitor = {
        key: monitorKey,
        segmentIndex: seg.index,
        startedAt: nowMs,
        lastActivityAt: nowMs,
        lastByteAt: 0,
        lastSampleTime: nowMs,
        lastSampleBytes: seg.downloaded,
        ewmaBps: 0,
        hasSpeedSample: false,
        getBytes: () => seg.downloaded,
        getRemaining: () => Math.max(0, seg.end - seg.start + 1 - seg.downloaded),
        canRecycle: () =>
          this.enableSlowStreamRecycle &&
          (this.segmentRecycles.get(seg.index) ?? 0) < MAX_SLOW_RECYCLES_PER_SEGMENT,
        isPaused: () => pausedForBackpressure || pausedForRateLimit || res.isPaused(),
        maybeFlushAged: () => {
          if (
            settled ||
            this.intent === 'cancel' ||
            writeFailed ||
            pendingBytes <= 0 ||
            pendingFirstChunkAt <= 0
          ) {
            return;
          }
          if (performance.now() - pendingFirstChunkAt >= WRITE_COALESCE_MAX_AGE_MS) {
            flushPending();
          }
        },
        triggerIdleTimeout: () => {
          if (settled || streamReachedEnd || signal.aborted || streamError || writeFailed) return;
          streamError = new Error(
            `Download stream idle timeout after ${this.requestTimeoutMs}ms`
          );
          destroyHttpStream(req, res);
          finish();
        },
        triggerSlowRecycle: (reason: string) => {
          if (settled || streamReachedEnd || signal.aborted || streamError || writeFailed) return;
          streamError = new SlowStreamRecycleError(reason);
          destroyHttpStream(req, res);
          finish();
        }
      };
      this.activeStreams.set(monitorKey, monitor);

      const onAbort = (): void => {
        clearGraceEndTimer();
        streamAbortController.abort(signal.reason);
        destroyHttpStream(req, res);
      };

      const onReqError = (err: Error): void => {
        if (!streamReachedEnd && !endedNormally && !signal.aborted && !streamError) {
          streamError = err;
        }
      };

      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearGraceEndTimer();
        this.activeStreams.delete(monitorKey);
        req.removeListener('error', onReqError);
        if (diskWriteError || writeFailed || streamError || signal.aborted || (!streamReachedEnd && !endedNormally)) {
          streamAbortController.abort();
        }

        // Flush buffered received bytes on completion, pause, retry, or recycle so
        // downloaded data is never wasted; only discard on explicit cancel.
        if (this.intent !== 'cancel' && !writeFailed && pendingBytes > 0) {
          flushPending();
        } else if (this.intent === 'cancel') {
          pendingBuffers = [];
          pendingBytes = 0;
          pendingFirstChunkAt = 0;
        }

        void Promise.allSettled([segWriteChain, rateLimitChain]).then(() => {
          signal.removeEventListener('abort', onAbort);
          const confirmed = this.persistedDownloaded.get(seg.index) ?? 0;
          seg.downloaded = confirmed;
          if (this.intent !== 'cancel') {
            this.recalcDownloadedBytes();
          }

          // Disk write errors are NEVER masked by streamReachedEnd
          if (diskWriteError) {
            reject(diskWriteError);
            return;
          }
          if (signal.aborted) {
            reject(createAbortError(signal.reason));
            return;
          }
          if (streamError) {
            reject(streamError);
            return;
          }
          if (seg.start + confirmed > seg.end) {
            resolvePromise();
            return;
          }
          reject(
            new Error(`Segment ${seg.index} ended early at ${seg.start + confirmed}/${seg.end}`)
          );
        });
      };

      const enqueueRateLimit = (bytesToConsume: number, pauseStream: boolean): void => {
        if (!this.rateLimiter || this.rateLimiter.getLimit() <= 0 || signal.aborted) {
          return;
        }
        pendingRateLimitOps++;
        if (pauseStream) {
          pausedForRateLimit = true;
          res.pause();
        }
        rateLimitChain = rateLimitChain
          .then(async () => {
            try {
              if (!signal.aborted && !streamAbortController.signal.aborted && !writeFailed) {
                await this.rateLimiter!.consume(bytesToConsume, streamAbortController.signal);
              }
            } finally {
              pendingRateLimitOps = Math.max(0, pendingRateLimitOps - 1);
              if (pendingRateLimitOps === 0) {
                pausedForRateLimit = false;
                const now = performance.now();
                monitor.lastActivityAt = now;
                monitor.lastSampleTime = now;
                monitor.lastSampleBytes = monitor.getBytes();
                maybeResumeStream();
              }
            }
          })
          .catch((err) => {
            if (isAbortError(err) || streamAbortController.signal.aborted) {
              return;
            }
            if (!streamError && !streamReachedEnd) {
              streamError = err;
            }
            destroyHttpStream(req, res);
          });
      };

      signal.addEventListener('abort', onAbort, { once: true });
      req.on('error', onReqError);

      res.on('data', (rawChunk: Buffer) => {
        monitor.lastActivityAt = performance.now();
        if (signal.aborted || streamReachedEnd || streamError || writeFailed) {
          destroyHttpStream(req, res);
          return;
        }
        if (rawChunk.length === 0) {
          return;
        }
        monitor.lastByteAt = Date.now();
        this.consecutiveNoActive403 = 0;

        // CRITICAL SECTION: check boundaries & reserve bytes synchronously BEFORE any await
        // so concurrent stealSegment() sees up-to-date seg.downloaded and never overlaps.
        const writeOffset = seg.start + seg.downloaded;
        const maxAllowed = seg.end - writeOffset + 1;
        if (maxAllowed <= 0) {
          streamReachedEnd = true;
          destroyHttpStream(req, res);
          return;
        }

        const slice =
          rawChunk.length > maxAllowed ? rawChunk.subarray(0, maxAllowed) : rawChunk;
        const reachedEnd = slice.length === maxAllowed;

        seg.downloaded += slice.length;
        this.snapshot.downloadedBytes += slice.length;
        this.emitSnapshot(false);

        if (pendingBytes === 0) {
          pendingFirstChunkAt = performance.now();
        }
        pendingBuffers.push(slice);
        pendingBytes += slice.length;

        // Stop accepting further network data synchronously as soon as segment boundary is reached
        if (reachedEnd) {
          streamReachedEnd = true;
          flushPending();
          enqueueRateLimit(slice.length, false);
          // Preserve Keep-Alive socket reuse when the segment naturally reached requestedEnd;
          // destroy immediately only if truncated by work-stealing, server ignored Range (200),
          // or server sent extra bytes.
          if (statusCode !== 206 || seg.end < requestedEnd || rawChunk.length > maxAllowed) {
            destroyHttpStream(req, res);
          } else {
            if (res.isPaused()) {
              res.resume();
            }
            if (!settled && !res.destroyed) {
              graceEndTimer = setTimeout(() => {
                if (!settled && !res.destroyed) {
                  destroyHttpStream(req, res);
                }
              }, KEEP_ALIVE_END_GRACE_MS);
              graceEndTimer.unref?.();
            }
          }
          return;
        }

        if (
          pendingBytes >= coalesceBytes ||
          pendingBuffers.length >= MAX_WRITEV_BUFFERS ||
          (pendingFirstChunkAt > 0 && performance.now() - pendingFirstChunkAt >= WRITE_COALESCE_MAX_AGE_MS)
        ) {
          flushPending();
        }

        if (pendingBytes + inFlightBytes >= segHighWater && !pausedForBackpressure) {
          pausedForBackpressure = true;
          res.pause();
        }

        enqueueRateLimit(slice.length, true);
      });

      res.on('error', (err) => {
        if (!streamReachedEnd && !signal.aborted && !streamError) {
          streamError = err;
        }
        finish();
      });

      res.on('end', () => {
        endedNormally = true;
        finish();
      });

      res.on('close', () => {
        finish();
      });

      // Handle streams that already ended or closed before listeners were attached
      if (res.readableEnded && res.readableLength === 0) {
        endedNormally = true;
        finish();
        return;
      }
      if (res.destroyed || res.closed) {
        finish();
        return;
      }
    });
  }

  private async runSingleStreamDownload(signal: AbortSignal): Promise<void> {
    const failedEndpointIds = new Set<string>();
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (signal.aborted || this.intent !== 'run') {
        throw createAbortError(signal.reason);
      }

      if (attempt > 0) {
        // Non-Range retries must restart from byte 0
        await this.waitAndCloseFileHandle(false);
        this.fh = await open(this.partPath, 'w+');
        this.snapshot.downloadedBytes = 0;
      }

      const candidate = this.endpointPool.acquire(failedEndpointIds);
      const streamStartMs = performance.now();

      try {
        await this.streamSingleOnce(candidate, signal);
        const elapsedMs = Math.max(1, performance.now() - streamStartMs);
        if (this.snapshot.downloadedBytes > 0) {
          this.endpointPool.reportThroughput(
            candidate.id,
            (this.snapshot.downloadedBytes * 1000) / elapsedMs
          );
        }
        this.endpointPool.reportSuccess(candidate.id);
        return;
      } catch (err) {
        lastError = err;
        failedEndpointIds.add(candidate.id);
        if (err instanceof Provisional403Error) {
          if (signal.aborted || this.intent !== 'run') {
            throw createAbortError(signal.reason);
          }
          if (err.hasHealthyAlternatives) {
            this.log?.record('retry', {
              phase: 'single',
              attempt: attempt + 1,
              delayMs: 0,
              http: 403,
              error: err
            });
            continue;
          }
          throw new DownloadHttpError(
            'HTTP 403: download link expired or forbidden',
            403,
            'LINK_EXPIRED',
            err.retryAfterMs
          );
        }
        if (err instanceof DownloadHttpError && err.code === 'LINK_EXPIRED') {
          this.endpointPool.reportFailure(candidate.id);
          throw err;
        }
        if (signal.aborted || this.intent !== 'run') {
          throw err;
        }
        this.recordResetStormError(err);
        if (err instanceof DownloadHttpError && (err.statusCode === 429 || err.statusCode === 503)) {
          this.endpointPool.reportThrottle(candidate.id, err.retryAfterMs);
          this.applyBackoff(err);
        } else {
          this.endpointPool.reportFailure(candidate.id);
        }
        if (!isRetryableError(err) || attempt === this.maxRetries) {
          throw err;
        }
        const backoffDelay = this.baseRetryDelayMs * 2 ** attempt;
        const delay =
          err instanceof DownloadHttpError && err.retryAfterMs !== undefined
            ? Math.max(backoffDelay, err.retryAfterMs)
            : backoffDelay;
        this.log?.record('retry', { phase: 'single', attempt: attempt + 1, delayMs: delay, error: err });
        await sleepInterruptible(delay, signal);
      } finally {
        this.endpointPool.release(candidate.id);
      }
    }

    throw lastError;
  }

  private async streamSingleOnce(candidate: EndpointCandidate, signal: AbortSignal): Promise<void> {
    const fh = this.fh;
    if (!fh) {
      throw new Error('File handle is not open');
    }

    const downloadUrl = candidate.url;
    const scopedHeaders = filterHeadersForOrigin(
      this.snapshot.headers,
      this.snapshot.url,
      downloadUrl
    );
    const reqHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(scopedHeaders)) {
      if (k.toLowerCase() !== 'range') {
        reqHeaders[k] = v;
      }
    }

    this.log?.requestStarted();
    const { req, res, finalUrl, statusCode } = await openHttpStream(downloadUrl, reqHeaders, {
      signal,
      maxRedirects: this.maxRedirects,
      timeoutMs: this.requestTimeoutMs,
      resolvedIp: candidate.ip,
      resolvedFamily: candidate.family
    });
    this.log?.responseReceived(statusCode);

    if (finalUrl && finalUrl !== downloadUrl) {
      const prevCount = this.endpointPool.getEndpointCount();
      this.endpointPool.addDynamicUrl(finalUrl);
      if (this.endpointPool.getEndpointCount() > prevCount) {
        void this.endpointPool.refresh().catch(() => undefined);
      }
    }

    if (signal.aborted) {
      destroyHttpStream(req, res);
      throw createAbortError(signal.reason);
    }
    if (res.errored) {
      destroyHttpStream(req, res);
      throw res.errored;
    }
    if (req.errored) {
      destroyHttpStream(req, res);
      throw req.errored;
    }

    if (statusCode === 403) {
      const retryAfterMs = parseRetryAfterMs(res.headers['retry-after']);
      destroyHttpStream(req, res);
      this.endpointPool.reportFailure(candidate.id);
      if (this.endpointPool.getHealthyCount() > 0) {
        throw new Provisional403Error(retryAfterMs, true);
      }
      throw new DownloadHttpError(
        `HTTP 403: download link expired or forbidden`,
        403,
        'LINK_EXPIRED',
        retryAfterMs
      );
    }

    if (statusCode === 410) {
      const retryAfterMs = parseRetryAfterMs(res.headers['retry-after']);
      destroyHttpStream(req, res);
      throw new DownloadHttpError(
        `HTTP ${statusCode}: download link expired or forbidden`,
        statusCode,
        'LINK_EXPIRED',
        retryAfterMs
      );
    }

    // Only accept 2xx responses (reject 302 without Location, 304, 4xx, 5xx, etc.)
    if (statusCode < 200 || statusCode >= 300) {
      const retryAfterMs = parseRetryAfterMs(res.headers['retry-after']);
      destroyHttpStream(req, res);
      throw new DownloadHttpError(`HTTP ${statusCode}`, statusCode, 'HTTP_ERROR', retryAfterMs);
    }

    this.log?.track(res, () => this.snapshot.downloadedBytes);
    const singleHighWater = MAX_SEGMENT_BUFFER_BYTES;
    const singleLowWater = Math.floor(singleHighWater / 2);
    const coalesceBytes = Math.min(WRITE_COALESCE_BYTES, singleLowWater);

    return await new Promise<void>((resolvePromise, reject) => {
      let settled = false;
      let endedNormally = false;
      let writeFailed = false;
      let diskWriteError: unknown = null;
      let streamError: unknown = null;
      let pendingBuffers: Buffer[] = [];
      let pendingStartOffset = 0;
      let pendingBytes = 0;
      let pendingFirstChunkAt = 0;
      let inFlightBytes = 0;
      let pausedForBackpressure = false;
      let pausedForRateLimit = false;
      let pendingRateLimitOps = 0;
      let writeOffset = 0;
      let confirmedBytes = 0;
      let writeChain: Promise<void> = Promise.resolve();
      let rateLimitChain: Promise<void> = Promise.resolve();
      const streamAbortController = new AbortController();
      const monitorKey = ++this.streamMonitorSeq;
      const nowMs = performance.now();

      const maybeResumeStream = (): void => {
        if (
          !settled &&
          !signal.aborted &&
          !res.destroyed &&
          !streamError &&
          !writeFailed &&
          !pausedForRateLimit &&
          pendingBytes + inFlightBytes <= singleLowWater
        ) {
          if (pausedForBackpressure || res.isPaused()) {
            pausedForBackpressure = false;
            const now = performance.now();
            monitor.lastActivityAt = now;
            monitor.lastSampleTime = now;
            monitor.lastSampleBytes = monitor.getBytes();
            res.resume();
          }
        }
      };

      const flushPending = (): void => {
        if (pendingBytes <= 0 || writeFailed) return;
        const batch = pendingBuffers;
        const batchOffset = pendingStartOffset;
        const batchBytes = pendingBytes;
        pendingBuffers = [];
        pendingStartOffset += batchBytes;
        pendingBytes = 0;
        pendingFirstChunkAt = 0;
        inFlightBytes += batchBytes;

        const prevWrite = writeChain;
        const writeTask = prevWrite.then(async () => {
          if (writeFailed) {
            inFlightBytes = Math.max(0, inFlightBytes - batchBytes);
            throw diskWriteError ?? new Error('Skipped queued write after prior disk failure');
          }
          try {
            await this.writeBuffersMeasured(fh, batch, batchOffset);
            inFlightBytes = Math.max(0, inFlightBytes - batchBytes);
            confirmedBytes += batchBytes;
            this.emitSnapshot(false);
            maybeResumeStream();
          } catch (err) {
            writeFailed = true;
            inFlightBytes = Math.max(0, inFlightBytes - batchBytes);
            if (!diskWriteError) {
              diskWriteError = err;
            }
            if (!streamError) {
              streamError = err;
            }
            streamAbortController.abort();
            destroyHttpStream(req, res);
            throw err;
          }
        });
        writeChain = writeTask.catch(() => undefined);
        this.trackWrite(writeTask);
      };

      const monitor: ActiveStreamMonitor = {
        key: monitorKey,
        startedAt: nowMs,
        lastActivityAt: nowMs,
        lastByteAt: 0,
        lastSampleTime: nowMs,
        lastSampleBytes: 0,
        ewmaBps: 0,
        hasSpeedSample: false,
        getBytes: () => writeOffset,
        getRemaining: () =>
          this.snapshot.totalBytes > 0
            ? Math.max(0, this.snapshot.totalBytes - writeOffset)
            : 0,
        canRecycle: () => false,
        isPaused: () => pausedForBackpressure || pausedForRateLimit || res.isPaused(),
        maybeFlushAged: () => {
          if (
            settled ||
            this.intent === 'cancel' ||
            writeFailed ||
            pendingBytes <= 0 ||
            pendingFirstChunkAt <= 0
          ) {
            return;
          }
          if (performance.now() - pendingFirstChunkAt >= WRITE_COALESCE_MAX_AGE_MS) {
            flushPending();
          }
        },
        triggerIdleTimeout: () => {
          if (settled || signal.aborted || streamError || writeFailed) return;
          streamError = new Error(
            `Download stream idle timeout after ${this.requestTimeoutMs}ms`
          );
          destroyHttpStream(req, res);
          finish();
        },
        triggerSlowRecycle: () => undefined
      };
      this.activeStreams.set(monitorKey, monitor);

      const onAbort = (): void => {
        streamAbortController.abort(signal.reason);
        destroyHttpStream(req, res);
      };

      const onReqError = (err: Error): void => {
        if (!endedNormally && !signal.aborted && !streamError) {
          streamError = err;
        }
      };

      const finish = (): void => {
        if (settled) return;
        settled = true;
        this.activeStreams.delete(monitorKey);
        req.removeListener('error', onReqError);
        if (diskWriteError || writeFailed || streamError || signal.aborted || !endedNormally) {
          streamAbortController.abort();
        }

        if (this.intent !== 'cancel' && !writeFailed && pendingBytes > 0) {
          flushPending();
        } else if (this.intent === 'cancel') {
          pendingBuffers = [];
          pendingBytes = 0;
          pendingFirstChunkAt = 0;
        }

        void Promise.allSettled([writeChain, rateLimitChain]).then(() => {
          signal.removeEventListener('abort', onAbort);
          if (this.intent !== 'cancel') {
            this.snapshot.downloadedBytes = confirmedBytes;
          }
          if (diskWriteError) {
            reject(diskWriteError);
            return;
          }
          if (signal.aborted) {
            reject(createAbortError(signal.reason));
            return;
          }
          if (streamError) {
            reject(streamError);
            return;
          }
          if (!endedNormally) {
            reject(new Error('Single-stream response closed prematurely'));
            return;
          }
          if (this.snapshot.totalBytes > 0 && confirmedBytes !== this.snapshot.totalBytes) {
            reject(
              new Error(
                `Single-stream size mismatch: expected ${this.snapshot.totalBytes}, got ${confirmedBytes}`
              )
            );
            return;
          }
          resolvePromise();
        });
      };

      signal.addEventListener('abort', onAbort, { once: true });
      req.on('error', onReqError);

      res.on('data', (rawChunk: Buffer) => {
        monitor.lastActivityAt = performance.now();
        if (signal.aborted || streamError || writeFailed) {
          destroyHttpStream(req, res);
          return;
        }
        if (rawChunk.length === 0) {
          return;
        }
        monitor.lastByteAt = Date.now();
        this.consecutiveNoActive403 = 0;

        writeOffset += rawChunk.length;
        this.snapshot.downloadedBytes = writeOffset;
        this.emitSnapshot(false);
        if (pendingBytes === 0) {
          pendingFirstChunkAt = performance.now();
        }
        pendingBuffers.push(rawChunk);
        pendingBytes += rawChunk.length;

        if (
          pendingBytes >= coalesceBytes ||
          pendingBuffers.length >= MAX_WRITEV_BUFFERS ||
          (pendingFirstChunkAt > 0 && performance.now() - pendingFirstChunkAt >= WRITE_COALESCE_MAX_AGE_MS)
        ) {
          flushPending();
        }

        if (pendingBytes + inFlightBytes >= singleHighWater && !pausedForBackpressure) {
          pausedForBackpressure = true;
          res.pause();
        }

        if (this.rateLimiter && this.rateLimiter.getLimit() > 0 && !signal.aborted) {
          pendingRateLimitOps++;
          pausedForRateLimit = true;
          res.pause();
          const bytesToConsume = rawChunk.length;
          rateLimitChain = rateLimitChain
            .then(async () => {
              try {
                if (
                  !signal.aborted &&
                  !streamAbortController.signal.aborted &&
                  !writeFailed
                ) {
                  await this.rateLimiter!.consume(bytesToConsume, streamAbortController.signal);
                }
              } finally {
                pendingRateLimitOps = Math.max(0, pendingRateLimitOps - 1);
                if (pendingRateLimitOps === 0) {
                  pausedForRateLimit = false;
                  const now = performance.now();
                  monitor.lastActivityAt = now;
                  monitor.lastSampleTime = now;
                  monitor.lastSampleBytes = monitor.getBytes();
                  maybeResumeStream();
                }
              }
            })
            .catch((err) => {
              if (isAbortError(err) || streamAbortController.signal.aborted) {
                return;
              }
              if (!streamError) {
                streamError = err;
              }
              destroyHttpStream(req, res);
            });
        }
      });

      res.on('error', (err) => {
        if (!endedNormally && !signal.aborted && !streamError) {
          streamError = err;
        }
        finish();
      });

      res.on('end', () => {
        endedNormally = true;
        finish();
      });

      res.on('close', () => {
        finish();
      });

      // Handle streams that already ended or closed before listeners were attached
      if (res.readableEnded && res.readableLength === 0) {
        endedNormally = true;
        finish();
        return;
      }
      if (res.destroyed || res.closed) {
        finish();
        return;
      }
    });
  }

  private resetSegmentsForFreshDownload(): void {
    this.snapshot.downloadedBytes = 0;
    this.persistedDownloaded.clear();
    this.segmentSpeeds.clear();
    this.segmentRecycles.clear();
    this.snapshot.segments =
      this.snapshot.supportsRange && this.snapshot.totalBytes > 0
        ? planSegments(this.snapshot.totalBytes, this.snapshot.threads, this.minChunkBytes)
        : [];
    for (const seg of this.snapshot.segments) {
      this.persistedDownloaded.set(seg.index, 0);
    }
  }

  private async loadValidResumeState(): Promise<TaskMetaFile | null> {
    if (!existsSync(this.partPath) || !existsSync(this.metaPath)) {
      return null;
    }

    const meta = readJsonSafe<TaskMetaFile | null>(this.metaPath, null);
    if (
      !meta ||
      meta.version !== 1 ||
      meta.id !== this.snapshot.id ||
      !meta.supportsRange ||
      !Number.isSafeInteger(meta.totalBytes) ||
      meta.totalBytes <= 0 ||
      !validateSavedSegments(meta.segments, meta.totalBytes)
    ) {
      return null;
    }

    let maxWrittenEnd = 0;
    for (const seg of meta.segments) {
      if (seg.downloaded > 0) {
        const endPos = seg.start + seg.downloaded;
        if (endPos > maxWrittenEnd) {
          maxWrittenEnd = endPos;
        }
      }
    }

    try {
      const partStats = await stat(this.partPath);
      if (partStats.size > meta.totalBytes || partStats.size < maxWrittenEnd) {
        return null;
      }
      return meta;
    } catch {
      return null;
    }
  }

  private applyResumeState(meta: TaskMetaFile, finalUrl: string): void {
    this.snapshot.finalUrl = finalUrl;
    this.snapshot.totalBytes = meta.totalBytes;
    this.snapshot.supportsRange = true;
    this.etag = meta.etag;
    this.lastModified = meta.lastModified;
    this.persistedDownloaded.clear();
    this.segmentSpeeds.clear();
    this.segmentRecycles.clear();
    this.snapshot.segments = meta.segments.map((seg, idx) => {
      const size = seg.end - seg.start + 1;
      const isDone = seg.downloaded >= size;
      this.persistedDownloaded.set(idx, seg.downloaded);
      return {
        index: idx,
        start: seg.start,
        end: seg.end,
        downloaded: seg.downloaded,
        state: isDone ? 'done' : 'pending'
      };
    });
    this.recalcDownloadedBytes();
  }

  private updateSafeFilename(suggested: string): void {
    const safe = sanitizeFilename(suggested, this.snapshot.filename || 'download');
    this.snapshot.filename = safe;
    this.snapshot.targetPath = join(this.snapshot.saveDir, safe);
    this.partPath = getTaskPartPath(this.snapshot.saveDir, safe, this.snapshot.id);
    this.metaPath = getTaskMetaPath(this.snapshot.saveDir, safe, this.snapshot.id);
    this.metaWriter = new AtomicJsonWriter(this.metaPath);
  }

  private trackWrite(promise: Promise<void>): void {
    const tracked = promise.then(
      () => undefined,
      () => undefined
    );
    this.inFlightWrites.add(tracked);
    void tracked.finally(() => {
      this.inFlightWrites.delete(tracked);
    });
  }

  private async waitAndCloseFileHandle(sync: boolean): Promise<void> {
    await Promise.allSettled([...this.inFlightWrites]);
    if (this.fh) {
      const handle = this.fh;
      this.fh = null;
      try {
        if (sync) {
          await handle.datasync().catch(() => undefined);
        }
      } finally {
        await handle.close().catch(() => undefined);
      }
    }
  }

  private normalizeActiveSegmentsToPending(): void {
    for (const seg of this.snapshot.segments) {
      const size = seg.end - seg.start + 1;
      const confirmed = Math.min(this.persistedDownloaded.get(seg.index) ?? 0, size);
      seg.downloaded = confirmed;
      if (seg.downloaded >= size) {
        seg.state = 'done';
      } else if (seg.state === 'active' || seg.state === 'error') {
        seg.state = 'pending';
      }
    }
    this.recalcDownloadedBytes();
  }

  private recalcDownloadedBytes(): void {
    if (this.intent === 'cancel' || this.snapshot.segments.length === 0) return;
    let total = 0;
    for (const seg of this.snapshot.segments) {
      total += seg.downloaded;
    }
    this.snapshot.downloadedBytes = total;
  }

  private buildMetaPayload(): TaskMetaFile {
    return {
      version: 1,
      id: this.snapshot.id,
      resumeIdentity: resumeIdentity(this.snapshot),
      url: scrubUrlSecrets(this.snapshot.url),
      finalUrl: this.snapshot.finalUrl ? scrubUrlSecrets(this.snapshot.finalUrl) : undefined,
      filename: this.snapshot.filename,
      totalBytes: this.snapshot.totalBytes,
      supportsRange: this.snapshot.supportsRange,
      etag: this.etag,
      lastModified: this.lastModified,
      threads: this.snapshot.threads,
      segments: this.snapshot.segments.map((s) => {
        const size = s.end - s.start + 1;
        const confirmed = Math.min(this.persistedDownloaded.get(s.index) ?? 0, size);
        return {
          ...s,
          downloaded: confirmed,
          state: confirmed >= size ? 'done' : s.state
        };
      }),
      updatedAt: Date.now()
    };
  }

  private maybeScheduleMetaFlush(): void {
    const now = Date.now();
    if (now - this.lastMetaFlushMs < this.metaFlushIntervalMs) {
      return;
    }
    this.lastMetaFlushMs = now;
    void this.metaWriter.scheduleWrite(() => this.buildMetaPayload()).catch(() => undefined);
  }

  private async persistMetaNow(): Promise<void> {
    this.lastMetaFlushMs = Date.now();
    await this.metaWriter.write(this.buildMetaPayload());
    await this.metaWriter.flush();
  }

  private startSpeedSampler(): void {
    this.stopSpeedSampler();
    this.log?.beginTransfer();
    this.lastSpeedSampleBytes = this.snapshot.downloadedBytes;
    this.lastSpeedSampleTime = performance.now();
    this.lastProgressAtMs = 0;
    this.speedTimer = setInterval(() => {
      const now = performance.now();
      const deltaSec = (now - this.lastSpeedSampleTime) / 1000;
      const deltaBytes = Math.max(0, this.snapshot.downloadedBytes - this.lastSpeedSampleBytes);
      this.lastSpeedSampleBytes = this.snapshot.downloadedBytes;
      this.lastSpeedSampleTime = now;

      if (deltaBytes > 0) {
        this.lastProgressAtMs = now;
      }

      if (deltaSec > 0) {
        const instantBps = deltaBytes / deltaSec;
        const nextSpeedBps =
          this.snapshot.speedBps === 0
            ? instantBps
            : EMA_ALPHA * instantBps + (1 - EMA_ALPHA) * this.snapshot.speedBps;
        const stalledLongEnough =
          this.lastProgressAtMs > 0 && now - this.lastProgressAtMs >= SPEED_STALL_DECAY_MS;
        if (deltaBytes === 0 && (stalledLongEnough || nextSpeedBps < SPEED_NOISE_FLOOR_BPS)) {
          this.snapshot.speedBps = 0;
        } else {
          this.snapshot.speedBps = nextSpeedBps;
        }
        if (this.snapshot.totalBytes > 0 && this.snapshot.speedBps > 0) {
          const remaining = Math.max(0, this.snapshot.totalBytes - this.snapshot.downloadedBytes);
          this.snapshot.etaSeconds = remaining / this.snapshot.speedBps;
        } else {
          this.snapshot.etaSeconds = null;
        }
        this.snapshot.updatedAt = Date.now();
        const limitBps = this.rateLimiter?.getLimit() ?? 0;
        this.log?.sample(limitBps);
        if (this.activeDownloadSignal && this.snapshot.supportsRange && this.snapshot.totalBytes > 0) {
          const hasPendingWork = this.hasPendingOrStealableWork();
          const hasRecentProgress =
            this.lastProgressAtMs > 0 && now - this.lastProgressAtMs < SPEED_STALL_DECAY_MS;
          const prevTargetThreads = this.controller.getTargetThreads();
          const targetThreads = this.controller.onSample(this.snapshot.speedBps, {
            activeWorkers: this.activeWorkerCount,
            hasPendingWork,
            speedLimited: limitBps > 0,
            hasRecentProgress
          });
          if (targetThreads !== prevTargetThreads) {
            this.log?.record('concurrency', {
              reason: targetThreads > prevTargetThreads ? 'ramp_up' : 'probe_rollback',
              previousTarget: prevTargetThreads, targetThreads
            });
          }
          if (targetThreads > this.activeWorkerCount && hasPendingWork) {
            const pendingSegments = this.snapshot.segments.filter((s) => s.state === 'pending').length;
            const stealableSlots = this.snapshot.segments.reduce((acc, s) => {
              if (s.state !== 'active') return acc;
              const remaining = s.end - (s.start + s.downloaded) + 1;
              return acc + (remaining >= this.minSplitRemaining * 2 ? 1 : 0);
            }, 0);
            if (pendingSegments > 0 || targetThreads > prevTargetThreads) {
              const maxNew =
                pendingSegments > 0
                  ? pendingSegments + Math.max(0, targetThreads - prevTargetThreads)
                  : Math.min(stealableSlots, Math.max(1, targetThreads - prevTargetThreads));
              if (maxNew > 0) {
                this.ensureWorkers(this.activeDownloadSignal, maxNew);
              }
            } else if (
              stealableSlots > 0 &&
              now - this.downloadStartedAtMs >= 1500 &&
              now - this.lastStealScaleAtMs >= 1500
            ) {
              this.lastStealScaleAtMs = now;
              const maxNew = Math.min(stealableSlots, targetThreads - this.activeWorkerCount, 4);
              if (maxNew > 0) {
                this.ensureWorkers(this.activeDownloadSignal, maxNew);
              }
            }
          }
        }
        this.emitSnapshot(false);
      }
    }, SPEED_SAMPLE_INTERVAL_MS);
    this.speedTimer.unref?.();
  }

  private stopSpeedSampler(): void {
    if (this.speedTimer !== null) {
      clearInterval(this.speedTimer);
      this.speedTimer = null;
      this.log?.sample(this.rateLimiter?.getLimit() ?? 0, true);
    }
  }

  private wakeWorkers(): void {
    if (this.workWaiters.size === 0) return;
    const waiters = [...this.workWaiters];
    this.workWaiters.clear();
    for (const wake of waiters) {
      wake();
    }
  }

  private waitForWork(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.intent !== 'run' || this.fatalError) {
      return Promise.resolve();
    }
    return new Promise((resolvePromise) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        this.workWaiters.delete(done);
        resolvePromise();
      };
      const timer = setTimeout(done, 500);
      timer.unref?.();
      this.workWaiters.add(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  private startWatchdog(): void {
    this.stopWatchdog();
    const intervalMs = Math.min(500, Math.max(15, Math.floor(this.requestTimeoutMs / 4)));
    this.watchdogTimer = setInterval(() => {
      this.runWatchdogTick();
    }, intervalMs);
    this.watchdogTimer.unref?.();
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.activeStreams.clear();
    this.segmentSpeeds.clear();
  }

  private runWatchdogTick(): void {
    if (this.activeStreams.size === 0 || this.intent !== 'run' || this.fatalError) return;

    const now = performance.now();
    const isRateLimited = (this.rateLimiter?.getLimit() ?? 0) > 0;
    const monitors = [...this.activeStreams.values()];
    const sampledSpeeds: number[] = [];

    // Pass 1: idle timeouts + per-stream EWMA speed updates
    for (const m of monitors) {
      m.maybeFlushAged?.();
      if (m.isPaused()) {
        // Do not advance idle clock or decay EWMA while intentionally paused for disk backpressure or rate limiting.
        m.lastActivityAt = now;
        m.lastSampleTime = now;
        m.lastSampleBytes = m.getBytes();
        continue;
      }

      if (this.requestTimeoutMs > 0 && now - m.lastActivityAt >= this.requestTimeoutMs) {
        m.triggerIdleTimeout();
        continue;
      }

      const dtMs = now - m.lastSampleTime;
      if (dtMs >= 450) {
        const currentBytes = m.getBytes();
        const deltaBytes = Math.max(0, currentBytes - m.lastSampleBytes);
        const instantBps = (deltaBytes * 1000) / dtMs;
        m.ewmaBps = m.hasSpeedSample
          ? STREAM_SPEED_ALPHA * instantBps + (1 - STREAM_SPEED_ALPHA) * m.ewmaBps
          : instantBps;
        m.hasSpeedSample = true;
        m.lastSampleBytes = currentBytes;
        m.lastSampleTime = now;
      }

      if (m.hasSpeedSample && m.ewmaBps > 0 && now - m.startedAt >= this.slowStreamGraceMs / 2) {
        sampledSpeeds.push(m.ewmaBps);
      }
    }

    // Sync per-segment speeds for speed-aware work stealing
    this.segmentSpeeds.clear();
    for (const m of this.activeStreams.values()) {
      if (m.segmentIndex !== undefined && m.hasSpeedSample) {
        this.segmentSpeeds.set(m.segmentIndex, m.ewmaBps);
      }
    }

    // Pass 2: slow-stream recycling when multiple streams are active and not rate-limited
    if (isRateLimited || this.activeStreams.size < 2) return;
    const medianBps = computeMedian(sampledSpeeds);
    const earlyStallThresholdMs =
      this.requestTimeoutMs >= 4000
        ? Math.min(SLOW_STREAM_STALL_MS, Math.floor(this.requestTimeoutMs * 0.6))
        : Number.POSITIVE_INFINITY;

    for (const m of monitors) {
      if (!this.activeStreams.has(m.key)) continue;
      if (!m.canRecycle() || m.isPaused()) continue;
      if (now - m.startedAt < this.slowStreamGraceMs) continue;
      if (m.getRemaining() < SLOW_STREAM_MIN_REMAINING_BYTES) continue;

      if (now - m.lastActivityAt >= earlyStallThresholdMs) {
        m.triggerSlowRecycle(`Slow stream stalled for ${Math.round(now - m.lastActivityAt)}ms`);
        continue;
      }

      if (
        m.hasSpeedSample &&
        medianBps >= SLOW_STREAM_MEDIAN_FLOOR_BPS &&
        m.ewmaBps < Math.min(medianBps * SLOW_STREAM_RATIO, SLOW_STREAM_ABSOLUTE_CAP_BPS)
      ) {
        m.triggerSlowRecycle(
          `Slow stream recycled (${Math.round(m.ewmaBps)} B/s vs median ${Math.round(medianBps)} B/s)`
        );
      }
    }
  }

  private isCompleted(): boolean {
    return this.snapshot.status === 'completed';
  }

  private emitSnapshot(force: boolean, error?: unknown): void {
    if (force) this.log?.record(this.snapshot.status, {
      limitBps: this.rateLimiter?.getLimit() ?? 0,
      targetThreads: this.snapshot.status === 'downloading' ? this.controller.getTargetThreads() : undefined,
      error
    });
    if (!this.onSnapshot) return;
    const now = Date.now();
    if (!force && now - this.lastProgressEmitMs < PROGRESS_EMIT_INTERVAL_MS) {
      return;
    }
    this.lastProgressEmitMs = now;
    this.onSnapshot(this.getSnapshot());
  }
}
