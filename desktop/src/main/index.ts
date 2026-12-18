import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BrowserWindow,
  Menu,
  Tray,
  app,
  nativeImage,
  nativeTheme,
  powerSaveBlocker,
  shell,
  type NativeImage
} from 'electron';
import { isHttpUrl } from '../shared/pans';
import type { DownloadTelemetryPayload, ToastMessage } from '../shared/types';
import type { IDownloadEngine } from './download/engine-interface';
import { UtilityDownloadEngineProxy } from './download/utility-engine-proxy';
import { ExternalPusher } from './external';
import { registerIpcHandlers, type IpcBridgeHandle } from './ipc';
import { GmXhrService } from './pan/gm-xhr';
import { resolveVendorDir } from './pan/script-injector';
import { PanViewManager, createPanSessionCookieBridge } from './pan/view-manager';
import { isAllowedShellNavigation } from './security-guards';
import { ConfigStore } from './store/config-store';
import { GMStore } from './store/gm-store';

// Minimal 16x16 indigo PNG fallback when resources/icon.png is not yet generated
const FALLBACK_TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAKUlEQVR42mP8z8DwnwEJMDIy/kfGjIxM/6lpACMD1QMYGBgYBoYBQwAA1w4J/9cN9H4AAAAASUVORK5CYII=';

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let configStore: ConfigStore | null = null;
let gmStore: GMStore | null = null;
let externalPusher: ExternalPusher | null = null;
let downloadManager: IDownloadEngine | null = null;
let gmXhrService: GmXhrService | null = null;
let viewManager: PanViewManager | null = null;
let ipcHandle: IpcBridgeHandle | null = null;
let powerSaveBlockerId: number | null = null;
let coreInitialized = false;
let isQuitting = false;

function syncPowerSaveBlocker(hasActiveDownloads: boolean): void {
  if (hasActiveDownloads) {
    if (powerSaveBlockerId === null || !powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    }
    return;
  }
  if (powerSaveBlockerId !== null) {
    if (powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      powerSaveBlocker.stop(powerSaveBlockerId);
    }
    powerSaveBlockerId = null;
  }
}

function loadTrayIcon(): NativeImage {
  const candidates = app.isPackaged
    ? [join(process.resourcesPath, 'icon.png')]
    : [join(app.getAppPath(), 'resources', 'icon.png')];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const img = nativeImage.createFromPath(candidate);
      if (!img.isEmpty()) {
        return img.resize({ width: 16, height: 16 });
      }
    }
  }
  return nativeImage.createFromDataURL(FALLBACK_TRAY_ICON_DATA_URL);
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  mainWindow.focus();
}

function sendToast(toast: ToastMessage): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
  mainWindow.webContents.send('app:toast', toast);
}

function createTray(): void {
  if (tray && !tray.isDestroyed()) return;
  tray = new Tray(loadTrayIcon());
  tray.setToolTip('LinkSwift Desktop');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: '显示主窗口',
      click: () => {
        showMainWindow();
      }
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(contextMenu);
  tray.on('click', () => {
    showMainWindow();
  });
  tray.on('double-click', () => {
    showMainWindow();
  });
}

function ensureCoreServices(): void {
  if (coreInitialized) return;
  coreInitialized = true;

  const userDataDir = app.getPath('userData');
  const defaultDownloadDir = app.getPath('downloads');

  configStore = new ConfigStore(join(userDataDir, 'config.json'), defaultDownloadDir);
  gmStore = new GMStore(join(userDataDir, 'gm-store.json'));
  externalPusher = new ExternalPusher();

  const initialConfig = configStore.get();
  nativeTheme.themeSource = initialConfig.theme;

  const logDir = join(userDataDir, 'logs');

  downloadManager = new UtilityDownloadEngineProxy({
    workerPath: join(__dirname, 'download-worker.js'),
    stateFilePath: join(userDataDir, 'downloads.json'),
    logDir,
    defaultDownloadDir: initialConfig.downloadDir,
    defaultThreads: initialConfig.defaultThreads,
    maxConcurrentTasks: initialConfig.maxConcurrentTasks,
    speedLimitBps: initialConfig.speedLimitBps,
    adaptiveConcurrency: initialConfig.adaptiveConcurrency,
    onTelemetry: (payload: DownloadTelemetryPayload) => {
      syncPowerSaveBlocker(payload.activeCount > 0);
      ipcHandle?.broadcastTelemetry(payload);
    }
  });

  const cookieBridge = createPanSessionCookieBridge();
  gmXhrService = new GmXhrService(cookieBridge);

  createTray();
}

