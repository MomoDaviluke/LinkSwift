import { existsSync } from 'node:fs';
import { mkdir, open, rename, stat, unlink, type FileHandle } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { clamp, resolveUniqueName, sanitizeFilename } from '../../shared/format';
import type { DownloadTaskSnapshot, SegmentProgress } from '../../shared/types';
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
  probeUrl,
  validateHttpUrl,
  type ProbeResult
} from './probe';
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
  rateLimiter?: TokenBucketRateLimiter;
  onSnapshot?: (snapshot: DownloadTaskSnapshot) => void;
}

interface TaskMetaFile {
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
const DEFAULT_BASE_RETRY_DELAY_MS = 300;
const DEFAULT_META_FLUSH_INTERVAL_MS = 1000;
const PROGRESS_EMIT_INTERVAL_MS = 40;
const SPEED_SAMPLE_INTERVAL_MS = 250;
const EMA_ALPHA = 0.3;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const MAX_RENAME_RETRIES = 8;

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

function isRetryableError(err: unknown): boolean {
  if (isAbortError(err)) return false;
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
  private readonly rateLimiter?: TokenBucketRateLimiter;
  private readonly onSnapshot?: (snapshot: DownloadTaskSnapshot) => void;

  private partPath: string;
  private metaPath: string;
  private metaWriter: AtomicJsonWriter;

  private etag?: string;
  private lastModified?: string;

  // Confirmed on-disk byte counts per segment index (distinct from synchronously reserved seg.downloaded)
  private readonly persistedDownloaded = new Map<number, number>();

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

  constructor(initialSnapshot: DownloadTaskSnapshot, options: TaskRunnerOptions = {}) {
    this.snapshot = cloneSnapshot(initialSnapshot);
    this.snapshot.filename = sanitizeFilename(this.snapshot.filename || 'download');
    this.snapshot.threads = clamp(Math.floor(this.snapshot.threads || 1), 1, 16);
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
    this.rateLimiter = options.rateLimiter;
    this.onSnapshot = options.onSnapshot;

    this.partPath = getTaskPartPath(this.snapshot.saveDir, this.snapshot.filename, this.snapshot.id);
    this.metaPath = getTaskMetaPath(this.snapshot.saveDir, this.snapshot.filename, this.snapshot.id);
    this.metaWriter = new AtomicJsonWriter(this.metaPath);

    for (const seg of this.snapshot.segments) {
      this.persistedDownloaded.set(seg.index, seg.downloaded);
    }
  }

  getSnapshot(): DownloadTaskSnapshot {
    return cloneSnapshot(this.snapshot);
  }

  updateUrl(newUrl: string, newHeaders?: Record<string, string>): void {
    validateHttpUrl(newUrl);
    this.snapshot.url = newUrl;
    this.snapshot.finalUrl = undefined;
    if (newHeaders !== undefined) {
      this.snapshot.headers = { ...newHeaders };
    }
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

      const resumeState = await this.loadValidResumeState();
      let openingExistingPart = false;

      if (resumeState && resumeState.url === this.snapshot.url && resumeState.finalUrl) {
        // Same URL + valid .meta.json & .part -> resume directly without redundant probe
        this.applyResumeState(resumeState, resumeState.finalUrl);
        openingExistingPart = true;
      } else {
        this.snapshot.status = 'probing';
        this.snapshot.errorMessage = undefined;
        this.snapshot.updatedAt = Date.now();
        this.emitSnapshot(true);

        const probe = await this.probeWithRetry(signal);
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

      // Open .part file ('r+' for resume with ENOENT fallback to fresh 'w+')
      if (openingExistingPart) {
        try {
          this.fh = await open(this.partPath, 'r+');
        } catch (openErr) {
          const code = (openErr as NodeJS.ErrnoException | null)?.code;
          if (code !== 'ENOENT') {
            throw openErr;
          }
          // .part vanished during probe -> reset progress and start fresh
          this.resetSegmentsForFreshDownload();
          this.fh = await open(this.partPath, 'w+');
        }
      } else {
        this.fh = await open(this.partPath, 'w+');
      }

      this.snapshot.status = 'downloading';
      this.snapshot.errorMessage = undefined;
      this.snapshot.updatedAt = Date.now();
      this.startSpeedSampler();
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

      await this.waitAndCloseFileHandle(true);
      this.normalizeActiveSegmentsToPending();

      if (err instanceof DownloadHttpError && err.code === 'LINK_EXPIRED') {
        await this.persistMetaNow().catch(() => undefined);
        this.snapshot.status = 'expired';
        this.snapshot.errorMessage = err.message;
        this.snapshot.speedBps = 0;
        this.snapshot.etaSeconds = null;
        this.snapshot.updatedAt = Date.now();
        this.emitSnapshot(true);
        return this.getSnapshot();
      }

      await this.persistMetaNow().catch(() => undefined);
      this.snapshot.status = 'error';
      this.snapshot.errorMessage = err instanceof Error ? err.message : String(err);
      this.snapshot.speedBps = 0;
      this.snapshot.etaSeconds = null;
      this.snapshot.updatedAt = Date.now();
      this.emitSnapshot(true);
      return this.getSnapshot();
    }
  }

  private async handleInterrupted(hasOpenedPart: boolean): Promise<DownloadTaskSnapshot> {
    this.stopSpeedSampler();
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

  private async finalizeCompleted(): Promise<DownloadTaskSnapshot> {
    this.stopSpeedSampler();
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
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (signal.aborted || this.intent !== 'run') {
        throw createAbortError(signal.reason);
      }
      try {
        return await probeUrl(this.snapshot.url, this.snapshot.headers, {
          signal,
          maxRedirects: this.maxRedirects,
          timeoutMs: this.probeTimeoutMs
        });
      } catch (err) {
        lastError = err;
        if (!isRetryableError(err) || attempt === this.maxRetries) {
          throw err;
        }
        const delay = this.baseRetryDelayMs * 2 ** attempt;
        await sleepInterruptible(delay, signal);
      }
    }
    throw lastError;
  }

  private async runMultiSegmentDownload(signal: AbortSignal): Promise<void> {
    const workerCount = clamp(this.snapshot.threads, 1, 16);
    const workers: Array<Promise<void>> = [];

    for (let i = 0; i < workerCount; i++) {
      workers.push(this.workerLoop(signal));
    }

    await Promise.all(workers);
  }

  private async workerLoop(signal: AbortSignal): Promise<void> {
    while (this.intent === 'run' && !signal.aborted && !this.fatalError) {
      let seg = this.snapshot.segments.find((s) => s.state === 'pending') ?? null;
      if (!seg) {
        seg = stealSegment(this.snapshot.segments, this.minSplitRemaining);
        if (seg) {
          this.persistedDownloaded.set(seg.index, 0);
        }
      }
      if (!seg) {
        return;
      }

      // Synchronously claim segment before awaiting I/O
      seg.state = 'active';
      this.emitSnapshot(false);

      try {
        await this.downloadSegmentWithRetry(seg, signal);
      } catch (err) {
        if (this.intent !== 'run' || signal.aborted) {
          if (seg.state === 'active') {
            seg.state = 'pending';
          }
          return;
        }
        seg.state = 'error';
        if (!this.fatalError) {
          this.fatalError = err;
          this.runAbortController?.abort();
        }
        return;
      }
    }
  }

  private async downloadSegmentWithRetry(seg: SegmentProgress, signal: AbortSignal): Promise<void> {
    const downloadUrl = this.snapshot.finalUrl ?? this.snapshot.url;
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (signal.aborted || this.intent !== 'run' || this.fatalError) {
        throw createAbortError(signal.reason);
      }

      const confirmedBeforeAttempt = this.persistedDownloaded.get(seg.index) ?? 0;
      seg.downloaded = confirmedBeforeAttempt;
      this.recalcDownloadedBytes();
      const startOffset = seg.start + confirmedBeforeAttempt;
      if (startOffset > seg.end) {
        seg.state = 'done';
        this.emitSnapshot(false);
        return;
      }

      try {
        await this.streamSegmentOnce(seg, downloadUrl, startOffset, signal);
        const confirmed = this.persistedDownloaded.get(seg.index) ?? 0;
        if (seg.start + confirmed > seg.end) {
          seg.state = 'done';
          this.emitSnapshot(false);
          return;
        }
        throw new Error(`Segment ${seg.index} stream closed prematurely`);
      } catch (err) {
        lastError = err;
        if (err instanceof DownloadHttpError && err.code === 'LINK_EXPIRED') {
          throw err;
        }
        if (signal.aborted || this.intent !== 'run' || this.fatalError) {
          throw err;
        }
        if (!isRetryableError(err) || attempt === this.maxRetries) {
          throw err;
        }
        const delay = this.baseRetryDelayMs * 2 ** attempt;
        await sleepInterruptible(delay, signal);
      }
    }

    throw lastError;
  }

