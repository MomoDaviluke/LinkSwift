import { sanitizeFilename } from '../../shared/format';
import { isHttpUrl } from '../../shared/pans';

function stripControlBreaks(value: string): string {
  return value.replace(/[\r\n\0]/g, '');
}

function normalizeHttpUrl(raw: string): string {
  if (typeof raw !== 'string') {
    throw new Error('下载地址仅支持 http/https 协议');
  }
  const cleaned = stripControlBreaks(raw).trim();
  if (!cleaned || !isHttpUrl(cleaned)) {
    throw new Error('下载地址仅支持 http/https 协议');
  }
  return cleaned;
}

function escapeDoubleQuoted(value: string): string {
  return stripControlBreaks(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`');
}

function quoteArg(value: string): string {
  return `"${escapeDoubleQuoted(value)}"`;
}

function collectHeaderEntries(headers?: Record<string, string>): Array<[string, string]> {
  if (!headers) return [];
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    const cleanKey = stripControlBreaks(key).trim();
    if (!cleanKey) continue;
    entries.push([cleanKey, stripControlBreaks(String(value))]);
  }
  return entries;
}

export function generateCurlCommand(
  url: string,
  filename: string,
  headers?: Record<string, string>
): string {
  const safeUrl = normalizeHttpUrl(url);
  const safeName = sanitizeFilename(stripControlBreaks(filename));
  const parts = ['curl', '-L', '-C', '-', quoteArg(safeUrl), '-o', quoteArg(safeName)];

  for (const [key, value] of collectHeaderEntries(headers)) {
    parts.push('-H', quoteArg(`${key}: ${value}`));
  }

  return parts.join(' ');
}

export function generateAria2cCommand(
  url: string,
  filename: string,
  headers?: Record<string, string>
): string {
  const safeUrl = normalizeHttpUrl(url);
  const safeName = sanitizeFilename(stripControlBreaks(filename));
  const parts = ['aria2c', quoteArg(safeUrl), '--out', quoteArg(safeName)];

  for (const [key, value] of collectHeaderEntries(headers)) {
    parts.push(`--header=${quoteArg(`${key}: ${value}`)}`);
  }

  return parts.join(' ');
}