export { isAllowedShellNavigation };

function createMainWindow(): void {
  ensureCoreServices();

  if (mainWindow && !mainWindow.isDestroyed()) {
    showMainWindow();
    return;
  }

  // Tear down any previous window-scoped IPC / PanViewManager before recreating
  ipcHandle?.dispose();
  ipcHandle = null;
  viewManager?.disposeAll();
  viewManager = null;

  const currentConfig = configStore!.get();
  nativeTheme.themeSource = currentConfig.theme;

  const rendererUrl = process.env['ELECTRON_RENDERER_URL'];
  const rendererIndexPath = join(__dirname, '../renderer/index.html');
  const rendererIndexFileUrl = pathToFileURL(rendererIndexPath).toString();

  mainWindow = new BrowserWindow({
    width: 1240,
    height: 780,
    minWidth: 960,
    minHeight: 620,
    titleBarStyle: 'hidden',
    backgroundColor: currentConfig.theme === 'dark' ? '#141416' : '#f3f1ec',
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/shell-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Prevent dragged files or untrusted external links from navigating the shell window away
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedShellNavigation(url, rendererUrl, rendererIndexFileUrl)) {
      event.preventDefault();
    }
  });

  const vendorDir = resolveVendorDir(app.isPackaged, process.resourcesPath, app.getAppPath());
  const panPreloadPath = join(__dirname, '../preload/pan-preload.cjs');

  viewManager = new PanViewManager({
    mainWindow,
    panPreloadPath,
    vendorDir,
    gmXhrService: gmXhrService!,
    downloadManager: downloadManager!,
    onPanStateChanged: (state) => {
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('pan:state-changed', state);
      }
    },
    onOpenCommandPalette: () => {
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('app:open-command-palette');
      }
    },
    onToast: (toast) => {
      sendToast(toast);
    }
  });

  ipcHandle = registerIpcHandlers({
    mainWindow,
    configStore: configStore!,
    gmStore: gmStore!,
    downloadManager: downloadManager!,
    externalPusher: externalPusher!,
    viewManager,
    gmXhrService: gmXhrService!,
    sendToast
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting && configStore?.get().minimizeToTray) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    ipcHandle?.dispose();
    ipcHandle = null;
    viewManager?.disposeAll();
    viewManager = null;
    mainWindow = null;
  });

  if (rendererUrl) {
    void mainWindow.loadURL(rendererUrl);
  } else {
    void mainWindow.loadFile(rendererIndexPath);
  }
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.whenReady().then(() => {
    createMainWindow();

    app.on('activate', () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        createMainWindow();
      } else {
        showMainWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !configStore?.get().minimizeToTray) {
      app.quit();
    }
  });

  app.on('before-quit', (event) => {
    // Always prevent default so a duplicate quit request cannot interrupt async shutdown/flush.
    // Final termination is performed via app.exit(0), which does not re-enter before-quit.
    event.preventDefault();
    if (isQuitting) return;
    isQuitting = true;

    void (async () => {
      ipcHandle?.dispose();
      ipcHandle = null;
      viewManager?.disposeAll();
      viewManager = null;
      try {
        await Promise.allSettled([
          downloadManager?.shutdown(),
          configStore?.flush(),
          gmStore?.flush()
        ]);
      } finally {
        syncPowerSaveBlocker(false);
        if (tray && !tray.isDestroyed()) {
          tray.destroy();
          tray = null;
        }
        app.exit(0);
      }
    })();
  });
}
