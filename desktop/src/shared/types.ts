export type PanId =
  | 'baidu'
  | 'quark'
  | 'aliyun'
  | 'pan123'
  | 'xunlei'
  | 'mcloud'
  | 'tcloud'
  | 'uc'
  | 'guangya'
  | 'lanzou';

export interface PanMeta {
  id: PanId;
  name: string;
  shortName: string;
  homeUrl: string;
  domains: string[];
  accentColor: string;
  cookieDomains: string[];
  authCookieNames: string[];
  shareUrlPatterns: RegExp[];
}

export type DetectedLink =
  | { kind: 'pan'; panId: PanId; url: string; extractCode?: string }
  | { kind: 'direct'; url: string };

export type DownloadStatus =
  | 'queued'
  | 'probing'
  | 'downloading'
  | 'paused'
  | 'merging'
  | 'completed'
  | 'error'
  | 'expired'
  | 'canceled';

export interface SegmentProgress {
  index: number;
  start: number;
  end: number;
  downloaded: number;
  state: 'pending' | 'active' | 'done' | 'error';
}

export interface DownloadSourceRef {
  panId: PanId;
  fileId: string;
  scope: 'drive' | 'share';
}

export interface DownloadTaskSnapshot {
  id: string;
  url: string;
  finalUrl?: string;
  filename: string;
  saveDir: string;
  targetPath: string;
  headers: Record<string, string>;
  panId?: PanId;
  source?: 'direct' | 'script' | 'browser';
  sourceRef?: DownloadSourceRef;
  mirrorUrls?: string[];
  liveStreams?: number;
  transferCount?: number;
  activeTargetThreads?: number;
  throttleCount?: number;
  endpointCount?: number;
  retryCount?: number;
  status: DownloadStatus;
  totalBytes: number;
  downloadedBytes: number;
  speedBps: number;
  etaSeconds: number | null;
  threads: number;
  supportsRange: boolean;
  segments: SegmentProgress[];
  errorMessage?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  /**
   * Monotonic counter maintained by the worker for explicit user control
   * operations (retry/resume/pause). Main-process automation uses it to tell an
   * external click apart from status transitions caused by its own update RPC.
   */
  controlEpoch?: number;
}

export interface EnqueueDownloadInput {
  url: string;
  mirrorUrls?: string[];
  filename?: string;
  saveDir?: string;
  size?: number;
  headers?: Record<string, string>;
  panId?: PanId;
  sourceRef?: DownloadSourceRef;
  threads?: number;
}

export interface UpdateTaskUrlInput {
  id: string;
  url: string;
  mirrorUrls?: string[];
  headers?: Record<string, string>;
  /** Optional worker-side precondition; when it no longer matches, no mutation happens. */
  expectedStatus?: DownloadStatus;
}

export interface DownloadTelemetryPayload {
  /** Periodic progress only. Lifecycle and membership changes send the full list. */
  activeOnly?: boolean;
  tasks: DownloadTaskSnapshot[];
  totalSpeedBps: number;
  activeCount: number;
  timestamp: number;
}

export interface Aria2ServerConfig {
  id: string;
  name: string;
  rpcUrl: string;
  secret: string;
  dir: string;
  isDefault: boolean;
}

export interface BitCometConfig {
  rpcUrl: string;
  username: string;
  password: string;
  dir: string;
}

export interface AbdmConfig {
  rpcUrl: string;
  apiKey: string;
  dir: string;
}

export interface IdmConfig {
  exePath: string;
  dir: string;
}

export type ThemeMode = 'light' | 'dark' | 'system';

export type StartupViewMode = 'hub' | 'downloads' | 'last-pan';

export interface CustomSiteEntry {
  id: string;
  name: string;
  url: string;
  accentColor?: string;
}

export interface PanRuntimeStats {
  liveViewCount: number;
  maxCachedViews: number;
  livePanIds: PanId[];
}

export interface PanHibernateResult {
  evictedCount: number;
  evictedPanIds: PanId[];
  liveViewCount: number;
}

export interface ClipboardLinkEvent {
  id: string;
  detected: DetectedLink;
  rawText: string;
  capturedAt: number;
}

export interface ResourceLedgerItem {
  id: string;
  title: string;
  url: string;
  panId?: PanId;
  extractCode?: string;
  localPath?: string;
  sizeBytes?: number;
  status?: DownloadStatus | 'saved';
  pinned: boolean;
  tags: string[];
  createdAt: number;
  updatedAt: number;
}

