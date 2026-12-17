import { sanitizeFilename } from '../../shared/format';
import { isHttpUrl } from '../../shared/pans';
import type { BitCometConfig, ExternalPushResult, ExternalTestResult } from '../../shared/types';

export interface BitCometPushInput {
  url: string;
  filename: string;
  headers?: Record<string, string>;
  dir?: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const CONTROL_BREAK_RE = /[\r\n\0]/;

function resolveTimeout(timeoutMs?: number): number {
  return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_TIMEOUT_MS;
}

function isValidHttpUrl(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_BREAK_RE.test(trimmed)) return false;
  return isHttpUrl(trimmed);
}

function getHeaderIgnoreCase(
  headers: Record<string, string> | undefined,
  lowerName: string
): string | undefined {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.trim().toLowerCase() === lowerName && value !== undefined && value !== null) {
      return String(value).replace(/[\r\n\0]/g, '');
    }
  }
  return undefined;
}

function encodeBase64Utf8(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64');
}

function buildBasicAuthHeader(username: string, password: string): string | undefined {
  if (!username && !password) return undefined;
  return `Basic ${encodeBase64Utf8(`${username ?? ''}:${password ?? ''}`)}`;
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return '请求超时';
    }
    return err.message;
  }
  return String(err);
}

export function buildBitCometLink(
  url: string,
  filename: string,
  headers?: Record<string, string>
): string {
  if (!isValidHttpUrl(url)) {
    throw new Error('BitComet 仅支持 http/https 下载地址');
  }

  const safeName = sanitizeFilename(filename);
  const data = new URLSearchParams();
  const referer = getHeaderIgnoreCase(headers, 'referer');
  const userAgent = getHeaderIgnoreCase(headers, 'user-agent');
  const cookie = getHeaderIgnoreCase(headers, 'cookie');

  if (referer !== undefined) data.set('referrer', referer);
  if (userAgent !== undefined) data.set('user_agent', userAgent);
  if (cookie !== undefined) data.set('cookie', cookie);

  const extraParams = data.toString();
  const bc = `AA/${encodeURIComponent(safeName)}/?url=${encodeURIComponent(url.trim())}${
    extraParams ? `&${extraParams}` : ''
  }ZZ`;
  return `bc://http/${encodeBase64Utf8(bc)}`;
}

export async function pushToBitComet(
  config: BitCometConfig,
  req: BitCometPushInput,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<ExternalPushResult> {
  if (!isValidHttpUrl(req.url)) {
    return { ok: false, message: '下载地址仅支持 http/https 协议' };
  }
  if (!isValidHttpUrl(config.rpcUrl)) {
    return { ok: false, message: 'BitComet RPC 地址无效' };
  }

  const rpcUrl = config.rpcUrl.trim();
  const origin = new URL(rpcUrl).origin;
  const dir = (req.dir?.trim() || config.dir?.trim() || '').replace(/[\r\n\0]/g, '');

  const params = new URLSearchParams();
  params.set('url', req.url.trim());
  if (dir) {
    params.set('save_path', dir);
  }
  params.set('file_name', sanitizeFilename(req.filename));
  params.set('connection', '200');

  const referer = getHeaderIgnoreCase(req.headers, 'referer');
  const userAgent = getHeaderIgnoreCase(req.headers, 'user-agent');
  const cookie = getHeaderIgnoreCase(req.headers, 'cookie');
  if (referer !== undefined) params.set('referrer', referer);
  if (userAgent !== undefined) params.set('user_agent', userAgent);
  if (cookie !== undefined) params.set('cookie', cookie);

  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Origin: origin,
    Referer: `${origin}/panel/task_add_httpftp`
  };
  const auth = buildBasicAuthHeader(config.username, config.password);
  if (auth) {
    headers.Authorization = auth;
  }

  try {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers,
      body: params.toString(),
      signal: AbortSignal.timeout(resolveTimeout(timeoutMs))
    });
    const text = await response.text();
    if (!response.ok) {
      return { ok: false, message: `BitComet 请求失败（HTTP ${response.status}）` };
    }
    if (text.includes('Add task failed!')) {
      return { ok: false, message: 'BitComet 添加任务失败' };
    }
    return { ok: true, message: '已推送至 BitComet' };
  } catch (err) {
    return { ok: false, message: `连接 BitComet 失败：${formatError(err)}` };
  }
}

export async function testBitCometConnection(
  config: BitCometConfig,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<ExternalTestResult> {
  if (!isValidHttpUrl(config.rpcUrl)) {
    return { ok: false, message: 'BitComet RPC 地址无效' };
  }

  const origin = new URL(config.rpcUrl.trim()).origin;
  const headers: Record<string, string> = {};
  const auth = buildBasicAuthHeader(config.username, config.password);
  if (auth) {
    headers.Authorization = auth;
  }

  try {
    const response = await fetch(`${origin}/panel/task_add_httpftp`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(resolveTimeout(timeoutMs))
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403) {
      return { ok: false, message: `BitComet 认证失败（HTTP ${response.status}）` };
    }
    if (!response.ok) {
      return { ok: false, message: `BitComet 连接失败（HTTP ${response.status}）` };
    }
    return { ok: true, message: 'BitComet 连接成功' };
  } catch (err) {
    return { ok: false, message: `连接 BitComet 失败：${formatError(err)}` };
  }
}
