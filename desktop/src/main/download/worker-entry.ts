import type { DownloadTelemetryPayload, EnqueueDownloadInput, UpdateTaskUrlInput } from '../../shared/types';
import { DownloadManager } from './download-manager';
import type {
  DownloadEngineInitConfig,
  IDownloadEngine,
  MainToWorkerMessage,
  WorkerRpcMethod,
  WorkerToMainMessage
} from './engine-interface';

export interface WorkerPortLike {
  on(event: 'message', listener: (eventOrData: unknown) => void): unknown;
  off?(event: 'message', listener: (eventOrData: unknown) => void): unknown;
  removeListener?(event: 'message', listener: (eventOrData: unknown) => void): unknown;
  postMessage(message: unknown): void;
  start?(): void;
}

const ALLOWED_RPC_METHODS = new Set<WorkerRpcMethod>([
  'enqueue',
  'pause',
  'resume',
  'retry',
  'updateUrlAndResume',
  'cancel',
  'remove',
  'list',
  'clearCompleted',
  'pauseAll',
  'resumeAll',
  'shutdown'
]);

function unwrapMessage(raw: unknown): unknown {
  if (isMainToWorkerMessage(raw)) {
    return raw;
  }
  if (raw && typeof raw === 'object' && 'data' in raw) {
    return (raw as { data: unknown }).data;
  }
  return raw;
}

function safePostMessage(port: WorkerPortLike, message: WorkerToMainMessage): void {
  try {
    port.postMessage(message);
  } catch {
    // Parent port may already be closed or disconnected
  }
}

function isMainToWorkerMessage(value: unknown): value is MainToWorkerMessage {
  if (!value || typeof value !== 'object') return false;
  const type = (value as { type?: unknown }).type;
  return type === 'init' || type === 'rpc-req' || type === 'settings' || type === 'log-link';
}

function extractErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  return undefined;
}

async function dispatchRpc(
  manager: IDownloadEngine,
  method: WorkerRpcMethod,
  args: unknown[]
): Promise<unknown> {
  switch (method) {
    case 'enqueue':
      return manager.enqueue(
        args[0] as EnqueueDownloadInput,
        args[1] as 'direct' | 'script' | 'browser' | undefined,
        args[2] as string | undefined
      );
    case 'pause':
      return manager.pause(args[0] as string);
    case 'resume':
      return manager.resume(args[0] as string);
    case 'retry':
      return manager.retry(args[0] as string);
    case 'updateUrlAndResume':
      return manager.updateUrlAndResume(args[0] as UpdateTaskUrlInput);
    case 'cancel':
      return manager.cancel(args[0] as string);
    case 'remove':
      return manager.remove(args[0] as string, args[1] as boolean | undefined);
    case 'list':
      return manager.list();
    case 'clearCompleted':
      return manager.clearCompleted();
    case 'pauseAll':
      return manager.pauseAll();
    case 'resumeAll':
      return manager.resumeAll();
    case 'shutdown':
      return manager.shutdown();
  }
}

export function attachWorkerPort(
  port: WorkerPortLike,
  createManager: (
    config: DownloadEngineInitConfig,
    onTelemetry: (payload: DownloadTelemetryPayload) => void
  ) => IDownloadEngine = (config, onTelemetry) =>
    new DownloadManager({
      ...config,
      onTelemetry
    })
): { dispose: () => void } {
  let manager: IDownloadEngine | null = null;
  let disposed = false;

  const post = (message: WorkerToMainMessage): void => {
    if (disposed) return;
    safePostMessage(port, message);
  };

  const onMessage = (raw: unknown): void => {
    if (disposed) return;
    const unwrapped = unwrapMessage(raw);
    if (!isMainToWorkerMessage(unwrapped)) return;

    if (unwrapped.type === 'init') {
      if (manager) {
        post({ type: 'ready', tasks: manager.list() });
        return;
      }
      try {
        manager = createManager(unwrapped.config, (payload) => {
          post({ type: 'telemetry', payload });
        });
        post({ type: 'ready', tasks: manager.list() });
      } catch (err) {
        manager = null;
        post({
          type: 'init-error',
          error: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }

    if (unwrapped.type === 'settings') {
      manager?.updateSettings(unwrapped.patch);
      return;
    }

    if (unwrapped.type === 'log-link') {
      manager?.logLink?.(unwrapped.trace, unwrapped.outcome);
      return;
    }

    if (unwrapped.type === 'rpc-req') {
      const { id, method, args } = unwrapped;
      if (!manager) {
        post({
          type: 'rpc-res',
          id,
          ok: false,
          error: 'Download worker is not initialized',
          code: 'NOT_INITIALIZED'
        });
        return;
      }
      if (!ALLOWED_RPC_METHODS.has(method)) {
        post({
          type: 'rpc-res',
          id,
          ok: false,
          error: `Unsupported RPC method: ${String(method)}`,
          code: 'METHOD_NOT_ALLOWED'
        });
        return;
      }

      const activeManager = manager;
      const safeArgs = Array.isArray(args) ? args : [];
      void Promise.resolve()
        .then(() => dispatchRpc(activeManager, method, safeArgs))
        .then(
          (result) => {
            post({ type: 'rpc-res', id, ok: true, result });
          },
          (err: unknown) => {
            post({
              type: 'rpc-res',
              id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
              code: extractErrorCode(err)
            });
          }
        );
    }
  };

  port.on('message', onMessage);
  port.start?.();

  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (typeof port.off === 'function') {
        port.off('message', onMessage);
      } else if (typeof port.removeListener === 'function') {
        port.removeListener('message', onMessage);
      }
    }
  };
}

const electronParentPort = (process as NodeJS.Process & { parentPort?: WorkerPortLike }).parentPort;
if (electronParentPort) {
  attachWorkerPort(electronParentPort);
}
