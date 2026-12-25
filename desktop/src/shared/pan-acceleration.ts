import { MAX_DOWNLOAD_THREADS } from './format';
import { PANS } from './pans';
import type { DownloadSourceRef, DownloadTaskSnapshot, EnqueueDownloadInput, PanId } from './types';

/**
 * Per-netdisk client-side acceleration profile.
 *
 * `threads` is the target ceiling handed to the existing adaptive controller; it is not an
 * immediate burst. Download headers are only filled when the caller did not provide a non-empty
 * value, so an explicit value captured from the page or supplied by the user always wins.
 */
export interface PanAccelerationPolicy {
  panId: PanId;
  threads: number;
  userAgent?: string;
  referer?: string;
  acceptLanguage?: string;
  extraHeaders?: Readonly<Record<string, string>>;
}

const QUARK_DOWNLOAD_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 QuarkPC/6.9.7.761 QuarkCloudDrivePC/6.9.7.761 quark-cloud-drive/2.5.40';
const UC_DOWNLOAD_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) uc-cloud-drive/1.8.8 Chrome/100.0.4896.160 Electron/18.3.5.16-b62cf9c50d Safari/537.36 Channel/ucpan_other_ch';
const GUANGYA_DOWNLOAD_UA =
  'Mozilla/5.0 (Linux; Android) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/34.0.1847.131 Safari/537.36';

export const PAN_ACCELERATION_POLICIES: Record<PanId, PanAccelerationPolicy> = {
  baidu: { panId: 'baidu', threads: 32, userAgent: 'pan.baidu.com' },
  quark: { panId: 'quark', threads: 48, userAgent: QUARK_DOWNLOAD_UA },
  aliyun: { panId: 'aliyun', threads: 32, referer: 'https://www.alipan.com/' },
  uc: {
    panId: 'uc',
    // Aligned with Quark's 48-thread ceiling: UC shares the same cloud-drive API family and the
    // value is only an adaptive ceiling (starts at 12, backs off immediately on 403/429/resets).
    threads: 48,
    userAgent: UC_DOWNLOAD_UA,
    extraHeaders: {
      'Sec-Ch-Ua': '"Not=A?Brand";v="99", "Chromium";v="100", "Google Chrome";v="100"'
    }
  },
  guangya: { panId: 'guangya', threads: 24, userAgent: GUANGYA_DOWNLOAD_UA },
  pan123: { panId: 'pan123', threads: 24 },
  xunlei: { panId: 'xunlei', threads: 24 },
  mcloud: { panId: 'mcloud', threads: 24 },
  tcloud: { panId: 'tcloud', threads: 24 },
  lanzou: { panId: 'lanzou', threads: 16, acceptLanguage: 'zh-CN,zh;q=0.9' }
};

const VALID_PAN_IDS = new Set<string>(PANS.map((pan) => pan.id));
const BAIDU_FILE_ID_PATTERN = /^\d{1,24}$/;
const PAN123_FILE_ID_PATTERN = /^\d{1,32}$/;
const TCLOUD_FILE_ID_PATTERN = /^-?\d{1,32}$/;
const ALNUM_FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MCLOUD_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const MCLOUD_MAX_ID_LENGTH = 128;

const AUTO_REFRESH_DRIVE_PANS = new Set<PanId>([
  'baidu',
  'quark',
  'uc',
  'aliyun',
  'pan123',
  'tcloud',
  'mcloud',
  'xunlei',
  'guangya'
]);

export function isValidSourceFileId(panId: PanId, fileId: string): boolean {
  if (!fileId) return false;
  switch (panId) {
    case 'baidu':
      return BAIDU_FILE_ID_PATTERN.test(fileId);
    case 'pan123':
      return PAN123_FILE_ID_PATTERN.test(fileId);
    case 'tcloud':
      return TCLOUD_FILE_ID_PATTERN.test(fileId);
    case 'mcloud':
      if (fileId.length > MCLOUD_MAX_ID_LENGTH) return false;
      if (MCLOUD_CONTROL_CHARS_RE.test(fileId) || fileId.includes('\\') || fileId.includes('/')) {
        return false;
      }
      return fileId !== '.' && fileId !== '..';
    default:
      return ALNUM_FILE_ID_PATTERN.test(fileId);
  }
}

export function getPanAccelerationPolicy(panId: PanId | undefined): PanAccelerationPolicy | undefined {
  return panId ? PAN_ACCELERATION_POLICIES[panId] : undefined;
}

