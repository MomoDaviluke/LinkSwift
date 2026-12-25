import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { globalAgent as http } from 'node:http';
import { globalAgent as https } from 'node:https';
import { join } from 'node:path';
import { app, BrowserWindow, session } from 'electron';
import { createDriverFetch } from '../../src/main/drivers/driver-fetch';
import type { IDownloadEngine } from '../../src/main/download/engine-interface';
import { UtilityDownloadEngineProxy } from '../../src/main/download/utility-engine-proxy';
import { registerIpcHandlers, type RegisterIpcDeps } from '../../src/main/ipc';
import { createPanSessionCookieBridge, PAN_SESSION_PARTITION } from '../../src/main/pan/view-manager';
import { ConfigStore, resolveEffectiveSpeedLimitBps } from '../../src/main/store/config-store';
import { GMStore } from '../../src/main/store/gm-store';
import { exercise } from './controls';
import { buildInjectionBundle } from '../../src/main/pan/script-injector';

const root = join(__dirname, '..', '..');
const profile = join(root, 'profile');
const downloads = join(root, 'downloads');
const stage = process.env.LINKSWIFT_QA_STAGE;
const port = Number(process.env.LINKSWIFT_QA_PORT);
const result = join(root, stage === 'pause' ? 'pause.json' : 'resume.json');
const nonce = 'offline-script-download-test';

async function checkEnhancedDownload(pan: BrowserWindow, shell: BrowserWindow, manager: IDownloadEngine) {
  await pan.loadURL('data:text/html,<html><head></head><body></body></html>');
  const run = (code: string) => pan.webContents.executeJavaScript(code);
  await run(buildInjectionBundle(join(process.cwd(), 'resources/vendor'), { nonce, panId: 'quark' }));
  await run(`
    SL.base.showMainDialog('增强下载', '<div class="item" data-index="0"><div class="downing"><button type="stop">取消下载</button></div></div>', '');
    void SL.base.download('http://127.0.0.1:${port}/script.bin', {}, { index: '0', name: 'script.bin' });
  `);
  const wait = async (status: string, bytes = 0) => {
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      const task = manager.list().find(t => t.filename === 'script.bin');
      if (task?.status === status && task.downloadedBytes >= bytes) return task;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    throw new Error('Enhanced download timeout: ' + status);
  };
  const first = await wait('downloading', 1);
  const stop = 'document.querySelector(\'.pl-popup button[type="stop"]\')';
  assert.equal(await run(stop + '.textContent'), '暂停');
  await run(stop + '.click()');
  const paused = await wait('paused');
  assert.equal(await run(stop + '.textContent'), '继续');
  await run(stop + '.click()');
  await wait('downloading', paused.downloadedBytes + 1);
  await run("document.querySelector('.pl-popup .pl-close').click()");
  const closed = await wait('paused', paused.downloadedBytes + 1);
  assert.equal(closed.id, first.id);
  assert.equal(closed.source, 'script');
  writeFileSync(join(root, 'script-offsets.json'), JSON.stringify(closed.segments));
  await shell.webContents.executeJavaScript(`(async () => {
    for (let i = 0; i < 100; i++) {
      const row = [...document.querySelectorAll('.task-card')].find(el => el.querySelector('.task-filename')?.textContent === 'script.bin');
      const resume = [...(row?.querySelectorAll('button') || [])].find(b => b.textContent.trim() === '继续');
      if (resume) return resume.click();
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('Missing desktop resume after dialog close');
  })()`);
  assert.equal((await wait('completed')).id, first.id);
  console.log('PASS: enhanced download pause, resume, dialog close and shell resume, saved bytes', closed.downloadedBytes);
}

