import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  app,
  clipboard,
  nativeImage,
  nativeTheme,
  net,
  powerSaveBlocker,
  safeStorage,
  session,
  shell,
  type NativeImage
} from 'electron';
import { formatSpeed } from '../shared/format';
import { getPanMeta, isHttpUrl } from '../shared/pans';
import type {
  ClipboardLinkEvent,
  DownloadStatus,
  DownloadTaskSnapshot,
  DownloadTelemetryPayload,
  PanId,
  ToastMessage
} from '../shared/types';
import { ClipboardWatcher, stripSensitiveQueryParams } from './clipboard-watcher';
import type { IDownloadEngine } from './download/engine-interface';
import { UtilityDownloadEngineProxy } from './download/utility-engine-proxy';
import { AliyunDriver, type AliyunCredentials } from './drivers/aliyun-driver';
import { AuthWindowManager, REQUIRED_AUTH_COOKIE_NAMES } from './drivers/auth-window';
import { BaiduDriver } from './drivers/baidu-driver';
import { createDriverLinkRefreshProviders } from './drivers/driver-link-refresh';
import { GuangyaDriver, type GuangyaCredentials } from './drivers/guangya-driver';
import { LanzouDriver } from './drivers/lanzou-driver';
import { McloudDriver } from './drivers/mcloud-driver';
import { Pan123Driver, type Pan123Credentials } from './drivers/pan123-driver';
import { QuarkDriver } from './drivers/quark-driver';
import { DriverRegistry } from './drivers/registry';
import { TcloudDriver, type TcloudFetch } from './drivers/tcloud-driver';
import { UcDriver } from './drivers/uc-driver';
import { WebDavDriver } from './drivers/webdav-driver';
import { XunleiDriver, type XunleiCredentials } from './drivers/xunlei-driver';
import { ExternalPusher } from './external';
import { registerIpcHandlers, type IpcBridgeHandle } from './ipc';
import { GmXhrService } from './pan/gm-xhr';
import {
  BaiduLinkRefreshProvider,
  BaiduLinkResolver,
  invalidateStaleBaiduToken
} from './pan/baidu-link';
import { LanzouResolver } from './pan/lanzou-resolver';
import { LinkRefreshCoordinator, type LinkRefreshEvent } from './pan/link-refresh';
import { resolveVendorDir } from './pan/script-injector';
import {
  PAN_SESSION_PARTITION,
  PanViewManager,
  createPanSessionCookieBridge
} from './pan/view-manager';
import { isAllowedShellNavigation } from './security-guards';
import { ConfigStore, resolveEffectiveSpeedLimitBps } from './store/config-store';
import { DriverAuthStore } from './store/driver-auth-store';
import { GMStore } from './store/gm-store';
import { ResourceLedgerStore } from './store/resource-ledger';
import { WebDavMountStore, type SecretCipher } from './store/webdav-store';

// Minimal 16x16 indigo PNG fallback when resources/icon.png is not yet generated
const FALLBACK_TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAKUlEQVR42mP8z8DwnwEJMDIy/kfGjIxM/6lpACMD1QMYGBgYBoYBQwAA1w4J/9cN9H4AAAAASUVORK5CYII=';

const ACTIVE_DOWNLOAD_STATUSES = new Set<DownloadStatus>([
  'queued',
  'probing',
  'downloading',
  'merging'
]);
const TRAY_TOOLTIP_THROTTLE_MS = 1000;

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let configStore: ConfigStore | null = null;
let gmStore: GMStore | null = null;
let resourceLedgerStore: ResourceLedgerStore | null = null;
let webdavMountStore: WebDavMountStore | null = null;
let driverAuthStore: DriverAuthStore | null = null;
let driverRegistry: DriverRegistry | null = null;
let authWindowManager: AuthWindowManager | null = null;
const registeredWebDavDriverIds = new Set<string>();
let clipboardWatcher: ClipboardWatcher | null = null;
let externalPusher: ExternalPusher | null = null;
let downloadManager: IDownloadEngine | null = null;
let refreshCoordinator: LinkRefreshCoordinator | null = null;
let gmXhrService: GmXhrService | null = null;
let viewManager: PanViewManager | null = null;
let ipcHandle: IpcBridgeHandle | null = null;
let powerSaveBlockerId: number | null = null;
const prevTaskStatuses = new Map<string, DownloadStatus>();
let taskStatusesSeeded = false;
let lastTrayTooltipAt = 0;
let lastTrayWasActive = false;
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

