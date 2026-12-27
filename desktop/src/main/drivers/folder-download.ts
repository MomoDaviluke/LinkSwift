import { isAbsolute, relative, resolve, sep } from 'node:path';
import { sanitizeFilename } from '../../shared/format';
import type {
  NativeFileEntry,
  NativeFolderTruncationReason,
  NativeListDirOptions,
  NativeListDirResult
} from '../../shared/types';
import { DriverError, type PanDriver } from './types';

export const FOLDER_DOWNLOAD_DEFAULTS = {
  maxDepth: 8,
  maxFiles: 500,
  maxPagesPerDir: 50
} as const;

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const UNSAFE_SUBDIR_SEGMENT_RE = /[\x00-\x1f\x7f<>:"|?*]/;
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export class FolderDownloadAbortedError extends Error {
  readonly code = 'ABORTED' as const;

  constructor(message = '文件夹下载已取消') {
    super(message);
    this.name = 'FolderDownloadAbortedError';
  }
}

export interface FolderDownloadProgress {
  phase: 'expanding' | 'enqueueing';
  visitedDirs: number;
  filesFound: number;
  enqueued: number;
  totalFiles: number;
}

export interface FolderDownloadOptions {
  maxDepth?: number;
  maxFiles?: number;
  maxPagesPerDir?: number;
  pageSize?: number;
  signal?: AbortSignal;
  /** Directory ids already visited before this walk starts (cycle protection seed). */
  visitedDirIds?: Iterable<string>;
  onProgress?: (progress: FolderDownloadProgress) => void;
}

export interface FolderPlanFile {
  entry: NativeFileEntry;
  filename: string;
  /** Normalized, sanitized relative subdirectory ('host'/'2024/day 1'), '' for the root folder. */
  relativeSubdir: string;
  /** `relativeSubdir/filename` or just `filename` for root-level files. */
  relativePath: string;
  sizeBytes: number;
}

export interface FolderDownloadPlan {
  driverId: string;
  rootEntry: NativeFileEntry;
  files: FolderPlanFile[];
  totalBytes: number;
  dirsVisited: number;
  emptyDirs: number;
  skippedDirs: number;
  skippedByCycle: number;
  skippedByDepth: number;
  skippedByFileLimit: number;
  truncated: boolean;
  truncationReasons: NativeFolderTruncationReason[];
  warnings: string[];
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new FolderDownloadAbortedError();
  }
}

function normalizeLimit(
  raw: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

function toSafeSize(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

function normalizePathKey(rawPath: string): string {
  let normalized = rawPath.trim().replace(/\\/g, '/');
  normalized = normalized.replace(/\/{2,}/g, '/');
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/g, '');
  }
  // Keep the original case: case-sensitive servers (e.g. Linux WebDAV) can
  // legitimately host both `Media` and `media` as distinct directories.
  return normalized;
}

/**
 * Sanitizes a single folder/file name segment against path traversal, Windows
 * illegal characters, reserved device names (CON/NUL/...), trailing dots/spaces,
 * and overlong names. Never returns '.', '..', or a value containing separators.
 */
export function sanitizeFolderSegment(raw: unknown, fallback = 'unnamed'): string {
  const safeFallback = typeof fallback === 'string' && fallback.trim() ? fallback : 'unnamed';
  if (typeof raw !== 'string') {
    return safeFallback;
  }
  const withoutControls = raw.replace(CONTROL_CHARS_RE, '_');
  // sanitizeFilename keeps only the last path component, so '../x' and 'a/b' cannot escape.
  const candidate = sanitizeFilename(withoutControls, safeFallback);
  if (!candidate || candidate === '.' || candidate === '..') {
    return safeFallback;
  }
  return candidate;
}

/**
 * Resolves `relativeSubdir` under `baseDir` with defense-in-depth checks so the
 * returned path can never escape the chosen save root.
 */
