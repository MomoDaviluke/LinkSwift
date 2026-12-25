// Run from desktop/ with npm run test:desktop. No vendor sync or cloud sign-in.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import electron from 'electron';
import { build } from 'electron-vite';

// Distinct contents even at equal sizes: exchanging two tasks must fail verification.
// The renewed link is the only alias, serving exactly the original bytes.
const checkpoint = 256 * 1024;
const hash = data => createHash('sha256').update(data).digest('hex');
function sample(seed) {
  const data = Buffer.alloc(4 * 1024 * 1024 + 17);
  for (let i = 0; i < data.length; i++) data[i] = (i * seed) ^ (i >>> 9) ^ (i >>> 17);
  return { data, digest: hash(data) };
}
const samples = new Map([
  ['resume.bin', sample(71)], ['expiring.bin', sample(83)], ['retry.bin', sample(97)],
  ['discard.bin', sample(101)], ['keep.bin', sample(103)], ['script.bin', sample(107)]
]);
const requests = [];
const soakSeconds = Number(process.env.LINKSWIFT_SOAK_SECONDS ?? 0);
assert(Number.isInteger(soakSeconds) && soakSeconds >= 0 && soakSeconds <= 86400);
const driverFetchRequests = [];
let stage = 'pause';
let retryFailed = false;
const fixture = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/driver-fetch-cookie-check') {
    const receivedCookie = req.headers.cookie ?? null;
    const receivedUserAgent = req.headers['user-agent'] ?? null;
    driverFetchRequests.push({
      path: req.url,
      cookie: receivedCookie,
      userAgent: receivedUserAgent
    });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': '__puus=rotated_value; Path=/; HttpOnly'
    });
    res.end(JSON.stringify({ ok: true, receivedCookie, receivedUserAgent }));
    return;
  }
  if (req.method === 'GET' && req.url === '/driver-fetch-redirect') {
    driverFetchRequests.push({
      path: req.url,
      cookie: req.headers.cookie ?? null,
      userAgent: req.headers['user-agent'] ?? null
    });
    res.writeHead(302, {
      Location: 'http://127.0.0.1:' + fixture.address().port + '/driver-fetch-redirect-target',
      'Set-Cookie': '__puus=redirect_rotated_value; Path=/; HttpOnly'
    });
    res.end();
    return;
  }
  if (req.method === 'GET' && req.url === '/driver-fetch-redirect-target') {
    driverFetchRequests.push({
      path: req.url,
      cookie: req.headers.cookie ?? null,
      userAgent: req.headers['user-agent'] ?? null
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ unexpected: true }));
    return;
  }
  if (req.method === 'GET' && req.url === '/driver-fetch-manual-ok') {
    const receivedCookie = req.headers.cookie ?? null;
    const receivedUserAgent = req.headers['user-agent'] ?? null;
    driverFetchRequests.push({
      path: req.url,
      cookie: receivedCookie,
      userAgent: receivedUserAgent
    });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': '__puus=manual_ok_rotated; Path=/; HttpOnly'
    });
    res.end(JSON.stringify({ ok: true, receivedCookie, receivedUserAgent }));
    return;
  }
  const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
  const start = Number(match?.[1]);
  const end = Number(match?.[2]);
  const file = req.url?.slice(1);
  const resource = samples.get(file === 'renewed.bin' ? 'expiring.bin' : file);
  if (req.method !== 'GET' || !resource || !match || start > end || end >= resource.data.length) {
    res.writeHead(400).end();
    return;
  }
  const { data: source, digest } = resource;
  let status = 206;
  if (stage === 'resume' && file === 'expiring.bin') status = 410;
  if (file === 'retry.bin' && !retryFailed) {
    status = 404;
    retryFailed = true;
  }
  requests.push({ file, stage, start, end, status,
    afterClose: file === 'script.bin' && existsSync(join(root, 'script-offsets.json')) });
  if (status !== 206) {
    res.writeHead(status).end();
    return;
  }
  res.writeHead(206, {
    'Accept-Ranges': 'bytes',
    'Content-Range': 'bytes ' + start + '-' + end + '/' + source.length,
    'Content-Length': end - start + 1,
    'ETag': '"' + digest + '"'
  });
  // Hold the socket after exactly 256 KiB per segment until the UI pauses it.
  // Unlike a sleep this cannot finish before a slow renderer gets scheduled.
  if (stage === 'pause' && end > 0) res.write(source.subarray(start, start + checkpoint));
  else if ((file === 'script.bin' || (soakSeconds && file === 'keep.bin')) && end > start) {
    let offset = start;
    const step = file === 'script.bin' ? 128 * 1024 : Math.ceil(source.length / (2 * soakSeconds));
    const timer = setInterval(() => {
      const next = Math.min(end + 1, offset + step);
      res.write(source.subarray(offset, next));
      offset = next;
      if (offset > end) res.end();
    }, 1000);
    res.once('close', () => clearInterval(timer));
  } else res.end(source.subarray(start, end + 1));
});

