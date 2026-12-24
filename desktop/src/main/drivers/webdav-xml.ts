import type { NativeFileEntry } from '../../shared/types';
import { normalizeWebDavBaseUrl, normalizeWebDavRootPath } from '../store/webdav-store';
import { DriverError } from './types';
import {
  parseDecodedVirtualPathSegments,
  parseRawEncodedPathEntries,
  WEBDAV_CONTROL_CHARS_RE
} from './webdav-path';

export const MAX_WEBDAV_XML_BYTES = 4 * 1024 * 1024;

const XXE_OR_DTD_RE = /<!\s*(?:DOCTYPE|ENTITY)\b/i;
const RESPONSE_BLOCK_RE =
  /<(?:[A-Za-z_][\w.-]*:)?response(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?response\s*>/gi;
const PROPSTAT_BLOCK_RE =
  /<(?:[A-Za-z_][\w.-]*:)?propstat(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?propstat\s*>/gi;
const COLLECTION_TAG_RE = /<(?:[A-Za-z_][\w.-]*:)?collection(?:\s[^>]*)?\/?>/i;

export interface ParseWebDavPropfindOptions {
  driverId: string;
  mountBaseUrl: string;
  rootPath: string;
  currentPath: string;
}

export function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-fA-F]+));/g,
    (match, named: string, dec?: string, hex?: string) => {
      switch (named) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default: {
          const codePoint = dec !== undefined ? parseInt(dec, 10) : parseInt(hex!, 16);
          if (
            !Number.isFinite(codePoint) ||
            codePoint < 0 ||
            codePoint > 0x10ffff ||
            (codePoint >= 0xd800 && codePoint <= 0xdfff)
          ) {
            return match;
          }
          try {
            return String.fromCodePoint(codePoint);
          } catch {
            return match;
          }
        }
      }
    }
  );
}

function extractXmlNodeText(rawInner: string): string {
  const cdataParts: string[] = [];
  const cdataRe = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = cdataRe.exec(rawInner)) !== null) {
    if (match.index > lastIndex) {
      cdataParts.push(decodeXmlEntities(rawInner.slice(lastIndex, match.index)));
    }
    cdataParts.push(match[1]);
    lastIndex = cdataRe.lastIndex;
  }
  if (lastIndex < rawInner.length) {
    cdataParts.push(decodeXmlEntities(rawInner.slice(lastIndex)));
  }
  return cdataParts.join('');
}

function extractFirstTagRaw(xml: string, localName: string): string | undefined {
  const pattern = new RegExp(
    `<(?:[A-Za-z_][\\w.-]*:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z_][\\w.-]*:)?${localName}\\s*>`,
    'i'
  );
  const match = pattern.exec(xml);
  return match ? match[1] : undefined;
}

function extractFirstTagText(xml: string, localName: string): string {
  const raw = extractFirstTagRaw(xml, localName);
  if (raw === undefined) return '';
  return extractXmlNodeText(
    raw.replace(/<[^>]+>/g, (tag) => (tag.startsWith('<![CDATA[') ? tag : ''))
  );
}

function selectPropScope(responseBody: string): string {
  const propstats: string[] = [];
  PROPSTAT_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PROPSTAT_BLOCK_RE.exec(responseBody)) !== null) {
    propstats.push(match[1]);
  }
  if (propstats.length === 0) return responseBody;

  const okBlocks = propstats.filter((block) => {
    const statusText = extractFirstTagText(block, 'status');
    return !statusText || /\b2\d\d\b/.test(statusText);
  });
  return okBlocks.length > 0 ? okBlocks.join('\n') : propstats[0];
}

