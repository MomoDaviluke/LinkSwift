import { decryptTask, encryptTask, STATE_PREFIX } from './download-state';
import { DownloadLog } from './download-log';
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveArchiveSaveDir } from '../../shared/archive-path';
import { clamp, MAX_DOWNLOAD_THREADS, sanitizeFilename } from '../../shared/format';
import { applyPanAcceleration, sanitizeDownloadSourceRef } from '../../shared/pan-acceleration';
import type {
  DownloadStatus,
  DownloadTaskSnapshot,
  DownloadTelemetryPayload,
  EnqueueDownloadInput,
  SegmentProgress,
  UpdateTaskUrlInput
} from '../../shared/types';
import { redactSensitiveHeaders, scrubUrlSecrets } from '../clipboard-watcher';
import { AtomicJsonWriter, readJsonSafe } from '../store/atomic-json';
import type { LinkTrace } from '../pan/link-diagnostics';
import type { DownloadManagerSettingsPatch, IDownloadEngine, LinkOutcome } from './engine-interface';
import { destroyDownloadAgents, extractFilenameFromUrl, validateHttpUrl } from './probe';
import { TokenBucketRateLimiter } from './rate-limiter';
import { getTaskMetaPath, getTaskPartPath, TaskRunner } from './task-runner';

async function removeDownloadFile(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('无法删除本地文件，请检查文件占用或权限后重试。');
    }
  }
}

export type { DownloadManagerSettingsPatch } from './engine-interface';

export interface DownloadManagerOptions {
  stateFilePath: string;
  stateKey?: string;
  logDir?: string;
  defaultDownloadDir: string;
  defaultThreads: number;
  maxConcurrentTasks: number;
  speedLimitBps: number;
  adaptiveConcurrency?: boolean;
  archiveByPan?: boolean;
  minChunkBytes?: number;
  minSplitRemaining?: number;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  telemetryIntervalMs?: number;
  onTelemetry?: (payload: DownloadTelemetryPayload) => void;
}

const VALID_STATUSES = new Set<DownloadStatus>([
  'queued',
  'probing',
  'downloading',
  'paused',
  'merging',
  'completed',
  'error',
  'expired',
  'canceled'
]);
const ACTIVE_STATUSES = new Set<DownloadStatus>(['probing', 'downloading', 'merging']);
const PAUSABLE_STATUSES = new Set<DownloadStatus>(['queued', 'probing', 'downloading', 'merging']);
const INTERRUPTED_STATUSES = new Set<DownloadStatus>(['downloading', 'probing', 'queued', 'merging']);
const VALID_SEG_STATES = new Set<SegmentProgress['state']>(['pending', 'active', 'done', 'error']);
const DEFAULT_TELEMETRY_INTERVAL_MS = 250;
const MIN_CONCURRENT_TASKS = 1;
const MAX_CONCURRENT_TASKS = 5;

function normalizeMaxConcurrent(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return clamp(Math.floor(value), MIN_CONCURRENT_TASKS, MAX_CONCURRENT_TASKS);
}

function normalizeThreads(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return clamp(Math.floor(value), 1, MAX_DOWNLOAD_THREADS);
}

function sanitizeHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') {
      out[k] = v;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[k] = String(v);
    }
  }
  return out;
}

function sanitizeSegments(raw: unknown): SegmentProgress[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: SegmentProgress[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const seg = item as Record<string, unknown>;
    const index = typeof seg.index === 'number' && Number.isFinite(seg.index) ? Math.floor(seg.index) : out.length;
    const start = typeof seg.start === 'number' && Number.isFinite(seg.start) ? Math.floor(seg.start) : -1;
    const end = typeof seg.end === 'number' && Number.isFinite(seg.end) ? Math.floor(seg.end) : -1;
    const downloaded =
      typeof seg.downloaded === 'number' && Number.isFinite(seg.downloaded)
        ? Math.max(0, Math.floor(seg.downloaded))
        : 0;
    const state =
      typeof seg.state === 'string' && VALID_SEG_STATES.has(seg.state as SegmentProgress['state'])
        ? (seg.state as SegmentProgress['state'])
        : 'pending';
    if (start < 0 || end < start) continue;
    out.push({
      index,
      start,
      end,
      downloaded: Math.min(downloaded, end - start + 1),
      state
    });
  }
  return out;
}

