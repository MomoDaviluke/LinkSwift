import type {
  DownloadTaskSnapshot,
  DownloadTelemetryPayload,
  EnqueueDownloadInput,
  UpdateTaskUrlInput
} from '../../shared/types';
import type { LinkTrace, linkResult } from '../pan/link-diagnostics';

export type LinkOutcome = ReturnType<typeof linkResult>;

export interface DownloadManagerSettingsPatch {
  defaultDownloadDir?: string;
  defaultThreads?: number;
  maxConcurrentTasks?: number;
  speedLimitBps?: number;
  adaptiveConcurrency?: boolean;
  archiveByPan?: boolean;
}

export interface IDownloadEngine {
  enqueue(
    input: EnqueueDownloadInput,
    source?: 'direct' | 'script' | 'browser',
    operation?: string
  ): Promise<DownloadTaskSnapshot>;
  pause(id: string): Promise<boolean>;
  resume(id: string): Promise<boolean>;
  retry(id: string): Promise<boolean>;
  updateUrlAndResume(input: UpdateTaskUrlInput): Promise<DownloadTaskSnapshot | null>;
  cancel(id: string): Promise<boolean>;
  remove(id: string, deleteFile?: boolean): Promise<boolean>;
  list(): DownloadTaskSnapshot[];
  clearCompleted(): Promise<number>;
  updateSettings(settings: DownloadManagerSettingsPatch): void;
  logLink?(trace: LinkTrace, outcome: LinkOutcome): void;
  pauseAll(): Promise<number>;
  resumeAll(): Promise<number>;
  shutdown(): Promise<void>;
}

export interface DownloadEngineInitConfig {
  stateFilePath: string;
  stateKey?: string;
  logDir?: string;
  defaultDownloadDir: string;
  defaultThreads: number;
  maxConcurrentTasks: number;
  speedLimitBps: number;
  adaptiveConcurrency: boolean;
  archiveByPan?: boolean;
}

export type WorkerRpcMethod =
  | 'enqueue'
  | 'pause'
  | 'resume'
  | 'retry'
  | 'updateUrlAndResume'
  | 'cancel'
  | 'remove'
  | 'list'
  | 'clearCompleted'
  | 'pauseAll'
  | 'resumeAll'
  | 'shutdown';

export type MainToWorkerMessage =
  | { type: 'init'; config: DownloadEngineInitConfig }
  | { type: 'rpc-req'; id: number; method: WorkerRpcMethod; args: unknown[] }
  | { type: 'settings'; patch: DownloadManagerSettingsPatch }
  | { type: 'log-link'; trace: LinkTrace; outcome: LinkOutcome };

export type WorkerToMainMessage =
  | { type: 'ready'; tasks: DownloadTaskSnapshot[] }
  | { type: 'init-error'; error: string }
  | { type: 'telemetry'; payload: DownloadTelemetryPayload }
  | { type: 'rpc-res'; id: number; ok: true; result: unknown }
  | { type: 'rpc-res'; id: number; ok: false; error: string; code?: string };
