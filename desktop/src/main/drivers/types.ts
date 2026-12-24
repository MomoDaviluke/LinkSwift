import type {
  DownloadSourceRef,
  DriverAuthStatus,
  DriverCapabilities,
  NativeFileEntry,
  NativeListDirOptions,
  NativeListDirResult,
  NativeShareResolveResult,
  PanId
} from '../../shared/types';

export type DriverErrorCode =
  | 'AUTH_REQUIRED'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'INVALID_PATH'
  | 'INVALID_RESPONSE'
  | 'RATE_LIMITED'
  | 'NETWORK'
  | 'UNSUPPORTED'
  | 'UPSTREAM';

const DEFAULT_ERROR_MESSAGES: Record<DriverErrorCode, string> = {
  AUTH_REQUIRED: '需要登录后才能继续操作',
  NOT_FOUND: '未找到目标文件或目录',
  FORBIDDEN: '无权限访问该资源',
  INVALID_PATH: '目录或文件路径不合法',
  INVALID_RESPONSE: '服务端返回数据异常',
  RATE_LIMITED: '请求过于频繁，请稍后重试',
  NETWORK: '网络请求失败，请检查连接后重试',
  UNSUPPORTED: '当前驱动暂不支持此操作',
  UPSTREAM: '网盘服务暂时不可用，请稍后重试'
};

const RETRYABLE_ERROR_CODES = new Set<DriverErrorCode>(['RATE_LIMITED', 'NETWORK', 'UPSTREAM']);

export class DriverError extends Error {
  readonly code: DriverErrorCode;
  readonly retryable: boolean;

  constructor(code: DriverErrorCode, message?: string, options?: { retryable?: boolean }) {
    super(message && message.trim().length > 0 ? message : DEFAULT_ERROR_MESSAGES[code]);
    this.name = 'DriverError';
    this.code = code;
    this.retryable = options?.retryable ?? RETRYABLE_ERROR_CODES.has(code);
  }
}

export interface ResolvedDownloadLink {
  url: string;
  filename: string;
  sizeBytes?: number;
  headers: Record<string, string>;
  mirrorUrls?: string[];
  sourceRef?: DownloadSourceRef;
  panId?: PanId;
}

export interface DriverFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type DriverFetch = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<DriverFetchResponse>;

export interface PanDriver {
  readonly id: string;
  readonly panId?: PanId;
  readonly mountId?: string;
  readonly name: string;
  readonly capabilities: DriverCapabilities;
  getAuthStatus(): Promise<DriverAuthStatus>;
  listDir(options?: NativeListDirOptions): Promise<NativeListDirResult>;
  getDownloadLink(entry: NativeFileEntry): Promise<ResolvedDownloadLink>;
  resolveShare?(url: string, password?: string): Promise<NativeShareResolveResult>;
  logout?(): Promise<boolean>;
}
