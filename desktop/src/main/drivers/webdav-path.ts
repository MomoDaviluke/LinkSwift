export const MAX_WEBDAV_RAW_PATH_LENGTH = 1024;
export const MAX_WEBDAV_DECODE_PASSES = 3;
export const WEBDAV_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export interface ParsedPathSegment {
  raw: string;
  decoded: string;
}

function isUnsafeDecodedSegment(segment: string): boolean {
  return (
    segment === '.' ||
    segment === '..' ||
    segment.includes('/') ||
    segment.includes('\\') ||
    WEBDAV_CONTROL_CHARS_RE.test(segment)
  );
}

/**
 * Validates and parses a raw percent-encoded URL path (e.g. XML <href>, URL.pathname,
 * or raw rootPath config input).
 *
 * - Pass 0 decoding is strict: malformed `%` escapes fail immediately.
 * - Subsequent passes (up to MAX_WEBDAV_DECODE_PASSES) probe strictly for hidden traversal
 *   (`.`, `..`, `/`, `\`, control chars). If a later pass throws URIError because the
 *   single-pass decoded filename legitimately contains `%` (e.g. `100%.pdf` from `100%25.pdf`),
 *   probing stops and the single-pass decoded value is preserved.
 */
export function parseRawEncodedPathEntries(rawPath: string, errorLabel = '路径'): ParsedPathSegment[] {
  if (typeof rawPath !== 'string') {
    throw new Error(`${errorLabel}格式不合法`);
  }
  if (rawPath.length > MAX_WEBDAV_RAW_PATH_LENGTH) {
    throw new Error(`${errorLabel}长度不能超过 ${MAX_WEBDAV_RAW_PATH_LENGTH} 个字符`);
  }
  if (WEBDAV_CONTROL_CHARS_RE.test(rawPath)) {
    throw new Error(`${errorLabel}包含非法控制字符`);
  }
  if (rawPath.includes('\\')) {
    throw new Error(`${errorLabel}不允许包含反斜杠`);
  }

  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === '/') return [];

  const entries: ParsedPathSegment[] = [];
  for (const segment of trimmed.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      throw new Error(`${errorLabel}不允许包含上级目录跳转`);
    }

    let firstDecoded: string;
    try {
      firstDecoded = decodeURIComponent(segment);
    } catch {
      throw new Error(`${errorLabel}包含无效的百分比编码`);
    }

    if (isUnsafeDecodedSegment(firstDecoded)) {
      throw new Error(`${errorLabel}包含不安全的路径片段`);
    }

    let probe = firstDecoded;
    for (let pass = 1; pass < MAX_WEBDAV_DECODE_PASSES; pass++) {
      let next: string;
      try {
        next = decodeURIComponent(probe);
      } catch {
        // Literal '%' in a legitimately decoded filename (e.g. '100%.pdf' from '100%25.pdf')
        break;
      }
      if (next === probe) break;
      if (isUnsafeDecodedSegment(next)) {
        throw new Error(`${errorLabel}包含不安全的路径片段`);
      }
      probe = next;
    }

    if (isUnsafeDecodedSegment(probe) || /%2e|%2f|%5c/i.test(probe)) {
      throw new Error(`${errorLabel}包含不安全的路径片段`);
    }

    entries.push({ raw: segment, decoded: firstDecoded });
  }

  return entries;
}

/**
 * Validates an already-decoded virtual path (e.g. NativeFileEntry.path or options.path).
 * Never calls decodeURIComponent so literal `%` and `%20` in filenames survive intact.
 */
export function parseDecodedVirtualPathSegments(rawPath: string, errorLabel = '路径'): string[] {
  if (typeof rawPath !== 'string') {
    throw new Error(`${errorLabel}格式不合法`);
  }
  if (rawPath.length > MAX_WEBDAV_RAW_PATH_LENGTH) {
    throw new Error(`${errorLabel}长度不能超过 ${MAX_WEBDAV_RAW_PATH_LENGTH} 个字符`);
  }
  if (WEBDAV_CONTROL_CHARS_RE.test(rawPath)) {
    throw new Error(`${errorLabel}包含非法控制字符`);
  }
  if (rawPath.includes('\\')) {
    throw new Error(`${errorLabel}不允许包含反斜杠`);
  }

  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === '/') return [];

  const segments: string[] = [];
  for (const segment of trimmed.split('/')) {
    if (!segment) continue;
    if (segment === '.' || segment === '..') {
      throw new Error(`${errorLabel}不允许包含上级或当前目录跳转`);
    }
    if (WEBDAV_CONTROL_CHARS_RE.test(segment) || segment.includes('\\')) {
      throw new Error(`${errorLabel}包含不安全的路径片段`);
    }
    segments.push(segment);
  }

  return segments;
}
