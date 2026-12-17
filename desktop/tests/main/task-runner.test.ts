import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, truncateSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeUrl } from '../../src/main/download/probe';
import { TaskRunner } from '../../src/main/download/task-runner';
import type { DownloadTaskSnapshot } from '../../src/shared/types';

const activeServers: Server[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-task-runner-'));
  tempDirs.push(dir);
  return dir;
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
    const expireRunner = new TaskRunner(
      makeTaskSnapshot({
        id: expireId,
        url: `${baseUrl}/expiring`,
        filename: 'expiring.bin',
        saveDir: dir,
        threads: 4
      }),
      { minChunkBytes: 256 * 1024, baseRetryDelayMs: 20 }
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
});