const MAX_MIRROR_URLS = 16;

function normalizeMirrorUrls(raw?: unknown): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    try {
      validateHttpUrl(trimmed);
    } catch {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_MIRROR_URLS) break;
  }
  return out.length > 0 ? out : undefined;
}

function cloneTask(task: DownloadTaskSnapshot): DownloadTaskSnapshot {
  return {
    ...task,
    headers: sanitizeHeaders(task.headers),
    mirrorUrls: Array.isArray(task.mirrorUrls) ? [...task.mirrorUrls] : undefined,
    sourceRef: task.sourceRef ? { ...task.sourceRef } : undefined,
    segments: Array.isArray(task.segments) ? task.segments.map((seg) => ({ ...seg })) : []
  };
}

function redactTaskForDisk(task: DownloadTaskSnapshot): DownloadTaskSnapshot {
  const cloned = cloneTask(task);
  const { headers, changed: headersChanged } = redactSensitiveHeaders(cloned.headers);
  if (headersChanged) {
    cloned.headers = headers;
  }
  cloned.url = scrubUrlSecrets(cloned.url);
  if (cloned.finalUrl !== undefined) {
    cloned.finalUrl = scrubUrlSecrets(cloned.finalUrl);
  }
  if (cloned.mirrorUrls !== undefined) {
    cloned.mirrorUrls = cloned.mirrorUrls.map(scrubUrlSecrets);
  }
  return cloned;
}

export class DownloadManager implements IDownloadEngine {
  private readonly stateWriter: AtomicJsonWriter;
  private readonly rateLimiter: TokenBucketRateLimiter;
  private readonly minChunkBytes?: number;
  private readonly minSplitRemaining?: number;
  private readonly maxRetries?: number;
  private readonly baseRetryDelayMs?: number;
  private readonly telemetryIntervalMs: number;
  private readonly onTelemetry?: (payload: DownloadTelemetryPayload) => void;

  private defaultDownloadDir: string;
  private defaultThreads: number;
  private maxConcurrentTasks: number;
  private adaptiveConcurrency: boolean;
  private archiveByPan: boolean;

  private readonly stateKey?: Buffer;
  private readonly lockedRecords: string[] = [];
  private readonly tasks = new Map<string, DownloadTaskSnapshot>();
  private readonly preferSuggestedById = new Map<string, boolean>();
  private readonly queue: string[] = [];
  private readonly activeRunners = new Map<string, TaskRunner>();
  private readonly taskLocks = new Map<string, Promise<void>>();

  private telemetryTimer: ReturnType<typeof setInterval> | null = null;
  private pausingAllCount = 0;
  private shuttingDown = false;

  readonly log?: DownloadLog;

  constructor(options: DownloadManagerOptions) {
    if (options.logDir) this.log = new DownloadLog(options.logDir);
    this.stateKey = options.stateKey ? Buffer.from(options.stateKey, 'base64') : undefined;
    this.stateWriter = new AtomicJsonWriter(options.stateFilePath);
    this.defaultDownloadDir = options.defaultDownloadDir;
    this.defaultThreads = normalizeThreads(options.defaultThreads, 8);
    this.maxConcurrentTasks = normalizeMaxConcurrent(options.maxConcurrentTasks, 2);
    this.adaptiveConcurrency = options.adaptiveConcurrency ?? true;
    this.archiveByPan = Boolean(options.archiveByPan);
    this.rateLimiter = new TokenBucketRateLimiter(
      typeof options.speedLimitBps === 'number' && Number.isFinite(options.speedLimitBps)
        ? options.speedLimitBps
        : 0
    );
    this.minChunkBytes = options.minChunkBytes;
    this.minSplitRemaining = options.minSplitRemaining;
    this.maxRetries = options.maxRetries;
    this.baseRetryDelayMs = options.baseRetryDelayMs;
    this.telemetryIntervalMs = Math.max(
      20,
      Math.floor(
        typeof options.telemetryIntervalMs === 'number' &&
          Number.isFinite(options.telemetryIntervalMs)
          ? options.telemetryIntervalMs
          : DEFAULT_TELEMETRY_INTERVAL_MS
      )
    );
    this.onTelemetry = options.onTelemetry;

    this.loadPersistedTasks(options.stateFilePath);
  }