function sendClipboardLink(event: ClipboardLinkEvent): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
  mainWindow.webContents.send('clipboard:link-detected', event);
}

function updateTrayTooltip(activeCount: number, totalSpeedBps: number): void {
  if (!tray || tray.isDestroyed()) return;
  const isActive = activeCount > 0;
  const now = Date.now();
  if (isActive === lastTrayWasActive && now - lastTrayTooltipAt < TRAY_TOOLTIP_THROTTLE_MS) {
    return;
  }
  lastTrayWasActive = isActive;
  lastTrayTooltipAt = now;
  const tooltip = isActive
    ? `LinkSwift · ${activeCount} 项下载中 · ${formatSpeed(totalSpeedBps)}`
    : 'LinkSwift Desktop';
  tray.setToolTip(tooltip);
}

function notifyDownloadTransition(title: string, body: string): void {
  if (!configStore?.get().notifyOnComplete) return;
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) return;
  if (!Notification.isSupported()) return;
  const notification = new Notification({ title, body });
  notification.on('click', () => {
    showMainWindow();
  });
  notification.show();
}

function recordCompletedDownload(task: DownloadTaskSnapshot): void {
  if (!resourceLedgerStore) return;
  let safeUrl = stripSensitiveQueryParams(task.finalUrl || task.url);
  if (!safeUrl) return;
  if (task.panId) {
    try {
      const parsed = new URL(safeUrl);
      parsed.search = '';
      parsed.hash = '';
      safeUrl = parsed.toString();
    } catch {
      return;
    }
  }
  const sizeBytes = task.totalBytes > 0 ? task.totalBytes : task.downloadedBytes;
  void resourceLedgerStore
    .upsert({
      title: task.filename,
      url: safeUrl,
      ...(task.panId ? { panId: task.panId } : {}),
      ...(task.targetPath ? { localPath: task.targetPath } : {}),
      ...(sizeBytes >= 0 ? { sizeBytes } : {}),
      status: 'completed'
    })
    .catch(() => undefined);
}

function handleTaskTransitions(payload: DownloadTelemetryPayload): void {
  if (!taskStatusesSeeded) {
    for (const task of payload.tasks) {
      const prevStatus = prevTaskStatuses.get(task.id);
      prevTaskStatuses.set(task.id, task.status);
      if (prevStatus && ACTIVE_DOWNLOAD_STATUSES.has(prevStatus) && prevStatus !== task.status) {
        if (task.status === 'completed') {
          recordCompletedDownload(task);
          notifyDownloadTransition('下载完成', task.filename);
        } else if (task.status === 'expired') {
          notifyDownloadTransition('下载链接已过期', task.filename);
        }
      }
    }
    if (!payload.activeOnly) {
      taskStatusesSeeded = true;
    }
    return;
  }

  const currentIds = payload.activeOnly ? null : new Set<string>();
  for (const task of payload.tasks) {
    if (currentIds) currentIds.add(task.id);
    const prevStatus = prevTaskStatuses.get(task.id);
    prevTaskStatuses.set(task.id, task.status);
    if (prevStatus === task.status) continue;

    if (task.status === 'completed') {
      recordCompletedDownload(task);
      notifyDownloadTransition('下载完成', task.filename);
    } else if (task.status === 'expired') {
      notifyDownloadTransition('下载链接已过期', task.filename);
    }
  }

  if (currentIds) {
    for (const id of Array.from(prevTaskStatuses.keys())) {
      if (!currentIds.has(id)) {
        prevTaskStatuses.delete(id);
      }
    }
  }
}

