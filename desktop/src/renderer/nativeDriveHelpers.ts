import type {
  NativeBreadcrumb,
  NativeFileEntry,
  NativeFolderDownloadProgress
} from '../shared/types';

const MAX_WEBDAV_NAME_LENGTH = 48;
const MAX_WEBDAV_URL_LENGTH = 2048;
const MAX_WEBDAV_ROOT_PATH_LENGTH = 512;
const MAX_DECODE_PASSES = 3;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export interface WebDavDraft {
  name: string;
  baseUrl: string;
  rootPath: string;
  username: string;
  password: string;
  editingOrigin?: string;
  hasExistingPassword?: boolean;
}

const DIR_ID_DRIVER_IDS = new Set([
  'quark',
  'uc',
  'aliyun',
  'pan123',
  'tcloud',
  'mcloud',
  'xunlei',
  'guangya'
]);

export function driverUsesDirId(driverId: string): boolean {
  return DIR_ID_DRIVER_IDS.has(driverId);
}

export function normalizeBreadcrumbDirId(dirId: string | undefined): string | undefined {
  return dirId && dirId.length > 0 ? dirId : undefined;
}

export function toggleEntrySelection(
  selectedIds: ReadonlySet<string>,
  entryId: string
): Set<string> {
  const next = new Set(selectedIds);
  if (next.has(entryId)) {
    next.delete(entryId);
  } else {
    next.add(entryId);
  }
  return next;
}

export function selectAllDownloadable(items: readonly NativeFileEntry[]): Set<string> {
  const next = new Set<string>();
  for (const item of items) {
    if (!item.isDir && item.id) {
      next.add(item.id);
    }
  }
  return next;
}

export function getSelectedDownloadableEntries(
  items: readonly NativeFileEntry[],
  selectedIds: ReadonlySet<string>
): NativeFileEntry[] {
  if (selectedIds.size === 0 || items.length === 0) {
    return [];
  }
  return items.filter((item) => !item.isDir && selectedIds.has(item.id));
}

export function computeSelectedTotalBytes(entries: readonly NativeFileEntry[]): number {
  let total = 0;
  for (const entry of entries) {
    if (entry.isDir) continue;
    if (typeof entry.sizeBytes === 'number' && Number.isFinite(entry.sizeBytes) && entry.sizeBytes > 0) {
      total += entry.sizeBytes;
    }
  }
  return total;
}

export function pushDirBreadcrumb(
  trail: readonly NativeBreadcrumb[],
  entry: NativeFileEntry
): NativeBreadcrumb[] {
  const existingIdx = trail.findIndex(
    (crumb) =>
      (crumb.dirId !== undefined && crumb.dirId === entry.id) ||
      (crumb.dirId === undefined && crumb.path === entry.path)
  );
  if (existingIdx !== -1) {
    return trail.slice(0, existingIdx + 1).map((crumb) => ({ ...crumb }));
  }
  const nextCrumb: NativeBreadcrumb = {
    label: entry.name || '未命名目录',
    path: entry.path || '/',
    dirId: entry.id
  };
  return [...trail.map((crumb) => ({ ...crumb })), nextCrumb];
}

export function popBreadcrumbTo(
  trail: readonly NativeBreadcrumb[],
  index: number
): NativeBreadcrumb[] {
  if (trail.length === 0) {
    return [];
  }
  const clamped = Math.max(0, Math.min(Math.trunc(index), trail.length - 1));
  return trail.slice(0, clamped + 1).map((crumb) => ({ ...crumb }));
}