  async enqueue(
    input: EnqueueDownloadInput,
    source: 'direct' | 'script' | 'browser' = 'direct',
    operation?: string
  ): Promise<DownloadTaskSnapshot> {
    if (this.shuttingDown) {
      throw new Error('DownloadManager is shutting down');
    }
    validateHttpUrl(input.url);

    const accelerated = applyPanAcceleration(input, this.defaultThreads);
    const now = Date.now();
    const id = randomUUID();
    const explicitSaveDir = accelerated.saveDir?.trim();
    const saveDir = explicitSaveDir
      ? explicitSaveDir
      : resolveArchiveSaveDir(this.defaultDownloadDir, accelerated.panId, this.archiveByPan);
    const explicitFilename = accelerated.filename?.trim();
    const rawName = explicitFilename || extractFilenameFromUrl(accelerated.url) || 'download';
    const filename = sanitizeFilename(rawName, 'download');
    const threads = normalizeThreads(accelerated.threads, this.defaultThreads);
    const mirrorUrls = normalizeMirrorUrls(accelerated.mirrorUrls);
    const sourceRef = sanitizeDownloadSourceRef(accelerated.sourceRef, accelerated.panId);
    const totalBytes =
      typeof accelerated.size === 'number' && Number.isFinite(accelerated.size) && accelerated.size >= 0
        ? Math.floor(accelerated.size)
        : -1;

    const snapshot: DownloadTaskSnapshot = {
      id,
      url: accelerated.url,
      source,
      filename,
      saveDir,
      targetPath: join(saveDir, filename),
      headers: sanitizeHeaders(accelerated.headers),
      panId: accelerated.panId,
      ...(sourceRef ? { sourceRef } : {}),
      ...(mirrorUrls ? { mirrorUrls } : {}),
      status: 'queued',
      totalBytes,
      downloadedBytes: 0,
      speedBps: 0,
      etaSeconds: null,
      threads,
      supportsRange: false,
      segments: [],
      controlEpoch: 0,
      createdAt: now,
      updatedAt: now
    };

    this.tasks.set(id, snapshot);
    this.log?.write(snapshot, 'queued', { source, operation, limitBps: this.rateLimiter.getLimit() });
    this.preferSuggestedById.set(id, !explicitFilename);
    this.queue.push(id);

    this.schedulePersist();
    this.emitTelemetry();
    this.schedule();

    return cloneTask(this.tasks.get(id)!);
  }

  pause(id: string): Promise<boolean> {
    return this.withTaskLock(id, async () => {
      const result = await this.pauseTaskUnlocked(id);
      if (result.changed) {
        this.schedulePersist();
        this.syncTelemetryTimer();
        this.emitTelemetry();
        this.schedule();
      }
      return result.ok;
    });
  }

  resume(id: string): Promise<boolean> {
    return this.withTaskLock(id, async () => {
      if (this.shuttingDown) return false;
      const task = this.tasks.get(id);
      if (!task || task.status !== 'paused') {
        return false;
      }

      task.controlEpoch = (task.controlEpoch ?? 0) + 1;
      task.status = 'queued';
      task.errorMessage = undefined;
      task.updatedAt = Date.now();
      if (!this.queue.includes(id)) {
        this.queue.push(id);
      }

      this.schedulePersist();
      this.emitTelemetry();
      this.schedule();
      return true;
    });
  }

