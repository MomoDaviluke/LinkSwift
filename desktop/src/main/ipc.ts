import { linkResult, parseTrace, requestMode } from './pan/link-diagnostics';
import { randomUUID } from 'node:crypto';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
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
import { PANS, getPanByUrl, isHttpUrl } from '../shared/pans';
import { sanitizeDownloadSourceRef } from '../shared/pan-acceleration';
import type {
  AppConfig,
  AppConfigPatch,
  AppVersionInfo,
  BackupExportResult,
  BackupImportResult,
  CommandFormat,
  DownloadStatus,
  DownloadTaskSnapshot,
  DownloadTelemetryPayload,
  EnqueueDownloadInput,
  ExternalPushRequest,
  ExternalPushTarget,
  NativeDownloadBatchResult,
  NativeFileEntry,
  NativeFolderDownloadProgress,
  NativeFolderDownloadResult,
  NativeListDirOptions,
  PanBounds,
  PanId,
  PanNavAction,
  ResourceLedgerUpsertInput,
  ToastMessage,
  UpdateCheckResult,
  UpdateTaskUrlInput,
  WebDavMountInput,
  WindowControlAction
} from '../shared/types';
import {
  redactSensitiveHeaders,
  scrubUrlSecrets,
  stripSensitiveQueryParams,
  type ClipboardWatcher
} from './clipboard-watcher';
import type { DownloadLog } from './download/download-log';
import type { IDownloadEngine } from './download/engine-interface';
import type { AuthWindowManager } from './drivers/auth-window';
import {
  FolderDownloadAbortedError,
  planFolderDownload,
  resolveFolderSubdirPath,
  sanitizeFolderSegment,
  type FolderPlanFile
} from './drivers/folder-download';
import type { DriverRegistry } from './drivers/registry';
import { DriverError } from './drivers/types';
import { testWebDavConnection, type WebDavFetch } from './drivers/webdav-driver';
import type { ExternalPusher } from './external';
import { mergeCookieHeaders, type GmXhrRequestPayload, type GmXhrService } from './pan/gm-xhr';
import { resolveLanzouDirectLink, resolveLanzouShare } from './pan/lanzou-resolver';
import type { LinkRefreshEvent } from './pan/link-refresh';
import { PanTaskEventRouter, shouldReleasePanTaskOwner } from './pan/pan-task-events';
import { sanitizeExtractCode } from './pan/share-autofill';
import type { PanViewManager } from './pan/view-manager';
import { validateLocalPath, validatePanShareUrl } from './security-guards';
import { resolveEffectiveSpeedLimitBps, type ConfigStore } from './store/config-store';
import type { GMStore } from './store/gm-store';
import {
  MAX_BACKUP_FILE_BYTES,
  PortableBackupError,
  buildPortableBackup,
  mergeImportedConfig,
  parsePortableBackup,
  planWebDavImport,
  toLedgerUpsertInputs
} from './store/portable-backup';
import type { ResourceLedgerStore } from './store/resource-ledger';
import { normalizeWebDavBaseUrl, type WebDavMountStore } from './store/webdav-store';
import { sanitizeUpdateUrl, UpdateChecker } from './update-checker';

export interface RegisterIpcDeps {
  mainWindow: BrowserWindow;
  configStore: ConfigStore;
  gmStore: GMStore;
  resourceLedgerStore: ResourceLedgerStore;
  clipboardWatcher: ClipboardWatcher;
  downloadManager: IDownloadEngine;
  downloadLog?: DownloadLog;
  externalPusher: ExternalPusher;
  viewManager: PanViewManager;
  gmXhrService: GmXhrService;
  driverRegistry: DriverRegistry;
  webdavMountStore: WebDavMountStore;
  authWindowManager: AuthWindowManager;
  updateChecker?: UpdateChecker;
  onWebDavMountsChanged?: () => void;
  webDavFetch?: WebDavFetch;
  sendToast: (toast: ToastMessage) => void;
  onConfigUpdated?: (next: AppConfig) => void;
}

export interface IpcBridgeHandle {
  broadcastTelemetry(payload: DownloadTelemetryPayload): void;
  notifyLinkRefresh(event: LinkRefreshEvent): void;
  notifyConfigChanged(config: AppConfig): void;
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
const VALID_LEDGER_STATUSES = new Set<DownloadStatus | 'saved'>([
  'queued',
  'probing',
  'downloading',
  'paused',
  'merging',
  'completed',
  'error',
  'expired',
  'canceled',
  'saved'
]);
const MAX_MIRROR_URLS = 16;
export function redactSnapshotForIpc(snapshot: DownloadTaskSnapshot): DownloadTaskSnapshot {
  const { headers, changed: headersChanged } = redactSensitiveHeaders(snapshot.headers);
  const scrubbedUrl = scrubUrlSecrets(snapshot.url);
  const urlChanged = scrubbedUrl !== snapshot.url;
  const scrubbedFinalUrl =
    snapshot.finalUrl !== undefined ? scrubUrlSecrets(snapshot.finalUrl) : undefined;
  const finalUrlChanged = scrubbedFinalUrl !== snapshot.finalUrl;
  let mirrorUrlsChanged = false;
  const scrubbedMirrorUrls = snapshot.mirrorUrls?.map((mirrorUrl) => {
    const scrubbed = scrubUrlSecrets(mirrorUrl);
    if (scrubbed !== mirrorUrl) mirrorUrlsChanged = true;
    return scrubbed;
  });

  if (!headersChanged && !urlChanged && !finalUrlChanged && !mirrorUrlsChanged) {
    return snapshot;
  }
  return {
    ...snapshot,
    ...(urlChanged ? { url: scrubbedUrl } : {}),
    ...(finalUrlChanged ? { finalUrl: scrubbedFinalUrl } : {}),
    ...(mirrorUrlsChanged ? { mirrorUrls: scrubbedMirrorUrls } : {}),
    ...(headersChanged ? { headers } : {})
  };
}

export function redactTelemetryForIpc(
  payload: DownloadTelemetryPayload
): DownloadTelemetryPayload {
  return {
    ...payload,
    tasks: payload.tasks.map(redactSnapshotForIpc)
  };
}
const MAX_DRIVER_ID_LENGTH = 128;
const MAX_MOUNT_ID_LENGTH = 64;
const MAX_LIST_PATH_LENGTH = 1024;
const MAX_DIR_ID_LENGTH = 128;
const MAX_CURSOR_LENGTH = 512;
const MAX_QUERY_LENGTH = 256;
const MAX_SHARE_URL_LENGTH = 2048;
const MAX_SHARE_PASSWORD_LENGTH = 32;
const MAX_DOWNLOAD_ENTRIES = 100;
const MAX_ENTRY_FIELD_LENGTH = 2048;
const MAX_MIME_TYPE_LENGTH = 256;
const MAX_FOLDER_JOB_ID_LENGTH = 128;
const FOLDER_JOB_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_ACTIVE_FOLDER_JOBS = 8;
const FOLDER_DOWNLOAD_LINK_CONCURRENCY = 4;
const VALID_ORDER_BY = new Set<'name' | 'time' | 'size'>(['name', 'time', 'size']);
const VALID_ORDER_DIR = new Set<'asc' | 'desc'>(['asc', 'desc']);

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

function validateDriverId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('无效的驱动标识');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_DRIVER_ID_LENGTH || CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error('无效的驱动标识');
  }
  return trimmed;
}