const temp = await realpath(tmpdir());
const root = await mkdtemp(join(temp, 'linkswift-offline-'));
const profile = join(root, 'profile');
const downloads = join(root, 'downloads');
const outDir = join(root, 'build');
const json = async path => JSON.parse(await readFile(path, 'utf8'));

async function launch() {
  const env = { ...process.env, LINKSWIFT_QA_STAGE: stage, LINKSWIFT_QA_PORT: String(fixture.address().port) };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS', 'NODE_USE_ENV_PROXY']) {
    delete env[key];
  }
  const child = spawn(electron, [join(outDir, 'main/index.js'), '--user-data-dir=' + profile], {
    env, windowsHide: true, stdio: 'inherit', timeout: 60_000 + soakSeconds * 2000
  });
  const [code, signal] = await once(child, 'close');
  const path = join(root, stage + '.json');
  assert(existsSync(path), stage + ': no receipt from Electron (' + (signal || code) + ')');
  const receipt = await json(path);
  assert(receipt.ok, receipt.error);
  assert.equal(code, 0);
  if (stage === 'resume') {
    assert.equal(receipt.driverFetchVerified, true, 'Expected driver-fetch cookie isolation receipt');
  }
  console.log(stage + ': Electron PID ' + receipt.pid + ', real shell controls and download IPC passed');
  return json(join(profile, 'downloads.json'));
}