function refreshTrayMenu(): void {
  if (!tray || tray.isDestroyed()) return;
  const currentCfg = configStore?.get();
  const clipboardWatchEnabled = currentCfg?.clipboardWatch ?? true;
  const focusModeEnabled = currentCfg?.focusModeEnabled ?? false;
  const focusLimitLabel = formatSpeed(currentCfg?.focusModeSpeedLimitBps ?? 2 * 1024 * 1024);

  const contextMenu = Menu.buildFromTemplate([
    {
      label: '显示主窗口',
      click: () => {
        showMainWindow();
      }
    },
    {
      label: '识别剪贴板链接',
      click: () => {
        const event = clipboardWatcher?.checkNow(true) ?? null;
        showMainWindow();
        if (event) {
          sendClipboardLink(event);
        } else {
          sendToast({
            id: randomUUID(),
            level: 'info',
            text: '剪贴板中未检测到网盘分享或直链'
          });
        }
      }
    },
    { type: 'separator' },
    {
      label: '全部暂停',
      click: () => {
        void downloadManager?.pauseAll().catch(() => undefined);
      }
    },
    {
      label: '全部继续',
      click: () => {
        void downloadManager?.resumeAll().catch(() => undefined);
      }
    },
    {
      label: '释放闲置网盘内存',
      click: () => {
        const keepActive = Boolean(
          mainWindow &&
            !mainWindow.isDestroyed() &&
            mainWindow.isVisible() &&
            !mainWindow.isMinimized()
        );
        const res = viewManager?.hibernateAll({ keepActive });
        const count = res?.evictedCount ?? 0;
        sendToast({
          id: randomUUID(),
          level: 'info',
          text: count > 0 ? `已释放 ${count} 个闲置网盘视图内存` : '当前没有可释放的闲置网盘视图'
        });
      }
    },
    {
      label: `专注/游戏模式（限速 ${focusLimitLabel}）`,
      type: 'checkbox',
      checked: focusModeEnabled,
      click: () => {
        const next = !(configStore?.get().focusModeEnabled ?? false);
        void configStore
          ?.update({ focusModeEnabled: next })
          .then((updated) => {
            downloadManager?.updateSettings({
              speedLimitBps: resolveEffectiveSpeedLimitBps(updated)
            });
            refreshTrayMenu();
            if (ipcHandle) {
              ipcHandle.notifyConfigChanged(updated);
            } else if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
              mainWindow.webContents.send('app:config-changed', updated);
            }
            sendToast({
              id: randomUUID(),
              level: 'info',
              text: next
                ? `已开启专注/游戏模式，下载限速 ${formatSpeed(updated.focusModeSpeedLimitBps)}`
                : updated.speedLimitBps > 0
                  ? `已关闭专注模式，恢复常规限速 ${formatSpeed(updated.speedLimitBps)}`
                  : '已关闭专注模式，恢复不限速下载'
            });
          })
          .catch(() => undefined);
      }
    },
    {
      label: '剪贴板链接监听',
      type: 'checkbox',
      checked: clipboardWatchEnabled,
      click: () => {
        const next = !(configStore?.get().clipboardWatch ?? true);
        clipboardWatcher?.setEnabled(next);
        void configStore
          ?.update({ clipboardWatch: next })
          .then((updated) => {
            refreshTrayMenu();
            if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
              mainWindow.webContents.send('app:config-changed', updated);
            }
          })
          .catch(() => undefined);
        refreshTrayMenu();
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
}

function createTray(): void {
  if (tray && !tray.isDestroyed()) return;
  tray = new Tray(loadTrayIcon());
  tray.setToolTip('LinkSwift Desktop');
  refreshTrayMenu();
  tray.on('click', () => {
    showMainWindow();
  });
  tray.on('double-click', () => {
    showMainWindow();
  });
}

function createElectronSecretCipher(): SecretCipher {
  return {
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    encrypt: (plain: string) => safeStorage.encryptString(plain).toString('base64'),
    decrypt: (cipherText: string) => safeStorage.decryptString(Buffer.from(cipherText, 'base64'))
  };
}

function parseOptionalTimestamp(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isFinite(num) && num > 0 ? Math.floor(num) : undefined;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
  }
  return undefined;
}

function readXunleiCredentials(store: DriverAuthStore): XunleiCredentials | null {
  const raw = store.getRecord<Record<string, unknown>>('xunlei');
  if (!raw || typeof raw.accessToken !== 'string' || !raw.accessToken.trim()) {
    return null;
  }
  const expiresAt = parseOptionalTimestamp(raw.expiresAt);
  const captchaExpiresAt = parseOptionalTimestamp(raw.captchaExpiresAt);
  return {
    accessToken: raw.accessToken,
    ...(typeof raw.tokenType === 'string' ? { tokenType: raw.tokenType } : {}),
    ...(typeof raw.refreshToken === 'string' ? { refreshToken: raw.refreshToken } : {}),
    ...(typeof raw.clientId === 'string' ? { clientId: raw.clientId } : {}),
    ...(typeof raw.userId === 'string' ? { userId: raw.userId } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(typeof raw.captchaToken === 'string' ? { captchaToken: raw.captchaToken } : {}),
    ...(captchaExpiresAt !== undefined ? { captchaExpiresAt } : {}),
    ...(typeof raw.deviceId === 'string' ? { deviceId: raw.deviceId } : {})
  };
}

const MAX_MANUAL_FETCH_BODY_BYTES = 4 * 1024 * 1024;

function readIncomingHeader(
  headers: Record<string, string | string[]> | undefined,
  name: string
): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) return value[0] ?? null;
    return typeof value === 'string' ? value : null;
  }
  return null;
}

