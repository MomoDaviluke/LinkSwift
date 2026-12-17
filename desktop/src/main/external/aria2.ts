import { sanitizeFilename } from '../../shared/format';
import { isHttpUrl } from '../../shared/pans';
import type {
  Aria2ServerConfig,
  ExternalPushResult,
  ExternalTestResult
} from '../../shared/types';

export interface Aria2PushInput {
  url: string;
  filename: string;
  headers?: Record<string, string>;
  dir?: string;
}

interface Aria2RpcResponse {
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
  };
}

const DEFAULT_TIMEOUT_MS = 10_000;
const CONTROL_BREAK_RE = /[\r\n\0]/;
let rpcIdSeq = 0;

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

function formatError(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return '请求超时';
    }
    return err.message;
  }
  return String(err);
}

function buildHeaderList(headers?: Record<string, string>): string[] {
  if (!headers) return [];
  const list: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    const cleanKey = key.replace(/[\r\n\0]/g, '').trim();
    if (!cleanKey) continue;
    const cleanVal = String(value).replace(/[\r\n\0]/g, '');
    list.push(`${cleanKey}: ${cleanVal}`);
  }
  return list;
}

async function callAria2Rpc(
  rpcUrl: string,
  method: string,
  params: unknown[],
  timeoutMs: number
): Promise<{ status: number; ok: boolean; json: Aria2RpcResponse | null }> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json;charset=UTF-8'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `linkswift-${Date.now()}-${++rpcIdSeq}`,
      method,
      params
    }),
    signal: AbortSignal.timeout(timeoutMs)
  });

  const text = await response.text();
  let json: Aria2RpcResponse | null = null;
  if (text.trim()) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === 'object' && parsed !== null) {
        json = parsed as Aria2RpcResponse;
      }
    } catch {
      json = null;
    }
  }

  return { status: response.status, ok: response.ok, json };
}

export async function pushToAria2(
  server: Aria2ServerConfig,
  req: Aria2PushInput,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<ExternalPushResult> {
  if (!isValidHttpUrl(req.url)) {
    return { ok: false, message: '下载地址仅支持 http/https 协议' };
  }
  if (!isValidHttpUrl(server.rpcUrl)) {
    return { ok: false, message: 'Aria2 RPC 地址无效' };
  }

  const dir = (req.dir?.trim() || server.dir?.trim() || '').replace(/[\r\n\0]/g, '');
  const headerList = buildHeaderList(req.headers);
  const options: Record<string, unknown> = {
    out: sanitizeFilename(req.filename),
    ...(dir ? { dir } : {}),
    ...(headerList.length > 0 ? { header: headerList } : {})
  };

  const url = req.url.trim();
  const params: unknown[] = server.secret
    ? [`token:${server.secret}`, [url], options]
    : [[url], options];

  try {
    const { status, ok, json } = await callAria2Rpc(
      server.rpcUrl.trim(),
      'aria2.addUri',
      params,
      resolveTimeout(timeoutMs)
    );

    if (json?.error) {
      const msg = json.error.message || `错误码 ${json.error.code ?? status}`;
      return { ok: false, message: `Aria2 返回错误：${msg}` };
    }
    if (!ok) {
      return { ok: false, message: `Aria2 请求失败（HTTP ${status}）` };
    }
    if (json?.result === undefined || json.result === null || json.result === '') {
      return { ok: false, message: 'Aria2 返回无效响应' };
    }

    return {
      ok: true,
      message: '已推送至 Aria2',
      taskRef: String(json.result)
    };
  } catch (err) {
    return { ok: false, message: `连接 Aria2 失败：${formatError(err)}` };
  }
}

export async function testAria2Connection(
  server: Aria2ServerConfig,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<ExternalTestResult> {
  if (!isValidHttpUrl(server.rpcUrl)) {
    return { ok: false, message: 'Aria2 RPC 地址无效' };
  }

  const params: unknown[] = server.secret ? [`token:${server.secret}`] : [];

  try {
    const { status, ok, json } = await callAria2Rpc(
      server.rpcUrl.trim(),
      'aria2.getVersion',
      params,
      resolveTimeout(timeoutMs)
    );

    if (json?.error) {
      const msg = json.error.message || `错误码 ${json.error.code ?? status}`;
      return { ok: false, message: `Aria2 返回错误：${msg}` };
    }
    if (!ok) {
      return { ok: false, message: `Aria2 请求失败（HTTP ${status}）` };
    }

    const result = json?.result;
    const version =
      typeof result === 'object' &&
      result !== null &&
      typeof (result as { version?: unknown }).version === 'string'
        ? (result as { version: string }).version
        : undefined;

    if (!version) {
      return { ok: false, message: 'Aria2 版本响应无效' };
    }

    return {
      ok: true,
      message: `Aria2 连接成功（v${version}）`,
      version
    };
  } catch (err) {
    return { ok: false, message: `连接 Aria2 失败：${formatError(err)}` };
  }
}