export function getPanDownloadUserAgent(panId: PanId | undefined): string | undefined {
  return getPanAccelerationPolicy(panId)?.userAgent;
}

/**
 * Fill missing/blank per-pan request headers. Existing non-empty values (matched
 * case-insensitively) always win; the input object is never mutated.
 */
export function applyPanHeaderDefaults(
  headers: Record<string, string>,
  panId: PanId | undefined
): Record<string, string> {
  const out: Record<string, string> = { ...headers };
  const policy = getPanAccelerationPolicy(panId);
  if (!policy) return out;

  const fields: Array<[string, string | undefined]> = [
    ['User-Agent', policy.userAgent],
    ['Referer', policy.referer],
    ['Accept-Language', policy.acceptLanguage],
    ...Object.entries(policy.extraHeaders ?? {})
  ];

  for (const [name, value] of fields) {
    if (!value) continue;
    const existingKey = Object.keys(out).find((key) => key.toLowerCase() === name.toLowerCase());
    if (existingKey !== undefined) {
      const current = out[existingKey];
      const hasValue = typeof current === 'string' ? current.trim() !== '' : current != null;
      if (hasValue) continue;
      out[existingKey] = value;
    } else {
      out[name] = value;
    }
  }
  return out;
}

/**
 * Fill missing per-pan headers and choose the target concurrency ceiling.
 * Returns a new input object; the caller's object and headers are never mutated.
 */
export function applyPanAcceleration(
  input: EnqueueDownloadInput,
  fallbackDefaultThreads?: number
): EnqueueDownloadInput {
  const policy = getPanAccelerationPolicy(input.panId);
  if (!policy) return input;

  const fallback =
    typeof fallbackDefaultThreads === 'number' && Number.isFinite(fallbackDefaultThreads)
      ? Math.max(1, Math.floor(fallbackDefaultThreads))
      : 0;
  const targetThreads = Math.min(MAX_DOWNLOAD_THREADS, Math.max(fallback, policy.threads));
  const threads =
    typeof input.threads === 'number' && Number.isFinite(input.threads) ? input.threads : targetThreads;

  const out: EnqueueDownloadInput = { ...input, threads };
  if (input.headers !== undefined || policy.userAgent || policy.referer || policy.acceptLanguage || policy.extraHeaders) {
    out.headers = applyPanHeaderDefaults(input.headers ?? {}, input.panId);
  }
  return out;
}

/** Only Baidu "my drive" files carry enough non-secret context for BaiduLinkRefreshProvider. */
export function canAutoRefreshBaiduTask(
  task: Pick<DownloadTaskSnapshot, 'panId' | 'sourceRef'>
): boolean {
  return (
    task.panId === 'baidu' &&
    task.sourceRef?.panId === 'baidu' &&
    task.sourceRef.scope === 'drive' &&
    isValidSourceFileId('baidu', task.sourceRef.fileId)
  );
}

/** Drive-scoped tasks on any native cloud driver carry enough non-secret context for auto-refresh. */
export function canAutoRefreshDriverTask(
  task: Pick<DownloadTaskSnapshot, 'panId' | 'sourceRef'>
): boolean {
  if (!task.panId || !AUTO_REFRESH_DRIVE_PANS.has(task.panId)) return false;
  if (!task.sourceRef || task.sourceRef.panId !== task.panId) return false;
  if (task.sourceRef.scope !== 'drive') return false;
  return isValidSourceFileId(task.panId, task.sourceRef.fileId);
}

/**
 * Validate the optional, non-secret origin reference used for link refresh.
 * Invalid optional metadata is dropped rather than failing the download.
 */
export function sanitizeDownloadSourceRef(raw: unknown, expectedPanId?: PanId): DownloadSourceRef | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.panId !== 'string' || !VALID_PAN_IDS.has(rec.panId)) return undefined;
  const panId = rec.panId as PanId;
  if (expectedPanId && panId !== expectedPanId) return undefined;
  if (rec.scope !== 'drive' && rec.scope !== 'share') return undefined;

  const fileId =
    typeof rec.fileId === 'string'
      ? rec.fileId
      : typeof rec.fileId === 'number' && Number.isSafeInteger(rec.fileId) && rec.fileId >= 0
        ? String(rec.fileId)
        : undefined;
  if (!fileId || !isValidSourceFileId(panId, fileId)) return undefined;
  return { panId, fileId, scope: rec.scope };
}