function manualRedirectFetch(
  url: string,
  init?: Parameters<TcloudFetch>[1]
): ReturnType<TcloudFetch> {
  return new Promise((resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }

    const req = net.request({
      method: init?.method ?? 'GET',
      url,
      redirect: 'manual'
    });

    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      req.abort();
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers)) {
        req.setHeader(k, v);
      }
    }

    req.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ok: false,
        status: statusCode,
        url,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'location'
              ? redirectUrl
              : readIncomingHeader(responseHeaders, name)
        },
        json: async () => ({})
      });
      try {
        req.abort();
      } catch {
        // Ignore abort errors after manual redirect capture.
      }
    });

    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const statusCode = res.statusCode ?? 0;

      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_MANUAL_FETCH_BODY_BYTES) {
          settled = true;
          cleanup();
          try {
            req.abort();
          } catch {
            // Ignore abort errors on oversized body rejection.
          }
          reject(new Error('Response body exceeded 4 MiB limit'));
          return;
        }
        chunks.push(buf);
      });

      res.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();
        const bodyText = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: statusCode >= 200 && statusCode < 300,
          status: statusCode,
          url,
          headers: {
            get: (name: string) => readIncomingHeader(res.headers, name)
          },
          json: async () => JSON.parse(bodyText)
        });
      });

      res.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    if (init?.body !== undefined) {
      req.write(init.body);
    }
    req.end();
  });
}

function createDriverFetch(): TcloudFetch {
  return async (url, init) => {
    if (init?.redirect === 'manual') {
      return manualRedirectFetch(url, init);
    }
    const res = await net.fetch(url, {
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
      signal: init?.signal
    });
    return {
      ok: res.ok,
      status: res.status,
      url: res.url,
      headers: {
        get: (name: string) => res.headers.get(name)
      },
      json: () => res.json()
    };
  };
}