  retry(id: string): Promise<boolean> {
    return this.withTaskLock(id, async () => {
      if (this.shuttingDown) return false;
      const task = this.tasks.get(id);
      if (!task) return false;

      if (task.status !== 'error' && task.status !== 'canceled' && task.status !== 'expired') {
        return false;
      }

      if (task.status === 'canceled') {
        task.downloadedBytes = 0;
        task.segments = [];
        task.supportsRange = false;
        task.finalUrl = undefined;
        task.completedAt = undefined;
      }

      task.controlEpoch = (task.controlEpoch ?? 0) + 1;
      task.status = 'queued';
      task.errorMessage = undefined;
      task.speedBps = 0;
      task.etaSeconds = null;
      task.updatedAt = Date.now();
      if (!this.queue.includes(id)) {
        this.queue.push(id);
      }

      this.schedulePersist();
      this.emitTelemetry();
      this.schedule();
      return true;
    });
  }

  updateUrlAndResume(input: UpdateTaskUrlInput): Promise<DownloadTaskSnapshot | null> {
    return this.withTaskLock(input.id, async () => {
      if (this.shuttingDown) return null;
      const task = this.tasks.get(input.id);
      if (!task || task.status === 'completed') return null;
      if (input.expectedStatus && task.status !== input.expectedStatus) return null;

      validateHttpUrl(input.url);
      this.removeFromQueue(input.id);

      const activeRunner = this.activeRunners.get(input.id);
      if (activeRunner) {
        const paused = await activeRunner.pause();
        if (this.activeRunners.get(input.id) === activeRunner) {
          this.activeRunners.delete(input.id);
        }
        if (this.tasks.has(input.id)) {
          this.tasks.set(input.id, paused);
        }
        if (paused.status === 'completed') {
          this.schedulePersist();
          this.syncTelemetryTimer();
          this.emitTelemetry();
          this.schedule();
          return null;
        }
      }

      if (this.shuttingDown) return null;

      const current = this.tasks.get(input.id);
      if (!current || current.status === 'completed') return null;
      if (input.expectedStatus && current.status !== input.expectedStatus) return null;

      if (current.status === 'canceled') {
        current.downloadedBytes = 0;
        current.segments = [];
        current.supportsRange = false;
        current.completedAt = undefined;
      }

      current.url = input.url;
      current.finalUrl = undefined;
      if (input.headers !== undefined) {
        current.headers = sanitizeHeaders(input.headers);
      }
      if (input.mirrorUrls !== undefined) {
        current.mirrorUrls = normalizeMirrorUrls(input.mirrorUrls);
      }
      current.errorMessage = undefined;
      current.status = 'queued';
      current.speedBps = 0;
      current.etaSeconds = null;
      current.updatedAt = Date.now();

      if (!this.queue.includes(input.id)) {
        this.queue.push(input.id);
      }

      this.schedulePersist();
      this.emitTelemetry();
      this.schedule();

      return cloneTask(this.tasks.get(input.id)!);
    });
  }

  cancel(id: string): Promise<boolean> {
    return this.withTaskLock(id, async () => {
      const task = this.tasks.get(id);
      if (!task) return false;

      if (task.status === 'completed') {
        return false;
      }
      if (task.status === 'canceled') {
        return true;
      }

      this.removeFromQueue(id);

      const runner = this.activeRunners.get(id);
      if (runner) {
        const finalSnap = await runner.cancel(true);
        if (this.activeRunners.get(id) === runner) {
          this.activeRunners.delete(id);
        }
        if (this.tasks.has(id)) {
          this.tasks.set(id, finalSnap);
        }
        this.schedulePersist();
        this.syncTelemetryTimer();
        this.emitTelemetry();
        this.schedule();
        // If task finished completing before cancel took effect, keep completed and return false
        return finalSnap.status !== 'completed';
      }

      task.status = 'canceled';
      this.log?.write(task, task.status);
      task.speedBps = 0;
      task.etaSeconds = null;
      task.updatedAt = Date.now();

      try {
        await this.cleanupTempFiles(task);
      } finally {
        this.schedulePersist();
        this.syncTelemetryTimer();
        this.emitTelemetry();
        this.schedule();
      }
      return true;
    });
  }

