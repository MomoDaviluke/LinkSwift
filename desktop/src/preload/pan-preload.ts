import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { GmXhrEvent, GmXhrRequestPayload } from '../main/pan/gm-xhr';
import type { LinkRefreshEvent } from '../main/pan/link-refresh';
import type { DownloadTaskSnapshot, EnqueueDownloadInput, Unsubscribe } from '../shared/types';
import { LinkRefreshEventBuffer } from './link-refresh-buffer';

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
  controlDownload(id: string, action: 'pause' | 'resume' | 'detach'): Promise<boolean>;
  onTaskProgress(taskId: string, cb: (snapshot: DownloadTaskSnapshot) => void): Unsubscribe;
  onLinkRefresh(taskId: string, cb: (event: LinkRefreshEvent) => void): Unsubscribe;
  notifyScriptReady(): void;
}

// Registered at preload load time: refresh outcomes can arrive before the page learns its taskId.
const linkRefreshEvents = new LinkRefreshEventBuffer();
ipcRenderer.on('gm:link-refresh-event', (_event, event: LinkRefreshEvent) => {
  if (event && typeof event.taskId === 'string') {
    linkRefreshEvents.accept(event);
  }
});

function buildBridge(initialSnapshot?: Record<string, unknown>): PanRuntimeBridge {
  let cachedInitialSnapshot = initialSnapshot;
  return {
    getStoreSnapshotSync: (): Record<string, unknown> => {
      if (cachedInitialSnapshot !== undefined) {
        const snapshot = cachedInitialSnapshot;
        cachedInitialSnapshot = undefined;
        return snapshot;
      }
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
    controlDownload: (id, action) => ipcRenderer.invoke('gm:control-download', id, action),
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
    onLinkRefresh: (
      taskId: string,
      cb: (event: LinkRefreshEvent) => void
    ): Unsubscribe => linkRefreshEvents.subscribe(taskId, cb),
    notifyScriptReady: (): void => {
      ipcRenderer.send('gm:script-ready');
    }
  };
}

// Single-use bootstrap factory: cleared immediately after a valid nonce claim.
let pendingFactory: ((initialSnapshot?: Record<string, unknown>) => PanRuntimeBridge) | null =
  buildBridge;

contextBridge.exposeInMainWorld('__LINKSWIFT_BRIDGE_BOOTSTRAP__', {
  claim(nonce: unknown): PanRuntimeBridge | null {
    if (!pendingFactory || typeof nonce !== 'string' || nonce.length < 16) {
      return null;
    }
    const rawResult = ipcRenderer.sendSync('gm:claim-nonce', nonce) as unknown;
    let accepted = false;
    let initialSnapshot: Record<string, unknown> | undefined;
    if (rawResult === true) {
      accepted = true;
    } else if (rawResult && typeof rawResult === 'object') {
      const record = rawResult as { accepted?: unknown; snapshot?: unknown };
      if (record.accepted === true) {
        accepted = true;
        if (record.snapshot && typeof record.snapshot === 'object') {
          initialSnapshot = record.snapshot as Record<string, unknown>;
        }
      }
    }
    if (!accepted) {
      return null;
    }
    const factory = pendingFactory;
    pendingFactory = null;
    return factory(initialSnapshot);
  }
});