async function run(): Promise<{ workerPid: number; driverFetchVerified: boolean }> {
  assert(stage === 'pause' || stage === 'resume');
  assert(Number.isInteger(port) && port > 0 && port <= 65535);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.setPath('downloads', downloads);
  if (stage === 'pause') app.commandLine.appendSwitch('force-prefers-reduced-motion');
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');

  // Chromium may load the local shell only. The production download engine runs
  // in an isolated Electron utilityProcess using node:http(s); constrain the main
  // process node:http(s) agents too so any in-process fallback or accidental fetch
  // cannot escape the loopback fixture.
  let blocked = 0;
  const connect = http.createConnection.bind(http);
  http.createConnection = (options, cb) => {
    if (options.host !== '127.0.0.1' || Number(options.port) !== port) {
      blocked++;
      throw new Error('Not the loopback fixture');
    }
    return connect(options, cb);
  };
  https.createConnection = () => {
    blocked++;
    throw new Error('No HTTPS in this test');
  };
  await app.whenReady();
  const driverFetchPrefix = `http://127.0.0.1:${port}/driver-fetch-`;
  session.defaultSession.webRequest.onBeforeRequest(({ url }, done) => {
    const cancel =
      !url.startsWith('file:') &&
      !url.startsWith('data:') &&
      !url.startsWith(driverFetchPrefix);
    if (cancel) blocked++;
    done({ cancel });
  });
  const mainWindow = new BrowserWindow({
    width: 1240, height: 780, frame: false, show: false,
    webPreferences: {
      offscreen: true,
      preload: join(__dirname, '../preload/shell-preload.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false
    }
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());

  const configStore = new ConfigStore(join(profile, 'config.json'), downloads);
  const gmStore = new GMStore(join(profile, 'gm-store.json'));
  const pan = stage === 'resume' ? new BrowserWindow({
    show: false, webPreferences: {
      preload: join(__dirname, '../preload/pan-preload.cjs'), sandbox: true, contextIsolation: true
    }
  }) : null;
  gmStore.set('setting_init', { version: '1.1.4' });
  const config = configStore.get();
  let ipc: ReturnType<typeof registerIpcHandlers> | null = null;
  const downloadManager = new UtilityDownloadEngineProxy({
    workerPath: join(__dirname, 'download-worker.js'),
    stateFilePath: join(profile, 'downloads.json'),
    logDir: join(profile, 'logs'),
    defaultDownloadDir: config.downloadDir,
    defaultThreads: config.defaultThreads,
    maxConcurrentTasks: config.maxConcurrentTasks,
    speedLimitBps: resolveEffectiveSpeedLimitBps(config),
    adaptiveConcurrency: config.adaptiveConcurrency,
    onTelemetry: payload => ipc?.broadcastTelemetry(payload)
  });
  // Cloud sessions and external tools stay disabled for offline acceptance.
  ipc = registerIpcHandlers({
    mainWindow, configStore, gmStore, downloadManager,
    resourceLedgerStore: {
      list: () => [],
      upsert: async () => null,
      togglePin: async () => null,
      remove: async () => false,
      clearUnpinned: async () => 0,
      flush: async () => {}
    } as unknown as RegisterIpcDeps['resourceLedgerStore'],
    clipboardWatcher: {
      ignoreText: () => {},
      setEnabled: () => {},
      pauseFor: () => {},
      checkNow: () => null,
      dispose: () => {}
    } as unknown as RegisterIpcDeps['clipboardWatcher'],
    viewManager: {
      getStates: () => [], switchPan: () => null, setBounds: () => {}, setVisible: () => {},
      setIdleTimeoutMinutes: () => {},
      restoreActiveIfNeeded: () => null,
      hibernateAll: () => ({ evictedCount: 0, evictedPanIds: [], liveViewCount: 0 }),
      getRuntimeStats: () => ({ liveViewCount: 0, maxCachedViews: 3, livePanIds: [] }),
      isAuthorizedPanSender: (sender: unknown) => sender === pan?.webContents,
      claimNonce: (sender: unknown, candidate: string) => sender === pan?.webContents && candidate === nonce,
      resolvePanIdForSender: () => 'quark',
      markScriptReady: () => {},
      broadcastGmChange: () => {}
    } as unknown as RegisterIpcDeps['viewManager'],
    externalPusher: {} as RegisterIpcDeps['externalPusher'],
    gmXhrService: {} as RegisterIpcDeps['gmXhrService'],
    driverRegistry: {
      listSummaries: () => [],
      get: () => undefined,
      has: () => false,
      register: () => {},
      unregister: () => false,
      getModeForPan: () => 'compat-web'
    } as unknown as RegisterIpcDeps['driverRegistry'],
    webdavMountStore: {
      listPublic: () => [],
      getPublic: () => undefined,
      getCredentials: () => undefined,
      upsert: async () => {
        throw new Error('WebDAV disabled in offline acceptance');
      },
      remove: async () => false,
      flush: async () => {}
    } as unknown as RegisterIpcDeps['webdavMountStore'],
    authWindowManager: {
      authenticate: async () => ({ authenticated: false, mode: 'native', detail: 'offline' }),
      dispose: () => {}
    } as unknown as RegisterIpcDeps['authWindowManager'],
    sendToast: toast => mainWindow.webContents.send('app:toast', toast)
  });
  let workerPid: number | null = null;
  let driverFetchVerified = false;
  try {
    if (stage === 'resume') {
      await checkDriverFetchCookieIsolation(port);
      driverFetchVerified = true;
      await checkPreview();
    }
    await mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
    const soak = Number(process.env.LINKSWIFT_SOAK_SECONDS ?? 0);
    const args = JSON.stringify([stage, 'http://127.0.0.1:' + port, soak]);
    const monitor = soak && stage === 'resume' ? setInterval(() => {
      const metrics = app.getAppMetrics();
      const cpu = metrics.reduce((sum, m) => sum + m.cpu.percentCPUUsage, 0);
      const memory = metrics.reduce((sum, m) => sum + m.memory.workingSetSize, 0);
      console.log('Soak', new Date().toISOString(), cpu.toFixed(2) + '%', Math.round(memory / 1024) + ' MiB');
    }, 10000) : undefined;
    try {
      await mainWindow.webContents.executeJavaScript('(' + exercise.toString() + ')(...' + args + ')');
    } finally {
      clearInterval(monitor);
    }
    assert.equal(
      downloadManager.isUsingFallback(),
      false,
      'Expected real Electron utilityProcess download worker, not in-process fallback'
    );
    workerPid = downloadManager.getWorkerPid();
    assert(
      typeof workerPid === 'number' && workerPid > 0 && workerPid !== process.pid,
      `Expected distinct utilityProcess workerPid (main pid=${process.pid}, workerPid=${String(workerPid)})`
    );
    console.log(`[desktop-qa:${stage}] mainPid=${process.pid} workerPid=${workerPid}`);
    if (pan) {
      await checkEnhancedDownload(pan, mainWindow, downloadManager);
      await checkLayout(mainWindow, ipc, downloadManager, configStore);
    }
    else assert(await mainWindow.webContents.executeJavaScript("matchMedia('(prefers-reduced-motion: reduce)').matches && getComputedStyle(document.querySelector('.bar-in')).transitionDuration === '0s'"));
  } finally {
    ipc?.dispose();
    pan?.destroy();
    await Promise.allSettled([downloadManager.shutdown(), configStore.flush(), gmStore.flush()]);
    if (!mainWindow.isDestroyed()) {
      mainWindow.destroy();
    }
  }
  assert.equal(blocked, 0, 'Unexpected network access attempted');
  assert(typeof workerPid === 'number' && workerPid > 0, 'Missing utilityProcess workerPid');
  return { workerPid, driverFetchVerified };
}

run().then(({ workerPid, driverFetchVerified }) => {
  writeFileSync(result, JSON.stringify({ ok: true, pid: process.pid, workerPid, driverFetchVerified }));
  app.exit(0);
}).catch(error => {
  writeFileSync(result, JSON.stringify({ ok: false, error: String(error?.stack || error) }));
  app.exit(1);
});

async function checkDriverFetchCookieIsolation(fixturePort: number): Promise<void> {
  const baseUrl = `http://127.0.0.1:${fixturePort}/`;
  const checkUrl = `http://127.0.0.1:${fixturePort}/driver-fetch-cookie-check`;
  const redirectUrl = `http://127.0.0.1:${fixturePort}/driver-fetch-redirect`;
  const manualOkUrl = `http://127.0.0.1:${fixturePort}/driver-fetch-manual-ok`;
  const expectedRedirectLocation = `http://127.0.0.1:${fixturePort}/driver-fetch-redirect-target`;

  // 1. Seed defaultSession with a poison cookie to prove neither net.fetch nor net.request leaks it.
  await session.defaultSession.cookies.set({
    url: baseUrl,
    name: '__puus',
    value: 'stale_default_jar',
    path: '/'
  });
  const seededDefault = await session.defaultSession.cookies.get({ url: baseUrl, name: '__puus' });
  assert.equal(seededDefault.length, 1);
  assert.equal(seededDefault[0].value, 'stale_default_jar');

  const panSession = session.fromPartition(PAN_SESSION_PARTITION);
  const panCookieBridge = createPanSessionCookieBridge(panSession);
  const persistedCalls: Array<{ url: string; headers: string[] }> = [];

  const driverFetch = createDriverFetch({
    persistSetCookies: async (targetUrl, setCookieHeaders) => {
      persistedCalls.push({ url: targetUrl, headers: [...setCookieHeaders] });
      await panCookieBridge.applySetCookie(targetUrl, setCookieHeaders);
    },
    shouldPersistCookiesForUrl: () => true
  });

  // 2. Normal net.fetch path: credentials: 'omit' must send explicit Cookie/User-Agent,
  //    forward Set-Cookie to persistSetCookies/panSession, and keep defaultSession isolated.
  const res = await driverFetch(checkUrl, {
    method: 'GET',
    headers: {
      Cookie: '__puus=real_pan_cookie',
      'User-Agent': 'QuarkPC/6.9.7.761'
    }
  });
  assert.equal(res.status, 200);
  assert.equal(res.ok, true);
  const body = (await res.json()) as {
    ok: boolean;
    receivedCookie: string | null;
    receivedUserAgent: string | null;
  };
  assert.equal(body.ok, true);
  assert.equal(body.receivedCookie, '__puus=real_pan_cookie');
  assert.equal(body.receivedUserAgent, 'QuarkPC/6.9.7.761');

  const checkCall = persistedCalls.find((call) => call.url === checkUrl);
  assert(checkCall, 'Expected Set-Cookie persistence call for cookie-check request');
  assert.deepEqual(checkCall.headers, ['__puus=rotated_value; Path=/; HttpOnly']);

  const panCookiesAfterFetch = await panSession.cookies.get({ url: baseUrl, name: '__puus' });
  assert.equal(panCookiesAfterFetch.length, 1);
  assert.equal(panCookiesAfterFetch[0].value, 'rotated_value');
  assert.equal(panCookiesAfterFetch[0].httpOnly, true);

  const defaultCookiesAfterFetch = await session.defaultSession.cookies.get({
    url: baseUrl,
    name: '__puus'
  });
  assert.equal(defaultCookiesAfterFetch.length, 1);
  assert.equal(defaultCookiesAfterFetch[0].value, 'stale_default_jar');

  // 3. Manual redirect path (302): useSessionCookies: false must return 302 + Location,
  //    send explicit Cookie (never stale_default_jar), not follow redirect, and keep defaultSession isolated.
  //    Note: Electron 34's Chromium SimpleURLLoader strips Set-Cookie from ClientRequest's 'redirect'
  //    event responseHeaders (regardless of useSessionCookies), whereas 200 'response' events retain it.
  const redirectRes = await driverFetch(redirectUrl, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      Cookie: '__puus=real_pan_cookie',
      'User-Agent': 'QuarkPC/6.9.7.761'
    }
  });
  assert.equal(redirectRes.status, 302);
  assert.equal(redirectRes.ok, false);
  assert.equal(redirectRes.headers?.get('location'), expectedRedirectLocation);

  const defaultCookiesAfterRedirect = await session.defaultSession.cookies.get({
    url: baseUrl,
    name: '__puus'
  });
  assert.equal(defaultCookiesAfterRedirect.length, 1);
  assert.equal(defaultCookiesAfterRedirect[0].value, 'stale_default_jar');

  // 4. Manual redirect path (200 response): verifies net.request 'response' event DOES expose
  //    Set-Cookie, forwards it to persistSetCookies/panSession, and keeps defaultSession isolated.
  const manualOkRes = await driverFetch(manualOkUrl, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      Cookie: '__puus=real_pan_cookie',
      'User-Agent': 'QuarkPC/6.9.7.761'
    }
  });
  assert.equal(manualOkRes.status, 200);
  assert.equal(manualOkRes.ok, true);
  const manualOkBody = (await manualOkRes.json()) as {
    ok: boolean;
    receivedCookie: string | null;
    receivedUserAgent: string | null;
  };
  assert.equal(manualOkBody.ok, true);
  assert.equal(manualOkBody.receivedCookie, '__puus=real_pan_cookie');
  assert.equal(manualOkBody.receivedUserAgent, 'QuarkPC/6.9.7.761');

  const cookieCheckCall = persistedCalls.find((call) => call.url === checkUrl);
  assert(cookieCheckCall, 'Expected persisted cookie-check call');
  const manualOkCall = persistedCalls.find((call) => call.url === manualOkUrl);
  assert(manualOkCall, 'Expected Set-Cookie persistence call for manual-ok request');
  assert.deepEqual(manualOkCall.headers, ['__puus=manual_ok_rotated; Path=/; HttpOnly']);

  const panCookiesAfterManualOk = await panSession.cookies.get({ url: baseUrl, name: '__puus' });
  assert.equal(panCookiesAfterManualOk.length, 1);
  assert.equal(panCookiesAfterManualOk[0].value, 'manual_ok_rotated');
  assert.equal(panCookiesAfterManualOk[0].httpOnly, true);

  const defaultCookiesAfterManualOk = await session.defaultSession.cookies.get({
    url: baseUrl,
    name: '__puus'
  });
  assert.equal(defaultCookiesAfterManualOk.length, 1);
  assert.equal(defaultCookiesAfterManualOk[0].value, 'stale_default_jar');
}