function extractRawPathFromHref(rawHref: string): string {
  const schemeMatch = /^[A-Za-z][A-Za-z\d+.-]*:\/\/[^/?#]*/.exec(rawHref);
  const rest = schemeMatch ? rawHref.slice(schemeMatch[0].length) : rawHref;
  const queryOrHashIdx = rest.search(/[?#]/);
  return queryOrHashIdx === -1 ? rest : rest.slice(0, queryOrHashIdx);
}

function stripXmlComments(xml: string): string {
  if (!xml.includes('<!--')) return xml;
  let out = '';
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf('<!--', cursor);
    if (start === -1) {
      out += xml.slice(cursor);
      break;
    }
    out += xml.slice(cursor, start);
    const end = xml.indexOf('-->', start + 4);
    if (end === -1) {
      break;
    }
    cursor = end + 3;
  }
  return out;
}

function parseSizeBytes(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return 0;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function parseLastModified(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function cleanDisplayName(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f/\\]/g, '').trim();
  return cleaned || fallback;
}

function compareEntries(a: NativeFileEntry, b: NativeFileEntry): number {
  if (a.isDir !== b.isDir) {
    return a.isDir ? -1 : 1;
  }
  return a.name.localeCompare(b.name, 'zh-CN', { sensitivity: 'base', numeric: true });
}

export function parseWebDavPropfindXml(
  xml: string,
  options: ParseWebDavPropfindOptions
): NativeFileEntry[] {
  if (typeof xml !== 'string') {
    throw new DriverError('INVALID_RESPONSE', 'WebDAV 响应格式无效', { retryable: false });
  }
  if (Buffer.byteLength(xml, 'utf8') > MAX_WEBDAV_XML_BYTES) {
    throw new DriverError('INVALID_RESPONSE', 'WebDAV 响应体积超出安全上限，已拒绝解析', {
      retryable: false
    });
  }
  if (XXE_OR_DTD_RE.test(xml)) {
    throw new DriverError('INVALID_RESPONSE', 'WebDAV 响应包含不安全的 XML 声明，已拒绝解析', {
      retryable: false
    });
  }

  let mountUrl: URL;
  let mountRootSegments: string[];
  let currentSegments: string[];
  try {
    mountUrl = new URL(normalizeWebDavBaseUrl(options.mountBaseUrl));
    const rootPath = normalizeWebDavRootPath(options.rootPath);
    const baseSegments = parseRawEncodedPathEntries(mountUrl.pathname, 'WebDAV 挂载路径').map(
      (entry) => entry.decoded
    );
    const rootSegments = parseRawEncodedPathEntries(rootPath, '根目录路径').map(
      (entry) => entry.decoded
    );
    mountRootSegments = [...baseSegments, ...rootSegments];
    currentSegments = parseDecodedVirtualPathSegments(options.currentPath, '目录路径');
  } catch (err) {
    throw new DriverError(
      'INVALID_PATH',
      err instanceof Error ? err.message : 'WebDAV 挂载地址或根目录配置无效',
      { retryable: false }
    );
  }

  const mountOrigin = mountUrl.origin;
  const resolutionBasePath = [...mountRootSegments, ...currentSegments]
    .map(encodeURIComponent)
    .join('/');
  const resolutionBaseUrl = resolutionBasePath
    ? `${mountOrigin}/${resolutionBasePath}/`
    : `${mountOrigin}/`;

  const sanitizedXml = stripXmlComments(xml);
  const entries: NativeFileEntry[] = [];
  const seenPaths = new Set<string>();

  RESPONSE_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RESPONSE_BLOCK_RE.exec(sanitizedXml)) !== null) {
    const responseBody = match[1];
    const rawHref = extractFirstTagText(responseBody, 'href').trim();
    if (!rawHref || WEBDAV_CONTROL_CHARS_RE.test(rawHref) || rawHref.includes('\\')) {
      continue;
    }

    // Validate raw href path before URL normalization can collapse `..`
    const rawHrefPath = extractRawPathFromHref(rawHref);
    try {
      parseRawEncodedPathEntries(rawHrefPath, 'href 路径');
    } catch {
      continue;
    }

    let resolvedUrl: URL;
    try {
      resolvedUrl = new URL(rawHref, resolutionBaseUrl);
    } catch {
      continue;
    }

    if (
      (resolvedUrl.protocol !== 'http:' && resolvedUrl.protocol !== 'https:') ||
      resolvedUrl.origin !== mountOrigin ||
      resolvedUrl.username ||
      resolvedUrl.password
    ) {
      continue;
    }

    let resolvedSegments: string[];
    try {
      resolvedSegments = parseRawEncodedPathEntries(resolvedUrl.pathname, 'href 路径').map(
        (entry) => entry.decoded
      );
    } catch {
      continue;
    }

    if (resolvedSegments.length < mountRootSegments.length) {
      continue;
    }
    let withinRoot = true;
    for (let i = 0; i < mountRootSegments.length; i++) {
      if (resolvedSegments[i] !== mountRootSegments[i]) {
        withinRoot = false;
        break;
      }
    }
    if (!withinRoot) continue;

    const relativeSegments = resolvedSegments.slice(mountRootSegments.length);

    // Require entry to be strictly deeper than currentPath (skip self, ancestors, and siblings)
    if (relativeSegments.length <= currentSegments.length) {
      continue;
    }
    let underCurrent = true;
    for (let i = 0; i < currentSegments.length; i++) {
      if (relativeSegments[i] !== currentSegments[i]) {
        underCurrent = false;
        break;
      }
    }
    if (!underCurrent) continue;

    const virtualPath = `/${relativeSegments.join('/')}`;
    if (seenPaths.has(virtualPath)) {
      continue;
    }

    const propScope = selectPropScope(responseBody);
    const resourceTypeRaw = extractFirstTagRaw(propScope, 'resourcetype') ?? '';
    const isDir = COLLECTION_TAG_RE.test(resourceTypeRaw);
    const fallbackName = relativeSegments[relativeSegments.length - 1];
    const name = cleanDisplayName(extractFirstTagText(propScope, 'displayname'), fallbackName);
    const sizeBytes = isDir ? 0 : parseSizeBytes(extractFirstTagText(propScope, 'getcontentlength'));
    const updatedAt = parseLastModified(extractFirstTagText(propScope, 'getlastmodified'));
    const rawMime = isDir
      ? ''
      : extractFirstTagText(propScope, 'getcontenttype')
          .replace(/[\x00-\x1f\x7f]/g, '')
          .trim();

    seenPaths.add(virtualPath);
    entries.push({
      id: virtualPath,
      name,
      path: virtualPath,
      isDir,
      sizeBytes,
      updatedAt,
      ...(rawMime ? { mimeType: rawMime } : {}),
      driverId: options.driverId
    });
  }

  entries.sort(compareEntries);
  return entries;
}
