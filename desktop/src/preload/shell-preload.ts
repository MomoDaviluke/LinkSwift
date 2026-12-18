import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  AppConfig,
  AppConfigPatch,
  AppVersionInfo,
  CommandFormat,
  DesktopApi,
  DownloadTaskSnapshot,
  DownloadTelemetryPayload,
  EnqueueDownloadInput,
  ExternalPushRequest,
  ExternalPushResult,
  ExternalPushTarget,
  ExternalTestResult,
  PanBounds,
  PanId,
  PanNavAction,
  PanViewState,
  ToastMessage,
  Unsubscribe,
  UpdateTaskUrlInput,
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
    getVersionInfo: (): Promise<AppVersionInfo> => ipcRenderer.invoke('app:get-version-info')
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
    openShare: (panId: PanId, url: string): Promise<PanViewState> =>
      ipcRenderer.invoke('pan:open-share', panId, url)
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
    clearCompleted: (): Promise<number> => ipcRenderer.invoke('download:clear-completed')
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
  }
};

contextBridge.exposeInMainWorld('linkswift', api);
