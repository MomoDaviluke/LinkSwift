import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { globalAgent as http } from 'node:http';
import { globalAgent as https } from 'node:https';
import { join } from 'node:path';
import { app, BrowserWindow, session } from 'electron';
import { DownloadManager } from '../../src/main/download/download-manager';
import { registerIpcHandlers, type RegisterIpcDeps } from '../../src/main/ipc';
import { ConfigStore } from '../../src/main/store/config-store';
import { GMStore } from '../../src/main/store/gm-store';
import { exercise } from './controls';

const root = join(__dirname, '..', '..');
const profile = join(root, 'profile');
const downloads = join(root, 'downloads');
const stage = process.env.LINKSWIFT_QA_STAGE;
const port = Number(process.env.LINKSWIFT_QA_PORT);
const result = join(root, stage === 'pause' ? 'pause.json' : 'resume.json');

async function run() {
  assert(stage === 'pause' || stage === 'resume');
  assert(Number.isInteger(port) && port > 0 && port <= 65535);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.setPath('downloads', downloads);
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');

  // Chromium may load the local shell only. The production downloader uses
  // node:http(s), so constrain that independent network stack as well.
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
  session.defaultSession.webRequest.onBeforeRequest(({ url }, done) => {
    const cancel = !url.startsWith('file:') && !url.startsWith('data:');
    if (cancel) blocked++;
    done({ cancel });
  });
  const mainWindow = new BrowserWindow({
    width: 1240, height: 780, show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/shell-preload.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false
    }
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());

  const configStore = new ConfigStore(join(profile, 'config.json'), downloads);
  const gmStore = new GMStore(join(profile, 'gm-store.json'));
  const config = configStore.get();
  const downloadManager = new DownloadManager({
    stateFilePath: join(profile, 'downloads.json'),
    defaultDownloadDir: config.downloadDir,
    defaultThreads: config.defaultThreads,
    maxConcurrentTasks: config.maxConcurrentTasks,
    speedLimitBps: config.speedLimitBps,
    onTelemetry: payload => ipc.broadcastTelemetry(payload)
  });
  // The real renderer always asks to open a cloud view at startup. Never
  // construct one, initialize a provider session or invoke an external tool.
  const ipc = registerIpcHandlers({
    mainWindow, configStore, gmStore, downloadManager,
    viewManager: {
      getStates: () => [], switchPan: () => null, setBounds: () => {}, setVisible: () => {},
      isAuthorizedPanSender: () => false
    } as unknown as RegisterIpcDeps['viewManager'],
    externalPusher: {} as RegisterIpcDeps['externalPusher'],
    gmXhrService: {} as RegisterIpcDeps['gmXhrService'],
    sendToast: toast => mainWindow.webContents.send('app:toast', toast)
  });
  try {
    await mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
    const args = JSON.stringify([stage, 'http://127.0.0.1:' + port]);
    await mainWindow.webContents.executeJavaScript('(' + exercise.toString() + ')(...' + args + ')');
  } finally {
    await Promise.all([downloadManager.shutdown(), configStore.flush(), gmStore.flush()]);
    ipc.dispose();
    mainWindow.destroy();
  }
  assert.equal(blocked, 0, 'Unexpected network access attempted');
}

run().then(() => {
  writeFileSync(result, JSON.stringify({ ok: true, pid: process.pid }));
  app.exit(0);
}).catch(error => {
  writeFileSync(result, JSON.stringify({ ok: false, error: String(error?.stack || error) }));
  app.exit(1);
});
