import { sanitizeFilename } from '../../shared/format';
import { isHttpUrl } from '../../shared/pans';
import type { AbdmConfig, ExternalPushResult, ExternalTestResult } from '../../shared/types';

export interface AbdmPushInput {
  url: string;
  filename: string;
  headers?: Record<string, string>;
  dir?: string;
  downloadPage?: string;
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

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function sanitizeHeaders(headers?: Record<string, string>): Record<string, string> {
  const cleaned: Record<string, string> = {};
  if (!headers) return cleaned;
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    const cleanKey = key.replace(/[\r\n\0]/g, '').trim();
    if (!cleanKey) continue;
    cleaned[cleanKey] = String(value).replace(/[\r\n\0]/g, '');
  }
  return cleaned;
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

export async function testAbdmConnection(
  config: AbdmConfig,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<ExternalTestResult> {
  const baseUrl = normalizeBaseUrl(config.rpcUrl ?? '');
  if (!isValidHttpUrl(baseUrl)) {
    return { ok: false, message: 'ABDM 服务地址无效' };
  }

  const headers: Record<string, string> = {};
  if (config.apiKey) {
    headers['X-Api-Key'] = config.apiKey;
  }

  try {
    const response = await fetch(`${baseUrl}/ping`, {
      method: 'POST',
      headers,
      body: String(Date.now()),
      signal: AbortSignal.timeout(resolveTimeout(timeoutMs))
    });
    const text = (await response.text()).trim();
    if (!response.ok) {
      return { ok: false, message: `ABDM 请求失败（HTTP ${response.status}）` };
    }
    if (text !== 'pong') {
      return { ok: false, message: `ABDM 响应异常：${text || '空响应'}` };
    }
    return { ok: true, message: 'AB Download Manager 连接成功' };
  } catch (err) {
    return { ok: false, message: `连接 ABDM 失败：${formatError(err)}` };
  }
}

export async function pushToAbdm(
  config: AbdmConfig,
  req: AbdmPushInput,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<ExternalPushResult> {
  if (!isValidHttpUrl(req.url)) {
    return { ok: false, message: '下载地址仅支持 http/https 协议' };
  }
  const baseUrl = normalizeBaseUrl(config.rpcUrl ?? '');
  if (!isValidHttpUrl(baseUrl)) {
    return { ok: false, message: 'ABDM 服务地址无效' };
  }

  const safeName = sanitizeFilename(req.filename);
  const downloadSource: Record<string, unknown> = {
    name: safeName,
    description: 'LinkSwift',
    link: req.url.trim(),
    headers: sanitizeHeaders(req.headers)
  };

  const downloadPage = req.downloadPage?.trim();
  if (downloadPage) {
    downloadSource.downloadPage = downloadPage;
  }

  const folder = (req.dir?.trim() || config.dir?.trim() || '').replace(/[\r\n\0]/g, '');
  const payload: Record<string, unknown> = {
    downloadSource,
    name: safeName,
    startDownload: true
  };
  if (folder) {
    payload.folder = folder;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };
  if (config.apiKey) {
    headers['X-Api-Key'] = config.apiKey;
  }

  try {
    const response = await fetch(`${baseUrl}/start-headless-download`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(resolveTimeout(timeoutMs))
    });
    const text = (await response.text()).trim();
    if (!response.ok) {
      return { ok: false, message: `ABDM 请求失败（HTTP ${response.status}）` };
    }
    if (text !== 'OK') {
      return { ok: false, message: `ABDM 添加任务失败：${text || '空响应'}` };
    }
    return { ok: true, message: '已推送至 AB Download Manager' };
  } catch (err) {
    return { ok: false, message: `连接 ABDM 失败：${formatError(err)}` };
  }
}
