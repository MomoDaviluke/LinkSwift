import type {
  DownloadTaskSnapshot,
  ExternalPushResult,
  ExternalPushTarget,
  ToastMessage
} from '../shared/types';

export interface GigabitDiagnostics {
  targetThreads: string;
  endpointCount: string;
  throttleCount: string;
}

export interface ServerSpeedCapInfo {
  perStreamKbps: number;
  label: string;
  hint: string;
}

const SERVER_SPEED_CAP_SP_PATTERN = /^[1-9]\d{0,4}$/;
// Only pans whose `sp=<kbps>` query parameter has been verified to mean per-stream speed capping
// are checked here. UC shares the Quark API family, but whether UC download URLs carry the same
// `sp=` semantics still needs a real UC account capture, so it stays opt-in rather than guessed.
const SERVER_SPEED_CAP_PANS = new Set<DownloadTaskSnapshot['panId']>(['quark']);
const SERVER_SPEED_CAP_HINT =
  '该链接带有 sp 参数，可能限制单连接速度。实际速度请参考传输中的连接数和单连接均速。';

function extractServerSpeedCapKbps(rawUrl?: string): number | null {
  if (typeof rawUrl !== 'string') return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const rawSp = parsed.searchParams.get('sp')?.trim() ?? '';
  if (!SERVER_SPEED_CAP_SP_PATTERN.test(rawSp)) return null;
  return Number(rawSp);
}

export function detectServerSpeedCap(
  task: Pick<DownloadTaskSnapshot, 'panId' | 'url' | 'finalUrl' | 'threads' | 'throttleCount'>
): ServerSpeedCapInfo | null {
  if (!task.panId || !SERVER_SPEED_CAP_PANS.has(task.panId)) return null;
  const perStreamKbps =
    extractServerSpeedCapKbps(task.url) ?? extractServerSpeedCapKbps(task.finalUrl);
  if (perStreamKbps === null) return null;
  return {
    perStreamKbps,
    label: `疑似单流限速（sp=${perStreamKbps}）`,
    hint: SERVER_SPEED_CAP_HINT
  };
}

export function formatGigabitDiagnostics(
  task: Pick<
    DownloadTaskSnapshot,
    'threads' | 'activeTargetThreads' | 'endpointCount' | 'throttleCount'
  >
): GigabitDiagnostics {
  const safeThreads =
    typeof task.threads === 'number' && Number.isFinite(task.threads) && task.threads >= 1
      ? Math.floor(task.threads)
      : 1;
  const targetThreads =
    typeof task.activeTargetThreads === 'number' &&
    Number.isFinite(task.activeTargetThreads) &&
    task.activeTargetThreads >= 1
      ? String(Math.floor(task.activeTargetThreads))
      : String(safeThreads);
  const endpointCount =
    typeof task.endpointCount === 'number' &&
    Number.isFinite(task.endpointCount) &&
    task.endpointCount >= 1
      ? String(Math.floor(task.endpointCount))
      : '—';
  const throttleCount =
    typeof task.throttleCount === 'number' &&
    Number.isFinite(task.throttleCount) &&
    task.throttleCount >= 0
      ? String(Math.floor(task.throttleCount))
      : '0';

  return { targetThreads, endpointCount, throttleCount };
}

export function renewalCode(message?: string): string | undefined {
  return /^HTTP (403|410)(?:$|:)/.exec(message?.trim() ?? '')?.[1];
}

export function downloadIssueText(task: Pick<DownloadTaskSnapshot, 'status' | 'errorMessage'>): string {
  const message = task.errorMessage?.trim();
  if (task.status === 'expired') {
    const code = renewalCode(message);
    const reason = code === '403'
      ? 'HTTP 403：访问被拒，请检查下载权限或直链是否过期。'
      : code === '410' ? 'HTTP 410：原直链已失效。' : '原直链可能已失效或无权访问。';
    return reason + '请粘贴同一文件的新直链。不支持续传时，将从头下载。';
  }
  if (message === 'HTTP 401') return 'HTTP 401：需要身份验证。请检查来源网站的登录状态和下载权限。';
  if (message === 'HTTP 404') return 'HTTP 404：未找到文件。请确认原直链可用后，在此任务上重试。';
  return message || '下载失败。请检查直链和网络连接后重试。';
}

const targetNames = { aria2: 'Aria2', bitcomet: 'BitComet', abdm: 'ABDM', idm: 'IDM' };

export function externalPushToast(
  target: ExternalPushTarget,
  result: ExternalPushResult
): Omit<ToastMessage, 'id'> {
  const name = targetNames[target];
  if (result.ok) return { level: 'success', text: result.message || `已推送至 ${name}` };

  // Don't echo a failed command line or a third-party response with private URL parameters.
  const http = /^(?:Aria2|BitComet|ABDM) 请求失败（(HTTP \d{3})）$/.exec(result.message)?.[1];
  let text = http ? `${name} 推送失败（${http}）` : `${name} 推送失败，请测试连接`;
  if (target === 'idm') {
    text = /^(未检测到 IDM|IDM 可执行文件不存在)/.test(result.message)
      ? '未找到 IDM，请检查 IDMan.exe 路径'
      : 'IDM 推送失败，请检查安装和配置';
  } else if (target === 'aria2' && result.message === '未配置 Aria2 服务器') {
    text = result.message;
  }
  return { level: 'error', text, actionLabel: '检查设置', actionRoute: 'settings' };
}