function createPanCookieHelpers(panId: PanId) {
  const panSession = session.fromPartition(PAN_SESSION_PARTITION);
  const panMeta = getPanMeta(panId);
  const requiredAuthCookieNames = REQUIRED_AUTH_COOKIE_NAMES[panId] ?? panMeta.authCookieNames;
  let fallbackHost = '';
  try {
    fallbackHost = new URL(panMeta.homeUrl).hostname;
  } catch {
    fallbackHost = panMeta.domains[0] ?? '';
  }

  return {
    getCookieHeader: async (url: string): Promise<string> => {
      const seenNames = new Set<string>();
      const pairs: string[] = [];
      const appendCookies = (cookies: Array<{ name: string; value: string }>) => {
        for (const c of cookies) {
          if (!c.name || seenNames.has(c.name)) continue;
          seenNames.add(c.name);
          pairs.push(`${c.name}=${c.value}`);
        }
      };
      appendCookies(await panSession.cookies.get({ url }));
      if (panId === 'tcloud') {
        let isTrustedTcloudTarget = false;
        try {
          const parsed = new URL(url);
          const host = parsed.hostname.toLowerCase();
          isTrustedTcloudTarget =
            parsed.protocol === 'https:' && (host === '189.cn' || host.endsWith('.189.cn'));
        } catch {
          isTrustedTcloudTarget = false;
        }
        if (isTrustedTcloudTarget) {
          appendCookies(await panSession.cookies.get({ url: 'https://cloud.189.cn/' }));
        }
      }
      return pairs.join('; ');
    },
    hasAuthCookies: async (): Promise<boolean> => {
      for (const domain of panMeta.cookieDomains) {
        const cookies = await panSession.cookies.get({ domain });
        if (
          cookies.some(
            (c) =>
              requiredAuthCookieNames.includes(c.name) &&
              typeof c.value === 'string' &&
              c.value.trim().length > 0
          )
        ) {
          return true;
        }
      }
      return false;
    },
    clearAuthCookies: async (): Promise<void> => {
      const seen = new Set<string>();
      for (const domain of panMeta.cookieDomains) {
        const cookies = await panSession.cookies.get({ domain });
        for (const cookie of cookies) {
          if (!panMeta.authCookieNames.includes(cookie.name)) continue;
          const host = (cookie.domain || fallbackHost || domain).replace(/^\.+/, '');
          const cookiePath = cookie.path || '/';
          const key = `${host}|${cookiePath}|${cookie.name}`;
          if (seen.has(key)) continue;
          seen.add(key);
          await panSession.cookies
            .remove(`https://${host}${cookiePath}`, cookie.name)
            .catch(() => undefined);
          if (!cookie.secure) {
            await panSession.cookies
              .remove(`http://${host}${cookiePath}`, cookie.name)
              .catch(() => undefined);
          }
        }
      }
    }
  };
}

function broadcastScopedGmChange(key: string, value: unknown): void {
  const scopePanId = key === 'baidu_access_token' ? 'baidu' : undefined;
  if (value === undefined) {
    viewManager?.broadcastGmChange({ key, deleted: true }, scopePanId);
  } else {
    viewManager?.broadcastGmChange({ key, value }, scopePanId);
  }
}

function syncWebDavDrivers(): void {
  if (!driverRegistry || !webdavMountStore) return;
  const mounts = webdavMountStore.listPublic();
  const activeIds = new Set<string>();
  for (const mount of mounts) {
    const driverId = `webdav:${mount.id}`;
    activeIds.add(driverId);
    if (!driverRegistry.has(driverId)) {
      driverRegistry.register(
        new WebDavDriver({
          mountId: mount.id,
          store: webdavMountStore,
          fetchImpl: (url, init) => net.fetch(url, init)
        })
      );
    }
    registeredWebDavDriverIds.add(driverId);
  }
  for (const oldId of Array.from(registeredWebDavDriverIds)) {
    if (!activeIds.has(oldId)) {
      driverRegistry.unregister(oldId);
      registeredWebDavDriverIds.delete(oldId);
    }
  }
}

