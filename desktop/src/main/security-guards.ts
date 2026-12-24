import { isAbsolute, resolve } from 'node:path';
import { getPanByUrl, getPanMeta } from '../shared/pans';
import type { PanId } from '../shared/types';

/**
 * Matches Windows UNC paths (\\server\share, //server/share, \/server\share, /\server\share)
 * and device namespace paths (\\?\..., \\.\..., \/ ?\..., etc.).
 */
export const UNC_OR_DEVICE_PATH_RE = /^[\\/]{2}/;

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export function validatePanShareUrl(panId: PanId, rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  const normalizedUrl = parsed.toString();
  const matchedByHost = getPanByUrl(normalizedUrl)?.id === panId;
  const matchedByPattern = getPanMeta(panId).shareUrlPatterns.some((re) => re.test(normalizedUrl));
  if (!matchedByHost && !matchedByPattern) {
    return null;
  }
  return normalizedUrl;
}

export function validateLocalPath(targetPath: unknown): string | null {
  if (typeof targetPath !== 'string') {
    return null;
  }
  const trimmed = targetPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return null;
  }
  // Reject Windows UNC shares and device paths including mixed slashes (e.g. \/a\b, /\a\b, \/?\C:\foo)
  if (UNC_OR_DEVICE_PATH_RE.test(trimmed)) {
    return null;
  }
  if (!isAbsolute(trimmed)) {
    return null;
  }
  const resolved = resolve(trimmed);
  if (UNC_OR_DEVICE_PATH_RE.test(resolved)) {
    return null;
  }
  return resolved;
}

export function isAllowedShellNavigation(
  targetUrl: string,
  rendererDevUrl: string | undefined,
  rendererIndexFileUrl: string
): boolean {
  try {
    const parsed = new URL(targetUrl);
    if (rendererDevUrl) {
      const devOrigin = new URL(rendererDevUrl).origin;
      return parsed.origin === devOrigin;
    }
    const allowedFile = new URL(rendererIndexFileUrl);
    return (
      parsed.protocol === 'file:' &&
      parsed.host.toLowerCase() === allowedFile.host.toLowerCase() &&
      parsed.pathname.toLowerCase() === allowedFile.pathname.toLowerCase()
    );
  } catch {
    return false;
  }
}
