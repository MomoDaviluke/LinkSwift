import { linkResult, parseTrace, requestMode } from './pan/link-diagnostics';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  app,
  clipboard,
  dialog,
  ipcMain,
  nativeTheme,
  shell,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents
} from 'electron';
import { PANS, isHttpUrl } from '../shared/pans';
import type {
  AppConfig,
  AppConfigPatch,
  AppVersionInfo,
  CommandFormat,
  DownloadTaskSnapshot,
  DownloadTelemetryPayload,
  EnqueueDownloadInput,
  ExternalPushRequest,
  ExternalPushTarget,
  PanBounds,
  PanId,
  PanNavAction,
  ToastMessage,
  UpdateTaskUrlInput,
  WindowControlAction
} from '../shared/types';
import type { DownloadLog } from './download/download-log';
import type { IDownloadEngine } from './download/engine-interface';
import type { ExternalPusher } from './external';
import type { GmXhrRequestPayload, GmXhrService } from './pan/gm-xhr';
import type { PanViewManager } from './pan/view-manager';
import { validateLocalPath } from './security-guards';
import type { ConfigStore } from './store/config-store';
import type { GMStore } from './store/gm-store';

export interface RegisterIpcDeps {
  mainWindow: BrowserWindow;
  configStore: ConfigStore;
  gmStore: GMStore;
  downloadManager: IDownloadEngine;
  downloadLog?: DownloadLog;
  externalPusher: ExternalPusher;
  viewManager: PanViewManager;
  gmXhrService: GmXhrService;
  sendToast: (toast: ToastMessage) => void;
}

export interface IpcBridgeHandle {
  broadcastTelemetry(payload: DownloadTelemetryPayload): void;
  dispose(): void;
}

interface PanTaskOwner {
  webContents: WebContents;
  senderId: number;
}

interface XhrOwnerRecord {
  ownerId: number;
  token: symbol;
}

const VALID_PAN_IDS = new Set<PanId>(PANS.map((pan) => pan.id));
const VALID_PAN_ACTIONS = new Set<PanNavAction>(['back', 'forward', 'reload', 'clear-cache']);
const VALID_WINDOW_ACTIONS = new Set<WindowControlAction>(['minimize', 'maximize', 'close']);
const VALID_EXTERNAL_TARGETS = new Set<ExternalPushTarget>(['aria2', 'idm', 'bitcomet', 'abdm']);
const VALID_COMMAND_FORMATS = new Set<CommandFormat>(['curl', 'aria2c', 'bitcomet']);
const TERMINAL_DOWNLOAD_STATUSES = new Set(['completed', 'error', 'canceled', 'expired']);
const MAX_MIRROR_URLS = 16;

function isValidPanId(value: unknown): value is PanId {
  return typeof value === 'string' && VALID_PAN_IDS.has(value as PanId);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMirrorUrls(raw: unknown): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error('Invalid mirrorUrls: array of http(s) URLs required');
  }
  const seen = new Set<string>();
  const validated: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      throw new Error('Invalid mirrorUrls: every entry must be a valid http(s) URL');
    }
    const trimmed = entry.trim();
    if (!trimmed || !isHttpUrl(trimmed)) {
      throw new Error('Invalid mirrorUrls: every entry must be a valid http(s) URL');
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    if (validated.length < MAX_MIRROR_URLS) {
      validated.push(trimmed);
    }
  }
  return validated;
}

function pickStringHeaders(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(raw).filter(([, v]) => typeof v === 'string') as Array<[string, string]>
  );
}

export { validateLocalPath };