async function checkPreview() {
  const preview = new BrowserWindow({
    show: false, useContentSize: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
  });
  const run = (js: string) => preview.webContents.executeJavaScript(js);
  try {
    await preview.loadFile(join(process.cwd(), 'prototypes/download-center.html'));
    const sizes = [];
    for (const [width, height, min] of [[960,620,5], [1240,780,8], [1440,900,10]]) {
      preview.setContentSize(width, height);
      await run('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
      const [wide, standard, compact] = await run(`(() => {
        const list = document.querySelector('#list');
        const count = () => [...list.querySelectorAll('.row')].filter(row =>
          row.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom).length;
        document.querySelector('#standard').click();
        const normal = count();
        const overflow = list.scrollWidth > list.clientWidth || document.body.scrollWidth > innerWidth
          || document.documentElement.scrollHeight > innerHeight || list.getBoundingClientRect().bottom > innerHeight;
        document.querySelector('#compact').click();
        return [overflow,normal,count()];
      })()`);
      assert.equal(wide, false);
      assert(standard >= min && compact >= standard, [width, height, standard, compact].join('/'));
      assert(compact > standard);
      sizes.push([width, height, standard, compact]);
    }
    assert.deepEqual(await run(`(() => {
      const input = document.querySelector('input');
      input.value = '摄影';
      input.dispatchEvent(new Event('input'));
      const button = () => document.querySelector('.actions button');
      const states = [document.querySelectorAll('.row').length, button().textContent];
      button().click();
      states.push(button().textContent);
      button().click();
      states.push(button().textContent);
      document.querySelector('.file').click();
      states.push(document.querySelector('dialog[open]').textContent.includes('单流'));
      document.querySelector('dialog').close();
      document.querySelectorAll('nav button')[2].click();
      states.push(document.querySelectorAll('.row').length);
      return states;
    })()`), [1,'暂停','继续','暂停',true,0]);
    writeFileSync(join(root, 'sizes.json'), JSON.stringify(sizes));
  } finally { preview.destroy(); }
}

async function checkLayout(
  win: BrowserWindow,
  ipc: ReturnType<typeof registerIpcHandlers>,
  manager: IDownloadEngine,
  configStore: ConfigStore
) {
  const wc = win.webContents;
  const run = (script: string) => wc.executeJavaScript(script);
  const base = manager.list()[0];
  const names = ['城市航拍素材 · 第三组.zip', '摄影课程 07 · 夜景调色.mp4', '项目归档 2026.12.7z', '移动端设计资源包.fig', '录音工程 · 混音版.wav', '产品手册与演示文件.pdf'];
  const tasks = Array.from({length: 1000}, (_, index) => ({
    ...base, id: 'layout-' + index, filename: index < names.length ? names[index] : '城市印象 · 影像原始素材与项目工程归档备份 ' + index + '.zip',
    status: index < 3 ? 'downloading' as const : index === 3 ? 'paused' as const : 'completed' as const,
    createdAt: 1, completedAt: index >= 4 ? 240001 : undefined,
    panId: (['quark','baidu','aliyun','xunlei'] as const)[index % 4],
    speedBps: [22000000,320000,16800000][index] ?? 0, totalBytes: 2048000000,
    downloadedBytes: [1200000000,850000000,1750000000,510000000][index] ?? 2048000000,
    etaSeconds: [38,3760,18][index] ?? 0
  }));
  ipc.broadcastTelemetry({tasks, totalSpeedBps:39120000,activeCount:3,timestamp:Date.now()});
  const sizes = [];
  for (const [width,height,min] of [[960,620,5],[1240,780,8],[1440,900,10]]) {
    win.setContentSize(width,height);
    const counts = [];
    for (const mode of ['standard','compact']) {
      await run("document.querySelector('[data-density-option=" + mode + "]').click()");
      const deadline = Date.now() + 5000;
      while (!await run("document.querySelector('.downloads')?.dataset.density === '" + mode + "' && document.querySelector('.task-list')?.dataset.totalCount === '1000' && document.querySelectorAll('.task-card').length > 0 && document.querySelectorAll('.task-card').length < 80")) {
        assert(Date.now() < deadline, 'density or task hydration timeout');
        await new Promise(r => setTimeout(r, 40));
      }
      await new Promise(r => setTimeout(r, 250));
      const layout = await run(`(() => {
        const scroll = document.querySelector('.task-scroll');
        const rows = [...document.querySelectorAll('.task-line')].slice(0,20);
        const bottom = scroll.getBoundingClientRect().bottom;
        return { count: rows.filter(r => r.getBoundingClientRect().bottom <= bottom).length,
          overflow: scroll.scrollWidth - scroll.clientWidth,
          loops: document.getAnimations().filter(a => a.effect.getTiming().iterations === Infinity).length,
          width: innerWidth, height: innerHeight };
      })()`);
      assert.equal(layout.overflow, 0);
      assert.equal(layout.loops, 0);
      assert.equal(layout.width,width);
      assert.equal(layout.height,height);
      counts.push(layout.count);
      if (process.env.LINKSWIFT_QA_CAPTURE) {
        writeFileSync(join(process.env.LINKSWIFT_QA_CAPTURE, width + '-' + mode + '.png'), (await wc.capturePage()).toPNG());
      }
    }
    assert(counts[0] >= min && counts[1] > counts[0], JSON.stringify([width,height,counts]));
    sizes.push([width,height,...counts]);
  }
  await run("document.querySelector('.side-utils .util-btn:last-child').click()");
  await new Promise(r => setTimeout(r, 550));
  assert.equal(await run('document.documentElement.dataset.theme'), 'dark');
  await run("document.querySelector('.details-toggle').click()");
  await new Promise(r => setTimeout(r, 250));
  const diag = await run(`(() => {
    const el = document.querySelector('.transfer-details .diagnostics');
    if (!el) return null;
    const text = el.textContent || '';
    return {
      text,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth
    };
  })()`);
  assert(diag, 'Expected expanded .diagnostics block in DownloadCenter');
  assert(diag.text.includes('目标并发'), `Missing 目标并发 in diagnostics: ${diag.text}`);
  assert(diag.text.includes('边缘节点'), `Missing 边缘节点 in diagnostics: ${diag.text}`);
  assert(diag.text.includes('风控降档'), `Missing 风控降档 in diagnostics: ${diag.text}`);
  assert(
    diag.scrollWidth <= diag.clientWidth + 1,
    `Diagnostics horizontal overflow: scrollWidth=${diag.scrollWidth}, clientWidth=${diag.clientWidth}`
  );
  if (process.env.LINKSWIFT_QA_CAPTURE) writeFileSync(join(process.env.LINKSWIFT_QA_CAPTURE, 'dark.png'), (await wc.capturePage()).toPNG());
  const timer = setInterval(() => ipc.broadcastTelemetry({tasks:tasks.slice(0,3), activeOnly:true, totalSpeedBps:39120000, activeCount:3, timestamp:Date.now()}), 250);
  try {
    const perf = await run('(' + measureList.toString() + ')()');
    writeFileSync(join(root,'layout.json'),JSON.stringify({sizes,perf}));
  } finally { clearInterval(timer); }

  await checkSettingsAdaptiveToggle(win, configStore);
}

async function checkSettingsAdaptiveToggle(win: BrowserWindow, configStore: ConfigStore) {
  const run = (script: string) => win.webContents.executeJavaScript(script);
  const switchSelector = 'button[role="switch"][aria-label="智能自适应并发（千兆优化）"]';
  const waitUntil = async (label: string, check: () => Promise<boolean> | boolean) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(r => setTimeout(r, 40));
    }
    throw new Error('Timed out waiting for: ' + label);
  };

  await run("document.querySelector('.side-utils .util-btn[title=\"应用设置\"]').click()");
  await waitUntil('adaptive concurrency switch visible', async () =>
    Boolean(
      await run(`(() => {
        const btn = document.querySelector(${JSON.stringify(switchSelector)});
        return Boolean(btn && btn.getClientRects().length > 0);
      })()`)
    )
  );

  const initialState = await run(`(() => {
    const btn = document.querySelector(${JSON.stringify(switchSelector)});
    const row = btn?.closest('.setting-row');
    return {
      ariaChecked: btn?.getAttribute('aria-checked'),
      rowOverflow: row ? row.scrollWidth - row.clientWidth : -1,
      rowScrollWidth: row?.scrollWidth ?? -1,
      rowClientWidth: row?.clientWidth ?? -1
    };
  })()`);
  assert.equal(initialState.ariaChecked, 'true', 'Expected adaptiveConcurrency switch initially checked');
  assert(
    initialState.rowScrollWidth <= initialState.rowClientWidth + 1,
    `Adaptive concurrency setting-row horizontal overflow: scrollWidth=${initialState.rowScrollWidth}, clientWidth=${initialState.rowClientWidth}`
  );
  assert.equal(configStore.get().adaptiveConcurrency, true);

  await run(`document.querySelector(${JSON.stringify(switchSelector)}).click()`);
  await waitUntil('adaptiveConcurrency switched to false', async () =>
    (await run(`document.querySelector(${JSON.stringify(switchSelector)})?.getAttribute('aria-checked')`)) === 'false' &&
    configStore.get().adaptiveConcurrency === false
  );

  await run(`document.querySelector(${JSON.stringify(switchSelector)}).click()`);
  await waitUntil('adaptiveConcurrency restored to true', async () =>
    (await run(`document.querySelector(${JSON.stringify(switchSelector)})?.getAttribute('aria-checked')`)) === 'true' &&
    configStore.get().adaptiveConcurrency === true
  );

  await run("document.querySelector('button[aria-label=\"打开下载中心\"]').click()");
  await waitUntil('returned to DownloadCenter', async () =>
    Boolean(await run("document.querySelector('.downloads')"))
  );
}