  private async streamSegmentOnce(
    seg: SegmentProgress,
    downloadUrl: string,
    startOffset: number,
    signal: AbortSignal
  ): Promise<void> {
    const fh = this.fh;
    if (!fh) {
      throw new Error('File handle is not open');
    }

    const scopedHeaders = filterHeadersForOrigin(
      this.snapshot.headers,
      this.snapshot.url,
      downloadUrl
    );
    const reqHeaders: Record<string, string> = {
      ...scopedHeaders,
      Range: `bytes=${startOffset}-${seg.end}`
    };

    const { req, res, statusCode } = await openHttpStream(downloadUrl, reqHeaders, {
      signal,
      maxRedirects: this.maxRedirects,
      timeoutMs: this.requestTimeoutMs
    });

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

    if (statusCode === 403 || statusCode === 410) {
      destroyHttpStream(req, res);
      throw new DownloadHttpError(
        `HTTP ${statusCode}: download link expired or forbidden`,
        statusCode,
        'LINK_EXPIRED'
      );
    }

    if (statusCode >= 400) {
      destroyHttpStream(req, res);
      throw new DownloadHttpError(`HTTP ${statusCode}`, statusCode, 'HTTP_ERROR');
    }

    if (statusCode !== 206 && !(statusCode === 200 && startOffset === 0)) {
      destroyHttpStream(req, res);
      throw new DownloadHttpError(
        `Unexpected HTTP ${statusCode} for range bytes=${startOffset}-${seg.end}`,
        statusCode,
        'HTTP_ERROR'
      );
    }

    return await new Promise<void>((resolvePromise, reject) => {
      let settled = false;
      let streamReachedEnd = false;
      let endedNormally = false;
      let writeFailed = false;
      let diskWriteError: unknown = null;
      let streamError: unknown = null;
      let pendingChunks = 0;
      let segWriteChain: Promise<void> = Promise.resolve();
      let chunkPipeline: Promise<void> = Promise.resolve();
      let idleTimer: ReturnType<typeof setTimeout> | null = null;

      const clearIdleTimer = (): void => {
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };

      const armIdleTimer = (): void => {
        clearIdleTimer();
        if (settled || streamReachedEnd || this.requestTimeoutMs <= 0) return;
        if (pendingChunks > 0 || res.isPaused()) return;
        idleTimer = setTimeout(() => {
          if (settled || streamReachedEnd || signal.aborted || streamError || writeFailed) return;
          if (pendingChunks > 0 || res.isPaused()) return;
          streamError = new Error(
            `Download stream idle timeout after ${this.requestTimeoutMs}ms`
          );
          destroyHttpStream(req, res);
          finish();
        }, this.requestTimeoutMs);
      };

      const onAbort = (): void => {
        clearIdleTimer();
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
        clearIdleTimer();
        signal.removeEventListener('abort', onAbort);
        req.removeListener('error', onReqError);

        void chunkPipeline.finally(() => {
          const confirmed = this.persistedDownloaded.get(seg.index) ?? 0;
          seg.downloaded = confirmed;
          this.recalcDownloadedBytes();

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

      signal.addEventListener('abort', onAbort, { once: true });
      req.on('error', onReqError);

      res.on('data', (rawChunk: Buffer) => {
        clearIdleTimer();
        if (signal.aborted || streamReachedEnd || streamError || writeFailed) {
          destroyHttpStream(req, res);
          return;
        }

        res.pause();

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
        this.recalcDownloadedBytes();
        pendingChunks++;

        // Stop accepting further network data synchronously as soon as segment boundary is reached
        if (reachedEnd) {
          streamReachedEnd = true;
          destroyHttpStream(req, res);
        }

        const prevWrite = segWriteChain;
        const writeTask = prevWrite.then(async () => {
          if (writeFailed) {
            // Short-circuit queued writes after an earlier failure so no out-of-order holes occur
            seg.downloaded = Math.max(0, seg.downloaded - slice.length);
            this.recalcDownloadedBytes();
            throw diskWriteError ?? new Error('Skipped queued write after prior disk failure');
          }
          try {
            await writeFullBuffer(fh, slice, writeOffset);
            const prevPersisted = this.persistedDownloaded.get(seg.index) ?? 0;
            this.persistedDownloaded.set(seg.index, prevPersisted + slice.length);
            this.maybeScheduleMetaFlush();
            this.emitSnapshot(false);
          } catch (err) {
            writeFailed = true;
            if (!diskWriteError) {
              diskWriteError = err;
            }
            seg.downloaded = Math.max(0, seg.downloaded - slice.length);
            this.recalcDownloadedBytes();
            throw err;
          }
        });
        segWriteChain = writeTask.catch(() => undefined);
        this.trackWrite(writeTask);

        chunkPipeline = chunkPipeline
          .then(async () => {
            try {
              await writeTask;
              if (this.rateLimiter && !signal.aborted) {
                await this.rateLimiter.consume(slice.length, signal);
              }
            } finally {
              pendingChunks = Math.max(0, pendingChunks - 1);
            }
            if (
              pendingChunks === 0 &&
              !streamReachedEnd &&
              !signal.aborted &&
              !res.destroyed &&
              !streamError &&
              !writeFailed
            ) {
              res.resume();
              armIdleTimer();
            }
          })
          .catch((err) => {
            if (writeFailed && diskWriteError) {
              streamError = diskWriteError;
            } else if (!streamError && !streamReachedEnd) {
              streamError = err;
            }
            destroyHttpStream(req, res);
          });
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

      armIdleTimer();
    });
  }

  private async runSingleStreamDownload(signal: AbortSignal): Promise<void> {
    const downloadUrl = this.snapshot.finalUrl ?? this.snapshot.url;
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

      try {
        await this.streamSingleOnce(downloadUrl, signal);
        return;
      } catch (err) {
        lastError = err;
        if (err instanceof DownloadHttpError && err.code === 'LINK_EXPIRED') {
          throw err;
        }
        if (signal.aborted || this.intent !== 'run') {
          throw err;
        }
        if (!isRetryableError(err) || attempt === this.maxRetries) {
          throw err;
        }
        const delay = this.baseRetryDelayMs * 2 ** attempt;
        await sleepInterruptible(delay, signal);
      }
    }

    throw lastError;
  }

  private async streamSingleOnce(downloadUrl: string, signal: AbortSignal): Promise<void> {
    const fh = this.fh;
    if (!fh) {
      throw new Error('File handle is not open');
    }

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

    const { req, res, statusCode } = await openHttpStream(downloadUrl, reqHeaders, {
      signal,
      maxRedirects: this.maxRedirects,
      timeoutMs: this.requestTimeoutMs
    });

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

    if (statusCode === 403 || statusCode === 410) {
      destroyHttpStream(req, res);
      throw new DownloadHttpError(
        `HTTP ${statusCode}: download link expired or forbidden`,
        statusCode,
        'LINK_EXPIRED'
      );
    }

    // Only accept 2xx responses (reject 302 without Location, 304, 4xx, 5xx, etc.)
    if (statusCode < 200 || statusCode >= 300) {
      destroyHttpStream(req, res);
      throw new DownloadHttpError(`HTTP ${statusCode}`, statusCode, 'HTTP_ERROR');
    }

    return await new Promise<void>((resolvePromise, reject) => {
      let settled = false;
      let endedNormally = false;
      let writeFailed = false;
      let diskWriteError: unknown = null;
      let streamError: unknown = null;
      let pendingChunks = 0;
      let writeOffset = 0;
      let confirmedBytes = 0;
      let writeChain: Promise<void> = Promise.resolve();
      let chunkPipeline: Promise<void> = Promise.resolve();
      let idleTimer: ReturnType<typeof setTimeout> | null = null;

      const clearIdleTimer = (): void => {
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };

      const armIdleTimer = (): void => {
        clearIdleTimer();
        if (settled || this.requestTimeoutMs <= 0) return;
        if (pendingChunks > 0 || res.isPaused()) return;
        idleTimer = setTimeout(() => {
          if (settled || signal.aborted || streamError || writeFailed) return;
          if (pendingChunks > 0 || res.isPaused()) return;
          streamError = new Error(
            `Download stream idle timeout after ${this.requestTimeoutMs}ms`
          );
          destroyHttpStream(req, res);
          finish();
        }, this.requestTimeoutMs);
      };

      const onAbort = (): void => {
        clearIdleTimer();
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
        clearIdleTimer();
        signal.removeEventListener('abort', onAbort);
        req.removeListener('error', onReqError);

        void chunkPipeline.finally(() => {
          this.snapshot.downloadedBytes = confirmedBytes;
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
        clearIdleTimer();
        if (signal.aborted || streamError || writeFailed) {
          destroyHttpStream(req, res);
          return;
        }

        res.pause();
        const chunkOffset = writeOffset;
        writeOffset += rawChunk.length;
        this.snapshot.downloadedBytes = writeOffset;
        pendingChunks++;

        const prevWrite = writeChain;
        const writeTask = prevWrite.then(async () => {
          if (writeFailed) {
            this.snapshot.downloadedBytes = Math.max(
              0,
              this.snapshot.downloadedBytes - rawChunk.length
            );
            throw diskWriteError ?? new Error('Skipped queued write after prior disk failure');
          }
          try {
            await writeFullBuffer(fh, rawChunk, chunkOffset);
            confirmedBytes += rawChunk.length;
            this.emitSnapshot(false);
          } catch (err) {
            writeFailed = true;
            if (!diskWriteError) {
              diskWriteError = err;
            }
            this.snapshot.downloadedBytes = Math.max(
              0,
              this.snapshot.downloadedBytes - rawChunk.length
            );
            throw err;
          }
        });
        writeChain = writeTask.catch(() => undefined);
        this.trackWrite(writeTask);

        chunkPipeline = chunkPipeline
          .then(async () => {
            try {
              await writeTask;
              if (this.rateLimiter && !signal.aborted) {
                await this.rateLimiter.consume(rawChunk.length, signal);
              }
            } finally {
              pendingChunks = Math.max(0, pendingChunks - 1);
            }
            if (
              pendingChunks === 0 &&
              !signal.aborted &&
              !res.destroyed &&
              !streamError &&
              !writeFailed
            ) {
              res.resume();
              armIdleTimer();
            }
          })
          .catch((err) => {
            if (writeFailed && diskWriteError) {
              streamError = diskWriteError;
            } else if (!streamError) {
              streamError = err;
            }
            destroyHttpStream(req, res);
          });
      });

      res.on('error', (err) => {
        if (!signal.aborted && !streamError) {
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

      armIdleTimer();
    });
  }

  private resetSegmentsForFreshDownload(): void {
    this.snapshot.downloadedBytes = 0;
    this.persistedDownloaded.clear();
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
    this.snapshot.segments = meta.segments.map((seg) => {
      const size = seg.end - seg.start + 1;
      const isDone = seg.downloaded >= size;
      this.persistedDownloaded.set(seg.index, seg.downloaded);
      return {
        index: seg.index,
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
    if (this.snapshot.segments.length === 0) return;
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
      url: this.snapshot.url,
      finalUrl: this.snapshot.finalUrl,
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
    this.lastSpeedSampleBytes = this.snapshot.downloadedBytes;
    this.lastSpeedSampleTime = performance.now();
    this.speedTimer = setInterval(() => {
      const now = performance.now();
      const deltaSec = (now - this.lastSpeedSampleTime) / 1000;
      const deltaBytes = Math.max(0, this.snapshot.downloadedBytes - this.lastSpeedSampleBytes);
      this.lastSpeedSampleBytes = this.snapshot.downloadedBytes;
      this.lastSpeedSampleTime = now;

      if (deltaSec > 0) {
        const instantBps = deltaBytes / deltaSec;
        this.snapshot.speedBps =
          this.snapshot.speedBps === 0
            ? instantBps
            : EMA_ALPHA * instantBps + (1 - EMA_ALPHA) * this.snapshot.speedBps;
        if (this.snapshot.totalBytes > 0 && this.snapshot.speedBps > 0) {
          const remaining = Math.max(0, this.snapshot.totalBytes - this.snapshot.downloadedBytes);
          this.snapshot.etaSeconds = remaining / this.snapshot.speedBps;
        } else {
          this.snapshot.etaSeconds = null;
        }
        this.snapshot.updatedAt = Date.now();
        this.emitSnapshot(false);
      }
    }, SPEED_SAMPLE_INTERVAL_MS);
    this.speedTimer.unref?.();
  }

  private stopSpeedSampler(): void {
    if (this.speedTimer !== null) {
      clearInterval(this.speedTimer);
      this.speedTimer = null;
    }
  }

  private isCompleted(): boolean {
    return this.snapshot.status === 'completed';
  }

  private emitSnapshot(force: boolean): void {
    if (!this.onSnapshot) return;
    const now = Date.now();
    if (!force && now - this.lastProgressEmitMs < PROGRESS_EMIT_INTERVAL_MS) {
      return;
    }
    this.lastProgressEmitMs = now;
    this.onSnapshot(this.getSnapshot());
  }
}