function normalizePathForCompare(p: string): string {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathEqualOrInside(targetPath: string, baseDir: string): boolean {
  const normTarget = normalizePathForCompare(targetPath);
  const normBase = normalizePathForCompare(baseDir);
  if (normTarget === normBase) {
    return true;
  }
  const rel = relative(normBase, normTarget);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function getFrameUrl(event: IpcMainEvent | IpcMainInvokeEvent): string {
  try {
    const frame = event.senderFrame;
    if (!frame || frame.isDestroyed()) {
      return '';
    }
    if (event.sender.isDestroyed() || frame !== event.sender.mainFrame) {
      return '';
    }
    return frame.url || '';
  } catch {
    return '';
  }
}

export function registerIpcHandlers(deps: RegisterIpcDeps): IpcBridgeHandle {
  const {
    mainWindow,
    configStore,
    gmStore,
    downloadManager,
    downloadLog,
    externalPusher,
    viewManager,
    gmXhrService,
    sendToast
  } = deps;

  // Track which pan WebContents enqueued which taskId so progress & cancel stay strictly scoped.
  const panTaskOwners = new Map<string, PanTaskOwner>();
  // Track which WebContents owns each active XHR requestId with an invocation-unique token.
  const xhrOwners = new Map<string, XhrOwnerRecord>();

  const registeredHandles: string[] = [];
  const registeredListeners: Array<{
    channel: string;
    listener: (event: IpcMainEvent, ...args: unknown[]) => void;
  }> = [];

  function assertMainSender(event: IpcMainInvokeEvent): void {
    if (
      mainWindow.isDestroyed() ||
      event.sender.isDestroyed() ||
      event.sender.id !== mainWindow.webContents.id ||
      !event.senderFrame ||
      event.senderFrame.isDestroyed() ||
      event.senderFrame !== mainWindow.webContents.mainFrame
    ) {
      throw new Error('Unauthorized IPC caller: main shell mainFrame required');
    }
  }

  function isAuthorizedPanEvent(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    const frameUrl = getFrameUrl(event);
    if (!frameUrl) return false;
    return viewManager.isAuthorizedPanSender(event.sender, frameUrl);
  }

  function isAllowedLocalPath(resolvedPath: string): boolean {
    const downloadDir = configStore.get().downloadDir;
    if (downloadDir && isPathEqualOrInside(resolvedPath, downloadDir)) {
      return true;
    }

    const normTarget = normalizePathForCompare(resolvedPath);
    for (const task of downloadManager.list()) {
      if (task.targetPath && normalizePathForCompare(task.targetPath) === normTarget) {
        return true;
      }
      if (task.saveDir && isPathEqualOrInside(resolvedPath, task.saveDir)) {
        return true;
      }
    }

    return false;
  }

  function handleMain<T>(
    channel: string,
    handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => T | Promise<T>
  ): void {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (event, ...args) => {
      assertMainSender(event);
      return handler(event, ...args);
    });
    registeredHandles.push(channel);
  }

  function handlePan<T>(
    channel: string,
    handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => T | Promise<T>
  ): void {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (event, ...args) => {
      if (!isAuthorizedPanEvent(event)) {
        throw new Error(`Unauthorized pan IPC caller on channel "${channel}"`);
      }
      return handler(event, ...args);
    });
    registeredHandles.push(channel);
  }

  function onPan(
    channel: string,
    handler: (event: IpcMainEvent, ...args: unknown[]) => void
  ): void {
    const listener = (event: IpcMainEvent, ...args: unknown[]): void => {
      handler(event, ...args);
    };
    ipcMain.on(channel, listener);
    registeredListeners.push({ channel, listener });
  }

  // ==================== App Channels (Main Shell Only) ====================

  handleMain('app:get-config', () => configStore.get());

  handleMain('app:update-config', async (_event, rawPatch) => {
    const patch = isPlainRecord(rawPatch) ? (rawPatch as AppConfigPatch) : {};
    const updated = await configStore.update(patch);
    nativeTheme.themeSource = updated.theme;
    downloadManager.updateSettings({
      defaultDownloadDir: updated.downloadDir,
      defaultThreads: updated.defaultThreads,
      maxConcurrentTasks: updated.maxConcurrentTasks,
      speedLimitBps: updated.speedLimitBps,
      adaptiveConcurrency: updated.adaptiveConcurrency
    });
    return updated;
  });

  handleMain('app:select-directory', async (_event, defaultPath) => {
    const opts: Electron.OpenDialogOptions = {
      properties: ['openDirectory', 'createDirectory']
    };
    const validDefault = validateLocalPath(defaultPath);
    if (validDefault) {
      opts.defaultPath = validDefault;
    }
    const result = await dialog.showOpenDialog(mainWindow, opts);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });

  handleMain('app:open-download-logs', async () => {
    const dir = resolve(app.getPath('userData'), 'logs');
    await mkdir(dir, { recursive: true });
    return (await shell.openPath(dir)) === '';
  });

  handleMain('app:open-path', async (_event, rawTargetPath) => {
    const targetPath = validateLocalPath(rawTargetPath);
    if (!targetPath || !isAllowedLocalPath(targetPath) || !existsSync(targetPath)) {
      return false;
    }
    const err = await shell.openPath(targetPath);
    return err === '';
  });

  handleMain('app:show-in-folder', (_event, rawTargetPath) => {
    const targetPath = validateLocalPath(rawTargetPath);
    if (!targetPath || !isAllowedLocalPath(targetPath) || !existsSync(targetPath)) {
      return false;
    }
    shell.showItemInFolder(targetPath);
    return true;
  });

  handleMain('app:open-external', async (_event, rawUrl) => {
    if (typeof rawUrl !== 'string' || !isHttpUrl(rawUrl)) {
      return false;
    }
    await shell.openExternal(rawUrl);
    return true;
  });

  handleMain('app:copy-text', (_event, text) => {
    clipboard.writeText(typeof text === 'string' ? text : String(text ?? ''));
    return true;
  });

  handleMain('app:window-control', (_event, rawAction) => {
    if (
      typeof rawAction !== 'string' ||
      !VALID_WINDOW_ACTIONS.has(rawAction as WindowControlAction)
    ) {
      throw new Error(`Invalid window control action: ${String(rawAction)}`);
    }
    if (mainWindow.isDestroyed()) return;

    switch (rawAction as WindowControlAction) {
      case 'minimize':
        mainWindow.minimize();
        break;
      case 'maximize':
        if (mainWindow.isMaximized()) {
          mainWindow.unmaximize();
        } else {
          mainWindow.maximize();
        }
        break;
      case 'close':
        mainWindow.close();
        break;
    }
  });

  handleMain('app:get-version-info', (): AppVersionInfo => ({
    appVersion: app.getVersion(),
    scriptVersion: '1.1.4',
    electronVersion: process.versions.electron,
    nodeVersion: process.versions.node
  }));

  // ==================== Pan Channels (Main Shell Only) ====================

  handleMain('pan:switch', (_event, rawPanId) => {
    if (!isValidPanId(rawPanId)) {
      throw new Error(`Invalid panId: ${String(rawPanId)}`);
    }
    return viewManager.switchPan(rawPanId);
  });

  handleMain('pan:navigate', (_event, rawPanId, rawUrl) => {
    if (!isValidPanId(rawPanId)) {
      throw new Error(`Invalid panId: ${String(rawPanId)}`);
    }
    if (typeof rawUrl !== 'string' || !isHttpUrl(rawUrl)) {
      throw new Error('Only http:// and https:// URLs are allowed');
    }
    return viewManager.navigate(rawPanId, rawUrl);
  });

  handleMain('pan:action', (_event, rawPanId, rawAction) => {
    if (!isValidPanId(rawPanId)) {
      throw new Error(`Invalid panId: ${String(rawPanId)}`);
    }
    if (typeof rawAction !== 'string' || !VALID_PAN_ACTIONS.has(rawAction as PanNavAction)) {
      throw new Error(`Invalid pan action: ${String(rawAction)}`);
    }
    return viewManager.performAction(rawPanId, rawAction as PanNavAction);
  });

  handleMain('pan:set-bounds', (_event, rawBounds) => {
    if (!isPlainRecord(rawBounds)) {
      throw new Error('Invalid bounds payload');
    }
    const bounds: PanBounds = {
      x: Number(rawBounds.x),
      y: Number(rawBounds.y),
      width: Number(rawBounds.width),
      height: Number(rawBounds.height)
    };
    viewManager.setBounds(bounds);
  });

  handleMain('pan:set-visible', (_event, visible) => {
    viewManager.setVisible(Boolean(visible));
  });

  handleMain('pan:trigger-menu', (_event, rawPanId, rawCommandId) => {
    if (!isValidPanId(rawPanId)) {
      throw new Error(`Invalid panId: ${String(rawPanId)}`);
    }
    if (typeof rawCommandId !== 'string' || !rawCommandId.trim()) {
      throw new Error('Invalid commandId');
    }
    viewManager.triggerMenu(rawPanId, rawCommandId);
  });

  handleMain('pan:get-states', () => viewManager.getStates());

  handleMain('pan:open-share', (_event, rawPanId, rawUrl) => {
    if (!isValidPanId(rawPanId)) {
      throw new Error(`Invalid panId: ${String(rawPanId)}`);
    }
    if (typeof rawUrl !== 'string' || !isHttpUrl(rawUrl)) {
      throw new Error('Only http:// and https:// URLs are allowed');
    }
    return viewManager.openShare(rawPanId, rawUrl);
  });

  // ==================== Download Channels (Main Shell Only) ====================

  handleMain('download:enqueue', (_event, rawInput) => {
    if (!isPlainRecord(rawInput) || typeof rawInput.url !== 'string' || !isHttpUrl(rawInput.url)) {
      throw new Error('Invalid download input: valid http(s) url required');
    }
    const mirrorUrls = parseMirrorUrls(rawInput.mirrorUrls);
    const input: EnqueueDownloadInput = {
      url: rawInput.url,
      ...(mirrorUrls !== undefined ? { mirrorUrls } : {}),
      ...(typeof rawInput.filename === 'string' ? { filename: rawInput.filename } : {}),
      ...(typeof rawInput.saveDir === 'string' ? { saveDir: rawInput.saveDir } : {}),
      ...(typeof rawInput.size === 'number' && Number.isFinite(rawInput.size)
        ? { size: rawInput.size }
        : {}),
      ...(pickStringHeaders(rawInput.headers) !== undefined
        ? { headers: pickStringHeaders(rawInput.headers) }
        : {}),
      ...(isValidPanId(rawInput.panId) ? { panId: rawInput.panId } : {}),
      ...(typeof rawInput.threads === 'number' && Number.isFinite(rawInput.threads)
        ? { threads: rawInput.threads }
        : {})
    };
    return downloadManager.enqueue(input);
  });

  handleMain('download:pause', (_event, id) => downloadManager.pause(String(id ?? '')));

  handleMain('download:resume', (_event, id) => downloadManager.resume(String(id ?? '')));

  handleMain('download:retry', (_event, id) => downloadManager.retry(String(id ?? '')));

  handleMain('download:update-url', (_event, rawInput) => {
    if (
      !isPlainRecord(rawInput) ||
      typeof rawInput.id !== 'string' ||
      typeof rawInput.url !== 'string' ||
      !isHttpUrl(rawInput.url)
    ) {
      throw new Error('Invalid update-url input');
    }
    const mirrorUrls = parseMirrorUrls(rawInput.mirrorUrls);
    const headers = pickStringHeaders(rawInput.headers);
    const input: UpdateTaskUrlInput = {
      id: rawInput.id,
      url: rawInput.url,
      ...(mirrorUrls !== undefined ? { mirrorUrls } : {}),
      ...(headers !== undefined ? { headers } : {})
    };
    return downloadManager.updateUrlAndResume(input);
  });

  handleMain('download:cancel', (_event, id) => downloadManager.cancel(String(id ?? '')));

  handleMain('download:remove', (_event, id, deleteFile) =>
    downloadManager.remove(String(id ?? ''), Boolean(deleteFile))
  );

  handleMain('download:list', () => downloadManager.list());

  handleMain('download:clear-completed', () => downloadManager.clearCompleted());

  // ==================== External Channels (Main Shell Only) ====================

  handleMain('external:push', (_event, rawReq) => {
    if (
      !isPlainRecord(rawReq) ||
      typeof rawReq.target !== 'string' ||
      !VALID_EXTERNAL_TARGETS.has(rawReq.target as ExternalPushTarget) ||
      typeof rawReq.url !== 'string' ||
      !isHttpUrl(rawReq.url)
    ) {
      throw new Error('Invalid external push request');
    }
    return externalPusher.push(
      configStore.get().external,
      rawReq as unknown as ExternalPushRequest
    );
  });

  handleMain('external:test', (_event, rawTarget, rawOverride) => {
    if (
      typeof rawTarget !== 'string' ||
      !VALID_EXTERNAL_TARGETS.has(rawTarget as ExternalPushTarget)
    ) {
      throw new Error(`Invalid external target: ${String(rawTarget)}`);
    }
    const override = isPlainRecord(rawOverride)
      ? (rawOverride as Partial<AppConfig['external']>)
      : undefined;
    return externalPusher.test(
      configStore.get().external,
      rawTarget as ExternalPushTarget,
      override
    );
  });

  handleMain('external:copy-command', (_event, rawFormat, rawUrl, rawFilename, rawHeaders) => {
    if (typeof rawFormat !== 'string' || !VALID_COMMAND_FORMATS.has(rawFormat as CommandFormat)) {
      throw new Error(`Invalid command format: ${String(rawFormat)}`);
    }
    if (typeof rawUrl !== 'string' || !isHttpUrl(rawUrl)) {
      throw new Error('Only http:// and https:// URLs are allowed');
    }
    const filename = typeof rawFilename === 'string' ? rawFilename : 'download';
    const headers = isPlainRecord(rawHeaders)
      ? Object.fromEntries(
          Object.entries(rawHeaders).filter(([, v]) => typeof v === 'string') as Array<
            [string, string]
          >
        )
      : undefined;
    const command = externalPusher.generateCommand(
      rawFormat as CommandFormat,
      rawUrl,
      filename,
      headers
    );
    clipboard.writeText(command);
    return command;
  });

  // ==================== GM_* Channels (Authorized Pan / OAuth Views Only) ====================

  onPan('gm:claim-nonce', (event, candidateNonce) => {
    const frameUrl = getFrameUrl(event);
    event.returnValue = frameUrl
      ? viewManager.claimNonce(event.sender, candidateNonce, frameUrl)
      : false;
  });

  onPan('gm:snapshot', (event) => {
    if (!isAuthorizedPanEvent(event)) {
      event.returnValue = {};
      return;
    }
    event.returnValue = gmStore.getAll();
  });

  onPan('gm:set-value', (event, rawPayload) => {
    if (!isAuthorizedPanEvent(event) || !isPlainRecord(rawPayload)) return;
    if (typeof rawPayload.key !== 'string' || !rawPayload.key) return;
    gmStore.set(rawPayload.key, rawPayload.value);
    viewManager.broadcastGmChange({ key: rawPayload.key, value: rawPayload.value });
  });

  onPan('gm:delete-value', (event, rawPayload) => {
    if (!isAuthorizedPanEvent(event) || !isPlainRecord(rawPayload)) return;
    if (typeof rawPayload.key !== 'string' || !rawPayload.key) return;
    gmStore.delete(rawPayload.key);
    viewManager.broadcastGmChange({ key: rawPayload.key, deleted: true });
  });

  onPan('gm:set-clipboard', (event, text) => {
    if (!isAuthorizedPanEvent(event)) return;
    clipboard.writeText(typeof text === 'string' ? text : String(text ?? ''));
  });

  onPan('gm:open-tab', (event, rawPayload) => {
    if (!isAuthorizedPanEvent(event) || !isPlainRecord(rawPayload)) return;
    if (typeof rawPayload.url !== 'string' || !isHttpUrl(rawPayload.url)) return;
    viewManager.openInTab(rawPayload.url, { active: rawPayload.active !== false }, event.sender);
  });

  onPan('gm:close-self', (event) => {
    // Strictly only allow closing GM_openInTab sub-windows — NEVER main window or pan views
    if (!viewManager.isSubWindowSender(event.sender)) return;
    if (!isAuthorizedPanEvent(event)) return;
    viewManager.closeSubWindow(event.sender);
  });

  onPan('gm:register-menu', (event, rawPayload) => {
    if (!isAuthorizedPanEvent(event) || !isPlainRecord(rawPayload)) return;
    if (typeof rawPayload.id !== 'string' || typeof rawPayload.title !== 'string') return;
    viewManager.registerMenuCommand(event.sender, rawPayload.id, rawPayload.title);
  });

  onPan('gm:xhr-send', (event, rawPayload) => {
    if (!isAuthorizedPanEvent(event) || !isPlainRecord(rawPayload)) return;
    const payload = rawPayload as unknown as GmXhrRequestPayload;
    if (typeof payload.requestId !== 'string' || !payload.requestId) return;

    const sender = event.sender;
    const senderId = sender.id;
    const ownerId = String(senderId);
    const scopedRequestId = `${ownerId}:${payload.requestId}`;
    const trace = viewManager.resolvePanIdForSender(sender) === 'quark'
      ? parseTrace(rawPayload.linkTrace) : undefined;
    const started = performance.now();
    const token = Symbol('xhr');
    xhrOwners.set(scopedRequestId, { ownerId: senderId, token });

    gmXhrService.send(
      { ...payload, requestId: scopedRequestId },
      (xhrEvent) => {
        if (
          xhrEvent.type === 'load' ||
          xhrEvent.type === 'error' ||
          xhrEvent.type === 'timeout' ||
          xhrEvent.type === 'abort'
        ) {
          if (xhrOwners.get(scopedRequestId)?.token === token) {
            xhrOwners.delete(scopedRequestId);
            if (trace) {
              const elapsed = performance.now() - started;
              const outcome = linkResult(xhrEvent, elapsed, trace.phase, requestMode(payload));
              if (downloadManager.logLink) {
                downloadManager.logLink(trace, outcome);
              } else {
                downloadLog?.link(trace, outcome);
              }
            }
          }
        }
        if (!sender.isDestroyed()) {
          sender.send('gm:xhr-event', {
            ...xhrEvent,
            requestId: payload.requestId
          });
        }
      },
      ownerId
    );
  });

  onPan('gm:xhr-abort', (event, rawRequestId) => {
    if (!isAuthorizedPanEvent(event) || typeof rawRequestId !== 'string' || !rawRequestId) return;
    const senderId = event.sender.id;
    const scopedRequestId = `${senderId}:${rawRequestId}`;
    const owner = xhrOwners.get(scopedRequestId);
    if (owner && owner.ownerId === senderId) {
      // abort emits the terminal event synchronously, including its diagnostic record.
      if (!gmXhrService.abort(scopedRequestId)) xhrOwners.delete(scopedRequestId);
    }
  });

  onPan('gm:script-ready', (event) => {
    if (!isAuthorizedPanEvent(event)) return;
    viewManager.markScriptReady(event.sender);
  });

  onPan('gm:get-auto-intercept', (event) => {
    if (!isAuthorizedPanEvent(event)) {
      event.returnValue = false;
      return;
    }
    event.returnValue = configStore.get().autoInterceptScriptDownload;
  });

  handlePan('gm:enqueue-download', async (event, rawInput): Promise<DownloadTaskSnapshot> => {
    if (!isPlainRecord(rawInput) || typeof rawInput.url !== 'string' || !isHttpUrl(rawInput.url)) {
      throw new Error('Invalid gm:enqueue-download input');
    }
    const panId = isValidPanId(rawInput.panId)
      ? rawInput.panId
      : viewManager.resolvePanIdForSender(event.sender);
    const mirrorUrls = parseMirrorUrls(rawInput.mirrorUrls);
    const input: EnqueueDownloadInput = {
      url: rawInput.url,
      ...(mirrorUrls !== undefined ? { mirrorUrls } : {}),
      filename: typeof rawInput.filename === 'string' ? rawInput.filename : undefined,
      size:
        typeof rawInput.size === 'number' && Number.isFinite(rawInput.size)
          ? rawInput.size
          : undefined,
      headers: pickStringHeaders(rawInput.headers),
      panId
    };

    const sender = event.sender;
    const senderId = sender.id;
    const trace = panId === 'quark' ? parseTrace(rawInput.linkTrace) : undefined;
    const snap = await downloadManager.enqueue(input, 'script', trace?.operation);
    panTaskOwners.set(snap.id, { webContents: sender, senderId });

    sendToast({
      id: randomUUID(),
      level: 'success',
      text: `已加入下载队列：${snap.filename}`,
      actionLabel: '查看下载',
      actionRoute: 'downloads'
    });

    return snap;
  });

  handlePan('gm:cancel-download', (event, rawTaskId) => {
    if (typeof rawTaskId !== 'string' || !rawTaskId) return false;
    const owner = panTaskOwners.get(rawTaskId);
    if (!owner || owner.senderId !== event.sender.id) {
      return false;
    }
    panTaskOwners.delete(rawTaskId);
    return downloadManager.cancel(rawTaskId);
  });

  return {
    broadcastTelemetry(payload: DownloadTelemetryPayload): void {
      if (!mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('download:telemetry', payload);
      }

      if (panTaskOwners.size === 0) return;

      for (const task of payload.tasks) {
        const owner = panTaskOwners.get(task.id);
        if (!owner) continue;
        if (owner.webContents.isDestroyed()) {
          panTaskOwners.delete(task.id);
          continue;
        }
        owner.webContents.send('gm:download-progress', task);
        if (TERMINAL_DOWNLOAD_STATUSES.has(task.status)) {
          panTaskOwners.delete(task.id);
        }
      }
    },

    dispose(): void {
      for (const channel of registeredHandles) {
        ipcMain.removeHandler(channel);
      }
      for (const { channel, listener } of registeredListeners) {
        ipcMain.removeListener(channel, listener);
      }
      panTaskOwners.clear();
      xhrOwners.clear();
    }
  };
}
