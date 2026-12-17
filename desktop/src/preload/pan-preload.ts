import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { GmXhrEvent, GmXhrRequestPayload } from '../main/pan/gm-xhr';
import type { DownloadTaskSnapshot, EnqueueDownloadInput, Unsubscribe } from '../shared/types';

interface GmStoreChangePayload {
  key: string;
  value?: unknown;
  deleted?: boolean;
}

interface PanRuntimeBridge {
  getStoreSnapshotSync(): Record<string, unknown>;
  setValue(key: string, value: unknown): void;
  deleteValue(key: string): void;
  setClipboard(text: string): void;
  openInTab(url: string, opts?: { active?: boolean }): void;
  closeSelf(): void;
  registerMenu(id: string, title: string): void;
  onTriggerMenu(cb: (commandId: string) => void): Unsubscribe;
  onStoreChanged(cb: (change: GmStoreChangePayload) => void): Unsubscribe;
  xhrSend(payload: GmXhrRequestPayload): void;
  xhrAbort(requestId: string): void;
  onXhrEvent(cb: (event: GmXhrEvent) => void): Unsubscribe;
  getAutoInterceptSync(): boolean;
  enqueueDownload(input: EnqueueDownloadInput): Promise<DownloadTaskSnapshot>;
  cancelDownload(id: string): Promise<boolean>;
  onTaskProgress(taskId: string, cb: (snapshot: DownloadTaskSnapshot) => void): Unsubscribe;
  notifyScriptReady(): void;
}

function buildBridge(): PanRuntimeBridge {
  return {
    getStoreSnapshotSync: (): Record<string, unknown> => {
      const result = ipcRenderer.sendSync('gm:snapshot') as unknown;
      return result && typeof result === 'object' ? (result as Record<string, unknown>) : {};
    },
    setValue: (key: string, value: unknown): void => {
      ipcRenderer.send('gm:set-value', { key, value });
    },
    deleteValue: (key: string): void => {
      ipcRenderer.send('gm:delete-value', { key });
    },
    setClipboard: (text: string): void => {
      ipcRenderer.send('gm:set-clipboard', String(text ?? ''));
    },
    openInTab: (url: string, opts?: { active?: boolean }): void => {
      ipcRenderer.send('gm:open-tab', {
        url: String(url ?? ''),
        active: opts?.active !== false
      });
    },
    closeSelf: (): void => {
      ipcRenderer.send('gm:close-self');
    },
    registerMenu: (id: string, title: string): void => {
      ipcRenderer.send('gm:register-menu', { id, title });
    },
    onTriggerMenu: (cb: (commandId: string) => void): Unsubscribe => {
      const listener = (_event: IpcRendererEvent, commandId: string): void => {
        cb(commandId);
      };
      ipcRenderer.on('gm:trigger-menu', listener);
      return () => {
        ipcRenderer.removeListener('gm:trigger-menu', listener);
      };
    },
    onStoreChanged: (cb: (change: GmStoreChangePayload) => void): Unsubscribe => {
      const listener = (_event: IpcRendererEvent, change: GmStoreChangePayload): void => {
        cb(change);
      };
      ipcRenderer.on('gm:changed', listener);
      return () => {
        ipcRenderer.removeListener('gm:changed', listener);
      };
    },
    xhrSend: (payload: GmXhrRequestPayload): void => {
      ipcRenderer.send('gm:xhr-send', payload);
    },
    xhrAbort: (requestId: string): void => {
      ipcRenderer.send('gm:xhr-abort', requestId);
    },
    onXhrEvent: (cb: (event: GmXhrEvent) => void): Unsubscribe => {
      const listener = (_event: IpcRendererEvent, event: GmXhrEvent): void => {
        cb(event);
      };
      ipcRenderer.on('gm:xhr-event', listener);
      return () => {
        ipcRenderer.removeListener('gm:xhr-event', listener);
      };
    },
    getAutoInterceptSync: (): boolean => {
      return Boolean(ipcRenderer.sendSync('gm:get-auto-intercept'));
    },
    enqueueDownload: (input: EnqueueDownloadInput): Promise<DownloadTaskSnapshot> =>
      ipcRenderer.invoke('gm:enqueue-download', input),
    cancelDownload: (id: string): Promise<boolean> => ipcRenderer.invoke('gm:cancel-download', id),
    onTaskProgress: (
      taskId: string,
      cb: (snapshot: DownloadTaskSnapshot) => void
    ): Unsubscribe => {
      const listener = (_event: IpcRendererEvent, snapshot: DownloadTaskSnapshot): void => {
        if (snapshot && snapshot.id === taskId) {
          cb(snapshot);
        }
      };
      ipcRenderer.on('gm:download-progress', listener);
      return () => {
        ipcRenderer.removeListener('gm:download-progress', listener);
      };
    },
    notifyScriptReady: (): void => {
      ipcRenderer.send('gm:script-ready');
    }
  };
}

// Single-use bootstrap factory: cleared immediately after a valid nonce claim.
let pendingFactory: (() => PanRuntimeBridge) | null = buildBridge;

contextBridge.exposeInMainWorld('__LINKSWIFT_BRIDGE_BOOTSTRAP__', {
  claim(nonce: unknown): PanRuntimeBridge | null {
    if (!pendingFactory || typeof nonce !== 'string' || nonce.length < 16) {
      return null;
    }
    const accepted = Boolean(ipcRenderer.sendSync('gm:claim-nonce', nonce));
    if (!accepted) {
      return null;
    }
    const factory = pendingFactory;
    pendingFactory = null;
    return factory();
  }
});