try {
  await mkdir(profile);
  await mkdir(downloads);
  await build({
    configFile: 'tests/desktop/electron.vite.config.ts',
    build: { outDir, emptyOutDir: false },
    logLevel: 'warn', envFile: false
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');

  const paused = await launch();
  assert.equal(paused.length, 2);
  for (const task of paused) {
    assert.equal(task.status, 'paused');
    const source = samples.get(task.filename).data;
    assert.equal(task.downloadedBytes, 2 * checkpoint);
    assert.equal(task.segments.length, 2);
    const path = join(downloads, task.filename + '.lswift-' + task.id);
    const meta = await json(path + '.meta.json');
    assert.equal(meta.id, task.id);
    assert.equal(meta.segments.length, 2);
    const data = await readFile(path + '.part');
    for (const seg of meta.segments) {
      assert.equal(seg.downloaded, checkpoint);
      const end = seg.start + seg.downloaded;
      assert(data.subarray(seg.start, end).equals(source.subarray(seg.start, end)));
    }
    assert(!existsSync(join(downloads, task.filename)));
  }

  stage = 'resume';
  const finished = await launch();
  console.log('Preview [width,height,standard,compact]', await json(join(root, 'sizes.json')));
  console.log('Production', await json(join(root, 'layout.json')));
  assert.equal(finished.length, 4);
  const log = await readFile(join(profile, 'logs', 'download.jsonl'), 'utf8');
  assert.doesNotMatch(log, /127\.0\.0\.1|\.bin|https?:\/\//i);
  const events = log.trim().split('\n').map(line => JSON.parse(line));
  assert(events.some(row => row.event === 'expired' && row.http === 410));
  assert(events.some(row => row.event === 'error' && row.http === 404));
  for (const task of finished) {
    const history = events.filter(row => row.id === task.id);
    const source = task.filename === 'script.bin' ? 'script' : 'direct';
    assert(history.some(row => row.event === 'queued' && row.source === source));
    assert.equal(history.at(-1)?.event, 'completed');
  }
  console.log('PASS: download diagnostics survived restart and retained HTTP failure codes.');
  for (const task of paused) {
    const done = finished.find(t => t.id === task.id);
    assert.equal(done?.filename, task.filename);
    const file = task.filename === 'expiring.bin' ? 'renewed.bin' : task.filename;
    assert.equal(new URL(done.url).pathname, '/' + file);
    const actual = requests.filter(r => r.stage === 'resume' && r.file === file && r.end > 0);
    const expectedRanges = task.segments.map(seg => [seg.start + seg.downloaded, seg.end]);
    const actualRanges = actual.map(r => [r.start, r.end]);
    // Every resumed segment must start at its exact saved offset (never re-downloading checkpointed bytes).
    for (const [expStart, expEnd] of expectedRanges) {
      assert(
        actualRanges.some(([actStart, actEnd]) => actStart === expStart && actEnd === expEnd),
        task.filename + ': missing exact resume range ' + expStart + '-' + expEnd
      );
    }
    // Any extra range requests during resume must be legitimate tail work-stealing within un-downloaded remainders.
    for (const [actStart, actEnd] of actualRanges) {
      const matchesRemainder = expectedRanges.some(
        ([expStart, expEnd]) => actStart >= expStart && actEnd <= expEnd
      );
      assert(
        matchesRemainder,
        task.filename + ': unexpected resume range ' + actStart + '-' + actEnd + ' outside remaining bytes'
      );
    }
    console.log(task.filename + ': same ID, exact resume offsets ' + actual.map(r => r.start).join(', '));
  }
  assert(requests.some(r => r.status === 410));
  assert(requests.some(r => r.status === 404));
  const segments = await json(join(root, 'script-offsets.json'));
  const offsets = requests.filter(r => r.afterClose && r.end > 0);
  assert(offsets.length > 0);
  for (const { start, end, downloaded } of segments) {
    if (start + downloaded <= end) {
      assert(offsets.some(r => r.start === start + downloaded && r.end === end));
    }
  }
  for (const r of offsets) {
    assert(segments.some(s => r.start >= s.start + s.downloaded && r.end <= s.end));
  }
  console.log('PASS: enhanced download resumed from saved offsets', offsets.map(r => r.start));
  for (const task of finished) {
    assert.equal(task.status, 'completed');
    const { data, digest } = samples.get(task.filename);
    assert.equal(task.downloadedBytes, data.length);
    assert.equal(hash(await readFile(join(downloads, task.filename))), digest);
    console.log(task.filename + ': SHA-256 ' + digest);
  }
  assert.equal(hash(await readFile(join(downloads, 'keep.bin'))), samples.get('keep.bin').digest);
  assert.deepEqual((await readdir(downloads)).sort(), ['expiring.bin', 'keep.bin', 'resume.bin', 'retry.bin', 'script.bin']);
  console.log('PASS: quick removal discarded partials and preserved completed files.');
  assert.deepEqual(driverFetchRequests, [
    {
      path: '/driver-fetch-cookie-check',
      cookie: '__puus=real_pan_cookie',
      userAgent: 'QuarkPC/6.9.7.761'
    },
    {
      path: '/driver-fetch-redirect',
      cookie: '__puus=real_pan_cookie',
      userAgent: 'QuarkPC/6.9.7.761'
    },
    {
      path: '/driver-fetch-manual-ok',
      cookie: '__puus=real_pan_cookie',
      userAgent: 'QuarkPC/6.9.7.761'
    }
  ]);
  console.log('PASS: driver-fetch cookie isolation, User-Agent forwarding, manual 302, and Set-Cookie persistence verified in Electron.');
  console.log('PASS: restart, 410 renewal, 404 retry; distinct SHA-256s match, no leftover partials.');
} finally {
  fixture.close();
  fixture.closeAllConnections();
  // Only remove the private mkdtemp child, never a supplied project or user path.
  assert.equal(dirname(root), temp);
  assert(basename(root).startsWith('linkswift-offline-'));
  assert.equal(await realpath(root), root);
  await rm(root, { recursive: true, maxRetries: 4, retryDelay: 150 });
}
