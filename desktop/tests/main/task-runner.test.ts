import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileHandle } from 'node:fs/promises';
import { DownloadLog } from '../../src/main/download/download-log';
import { destroyDownloadAgents, probeUrl } from '../../src/main/download/probe';
import { TaskRunner, writeFullBuffers } from '../../src/main/download/task-runner';
import type { DownloadTaskSnapshot } from '../../src/shared/types';

const activeServers: Server[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-task-runner-'));
  tempDirs.push(dir);
  return dir;
}

async function readEvents(log: DownloadLog, dir: string) {
  await log.flush();
  return readFileSync(join(dir, 'download.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

function makeDeterministicBuffer(size: number, seed = 0x51): Buffer {
  const buf = Buffer.allocUnsafe(size);
  let state = seed >>> 0;
  for (let i = 0; i < size; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf[i] = (state >>> 24) & 0xff;
  }
  return buf;
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function fileSha256(filePath: string): string {
  return sha256(readFileSync(filePath));
}

function makeTaskSnapshot(
  overrides: Partial<DownloadTaskSnapshot> & {
    id: string;
    url: string;
    filename: string;
    saveDir: string;
  }
): DownloadTaskSnapshot {
  const now = Date.now();
  return {
    id: overrides.id,
    url: overrides.url,
    finalUrl: overrides.finalUrl,
    filename: overrides.filename,
    saveDir: overrides.saveDir,
    targetPath: overrides.targetPath ?? join(overrides.saveDir, overrides.filename),
    headers: overrides.headers ?? {},
    panId: overrides.panId,
    mirrorUrls: overrides.mirrorUrls,
    status: overrides.status ?? 'queued',
    totalBytes: overrides.totalBytes ?? -1,
    downloadedBytes: overrides.downloadedBytes ?? 0,
    speedBps: overrides.speedBps ?? 0,
    etaSeconds: overrides.etaSeconds ?? null,
    threads: overrides.threads ?? 8,
    supportsRange: overrides.supportsRange ?? false,
    segments: overrides.segments ?? [],
    errorMessage: overrides.errorMessage,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    completedAt: overrides.completedAt
  };
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<{ baseUrl: string; server: Server }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  activeServers.push(server);
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, server };
}

function serveRangeData(
  data: Buffer,
  req: IncomingMessage,
  res: ServerResponse,
  options: {
    chunkSize?: number;
    chunkDelayMs?: number;
    extraHeaders?: Record<string, string>;
  } = {}
): void {
  const rangeHeader = req.headers.range;
  const extra = options.extraHeaders ?? {};

  if (!rangeHeader) {
    res.writeHead(200, {
      'Content-Length': String(data.length),
      'Accept-Ranges': 'bytes',
      ...extra
    });
    streamSlice(data, res, options.chunkSize, options.chunkDelayMs);
    return;
  }

  const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader);
  if (!match) {
    res.writeHead(416, { 'Content-Range': `bytes */${data.length}` });
    res.end();
    return;
  }

  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), data.length - 1) : data.length - 1;
  if (data.length === 0 || start >= data.length || start > end) {
    res.writeHead(416, { 'Content-Range': `bytes */${data.length}` });
    res.end();
    return;
  }

  const slice = data.subarray(start, end + 1);
  res.writeHead(206, {
    'Content-Range': `bytes ${start}-${end}/${data.length}`,
    'Content-Length': String(slice.length),
    'Accept-Ranges': 'bytes',
    ...extra
  });
  streamSlice(slice, res, options.chunkSize, options.chunkDelayMs);
}

function streamSlice(
  slice: Buffer,
  res: ServerResponse,
  chunkSize = 64 * 1024,
  chunkDelayMs = 0
): void {
  if (chunkDelayMs <= 0) {
    res.end(slice);
    return;
  }

  let offset = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  res.on('close', () => {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  });

  const pump = (): void => {
    if (closed || res.destroyed || res.writableEnded) return;
    if (offset >= slice.length) {
      res.end();
      return;
    }
    const end = Math.min(offset + chunkSize, slice.length);
    const piece = slice.subarray(offset, end);
    offset = end;
    res.write(piece);
    if (offset >= slice.length) {
      res.end();
    } else {
      timer = setTimeout(pump, chunkDelayMs);
    }
  };

  pump();
}

