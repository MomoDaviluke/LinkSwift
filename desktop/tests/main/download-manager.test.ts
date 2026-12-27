import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDownloadStateKey } from '../../src/main/download/download-state';
import { DownloadManager } from '../../src/main/download/download-manager';
import { DownloadLog } from '../../src/main/download/download-log';
import type { DownloadTaskSnapshot, DownloadTelemetryPayload } from '../../src/shared/types';

const activeServers: Server[] = [];
const activeManagers: DownloadManager[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-dl-manager-'));
  tempDirs.push(dir);
  return dir;
}

function makeDeterministicBuffer(size: number, seed: number): Buffer {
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
    const next = Math.min(offset + 32 * 1024, slice.length);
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
  timeoutMs = 10000,
  intervalMs = 25
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

afterEach(async () => {
  while (activeManagers.length > 0) {
    const mgr = activeManagers.pop()!;
    await mgr.shutdown().catch(() => undefined);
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

describe('DownloadManager', () => {
  it('persists only the OS-wrapped key and never replaces an inaccessible key', () => {
    const path = join(makeTempDir(), 'downloads.key');
    let unwrapped = '';
    const cipher = {
      isEncryptionAvailable: () => true,
      encrypt: (value: string) => { unwrapped = value; return 'wrapped-key'; },
      decrypt: (value: string) => value === 'wrapped-key' ? unwrapped : ''
    };
    expect(loadDownloadStateKey(path, { ...cipher, isEncryptionAvailable: () => false })).toBeUndefined();
    expect(existsSync(path)).toBe(false);
    const key = loadDownloadStateKey(path, cipher);
    expect(Buffer.from(key!, 'base64')).toHaveLength(32);
    expect(readFileSync(path, 'utf8')).toBe('wrapped-key');
    expect(loadDownloadStateKey(path, { ...cipher, decrypt: () => '' })).toBeUndefined();
    expect(readFileSync(path, 'utf8')).toBe('wrapped-key');
    expect(loadDownloadStateKey(path, cipher)).toBe(key);
  });

  it('resumes an authenticated signed URL after restart without exposing credentials to disk', async () => {
    const data = makeDeterministicBuffer(1024 * 1024, 42);
    const dir = makeTempDir();
    const options = {
      stateFilePath: join(dir, 'downloads.json'), stateKey: Buffer.alloc(32, 9).toString('base64'),
      defaultDownloadDir: dir, defaultThreads: 1, maxConcurrentTasks: 1, speedLimitBps: 0
    };
    let restarted = false;
    const resumed: string[] = [];
    const auth = 'Basic ' + Buffer.from('user:pass').toString('base64');
    const { baseUrl } = await startServer((req, res) => {
      if (req.headers.authorization !== auth || req.url !== '/file?access_token=signed-value') {
        res.writeHead(401).end();
        return;
      }
      if (restarted) resumed.push(req.headers.range ?? 'no-range');
      serveRangeData(data, req, res, restarted ? 0 : 20);
    });
    const first = new DownloadManager(options);
    activeManagers.push(first);
    const url = baseUrl + '/file?access_token=signed-value';
    const task = await first.enqueue({ url, filename: 'auth.bin', headers: { Authorization: auth } });
    await waitFor(() => first.list()[0].downloadedBytes > 0);
    await first.shutdown();
    activeManagers.pop();
    const disk = readFileSync(options.stateFilePath, 'utf8');
    expect(disk).not.toContain(auth);
    expect(disk).not.toContain('signed-value');
    const meta = readFileSync(join(dir, 'auth.bin.lswift-' + task.id + '.meta.json'), 'utf8');
    expect(meta).not.toContain('signed-value');
    const locked = new DownloadManager({ ...options, stateKey: Buffer.alloc(32, 8).toString('base64') });
    expect(locked.list()).toEqual([]);
    await locked.shutdown();
    restarted = true;
    const second = new DownloadManager(options);
    activeManagers.push(second);
    expect(second.list()[0]).toMatchObject({ url, headers: { Authorization: auth }, status: 'paused' });
    expect(await second.resume(task.id)).toBe(true);
    await waitFor(() => second.list()[0].status === 'completed');
    expect(resumed[0]).toMatch(/^bytes=[1-9]/);
    expect(fileSha256(second.list()[0].targetPath)).toBe(sha256(data));
  });

  it('enforces maxConcurrentTasks = 2 across 4 queued tasks and completes all of them', async () => {
    const files = new Map<string, Buffer>([
      ['/f1', makeDeterministicBuffer(512 * 1024, 1)],
      ['/f2', makeDeterministicBuffer(512 * 1024, 2)],
      ['/f3', makeDeterministicBuffer(512 * 1024, 3)],
      ['/f4', makeDeterministicBuffer(512 * 1024, 4)]
    ]);

    const { baseUrl } = await startServer((req, res) => {
      const buf = files.get(req.url ?? '');
      if (!buf) {
        res.writeHead(404);
        res.end();
        return;
      }
      serveRangeData(buf, req, res, 15);
    });

    const dir = makeTempDir();
    let maxObservedActive = 0;
    const telemetryEvents: DownloadTelemetryPayload[] = [];

    const manager = new DownloadManager({
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 2,
      speedLimitBps: 0,
      minChunkBytes: 128 * 1024,
      telemetryIntervalMs: 50,
      onTelemetry: (payload) => {
        telemetryEvents.push(payload);
        if (payload.activeCount > maxObservedActive) {
          maxObservedActive = payload.activeCount;
        }
      }
    });
    activeManagers.push(manager);

    const t1 = await manager.enqueue({ url: `${baseUrl}/f1`, filename: 'f1.bin' });
    const t2 = await manager.enqueue({ url: `${baseUrl}/f2`, filename: 'f2.bin' });
    const t3 = await manager.enqueue({ url: `${baseUrl}/f3`, filename: 'f3.bin' });
    const t4 = await manager.enqueue({ url: `${baseUrl}/f4`, filename: 'f4.bin' });

    await waitFor(() => manager.list().every((t) => t.status === 'completed'));

    expect(maxObservedActive).toBeGreaterThan(0);
    expect(maxObservedActive).toBeLessThanOrEqual(2);
    expect(telemetryEvents.length).toBeGreaterThan(0);
    const ticks = telemetryEvents.filter(p => p.activeOnly);
    expect(ticks.length).toBeGreaterThan(0);
    expect(ticks.every(p => p.tasks.length <= 2)).toBe(true);
    expect(telemetryEvents.at(-1)?.tasks).toHaveLength(4);

    const byId = new Map(manager.list().map((t) => [t.id, t]));
    expect(fileSha256(byId.get(t1.id)!.targetPath)).toBe(sha256(files.get('/f1')!));
    expect(fileSha256(byId.get(t2.id)!.targetPath)).toBe(sha256(files.get('/f2')!));
    expect(fileSha256(byId.get(t3.id)!.targetPath)).toBe(sha256(files.get('/f3')!));
    expect(fileSha256(byId.get(t4.id)!.targetPath)).toBe(sha256(files.get('/f4')!));
  });

  it('normalizes interrupted active statuses to paused when restoring persisted state on restart', () => {
    const dir = makeTempDir();
    const stateFile = join(dir, 'tasks.json');
    const now = Date.now();

    const persisted: DownloadTaskSnapshot[] = [
      {
        id: 't-dl',
        url: 'http://127.0.0.1:9999/a.bin',
        filename: 'a.bin',
        saveDir: dir,
        targetPath: join(dir, 'a.bin'),
        headers: {},
        status: 'downloading',
        totalBytes: 1024,
        downloadedBytes: 512,
        speedBps: 50000,
        etaSeconds: 10,
        threads: 4,
        supportsRange: true,
        segments: [{ index: 0, start: 0, end: 1023, downloaded: 512, state: 'active' }],
        createdAt: now,
        updatedAt: now
      },
      {
        id: 't-queued',
        url: 'http://127.0.0.1:9999/b.bin',
        filename: 'b.bin',
        saveDir: dir,
        targetPath: join(dir, 'b.bin'),
        headers: {},
        status: 'queued',
        totalBytes: -1,
        downloadedBytes: 0,
        speedBps: 0,
        etaSeconds: null,
        threads: 4,
        supportsRange: false,
        segments: [],
        createdAt: now,
        updatedAt: now
      },
      {
        id: 't-done',
        url: 'http://127.0.0.1:9999/c.bin',
        filename: 'c.bin',
        saveDir: dir,
        targetPath: join(dir, 'c.bin'),
        headers: {},
        status: 'completed',
        totalBytes: 100,
        downloadedBytes: 100,
        speedBps: 0,
        etaSeconds: 0,
        threads: 4,
        supportsRange: true,
        segments: [],
        createdAt: now,
        updatedAt: now,
        completedAt: now
      }
    ];

    writeFileSync(stateFile, JSON.stringify(persisted), 'utf8');

    const manager = new DownloadManager({
      stateFilePath: stateFile,
      defaultDownloadDir: dir,
      defaultThreads: 4,
      maxConcurrentTasks: 2,
      speedLimitBps: 0
    });
    activeManagers.push(manager);

    const list = manager.list();
    expect(list).toHaveLength(3);
    const tDl = list.find((t) => t.id === 't-dl')!;
    expect(tDl.status).toBe('paused');
    expect(tDl.speedBps).toBe(0);
    expect(tDl.etaSeconds).toBeNull();
    expect(tDl.segments[0].state).toBe('pending');

    expect(list.find((t) => t.id === 't-queued')!.status).toBe('paused');
    expect(list.find((t) => t.id === 't-done')!.status).toBe('completed');
  });

  it('supports pause, resume, cancel, remove, clearCompleted, updateUrlAndResume, and shutdown', async () => {
    const data1 = makeDeterministicBuffer(1024 * 1024, 0x71);
    const data2 = makeDeterministicBuffer(1024 * 1024, 0x72);
    let expireHits = 0;

    const { baseUrl } = await startServer((req, res) => {
      if (req.url === '/slow') {
        serveRangeData(data1, req, res, 25);
        return;
      }
      if (req.url === '/fast') {
        serveRangeData(data1, req, res, 0);
        return;
      }
      if (req.url === '/expire') {
        if (req.headers.range === 'bytes=0-0') {
          serveRangeData(data2, req, res, 0);
          return;
        }
        expireHits++;
        if (expireHits === 1) {
          serveRangeData(data2, req, res, 0);
          return;
        }
        res.writeHead(403);
        res.end('expired');
        return;
      }
      if (req.url === '/fresh') {
        serveRangeData(data2, req, res, 0);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const dir = makeTempDir();
    const stateFile = join(dir, 'tasks.json');
    const manager = new DownloadManager({
      stateFilePath: stateFile,
      defaultDownloadDir: dir,
      defaultThreads: 4,
      maxConcurrentTasks: 3,
      speedLimitBps: 0,
      minChunkBytes: 256 * 1024,
      telemetryIntervalMs: 50
    });
    activeManagers.push(manager);

    // 1. Pause & resume
    const slowTask = await manager.enqueue({ url: `${baseUrl}/slow`, filename: 'slow.bin' });
    await waitFor(() => {
      const t = manager.list().find((x) => x.id === slowTask.id);
      return Boolean(t && t.downloadedBytes > 64 * 1024);
    });
    expect(await manager.pause(slowTask.id)).toBe(true);
    expect(manager.list().find((x) => x.id === slowTask.id)!.status).toBe('paused');

    expect(await manager.resume(slowTask.id)).toBe(true);
    await waitFor(() => manager.list().find((x) => x.id === slowTask.id)?.status === 'completed');
    const completedSlow = manager.list().find((x) => x.id === slowTask.id)!;
    expect(fileSha256(completedSlow.targetPath)).toBe(sha256(data1));

    // 2. Expired + updateUrlAndResume
    const expTask = await manager.enqueue({ url: `${baseUrl}/expire`, filename: 'exp.bin' });
    await waitFor(() => manager.list().find((x) => x.id === expTask.id)?.status === 'expired');

    const updated = await manager.updateUrlAndResume({
      id: expTask.id,
      url: `${baseUrl}/fresh`,
      headers: { 'X-Token': 'new' }
    });
    expect(updated).not.toBeNull();
    await waitFor(() => manager.list().find((x) => x.id === expTask.id)?.status === 'completed');
    const completedExp = manager.list().find((x) => x.id === expTask.id)!;
    expect(fileSha256(completedExp.targetPath)).toBe(sha256(data2));

    // 3. Cancel active task
    const cancelTask = await manager.enqueue({ url: `${baseUrl}/slow`, filename: 'cancel.bin' });
    await waitFor(() => {
      const t = manager.list().find((x) => x.id === cancelTask.id);
      return Boolean(t && (t.status === 'downloading' || t.status === 'probing'));
    });
    expect(await manager.cancel(cancelTask.id)).toBe(true);
    expect(manager.list().find((x) => x.id === cancelTask.id)!.status).toBe('canceled');
    expect(existsSync(join(dir, `cancel.bin.lswift-${cancelTask.id}.part`))).toBe(false);

    // 4. Remove completed task with deleteFile = true
    const fastTask = await manager.enqueue({ url: `${baseUrl}/fast`, filename: 'todelete.bin' });
    await waitFor(() => manager.list().find((x) => x.id === fastTask.id)?.status === 'completed');
    const fastSnap = manager.list().find((x) => x.id === fastTask.id)!;
    expect(existsSync(fastSnap.targetPath)).toBe(true);
    // A directory in place of the file cannot be unlinked. Keep the task for retry.
    const moved = fastSnap.targetPath + '.saved';
    renameSync(fastSnap.targetPath, moved);
    mkdirSync(fastSnap.targetPath);
    await expect(manager.remove(fastTask.id, true)).rejects.toThrow();
    expect(manager.list().some(t => t.id === fastTask.id)).toBe(true);
    rmdirSync(fastSnap.targetPath);
    renameSync(moved, fastSnap.targetPath);
    expect(await manager.remove(fastTask.id, true)).toBe(true);
    expect(existsSync(fastSnap.targetPath)).toBe(false);
    expect(manager.list().find((x) => x.id === fastTask.id)).toBeUndefined();

    // 5. clearCompleted removes completed entries without deleting their disk files
    const cleared = await manager.clearCompleted();
    expect(cleared).toBe(2);
    expect(existsSync(completedSlow.targetPath)).toBe(true);
    expect(existsSync(completedExp.targetPath)).toBe(true);

    // 6. shutdown pauses running tasks and flushes tasks.json
    const shutdownTask = await manager.enqueue({ url: `${baseUrl}/slow`, filename: 'shut.bin' });
    await waitFor(() => {
      const t = manager.list().find((x) => x.id === shutdownTask.id);
      return Boolean(t && t.downloadedBytes > 0);
    });
    await manager.shutdown();

    const persistedAfterShutdown = JSON.parse(
      readFileSync(stateFile, 'utf8')
    ) as DownloadTaskSnapshot[];
    const savedShut = persistedAfterShutdown.find((t) => t.id === shutdownTask.id)!;
    expect(savedShut.status).toBe('paused');
  });

  it('supports retry after failure, updateSettings hot-reload, and rejects invalid URLs', async () => {
    const data = makeDeterministicBuffer(256 * 1024, 0x88);
    let shouldFail = true;

    const { baseUrl } = await startServer((req, res) => {
      if (shouldFail) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      serveRangeData(data, req, res, 0);
    });

    const dir = makeTempDir();
    const manager = new DownloadManager({
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 1,
      speedLimitBps: 0,
      minChunkBytes: 64 * 1024,
      maxRetries: 0
    });
    activeManagers.push(manager);

    await expect(manager.enqueue({ url: 'file:///C:/secret.txt' })).rejects.toThrow(
      /Unsupported protocol/
    );

    const task = await manager.enqueue({ url: `${baseUrl}/flaky`, filename: 'flaky.bin' });
    await waitFor(() => manager.list().find((t) => t.id === task.id)?.status === 'error');

    shouldFail = false;
    manager.updateSettings({ maxConcurrentTasks: 2, defaultThreads: 4, speedLimitBps: 0 });
    expect(await manager.retry(task.id)).toBe(true);

    await waitFor(() => manager.list().find((t) => t.id === task.id)?.status === 'completed');
    const done = manager.list().find((t) => t.id === task.id)!;
    expect(fileSha256(done.targetPath)).toBe(sha256(data));
  });

  it('allows resume and enqueue after pauseAll(), while blocking operations after shutdown()', async () => {
    const data = makeDeterministicBuffer(512 * 1024, 0xa1);
    let slow = true;

    const { baseUrl } = await startServer((req, res) => {
      serveRangeData(data, req, res, slow ? 25 : 0);
    });

    const dir = makeTempDir();
    const manager = new DownloadManager({
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 2,
      speedLimitBps: 0,
      minChunkBytes: 128 * 1024
    });
    activeManagers.push(manager);

    const t1 = await manager.enqueue({ url: `${baseUrl}/a`, filename: 'a.bin' });
    await waitFor(() => {
      const t = manager.list().find((x) => x.id === t1.id);
      return Boolean(t && t.downloadedBytes > 0);
    });

    await manager.pauseAll();
    expect(manager.list().find((x) => x.id === t1.id)?.status).toBe('paused');

    // After pauseAll(), both resume() and enqueue() still work normally
    slow = false;
    expect(await manager.resume(t1.id)).toBe(true);
    const t2 = await manager.enqueue({ url: `${baseUrl}/b`, filename: 'b.bin' });

    await waitFor(() => manager.list().every((t) => t.status === 'completed'));
    expect(fileSha256(manager.list().find((x) => x.id === t1.id)!.targetPath)).toBe(sha256(data));
    expect(fileSha256(manager.list().find((x) => x.id === t2.id)!.targetPath)).toBe(sha256(data));

    // After shutdown(), mutating intake/resume APIs are rejected
    await manager.shutdown();
    await expect(manager.enqueue({ url: `${baseUrl}/c`, filename: 'c.bin' })).rejects.toThrow(
      /shutting down/i
    );
    expect(await manager.resume(t1.id)).toBe(false);
    expect(await manager.retry(t1.id)).toBe(false);
    expect(await manager.updateUrlAndResume({ id: t1.id, url: `${baseUrl}/c` })).toBeNull();
  });

  it('enforces strict state preconditions for pause, cancel, and updateUrlAndResume', async () => {
    const data = makeDeterministicBuffer(128 * 1024, 0xa2);
    const { baseUrl } = await startServer((req, res) => {
      if (req.url === '/err') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.url === '/exp') {
        res.writeHead(403);
        res.end();
        return;
      }
      serveRangeData(data, req, res, 0);
    });

    const dir = makeTempDir();
    const manager = new DownloadManager({
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 3,
      speedLimitBps: 0,
      maxRetries: 0
    });
    activeManagers.push(manager);

    const errTask = await manager.enqueue({ url: `${baseUrl}/err`, filename: 'err.bin' });
    const expTask = await manager.enqueue({ url: `${baseUrl}/exp`, filename: 'exp.bin' });
    const okTask = await manager.enqueue({ url: `${baseUrl}/ok`, filename: 'ok.bin' });

    await waitFor(() => {
      const byId = new Map(manager.list().map((t) => [t.id, t.status]));
      return (
        byId.get(errTask.id) === 'error' &&
        byId.get(expTask.id) === 'expired' &&
        byId.get(okTask.id) === 'completed'
      );
    });

    expect(await manager.pause(errTask.id)).toBe(false);
    expect(await manager.pause(expTask.id)).toBe(false);
    expect(await manager.pause(okTask.id)).toBe(false);
    expect(await manager.cancel(okTask.id)).toBe(false);
    expect(manager.list().find((t) => t.id === okTask.id)?.status).toBe('completed');
    expect(
      await manager.updateUrlAndResume({ id: okTask.id, url: `${baseUrl}/ok` })
    ).toBeNull();
  });

  it('hot-reloads updateSettings (concurrency boost, NaN safety, dynamic rate limit) and stops telemetry when idle', async () => {
    const data = makeDeterministicBuffer(256 * 1024, 0xa3);
    const { baseUrl } = await startServer((req, res) => {
      serveRangeData(data, req, res, 15);
    });

    const dir = makeTempDir();
    let telemetryCount = 0;
    const manager = new DownloadManager({
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 1,
      speedLimitBps: 100 * 1024,
      minChunkBytes: 64 * 1024,
      telemetryIntervalMs: 30,
      onTelemetry: () => {
        telemetryCount++;
      }
    });
    activeManagers.push(manager);

    // Passing NaN must not corrupt maxConcurrentTasks or rate limit
    manager.updateSettings({ maxConcurrentTasks: Number.NaN, speedLimitBps: Number.NaN });

    const t1 = await manager.enqueue({ url: `${baseUrl}/1`, filename: '1.bin' });
    const t2 = await manager.enqueue({ url: `${baseUrl}/2`, filename: '2.bin' });

    // Wait until t1 is active while t2 is still queued under concurrency=1
    await waitFor(() => {
      const byId = new Map(manager.list().map((t) => [t.id, t.status]));
      return (
        (byId.get(t1.id) === 'downloading' || byId.get(t1.id) === 'probing') &&
        byId.get(t2.id) === 'queued'
      );
    });

    // Boost concurrency and lift speed limit dynamically -> t2 starts immediately and both finish fast
    manager.updateSettings({ maxConcurrentTasks: 2, speedLimitBps: 0 });
    await waitFor(() => {
      const s2 = manager.list().find((t) => t.id === t2.id)?.status;
      return s2 === 'probing' || s2 === 'downloading' || s2 === 'completed';
    });

    await waitFor(() => manager.list().every((t) => t.status === 'completed'));

    // Verify telemetry timer stops firing once idle (zero events during idle window)
    const countAfterDone = telemetryCount;
    await new Promise((r) => setTimeout(r, 150));
    expect(telemetryCount).toBe(countAfterDone);
  });

  it('sanitizes enqueued filenames, clamps threads, and tolerates probing/merging/corrupted persisted records', async () => {
    const dir = makeTempDir();
    const stateFile = join(dir, 'tasks.json');
    const now = Date.now();

    const rawPersisted = [
      null,
      42,
      { id: 'bad-missing-fields', url: 'http://127.0.0.1:9/x' },
      {
        id: 't-probing',
        url: 'http://127.0.0.1:9/p.bin',
        filename: 'p.bin',
        saveDir: dir,
        targetPath: join(dir, 'p.bin'),
        headers: 'not-an-object',
        status: 'probing',
        totalBytes: -1,
        downloadedBytes: 0,
        speedBps: 100,
        etaSeconds: 5,
        threads: 4,
        supportsRange: false,
        segments: 'corrupted-segments',
        createdAt: now,
        updatedAt: now
      },
      {
        id: 't-merging',
        url: 'http://127.0.0.1:9/m.bin',
        filename: 'm.bin',
        saveDir: dir,
        targetPath: join(dir, 'm.bin'),
        status: 'merging',
        totalBytes: 512,
        downloadedBytes: 512,
        speedBps: 0,
        etaSeconds: 0,
        threads: 4,
        supportsRange: true,
        segments: [{ index: 0, start: 0, end: 511, downloaded: 512, state: 'done' }],
        createdAt: now,
        updatedAt: now
      }
    ];
    writeFileSync(stateFile, JSON.stringify(rawPersisted), 'utf8');

    const data = makeDeterministicBuffer(32 * 1024, 0xa4);
    const { baseUrl } = await startServer((req, res) => serveRangeData(data, req, res, 0));

    const manager = new DownloadManager({
      stateFilePath: stateFile,
      defaultDownloadDir: dir,
      defaultThreads: 4,
      maxConcurrentTasks: 2,
      speedLimitBps: 0
    });
    activeManagers.push(manager);

    const restored = manager.list();
    expect(restored).toHaveLength(2);
    const tProbing = restored.find((t) => t.id === 't-probing')!;
    expect(tProbing.status).toBe('paused');
    expect(tProbing.headers).toEqual({});
    expect(tProbing.segments).toEqual([]);
    expect(restored.find((t) => t.id === 't-merging')!.status).toBe('paused');

    const badNameTask = await manager.enqueue({
      url: `${baseUrl}/1`,
      filename: '../a?.bin',
      threads: 0
    });
    expect(badNameTask.filename).toBe('a_.bin');
    expect(badNameTask.threads).toBe(1);

    const reservedTask = await manager.enqueue({
      url: `${baseUrl}/2`,
      filename: 'CON.txt',
      threads: 99
    });
    expect(reservedTask.filename).toBe('_CON.txt');
    expect(reservedTask.threads).toBe(64);

    await waitFor(() => {
      const byId = new Map(manager.list().map((t) => [t.id, t.status]));
      return byId.get(badNameTask.id) === 'completed' && byId.get(reservedTask.id) === 'completed';
    });
  });

  it('serializes interleaved pause+resume and cancel+retry without stale overwrites or deleted part files', async () => {
    const data = makeDeterministicBuffer(512 * 1024, 0xa5);
    const expectedHash = sha256(data);
    let slow = true;

    const { baseUrl } = await startServer((req, res) => {
      serveRangeData(data, req, res, slow ? 20 : 0);
    });

    const dir = makeTempDir();
    const manager = new DownloadManager({
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 4,
      maxConcurrentTasks: 2,
      speedLimitBps: 0,
      minChunkBytes: 128 * 1024
    });
    activeManagers.push(manager);

    // 1. Concurrent pause + immediate resume
    const t1 = await manager.enqueue({ url: `${baseUrl}/pr`, filename: 'pr.bin' });
    await waitFor(() => {
      const t = manager.list().find((x) => x.id === t1.id);
      return Boolean(t && t.downloadedBytes > 0);
    });

    slow = false;
    const [pauseRes, resumeRes] = await Promise.all([manager.pause(t1.id), manager.resume(t1.id)]);
    expect(pauseRes).toBe(true);
    expect(resumeRes).toBe(true);

    await waitFor(() => manager.list().find((x) => x.id === t1.id)?.status === 'completed');
    expect(fileSha256(manager.list().find((x) => x.id === t1.id)!.targetPath)).toBe(expectedHash);

    // 2. Concurrent cancel + immediate retry
    slow = true;
    const t2 = await manager.enqueue({ url: `${baseUrl}/cr`, filename: 'cr.bin' });
    await waitFor(() => {
      const t = manager.list().find((x) => x.id === t2.id);
      return Boolean(t && t.downloadedBytes > 0);
    });

    slow = false;
    const [cancelRes, retryRes] = await Promise.all([manager.cancel(t2.id), manager.retry(t2.id)]);
    expect(cancelRes).toBe(true);
    expect(retryRes).toBe(true);

    await waitFor(() => manager.list().find((x) => x.id === t2.id)?.status === 'completed');
    expect(fileSha256(manager.list().find((x) => x.id === t2.id)!.targetPath)).toBe(expectedHash);
  });
});

describe('local download diagnostics', () => {
  it('rotates complete lines across restarts and retains only the latest two files', async () => {
    const dir = makeTempDir();
    const manager = new DownloadManager({
      stateFilePath: join(dir, 'tasks.json'), defaultDownloadDir: dir,
      defaultThreads: 1, maxConcurrentTasks: 1, speedLimitBps: 0
    });
    activeManagers.push(manager);
    const { baseUrl } = await startServer((_req, res) => res.end('ok'));
    const task = await manager.enqueue({ url: baseUrl + '/test' });
    const logs = join(dir, 'logs');
    for (let i = 0; i < 4; i++) {
      const log = new DownloadLog(logs, 320);
      log.write(task, 'retry', { attempt: i });
      await log.flush();
    }
    for (const [file, attempt] of [['download.previous.jsonl', 2], ['download.jsonl', 3]] as const) {
      const raw = readFileSync(join(logs, file), 'utf8');
      expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(320);
      expect(JSON.parse(raw).attempt).toBe(attempt);
    }
  });

  it('completes the file even when the log directory is blocked', async () => {
    const dir = makeTempDir();
    const logDir = join(dir, 'blocked');
    writeFileSync(logDir, 'untouched');
    const { baseUrl } = await startServer((_req, res) => res.end('ok'));
    const manager = new DownloadManager({
      stateFilePath: join(dir, 'tasks.json'), defaultDownloadDir: dir, logDir,
      defaultThreads: 1, maxConcurrentTasks: 1, speedLimitBps: 0
    });
    activeManagers.push(manager);
    await manager.enqueue({ url: baseUrl + '/test', filename: 'test.bin' });
    await waitFor(() => manager.list()[0].status === 'completed');
    await manager.shutdown();
    expect(readFileSync(join(dir, 'test.bin'), 'utf8')).toBe('ok');
    expect(readFileSync(logDir, 'utf8')).toBe('untouched');
  });

  it('records real transfers, retries, fallback and failure without private input', async () => {
    const dir = makeTempDir();
    const data = Buffer.alloc(2 * 1024 * 1024);
    let first = true;
    const { baseUrl } = await startServer((req, res) => {
      if (first) {
        first = false;
        res.writeHead(503).end();
      } else if (req.url?.startsWith('/plain')) {
        res.writeHead(200, { 'Content-Length': data.length }).end(data);
      } else if (req.url?.startsWith('/expired')) {
        res.writeHead(403).end();
      } else serveRangeData(data, req, res, 80);
    });
    const manager = new DownloadManager({
      stateFilePath: join(dir, 'tasks.json'), logDir: join(dir, 'logs'),
      defaultDownloadDir: dir, defaultThreads: 2, maxConcurrentTasks: 1,
      speedLimitBps: 0, minChunkBytes: 128 * 1024, baseRetryDelayMs: 5
    });
    activeManagers.push(manager);
    const task = await manager.enqueue({
      url: baseUrl + '/private-url?token=private-token', filename: 'private-name',
      headers: { Cookie: 'private-cookie', Authorization: 'private-auth' }, panId: 'baidu'
    }, 'script');
    await manager.enqueue({ url: baseUrl + '/plain' });
    await manager.enqueue({ url: baseUrl + '/expired' });
    await waitFor(() => manager.list().every(t => ['completed', 'expired'].includes(t.status)));
    await manager.clearCompleted();
    await manager.shutdown();
    const raw = readFileSync(join(dir, 'logs', 'download.jsonl'), 'utf8');
    expect(raw).not.toMatch(/private-|127\.0\.0\.1|Cookie|Authorization|linkswift-dl-manager/i);
    const rows = raw.trim().split('\n').map(line => JSON.parse(line));
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: task.id, source: 'script', pan: 'baidu' }),
      expect.objectContaining({ event: 'retry', http: 503, phase: 'probe' }),
      // The Baidu acceleration profile raises this task's adaptive ceiling from the manager
      // default (2) to 32. Concurrency then ramps adaptively, so only the profile value is fixed.
      expect.objectContaining({ event: 'sample', threads: 32, range: true }),
      expect.objectContaining({ event: 'completed', threads: 32, bytes: data.length }),
      expect.objectContaining({ event: 'completed', peakStreams: 1, range: false }),
      expect.objectContaining({ event: 'expired', http: 403 })
    ]));
    expect(rows.find(r => r.event === 'sample').streamBps.every((n: number) => n > 0)).toBe(true);
  });
});

describe('DownloadManager v1.1 archiveByPan, pauseAll count & resumeAll', () => {
  it('routes default-dir downloads into per-pan subfolder when archiveByPan is enabled while preserving explicit saveDir', async () => {
    const data = makeDeterministicBuffer(64 * 1024, 0xb1);
    const { baseUrl } = await startServer((req, res) => serveRangeData(data, req, res, 0));
    const dir = makeTempDir();
    const customDir = join(dir, 'custom-dir');

    const manager = new DownloadManager({
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 3,
      speedLimitBps: 0,
      archiveByPan: false
    });
    activeManagers.push(manager);

    // 1. archiveByPan=false -> saves directly in defaultDownloadDir
    const tPlain = await manager.enqueue({
      url: `${baseUrl}/plain`,
      filename: 'plain.bin',
      panId: 'baidu'
    });
    expect(tPlain.saveDir).toBe(dir);

    // 2. archiveByPan=true via updateSettings -> saves into per-pan subfolder or 直链下载
    manager.updateSettings({ archiveByPan: true });
    const tBaidu = await manager.enqueue({
      url: `${baseUrl}/baidu`,
      filename: 'baidu.bin',
      panId: 'baidu'
    });
    expect(tBaidu.saveDir).toBe(join(dir, '百度网盘'));
    expect(tBaidu.targetPath).toBe(join(dir, '百度网盘', 'baidu.bin'));

    const tDirect = await manager.enqueue({
      url: `${baseUrl}/direct`,
      filename: 'direct.bin'
    });
    expect(tDirect.saveDir).toBe(join(dir, '直链下载'));
    expect(tDirect.targetPath).toBe(join(dir, '直链下载', 'direct.bin'));

    // 3. Explicit saveDir override is preserved verbatim
    const tCustom = await manager.enqueue({
      url: `${baseUrl}/custom`,
      filename: 'custom.bin',
      panId: 'quark',
      saveDir: customDir
    });
    expect(tCustom.saveDir).toBe(customDir);
    expect(tCustom.targetPath).toBe(join(customDir, 'custom.bin'));

    await waitFor(() => manager.list().every((t) => t.status === 'completed'));
    expect(existsSync(tBaidu.targetPath)).toBe(true);
    expect(existsSync(tDirect.targetPath)).toBe(true);
    expect(existsSync(tCustom.targetPath)).toBe(true);
  });

  it('returns paused/resumed counts from pauseAll() and resumeAll() and completes resumed tasks', async () => {
    const data = makeDeterministicBuffer(512 * 1024, 0xb2);
    let slow = true;
    const { baseUrl } = await startServer((req, res) => serveRangeData(data, req, res, slow ? 25 : 0));
    const dir = makeTempDir();

    const manager = new DownloadManager({
      stateFilePath: join(dir, 'tasks.json'),
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 1,
      speedLimitBps: 0,
      minChunkBytes: 128 * 1024
    });
    activeManagers.push(manager);

    const t1 = await manager.enqueue({ url: `${baseUrl}/1`, filename: 'one.bin' });
    const t2 = await manager.enqueue({ url: `${baseUrl}/2`, filename: 'two.bin' });

    await waitFor(() => {
      const s1 = manager.list().find((t) => t.id === t1.id)?.status;
      return s1 === 'probing' || s1 === 'downloading';
    });

    const pausedCount = await manager.pauseAll();
    expect(pausedCount).toBe(2);
    expect(manager.list().every((t) => t.status === 'paused')).toBe(true);

    // Overlapping pauseAll calls remain safe and return accurate counts
    const [overlap1, overlap2] = await Promise.all([manager.pauseAll(), manager.pauseAll()]);
    expect(overlap1 + overlap2).toBe(0);

    // Calling pauseAll again pauses 0 tasks
    expect(await manager.pauseAll()).toBe(0);

    slow = false;
    const resumedCount = await manager.resumeAll();
    expect(resumedCount).toBe(2);

    await waitFor(() => manager.list().every((t) => t.status === 'completed'));
    expect(await manager.resumeAll()).toBe(0);
    expect(fileSha256(manager.list().find((t) => t.id === t1.id)!.targetPath)).toBe(sha256(data));
    expect(fileSha256(manager.list().find((t) => t.id === t2.id)!.targetPath)).toBe(sha256(data));
  });

  it('scrubs sensitive headers and URL tokens before writing downloads.json and .meta.json while keeping live tasks intact', async () => {
    const data = makeDeterministicBuffer(512 * 1024, 0xc3);
    const { baseUrl } = await startServer((req, res) => serveRangeData(data, req, res, 30));
    const dir = makeTempDir();
    const stateFile = join(dir, 'downloads.json');

    const manager = new DownloadManager({
      stateFilePath: stateFile,
      defaultDownloadDir: dir,
      defaultThreads: 2,
      maxConcurrentTasks: 1,
      speedLimitBps: 0,
      minChunkBytes: 128 * 1024
    });
    activeManagers.push(manager);

    const secretUrl = `${baseUrl}/secret.bin?access_token=TOP_SECRET_TOKEN&keep=1`;
    const secretMirror = `${baseUrl}/mirror.bin?access_token=MIRROR_SECRET_TOKEN`;
    const task = await manager.enqueue({
      url: secretUrl,
      mirrorUrls: [secretMirror],
      filename: 'secret.bin',
      headers: {
        Authorization: 'Basic dXNlcjpzZWNyZXQ=',
        'Proxy-Authorization': 'Bearer PROXY_SECRET',
        Cookie: 'session=COOKIE_SECRET',
        'Set-Cookie': 'sid=SET_COOKIE_SECRET',
        'User-Agent': 'LinkSwift/2.0'
      }
    });

    // Live in-memory task keeps full credentials for active downloads
    const live = manager.list().find((t) => t.id === task.id)!;
    expect(live.url).toBe(secretUrl);
    expect(live.headers.Authorization).toBe('Basic dXNlcjpzZWNyZXQ=');
    expect(live.headers.Cookie).toBe('session=COOKIE_SECRET');

    await waitFor(() => {
      const t = manager.list().find((x) => x.id === task.id);
      return Boolean(t && t.downloadedBytes > 0);
    });
    await manager.pause(task.id);
    await manager.shutdown();

    const diskJson = readFileSync(stateFile, 'utf8');
    expect(diskJson).not.toContain('TOP_SECRET_TOKEN');
    expect(diskJson).not.toContain('MIRROR_SECRET_TOKEN');
    expect(diskJson).not.toContain('dXNlcjpzZWNyZXQ=');
    expect(diskJson).not.toContain('PROXY_SECRET');
    expect(diskJson).not.toContain('COOKIE_SECRET');
    expect(diskJson).not.toContain('SET_COOKIE_SECRET');
    const persistedTasks = JSON.parse(diskJson) as DownloadTaskSnapshot[];
    const persisted = persistedTasks.find((t) => t.id === task.id)!;
    expect(persisted.url).toBe(`${baseUrl}/secret.bin?keep=1`);
    expect(persisted.mirrorUrls).toEqual([`${baseUrl}/mirror.bin`]);
    expect(persisted.headers).toEqual({ 'User-Agent': 'LinkSwift/2.0' });

    const metaPath = join(dir, `secret.bin.lswift-${task.id}.meta.json`);
    expect(existsSync(metaPath)).toBe(true);
    const metaJson = readFileSync(metaPath, 'utf8');
    expect(metaJson).not.toContain('TOP_SECRET_TOKEN');
    const meta = JSON.parse(metaJson) as { url: string; finalUrl?: string };
    expect(meta.url).toBe(`${baseUrl}/secret.bin?keep=1`);
    if (meta.finalUrl) {
      expect(meta.finalUrl).toBe(`${baseUrl}/secret.bin?keep=1`);
    }
  });
});
