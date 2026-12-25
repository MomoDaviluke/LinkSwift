import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { LinkTrace, linkResult } from '../pan/link-diagnostics';
import { PANS } from '../../shared/pans';
import type { DownloadTaskSnapshot } from '../../shared/types';
import { DownloadHttpError } from './probe';

export interface TransferMetrics {
  targetThreads?: number;
  endpoints?: number;
  throttleCount?: number;
  writeP95Ms?: number;
}

type LogEvent = 'concurrency' | 'retry' | 'sample' | 'probe' | DownloadTaskSnapshot['status'];

type Details = {
  reason?: 'throttle' | 'reset_storm' | 'ramp_up' | 'probe_rollback';
  previousTarget?: number;
  operation?: string;
  source?: 'script' | 'browser' | 'direct';
  phase?: 'probe' | 'segment' | 'single';
  attempt?: number;
  delayMs?: number;
  http?: number;
  limitBps?: number;
  streams?: number;
  peakStreams?: number;
  streamBps?: number[];
  transferring?: number;
  requestAttempts?: number;
  responses?: number;
  acceptedStreams?: number;
  http403?: number;
  http429?: number;
  http503?: number;
  resetCount?: number;
  timeoutCount?: number;
  elapsedMs?: number;
  averageBps?: number;
  targetThreads?: number;
  endpoints?: number;
  throttleCount?: number;
  writeP95Ms?: number;
  error?: unknown;
};

function finiteOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function sanitizeMetrics(metrics?: TransferMetrics): TransferMetrics {
  if (!metrics) return {};
  return {
    targetThreads: finiteOrUndefined(metrics.targetThreads),
    endpoints: finiteOrUndefined(metrics.endpoints),
    throttleCount: finiteOrUndefined(metrics.throttleCount),
    writeP95Ms: finiteOrUndefined(metrics.writeP95Ms)
  };
}

export class DownloadLog {
  private pending = Promise.resolve();
  private backlog = 0;
  private warned = false;

  constructor(private readonly dir: string, private readonly maxBytes = 2 * 1024 * 1024) {}

  link(trace: LinkTrace, outcome: ReturnType<typeof linkResult>): void {
    this.append({ event: 'resolve', pan: 'quark', ...trace, ...outcome });
  }

  write(task: DownloadTaskSnapshot, event: LogEvent,
    details: Details = {}): void {
    const {
      error,
      targetThreads,
      endpoints,
      throttleCount,
      writeP95Ms,
      ...fields
    } = details;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    this.append({
      id: task.id, event,
      pan: PANS.find(p => p.id === task.panId)?.id,
      bytes: task.downloadedBytes, total: task.totalBytes, speedBps: Math.round(task.speedBps),
      threads: task.threads, segments: task.segments.length,
      range: ['queued', 'probing', 'probe'].includes(event) ? undefined : task.supportsRange,
      http: error instanceof DownloadHttpError ? error.statusCode : undefined,
      errorCode: error ? (typeof code === 'string' && /^(E[A-Z_]{2,30}|HTTP_ERROR|LINK_EXPIRED)$/.test(code)
        ? code : 'OTHER') : undefined,
      ...fields,
      targetThreads: finiteOrUndefined(targetThreads),
      endpoints: finiteOrUndefined(endpoints),
      throttleCount: finiteOrUndefined(throttleCount),
      writeP95Ms: finiteOrUndefined(writeP95Ms)
    });
  }

  private append(fields: Record<string, unknown>): void {
    // Bound the queue even if disk writes stall.
    if (this.backlog >= 256) return;
    const line = JSON.stringify({ time: new Date().toISOString(), ...fields }) + '\n';
    this.backlog++;
    this.pending = this.pending.then(async () => {
      await mkdir(this.dir, { recursive: true });
      const file = join(this.dir, 'download.jsonl');
      const size = await stat(file).then(s => s.size, (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return 0;
        throw err;
      });
      if (size + Buffer.byteLength(line) > this.maxBytes) {
        await rename(file, join(this.dir, 'download.previous.jsonl'));
      }
      await appendFile(file, line);
    }).catch(() => {
      if (!this.warned) console.warn('下载诊断日志写入失败，请检查磁盘空间和目录权限');
      this.warned = true;
    }).finally(() => { this.backlog--; });
  }