  remove(id: string, deleteFile = false): Promise<boolean> {
    return this.withTaskLock(id, async () => {
      const task = this.tasks.get(id);
      if (!task) return false;

      this.removeFromQueue(id);

      let latestTask = task;
      const runner = this.activeRunners.get(id);
      if (runner) {
        latestTask = await runner.cancel(false);
        if (this.activeRunners.get(id) === runner) {
          this.activeRunners.delete(id);
        }
      }

      // Check status after the runner settles. A merge may have finished during cancellation.
      if (latestTask.status !== 'completed') {
        try {
          await this.cleanupTempFiles(latestTask);
        } catch (error) {
          this.tasks.set(id, { ...latestTask, status: 'canceled', speedBps: 0, etaSeconds: null });
          this.schedulePersist();
          this.syncTelemetryTimer();
          this.emitTelemetry();
          this.schedule();
          throw error;
        }
      } else if (deleteFile && latestTask.targetPath) {
        await removeDownloadFile(latestTask.targetPath);
      }

      this.tasks.delete(id);
      this.preferSuggestedById.delete(id);

      this.schedulePersist();
      this.syncTelemetryTimer();
      this.emitTelemetry();
      this.schedule();
      return true;
    });
  }

  list(): DownloadTaskSnapshot[] {
    return Array.from(this.tasks.values(), (task) => cloneTask(task));
  }

  async clearCompleted(): Promise<number> {
    let removed = 0;
    for (const [id, task] of this.tasks.entries()) {
      if (task.status === 'completed') {
        this.tasks.delete(id);
        this.preferSuggestedById.delete(id);
        removed++;
      }
    }

    if (removed > 0) {
      this.schedulePersist();
      this.emitTelemetry();
    }
    return removed;
  }

  updateSettings(settings: DownloadManagerSettingsPatch): void {
    if (settings.defaultDownloadDir !== undefined && settings.defaultDownloadDir.trim()) {
      this.defaultDownloadDir = settings.defaultDownloadDir.trim();
    }
    if (settings.defaultThreads !== undefined) {
      this.defaultThreads = normalizeThreads(settings.defaultThreads, this.defaultThreads);
    }
    if (settings.maxConcurrentTasks !== undefined) {
      this.maxConcurrentTasks = normalizeMaxConcurrent(
        settings.maxConcurrentTasks,
        this.maxConcurrentTasks
      );
    }
    if (
      settings.speedLimitBps !== undefined &&
      typeof settings.speedLimitBps === 'number' &&
      Number.isFinite(settings.speedLimitBps)
    ) {
      this.rateLimiter.setLimit(settings.speedLimitBps);
    }
    if (typeof settings.adaptiveConcurrency === 'boolean') {
      this.adaptiveConcurrency = settings.adaptiveConcurrency;
    }
    if (typeof settings.archiveByPan === 'boolean') {
      this.archiveByPan = settings.archiveByPan;
    }
    this.schedule();
  }

  logLink(trace: LinkTrace, outcome: LinkOutcome): void {
    this.log?.link(trace, outcome);
  }

  async pauseAll(): Promise<number> {
    this.pausingAllCount++;
    let pausedCount = 0;
    try {
      pausedCount = await this.pauseAllTasksInternal();
      this.syncTelemetryTimer();
      this.emitTelemetry();
      await this.stateWriter.write(this.listForDisk());
      await this.stateWriter.flush();
      return pausedCount;
    } finally {
      this.pausingAllCount = Math.max(0, this.pausingAllCount - 1);
      if (!this.shuttingDown && this.pausingAllCount === 0) {
        this.schedule();
      }
    }
  }

