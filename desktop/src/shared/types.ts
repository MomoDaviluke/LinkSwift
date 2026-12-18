export type PanId =
  | 'baidu'
  | 'quark'
  | 'aliyun'
  | 'pan123'
  | 'xunlei'
  | 'mcloud'
  | 'tcloud'
  | 'uc'
  | 'guangya';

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
}

export interface EnqueueDownloadInput {
  url: string;
  mirrorUrls?: string[];
  filename?: string;
  saveDir?: string;
  size?: number;
  headers?: Record<string, string>;
  panId?: PanId;
  threads?: number;
}

export interface UpdateTaskUrlInput {
  id: string;
  url: string;
  mirrorUrls?: string[];
  headers?: Record<string, string>;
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

export interface AppConfig {
  downloadDir: string;
  defaultThreads: number;
  maxConcurrentTasks: number;
  speedLimitBps: number;
  theme: ThemeMode;
  downloadDensity: 'standard' | 'compact';
  minimizeToTray: boolean;
  autoInterceptScriptDownload: boolean;
  adaptiveConcurrency: boolean;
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
  theme?: ThemeMode;
  downloadDensity?: AppConfig['downloadDensity'];
  minimizeToTray?: boolean;
  autoInterceptScriptDownload?: boolean;
  adaptiveConcurrency?: boolean;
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
  };
  pan: {
    switch(panId: PanId): Promise<PanViewState>;
    navigate(panId: PanId, url: string): Promise<void>;
    action(panId: PanId, action: PanNavAction): Promise<void>;
    setBounds(bounds: PanBounds): Promise<void>;
    setVisible(visible: boolean): Promise<void>;
    triggerMenu(panId: PanId, commandId: string): Promise<void>;
    getStates(): Promise<PanViewState[]>;
    openShare(panId: PanId, url: string): Promise<PanViewState>;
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
  onTelemetry(cb: (payload: DownloadTelemetryPayload) => void): Unsubscribe;
  onPanStateChanged(cb: (state: PanViewState) => void): Unsubscribe;
  onToast(cb: (toast: ToastMessage) => void): Unsubscribe;
  onOpenCommandPalette(cb: () => void): Unsubscribe;
}
