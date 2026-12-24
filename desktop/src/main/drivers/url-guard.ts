import { DriverError } from './types';

export const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export function isDisallowedHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1'
  ) {
    return true;
  }

  // IPv4 private, loopback, link-local, and unspecified ranges
  if (/^(?:0|10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host)) return true;

  // IPv6 link-local / ULA / IPv4-mapped loopback & private ranges
  if (
    host.startsWith('fe80:') ||
    (host.includes(':') && (host.startsWith('fc') || host.startsWith('fd')))
  ) {
    return true;
  }
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length);
    if (mapped.includes('.')) {
      return isDisallowedHostname(mapped);
    }
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isDisallowedHostname(dotted);
    }
  }

  return false;
}

export function hostMatchesSuffixes(hostname: string, suffixes: readonly string[]): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  return suffixes.some((rawSuffix) => {
    const suffix = rawSuffix.trim().toLowerCase().replace(/\.+$/, '');
    if (!suffix) return false;
    const bare = suffix.startsWith('.') ? suffix.slice(1) : suffix;
    const dotted = suffix.startsWith('.') ? suffix : `.${suffix}`;
    return host === bare || host.endsWith(dotted);
  });
}

export interface ValidateDownloadUrlOptions {
  panLabel: string;
  allowedHostSuffixes: readonly string[];
  credentialHostSuffixes?: readonly string[];
}

export function validateHttpsDownloadUrl(
  rawUrl: string,
  options: ValidateDownloadUrlOptions
): { url: string; forwardCredential: boolean } {
  const { panLabel, allowedHostSuffixes, credentialHostSuffixes } = options;
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || CONTROL_CHARS_RE.test(rawUrl)) {
    throw new DriverError('INVALID_RESPONSE', `${panLabel}返回的下载直链格式无效`, {
      retryable: false
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new DriverError('INVALID_RESPONSE', `${panLabel}返回的下载直链格式无效`, {
      retryable: false
    });
  }
  if (parsed.protocol !== 'https:') {
    throw new DriverError('INVALID_RESPONSE', `${panLabel}返回的下载直链必须使用 HTTPS 协议`, {
      retryable: false
    });
  }
  if (parsed.username || parsed.password) {
    throw new DriverError('INVALID_RESPONSE', `${panLabel}返回的下载直链包含非法凭据`, {
      retryable: false
    });
  }
  if (isDisallowedHostname(parsed.hostname)) {
    throw new DriverError(
      'INVALID_RESPONSE',
      `${panLabel}返回的下载直链指向受限制的内网或本地地址`,
      { retryable: false }
    );
  }
  if (!hostMatchesSuffixes(parsed.hostname, allowedHostSuffixes)) {
    throw new DriverError('INVALID_RESPONSE', `${panLabel}返回的下载直链域名不受信任`, {
      retryable: false
    });
  }
  return {
    url: parsed.toString(),
    forwardCredential: credentialHostSuffixes
      ? hostMatchesSuffixes(parsed.hostname, credentialHostSuffixes)
      : false
  };
}

export function normalizeDrivePath(rawPath: string | undefined, panLabel: string): string {
  const input = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!input || input === '/') return '/';
  if (CONTROL_CHARS_RE.test(input) || input.includes('\\')) {
    throw new DriverError('INVALID_PATH', `${panLabel}目录路径不合法`, { retryable: false });
  }
  const withLeadingSlash = input.startsWith('/') ? input : `/${input}`;
  const segments: string[] = [];
  for (const segment of withLeadingSlash.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      throw new DriverError('INVALID_PATH', `${panLabel}目录路径不合法`, { retryable: false });
    }
    segments.push(segment);
  }
  return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}