export function mergePaginatedEntries(
  existing: readonly NativeFileEntry[],
  incoming: readonly NativeFileEntry[]
): NativeFileEntry[] {
  if (incoming.length === 0) {
    return existing.slice();
  }
  const seen = new Set<string>();
  const merged: NativeFileEntry[] = [];
  for (const item of existing) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  for (const item of incoming) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

export interface FolderJobState {
  jobId: string;
  entryId: string;
  folderName: string;
  phase: 'expanding' | 'enqueueing';
  visitedDirs: number;
  filesFound: number;
  enqueued: number;
  totalFiles: number;
}

export type FolderJobMap = Record<string, FolderJobState>;

/** Registers a folder download job keyed by jobId so concurrent jobs never overwrite each other. */
export function upsertFolderJob(jobs: FolderJobMap, job: FolderJobState): FolderJobMap {
  return { ...jobs, [job.jobId]: job };
}

/** Applies a progress event to the matching job only; stale events for unknown jobs are ignored. */
export function updateFolderJobProgress(
  jobs: FolderJobMap,
  progress: NativeFolderDownloadProgress
): FolderJobMap {
  const current = jobs[progress.jobId];
  if (!current) {
    return jobs;
  }
  return {
    ...jobs,
    [progress.jobId]: {
      ...current,
      phase: progress.phase,
      visitedDirs: progress.visitedDirs,
      filesFound: progress.filesFound,
      enqueued: progress.enqueued,
      totalFiles: progress.totalFiles
    }
  };
}

/** Removes only the settled job, leaving every other in-flight folder job untouched. */
export function removeFolderJob(jobs: FolderJobMap, jobId: string): FolderJobMap {
  if (!jobs[jobId]) {
    return jobs;
  }
  const next = { ...jobs };
  delete next[jobId];
  return next;
}

function isUnsafeDecodedSegment(segment: string): boolean {
  return (
    segment === '.' ||
    segment === '..' ||
    segment.includes('/') ||
    segment.includes('\\') ||
    CONTROL_CHARS_RE.test(segment)
  );
}

function validateRootPath(rawRootPath: string): string | null {
  if (typeof rawRootPath !== 'string') {
    return '根目录路径格式无效';
  }
  if (rawRootPath.length > MAX_WEBDAV_ROOT_PATH_LENGTH) {
    return `根目录路径长度不能超过 ${MAX_WEBDAV_ROOT_PATH_LENGTH} 个字符`;
  }
  if (CONTROL_CHARS_RE.test(rawRootPath)) {
    return '根目录路径包含非法控制字符';
  }
  if (rawRootPath.includes('\\')) {
    return '根目录路径不能包含反斜杠';
  }

  const trimmed = rawRootPath.trim();
  if (!trimmed || trimmed === '/') {
    return null;
  }

  for (const segment of trimmed.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      return '根目录路径不允许包含上级目录跳转 (..)';
    }

    let firstDecoded: string;
    try {
      firstDecoded = decodeURIComponent(segment);
    } catch {
      return '根目录路径包含无效的百分比编码';
    }

    if (isUnsafeDecodedSegment(firstDecoded)) {
      return '根目录路径包含不安全的路径片段';
    }

    let probe = firstDecoded;
    for (let pass = 1; pass < MAX_DECODE_PASSES; pass++) {
      let next: string;
      try {
        next = decodeURIComponent(probe);
      } catch {
        break;
      }
      if (next === probe) break;
      if (isUnsafeDecodedSegment(next)) {
        return '根目录路径包含不安全的路径片段';
      }
      probe = next;
    }

    if (isUnsafeDecodedSegment(probe) || /%2e|%2f|%5c/i.test(probe)) {
      return '根目录路径包含不安全的路径片段';
    }
  }

  return null;
}

export function validateWebDavDraft(draft: WebDavDraft): string | null {
  if (typeof draft.name !== 'string') {
    return '挂载名称不能为空';
  }
  if (CONTROL_CHARS_RE.test(draft.name)) {
    return '挂载名称包含非法控制字符';
  }
  const trimmedName = draft.name.trim();
  if (trimmedName.length < 1 || trimmedName.length > MAX_WEBDAV_NAME_LENGTH) {
    return `挂载名称长度需在 1 到 ${MAX_WEBDAV_NAME_LENGTH} 个字符之间`;
  }

  if (typeof draft.baseUrl !== 'string') {
    return '服务器地址不能为空';
  }
  if (CONTROL_CHARS_RE.test(draft.baseUrl)) {
    return '服务器地址包含非法控制字符';
  }
  const trimmedUrl = draft.baseUrl.trim();
  if (!trimmedUrl || trimmedUrl.length > MAX_WEBDAV_URL_LENGTH) {
    return '服务器地址为空或过长';
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    return '请输入有效的服务器地址（以 http:// 或 https:// 开头）';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '服务器地址仅支持 http:// 或 https:// 协议';
  }
  if (parsed.username || parsed.password) {
    return '请勿在服务器地址中内嵌用户名或密码';
  }

  const rootError = validateRootPath(draft.rootPath);
  if (rootError) {
    return rootError;
  }

  if (CONTROL_CHARS_RE.test(draft.username || '')) {
    return '用户名包含非法控制字符';
  }
  if (CONTROL_CHARS_RE.test(draft.password || '')) {
    return '密码包含非法控制字符';
  }

  if (
    draft.editingOrigin &&
    draft.hasExistingPassword &&
    parsed.origin !== draft.editingOrigin &&
    draft.password.length === 0
  ) {
    return '修改服务器地址后请重新输入密码';
  }

  return null;
}
