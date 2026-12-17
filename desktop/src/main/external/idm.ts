import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { sanitizeFilename } from '../../shared/format';
import { isHttpUrl } from '../../shared/pans';
import type { ExternalPushResult, ExternalTestResult, IdmConfig } from '../../shared/types';

export const DEFAULT_IDM_PATHS = [
  'C:\\Program Files (x86)\\Internet Download Manager\\IDMan.exe',
  'C:\\Program Files\\Internet Download Manager\\IDMan.exe'
] as const;

export interface IdmArgsInput {
  url: string;
  filename: string;
  dir?: string;
}

export interface IdmPushInput extends IdmArgsInput {
  headers?: Record<string, string>;
}

export type IdmExecFileFn = (
  file: string,
  args: readonly string[],
  options: { windowsHide: boolean }
) => Promise<unknown>;

export interface IdmPushOptions {
  execFileFn?: IdmExecFileFn;
  existsFn?: (p: string) => boolean;
}

const CONTROL_BREAK_RE = /[\r\n\0]/;
const SENSITIVE_HEADER_KEYS = new Set(['cookie', 'referer', 'user-agent']);
const execFileAsync = promisify(execFile);

const defaultExecFile: IdmExecFileFn = (file, args, options) => execFileAsync(file, args, options);

function isValidHttpUrl(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_BREAK_RE.test(trimmed)) return false;
  return isHttpUrl(trimmed);
}

function hasCustomDownloadHeaders(headers?: Record<string, string>): boolean {
  if (!headers) return false;
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_KEYS.has(key.trim().toLowerCase()) && value && value.trim()) {
      return true;
    }
  }
  return false;
}

export function detectIdmExecutable(existsFn: (p: string) => boolean = existsSync): string | null {
  for (const candidate of DEFAULT_IDM_PATHS) {
    if (existsFn(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function buildIdmArgs(req: IdmArgsInput): string[] {
  if (!isValidHttpUrl(req.url)) {
    throw new Error('IDM 仅支持 http/https 下载地址');
  }

  const dir = (req.dir?.trim() ?? '').replace(/[\r\n\0]/g, '');
  const safeName = sanitizeFilename(req.filename);
  return ['/d', req.url.trim(), ...(dir ? ['/p', dir] : []), '/f', safeName, '/n', '/a'];
}

export async function pushToIdm(
  config: IdmConfig,
  req: IdmPushInput,
  options: IdmPushOptions = {}
): Promise<ExternalPushResult> {
  const existsFn = options.existsFn ?? existsSync;
  const execFileFn = options.execFileFn ?? defaultExecFile;

  let args: string[];
  try {
    args = buildIdmArgs({
      url: req.url,
      filename: req.filename,
      dir: req.dir?.trim() || config.dir?.trim()
    });
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }

  const configured = config.exePath?.trim() ?? '';
  const exePath = configured || detectIdmExecutable(existsFn) || '';
  if (!exePath) {
    return { ok: false, message: '未检测到 IDM，请在设置中指定 IDMan.exe 路径' };
  }
  if (!existsFn(exePath)) {
    return { ok: false, message: `IDM 可执行文件不存在：${exePath}` };
  }

  try {
    await execFileFn(exePath, args, { windowsHide: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `调用 IDM 失败：${msg}` };
  }

  const headerNote = hasCustomDownloadHeaders(req.headers)
    ? '（提示：IDM 命令行不接收自定义请求头，若网盘限速或鉴权建议优先使用内置引擎或 Aria2/ABDM）'
    : '';

  return {
    ok: true,
    message: `已推送至 IDM${headerNote}`
  };
}

export function testIdmConfig(
  config: IdmConfig,
  existsFn: (p: string) => boolean = existsSync
): ExternalTestResult {
  const configured = config.exePath?.trim() ?? '';
  if (configured) {
    if (existsFn(configured)) {
      return { ok: true, message: `已找到 IDM：${configured}` };
    }
    return { ok: false, message: `IDM 可执行文件不存在：${configured}` };
  }

  const detected = detectIdmExecutable(existsFn);
  if (detected) {
    return { ok: true, message: `已自动检测到 IDM：${detected}` };
  }
  return { ok: false, message: '未检测到 IDM，请手动选择 IDMan.exe 路径' };
}