export interface ResourceLedgerUpsertInput {
  title?: string;
  url: string;
  panId?: PanId;
  extractCode?: string;
  localPath?: string;
  sizeBytes?: number;
  status?: DownloadStatus | 'saved';
  pinned?: boolean;
  tags?: string[];
}

export interface AppConfig {
  downloadDir: string;
  defaultThreads: number;
  maxConcurrentTasks: number;
  speedLimitBps: number;
  focusModeEnabled: boolean;
  focusModeSpeedLimitBps: number;
  theme: ThemeMode;
  downloadDensity: 'standard' | 'compact';
  minimizeToTray: boolean;
  autoInterceptScriptDownload: boolean;
  adaptiveConcurrency: boolean;
  startupView: StartupViewMode;
  panOrder: PanId[];
  hiddenPans: PanId[];
  customSites: CustomSiteEntry[];
  viewIdleTimeoutMinutes: number;
  hibernateOnTray: boolean;
  archiveByPan: boolean;
  clipboardWatch: boolean;
  notifyOnComplete: boolean;
  external: {
    aria2: Aria2ServerConfig[];
    bitcomet: BitCometConfig;
    abdm: AbdmConfig;
    idm: IdmConfig;
  };
}

export interface ExternalConfigPatch {
  aria2?: Aria2ServerConfig[];
  bitcomet?: Partial<BitCometConfig>;
  abdm?: Partial<AbdmConfig>;
  idm?: Partial<IdmConfig>;
}

export interface AppConfigPatch {
  downloadDir?: string;
  defaultThreads?: number;
  maxConcurrentTasks?: number;
  speedLimitBps?: number;
  focusModeEnabled?: boolean;
  focusModeSpeedLimitBps?: number;
  theme?: ThemeMode;
  downloadDensity?: AppConfig['downloadDensity'];
  minimizeToTray?: boolean;
  autoInterceptScriptDownload?: boolean;
  adaptiveConcurrency?: boolean;
  startupView?: StartupViewMode;
  panOrder?: PanId[];
  hiddenPans?: PanId[];
  customSites?: CustomSiteEntry[];
  viewIdleTimeoutMinutes?: number;
  hibernateOnTray?: boolean;
  archiveByPan?: boolean;
  clipboardWatch?: boolean;
  notifyOnComplete?: boolean;
  external?: ExternalConfigPatch;
}

export interface PanViewState {
  panId: PanId;
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  isLoading: boolean;
  loggedIn: boolean;
  scriptReady: boolean;
  mounted?: boolean;
  menuCommands: Array<{ id: string; title: string }>;
}

export interface PanBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type PanNavAction = 'back' | 'forward' | 'reload' | 'clear-cache';

export type WindowControlAction = 'minimize' | 'maximize' | 'close';

export interface ToastMessage {
  id: string;
  level: 'info' | 'success' | 'error';
  text: string;
  actionLabel?: string;
  actionRoute?: 'downloads' | 'settings';
}

export type ExternalPushTarget = 'aria2' | 'idm' | 'bitcomet' | 'abdm';

export interface ExternalPushRequest {
  target: ExternalPushTarget;
  url: string;
  filename: string;
  headers?: Record<string, string>;
  dir?: string;
}

export interface ExternalPushResult {
  ok: boolean;
  message: string;
  taskRef?: string;
}

export interface ExternalTestResult {
  ok: boolean;
  message: string;
  version?: string;
}

export type CommandFormat = 'curl' | 'aria2c' | 'bitcomet';

export type Unsubscribe = () => void;

export interface AppVersionInfo {
  appVersion: string;
  scriptVersion: string;
  electronVersion: string;
  nodeVersion: string;
}

export interface LanzouResolvedFile {
  id: string;
  name: string;
  sizeText?: string;
  timeText?: string;
  shareUrl: string;
  downloadUrl?: string;
  headers?: Record<string, string>;
}

export interface LanzouResolveResult {
  kind: 'file' | 'folder' | 'password_required' | 'browser_required';
  title: string;
  shareUrl: string;
  files: LanzouResolvedFile[];
  error?: string;
}

export interface LanzouDirectLinkResult {
  url: string;
  filename: string;
  headers: Record<string, string>;
}

export type DriverMode = 'native' | 'compat-web';

export type DriverAuthKind = 'oauth' | 'cookie' | 'token' | 'basic' | 'none';

export interface DriverCapabilities {
  browse: boolean;
  search: boolean;
  directDownload: boolean;
  shareResolve: boolean;
  authKind: DriverAuthKind;
}

export interface DriverSummary {
  id: string;
  panId?: PanId;
  mountId?: string;
  name: string;
  mode: DriverMode;
  capabilities: DriverCapabilities;
}