export function resolveFolderSubdirPath(baseDir: string, relativeSubdir: string): string {
  if (typeof baseDir !== 'string' || !baseDir.trim()) {
    throw new Error('保存根目录无效');
  }
  const base = resolve(baseDir);
  const raw = typeof relativeSubdir === 'string' ? relativeSubdir : '';
  if (!raw) {
    return base;
  }
  if (raw.includes('\\') || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    throw new Error('文件夹子目录路径不合法');
  }
  const segments = raw.split('/');
  for (const segment of segments) {
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      UNSAFE_SUBDIR_SEGMENT_RE.test(segment)
    ) {
      throw new Error('文件夹子目录路径不合法');
    }
    if (/[. ]$/.test(segment)) {
      throw new Error('文件夹子目录路径不合法');
    }
    const baseName = segment.split('.')[0].trim();
    if (WINDOWS_RESERVED_NAME_RE.test(baseName)) {
      throw new Error('文件夹子目录路径包含 Windows 保留设备名');
    }
  }
  const target = resolve(base, ...segments);
  const rel = relative(base, target);
  if (rel === '') {
    return base;
  }
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('文件夹子目录路径超出保存根目录');
  }
  return target;
}

function isValidNativeEntry(raw: unknown, driverId: string): raw is NativeFileEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return false;
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id !== 'string' || !rec.id.trim()) return false;
  if (typeof rec.name !== 'string' || !rec.name.trim()) return false;
  if (typeof rec.path !== 'string' || !rec.path.trim()) return false;
  if (typeof rec.isDir !== 'boolean') return false;
  if (rec.driverId !== undefined && rec.driverId !== driverId) return false;
  return true;
}

interface DirListingLimits {
  maxPagesPerDir: number;
  pageSize?: number;
}

interface DirListingResult {
  entries: NativeFileEntry[];
  pagesRead: number;
  truncatedByPages: boolean;
}

async function listDirectoryEntries(
  driver: PanDriver,
  dirEntry: NativeFileEntry,
  limits: DirListingLimits,
  signal?: AbortSignal
): Promise<DirListingResult> {
  const collected: NativeFileEntry[] = [];
  const seenIdentities = new Set<string>();
  const seenCursors = new Set<string>();
  let page = 1;
  let cursor: string | undefined;
  let pagesRead = 0;

  for (let pageCount = 0; pageCount < limits.maxPagesPerDir; pageCount++) {
    throwIfAborted(signal);
    const request: NativeListDirOptions = {
      path: dirEntry.path || '/',
      ...(dirEntry.id && !CONTROL_CHARS_RE.test(dirEntry.id) ? { dirId: dirEntry.id.trim() } : {}),
      page,
      ...(cursor ? { cursor } : {}),
      ...(limits.pageSize ? { pageSize: limits.pageSize } : {}),
      orderBy: 'name',
      orderDir: 'asc'
    };

    let result: NativeListDirResult | undefined;
    try {
      result = await driver.listDir(request);
    } catch (err) {
      if (err instanceof FolderDownloadAbortedError) throw err;
      throw err;
    }
    throwIfAborted(signal);
    pagesRead = pageCount + 1;

    const items = Array.isArray(result?.items) ? result.items : [];
    for (const rawItem of items) {
      if (!isValidNativeEntry(rawItem, driver.id)) continue;
      const identity = `${rawItem.isDir ? 'd' : 'f'}:${rawItem.id || rawItem.path}`;
      if (seenIdentities.has(identity)) continue;
      seenIdentities.add(identity);
      collected.push(rawItem);
    }

    if (!result || result.hasMore !== true) {
      return { entries: collected, pagesRead, truncatedByPages: false };
    }

    const nextPage =
      typeof result.nextPage === 'number' &&
      Number.isFinite(result.nextPage) &&
      Math.floor(result.nextPage) > page
        ? Math.floor(result.nextPage)
        : undefined;
    const nextCursor =
      typeof result.nextCursor === 'string' && result.nextCursor.trim().length > 0
        ? result.nextCursor.trim()
        : undefined;

    if (nextPage !== undefined) {
      page = nextPage;
      if (nextCursor) {
        cursor = nextCursor;
      }
    } else if (nextCursor && nextCursor !== cursor && !seenCursors.has(nextCursor)) {
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    } else if (!nextCursor) {
      // Some drivers only flag hasMore without tokens; fall back to incrementing the page.
      page += 1;
    } else {
      // Pagination tokens stopped advancing; stopping prevents an infinite request loop.
      return { entries: collected, pagesRead, truncatedByPages: true };
    }
  }

  return { entries: collected, pagesRead, truncatedByPages: true };
}