function validateMountId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('无效的挂载标识');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_MOUNT_ID_LENGTH || CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error('无效的挂载标识');
  }
  return trimmed;
}

function sanitizeSafeDriverErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof DriverError && err.message.trim()) {
    return err.message;
  }
  return fallback;
}

function sanitizeListDirOptions(raw: unknown): NativeListDirOptions {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (!isPlainRecord(raw)) {
    throw new Error('目录查询参数无效');
  }
  const options: NativeListDirOptions = {};
  if (raw.path !== undefined) {
    if (
      typeof raw.path !== 'string' ||
      raw.path.length > MAX_LIST_PATH_LENGTH ||
      CONTROL_CHARS_RE.test(raw.path)
    ) {
      throw new Error('目录路径参数无效');
    }
    options.path = raw.path;
  }
  if (raw.dirId !== undefined) {
    if (
      typeof raw.dirId !== 'string' ||
      raw.dirId.length > MAX_DIR_ID_LENGTH ||
      CONTROL_CHARS_RE.test(raw.dirId)
    ) {
      throw new Error('目录标识参数无效');
    }
    options.dirId = raw.dirId;
  }
  if (raw.page !== undefined) {
    if (typeof raw.page !== 'number' || !Number.isFinite(raw.page) || raw.page < 1) {
      throw new Error('页码参数无效');
    }
    options.page = Math.floor(raw.page);
  }
  if (raw.cursor !== undefined) {
    if (
      typeof raw.cursor !== 'string' ||
      raw.cursor.length > MAX_CURSOR_LENGTH ||
      CONTROL_CHARS_RE.test(raw.cursor)
    ) {
      throw new Error('分页游标参数无效');
    }
    const trimmedCursor = raw.cursor.trim();
    if (trimmedCursor) {
      options.cursor = trimmedCursor;
    }
  }
  if (raw.pageSize !== undefined) {
    if (typeof raw.pageSize !== 'number' || !Number.isFinite(raw.pageSize) || raw.pageSize < 1) {
      throw new Error('分页大小参数无效');
    }
    options.pageSize = Math.min(200, Math.max(1, Math.floor(raw.pageSize)));
  }
  if (raw.orderBy !== undefined) {
    if (
      typeof raw.orderBy !== 'string' ||
      !VALID_ORDER_BY.has(raw.orderBy as 'name' | 'time' | 'size')
    ) {
      throw new Error('排序字段参数无效');
    }
    options.orderBy = raw.orderBy as 'name' | 'time' | 'size';
  }
  if (raw.orderDir !== undefined) {
    if (typeof raw.orderDir !== 'string' || !VALID_ORDER_DIR.has(raw.orderDir as 'asc' | 'desc')) {
      throw new Error('排序方向参数无效');
    }
    options.orderDir = raw.orderDir as 'asc' | 'desc';
  }
  if (raw.query !== undefined) {
    if (
      typeof raw.query !== 'string' ||
      raw.query.length > MAX_QUERY_LENGTH ||
      CONTROL_CHARS_RE.test(raw.query)
    ) {
      throw new Error('搜索关键词参数无效');
    }
    options.query = raw.query.trim();
  }
  return options;
}

function validateNativeFileEntry(raw: unknown, expectedDriverId: string): NativeFileEntry {
  if (!isPlainRecord(raw)) {
    throw new Error('文件条目格式无效');
  }
  if (
    typeof raw.id !== 'string' ||
    !raw.id.trim() ||
    raw.id.length > MAX_ENTRY_FIELD_LENGTH ||
    CONTROL_CHARS_RE.test(raw.id)
  ) {
    throw new Error('文件标识无效');
  }
  if (
    typeof raw.name !== 'string' ||
    !raw.name.trim() ||
    raw.name.length > MAX_ENTRY_FIELD_LENGTH ||
    CONTROL_CHARS_RE.test(raw.name)
  ) {
    throw new Error('文件名无效');
  }
  if (
    typeof raw.path !== 'string' ||
    !raw.path.trim() ||
    raw.path.length > MAX_ENTRY_FIELD_LENGTH ||
    CONTROL_CHARS_RE.test(raw.path)
  ) {
    throw new Error('文件路径无效');
  }
  if (typeof raw.isDir !== 'boolean') {
    throw new Error('文件类型标识无效');
  }
  if (raw.driverId !== undefined && raw.driverId !== expectedDriverId) {
    throw new Error('文件条目与当前驱动不匹配');
  }
  const sizeBytes =
    typeof raw.sizeBytes === 'number' && Number.isFinite(raw.sizeBytes) && raw.sizeBytes >= 0
      ? Math.floor(raw.sizeBytes)
      : 0;
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt >= 0
      ? Math.floor(raw.updatedAt)
      : 0;

  const entry: NativeFileEntry = {
    id: raw.id.trim(),
    name: raw.name.trim(),
    path: raw.path.trim(),
    isDir: raw.isDir,
    sizeBytes,
    updatedAt,
    driverId: expectedDriverId
  };

  if (
    typeof raw.mimeType === 'string' &&
    raw.mimeType.length <= MAX_MIME_TYPE_LENGTH &&
    !CONTROL_CHARS_RE.test(raw.mimeType)
  ) {
    entry.mimeType = raw.mimeType;
  }
  if (
    typeof raw.parentId === 'string' &&
    raw.parentId.length <= MAX_DIR_ID_LENGTH &&
    !CONTROL_CHARS_RE.test(raw.parentId)
  ) {
    entry.parentId = raw.parentId;
  }
  if (isValidPanId(raw.panId)) {
    entry.panId = raw.panId;
  }

  return entry;
}

function sanitizeWebDavMountInput(raw: unknown): WebDavMountInput {
  if (!isPlainRecord(raw)) {
    throw new Error('WebDAV 挂载配置格式无效');
  }
  const input: WebDavMountInput = {
    name: typeof raw.name === 'string' ? raw.name : '',
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : ''
  };
  if (raw.id !== undefined) {
    input.id = typeof raw.id === 'string' ? raw.id : '';
  }
  if (raw.username !== undefined) {
    input.username = typeof raw.username === 'string' ? raw.username : '';
  }
  if (raw.password !== undefined) {
    input.password = typeof raw.password === 'string' ? raw.password : '';
  }
  if (raw.keepExistingPassword !== undefined) {
    input.keepExistingPassword = raw.keepExistingPassword === true;
  }
  if (raw.rootPath !== undefined) {
    input.rootPath = typeof raw.rootPath === 'string' ? raw.rootPath : '';
  }
  if (raw.accentColor !== undefined) {
    input.accentColor = typeof raw.accentColor === 'string' ? raw.accentColor : '';
  }
  return input;
}