afterEach(async () => {
  destroyDownloadAgents();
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

describe('probeUrl edge cases', () => {
  it('follows redirects, parses RFC 5987 Content-Disposition, and strips Authorization cross-origin', async () => {
    const data = makeDeterministicBuffer(1024, 1);
    const receivedAuthHeaders: Array<string | undefined> = [];

    const target = await startServer((req, res) => {
      receivedAuthHeaders.push(req.headers.authorization);
      serveRangeData(data, req, res, {
        extraHeaders: {
          'Content-Disposition': "attachment; filename=\"fallback.bin\"; filename*=UTF-8''%E6%B5%8B%E8%AF%95%20%E6%96%87%E4%BB%B6.bin"
        }
      });
    });

    const redirector = await startServer((req, res) => {
      receivedAuthHeaders.push(req.headers.authorization);
      res.writeHead(302, { Location: `${target.baseUrl}/final-path` });
      res.end();
    });

    const result = await probeUrl(`${redirector.baseUrl}/start`, {
      Authorization: 'Bearer secret-token',
      'User-Agent': 'LinkSwiftTest/1.0'
    });

    expect(result.finalUrl).toBe(`${target.baseUrl}/final-path`);
    expect(result.totalBytes).toBe(1024);
    expect(result.supportsRange).toBe(true);
    expect(result.suggestedFilename).toBe('测试 文件.bin');
    expect(receivedAuthHeaders[0]).toBe('Bearer secret-token');
    expect(receivedAuthHeaders[1]).toBeUndefined();
  });

  it('rejects non-http(s) protocols and falls back cleanly on non-zero 416 responses', async () => {
    await expect(probeUrl('file:///etc/passwd')).rejects.toThrow(/Unsupported protocol/);
    await expect(probeUrl('javascript:alert(1)')).rejects.toThrow(/Unsupported protocol/);

    const payload = makeDeterministicBuffer(2048, 9);
    const { baseUrl } = await startServer((req, res) => {
      if (req.headers.range) {
        res.writeHead(416, { 'Content-Range': 'bytes */2048' });
        res.end();
      } else {
        res.writeHead(200, { 'Content-Length': String(payload.length) });
        res.end(payload);
      }
    });

    const probe = await probeUrl(`${baseUrl}/reject-range.bin`);
    expect(probe.totalBytes).toBe(2048);
    expect(probe.supportsRange).toBe(false);
    expect(probe.suggestedFilename).toBe('reject-range.bin');
  });
});

describe('TaskRunner', () => {
  it('downloads 4MB with 8 threads, matches SHA-256, and cleans up .part and .meta.json', async () => {
    const data = makeDeterministicBuffer(4 * 1024 * 1024, 0x11);
    const expectedHash = sha256(data);
    const { baseUrl } = await startServer((req, res) => serveRangeData(data, req, res));

    const dir = makeTempDir();
    const taskId = 'task-8t';
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: taskId,
        url: `${baseUrl}/file.bin`,
        filename: 'file.bin',
        saveDir: dir,
        threads: 8
      }),
      { minChunkBytes: 256 * 1024 }
    );

    const finalSnap = await runner.start();

    expect(finalSnap.status).toBe('completed');
    expect(finalSnap.totalBytes).toBe(data.length);
    expect(finalSnap.downloadedBytes).toBe(data.length);
    expect(finalSnap.supportsRange).toBe(true);
    expect(finalSnap.segments.length).toBeGreaterThanOrEqual(8);
    expect(finalSnap.speedBps).toBe(0);
    expect(finalSnap.etaSeconds).toBe(0);
    expect(finalSnap.completedAt).toBeDefined();
    expect(fileSha256(finalSnap.targetPath)).toBe(expectedHash);

    expect(existsSync(join(dir, `file.bin.lswift-${taskId}.part`))).toBe(false);
    expect(existsSync(join(dir, `file.bin.lswift-${taskId}.meta.json`))).toBe(false);
  });

  it('triggers dynamic work stealing when segment 0 is throttled and preserves SHA-256 integrity', async () => {
    const data = makeDeterministicBuffer(4 * 1024 * 1024, 0x22);
    const expectedHash = sha256(data);

    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      // Throttle segment 0 requests (starting at byte 0, excluding 0-0 probe)
      const isSlowSeg0 = /^bytes=0-(?!0$)\d+$/.test(range);
      serveRangeData(data, req, res, {
        chunkSize: isSlowSeg0 ? 16 * 1024 : 128 * 1024,
        chunkDelayMs: isSlowSeg0 ? 35 : 0
      });
    });

    const dir = makeTempDir();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'task-steal',
        url: `${baseUrl}/steal.bin`,
        filename: 'steal.bin',
        saveDir: dir,
        threads: 4
      }),
      {
        minChunkBytes: 256 * 1024,
        minSplitRemaining: 256 * 1024
      }
    );

    const finalSnap = await runner.start();

    expect(finalSnap.status).toBe('completed');
    expect(finalSnap.segments.length).toBeGreaterThan(4);
    expect(fileSha256(finalSnap.targetPath)).toBe(expectedHash);
  });

  it('supports pausing mid-download and resuming from existing .part/.meta.json without re-downloading completed bytes', async () => {
    const data = makeDeterministicBuffer(2 * 1024 * 1024, 0x33);
    const expectedHash = sha256(data);
    const resumePhaseRanges: string[] = [];
    let isResumePhase = false;

    const { baseUrl } = await startServer((req, res) => {
      if (isResumePhase && req.headers.range) {
        resumePhaseRanges.push(req.headers.range);
      }
      serveRangeData(data, req, res, {
        chunkSize: 32 * 1024,
        chunkDelayMs: isResumePhase ? 0 : 12
      });
    });

    const dir = makeTempDir();
    const taskId = 'task-resume';
    const initial = makeTaskSnapshot({
      id: taskId,
      url: `${baseUrl}/resume.bin`,
      filename: 'resume.bin',
      saveDir: dir,
      threads: 4
    });

    let pauseTriggered = false;
    let runner1!: TaskRunner;
    runner1 = new TaskRunner(initial, {
      minChunkBytes: 256 * 1024,
      onSnapshot: (snap) => {
        if (!pauseTriggered && snap.downloadedBytes >= 400 * 1024 && snap.status === 'downloading') {
          pauseTriggered = true;
          void runner1.pause();
        }
      }
    });

    const pausedSnap = await runner1.start();
    expect(pausedSnap.status).toBe('paused');
    expect(pausedSnap.downloadedBytes).toBeGreaterThan(0);
    expect(pausedSnap.downloadedBytes).toBeLessThan(data.length);
    // Unconditionally assert at least one segment recorded confirmed progress
    const progressedSegments = pausedSnap.segments.filter((s) => s.downloaded > 0);
    expect(progressedSegments.length).toBeGreaterThan(0);

    const partFile = join(dir, `resume.bin.lswift-${taskId}.part`);
    const metaFile = join(dir, `resume.bin.lswift-${taskId}.meta.json`);
    expect(existsSync(partFile)).toBe(true);
    expect(existsSync(metaFile)).toBe(true);

    // Resume using a brand-new TaskRunner instance
    isResumePhase = true;
    const runner2 = new TaskRunner(pausedSnap, {
      minChunkBytes: 256 * 1024
    });
    const completedSnap = await runner2.start();

    expect(completedSnap.status).toBe('completed');
    expect(resumePhaseRanges.length).toBeGreaterThan(0);

    const parsedRanges = resumePhaseRanges
      .map((r) => /^bytes=(\d+)-(\d+)$/.exec(r))
      .filter((m): m is RegExpExecArray => Boolean(m))
      .map((m) => ({ start: Number(m[1]), end: Number(m[2]) }));

    // Every resumed request must strictly skip already-downloaded byte ranges of progressed segments
    for (const seg of progressedSegments) {
      const segSize = seg.end - seg.start + 1;
      const resumeStart = seg.start + seg.downloaded;
      if (seg.downloaded >= segSize) {
        // Completed segment must not be requested again at all
        expect(parsedRanges.some((r) => r.start >= seg.start && r.start <= seg.end)).toBe(false);
      } else {
        // Partially downloaded segment must resume at or after seg.start + seg.downloaded
        const segRanges = parsedRanges.filter((r) => r.start >= seg.start && r.start <= seg.end);
        expect(segRanges.length).toBeGreaterThan(0);
        for (const r of segRanges) {
          expect(r.start).toBeGreaterThanOrEqual(resumeStart);
        }
      }
    }
    expect(fileSha256(completedSnap.targetPath)).toBe(expectedHash);
  });

  it('handles non-Range 200 OK fallback, 206 missing Content-Range without truncating to 1 byte, and 0-byte empty file (416 */0)', async () => {
    const payload = makeDeterministicBuffer(512 * 1024 + 37, 0x44);
    const expectedHash = sha256(payload);

    const { baseUrl } = await startServer((req, res) => {
      if (req.url === '/no-range') {
        // Ignores Range and returns 200 OK with chunked encoding (unknown length)
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(payload);
        return;
      }

      if (req.url === '/broken-206') {
        if (req.headers.range) {
          // Broken server: 206 without Content-Range and Content-Length: 1
          res.writeHead(206, { 'Content-Length': '1' });
          res.end(payload.subarray(0, 1));
        } else {
          // Fallback without Range returns full payload
          res.writeHead(200, { 'Content-Length': String(payload.length) });
          res.end(payload);
        }
        return;
      }

      if (req.url === '/empty') {
        if (req.headers.range) {
          res.writeHead(416, { 'Content-Range': 'bytes */0' });
          res.end();
        } else {
          res.writeHead(200, { 'Content-Length': '0' });
          res.end();
        }
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const dir = makeTempDir();

    // 1. Non-Range 200 OK (unknown Content-Length)
    const r1 = new TaskRunner(
      makeTaskSnapshot({
        id: 'no-range',
        url: `${baseUrl}/no-range`,
        filename: 'no-range.bin',
        saveDir: dir,
        threads: 4
      })
    );
    const s1 = await r1.start();
    expect(s1.status).toBe('completed');
    expect(s1.supportsRange).toBe(false);
    expect(s1.totalBytes).toBe(payload.length);
    expect(fileSha256(s1.targetPath)).toBe(expectedHash);

    // 2. Broken 206 without Content-Range (must NOT treat Content-Length: 1 as total size)
    const r2 = new TaskRunner(
      makeTaskSnapshot({
        id: 'broken-206',
        url: `${baseUrl}/broken-206`,
        filename: 'broken-206.bin',
        saveDir: dir,
        threads: 4
      })
    );
    const s2 = await r2.start();
    expect(s2.status).toBe('completed');
    expect(s2.supportsRange).toBe(false);
    expect(s2.totalBytes).toBe(payload.length);
    expect(fileSha256(s2.targetPath)).toBe(expectedHash);

    // 3. 0-byte empty file (416 bytes */0)
    const r3 = new TaskRunner(
      makeTaskSnapshot({
        id: 'empty',
        url: `${baseUrl}/empty`,
        filename: 'empty.bin',
        saveDir: dir,
        threads: 4
      })
    );
    const s3 = await r3.start();
    expect(s3.status).toBe('completed');
    expect(s3.totalBytes).toBe(0);
    expect(s3.downloadedBytes).toBe(0);
    expect(readFileSync(s3.targetPath).length).toBe(0);
  });

  it('auto-retries transient 503 errors and handles 403 expiration with updateUrl resume', async () => {
    const data = makeDeterministicBuffer(1024 * 1024, 0x55);
    const expectedHash = sha256(data);

    let flaky503FailuresLeft = 2;
    let expireRequests = 0;

    const { baseUrl } = await startServer((req, res) => {
      if (req.url === '/flaky-503') {
        const range = req.headers.range ?? '';
        const isProbe = range === 'bytes=0-0';
        if (!isProbe && flaky503FailuresLeft > 0) {
          flaky503FailuresLeft--;
          res.writeHead(503);
          res.end('Service Unavailable');
          return;
        }
        serveRangeData(data, req, res);
        return;
      }

      if (req.url === '/expiring') {
        const range = req.headers.range ?? '';
        if (range === 'bytes=0-0') {
          serveRangeData(data, req, res);
          return;
        }
        expireRequests++;
        // Let the first segment succeed, then return 403 for subsequent segments
        if (expireRequests === 1) {
          serveRangeData(data, req, res);
          return;
        }
        res.writeHead(403);
        res.end('Link Expired');
        return;
      }

      if (req.url === '/refreshed') {
        serveRangeData(data, req, res);
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const dir = makeTempDir();

    // 1. 503 transient failure recovers via retry
    const retryRunner = new TaskRunner(
      makeTaskSnapshot({
        id: 'retry-503',
        url: `${baseUrl}/flaky-503`,
        filename: 'retry.bin',
        saveDir: dir,
        threads: 4
      }),
      { minChunkBytes: 256 * 1024, baseRetryDelayMs: 20 }
    );
    const retrySnap = await retryRunner.start();
    expect(retrySnap.status).toBe('completed');
    expect(flaky503FailuresLeft).toBe(0);
    expect(fileSha256(retrySnap.targetPath)).toBe(expectedHash);

    // 2. 403 immediately marks expired, preserves .part/.meta.json, and updateUrl resumes cleanly
    const expireId = 'expire-403';
    const log = new DownloadLog(dir);
    const expireRunner = new TaskRunner(
      makeTaskSnapshot({
        id: expireId,
        url: `${baseUrl}/expiring`,
        filename: 'expiring.bin',
        saveDir: dir,
        threads: 4
      }),
      { minChunkBytes: 256 * 1024, baseRetryDelayMs: 20, log }
    );
    const expiredSnap = await expireRunner.start();
    expect(expiredSnap.status).toBe('expired');
    expect(expiredSnap.downloadedBytes).toBeGreaterThan(0);
    expect(existsSync(join(dir, `expiring.bin.lswift-${expireId}.part`))).toBe(true);
    expect(existsSync(join(dir, `expiring.bin.lswift-${expireId}.meta.json`))).toBe(true);

    expireRunner.updateUrl(`${baseUrl}/refreshed`, { 'X-Refresh': '1' });
    const resumedSnap = await expireRunner.start();
    expect(resumedSnap.status).toBe('completed');
    expect(fileSha256(resumedSnap.targetPath)).toBe(expectedHash);
    const events = await readEvents(log, dir);
    const samples = events.filter(event => event.event === 'sample');
    expect(events[events.findIndex(row => row.event === 'expired') - 1]?.event).toBe('sample');
    expect(samples.some(row => Number(row.http403) > 0)).toBe(true);
    expect(samples.at(-1)?.http403).toBe(0);
  });

  it('downloads two concurrent tasks with identical filenames without conflict into same.bin and same (1).bin', async () => {
    const dataA = makeDeterministicBuffer(1024 * 1024, 0xaa);
    const dataB = makeDeterministicBuffer(1024 * 1024, 0xbb);
    const hashA = sha256(dataA);
    const hashB = sha256(dataB);

    const { baseUrl } = await startServer((req, res) => {
      if (req.url === '/a') {
        serveRangeData(dataA, req, res);
      } else if (req.url === '/b') {
        serveRangeData(dataB, req, res);
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    const dir = makeTempDir();
    const runnerA = new TaskRunner(
      makeTaskSnapshot({
        id: 'same-a',
        url: `${baseUrl}/a`,
        filename: 'same.bin',
        saveDir: dir,
        threads: 4
      }),
      { minChunkBytes: 256 * 1024 }
    );
    const runnerB = new TaskRunner(
      makeTaskSnapshot({
        id: 'same-b',
        url: `${baseUrl}/b`,
        filename: 'same.bin',
        saveDir: dir,
        threads: 4
      }),
      { minChunkBytes: 256 * 1024 }
    );

    const [snapA, snapB] = await Promise.all([runnerA.start(), runnerB.start()]);

    expect(snapA.status).toBe('completed');
    expect(snapB.status).toBe('completed');
    expect(snapA.targetPath).not.toBe(snapB.targetPath);

    const filenames = [snapA.filename, snapB.filename].sort();
    expect(filenames).toEqual(['same (1).bin', 'same.bin']);

    expect(fileSha256(snapA.targetPath)).toBe(hashA);
    expect(fileSha256(snapB.targetPath)).toBe(hashB);
  });

  it('falls back to fresh download when .part is truncated below maxWrittenEnd so no silent holes remain', async () => {
    const data = makeDeterministicBuffer(1024 * 1024, 0x99);
    const expectedHash = sha256(data);
    let slowPhase = true;

    const { baseUrl } = await startServer((req, res) => {
      serveRangeData(data, req, res, {
        chunkSize: 32 * 1024,
        chunkDelayMs: slowPhase ? 12 : 0
      });
    });

    const dir = makeTempDir();
    const taskId = 'task-truncated-part';
    let pauseTriggered = false;
    let runner1!: TaskRunner;
    runner1 = new TaskRunner(
      makeTaskSnapshot({
        id: taskId,
        url: `${baseUrl}/trunc.bin`,
        filename: 'trunc.bin',
        saveDir: dir,
        threads: 4
      }),
      {
        minChunkBytes: 256 * 1024,
        onSnapshot: (snap) => {
          if (!pauseTriggered && snap.downloadedBytes >= 256 * 1024 && snap.status === 'downloading') {
            pauseTriggered = true;
            void runner1.pause();
          }
        }
      }
    );

    const pausedSnap = await runner1.start();
    expect(pausedSnap.status).toBe('paused');
    expect(pausedSnap.segments.some((s) => s.downloaded > 0)).toBe(true);

    const partFile = join(dir, `trunc.bin.lswift-${taskId}.part`);
    // Corrupt/truncate .part file well below maxWrittenEnd
    truncateSync(partFile, 16);

    slowPhase = false;
    const runner2 = new TaskRunner(pausedSnap, { minChunkBytes: 256 * 1024 });
    const completedSnap = await runner2.start();

    expect(completedSnap.status).toBe('completed');
    expect(fileSha256(completedSnap.targetPath)).toBe(expectedHash);
  });

  it('rejects non-2xx statuses without Location in probeUrl and does not overwrite completed status on cancel()', async () => {
    const data = makeDeterministicBuffer(64 * 1024, 0x66);
    const { baseUrl } = await startServer((req, res) => {
      if (req.url === '/bad-302') {
        res.writeHead(302); // Missing Location header
        res.end();
        return;
      }
      if (req.url === '/not-modified') {
        res.writeHead(304);
        res.end();
        return;
      }
      serveRangeData(data, req, res);
    });

    await expect(probeUrl(`${baseUrl}/bad-302`)).rejects.toThrow(/HTTP 302/);
    await expect(probeUrl(`${baseUrl}/not-modified`)).rejects.toThrow(/HTTP 304/);

    const dir = makeTempDir();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'done-cancel',
        url: `${baseUrl}/ok.bin`,
        filename: 'ok.bin',
        saveDir: dir,
        threads: 2
      }),
      { minChunkBytes: 16 * 1024 }
    );

    const doneSnap = await runner.start();
    expect(doneSnap.status).toBe('completed');
    const afterCancel = await runner.cancel(true);
    expect(afterCancel.status).toBe('completed');
    expect(existsSync(doneSnap.targetPath)).toBe(true);
  });

  it('completes unknown-length 200 empty response (0 bytes, no Content-Length) cleanly without hanging', async () => {
    const { baseUrl } = await startServer((_req, res) => {
      // Chunked 200 OK with no Content-Length and 0-byte body
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end();
    });

    const dir = makeTempDir();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'unknown-empty-200',
        url: `${baseUrl}/empty-chunked`,
        filename: 'empty-chunked.bin',
        saveDir: dir,
        threads: 4
      })
    );

    const snap = await runner.start();
    expect(snap.status).toBe('completed');
    expect(snap.supportsRange).toBe(false);
    expect(snap.totalBytes).toBe(0);
    expect(snap.downloadedBytes).toBe(0);
    expect(existsSync(snap.targetPath)).toBe(true);
    expect(readFileSync(snap.targetPath).length).toBe(0);
  });

  it('recovers via retry when a stalled stream triggers the socket read idle timeout', async () => {
    const data = makeDeterministicBuffer(512 * 1024, 0xc3);
    const expectedHash = sha256(data);
    let stalledOnce = false;
    let rangeAttempts = 0;

    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      if (range === 'bytes=0-0') {
        serveRangeData(data, req, res);
        return;
      }

      rangeAttempts++;
      if (!stalledOnce) {
        stalledOnce = true;
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        const start = match ? Number(match[1]) : 0;
        const end = match ? Number(match[2]) : data.length - 1;
        const partialLen = Math.min(16 * 1024, end - start + 1);
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${data.length}`,
          'Content-Length': String(end - start + 1),
          'Accept-Ranges': 'bytes'
        });
        // Send a small chunk and intentionally hang the connection (blackhole)
        res.write(data.subarray(start, start + partialLen));
        return;
      }

      serveRangeData(data, req, res);
    });

    const dir = makeTempDir();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'stall-timeout-retry',
        url: `${baseUrl}/stalled.bin`,
        filename: 'stalled.bin',
        saveDir: dir,
        threads: 2
      }),
      {
        minChunkBytes: 128 * 1024,
        requestTimeoutMs: 200,
        baseRetryDelayMs: 20,
        maxRetries: 3
      }
    );

    const snap = await runner.start();
    expect(snap.status).toBe('completed');
    expect(stalledOnce).toBe(true);
    expect(rangeAttempts).toBeGreaterThanOrEqual(3); // 2 initial segments + at least 1 retry after stall
    expect(fileSha256(snap.targetPath)).toBe(expectedHash);
  });

  it('verifies Range support via bytes=1-1 when server ignores bytes=0-0 but advertises Accept-Ranges: bytes', async () => {
    const data = makeDeterministicBuffer(2 * 1024 * 1024, 0xd1);
    const expectedHash = sha256(data);
    const seenRanges: string[] = [];

    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      seenRanges.push(range);
      if (range === 'bytes=0-0') {
        res.writeHead(200, {
          'Content-Length': String(data.length),
          'Accept-Ranges': 'bytes'
        });
        res.end(data);
        return;
      }
      serveRangeData(data, req, res);
    });

    const probe = await probeUrl(`${baseUrl}/cdn-quirk.bin`);
    expect(probe.supportsRange).toBe(true);
    expect(probe.totalBytes).toBe(data.length);
    expect(seenRanges).toContain('bytes=1-1');

    const dir = makeTempDir();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'range-verify-1-1',
        url: `${baseUrl}/cdn-quirk.bin`,
        filename: 'cdn-quirk.bin',
        saveDir: dir,
        threads: 4
      }),
      { minChunkBytes: 256 * 1024 }
    );
    const snap = await runner.start();
    expect(snap.status).toBe('completed');
    expect(snap.supportsRange).toBe(true);
    expect(snap.segments.length).toBeGreaterThanOrEqual(4);
    expect(fileSha256(snap.targetPath)).toBe(expectedHash);
  });

  it('reuses Keep-Alive TCP connections across sequential segments and supports >16 threads', async () => {
    const data = makeDeterministicBuffer(6 * 1024 * 1024, 0xe2);
    const expectedHash = sha256(data);
    const remotePorts = new Set<number>();
    let rangeReqCount = 0;

    const { baseUrl } = await startServer((req, res) => {
      if (req.socket.remotePort) {
        remotePorts.add(req.socket.remotePort);
      }
      if (req.headers.range && req.headers.range !== 'bytes=0-0') {
        rangeReqCount++;
      }
      serveRangeData(data, req, res);
    });

    const dir = makeTempDir();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'keep-alive-24t',
        url: `${baseUrl}/ka.bin`,
        filename: 'ka.bin',
        saveDir: dir,
        threads: 24
      }),
      { minChunkBytes: 256 * 1024 }
    );
    const snap = await runner.start();
    expect(snap.status).toBe('completed');
    expect(snap.threads).toBe(24);
    expect(snap.segments.length).toBeGreaterThanOrEqual(24);
    expect(fileSha256(snap.targetPath)).toBe(expectedHash);

    // Follow-up sequential task against the same host should reuse pooled Keep-Alive sockets
    const portsBeforeSecond = remotePorts.size;
    const reqsBeforeSecond = rangeReqCount;
    const runner2 = new TaskRunner(
      makeTaskSnapshot({
        id: 'keep-alive-reuse',
        url: `${baseUrl}/ka2.bin`,
        filename: 'ka2.bin',
        saveDir: dir,
        threads: 4
      }),
      { minChunkBytes: 256 * 1024 }
    );
    const snap2 = await runner2.start();
    expect(snap2.status).toBe('completed');
    expect(fileSha256(snap2.targetPath)).toBe(expectedHash);
    expect(rangeReqCount - reqsBeforeSecond).toBeGreaterThanOrEqual(4);
    expect(remotePorts.size).toBeLessThan(portsBeforeSecond + (rangeReqCount - reqsBeforeSecond));
  });

  it('recycles a severely throttled straggler connection and finishes rapidly with intact SHA-256', async () => {
    const data = makeDeterministicBuffer(8 * 1024 * 1024, 0xf3);
    const expectedHash = sha256(data);
    let slowConnectionTriggered = false;
    let rangeReqCount = 0;

    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      if (range === 'bytes=0-0') {
        serveRangeData(data, req, res);
        return;
      }
      rangeReqCount++;
      // Make the very first range stream crawl at ~32 KiB/s, while all other / retried streams run at full speed
      const isFirstSlow = !slowConnectionTriggered;
      if (isFirstSlow) {
        slowConnectionTriggered = true;
        serveRangeData(data, req, res, {
          chunkSize: 4 * 1024,
          chunkDelayMs: 120
        });
        return;
      }
      // Keep other streams brisk (~2 MiB/s) so multiple streams are concurrently active long enough for watchdog comparison
      serveRangeData(data, req, res, {
        chunkSize: 64 * 1024,
        chunkDelayMs: 25
      });
    });

    const dir = makeTempDir();
    const startMs = performance.now();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'slow-recycle',
        url: `${baseUrl}/recycle.bin`,
        filename: 'recycle.bin',
        saveDir: dir,
        threads: 4
      }),
      {
        minChunkBytes: 512 * 1024,
        minSplitRemaining: 512 * 1024,
        slowStreamGraceMs: 350,
        requestTimeoutMs: 10_000
      }
    );
    const snap = await runner.start();
    const elapsedMs = performance.now() - startMs;

    expect(snap.status).toBe('completed');
    expect(slowConnectionTriggered).toBe(true);
    expect(rangeReqCount).toBeGreaterThan(4);
    // Without recycling/stealing, 2 MiB at 32 KiB/s would take >60 seconds; with recycling + stealing it finishes in a few seconds
    expect(elapsedMs).toBeLessThan(8000);
    expect(fileSha256(snap.targetPath)).toBe(expectedHash);
  });

  it('does not over-split small files at cold start when configured with 64 threads', async () => {
    const data = makeDeterministicBuffer(4 * 1024 * 1024, 0xa7);
    const expectedHash = sha256(data);
    const initialRanges: string[] = [];

    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      if (range && range !== 'bytes=0-0') {
        initialRanges.push(range);
      }
      serveRangeData(data, req, res, {
        chunkSize: 64 * 1024,
        chunkDelayMs: 4
      });
    });

    const dir = makeTempDir();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'no-cold-start-oversplit',
        url: `${baseUrl}/small4m.bin`,
        filename: 'small4m.bin',
        saveDir: dir,
        threads: 64
      }),
      {
        minChunkBytes: 2 * 1024 * 1024,
        minSplitRemaining: 512 * 1024
      }
    );
    const snap = await runner.start();

    expect(snap.status).toBe('completed');
    expect(fileSha256(snap.targetPath)).toBe(expectedHash);
    // 4 MiB / 2 MiB minChunkBytes => 2 initial segments; no 0ms over-splitting storm
    expect(initialRanges.length).toBeLessThanOrEqual(4);
    expect(initialRanges.slice(0, 2).sort()).toEqual([
      `bytes=0-${2 * 1024 * 1024 - 1}`,
      `bytes=${2 * 1024 * 1024}-${4 * 1024 * 1024 - 1}`
    ]);
  });

  it('handles hundreds of tiny chunks cleanly via bounded writev batching and preserves SHA-256', async () => {
    const data = makeDeterministicBuffer(256 * 1024, 0xb8);
    const expectedHash = sha256(data);

    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      const start = match ? Number(match[1]) : 0;
      const end = match && match[2] ? Math.min(Number(match[2]), data.length - 1) : data.length - 1;
      const slice = data.subarray(start, end + 1);
      res.writeHead(match ? 206 : 200, {
        'Content-Length': String(slice.length),
        ...(match ? { 'Content-Range': `bytes ${start}-${end}/${data.length}`, 'Accept-Ranges': 'bytes' } : {})
      });
      if (range === 'bytes=0-0') {
        res.end(slice);
        return;
      }
      // Truly emit 512-byte TCP chunks asynchronously so >250 chunks arrive per segment
      let off = 0;
      const sendNext = (): void => {
        if (res.destroyed || res.writableEnded) return;
        const endOff = Math.min(off + 512, slice.length);
        res.write(slice.subarray(off, endOff));
        off = endOff;
        if (off >= slice.length) {
          res.end();
        } else {
          setImmediate(sendNext);
        }
      };
      sendNext();
    });

    const dir = makeTempDir();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'tiny-chunks-writev',
        url: `${baseUrl}/tiny.bin`,
        filename: 'tiny.bin',
        saveDir: dir,
        threads: 2
      }),
      { minChunkBytes: 128 * 1024 }
    );
    const snap = await runner.start();

    expect(snap.status).toBe('completed');
    expect(fileSha256(snap.targetPath)).toBe(expectedHash);
  });

  it('writeFullBuffers splits >128 buffers, skips empty buffers, and handles partial writev progress', async () => {
    const chunks: Buffer[] = [];
    const expectedParts: Buffer[] = [];
    for (let i = 0; i < 300; i++) {
      if (i % 7 === 0) {
        chunks.push(Buffer.alloc(0));
      }
      const buf = makeDeterministicBuffer(37, i + 1);
      chunks.push(buf);
      expectedParts.push(buf);
    }
    const expected = Buffer.concat(expectedParts);
    const target = Buffer.alloc(expected.length + 64);
    let maxViewsPerCall = 0;
    let writevCalls = 0;

    const fakeFh = {
      async writev(buffers: ArrayBufferView[], position?: number): Promise<{ bytesWritten: number; buffers: ArrayBufferView[] }> {
        writevCalls++;
        maxViewsPerCall = Math.max(maxViewsPerCall, buffers.length);
        // Simulate short writev returning at most 113 bytes per syscall
        let budget = 113;
        let written = 0;
        const basePos = position ?? 0;
        for (const view of buffers) {
          const src = Buffer.from(view.buffer, view.byteOffset, view.byteLength);
          const take = Math.min(budget, src.length);
          if (take <= 0) break;
          src.copy(target, basePos + written, 0, take);
          written += take;
          budget -= take;
        }
        return { bytesWritten: written, buffers };
      },
      async write() {
        throw new Error('Unexpected single write call');
      }
    } as unknown as FileHandle;

    await writeFullBuffers(fakeFh, chunks, 16);
    expect(maxViewsPerCall).toBeLessThanOrEqual(128);
    expect(writevCalls).toBeGreaterThan(20);
    expect(target.subarray(16, 16 + expected.length).equals(expected)).toBe(true);
  });

  it('propagates AbortError if aborted during secondary bytes=1-1 Range verification', async () => {
    const data = makeDeterministicBuffer(64 * 1024, 0xc9);
    const ac = new AbortController();

    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      if (range === 'bytes=0-0') {
        res.writeHead(200, {
          'Content-Length': String(data.length),
          'Accept-Ranges': 'bytes'
        });
        res.end(data);
        return;
      }
      if (range === 'bytes=1-1') {
        // Hang long enough for caller abort to trigger
        ac.abort();
        return;
      }
      serveRangeData(data, req, res);
    });

    await expect(
      probeUrl(`${baseUrl}/abort-verify.bin`, undefined, { signal: ac.signal, timeoutMs: 2000 })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('propagates custom non-AbortError reason during secondary bytes=1-1 Range verification', async () => {
    const data = makeDeterministicBuffer(64 * 1024, 0xcb);
    const ac = new AbortController();

    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      if (range === 'bytes=0-0') {
        res.writeHead(200, {
          'Content-Length': String(data.length),
          'Accept-Ranges': 'bytes'
        });
        res.end(data);
        return;
      }
      if (range === 'bytes=1-1') {
        ac.abort(new Error('custom-stop-reason'));
        return;
      }
      serveRangeData(data, req, res);
    });

    await expect(
      probeUrl(`${baseUrl}/abort-custom.bin`, undefined, { signal: ac.signal, timeoutMs: 2000 })
    ).rejects.toThrow('custom-stop-reason');
  });

  it('falls back to single-stream when secondary bytes=1-1 probe returns wrong start offset bytes 0-...', async () => {
    const data = makeDeterministicBuffer(64 * 1024, 0xcd);
    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      if (range === 'bytes=0-0') {
        res.writeHead(200, {
          'Content-Length': String(data.length),
          'Accept-Ranges': 'bytes'
        });
        res.end(data);
        return;
      }
      if (range === 'bytes=1-1') {
        res.writeHead(206, {
          'Content-Length': '1',
          'Content-Range': `bytes 0-0/${data.length}`
        });
        res.end(data.subarray(0, 1));
        return;
      }
      serveRangeData(data, req, res);
    });

    const probe = await probeUrl(`${baseUrl}/bad-range-start.bin`);
    expect(probe.supportsRange).toBe(false);
    expect(probe.totalBytes).toBe(data.length);
  });

  it('does not trigger false idle timeouts or slow-stream recycles while paused by global rate limiting', async () => {
    const data = makeDeterministicBuffer(512 * 1024, 0xda);
    const expectedHash = sha256(data);
    let rangeReqCount = 0;

    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      if (range && range !== 'bytes=0-0') {
        rangeReqCount++;
      }
      serveRangeData(data, req, res, { chunkSize: 64 * 1024, chunkDelayMs: 0 });
    });

    const { TokenBucketRateLimiter } = await import('../../src/main/download/rate-limiter');
    // 512 KiB at 384 KiB/s takes ~1.3s, far longer than requestTimeoutMs = 250ms
    const limiter = new TokenBucketRateLimiter(384 * 1024);
    const dir = makeTempDir();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'rate-limit-no-false-timeout',
        url: `${baseUrl}/limited.bin`,
        filename: 'limited.bin',
        saveDir: dir,
        threads: 2
      }),
      {
        minChunkBytes: 256 * 1024,
        requestTimeoutMs: 250,
        slowStreamGraceMs: 200,
        rateLimiter: limiter
      }
    );

    const snap = await runner.start();
    expect(snap.status).toBe('completed');
    expect(rangeReqCount).toBeLessThanOrEqual(3);
    expect(fileSha256(snap.targetPath)).toBe(expectedHash);
  });

  it('pauses promptly during strict global rate limiting without waiting for pending token refill', async () => {
    const data = makeDeterministicBuffer(1024 * 1024, 0xeb);
    const { baseUrl } = await startServer((req, res) => {
      serveRangeData(data, req, res, { chunkSize: 64 * 1024, chunkDelayMs: 0 });
    });

    const { TokenBucketRateLimiter } = await import('../../src/main/download/rate-limiter');
    // Extremely strict limit (8 KiB/s): waiting for tokens would take many seconds
    const limiter = new TokenBucketRateLimiter(8 * 1024);
    const dir = makeTempDir();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'rate-limit-fast-pause',
        url: `${baseUrl}/slow-pause.bin`,
        filename: 'slow-pause.bin',
        saveDir: dir,
        threads: 2
      }),
      { minChunkBytes: 512 * 1024, rateLimiter: limiter }
    );

    const runPromise = runner.start();
    await new Promise((r) => setTimeout(r, 150));
    const pauseStart = Date.now();
    await runner.pause();
    const snap = await runPromise;
    const pauseElapsedMs = Date.now() - pauseStart;

    expect(snap.status).toBe('paused');
    expect(pauseElapsedMs).toBeLessThan(1500);
  });

  it('classifies concurrent-limit 403 as throttle when healthy streams are active without marking expired', async () => {
    const data = makeDeterministicBuffer(1024 * 1024, 0x101);
    const expectedHash = sha256(data);
    let activeRangeStreams = 0;
    let rejected403Count = 0;

    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      if (range === 'bytes=0-0') {
        serveRangeData(data, req, res);
        return;
      }
      if (activeRangeStreams >= 2) {
        rejected403Count++;
        res.writeHead(403);
        res.end('Concurrent limit exceeded');
        return;
      }
      activeRangeStreams++;
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        activeRangeStreams = Math.max(0, activeRangeStreams - 1);
      };
      res.once('close', release);
      res.once('finish', release);
      serveRangeData(data, req, res, {
        chunkSize: 16 * 1024,
        chunkDelayMs: 20
      });
    });

    const dir = makeTempDir();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'concurrent-limit-403',
        url: `${baseUrl}/limited403.bin`,
        filename: 'limited403.bin',
        saveDir: dir,
        threads: 6
      }),
      {
        minChunkBytes: 128 * 1024,
        baseRetryDelayMs: 30,
        adaptiveConcurrency: true
      }
    );

    const snap = await runner.start();

    expect(rejected403Count).toBeGreaterThan(0);
    expect(snap.status).toBe('completed');
    expect(snap.throttleCount).toBeGreaterThanOrEqual(1);
    expect(snap.activeTargetThreads).toBeDefined();
    expect(snap.activeTargetThreads!).toBeLessThan(6);
    expect(fileSha256(snap.targetPath)).toBe(expectedHash);
  });

  it('marks genuine 403 (0 healthy streams) and 410 as expired with LINK_EXPIRED', async () => {
    const data = makeDeterministicBuffer(512 * 1024, 0x102);

    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      if (range === 'bytes=0-0') {
        serveRangeData(data, req, res);
        return;
      }
      if (req.url === '/gone-410') {
        res.writeHead(410);
        res.end('Gone');
        return;
      }
      res.writeHead(403);
      res.end('Forbidden');
    });

    const dir = makeTempDir();

    const runner403 = new TaskRunner(
      makeTaskSnapshot({
        id: 'genuine-403',
        url: `${baseUrl}/expired-403`,
        filename: 'expired-403.bin',
        saveDir: dir,
        threads: 4
      }),
      { minChunkBytes: 128 * 1024, baseRetryDelayMs: 10 }
    );
    const snap403 = await runner403.start();
    expect(snap403.status).toBe('expired');
    expect(snap403.errorMessage).toMatch(/403/);

    const runner410 = new TaskRunner(
      makeTaskSnapshot({
        id: 'genuine-410',
        url: `${baseUrl}/gone-410`,
        filename: 'gone-410.bin',
        saveDir: dir,
        threads: 4
      }),
      { minChunkBytes: 128 * 1024, baseRetryDelayMs: 10 }
    );
    const snap410 = await runner410.start();
    expect(snap410.status).toBe('expired');
    expect(snap410.errorMessage).toMatch(/410/);
  });

  it('reduces concurrency on HTTP 429 with Retry-After and completes with intact SHA-256', async () => {
    const logDir = makeTempDir();
    const log = new DownloadLog(logDir);
    const data = makeDeterministicBuffer(1024 * 1024, 0x103);
    const expectedHash = sha256(data);
    let activeRangeStreams = 0;
    let rateLimited429Count = 0;

    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      if (range === 'bytes=0-0') {
        serveRangeData(data, req, res);
        return;
      }
      if (activeRangeStreams >= 2) {
        rateLimited429Count++;
        res.writeHead(429, { 'Retry-After': '1' });
        res.end('Too Many Requests');
        return;
      }
      activeRangeStreams++;
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        activeRangeStreams = Math.max(0, activeRangeStreams - 1);
      };
      res.once('close', release);
      res.once('finish', release);
      serveRangeData(data, req, res, {
        chunkSize: 32 * 1024,
        chunkDelayMs: 15
      });
    });

    const dir = makeTempDir();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'throttle-429',
        url: `${baseUrl}/limit429.bin`,
        filename: 'limit429.bin',
        saveDir: dir,
        threads: 6
      }),
      {
        log,
        minChunkBytes: 128 * 1024,
        baseRetryDelayMs: 20,
        adaptiveConcurrency: true
      }
    );

    const snap = await runner.start();

    expect(rateLimited429Count).toBeGreaterThan(0);
    const events = await readEvents(log, logDir);
    expect(events.filter(row => row.event === 'sample').at(-1)?.http429).toBe(rateLimited429Count);
    expect(events.find(row => row.event === 'downloading')?.targetThreads).toBe(6);
    expect(events).toContainEqual(expect.objectContaining({
      event: 'concurrency', reason: 'throttle', http: 429, previousTarget: 6, targetThreads: 3
    }));
    expect(snap.status).toBe('completed');
    expect(snap.throttleCount).toBeGreaterThanOrEqual(1);
    expect(snap.activeTargetThreads).toBeDefined();
    expect(snap.activeTargetThreads!).toBeLessThan(6);
    expect(fileSha256(snap.targetPath)).toBe(expectedHash);
  });

  it('pre-allocates fresh >=4MiB .part files, preserves bytes on resume without truncating, and fast-fails on ENOSPC', async () => {
    const data = makeDeterministicBuffer(4 * 1024 * 1024, 0x104);
    const expectedHash = sha256(data);
    let slowMode = true;

    const { baseUrl } = await startServer((req, res) => {
      serveRangeData(data, req, res, {
        chunkSize: 64 * 1024,
        chunkDelayMs: slowMode ? 10 : 0
      });
    });

    const dir = makeTempDir();

    // (a) Fresh 4 MiB download pre-allocates .part to full totalBytes immediately
    const freshId = 'prealloc-fresh';
    const freshPartPath = join(dir, `prealloc.bin.lswift-${freshId}.part`);
    let observedPartSizeDuringDownload = -1;
    let pauseTriggered = false;
    let runner1!: TaskRunner;

    runner1 = new TaskRunner(
      makeTaskSnapshot({
        id: freshId,
        url: `${baseUrl}/prealloc.bin`,
        filename: 'prealloc.bin',
        saveDir: dir,
        threads: 4
      }),
      {
        minChunkBytes: 512 * 1024,
        onSnapshot: (snap) => {
          if (snap.status === 'downloading' && snap.downloadedBytes > 0 && observedPartSizeDuringDownload < 0) {
            if (existsSync(freshPartPath)) {
              observedPartSizeDuringDownload = statSync(freshPartPath).size;
            }
          }
          if (!pauseTriggered && snap.status === 'downloading' && snap.downloadedBytes >= 512 * 1024) {
            pauseTriggered = true;
            void runner1.pause();
          }
        }
      }
    );

    const pausedSnap = await runner1.start();
    expect(pausedSnap.status).toBe('paused');
    expect(observedPartSizeDuringDownload).toBe(data.length);
    expect(statSync(freshPartPath).size).toBe(data.length);

    // (b) Resume on existing non-empty .part MUST NOT call preallocateFile/truncate and preserves existing bytes
    const progressedSeg = pausedSnap.segments.find((s) => s.downloaded > 0)!;
    expect(progressedSeg).toBeDefined();
    const savedSliceBeforeResume = readFileSync(freshPartPath).subarray(
      progressedSeg.start,
      progressedSeg.start + progressedSeg.downloaded
    );
    expect(
      savedSliceBeforeResume.equals(
        data.subarray(progressedSeg.start, progressedSeg.start + progressedSeg.downloaded)
      )
    ).toBe(true);

    let resumePreallocCalls = 0;
    slowMode = false;
    const runner2 = new TaskRunner(pausedSnap, {
      minChunkBytes: 512 * 1024,
      preallocateFile: async (fh, size) => {
        resumePreallocCalls++;
        await fh.truncate(size);
      }
    });
    const completedSnap = await runner2.start();
    expect(resumePreallocCalls).toBe(0);
    expect(completedSnap.status).toBe('completed');
    expect(fileSha256(completedSnap.targetPath)).toBe(expectedHash);

    // (c) Simulated ENOSPC during pre-allocation fast-fails into error state and cleans up empty .part
    const enospcId = 'prealloc-enospc';
    const enospcPartPath = join(dir, `enospc.bin.lswift-${enospcId}.part`);
    const runnerEnospc = new TaskRunner(
      makeTaskSnapshot({
        id: enospcId,
        url: `${baseUrl}/enospc.bin`,
        filename: 'enospc.bin',
        saveDir: dir,
        threads: 4
      }),
      {
        minChunkBytes: 512 * 1024,
        preallocateFile: async () => {
          const err = new Error('No space left on device') as NodeJS.ErrnoException;
          err.code = 'ENOSPC';
          throw err;
        }
      }
    );
    const enospcSnap = await runnerEnospc.start();
    expect(enospcSnap.status).toBe('error');
    expect(enospcSnap.errorMessage).toContain('磁盘空间不足');
    expect(existsSync(enospcPartPath)).toBe(false);
    const enospcMetaPath = join(dir, `enospc.bin.lswift-${enospcId}.meta.json`);
    expect(existsSync(enospcMetaPath)).toBe(false);
  });

  it('fails over to healthy mirrorUrls and writes sanitized gigabit telemetry to download.jsonl', async () => {
    const data = makeDeterministicBuffer(1024 * 1024, 0x105);
    const expectedHash = sha256(data);
    let primaryHits = 0;
    let mirrorHits = 0;

    const primary = await startServer((_req, res) => {
      primaryHits++;
      res.writeHead(503);
      res.end('Primary unavailable');
    });

    const mirror = await startServer((req, res) => {
      mirrorHits++;
      serveRangeData(data, req, res);
    });

    const dir = makeTempDir();
    const logDir = join(dir, 'logs');
    const log = new DownloadLog(logDir);
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'mirror-failover-task',
        url: `${primary.baseUrl}/secret-primary-path.bin?token=private123`,
        mirrorUrls: [`${mirror.baseUrl}/secret-mirror-path.bin?sig=supersecret`],
        filename: 'secret-report-2026.bin',
        saveDir: dir,
        threads: 4
      }),
      {
        minChunkBytes: 256 * 1024,
        baseRetryDelayMs: 10,
        log
      }
    );

    const snap = await runner.start();
    await log.flush();

    expect(snap.status).toBe('completed');
    expect(primaryHits).toBeGreaterThan(0);
    expect(mirrorHits).toBeGreaterThan(0);
    expect(snap.endpointCount).toBeGreaterThanOrEqual(2);
    expect(fileSha256(snap.targetPath)).toBe(expectedHash);

    const rawLog = readFileSync(join(logDir, 'download.jsonl'), 'utf8');
    expect(rawLog).not.toMatch(
      /127\.0\.0\.1|http:\/\/|secret-report-2026|secret-primary|secret-mirror|private123|supersecret/i
    );

    const rows = rawLog
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const sampleRow = rows.find((row) => row.event === 'sample');
    expect(sampleRow).toBeDefined();
    expect(typeof sampleRow!.targetThreads).toBe('number');
    expect(Number.isFinite(sampleRow!.targetThreads)).toBe(true);
    expect(typeof sampleRow!.endpoints).toBe('number');
    expect(sampleRow!.endpoints as number).toBeGreaterThanOrEqual(2);
    expect(typeof sampleRow!.throttleCount).toBe('number');
    expect(Number.isFinite(sampleRow!.throttleCount)).toBe(true);
    expect(typeof sampleRow!.writeP95Ms).toBe('number');
    expect(Number.isFinite(sampleRow!.writeP95Ms)).toBe(true);
    expect(sampleRow!.writeP95Ms as number).toBeGreaterThanOrEqual(0);
  });

  it('completes via healthy mirror when primary returns 403 without false LINK_EXPIRED', async () => {
    const data = makeDeterministicBuffer(1024 * 1024, 0x106);
    const expectedHash = sha256(data);
    let primaryHits = 0;
    let mirrorHits = 0;

    const primary = await startServer((_req, res) => {
      primaryHits++;
      res.writeHead(403);
      res.end('Primary forbidden');
    });

    const mirror = await startServer((req, res) => {
      mirrorHits++;
      serveRangeData(data, req, res);
    });

    const dir = makeTempDir();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'primary-403-mirror-ok',
        url: `${primary.baseUrl}/file.bin`,
        mirrorUrls: [`${mirror.baseUrl}/file.bin`],
        filename: 'primary-403-mirror-ok.bin',
        saveDir: dir,
        threads: 6
      }),
      {
        minChunkBytes: 128 * 1024,
        baseRetryDelayMs: 10
      }
    );

    const snap = await runner.start();

    expect(snap.status).toBe('completed');
    expect(primaryHits).toBeGreaterThan(0);
    expect(mirrorHits).toBeGreaterThan(0);
    expect(fileSha256(snap.targetPath)).toBe(expectedHash);
  });

  it('retries primary 503 during probe even when trailing mirror returns 403', async () => {
    const data = makeDeterministicBuffer(512 * 1024, 0x107);
    const expectedHash = sha256(data);
    let primaryProbeAttempts = 0;
    let mirrorHits = 0;

    const primary = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      if (range === 'bytes=0-0' || req.method === 'HEAD') {
        primaryProbeAttempts++;
        if (primaryProbeAttempts === 1) {
          res.writeHead(503);
          res.end('Temporarily unavailable');
          return;
        }
      }
      serveRangeData(data, req, res);
    });

    const mirror = await startServer((_req, res) => {
      mirrorHits++;
      res.writeHead(403);
      res.end('Mirror forbidden');
    });

    const dir = makeTempDir();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'primary-503-trailing-403',
        url: `${primary.baseUrl}/retry-probe.bin`,
        mirrorUrls: [`${mirror.baseUrl}/retry-probe.bin`],
        filename: 'retry-probe.bin',
        saveDir: dir,
        threads: 4
      }),
      {
        minChunkBytes: 128 * 1024,
        baseRetryDelayMs: 10,
        maxRetries: 3
      }
    );

    const snap = await runner.start();

    expect(snap.status).toBe('completed');
    expect(primaryProbeAttempts).toBeGreaterThanOrEqual(2);
    expect(mirrorHits).toBeGreaterThan(0);
    expect(fileSha256(snap.targetPath)).toBe(expectedHash);
  });

  it('degrades gracefully when preallocateFile throws EOPNOTSUPP and completes with valid SHA-256', async () => {
    const data = makeDeterministicBuffer(4 * 1024 * 1024, 0x108);
    const expectedHash = sha256(data);
    let preallocAttempts = 0;

    const { baseUrl } = await startServer((req, res) => {
      serveRangeData(data, req, res);
    });

    const dir = makeTempDir();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const runner = new TaskRunner(
        makeTaskSnapshot({
          id: 'prealloc-eopnotsupp',
          url: `${baseUrl}/eopnotsupp.bin`,
          filename: 'eopnotsupp.bin',
          saveDir: dir,
          threads: 4
        }),
        {
          minChunkBytes: 512 * 1024,
          preallocateFile: async () => {
            preallocAttempts++;
            const err = new Error('Operation not supported') as NodeJS.ErrnoException;
            err.code = 'EOPNOTSUPP';
            throw err;
          }
        }
      );

      const snap = await runner.start();

      expect(preallocAttempts).toBe(1);
      expect(snap.status).toBe('completed');
      expect(fileSha256(snap.targetPath)).toBe(expectedHash);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it.each([true, false])('bounds repeated resets by confirmed range progress (%s)', async progress => {
    const data = makeDeterministicBuffer(512 * 1024);
    const starts: number[] = [];
    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range!;
      if (range === 'bytes=0-0' || starts.length >= 8) return serveRangeData(data, req, res);
      const start = Number(range.split(/[=-]/)[1]);
      starts.push(start);
      if (!progress) return void req.socket.resetAndDestroy();
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${data.length - 1}/${data.length}`,
        'Content-Length': data.length - start
      });
      res.write(data.subarray(start, start + 32768));
      setTimeout(() => res.destroy(), 15);
    });
    const runner = new TaskRunner(makeTaskSnapshot({
      id: 'partial-reset', url: baseUrl, filename: 'partial.bin', saveDir: makeTempDir(), threads: 1
    }), { maxRetries: 2, baseRetryDelayMs: 5, minChunkBytes: data.length });
    const snap = await runner.start();
    if (!progress) {
      expect(starts).toEqual([0, 0, 0]);
      expect(snap.status).toBe('error');
      return;
    }
    expect(snap.status, snap.errorMessage).toBe('completed');
    expect(starts).toEqual(Array.from({ length: 8 }, (_, i) => i * 32768));
    expect(fileSha256(snap.targetPath)).toBe(sha256(data));
  });


  it('honors a lower target before reconnecting workers already in retry delay', async () => {
    const data = makeDeterministicBuffer(1024 * 1024);
    const first: IncomingMessage[] = [];
    let active = 0;
    let peak = 0;
    const { baseUrl } = await startServer((req, res) => {
      if (req.headers.range === 'bytes=0-0') return serveRangeData(data, req, res);
      if (first.length < 4) {
        first.push(req);
        if (first.length === 4) first.forEach(r => r.socket.resetAndDestroy());
        return;
      }
      peak = Math.max(peak, ++active);
      res.once('close', () => { active--; });
      serveRangeData(data, req, res, { chunkSize: 32768, chunkDelayMs: 10 });
    });
    const runner = new TaskRunner(makeTaskSnapshot({
      id: 'retry-limit', url: baseUrl, filename: 'retry.bin', saveDir: makeTempDir(), threads: 4
    }), { adaptiveConcurrency: true, baseRetryDelayMs: 60, minChunkBytes: 128 * 1024 });
    const snap = await runner.start();
    expect(snap.status).toBe('completed');
    expect(snap.activeTargetThreads).toBe(2);
    expect(peak).toBeLessThanOrEqual(2);
    expect(fileSha256(snap.targetPath)).toBe(sha256(data));
  });


  it('triggers concurrency backoff on reset_storm (>=3 ECONNRESET within 5s) and completes with valid SHA-256', async () => {
    const logDir = makeTempDir();
    const log = new DownloadLog(logDir);
    const data = makeDeterministicBuffer(1024 * 1024, 0x109);
    const expectedHash = sha256(data);
    let resetCount = 0;

    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      if (range === 'bytes=0-0') {
        serveRangeData(data, req, res);
        return;
      }
      if (resetCount < 4) {
        resetCount++;
        // Send RST immediately to trigger ECONNRESET on the client
        req.socket.resetAndDestroy();
        return;
      }
      serveRangeData(data, req, res);
    });

    const dir = makeTempDir();
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'reset-storm-backoff',
        url: `${baseUrl}/reset-storm.bin`,
        filename: 'reset-storm.bin',
        saveDir: dir,
        threads: 6
      }),
      {
        log,
        minChunkBytes: 128 * 1024,
        baseRetryDelayMs: 20,
        maxRetries: 6,
        adaptiveConcurrency: true
      }
    );

    const snap = await runner.start();

    expect(resetCount).toBe(4);
    const events = await readEvents(log, logDir);
    expect(events).toContainEqual(expect.objectContaining({
      event: 'concurrency', reason: 'reset_storm', previousTarget: 6, targetThreads: 3
    }));
    const sample = events.filter(event => event.event === 'sample').at(-1)!;
    expect(sample.resetCount).toBe(4);
    expect(sample.requestAttempts).toBe(Number(sample.responses) + resetCount);
    expect(sample.acceptedStreams).toBe(sample.responses);
    expect(sample.acceptedStreams).toBeGreaterThan(0);
    expect(sample.averageBps).toBeGreaterThan(0);
    expect(snap.status).toBe('completed');
    expect(snap.activeTargetThreads).toBeDefined();
    expect(snap.activeTargetThreads!).toBeLessThan(6);
    expect(snap.throttleCount).toBeGreaterThanOrEqual(1);
    expect(fileSha256(snap.targetPath)).toBe(expectedHash);
  });

  it('flushes buffered slow-stream bytes to disk after ~2s even when well below 1 MiB', async () => {
    const data = makeDeterministicBuffer(1024 * 1024, 0x110);
    const chunkSize = 32 * 1024;
    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      if (range === 'bytes=0-0') {
        serveRangeData(data, req, res);
        return;
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = match ? Number(match[1]) : 0;
      const end = match ? Number(match[2]) : data.length - 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
        'Content-Length': String(end - start + 1),
        'Accept-Ranges': 'bytes'
      });
      // Send a single 32 KiB chunk (far below WRITE_COALESCE_BYTES = 1 MiB) and keep stream open
      res.write(data.subarray(start, Math.min(end + 1, start + chunkSize)));
    });

    const dir = makeTempDir();
    const taskId = 'slow-stream-age-flush';
    const partPath = join(dir, `slow-age.bin.lswift-${taskId}.part`);
    const metaPath = join(dir, `slow-age.bin.lswift-${taskId}.meta.json`);
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: taskId,
        url: `${baseUrl}/slow-age.bin`,
        filename: 'slow-age.bin',
        saveDir: dir,
        threads: 1
      }),
      {
        minChunkBytes: data.length,
        requestTimeoutMs: 10_000,
        metaFlushIntervalMs: 50
      }
    );

    const runPromise = runner.start();
    const deadline = Date.now() + 4500;
    let persisted = false;
    while (Date.now() < deadline) {
      if (existsSync(partPath) && existsSync(metaPath)) {
        const onDisk = readFileSync(partPath);
        if (onDisk.length >= chunkSize && onDisk.subarray(0, chunkSize).equals(data.subarray(0, chunkSize))) {
          const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
            segments: Array<{ downloaded: number }>;
          };
          if ((meta.segments[0]?.downloaded ?? 0) >= chunkSize) {
            persisted = true;
            break;
          }
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(persisted).toBe(true);

    const canceledSnap = await runner.cancel(true);
    await runPromise;
    expect(canceledSnap.status).toBe('canceled');
  });

  it('flushes buffered single-stream slow bytes to disk after ~2s even when well below 1 MiB', async () => {
    const data = makeDeterministicBuffer(512 * 1024, 0x113);
    const chunkSize = 32 * 1024;
    const { baseUrl } = await startServer((_req, res) => {
      // Respond 200 OK without Accept-Ranges so TaskRunner uses streamSingleOnce()
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(data.length),
        'Accept-Ranges': 'none'
      });
      res.write(data.subarray(0, chunkSize));
    });

    const dir = makeTempDir();
    const taskId = 'single-stream-age-flush';
    const partPath = join(dir, `single-slow-age.bin.lswift-${taskId}.part`);
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: taskId,
        url: `${baseUrl}/single-slow-age.bin`,
        filename: 'single-slow-age.bin',
        saveDir: dir,
        threads: 4
      }),
      {
        requestTimeoutMs: 10_000
      }
    );

    const runPromise = runner.start();
    const deadline = Date.now() + 4500;
    let persisted = false;
    while (Date.now() < deadline) {
      if (existsSync(partPath)) {
        const onDisk = readFileSync(partPath);
        if (onDisk.length >= chunkSize && onDisk.subarray(0, chunkSize).equals(data.subarray(0, chunkSize))) {
          persisted = true;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(persisted).toBe(true);

    const canceledSnap = await runner.cancel(true);
    await runPromise;
    expect(canceledSnap.status).toBe('canceled');
  });

  it('stops speed sampling immediately on cancel() and never emits a backwards downloadedBytes regression', async () => {
    const data = makeDeterministicBuffer(2 * 1024 * 1024, 0x111);
    const { baseUrl } = await startServer((req, res) => {
      serveRangeData(data, req, res, {
        chunkSize: 64 * 1024,
        chunkDelayMs: 60
      });
    });

    const dir = makeTempDir();
    const logDir = makeTempDir();
    const log = new DownloadLog(logDir);
    const observedDownloaded: number[] = [];
    let cancelPromise: Promise<DownloadTaskSnapshot> | null = null;
    let runner!: TaskRunner;

    runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'cancel-no-regress',
        url: `${baseUrl}/cancel.bin`,
        filename: 'cancel.bin',
        saveDir: dir,
        threads: 4
      }),
      {
        log,
        minChunkBytes: 256 * 1024,
        requestTimeoutMs: 10_000,
        onSnapshot: (snap) => {
          observedDownloaded.push(snap.downloadedBytes);
          // Trigger cancel while each segment holds buffered data (< 1 MiB) in pendingBuffers
          if (!cancelPromise && snap.status === 'downloading' && snap.downloadedBytes >= 256 * 1024) {
            cancelPromise = runner.cancel(true);
          }
        }
      }
    );

    const finalSnap = await runner.start();
    expect(cancelPromise).not.toBeNull();
    const canceledSnap = await cancelPromise!;

    expect(finalSnap.status).toBe('canceled');
    expect(canceledSnap.status).toBe('canceled');
    expect(observedDownloaded.length).toBeGreaterThan(1);
    for (let i = 1; i < observedDownloaded.length; i++) {
      expect(observedDownloaded[i]).toBeGreaterThanOrEqual(observedDownloaded[i - 1]);
    }
    expect(canceledSnap.downloadedBytes).toBeGreaterThanOrEqual(
      observedDownloaded[observedDownloaded.length - 1]
    );

    const events = await readEvents(log, logDir);
    const canceledIndex = events.findIndex((row) => row.event === 'canceled');
    expect(canceledIndex).toBeGreaterThan(0);
    const postCancelSamples = events.slice(canceledIndex + 1).filter((row) => row.event === 'sample');
    expect(postCancelSamples).toHaveLength(0);

    const progressEvents = events.filter(
      (row) => row.event === 'sample' || row.event === 'canceled'
    );
    for (let i = 1; i < progressEvents.length; i++) {
      expect(Number(progressEvents[i].bytes)).toBeGreaterThanOrEqual(
        Number(progressEvents[i - 1].bytes)
      );
    }
  });

  it('decays speedBps to 0 and skips blind ramp_up when stalled after reset_storm', async () => {
    const data = makeDeterministicBuffer(1024 * 1024, 0x112);
    let requestSeq = 0;

    const { baseUrl } = await startServer((req, res) => {
      const range = req.headers.range ?? '';
      if (range === 'bytes=0-0') {
        serveRangeData(data, req, res);
        return;
      }
      requestSeq++;
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = match ? Number(match[1]) : 0;
      const end = match ? Number(match[2]) : data.length - 1;
      if (requestSeq === 1) {
        // Send a small 16 KiB chunk to establish speedBps + lastProgressAtMs, then stall
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${data.length}`,
          'Content-Length': String(end - start + 1),
          'Accept-Ranges': 'bytes'
        });
        res.write(data.subarray(start, Math.min(end + 1, start + 16 * 1024)));
        return;
      }
      if (requestSeq <= 4) {
        // Trigger reset_storm (3 RSTs within 5s)
        req.socket.resetAndDestroy();
        return;
      }
      // Subsequent retries stall completely with 0 bytes
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
        'Content-Length': String(end - start + 1),
        'Accept-Ranges': 'bytes'
      });
    });

    const dir = makeTempDir();
    const logDir = makeTempDir();
    const log = new DownloadLog(logDir);
    const runner = new TaskRunner(
      makeTaskSnapshot({
        id: 'stall-after-reset-storm',
        url: `${baseUrl}/stall-storm.bin`,
        filename: 'stall-storm.bin',
        saveDir: dir,
        threads: 6
      }),
      {
        log,
        minChunkBytes: 128 * 1024,
        baseRetryDelayMs: 20,
        requestTimeoutMs: 10_000,
        adaptiveConcurrency: true,
        adaptiveOptions: {
          cooldownMs: 1000,
          sampleIntervalMs: 500
        }
      }
    );

    const runPromise = runner.start();
    // Wait past both cooldownMs (1000ms) and SPEED_STALL_DECAY_MS (2000ms)
    await new Promise((resolve) => setTimeout(resolve, 2800));

    const midSnap = runner.getSnapshot();
    expect(midSnap.speedBps).toBe(0);
    expect(midSnap.etaSeconds).toBeNull();
    expect(midSnap.throttleCount).toBeGreaterThanOrEqual(1);
    expect(midSnap.activeTargetThreads).toBe(3);

    const canceledSnap = await runner.cancel(true);
    await runPromise;
    expect(canceledSnap.status).toBe('canceled');

    const events = await readEvents(log, logDir);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'concurrency',
        reason: 'reset_storm'
      })
    );
    expect(
      events.some((row) => row.event === 'concurrency' && row.reason === 'ramp_up')
    ).toBe(false);
  });
});