  flush(): Promise<void> {
    return this.pending;
  }
}

export class TransferLog {
  private readonly streams = new Map<IncomingMessage, { bytes: () => number; last: number; time: number }>();
  private peak = 0;
  private retries = 0;
  private transferring?: number;
  private lastSample = performance.now();
  private startedAt = this.lastSample;
  private startBytes = 0;
  private counts = this.emptyCounts();
  private metricsProvider?: () => TransferMetrics;

  constructor(private readonly log: DownloadLog, private readonly task: DownloadTaskSnapshot) {}

  setMetricsProvider(provider: () => TransferMetrics): void {
    this.metricsProvider = provider;
  }

  annotate(snapshot: DownloadTaskSnapshot): void {
    snapshot.retryCount = this.retries;
    snapshot.liveStreams = snapshot.status === 'downloading' ? this.streams.size : 0;
    snapshot.transferCount = snapshot.status === 'downloading' ? this.transferring : undefined;
    const metrics = sanitizeMetrics(this.metricsProvider?.());
    if (snapshot.activeTargetThreads === undefined && metrics.targetThreads !== undefined) {
      snapshot.activeTargetThreads = metrics.targetThreads;
    }
    if (snapshot.endpointCount === undefined && metrics.endpoints !== undefined) {
      snapshot.endpointCount = metrics.endpoints;
    }
    if (snapshot.throttleCount === undefined && metrics.throttleCount !== undefined) {
      snapshot.throttleCount = metrics.throttleCount;
    }
  }

  private emptyCounts() {
    return { requestAttempts: 0, responses: 0, acceptedStreams: 0, http403: 0, http429: 0,
      http503: 0, resetCount: 0, timeoutCount: 0 };
  }

  beginTransfer(): void {
    this.startedAt = this.lastSample = performance.now();
    this.startBytes = this.task.downloadedBytes;
    this.counts = this.emptyCounts();
    this.transferring = undefined;
    this.peak = 0;
  }

  // One logical data request excludes probes and intermediate redirect hops.
  requestStarted(): void {
    this.counts.requestAttempts++;
  }

  responseReceived(status: number): void {
    this.counts.responses++;
    if (status === 403 || status === 429 || status === 503) this.counts[`http${status}`]++;
  }

  networkError(code: string): void {
    if (code === 'ECONNRESET') this.counts.resetCount++;
    if (code === 'ETIMEDOUT') this.counts.timeoutCount++;
  }

  track(response: IncomingMessage, bytes: () => number): void {
    this.counts.acceptedStreams++;
    this.streams.set(response, { bytes, last: bytes(), time: performance.now() });
    this.peak = Math.max(this.peak, this.streams.size);
    response.once('close', () => this.streams.delete(response));
  }

  sample(limitBps: number, force = false): void {
    const now = performance.now();
    if (!force && now - this.lastSample < 2000) return;
    this.lastSample = now;
    const elapsedMs = Math.max(1, Math.round(now - this.startedAt));
    const streamBps = Array.from(this.streams.values(), stream => {
      const bytes = stream.bytes();
      const speed = Math.max(0, bytes - stream.last) * 1000 / Math.max(1, now - stream.time);
      stream.time = now;
      stream.last = bytes;
      return Math.round(speed);
    });
    this.transferring = streamBps.filter(bps => bps > 0).length;
    this.record('sample', {
      limitBps, streamBps, transferring: this.transferring, ...this.counts, elapsedMs,
      averageBps: Math.round(Math.max(0, this.task.downloadedBytes - this.startBytes) * 1000 / elapsedMs),
      ...sanitizeMetrics(this.metricsProvider?.())
    });
  }

  record(event: LogEvent, details: Details): void {
    if (event === 'retry') this.retries++;
    this.log.write(this.task, event, { streams: this.streams.size, peakStreams: this.peak, ...details });
  }
}