async function measureList() {
  const input = document.querySelector<HTMLInputElement>('.task-search input')!;
  const scroll = document.querySelector<HTMLElement>('.task-scroll')!;
  const frame = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
  const durations = [];
  for (let i=0;i<10;i++) {
    const start = performance.now();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input, i % 2 ? '' : '摄影');
    input.dispatchEvent(new Event('input',{bubbles:true}));
    await frame();
    await frame();
    durations.push(performance.now()-start);
    if (i % 2) {
      if (
        document.querySelector<HTMLElement>('.task-list')?.dataset.totalCount !== '1000' ||
        document.querySelectorAll('.task-line').length >= 80
      ) {
        throw Error('Virtualized clear search failed');
      }
    } else if (
      document.querySelector<HTMLElement>('.task-list')?.dataset.totalCount !== '1' ||
      document.querySelectorAll('.task-line').length !== 1
    ) {
      throw Error('Search lost tasks');
    }
  }
  const frames = [];
  let last = await frame();
  for(let i=0;i<100;i++) {
    scroll.scrollTop += 80;
    const now = await frame();
    frames.push(now-last);
    last = now;
  }
  const p95 = (a:number[]) => Math.round(a.sort((x,y)=>x-y)[Math.ceil(a.length*0.95)-1]);
  return {searchP95:p95(durations),scrollP95:p95(frames)};
}
