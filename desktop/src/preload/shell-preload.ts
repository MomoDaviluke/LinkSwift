import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  AppConfig,
  AppConfigPatch,
  AppVersionInfo,
  BackupExportResult,
  BackupImportResult,
  ClipboardLinkEvent,
  CommandFormat,
  DesktopApi,
  DriverAuthStatus,
  DriverSummary,
  DownloadTaskSnapshot,
  DownloadTelemetryPayload,
  EnqueueDownloadInput,
  ExternalPushRequest,
  ExternalPushResult,
  ExternalPushTarget,
  ExternalTestResult,
  NativeDownloadBatchResult,
  NativeFileEntry,
  NativeFolderDownloadInput,
  NativeFolderDownloadProgress,
  NativeFolderDownloadResult,
  NativeListDirOptions,
  NativeListDirResult,
  NativeShareResolveResult,
  PanBounds,
  PanHibernateResult,
  PanId,
  PanNavAction,
  PanRuntimeStats,
  PanViewState,
  ResourceLedgerItem,
  ResourceLedgerUpsertInput,
  ToastMessage,
  Unsubscribe,
  UpdateCheckResult,
  UpdateTaskUrlInput,
  WebDavMountInput,
  WebDavMountPublic,
  WebDavTestResult,
  WindowControlAction
} from '../shared/types';