function ensureCoreServices(): void {
  if (coreInitialized) return;
  coreInitialized = true;

  const userDataDir = app.getPath('userData');
  const defaultDownloadDir = app.getPath('downloads');

  configStore = new ConfigStore(join(userDataDir, 'config.json'), defaultDownloadDir);
  gmStore = new GMStore(join(userDataDir, 'gm-store.json'));
  resourceLedgerStore = new ResourceLedgerStore(join(userDataDir, 'resource-ledger.json'));
  const secretCipher = createElectronSecretCipher();
  webdavMountStore = new WebDavMountStore(
    join(userDataDir, 'webdav-mounts.json'),
    secretCipher
  );
  driverAuthStore = new DriverAuthStore(
    join(userDataDir, 'driver-auth.json'),
    secretCipher
  );
  externalPusher = new ExternalPusher();

  const initialConfig = configStore.get();
  nativeTheme.themeSource = initialConfig.theme;

  clipboardWatcher = new ClipboardWatcher({
    readText: () => clipboard.readText(),
    enabled: initialConfig.clipboardWatch,
    onLink: (event) => {
      sendClipboardLink(event);
    }
  });

  const logDir = join(userDataDir, 'logs');

  downloadManager = new UtilityDownloadEngineProxy({
    workerPath: join(__dirname, 'download-worker.js'),
    stateFilePath: join(userDataDir, 'downloads.json'),
    logDir,
    defaultDownloadDir: initialConfig.downloadDir,
    defaultThreads: initialConfig.defaultThreads,
    maxConcurrentTasks: initialConfig.maxConcurrentTasks,
    speedLimitBps: resolveEffectiveSpeedLimitBps(initialConfig),
    adaptiveConcurrency: initialConfig.adaptiveConcurrency,
    archiveByPan: initialConfig.archiveByPan,
    onTelemetry: (payload: DownloadTelemetryPayload) => {
      syncPowerSaveBlocker(payload.activeCount > 0);
      updateTrayTooltip(payload.activeCount, payload.totalSpeedBps);
      handleTaskTransitions(payload);
      refreshCoordinator?.handleTelemetry(payload);
      ipcHandle?.broadcastTelemetry(payload);
    }
  });

  const baiduResolver = new BaiduLinkResolver({
    fetchImpl: (url, init) => net.fetch(url, init)
  });
  const baiduProvider = new BaiduLinkRefreshProvider(baiduResolver, {
    getAccessToken: () => gmStore?.get<string>('baidu_access_token'),
    onTokenExpired: (expiredToken: string) => {
      if (gmStore && invalidateStaleBaiduToken(gmStore, expiredToken)) {
        viewManager?.broadcastGmChange({ key: 'baidu_access_token', deleted: true }, 'baidu');
      }
    }
  });

  const driverFetch = createDriverFetch();
  const authStore = driverAuthStore;
  driverRegistry = new DriverRegistry();
  driverRegistry.register(
    new BaiduDriver({
      gmStore,
      fetchImpl: driverFetch,
      linkResolver: baiduResolver,
      onGmChanged: broadcastScopedGmChange
    })
  );
  driverRegistry.register(
    new QuarkDriver({
      ...createPanCookieHelpers('quark'),
      fetchImpl: driverFetch
    })
  );
  driverRegistry.register(
    new UcDriver({
      ...createPanCookieHelpers('uc'),
      fetchImpl: driverFetch
    })
  );
  driverRegistry.register(
    new AliyunDriver({
      getCredentials: () =>
        authStore.getRecord<AliyunCredentials & Record<string, unknown>>('aliyun'),
      saveCredentials: async (next) => {
        await authStore.setRecord('aliyun', { ...next });
      },
      clearCredentials: async () => {
        await authStore.deleteRecord('aliyun');
      },
      fetchImpl: driverFetch
    })
  );
  driverRegistry.register(
    new Pan123Driver({
      getCredentials: () =>
        authStore.getRecord<Pan123Credentials & Record<string, unknown>>('pan123'),
      clearCredentials: async () => {
        await authStore.deleteRecord('pan123');
      },
      fetchImpl: driverFetch
    })
  );
  driverRegistry.register(
    new TcloudDriver({
      ...createPanCookieHelpers('tcloud'),
      getCachedToken: () => {
        const rec = authStore.getRecord<{ accessToken?: unknown }>('tcloud');
        return typeof rec?.accessToken === 'string' && rec.accessToken.trim()
          ? rec.accessToken.trim()
          : null;
      },
      saveCachedToken: async (accessToken) => {
        await authStore.setRecord('tcloud', { accessToken });
      },
      clearCachedToken: async () => {
        await authStore.deleteRecord('tcloud');
      },
      fetchImpl: driverFetch
    })
  );
  driverRegistry.register(
    new McloudDriver({
      ...createPanCookieHelpers('mcloud'),
      fetchImpl: driverFetch
    })
  );
  driverRegistry.register(
    new XunleiDriver({
      getCredentials: () => readXunleiCredentials(authStore),
      saveCredentials: async (next) => {
        await authStore.setRecord('xunlei', { ...next });
      },
      clearCredentials: async () => {
        await authStore.deleteRecord('xunlei');
      },
      fetchImpl: driverFetch
    })
  );
  driverRegistry.register(
    new GuangyaDriver({
      getCredentials: () =>
        authStore.getRecord<GuangyaCredentials & Record<string, unknown>>('guangya'),
      clearCredentials: async () => {
        await authStore.deleteRecord('guangya');
      },
      fetchImpl: driverFetch
    })
  );
  driverRegistry.register(new LanzouDriver(new LanzouResolver()));
  syncWebDavDrivers();

  authWindowManager = new AuthWindowManager({
    gmStore,
    driverAuthStore: authStore,
    onGmChanged: broadcastScopedGmChange
  });
  refreshCoordinator = new LinkRefreshCoordinator({
    engine: downloadManager,
    providers: [baiduProvider, ...createDriverLinkRefreshProviders(driverRegistry)],
    onEvent: (event: LinkRefreshEvent) => {
      ipcHandle?.notifyLinkRefresh(event);
      if (event.outcome === 'exhausted') {
        sendToast({
          id: randomUUID(),
          level: 'error',
          text: '下载直链已失效，自动刷新未成功，请重新打开网盘页面后重试',
          actionLabel: '查看下载',
          actionRoute: 'downloads'
        });
      }
    }
  });

  const cookieBridge = createPanSessionCookieBridge();
  gmXhrService = new GmXhrService(cookieBridge);

  createTray();
  clipboardWatcher.start();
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
    idleTimeoutMinutes: currentConfig.viewIdleTimeoutMinutes,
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
    resourceLedgerStore: resourceLedgerStore!,
    clipboardWatcher: clipboardWatcher!,
    downloadManager: downloadManager!,
    externalPusher: externalPusher!,
    viewManager,
    gmXhrService: gmXhrService!,
    driverRegistry: driverRegistry!,
    webdavMountStore: webdavMountStore!,
    authWindowManager: authWindowManager!,
    onWebDavMountsChanged: syncWebDavDrivers,
    webDavFetch: (url, init) => net.fetch(url, init),
    sendToast,
    onConfigUpdated: () => {
      refreshTrayMenu();
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  mainWindow.on('show', () => {
    viewManager?.restoreActiveIfNeeded();
  });

  mainWindow.on('restore', () => {
    viewManager?.restoreActiveIfNeeded();
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting && configStore?.get().minimizeToTray) {
      event.preventDefault();
      mainWindow?.hide();
      if (configStore?.get().hibernateOnTray) {
        viewManager?.hibernateAll({ keepActive: false });
      }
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
      clipboardWatcher?.dispose();
      clipboardWatcher = null;
      refreshCoordinator?.stop();
      refreshCoordinator = null;
      authWindowManager?.dispose();
      authWindowManager = null;
      ipcHandle?.dispose();
      ipcHandle = null;
      viewManager?.disposeAll();
      viewManager = null;
      try {
        await Promise.allSettled([
          downloadManager?.shutdown(),
          configStore?.flush(),
          gmStore?.flush(),
          resourceLedgerStore?.flush(),
          webdavMountStore?.flush(),
          driverAuthStore?.flush()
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