interface SanitizedFolderDownloadOptions {
  saveDir?: string;
  jobId?: string;
  maxDepth?: number;
  maxFiles?: number;
  maxPagesPerDir?: number;
}

function sanitizeFolderDownloadOptions(raw: unknown): SanitizedFolderDownloadOptions {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (!isPlainRecord(raw)) {
    throw new Error('文件夹下载参数无效');
  }
  const options: SanitizedFolderDownloadOptions = {};
  if (raw.saveDir !== undefined && raw.saveDir !== null && raw.saveDir !== '') {
    if (typeof raw.saveDir !== 'string') {
      throw new Error('保存目录参数无效');
    }
    const validated = validateLocalPath(raw.saveDir);
    if (!validated) {
      throw new Error('保存目录无效，请选择本机绝对路径');
    }
    options.saveDir = validated;
  }
  if (raw.jobId !== undefined) {
    if (
      typeof raw.jobId !== 'string' ||
      raw.jobId.trim().length > MAX_FOLDER_JOB_ID_LENGTH ||
      !FOLDER_JOB_ID_RE.test(raw.jobId.trim())
    ) {
      throw new Error('文件夹下载任务标识无效');
    }
    options.jobId = raw.jobId.trim();
  }
  const limitKeys = ['maxDepth', 'maxFiles', 'maxPagesPerDir'] as const;
  for (const key of limitKeys) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10000) {
      throw new Error('文件夹展开限制参数无效');
    }
    options[key] = Math.floor(value);
  }
  return options;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.min(Math.max(1, Math.floor(limit)), items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: workerCount }, async () => {
    for (;;) {
      if (signal?.aborted) return;
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) return;
      await worker(items[current], current);
      if (signal?.aborted) return;
    }
  });
  await Promise.all(runners);
}

function sanitizeSafeMirrorUrls(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const seen = new Set<string>();
  const filtered: string[] = [];
  for (const candidate of raw) {
    const validMirror = validateSafeHttpUrl(candidate);
    if (!validMirror || seen.has(validMirror)) continue;
    seen.add(validMirror);
    if (filtered.length < MAX_MIRROR_URLS) {
      filtered.push(validMirror);
    }
  }
  return filtered.length > 0 ? filtered : undefined;
}

function validateSafeHttpUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  return parsed.toString();
}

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
    resourceLedgerStore,
    clipboardWatcher,
    downloadManager,
    downloadLog,
    externalPusher,
    viewManager,
    gmXhrService,
    driverRegistry,
    webdavMountStore,
    authWindowManager,
    onWebDavMountsChanged,
    webDavFetch,
    sendToast,
    onConfigUpdated
  } = deps;

  // Track which pan WebContents enqueued which taskId so progress & cancel stay strictly scoped.
  const panTasks = new PanTaskEventRouter<PanTaskOwner>();
  // Track which WebContents owns each active XHR requestId with an invocation-unique token.
  const xhrOwners = new Map<string, XhrOwnerRecord>();
  // Track in-flight native folder expansions/enqueues so the renderer can cancel them.
  const activeFolderJobs = new Map<string, AbortController>();
  let fallbackUpdateChecker: UpdateChecker | null = null;
  let deferredTelemetrySync = false;

  const isMainWindowSuspended = (): boolean => {
    if (mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
      return false;
    }
    if (mainWindow.webContents.isOffscreen()) {
      return false;
    }
    return mainWindow.isMinimized() || !mainWindow.isVisible();
  };

  const syncWindowTelemetry = (): void => {
    if (!deferredTelemetrySync || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
      return;
    }
    if (isMainWindowSuspended()) {
      return;
    }
    deferredTelemetrySync = false;
    const tasks = downloadManager.list();
    let totalSpeedBps = 0;
    let activeCount = 0;
    for (const task of tasks) {
      if (
        task.status === 'queued' ||
        task.status === 'probing' ||
        task.status === 'downloading' ||
        task.status === 'merging'
      ) {
        activeCount += 1;
        totalSpeedBps += task.speedBps || 0;
      }
    }
    mainWindow.webContents.send(
      'download:telemetry',
      redactTelemetryForIpc({
        tasks,
        totalSpeedBps,
        activeCount,
        timestamp: Date.now()
      })
    );
  };

  mainWindow.on('show', syncWindowTelemetry);
  mainWindow.on('restore', syncWindowTelemetry);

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

  function scopeGmSnapshotForSender(
    sender: WebContents,
    snapshot: Record<string, unknown>
  ): Record<string, unknown> {
    const senderPanId = viewManager.resolvePanIdForSender(sender);
    if (senderPanId === 'baidu' || !('baidu_access_token' in snapshot)) {
      return snapshot;
    }
    const copy = { ...snapshot };
    delete copy.baidu_access_token;
    return copy;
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
      speedLimitBps: resolveEffectiveSpeedLimitBps(updated),
      adaptiveConcurrency: updated.adaptiveConcurrency,
      archiveByPan: updated.archiveByPan
    });
    viewManager.setIdleTimeoutMinutes(updated.viewIdleTimeoutMinutes);
    clipboardWatcher.setEnabled(updated.clipboardWatch);
    onConfigUpdated?.(updated);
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
    const safeUrl = validateSafeHttpUrl(rawUrl);
    if (!safeUrl) {
      return false;
    }
    await shell.openExternal(safeUrl);
    return true;
  });

  handleMain('app:copy-text', (_event, text) => {
    const value = typeof text === 'string' ? text : String(text ?? '');
    clipboardWatcher.ignoreText(value);
    clipboard.writeText(value);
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

  handleMain('update:check', async (_event, rawForceRefresh): Promise<UpdateCheckResult> => {
    const forceRefresh = rawForceRefresh === true;
    try {
      const checker =
        deps.updateChecker ??
        (fallbackUpdateChecker ??= new UpdateChecker({ currentVersion: app.getVersion() }));
      return await checker.check({ forceRefresh });
    } catch {
      return {
        status: 'error',
        currentVersion: app.getVersion(),
        checkedAt: Date.now(),
        fromCache: false,
        message: '检查更新失败，请稍后重试'
      };
    }
  });

  handleMain('update:open-release', async (_event, rawUrl) => {
    const safeUrl = sanitizeUpdateUrl(rawUrl);
    if (!safeUrl) {
      return false;
    }
    await shell.openExternal(safeUrl);
    return true;
  });

  handleMain('app:export-backup', async (): Promise<BackupExportResult> => {
    const today = new Date().toISOString().slice(0, 10);
    const saveResult = await dialog.showSaveDialog(mainWindow, {
      title: '导出 LinkSwift 无密配置与台账备份',
      defaultPath: `linkswift-backup-${today}.json`,
      filters: [{ name: 'JSON 备份文件', extensions: ['json'] }]
    });
    if (saveResult.canceled || !saveResult.filePath) {
      return { canceled: true };
    }

    try {
      const payload = buildPortableBackup({
        appVersion: app.getVersion(),
        config: configStore.get(),
        webdavMounts: webdavMountStore.listPublic(),
        ledgerItems: resourceLedgerStore.list()
      });
      await writeFile(saveResult.filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      return {
        canceled: false,
        filePath: saveResult.filePath,
        counts: {
          webdavMounts: payload.webdavMounts.length,
          ledgerItems: payload.ledger.length
        }
      };
    } catch {
      return {
        canceled: false,
        error: '写入备份文件失败，请检查目标目录写入权限'
      };
    }
  });

  handleMain('app:import-backup', async (): Promise<BackupImportResult> => {
    const openResult = await dialog.showOpenDialog(mainWindow, {
      title: '导入 LinkSwift 无密配置与台账备份',
      properties: ['openFile'],
      filters: [{ name: 'JSON 备份文件', extensions: ['json'] }]
    });
    if (openResult.canceled || openResult.filePaths.length === 0) {
      return { canceled: true };
    }

    const filePath = openResult.filePaths[0];
    try {
      let rawText = '';
      const fh = await open(filePath, 'r');
      try {
        const fileStat = await fh.stat();
        if (!fileStat.isFile() || fileStat.size > MAX_BACKUP_FILE_BYTES) {
          return {
            canceled: false,
            error: '备份文件无效或体积超过 4 MiB 上限'
          };
        }

        const chunks: Buffer[] = [];
        let totalRead = 0;
        const readChunk = Buffer.allocUnsafe(64 * 1024);
        while (true) {
          const { bytesRead } = await fh.read(readChunk, 0, readChunk.length, null);
          if (bytesRead === 0) break;
          totalRead += bytesRead;
          if (totalRead > MAX_BACKUP_FILE_BYTES) {
            return {
              canceled: false,
              error: '备份文件体积超过 4 MiB 上限'
            };
          }
          chunks.push(Buffer.from(readChunk.subarray(0, bytesRead)));
        }
        rawText = Buffer.concat(chunks, totalRead).toString('utf8');
      } finally {
        await fh.close().catch(() => undefined);
      }

      const backup = parsePortableBackup(rawText);

      const configPatch = mergeImportedConfig(configStore.get(), backup.config, {
        dirExists: (targetPath) => {
          const valid = validateLocalPath(targetPath);
          if (!valid) return false;
          try {
            return statSync(valid).isDirectory();
          } catch {
            return false;
          }
        }
      });
      const updatedConfig = await configStore.update(configPatch);
      nativeTheme.themeSource = updatedConfig.theme;
      downloadManager.updateSettings({
        defaultDownloadDir: updatedConfig.downloadDir,
        defaultThreads: updatedConfig.defaultThreads,
        maxConcurrentTasks: updatedConfig.maxConcurrentTasks,
        speedLimitBps: resolveEffectiveSpeedLimitBps(updatedConfig),
        adaptiveConcurrency: updatedConfig.adaptiveConcurrency,
        archiveByPan: updatedConfig.archiveByPan
      });
      viewManager.setIdleTimeoutMinutes(updatedConfig.viewIdleTimeoutMinutes);
      clipboardWatcher.setEnabled(updatedConfig.clipboardWatch);
      onConfigUpdated?.(updatedConfig);
      if (!mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('app:config-changed', updatedConfig);
      }

      const webdavPlan = planWebDavImport(webdavMountStore.listPublic(), backup.webdavMounts);
      let webdavUpdated = 0;
      let webdavAdded = 0;
      let webdavSkipped = webdavPlan.skipped;

      for (const updateInput of webdavPlan.updates) {
        try {
          await webdavMountStore.upsert(updateInput);
          webdavUpdated++;
        } catch {
          webdavSkipped++;
        }
      }
      for (const addInput of webdavPlan.additions) {
        try {
          await webdavMountStore.upsert(addInput);
          webdavAdded++;
        } catch {
          webdavSkipped++;
        }
      }
      if (webdavUpdated > 0 || webdavAdded > 0) {
        onWebDavMountsChanged?.();
      }

      const ledgerInputs = toLedgerUpsertInputs(backup.ledger);
      let ledgerImported = 0;
      for (let i = ledgerInputs.length - 1; i >= 0; i--) {
        try {
          await resourceLedgerStore.upsert(ledgerInputs[i]);
          ledgerImported++;
        } catch {
          // Skip invalid ledger URLs cleanly
        }
      }

      return {
        canceled: false,
        imported: {
          configUpdated: true,
          webdavAdded,
          webdavUpdated,
          webdavSkipped,
          ledgerImported
        }
      };
    } catch (err) {
      return {
        canceled: false,
        error:
          err instanceof PortableBackupError
            ? err.message
            : '读取或导入备份文件失败，请检查文件权限与格式'
      };
    }
  });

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
    const safeUrl = validateSafeHttpUrl(rawUrl);
    if (!safeUrl) {
      throw new Error('Only http:// and https:// URLs without credentials or control characters are allowed');
    }
    return viewManager.navigate(rawPanId, safeUrl);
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

  handleMain('pan:open-share', async (_event, rawPanId, rawUrl, rawExtractCode) => {
    if (!isValidPanId(rawPanId)) {
      throw new Error(`Invalid panId: ${String(rawPanId)}`);
    }
    const validUrl = validatePanShareUrl(rawPanId, rawUrl);
    if (!validUrl) {
      throw new Error(`Only valid ${rawPanId} http(s) share URLs without credentials are allowed`);
    }
    const extractCode = sanitizeExtractCode(
      typeof rawExtractCode === 'string' ? rawExtractCode : undefined
    ) ?? undefined;
    const state = await viewManager.openShare(rawPanId, validUrl, extractCode);
    const safeUrl = stripSensitiveQueryParams(validUrl);
    if (safeUrl) {
      void resourceLedgerStore
        .upsert({
          url: safeUrl,
          panId: rawPanId,
          ...(extractCode ? { extractCode } : {}),
          status: 'saved'
        })
        .catch(() => undefined);
    }
    return state;
  });

  handleMain('pan:hibernate-idle', () => viewManager.hibernateAll({ keepActive: true }));

  handleMain('pan:get-runtime-stats', () => viewManager.getRuntimeStats());

  handleMain('pan:resolve-lanzou', (_event, rawUrl, rawPassword) => {
    if (typeof rawUrl !== 'string' || !isHttpUrl(rawUrl) || getPanByUrl(rawUrl)?.id !== 'lanzou') {
      throw new Error('Only valid Lanzou Cloud share URLs are allowed');
    }
    const password = typeof rawPassword === 'string' ? rawPassword : undefined;
    return resolveLanzouShare(rawUrl, password);
  });

  handleMain('pan:resolve-lanzou-file', (_event, rawUrl, rawPassword) => {
    if (typeof rawUrl !== 'string' || !isHttpUrl(rawUrl) || getPanByUrl(rawUrl)?.id !== 'lanzou') {
      throw new Error('Only valid Lanzou Cloud share URLs are allowed');
    }
    const password = typeof rawPassword === 'string' ? rawPassword : undefined;
    return resolveLanzouDirectLink(rawUrl, password);
  });

  // ==================== Native Driver Channels (Main Shell Only) ====================

  handleMain('driver:list', () => driverRegistry.listSummaries());

  handleMain('driver:auth-status', async (_event, rawDriverId) => {
    const driverId = validateDriverId(rawDriverId);
    const driver = driverRegistry.get(driverId);
    if (!driver) {
      if (isValidPanId(driverId)) {
        return { authenticated: false, mode: 'compat-web' as const };
      }
      throw new Error('未找到对应的网盘驱动');
    }
    try {
      return await driver.getAuthStatus();
    } catch (err) {
      throw new Error(sanitizeSafeDriverErrorMessage(err, '获取登录状态失败'));
    }
  });

  handleMain('driver:authenticate', async (_event, rawPanId, rawForce) => {
    if (!isValidPanId(rawPanId)) {
      throw new Error('无效的网盘标识');
    }
    const driver = driverRegistry.get(rawPanId);
    if (!driver || driver.capabilities.authKind === 'none') {
      throw new Error('当前网盘暂不支持原生授权登录');
    }
    const force = rawForce === true;
    try {
      if (force && driver.logout) {
        await driver.logout().catch(() => false);
      }
      return await authWindowManager.authenticate(rawPanId, { force });
    } catch (err) {
      throw new Error(sanitizeSafeDriverErrorMessage(err, '打开登录授权窗口失败'));
    }
  });

  handleMain('driver:logout', async (_event, rawDriverId) => {
    const driverId = validateDriverId(rawDriverId);
    const driver = driverRegistry.get(driverId);
    if (!driver?.logout) {
      return false;
    }
    try {
      return Boolean(await driver.logout());
    } catch (err) {
      throw new Error(sanitizeSafeDriverErrorMessage(err, '退出登录失败'));
    }
  });

  handleMain('driver:list-dir', async (_event, rawDriverId, rawOptions) => {
    const driverId = validateDriverId(rawDriverId);
    const options = sanitizeListDirOptions(rawOptions);
    const driver = driverRegistry.get(driverId);
    if (!driver) {
      throw new Error('未找到对应的网盘驱动');
    }
    try {
      return await driver.listDir(options);
    } catch (err) {
      throw new Error(sanitizeSafeDriverErrorMessage(err, '读取目录失败，请稍后重试'));
    }
  });

  handleMain('driver:resolve-share', async (_event, rawDriverId, rawUrl, rawPassword) => {
    const driverId = validateDriverId(rawDriverId);
    if (typeof rawUrl !== 'string' || rawUrl.trim().length > MAX_SHARE_URL_LENGTH) {
      throw new Error('分享链接无效');
    }
    const safeUrl = validateSafeHttpUrl(rawUrl);
    if (!safeUrl) {
      throw new Error('分享链接无效');
    }
    let password: string | undefined;
    if (rawPassword !== undefined && rawPassword !== null) {
      if (
        typeof rawPassword !== 'string' ||
        rawPassword.length > MAX_SHARE_PASSWORD_LENGTH ||
        CONTROL_CHARS_RE.test(rawPassword)
      ) {
        throw new Error('提取密码格式无效');
      }
      password = rawPassword;
    }
    const driver = driverRegistry.get(driverId);
    if (!driver?.resolveShare) {
      throw new Error('当前驱动不支持分享链接解析');
    }
    try {
      return await driver.resolveShare(safeUrl, password);
    } catch (err) {
      throw new Error(sanitizeSafeDriverErrorMessage(err, '分享链接解析失败，请稍后重试'));
    }
  });

  handleMain(
    'driver:download-entries',
    async (_event, rawDriverId, rawEntries): Promise<NativeDownloadBatchResult> => {
      const driverId = validateDriverId(rawDriverId);
      const driver = driverRegistry.get(driverId);
      if (!driver) {
        throw new Error('未找到对应的网盘驱动');
      }
      if (
        !Array.isArray(rawEntries) ||
        rawEntries.length < 1 ||
        rawEntries.length > MAX_DOWNLOAD_ENTRIES
      ) {
        throw new Error(`请选择 1 到 ${MAX_DOWNLOAD_ENTRIES} 个文件`);
      }

      const entries = rawEntries.map((item) => validateNativeFileEntry(item, driverId));
      let enqueued = 0;
      const failed: Array<{ name: string; error: string }> = [];

      for (const entry of entries) {
        if (entry.isDir) continue;
        try {
          const link = await driver.getDownloadLink(entry);
          const safeUrl = validateSafeHttpUrl(link.url);
          if (!safeUrl) {
            failed.push({ name: entry.name, error: '下载直链安全校验未通过' });
            continue;
          }
          const resolvedPanId = link.panId ?? driver.panId;
          const sanitizedSourceRef = sanitizeDownloadSourceRef(link.sourceRef, resolvedPanId);
          const safeHeaders = pickStringHeaders(link.headers);
          let safeMirrorUrls: string[] | undefined;
          if (Array.isArray(link.mirrorUrls) && link.mirrorUrls.length > 0) {
            const seen = new Set<string>();
            const filtered: string[] = [];
            for (const candidate of link.mirrorUrls) {
              const validMirror = validateSafeHttpUrl(candidate);
              if (!validMirror || seen.has(validMirror)) continue;
              seen.add(validMirror);
              if (filtered.length < MAX_MIRROR_URLS) {
                filtered.push(validMirror);
              }
            }
            if (filtered.length > 0) {
              safeMirrorUrls = filtered;
            }
          }
          await downloadManager.enqueue({
            url: safeUrl,
            filename: link.filename || entry.name,
            ...(typeof link.sizeBytes === 'number' &&
            Number.isFinite(link.sizeBytes) &&
            link.sizeBytes > 0
              ? { size: link.sizeBytes }
              : {}),
            ...(safeHeaders && Object.keys(safeHeaders).length > 0
              ? { headers: safeHeaders }
              : {}),
            ...(safeMirrorUrls ? { mirrorUrls: safeMirrorUrls } : {}),
            ...(resolvedPanId ? { panId: resolvedPanId } : {}),
            ...(sanitizedSourceRef ? { sourceRef: sanitizedSourceRef } : {})
          });
          enqueued += 1;
        } catch (err) {
          failed.push({
            name: entry.name,
            error: sanitizeSafeDriverErrorMessage(err, '获取下载链接失败')
          });
        }
      }

      return { enqueued, failed };
    }
  );

  handleMain(
    'driver:download-folder',
    async (_event, rawDriverId, rawEntry, rawOptions): Promise<NativeFolderDownloadResult> => {
      const driverId = validateDriverId(rawDriverId);
      const driver = driverRegistry.get(driverId);
      if (!driver) {
        throw new Error('未找到对应的网盘驱动');
      }
      if (!driver.capabilities.browse) {
        throw new Error('当前驱动不支持原生文件夹递归下载');
      }
      const rootEntry = validateNativeFileEntry(rawEntry, driverId);
      if (!rootEntry.isDir) {
        throw new Error('请选择一个文件夹进行下载');
      }
      const options = sanitizeFolderDownloadOptions(rawOptions);
      const jobId = options.jobId ?? randomUUID();
      if (activeFolderJobs.has(jobId)) {
        throw new Error('该文件夹下载任务正在展开中，请稍候');
      }
      if (activeFolderJobs.size >= MAX_ACTIVE_FOLDER_JOBS) {
        throw new Error('同时进行的文件夹展开任务过多，请稍后再试');
      }

      const controller = new AbortController();
      activeFolderJobs.set(jobId, controller);

      const rootName = sanitizeFolderSegment(rootEntry.name, 'folder');
      const baseSaveDir = options.saveDir ?? join(configStore.get().downloadDir, rootName);
      const emitProgress = (payload: NativeFolderDownloadProgress): void => {
        if (controller.signal.aborted) return;
        if (!mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
          mainWindow.webContents.send('driver:folder-download-progress', payload);
        }
      };

      const baseResult: NativeFolderDownloadResult = {
        jobId,
        rootName: rootEntry.name,
        saveDir: baseSaveDir,
        totalFiles: 0,
        totalBytes: 0,
        dirsVisited: 0,
        emptyDirs: 0,
        skippedDirs: 0,
        skippedByCycle: 0,
        skippedByDepth: 0,
        skippedByFileLimit: 0,
        truncated: false,
        truncationReasons: [],
        warnings: [],
        enqueued: 0,
        failed: [],
        canceled: false
      };

      try {
        let plan;
        try {
          plan = await planFolderDownload(driver, rootEntry, {
            ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
            ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
            ...(options.maxPagesPerDir !== undefined
              ? { maxPagesPerDir: options.maxPagesPerDir }
              : {}),
            signal: controller.signal,
            onProgress: (progress) => {
              emitProgress({
                jobId,
                phase: 'expanding',
                visitedDirs: progress.visitedDirs,
                filesFound: progress.filesFound,
                enqueued: 0,
                totalFiles: progress.totalFiles
              });
            }
          });
        } catch (err) {
          if (err instanceof FolderDownloadAbortedError || controller.signal.aborted) {
            return { ...baseResult, canceled: true };
          }
          throw new Error(sanitizeSafeDriverErrorMessage(err, '展开文件夹失败，请稍后重试'));
        }

        const summary = {
          totalFiles: plan.files.length,
          totalBytes: plan.totalBytes,
          dirsVisited: plan.dirsVisited,
          emptyDirs: plan.emptyDirs,
          skippedDirs: plan.skippedDirs,
          skippedByCycle: plan.skippedByCycle,
          skippedByDepth: plan.skippedByDepth,
          skippedByFileLimit: plan.skippedByFileLimit,
          truncated: plan.truncated,
          truncationReasons: plan.truncationReasons,
          warnings: plan.warnings
        };

        if (plan.files.length === 0) {
          return { ...baseResult, ...summary };
        }

        const failed: Array<{ name: string; error: string }> = [];
        let enqueued = 0;
        const createdDirs = new Set<string>();

        const ensureSubdir = async (relativeSubdir: string): Promise<string> => {
          const target = resolveFolderSubdirPath(baseSaveDir, relativeSubdir);
          if (!createdDirs.has(target)) {
            await mkdir(target, { recursive: true });
            createdDirs.add(target);
          }
          return target;
        };

        const processFile = async (file: FolderPlanFile): Promise<void> => {
          if (controller.signal.aborted) return;
          try {
            const link = await driver.getDownloadLink(file.entry);
            if (controller.signal.aborted) return;
            const safeUrl = validateSafeHttpUrl(link.url);
            if (!safeUrl) {
              failed.push({ name: file.relativePath, error: '下载直链安全校验未通过' });
              return;
            }
            const resolvedPanId = link.panId ?? driver.panId ?? file.entry.panId;
            const fallbackSourceRef = resolvedPanId
              ? { panId: resolvedPanId, fileId: file.entry.id, scope: 'drive' as const }
              : undefined;
            // Keep driverId/fileId source metadata on every task so 403/410 link
            // renewal providers can re-resolve the direct link without user input.
            const sanitizedSourceRef =
              sanitizeDownloadSourceRef(link.sourceRef, resolvedPanId) ??
              sanitizeDownloadSourceRef(fallbackSourceRef, resolvedPanId);
            const safeHeaders = pickStringHeaders(link.headers);
            const safeMirrorUrls = sanitizeSafeMirrorUrls(link.mirrorUrls);

            let targetSubdir: string;
            try {
              targetSubdir = await ensureSubdir(file.relativeSubdir);
            } catch {
              if (controller.signal.aborted) return;
              failed.push({
                name: file.relativePath,
                error: '创建保存子目录失败，请检查写入权限'
              });
              return;
            }
            if (controller.signal.aborted) return;

            const explicitSize =
              typeof link.sizeBytes === 'number' &&
              Number.isFinite(link.sizeBytes) &&
              link.sizeBytes > 0
                ? Math.floor(link.sizeBytes)
                : file.sizeBytes;

            await downloadManager.enqueue({
              url: safeUrl,
              filename: file.filename,
              saveDir: targetSubdir,
              ...(explicitSize > 0 ? { size: explicitSize } : {}),
              ...(safeHeaders && Object.keys(safeHeaders).length > 0
                ? { headers: safeHeaders }
                : {}),
              ...(safeMirrorUrls ? { mirrorUrls: safeMirrorUrls } : {}),
              ...(resolvedPanId ? { panId: resolvedPanId } : {}),
              ...(sanitizedSourceRef ? { sourceRef: sanitizedSourceRef } : {})
            });
            enqueued += 1;
          } catch (err) {
            if (controller.signal.aborted) return;
            failed.push({
              name: file.relativePath,
              error: sanitizeSafeDriverErrorMessage(err, '获取下载链接失败')
            });
          }
        };

        await runWithConcurrency(
          plan.files,
          FOLDER_DOWNLOAD_LINK_CONCURRENCY,
          async (file) => {
            if (controller.signal.aborted) return;
            await processFile(file);
            if (controller.signal.aborted) return;
            const processed = enqueued + failed.length;
            if (processed === plan.files.length || processed % 10 === 0) {
              emitProgress({
                jobId,
                phase: 'enqueueing',
                visitedDirs: plan.dirsVisited,
                filesFound: plan.files.length,
                enqueued,
                totalFiles: plan.files.length
              });
            }
          },
          controller.signal
        );

        return {
          ...baseResult,
          ...summary,
          enqueued,
          failed,
          canceled: controller.signal.aborted
        };
      } finally {
        activeFolderJobs.delete(jobId);
      }
    }
  );

  handleMain('driver:cancel-folder-download', (_event, rawJobId) => {
    if (typeof rawJobId !== 'string') return false;
    const jobId = rawJobId.trim();
    if (!jobId || jobId.length > MAX_FOLDER_JOB_ID_LENGTH) return false;
    const controller = activeFolderJobs.get(jobId);
    if (!controller) return false;
    controller.abort();
    return true;
  });

  // ==================== WebDAV Mount Channels (Main Shell Only) ====================

  handleMain('webdav:list-mounts', () => webdavMountStore.listPublic());

  handleMain('webdav:upsert-mount', async (_event, rawInput) => {
    const input = sanitizeWebDavMountInput(rawInput);
    const saved = await webdavMountStore.upsert(input);
    onWebDavMountsChanged?.();
    return saved;
  });

  handleMain('webdav:remove-mount', async (_event, rawId) => {
    const id = validateMountId(rawId);
    const removed = await webdavMountStore.remove(id);
    if (removed) {
      onWebDavMountsChanged?.();
    }
    return removed;
  });

  handleMain('webdav:test-mount', async (_event, rawInput) => {
    if (!isPlainRecord(rawInput)) {
      return { ok: false, message: 'WebDAV 配置格式无效' };
    }
    const baseUrl = typeof rawInput.baseUrl === 'string' ? rawInput.baseUrl : '';
    const rootPath = typeof rawInput.rootPath === 'string' ? rawInput.rootPath : undefined;
    let username = typeof rawInput.username === 'string' ? rawInput.username : '';
    let password = typeof rawInput.password === 'string' ? rawInput.password : '';

    if (rawInput.keepExistingPassword === true) {
      const id = typeof rawInput.id === 'string' ? rawInput.id.trim() : '';
      if (!id) {
        return { ok: false, message: '未找到可复用的挂载凭据，请输入密码' };
      }
      const creds = webdavMountStore.getCredentials(id);
      if (!creds) {
        return { ok: false, message: '原挂载点不存在，无法复用已保存密码' };
      }
      let targetOrigin: string;
      let storedOrigin: string;
      try {
        targetOrigin = new URL(normalizeWebDavBaseUrl(baseUrl)).origin;
        storedOrigin = new URL(creds.mount.baseUrl).origin;
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : 'WebDAV 地址格式无效'
        };
      }
      if (targetOrigin !== storedOrigin) {
        return { ok: false, message: '服务器地址已变更，请重新输入密码后再测试连接' };
      }
      password = creds.password;
      if (rawInput.username === undefined) {
        username = creds.mount.username;
      }
    }

    return testWebDavConnection({ baseUrl, rootPath, username, password }, webDavFetch);
  });

  // ==================== Download Channels (Main Shell Only) ====================

  handleMain('download:enqueue', async (_event, rawInput) => {
    if (!isPlainRecord(rawInput) || typeof rawInput.url !== 'string' || !isHttpUrl(rawInput.url)) {
      throw new Error('Invalid download input: valid http(s) url required');
    }
    const mirrorUrls = parseMirrorUrls(rawInput.mirrorUrls);
    const sourceRef = sanitizeDownloadSourceRef(
      rawInput.sourceRef,
      isValidPanId(rawInput.panId) ? rawInput.panId : undefined
    );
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
      ...(sourceRef !== undefined ? { sourceRef } : {}),
      ...(typeof rawInput.threads === 'number' && Number.isFinite(rawInput.threads)
        ? { threads: rawInput.threads }
        : {})
    };
    return redactSnapshotForIpc(await downloadManager.enqueue(input));
  });

  handleMain('download:pause', (_event, id) => downloadManager.pause(String(id ?? '')));

  handleMain('download:resume', (_event, id) => downloadManager.resume(String(id ?? '')));

  handleMain('download:retry', (_event, id) => downloadManager.retry(String(id ?? '')));

  handleMain('download:update-url', async (_event, rawInput) => {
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
    const updated = await downloadManager.updateUrlAndResume(input);
    return updated ? redactSnapshotForIpc(updated) : null;
  });

  handleMain('download:cancel', (_event, id) => downloadManager.cancel(String(id ?? '')));

  handleMain('download:remove', async (_event, id, deleteFile) => {
    const taskId = String(id ?? '');
    const removed = await downloadManager.remove(taskId, Boolean(deleteFile));
    // A paused task has no runner to send a final snapshot to the open web dialog.
    const owner = panTasks.getOwner(taskId);
    if (removed && owner) {
      panTasks.forget(taskId);
      if (!owner.webContents.isDestroyed()) {
        owner.webContents.send('gm:download-progress', {
          id: taskId, status: 'canceled', errorMessage: '下载任务已删除'
        });
      }
    }
    return removed;
  });

  handleMain('download:list', () => downloadManager.list().map(redactSnapshotForIpc));

  handleMain('download:clear-completed', () => downloadManager.clearCompleted());

  handleMain('download:pause-all', () => downloadManager.pauseAll());

  handleMain('download:resume-all', () => downloadManager.resumeAll());

  // ==================== Clipboard & Ledger Channels (Main Shell Only) ====================

  handleMain('clipboard:check-now', () => clipboardWatcher.checkNow(true));

  handleMain('clipboard:dismiss', (_event, rawText, rawMuteMs) => {
    if (typeof rawText === 'string' && rawText.length > 0) {
      clipboardWatcher.ignoreText(rawText);
    }
    if (typeof rawMuteMs === 'number' && Number.isFinite(rawMuteMs) && rawMuteMs > 0) {
      clipboardWatcher.pauseFor(rawMuteMs);
    }
  });

  handleMain('ledger:list', () => resourceLedgerStore.list());

  handleMain('ledger:upsert', async (_event, rawInput) => {
    if (!isPlainRecord(rawInput) || typeof rawInput.url !== 'string' || !isHttpUrl(rawInput.url)) {
      return null;
    }
    const safeUrl = stripSensitiveQueryParams(rawInput.url);
    if (!safeUrl) {
      return null;
    }

    let localPath: string | undefined;
    if (rawInput.localPath !== undefined && rawInput.localPath !== null) {
      if (typeof rawInput.localPath !== 'string') {
        return null;
      }
      if (rawInput.localPath.trim().length > 0) {
        const validated = validateLocalPath(rawInput.localPath);
        if (!validated || !isAllowedLocalPath(validated)) {
          return null;
        }
        localPath = validated;
      }
    }

    const status =
      typeof rawInput.status === 'string' &&
      VALID_LEDGER_STATUSES.has(rawInput.status as DownloadStatus | 'saved')
        ? (rawInput.status as DownloadStatus | 'saved')
        : undefined;

    const tags = Array.isArray(rawInput.tags)
      ? rawInput.tags.filter((tag): tag is string => typeof tag === 'string')
      : undefined;

    const input: ResourceLedgerUpsertInput = {
      url: safeUrl,
      ...(typeof rawInput.title === 'string' ? { title: rawInput.title } : {}),
      ...(isValidPanId(rawInput.panId) ? { panId: rawInput.panId } : {}),
      ...(typeof rawInput.extractCode === 'string' ? { extractCode: rawInput.extractCode } : {}),
      ...(localPath ? { localPath } : {}),
      ...(typeof rawInput.sizeBytes === 'number' &&
      Number.isFinite(rawInput.sizeBytes) &&
      rawInput.sizeBytes >= 0
        ? { sizeBytes: rawInput.sizeBytes }
        : {}),
      ...(status ? { status } : {}),
      ...(typeof rawInput.pinned === 'boolean' ? { pinned: rawInput.pinned } : {}),
      ...(tags ? { tags } : {})
    };

    try {
      return await resourceLedgerStore.upsert(input);
    } catch {
      return null;
    }
  });

  handleMain('ledger:toggle-pin', (_event, rawId) => {
    if (typeof rawId !== 'string' || !rawId.trim()) {
      return null;
    }
    return resourceLedgerStore.togglePin(rawId);
  });

  handleMain('ledger:remove', (_event, rawId) => {
    if (typeof rawId !== 'string' || !rawId.trim()) {
      return false;
    }
    return resourceLedgerStore.remove(rawId);
  });

  handleMain('ledger:clear-unpinned', () => resourceLedgerStore.clearUnpinned());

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
    clipboardWatcher.ignoreText(command);
    clipboard.writeText(command);
    return command;
  });

  // ==================== GM_* Channels (Authorized Pan / OAuth Views Only) ====================

  onPan('gm:claim-nonce', (event, candidateNonce) => {
    const frameUrl = getFrameUrl(event);
    const accepted = frameUrl
      ? viewManager.claimNonce(event.sender, candidateNonce, frameUrl)
      : false;
    event.returnValue = accepted
      ? { accepted: true, snapshot: scopeGmSnapshotForSender(event.sender, gmStore.getAll()) }
      : false;
  });

  onPan('gm:snapshot', (event) => {
    if (!isAuthorizedPanEvent(event)) {
      event.returnValue = {};
      return;
    }
    event.returnValue = scopeGmSnapshotForSender(event.sender, gmStore.getAll());
  });

  onPan('gm:set-value', (event, rawPayload) => {
    if (!isAuthorizedPanEvent(event) || !isPlainRecord(rawPayload)) return;
    if (typeof rawPayload.key !== 'string' || !rawPayload.key) return;
    if (
      rawPayload.key === 'baidu_access_token' &&
      viewManager.resolvePanIdForSender(event.sender) !== 'baidu'
    ) {
      return;
    }
    gmStore.set(rawPayload.key, rawPayload.value);
    viewManager.broadcastGmChange({ key: rawPayload.key, value: rawPayload.value });
  });

  onPan('gm:delete-value', (event, rawPayload) => {
    if (!isAuthorizedPanEvent(event) || !isPlainRecord(rawPayload)) return;
    if (typeof rawPayload.key !== 'string' || !rawPayload.key) return;
    if (
      rawPayload.key === 'baidu_access_token' &&
      viewManager.resolvePanIdForSender(event.sender) !== 'baidu'
    ) {
      return;
    }
    gmStore.delete(rawPayload.key);
    viewManager.broadcastGmChange({ key: rawPayload.key, deleted: true });
  });

  onPan('gm:set-clipboard', (event, text) => {
    if (!isAuthorizedPanEvent(event)) return;
    const value = typeof text === 'string' ? text : String(text ?? '');
    clipboardWatcher.ignoreText(value);
    clipboard.writeText(value);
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
    const headers: Record<string, string> = pickStringHeaders(rawInput.headers) ?? {};
    const explicitCookieKey = Object.keys(headers).find((k) => k.toLowerCase() === 'cookie');
    const explicitCookieSuppressed =
      explicitCookieKey !== undefined && headers[explicitCookieKey].trim() === '';
    if (!explicitCookieSuppressed && typeof viewManager.getCookieHeader === 'function') {
      const sessionCookie = await viewManager.getCookieHeader(rawInput.url).catch(() => '');
      if (sessionCookie) {
        const explicitCookie = explicitCookieKey ? headers[explicitCookieKey] : undefined;
        const mergedCookie = mergeCookieHeaders(sessionCookie, explicitCookie);
        if (mergedCookie) {
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === 'cookie') {
              delete headers[key];
            }
          }
          headers.Cookie = mergedCookie;
        }
      }
    }
    const sourceRef = sanitizeDownloadSourceRef(rawInput.sourceRef, panId);
    const input: EnqueueDownloadInput = {
      url: rawInput.url,
      ...(mirrorUrls !== undefined ? { mirrorUrls } : {}),
      filename: typeof rawInput.filename === 'string' ? rawInput.filename : undefined,
      size:
        typeof rawInput.size === 'number' && Number.isFinite(rawInput.size)
          ? rawInput.size
          : undefined,
      headers,
      panId,
      ...(sourceRef !== undefined ? { sourceRef } : {})
    };

    const sender = event.sender;
    const senderId = sender.id;
    const trace = panId === 'quark' ? parseTrace(rawInput.linkTrace) : undefined;
    const snap = await downloadManager.enqueue(input, 'script', trace?.operation);
    panTasks.register(snap.id, { webContents: sender, senderId });

    sendToast({
      id: randomUUID(),
      level: 'success',
      text: `已加入下载队列：${snap.filename}`,
      actionLabel: '查看下载',
      actionRoute: 'downloads'
    });

    return redactSnapshotForIpc(snap);
  });

  handlePan('gm:control-download', async (event, rawTaskId, action) => {
    if (typeof rawTaskId !== 'string' || !rawTaskId) return false;
    const owner = panTasks.getOwner(rawTaskId);
    if (!owner || owner.senderId !== event.sender.id) {
      return false;
    }
    if (action === 'resume') return downloadManager.resume(rawTaskId);
    if (action === 'pause') return downloadManager.pause(rawTaskId);
    if (action !== 'detach') return false;
    panTasks.forget(rawTaskId);
    const paused = await downloadManager.pause(rawTaskId).catch(() => false);
    sendToast({
      id: randomUUID(),
      level: paused ? 'info' : 'error',
      text: paused ? '已暂停增强下载，可在下载中心继续' : '未能暂停，请在下载中心检查任务状态',
      actionLabel: '查看下载',
      actionRoute: 'downloads'
    });
    return paused;
  });

  return {
    broadcastTelemetry(payload: DownloadTelemetryPayload): void {
      const redactedPayload = redactTelemetryForIpc(payload);
      if (!mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        if (isMainWindowSuspended()) {
          deferredTelemetrySync = true;
        } else {
          deferredTelemetrySync = false;
          mainWindow.webContents.send('download:telemetry', redactedPayload);
        }
      }

      for (const task of redactedPayload.tasks) {
        const owner = panTasks.getOwner(task.id);
        if (!owner) continue;
        if (owner.webContents.isDestroyed()) {
          panTasks.forget(task.id);
          continue;
        }
        owner.webContents.send('gm:download-progress', task);
        if (shouldReleasePanTaskOwner(task)) {
          panTasks.forget(task.id);
        }
      }
    },

    notifyLinkRefresh(event: LinkRefreshEvent): void {
      panTasks.notify(event);
    },

    notifyConfigChanged(config: AppConfig): void {
      if (!mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('app:config-changed', config);
      }
    },

    dispose(): void {
      if (!mainWindow.isDestroyed()) {
        mainWindow.removeListener('show', syncWindowTelemetry);
        mainWindow.removeListener('restore', syncWindowTelemetry);
      }
      for (const channel of registeredHandles) {
        ipcMain.removeHandler(channel);
      }
      for (const { channel, listener } of registeredListeners) {
        ipcMain.removeListener(channel, listener);
      }
      panTasks.clear();
      xhrOwners.clear();
      for (const controller of activeFolderJobs.values()) {
        controller.abort();
      }
      activeFolderJobs.clear();
    }
  };
}