  async resumeAll(): Promise<number> {
    if (this.shuttingDown) return 0;

    const candidateIds: string[] = [];
    for (const [id, task] of this.tasks.entries()) {
      if (task.status === 'paused') {
        candidateIds.push(id);
      }
    }

    let resumedCount = 0;
    await Promise.allSettled(
      candidateIds.map((id) =>
        this.withTaskLock(id, async () => {
          if (this.shuttingDown) return;
          const task = this.tasks.get(id);
          if (!task || task.status !== 'paused') return;

          task.controlEpoch = (task.controlEpoch ?? 0) + 1;
          task.status = 'queued';
          task.errorMessage = undefined;
          task.updatedAt = Date.now();
          if (!this.queue.includes(id)) {
            this.queue.push(id);
          }
          resumedCount++;
        })
      )
    );

    if (resumedCount > 0) {
      this.schedulePersist();
      this.emitTelemetry();
      this.schedule();
    }
    return resumedCount;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.stopTelemetryTimer();
    await this.pauseAllTasksInternal();
    this.stopTelemetryTimer();
    destroyDownloadAgents();
    await this.stateWriter.write(this.listForDisk());
    await this.stateWriter.flush();
    await this.log?.flush();
  }

  private async pauseAllTasksInternal(): Promise<number> {
    const targetIds = new Set<string>([...this.queue, ...this.activeRunners.keys()]);
    for (const [id, task] of this.tasks.entries()) {
      if (PAUSABLE_STATUSES.has(task.status)) {
        targetIds.add(id);
      }
    }
    this.queue.length = 0;

    let pausedCount = 0;
    await Promise.allSettled(
      Array.from(targetIds, (id) =>
        this.withTaskLock(id, async () => {
          const res = await this.pauseTaskUnlocked(id);
          if (res.ok && res.changed) {
            pausedCount++;
          }
        })
      )
    );
    return pausedCount;
  }

  private async pauseTaskUnlocked(id: string): Promise<{ ok: boolean; changed: boolean }> {
    const task = this.tasks.get(id);
    if (!task) return { ok: false, changed: false };

    if (task.status === 'paused') {
      return { ok: true, changed: false };
    }

    if (!PAUSABLE_STATUSES.has(task.status)) {
      return { ok: false, changed: false };
    }

    this.removeFromQueue(id);

    const runner = this.activeRunners.get(id);
    if (runner) {
      const pausedSnap = await runner.pause();
      if (this.activeRunners.get(id) === runner) {
        this.activeRunners.delete(id);
      }
      if (this.tasks.has(id)) {
        if (pausedSnap.status === 'paused') {
          pausedSnap.controlEpoch = (pausedSnap.controlEpoch ?? task.controlEpoch ?? 0) + 1;
        }
        this.tasks.set(id, pausedSnap);
      }
      return { ok: pausedSnap.status === 'paused', changed: true };
    }

    task.controlEpoch = (task.controlEpoch ?? 0) + 1;
    task.status = 'paused';
    this.log?.write(task, task.status);
    task.speedBps = 0;
    task.etaSeconds = null;
    task.updatedAt = Date.now();
    return { ok: true, changed: true };
  }