function subscribeChannel<T>(channel: string, cb: (payload: T) => void): Unsubscribe {
  const listener = (_event: IpcRendererEvent, payload: T): void => {
    cb(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const api: DesktopApi = {
  app: {
    getConfig: (): Promise<AppConfig> => ipcRenderer.invoke('app:get-config'),
    updateConfig: (patch: AppConfigPatch): Promise<AppConfig> =>
      ipcRenderer.invoke('app:update-config', patch),
    selectDirectory: (defaultPath?: string): Promise<string | null> =>
      ipcRenderer.invoke('app:select-directory', defaultPath),
    openDownloadLogs: (): Promise<boolean> => ipcRenderer.invoke('app:open-download-logs'),
    openPath: (targetPath: string): Promise<boolean> =>
      ipcRenderer.invoke('app:open-path', targetPath),
    showInFolder: (targetPath: string): Promise<boolean> =>
      ipcRenderer.invoke('app:show-in-folder', targetPath),
    openExternal: (url: string): Promise<boolean> =>
      ipcRenderer.invoke('app:open-external', url),
    copyText: (text: string): Promise<boolean> => ipcRenderer.invoke('app:copy-text', text),
    windowControl: (action: WindowControlAction): Promise<void> =>
      ipcRenderer.invoke('app:window-control', action),
    getVersionInfo: (): Promise<AppVersionInfo> => ipcRenderer.invoke('app:get-version-info'),
    exportBackup: (): Promise<BackupExportResult> => ipcRenderer.invoke('app:export-backup'),
    importBackup: (): Promise<BackupImportResult> => ipcRenderer.invoke('app:import-backup')
  },
  pan: {
    switch: (panId: PanId): Promise<PanViewState> => ipcRenderer.invoke('pan:switch', panId),
    navigate: (panId: PanId, url: string): Promise<void> =>
      ipcRenderer.invoke('pan:navigate', panId, url),
    action: (panId: PanId, action: PanNavAction): Promise<void> =>
      ipcRenderer.invoke('pan:action', panId, action),
    setBounds: (bounds: PanBounds): Promise<void> => ipcRenderer.invoke('pan:set-bounds', bounds),
    setVisible: (visible: boolean): Promise<void> => ipcRenderer.invoke('pan:set-visible', visible),
    triggerMenu: (panId: PanId, commandId: string): Promise<void> =>
      ipcRenderer.invoke('pan:trigger-menu', panId, commandId),
    getStates: (): Promise<PanViewState[]> => ipcRenderer.invoke('pan:get-states'),
    openShare: (panId: PanId, url: string, extractCode?: string): Promise<PanViewState> =>
      ipcRenderer.invoke('pan:open-share', panId, url, extractCode),
    hibernateIdle: (): Promise<PanHibernateResult> => ipcRenderer.invoke('pan:hibernate-idle'),
    getRuntimeStats: (): Promise<PanRuntimeStats> => ipcRenderer.invoke('pan:get-runtime-stats'),
    resolveLanzou: (url: string, password?: string) =>
      ipcRenderer.invoke('pan:resolve-lanzou', url, password),
    resolveLanzouFile: (shareUrl: string, password?: string) =>
      ipcRenderer.invoke('pan:resolve-lanzou-file', shareUrl, password)
  },
  download: {
    enqueue: (input: EnqueueDownloadInput): Promise<DownloadTaskSnapshot> =>
      ipcRenderer.invoke('download:enqueue', input),
    pause: (id: string): Promise<boolean> => ipcRenderer.invoke('download:pause', id),
    resume: (id: string): Promise<boolean> => ipcRenderer.invoke('download:resume', id),
    retry: (id: string): Promise<boolean> => ipcRenderer.invoke('download:retry', id),
    updateUrl: (input: UpdateTaskUrlInput): Promise<DownloadTaskSnapshot | null> =>
      ipcRenderer.invoke('download:update-url', input),
    cancel: (id: string): Promise<boolean> => ipcRenderer.invoke('download:cancel', id),
    remove: (id: string, deleteFile?: boolean): Promise<boolean> =>
      ipcRenderer.invoke('download:remove', id, deleteFile),
    list: (): Promise<DownloadTaskSnapshot[]> => ipcRenderer.invoke('download:list'),
    clearCompleted: (): Promise<number> => ipcRenderer.invoke('download:clear-completed'),
    pauseAll: (): Promise<number> => ipcRenderer.invoke('download:pause-all'),
    resumeAll: (): Promise<number> => ipcRenderer.invoke('download:resume-all')
  },
  clipboard: {
    checkNow: (): Promise<ClipboardLinkEvent | null> => ipcRenderer.invoke('clipboard:check-now'),
    dismiss: (rawText?: string, muteMs?: number): Promise<void> =>
      ipcRenderer.invoke('clipboard:dismiss', rawText, muteMs)
  },
  ledger: {
    list: (): Promise<ResourceLedgerItem[]> => ipcRenderer.invoke('ledger:list'),
    upsert: (input: ResourceLedgerUpsertInput): Promise<ResourceLedgerItem | null> =>
      ipcRenderer.invoke('ledger:upsert', input),
    togglePin: (id: string): Promise<ResourceLedgerItem | null> =>
      ipcRenderer.invoke('ledger:toggle-pin', id),
    remove: (id: string): Promise<boolean> => ipcRenderer.invoke('ledger:remove', id),
    clearUnpinned: (): Promise<number> => ipcRenderer.invoke('ledger:clear-unpinned')
  },
  external: {
    push: (req: ExternalPushRequest): Promise<ExternalPushResult> =>
      ipcRenderer.invoke('external:push', req),
    test: (
      target: ExternalPushTarget,
      override?: Partial<AppConfig['external']>
    ): Promise<ExternalTestResult> => ipcRenderer.invoke('external:test', target, override),
    copyCommand: (
      format: CommandFormat,
      url: string,
      filename: string,
      headers?: Record<string, string>
    ): Promise<string> =>
      ipcRenderer.invoke('external:copy-command', format, url, filename, headers)
  },
  driver: {
    listDrivers: (): Promise<DriverSummary[]> => ipcRenderer.invoke('driver:list'),
    getAuthStatus: (driverId: string): Promise<DriverAuthStatus> =>
      ipcRenderer.invoke('driver:auth-status', driverId),
    authenticate: (panId: PanId, force?: boolean): Promise<DriverAuthStatus> =>
      ipcRenderer.invoke('driver:authenticate', panId, force),
    logout: (driverId: string): Promise<boolean> => ipcRenderer.invoke('driver:logout', driverId),
    listDir: (driverId: string, options?: NativeListDirOptions): Promise<NativeListDirResult> =>
      ipcRenderer.invoke('driver:list-dir', driverId, options),
    resolveShare: (
      driverId: string,
      url: string,
      password?: string
    ): Promise<NativeShareResolveResult> =>
      ipcRenderer.invoke('driver:resolve-share', driverId, url, password),
    downloadEntries: (
      driverId: string,
      entries: NativeFileEntry[]
    ): Promise<NativeDownloadBatchResult> =>
      ipcRenderer.invoke('driver:download-entries', driverId, entries),
    downloadFolder: (input: NativeFolderDownloadInput): Promise<NativeFolderDownloadResult> =>
      ipcRenderer.invoke('driver:download-folder', input.driverId, input.entry, {
        ...(input.saveDir !== undefined ? { saveDir: input.saveDir } : {}),
        ...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
        ...(input.maxDepth !== undefined ? { maxDepth: input.maxDepth } : {}),
        ...(input.maxFiles !== undefined ? { maxFiles: input.maxFiles } : {}),
        ...(input.maxPagesPerDir !== undefined ? { maxPagesPerDir: input.maxPagesPerDir } : {})
      }),
    cancelFolderDownload: (jobId: string): Promise<boolean> =>
      ipcRenderer.invoke('driver:cancel-folder-download', jobId)
  },
  webdav: {
    listMounts: (): Promise<WebDavMountPublic[]> => ipcRenderer.invoke('webdav:list-mounts'),
    upsertMount: (input: WebDavMountInput): Promise<WebDavMountPublic> =>
      ipcRenderer.invoke('webdav:upsert-mount', input),
    removeMount: (id: string): Promise<boolean> => ipcRenderer.invoke('webdav:remove-mount', id),
    testMount: (input: WebDavMountInput): Promise<WebDavTestResult> =>
      ipcRenderer.invoke('webdav:test-mount', input)
  },
  update: {
    check: (forceRefresh?: boolean): Promise<UpdateCheckResult> =>
      ipcRenderer.invoke('update:check', forceRefresh === true),
    openRelease: (url: string): Promise<boolean> =>
      ipcRenderer.invoke('update:open-release', url)
  },
  onTelemetry: (cb: (payload: DownloadTelemetryPayload) => void): Unsubscribe =>
    subscribeChannel('download:telemetry', cb),
  onPanStateChanged: (cb: (state: PanViewState) => void): Unsubscribe =>
    subscribeChannel('pan:state-changed', cb),
  onToast: (cb: (toast: ToastMessage) => void): Unsubscribe => subscribeChannel('app:toast', cb),
  onOpenCommandPalette: (cb: () => void): Unsubscribe => {
    const listener = (): void => {
      cb();
    };
    ipcRenderer.on('app:open-command-palette', listener);
    return () => {
      ipcRenderer.removeListener('app:open-command-palette', listener);
    };
  },
  onClipboardLink: (cb: (event: ClipboardLinkEvent) => void): Unsubscribe =>
    subscribeChannel('clipboard:link-detected', cb),
  onConfigChanged: (cb: (config: AppConfig) => void): Unsubscribe =>
    subscribeChannel('app:config-changed', cb),
  onFolderDownloadProgress: (cb: (progress: NativeFolderDownloadProgress) => void): Unsubscribe =>
    subscribeChannel('driver:folder-download-progress', cb)
};

contextBridge.exposeInMainWorld('linkswift', api);