interface PendingDir {
  entry: NativeFileEntry;
  relativeSubdir: string;
  depth: number;
}

/**
 * Recursively expands a cloud-drive folder into a bounded, sanitized list of
 * files ready to be handed to DownloadManager. Supports every driver whose
 * `capabilities.browse === true` (all native pan drives plus WebDAV mounts).
 */
export async function planFolderDownload(
  driver: PanDriver,
  rootEntry: NativeFileEntry,
  options: FolderDownloadOptions = {}
): Promise<FolderDownloadPlan> {
  if (
    !driver ||
    typeof driver.listDir !== 'function' ||
    !driver.capabilities ||
    driver.capabilities.browse !== true
  ) {
    throw new DriverError('UNSUPPORTED', '当前驱动不支持原生文件夹递归下载', {
      retryable: false
    });
  }
  if (!rootEntry || typeof rootEntry !== 'object' || typeof rootEntry.isDir !== 'boolean') {
    throw new DriverError('INVALID_PATH', '文件夹条目格式无效', { retryable: false });
  }
  if (!rootEntry.isDir) {
    throw new DriverError('INVALID_PATH', '仅支持对文件夹执行递归下载', { retryable: false });
  }
  if (!rootEntry.id || !rootEntry.id.trim() || !rootEntry.path || !rootEntry.path.trim()) {
    throw new DriverError('INVALID_PATH', '文件夹标识或路径无效', { retryable: false });
  }

  const signal = options?.signal;
  throwIfAborted(signal);

  const maxDepth = normalizeLimit(
    options.maxDepth,
    FOLDER_DOWNLOAD_DEFAULTS.maxDepth,
    0,
    64
  );
  const maxFiles = normalizeLimit(options.maxFiles, FOLDER_DOWNLOAD_DEFAULTS.maxFiles, 1, 5000);
  const maxPagesPerDir = normalizeLimit(
    options.maxPagesPerDir,
    FOLDER_DOWNLOAD_DEFAULTS.maxPagesPerDir,
    1,
    1000
  );
  const pageSize =
    typeof options.pageSize === 'number' &&
    Number.isFinite(options.pageSize) &&
    options.pageSize >= 1
      ? Math.min(200, Math.floor(options.pageSize))
      : undefined;

  const driverId = (driver.id || rootEntry.driverId || 'unknown').trim() || 'unknown';

  const visitedIds = new Set<string>();
  const visitedPaths = new Set<string>();
  if (options.visitedDirIds) {
    for (const rawId of options.visitedDirIds) {
      if (typeof rawId === 'string' && rawId.trim()) {
        visitedIds.add(rawId.trim());
      }
    }
  }
  const markVisited = (entry: NativeFileEntry): void => {
    if (entry.id) visitedIds.add(entry.id.trim());
    if (entry.path) visitedPaths.add(normalizePathKey(entry.path));
  };
  const wasVisited = (entry: NativeFileEntry): boolean => {
    if (entry.id?.trim()) return visitedIds.has(entry.id.trim());
    if (entry.path && visitedPaths.has(normalizePathKey(entry.path))) return true;
    return false;
  };
  markVisited(rootEntry);

  const files: FolderPlanFile[] = [];
  const reasonSet = new Set<NativeFolderTruncationReason>();
  let totalBytes = 0;
  let dirsVisited = 0;
  let emptyDirs = 0;
  let skippedDirs = 0;
  let skippedByCycle = 0;
  let skippedByDepth = 0;
  let skippedByFileLimit = 0;

  const queue: PendingDir[] = [{ entry: rootEntry, relativeSubdir: '', depth: 0 }];
  let queueCursor = 0;
  let fileLimitHit = false;

  while (queueCursor < queue.length) {
    throwIfAborted(signal);
    if (files.length >= maxFiles) {
      reasonSet.add('max-files');
      fileLimitHit = true;
      break;
    }

    const current = queue[queueCursor++];
    dirsVisited += 1;

    const listing = await listDirectoryEntries(
      driver,
      current.entry,
      { maxPagesPerDir, pageSize },
      signal
    );
    if (listing.truncatedByPages) {
      reasonSet.add('max-pages');
    }
    if (listing.entries.length === 0 && !listing.truncatedByPages) {
      emptyDirs += 1;
    }

    for (const item of listing.entries) {
      throwIfAborted(signal);
      if (item.isDir) {
        if (files.length >= maxFiles) {
          reasonSet.add('max-files');
          fileLimitHit = true;
          skippedByFileLimit += 1;
          skippedDirs += 1;
          continue;
        }
        const nextDepth = current.depth + 1;
        if (nextDepth > maxDepth) {
          skippedByDepth += 1;
          skippedDirs += 1;
          reasonSet.add('max-depth');
          continue;
        }
        if (wasVisited(item)) {
          skippedByCycle += 1;
          skippedDirs += 1;
          continue;
        }
        const segment = sanitizeFolderSegment(item.name, `folder-${nextDepth}`);
        const relativeSubdir = current.relativeSubdir
          ? `${current.relativeSubdir}/${segment}`
          : segment;
        markVisited(item);
        queue.push({ entry: item, relativeSubdir, depth: nextDepth });
        continue;
      }

      if (files.length >= maxFiles) {
        reasonSet.add('max-files');
        fileLimitHit = true;
        continue;
      }
      const filename = sanitizeFolderSegment(item.name, `file-${files.length + 1}`);
      const relativePath = current.relativeSubdir
        ? `${current.relativeSubdir}/${filename}`
        : filename;
      const sizeBytes = toSafeSize(item.sizeBytes);
      files.push({
        entry: item,
        filename,
        relativeSubdir: current.relativeSubdir,
        relativePath,
        sizeBytes
      });
      totalBytes += sizeBytes;
    }

    options.onProgress?.({
      phase: 'expanding',
      visitedDirs: dirsVisited,
      filesFound: files.length,
      enqueued: 0,
      totalFiles: files.length
    });
  }

  const remainingQueuedDirs = queue.length - queueCursor;
  if (remainingQueuedDirs > 0) {
    // Any directory left unvisited after the file cap tripped is reported as skipped.
    reasonSet.add('max-files');
    fileLimitHit = true;
    skippedByFileLimit += remainingQueuedDirs;
    skippedDirs += remainingQueuedDirs;
    queue.length = queueCursor;
  }
  if (fileLimitHit && !reasonSet.has('max-files')) {
    reasonSet.add('max-files');
  }

  const truncationReasons = Array.from(reasonSet);
  const warnings: string[] = [];
  if (reasonSet.has('max-files')) {
    warnings.push(`已达到单次展开文件数上限（${maxFiles} 个），其余文件未包含在本次下载中`);
  }
  if (reasonSet.has('max-depth')) {
    warnings.push(`已达到最大目录深度（${maxDepth} 层），更深层目录已跳过`);
  }
  if (reasonSet.has('max-pages')) {
    warnings.push(`部分目录分页数量超过上限（每目录最多 ${maxPagesPerDir} 页），后续条目未展开`);
  }
  if (skippedByCycle > 0) {
    warnings.push(`检测到环状或重复目录，已跳过 ${skippedByCycle} 个目录以避免死循环`);
  }
  if (skippedByFileLimit > 0 && !reasonSet.has('max-files')) {
    warnings.push(`已达到单次展开文件数上限（${maxFiles} 个），已跳过 ${skippedByFileLimit} 个目录`);
  }

  return {
    driverId,
    rootEntry,
    files,
    totalBytes,
    dirsVisited,
    emptyDirs,
    skippedDirs,
    skippedByCycle,
    skippedByDepth,
    skippedByFileLimit,
    truncated: truncationReasons.length > 0,
    truncationReasons,
    warnings
  };
}