export interface DriverAuthStatus {
  authenticated: boolean;
  mode: DriverMode;
  detail?: string;
}

export interface NativeBreadcrumb {
  label: string;
  path: string;
  dirId?: string;
}

export interface NativeFileEntry {
  id: string;
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
  updatedAt: number;
  mimeType?: string;
  parentId?: string;
  panId?: PanId;
  driverId: string;
}

export interface NativeListDirOptions {
  path?: string;
  dirId?: string;
  page?: number;
  cursor?: string;
  pageSize?: number;
  orderBy?: 'name' | 'time' | 'size';
  orderDir?: 'asc' | 'desc';
  query?: string;
}

export interface NativeListDirResult {
  driverId: string;
  path: string;
  dirId?: string;
  breadcrumbs: NativeBreadcrumb[];
  items: NativeFileEntry[];
  hasMore: boolean;
  nextPage?: number;
  nextCursor?: string;
}

export interface NativeShareResolveResult {
  driverId: string;
  kind: 'file' | 'folder' | 'password_required' | 'browser_required';
  title: string;
  shareUrl: string;
  items: NativeFileEntry[];
  error?: string;
}

export interface WebDavMountPublic {
  id: string;
  name: string;
  baseUrl: string;
  username: string;
  hasPassword: boolean;
  rootPath: string;
  accentColor?: string;
  createdAt: number;
  updatedAt: number;
}

export interface WebDavMountInput {
  id?: string;
  name: string;
  baseUrl: string;
  username?: string;
  password?: string;
  keepExistingPassword?: boolean;
  rootPath?: string;
  accentColor?: string;
}

export interface WebDavTestResult {
  ok: boolean;
  message: string;
}

export interface NativeDownloadBatchResult {
  enqueued: number;
  failed: Array<{ name: string; error: string }>;
}

export type NativeFolderTruncationReason = 'max-files' | 'max-depth' | 'max-pages';

export interface NativeFolderDownloadInput {
  driverId: string;
  entry: NativeFileEntry;
  /** Optional absolute target root folder. Defaults to `<downloadDir>/<folder name>`. */
  saveDir?: string;
  /** Renderer-generated job id used to correlate progress events and cancellation. */
  jobId?: string;
  maxDepth?: number;
  maxFiles?: number;
  maxPagesPerDir?: number;
}

export interface NativeFolderDownloadProgress {
  jobId: string;
  phase: 'expanding' | 'enqueueing';
  visitedDirs: number;
  filesFound: number;
  enqueued: number;
  totalFiles: number;
}

export interface NativeFolderDownloadResult {
  jobId: string;
  rootName: string;
  saveDir?: string;
  totalFiles: number;
  totalBytes: number;
  dirsVisited: number;
  emptyDirs: number;
  skippedDirs: number;
  skippedByCycle: number;
  skippedByDepth: number;
  skippedByFileLimit: number;
  truncated: boolean;
  truncationReasons: NativeFolderTruncationReason[];
  warnings: string[];
  enqueued: number;
  failed: Array<{ name: string; error: string }>;
  canceled: boolean;
}

export type UpdateCheckStatus =
  | 'update-available'
  | 'up-to-date'
  | 'no-release'
  | 'rate-limited'
  | 'error';

export interface UpdateCheckResult {
  status: UpdateCheckStatus;
  currentVersion: string;
  latestVersion?: string;
  releaseName?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  downloadUrl?: string;
  publishedAt?: string;
  checkedAt: number;
  fromCache: boolean;
  message: string;
}

export interface BackupExportResult {
  canceled: boolean;
  filePath?: string;
  counts?: {
    webdavMounts: number;
    ledgerItems: number;
  };
  error?: string;
}

export interface BackupImportResult {
  canceled: boolean;
  imported?: {
    configUpdated: boolean;
    webdavAdded: number;
    webdavUpdated: number;
    webdavSkipped: number;
    ledgerImported: number;
  };
  error?: string;
}

