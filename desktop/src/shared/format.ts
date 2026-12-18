const WINDOWS_ILLEGAL_CHARS_RE = /[<>:"/\\|?*\x00-\x1f\x7f]/g;
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const MAX_FILENAME_LENGTH = 200;
const MAX_UNIQUE_ATTEMPTS = 10000;

function prefixIfReserved(name: string): string {
  const firstDot = name.indexOf('.');
  const rawBase = firstDot === -1 ? name : name.slice(0, firstDot);
  const baseName = rawBase.trim().replace(/[. ]+$/g, '');
  if (WINDOWS_RESERVED_NAME_RE.test(baseName)) {
    return `_${name}`;
  }
  return name;
}

function truncateToMax(name: string, maxLen: number): string {
  if (name.length <= maxLen) {
    return name;
  }
  const lastDot = name.lastIndexOf('.');
  if (lastDot > 0) {
    const ext = name.slice(lastDot);
    if (ext.length < maxLen && ext.length <= 32) {
      const stemLimit = maxLen - ext.length;
      const truncatedStem = name.slice(0, stemLimit).replace(/[. ]+$/g, '');
      if (truncatedStem) {
        return `${truncatedStem}${ext}`;
      }
    }
  }
  return name.slice(0, maxLen).replace(/[. ]+$/g, '').trim();
}

export function sanitizeFilename(raw: string, fallback = 'download'): string {
  const segments = raw.split(/[/\\]+/).filter((seg) => seg.length > 0);
  let name = segments.length > 0 ? segments[segments.length - 1] : '';

  name = name.replace(WINDOWS_ILLEGAL_CHARS_RE, '_');
  name = name.trim().replace(/[. ]+$/g, '').trim();

  if (!name) {
    return fallback;
  }

  name = prefixIfReserved(name);
  name = truncateToMax(name, MAX_FILENAME_LENGTH);
  name = name.trim().replace(/[. ]+$/g, '').trim();

  if (!name) {
    return fallback;
  }

  name = prefixIfReserved(name);
  if (name.length > MAX_FILENAME_LENGTH) {
    name = truncateToMax(name, MAX_FILENAME_LENGTH).trim().replace(/[. ]+$/g, '').trim();
  }

  return name || fallback;
}

export function resolveUniqueName(
  filename: string,
  exists: (candidate: string) => boolean
): string {
  if (!exists(filename)) {
    return filename;
  }

  const lastDot = filename.lastIndexOf('.');
  const hasExt = lastDot > 0;
  const stem = hasExt ? filename.slice(0, lastDot) : filename;
  const ext = hasExt ? filename.slice(lastDot) : '';

  for (let i = 1; i <= MAX_UNIQUE_ATTEMPTS; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!exists(candidate)) {
      return candidate;
    }
  }

  const stamp = Date.now();
  for (let salt = 1; salt <= MAX_UNIQUE_ATTEMPTS; salt++) {
    const candidate = `${stem} (${stamp}-${salt})${ext}`;
    if (!exists(candidate)) {
      return candidate;
    }
  }

  return `${stem} (${stamp}-${Math.random().toString(36).slice(2, 10)})${ext}`;
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

export function formatBytes(bytes: number, decimals = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }

  const k = 1024;
  if (bytes < k) {
    return `${Math.round(bytes)} B`;
  }

  const dm = Number.isFinite(decimals) ? clamp(Math.trunc(decimals), 0, 20) : 1;
  const unitIndex = Math.max(
    0,
    Math.min(Math.floor(Math.log(bytes) / Math.log(k)), BYTE_UNITS.length - 1)
  );

  const value = bytes / k ** unitIndex;
  return `${value.toFixed(dm)} ${BYTE_UNITS[unitIndex]}`;
}

export function formatSpeed(bps: number): string {
  return `${formatBytes(bps)}/s`;
}

export function formatEta(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) {
    return '--';
  }

  const total = Math.round(seconds);
  if (total < 60) {
    return `${total}s`;
  }

  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  }

  return `${minutes}m ${String(secs).padStart(2, '0')}s`;
}

export const MAX_DOWNLOAD_THREADS = 64;

export function clamp(value: number, min: number, max: number): number {
  if (min > max || Number.isNaN(value)) {
    return min;
  }
  return Math.min(Math.max(value, min), max);
}
