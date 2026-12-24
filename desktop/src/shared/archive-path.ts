import { sanitizeFilename } from './format';
import { PANS } from './pans';
import type { PanId } from './types';

export const DEFAULT_ARCHIVE_SUBDIR = '直链下载';

function sanitizeArchiveSegment(raw: string): string {
  const safe = sanitizeFilename(raw, DEFAULT_ARCHIVE_SUBDIR);
  if (!safe || safe === '.' || safe === '..' || /[\\/]/.test(safe)) {
    return DEFAULT_ARCHIVE_SUBDIR;
  }
  return safe;
}

const PAN_ARCHIVE_DIR_MAP = new Map<PanId, string>(
  PANS.map((pan) => [pan.id, sanitizeArchiveSegment(pan.name)])
);

export function getArchiveSubdirName(panId?: PanId): string {
  if (typeof panId !== 'string' || !panId) {
    return DEFAULT_ARCHIVE_SUBDIR;
  }
  return PAN_ARCHIVE_DIR_MAP.get(panId) ?? DEFAULT_ARCHIVE_SUBDIR;
}

export function resolveArchiveSaveDir(
  baseDir: string,
  panId: PanId | undefined,
  archiveByPan: boolean
): string {
  if (!archiveByPan || typeof baseDir !== 'string') {
    return baseDir;
  }

  const cleanedBase = baseDir.trim();
  if (!cleanedBase) {
    return baseDir;
  }

  const subdir = getArchiveSubdirName(panId);
  const sep = cleanedBase.includes('\\') || /^[a-zA-Z]:$/.test(cleanedBase) ? '\\' : '/';
  const trimmed = cleanedBase.replace(/[\\/]+$/, '');
  if (!trimmed) {
    return `${sep}${subdir}`;
  }
  return `${trimmed}${sep}${subdir}`;
}