  private async withTaskLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.taskLocks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => current);
    this.taskLocks.set(id, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.taskLocks.get(id) === chained) {
        this.taskLocks.delete(id);
      }
    }
  }

  private loadPersistedTasks(stateFilePath: string): void {
    const raw = readJsonSafe<unknown>(stateFilePath, []);
    if (!Array.isArray(raw)) return;

    const now = Date.now();
    for (const record of raw) {
      let item: unknown = record;
      if (typeof record === 'string' && record.startsWith(STATE_PREFIX)) {
        try {
          if (!this.stateKey) throw new Error();
          item = decryptTask(record, this.stateKey);
        } catch {
          // A temporarily locked profile must not destroy recoverable tasks on shutdown.
          this.lockedRecords.push(record);
          continue;
        }
      }
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;

      if (
        typeof rec.id !== 'string' ||
        !rec.id.trim() ||
        typeof rec.url !== 'string' ||
        !rec.url.trim() ||
        typeof rec.saveDir !== 'string' ||
        !rec.saveDir.trim() ||
        typeof rec.filename !== 'string' ||
        !rec.filename.trim()
      ) {
        continue;
      }

      const rawStatus =
        typeof rec.status === 'string' && VALID_STATUSES.has(rec.status as DownloadStatus)
          ? (rec.status as DownloadStatus)
          : 'paused';

      const filename = sanitizeFilename(rec.filename, 'download');
      const saveDir = rec.saveDir;
      const targetPath =
        typeof rec.targetPath === 'string' && rec.targetPath.trim()
          ? rec.targetPath
          : join(saveDir, filename);

      const segments = sanitizeSegments(rec.segments);
      const headers = sanitizeHeaders(rec.headers);
      const mirrorUrls = normalizeMirrorUrls(rec.mirrorUrls);
      const totalBytes =
        typeof rec.totalBytes === 'number' && Number.isFinite(rec.totalBytes)
          ? Math.floor(rec.totalBytes)
          : -1;
      const downloadedBytes =
        typeof rec.downloadedBytes === 'number' && Number.isFinite(rec.downloadedBytes)
          ? Math.max(0, Math.floor(rec.downloadedBytes))
          : 0;
      const speedBps =
        typeof rec.speedBps === 'number' && Number.isFinite(rec.speedBps)
          ? Math.max(0, rec.speedBps)
          : 0;
      const etaSeconds =
        typeof rec.etaSeconds === 'number' && Number.isFinite(rec.etaSeconds)
          ? Math.max(0, rec.etaSeconds)
          : null;
      const createdAt =
        typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : now;
      const updatedAt =
        typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : now;
      const panId = typeof rec.panId === 'string' ? (rec.panId as DownloadTaskSnapshot['panId']) : undefined;
      const sourceRef = sanitizeDownloadSourceRef(rec.sourceRef, panId);

      const restored: DownloadTaskSnapshot = {
        id: rec.id,
        url: rec.url,
        finalUrl: typeof rec.finalUrl === 'string' ? rec.finalUrl : undefined,
        filename,
        saveDir,
        targetPath,
        headers,
        panId,
        source: rec.source === 'script' || rec.source === 'direct' || rec.source === 'browser' ? rec.source : undefined,
        ...(sourceRef ? { sourceRef } : {}),
        ...(mirrorUrls ? { mirrorUrls } : {}),
        status: rawStatus,
        totalBytes,
        downloadedBytes,
        speedBps,
        etaSeconds,
        threads: normalizeThreads(rec.threads, this.defaultThreads),
        supportsRange: Boolean(rec.supportsRange),
        segments,
        errorMessage: typeof rec.errorMessage === 'string' ? rec.errorMessage : undefined,
        createdAt,
        updatedAt,
        completedAt:
          typeof rec.completedAt === 'number' && Number.isFinite(rec.completedAt)
            ? rec.completedAt
            : undefined,
        controlEpoch:
          typeof rec.controlEpoch === 'number' && Number.isFinite(rec.controlEpoch)
            ? Math.max(0, Math.floor(rec.controlEpoch))
            : 0
      };

      if (INTERRUPTED_STATUSES.has(restored.status)) {
        restored.status = 'paused';
        restored.speedBps = 0;
        restored.etaSeconds = null;
        restored.updatedAt = now;
        for (const seg of restored.segments) {
          if (seg.state === 'active') {
            seg.state = 'pending';
          }
        }
      }

      this.tasks.set(restored.id, restored);
    }
  }

  private schedule(): void {
    if (this.shuttingDown || this.pausingAllCount > 0) return;

    while (this.activeRunners.size < this.maxConcurrentTasks && this.queue.length > 0) {
      const nextId = this.queue.shift()!;
      const task = this.tasks.get(nextId);
      if (!task || task.status !== 'queued' || this.activeRunners.has(nextId)) {
        continue;
      }

      this.startTask(task);
    }

    this.syncTelemetryTimer();
  }

  private startTask(task: DownloadTaskSnapshot): void {
    const id = task.id;
    let lastStatus: DownloadStatus = task.status;

    const runner = new TaskRunner(task, {
      minChunkBytes: this.minChunkBytes,
      minSplitRemaining: this.minSplitRemaining,
      maxRetries: this.maxRetries,
      baseRetryDelayMs: this.baseRetryDelayMs,
      adaptiveConcurrency: this.adaptiveConcurrency,
      preferSuggestedFilename: this.preferSuggestedById.get(id) ?? false,
      rateLimiter: this.rateLimiter,
      log: this.log,
      onSnapshot: (snap) => {
        // Strict runner ownership check: ignore stale snapshots from superseded runners
        if (this.activeRunners.get(id) !== runner) return;
        if (!this.tasks.has(id)) return;
        this.tasks.set(id, snap);
        if (snap.status !== lastStatus) {
          lastStatus = snap.status;
          this.schedulePersist();
          this.syncTelemetryTimer();
          this.emitTelemetry();
        }
      }
    });

    this.activeRunners.set(id, runner);
    this.ensureTelemetryTimer();

    void runner.start().then((finalSnap) =>
      this.withTaskLock(id, async () => {
        // If a control method already took over and cleared this runner, do not overwrite state
        if (this.activeRunners.get(id) !== runner) {
          return;
        }
        this.activeRunners.delete(id);
        if (this.tasks.has(id)) {
          this.tasks.set(id, finalSnap);
        }
        this.schedulePersist();
        this.syncTelemetryTimer();
        this.emitTelemetry();
        this.schedule();
      })
    );
  }

  private removeFromQueue(id: string): void {
    const idx = this.queue.indexOf(id);
    if (idx !== -1) {
      this.queue.splice(idx, 1);
    }
  }

  private async cleanupTempFiles(task: DownloadTaskSnapshot): Promise<void> {
    const partPath = getTaskPartPath(task.saveDir, task.filename, task.id);
    const metaPath = getTaskMetaPath(task.saveDir, task.filename, task.id);
    await removeDownloadFile(partPath);
    await removeDownloadFile(metaPath);
  }

  private listForDisk(): Array<DownloadTaskSnapshot | string> {
    const records: Array<DownloadTaskSnapshot | string> = [...this.lockedRecords];
    for (const task of this.tasks.values()) {
      records.push(this.stateKey ? encryptTask(task, this.stateKey) : redactTaskForDisk(task));
    }
    return records;
  }

  private schedulePersist(): void {
    void this.stateWriter.scheduleWrite(() => this.listForDisk()).catch(() => undefined);
  }

  private hasActiveTasks(): boolean {
    for (const task of this.tasks.values()) {
      if (ACTIVE_STATUSES.has(task.status)) {
        return true;
      }
    }
    return this.activeRunners.size > 0;
  }

  private ensureTelemetryTimer(): void {
    if (this.telemetryTimer !== null || this.shuttingDown) return;
    this.telemetryTimer = setInterval(() => {
      const payload = this.buildTelemetryPayload(true);
      this.onTelemetry?.(payload);
      if (payload.activeCount === 0 && this.activeRunners.size === 0) {
        this.stopTelemetryTimer();
      }
    }, this.telemetryIntervalMs);
    this.telemetryTimer.unref?.();
  }

  private syncTelemetryTimer(): void {
    if (this.hasActiveTasks()) {
      this.ensureTelemetryTimer();
    } else {
      this.stopTelemetryTimer();
    }
  }

  private stopTelemetryTimer(): void {
    if (this.telemetryTimer !== null) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
  }

  private buildTelemetryPayload(activeOnly = false): DownloadTelemetryPayload {
    const tasks = activeOnly ? [] : this.list();
    if (activeOnly) {
      for (const id of this.activeRunners.keys()) {
        const task = this.tasks.get(id);
        if (task && ACTIVE_STATUSES.has(task.status)) tasks.push(cloneTask(task));
      }
    }
    let totalSpeedBps = 0;
    let activeCount = 0;

    for (const task of tasks) {
      if (ACTIVE_STATUSES.has(task.status)) {
        activeCount++;
        totalSpeedBps += task.speedBps;
      }
    }

    return {
      tasks,
      activeOnly,
      totalSpeedBps,
      activeCount,
      timestamp: Date.now()
    };
  }

  private emitTelemetry(): void {
    if (!this.onTelemetry) return;
    this.onTelemetry(this.buildTelemetryPayload());
  }
}
