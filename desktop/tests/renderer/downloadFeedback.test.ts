import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  DownloadTaskSnapshot,
  ExternalPushResult,
  ExternalPushTarget,
  ToastMessage
} from '../../src/shared/types';

// The Node test project doesn't compile JSX. Let Vitest load the actual renderer.
const { DownloadCenter } = await vi.importActual<{
  DownloadCenter: ComponentType<{
    tasks: DownloadTaskSnapshot[];
    totalSpeedBps: number;
    activeCount: number;
  }>;
}>('../../src/renderer/components/DownloadCenter');

function renderTask(status: DownloadTaskSnapshot['status'], errorMessage?: string): string {
  const task: DownloadTaskSnapshot = {
    id: 'fixture', url: 'https://example.invalid/sample', filename: 'sample.bin',
    saveDir: 'fixture', targetPath: 'fixture/sample.bin', headers: {}, status,
    totalBytes: 1024, downloadedBytes: 256, speedBps: 0, etaSeconds: null,
    threads: 1, supportsRange: true, segments: [], createdAt: 1, updatedAt: 1,
    errorMessage
  };
  return renderToStaticMarkup(createElement(DownloadCenter, {
    tasks: [task], totalSpeedBps: 0, activeCount: 0
  }));
}

describe('download task recovery', () => {
  it('keeps HTTP 404 as one retryable task, not an expired link', () => {
    const html = renderTask('error', 'HTTP 404');
    expect(html.match(/<article /g)).toHaveLength(1);
    expect(html).toContain('HTTP 404');
    expect(html).toContain('未找到文件');
    expect(html).toContain('25.0%');
    expect(html).toContain('重试</button>');
    expect(html).not.toContain('renew-row');
    expect(html).not.toContain('登录');
  });

  it('distinguishes an authentication challenge from link expiry', () => {
    const html = renderTask('error', 'HTTP 401');
    expect(html).toContain('HTTP 401');
    expect(html).toContain('登录');
    expect(html).not.toContain('renew-row');
  });

  it.each([403, 410])('guides HTTP %i renewal without promising a seamless resume', (code) => {
    const html = renderTask('expired', 'HTTP ' + code + ': download link expired or forbidden');
    expect(html).toContain('HTTP ' + code);
    expect(html).toContain(code === 403 ? '访问受限' : '链接已过期');
    expect(html).toContain('同一文件');
    expect(html).toContain('renew-row');
    expect(html).not.toContain('download link expired');
    expect(html).not.toContain('重试</button>');
  });

  it('does not promise to preserve bytes if no renewal detail was supplied', () => {
    const html = renderTask('expired');
    expect(html).toContain('同一文件');
    expect(html).not.toContain('无缝续传');
  });

  it('keeps unrelated diagnostics intact, even when a filename contains a number', () => {
    expect(renderTask('error', 'ENOSPC: 404.bin')).toContain('ENOSPC: 404.bin');
    expect(renderTask('error', 'HTTP 4040')).not.toContain('未找到文件');
    expect(renderTask('completed', 'HTTP 404')).not.toContain('task-callout');
  });
});

const { externalPushToast } = await vi.importActual<{
  externalPushToast: (
    target: ExternalPushTarget, result: ExternalPushResult
  ) => Omit<ToastMessage, 'id'>;
}>('../../src/renderer/downloadFeedback');

describe('external downloader feedback', () => {
  it.each(['aria2', 'abdm', 'bitcomet'] as const)(
    '%s offers a settings check without echoing the remote response',
    (target) => {
      const toast = externalPushToast(target, {
        ok: false, message: '连接失败：https://example.invalid/?token=private-fixture'
      });
      expect(toast).toMatchObject({ level: 'error', actionRoute: 'settings', actionLabel: '检查设置' });
      expect(toast.text.toLowerCase()).toContain(target);
      expect(toast.text).toContain('测试连接');
      expect(toast.text).not.toContain('private-fixture');
    }
  );

  it('keeps the external HTTP status separate from download authentication', () => {
    const toast = externalPushToast('bitcomet', {
      ok: false, message: 'BitComet 请求失败（HTTP 401）'
    });
    expect(toast.text).toContain('BitComet');
    expect(toast.text).toContain('HTTP 401');
    expect(toast.text).not.toContain('登录');
  });

  it('distinguishes an unconfigured Aria2 server from a failed connection', () => {
    const message = '未配置 Aria2 服务器';
    expect(externalPushToast('aria2', { ok: false, message }).text).toBe(message);
  });

  it('directs missing IDM to the executable path, not a network test', () => {
    const toast = externalPushToast('idm', {
      ok: false, message: 'IDM 可执行文件不存在：fixture/private/IDMan.exe'
    });
    expect(toast.text).toContain('IDMan.exe 路径');
    expect(toast.text).not.toContain('private');
    expect(toast.actionRoute).toBe('settings');
  });

  it('preserves the IDM header limitation on success, without a settings prompt', () => {
    const message = '已推送至 IDM（提示：IDM 命令行不接收自定义请求头）';
    expect(externalPushToast('idm', { ok: true, message })).toEqual({ level: 'success', text: message });
  });
});