export interface DesktopApi {
  app: {
    getConfig(): Promise<AppConfig>;
    updateConfig(patch: AppConfigPatch): Promise<AppConfig>;
    selectDirectory(defaultPath?: string): Promise<string | null>;
    openDownloadLogs(): Promise<boolean>;
    openPath(targetPath: string): Promise<boolean>;
    showInFolder(targetPath: string): Promise<boolean>;
    openExternal(url: string): Promise<boolean>;
    copyText(text: string): Promise<boolean>;
    windowControl(action: WindowControlAction): Promise<void>;
    getVersionInfo(): Promise<AppVersionInfo>;
    exportBackup(): Promise<BackupExportResult>;
    importBackup(): Promise<BackupImportResult>;
  };
  pan: {
    switch(panId: PanId): Promise<PanViewState>;
    navigate(panId: PanId, url: string): Promise<void>;
    action(panId: PanId, action: PanNavAction): Promise<void>;
    setBounds(bounds: PanBounds): Promise<void>;
    setVisible(visible: boolean): Promise<void>;
    triggerMenu(panId: PanId, commandId: string): Promise<void>;
    getStates(): Promise<PanViewState[]>;
    openShare(panId: PanId, url: string, extractCode?: string): Promise<PanViewState>;
    hibernateIdle(): Promise<PanHibernateResult>;
    getRuntimeStats(): Promise<PanRuntimeStats>;
    resolveLanzou(url: string, password?: string): Promise<LanzouResolveResult>;
    resolveLanzouFile(shareUrl: string, password?: string): Promise<LanzouDirectLinkResult>;
  };
  download: {
    enqueue(input: EnqueueDownloadInput): Promise<DownloadTaskSnapshot>;
    pause(id: string): Promise<boolean>;
    resume(id: string): Promise<boolean>;
    retry(id: string): Promise<boolean>;
    updateUrl(input: UpdateTaskUrlInput): Promise<DownloadTaskSnapshot | null>;
    cancel(id: string): Promise<boolean>;
    remove(id: string, deleteFile?: boolean): Promise<boolean>;
    list(): Promise<DownloadTaskSnapshot[]>;
    clearCompleted(): Promise<number>;
    pauseAll(): Promise<number>;
    resumeAll(): Promise<number>;
  };
  clipboard: {
    checkNow(): Promise<ClipboardLinkEvent | null>;
    dismiss(rawText?: string, muteMs?: number): Promise<void>;
  };
  ledger: {
    list(): Promise<ResourceLedgerItem[]>;
    upsert(input: ResourceLedgerUpsertInput): Promise<ResourceLedgerItem | null>;
    togglePin(id: string): Promise<ResourceLedgerItem | null>;
    remove(id: string): Promise<boolean>;
    clearUnpinned(): Promise<number>;
  };
  external: {
    push(req: ExternalPushRequest): Promise<ExternalPushResult>;
    test(
      target: ExternalPushTarget,
      override?: Partial<AppConfig['external']>
    ): Promise<ExternalTestResult>;
    copyCommand(
      format: CommandFormat,
      url: string,
      filename: string,
      headers?: Record<string, string>
    ): Promise<string>;
  };
  driver: {
    listDrivers(): Promise<DriverSummary[]>;
    getAuthStatus(driverId: string): Promise<DriverAuthStatus>;
    authenticate(panId: PanId, force?: boolean): Promise<DriverAuthStatus>;
    logout(driverId: string): Promise<boolean>;
    listDir(driverId: string, options?: NativeListDirOptions): Promise<NativeListDirResult>;
    resolveShare(
      driverId: string,
      url: string,
      password?: string
    ): Promise<NativeShareResolveResult>;
    downloadEntries(
      driverId: string,
      entries: NativeFileEntry[]
    ): Promise<NativeDownloadBatchResult>;
    downloadFolder(input: NativeFolderDownloadInput): Promise<NativeFolderDownloadResult>;
    cancelFolderDownload(jobId: string): Promise<boolean>;
  };
  webdav: {
    listMounts(): Promise<WebDavMountPublic[]>;
    upsertMount(input: WebDavMountInput): Promise<WebDavMountPublic>;
    removeMount(id: string): Promise<boolean>;
    testMount(input: WebDavMountInput): Promise<WebDavTestResult>;
  };
  update: {
    check(forceRefresh?: boolean): Promise<UpdateCheckResult>;
    openRelease(url: string): Promise<boolean>;
  };
  onTelemetry(cb: (payload: DownloadTelemetryPayload) => void): Unsubscribe;
  onPanStateChanged(cb: (state: PanViewState) => void): Unsubscribe;
  onToast(cb: (toast: ToastMessage) => void): Unsubscribe;
  onOpenCommandPalette(cb: () => void): Unsubscribe;
  onClipboardLink(cb: (event: ClipboardLinkEvent) => void): Unsubscribe;
  onConfigChanged(cb: (config: AppConfig) => void): Unsubscribe;
  onFolderDownloadProgress(cb: (progress: NativeFolderDownloadProgress) => void): Unsubscribe;
}
