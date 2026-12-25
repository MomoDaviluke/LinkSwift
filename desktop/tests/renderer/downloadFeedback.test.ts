import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  AppConfig,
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
    speedHistory: number[];
  }>;
}>('../../src/renderer/components/DownloadCenter');

const { SettingsView } = await vi.importActual<{
  SettingsView: ComponentType<{
    config: AppConfig | null;
    onUpdateConfig: () => Promise<AppConfig | null>;
    onSelectDirectory: () => Promise<string | null>;
    onOpenPath: () => void;
    onTestExternal: () => Promise<{ ok: boolean; message: string }>;
  }>;
}>('../../src/renderer/components/SettingsView');

function renderTask(status: DownloadTaskSnapshot['status'], errorMessage?: string, overrides: Partial<DownloadTaskSnapshot> = {}): string {
  const task: DownloadTaskSnapshot = {
    id: 'fixture', url: 'https://example.invalid/sample', filename: 'sample.bin',
    saveDir: 'fixture', targetPath: 'fixture/sample.bin', headers: {}, status,
    totalBytes: 1024, downloadedBytes: 256, speedBps: 0, etaSeconds: null,
    threads: 1, supportsRange: true, segments: [], createdAt: 1, updatedAt: 1,
    errorMessage, ...overrides
  };
  return renderToStaticMarkup(createElement(DownloadCenter, {
    tasks: [task], totalSpeedBps: 0, speedHistory: [0, 0]
  }));
}

describe('download task recovery', () => {
  it('distinguishes end-to-end speed from live speed and tolerates missing history', () => {
    const html = renderTask('completed', undefined, {
      downloadedBytes: 120 * 1024 ** 2, totalBytes: 120 * 1024 ** 2, completedAt: 60001
    });
    expect(html).toContain('均速');
    expect(html).toContain('2.0 MB/s');
    expect(html).toContain('1分00秒');
    expect(renderTask('completed')).not.toContain('NaN');
  });

  it('reserves 100 percent for completed files', () => {
    const html = renderTask('downloading', undefined, { totalBytes: 100000, downloadedBytes: 99999 });
    expect(html).toContain('99.9%');
    expect(html).not.toContain('aria-valuenow="100"');
  });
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

const { externalPushToast, formatGigabitDiagnostics, detectServerSpeedCap } = await vi.importActual<{
  externalPushToast: (
    target: ExternalPushTarget, result: ExternalPushResult
  ) => Omit<ToastMessage, 'id'>;
  formatGigabitDiagnostics: (
    task: Pick<
      DownloadTaskSnapshot,
      'threads' | 'activeTargetThreads' | 'endpointCount' | 'throttleCount'
    >
  ) => {
    targetThreads: string;
    endpointCount: string;
    throttleCount: string;
  };
  detectServerSpeedCap: (
    task: Pick<DownloadTaskSnapshot, 'panId' | 'url' | 'finalUrl' | 'threads' | 'throttleCount'>
  ) => {
    perStreamKbps: number;
    label: string;
    hint: string;
  } | null;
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

function createConfigFixture(adaptiveConcurrency: boolean): AppConfig {
  return {
    downloadDir: 'fixture/downloads',
    defaultThreads: 16,
    maxConcurrentTasks: 3,
    speedLimitBps: 0,
    focusModeEnabled: false,
    focusModeSpeedLimitBps: 2 * 1024 * 1024,
    theme: 'system',
    downloadDensity: 'standard',
    minimizeToTray: false,
    autoInterceptScriptDownload: true,
    adaptiveConcurrency,
    startupView: 'hub',
    panOrder: ['baidu', 'quark', 'aliyun', 'pan123', 'xunlei', 'mcloud', 'tcloud', 'uc', 'guangya', 'lanzou'],
    hiddenPans: [],
    customSites: [],
    viewIdleTimeoutMinutes: 5,
    hibernateOnTray: true,
    archiveByPan: false,
    clipboardWatch: true,
    notifyOnComplete: true,
    external: {
      aria2: [
        {
          id: 'aria2-default',
          name: '本地 Aria2',
          rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
          secret: '',
          dir: '',
          isDefault: true
        }
      ],
      bitcomet: {
        rpcUrl: 'http://127.0.0.1:8080/panel/task_add_httpftp_result',
        username: '',
        password: '',
        dir: ''
      },
      abdm: {
        rpcUrl: 'http://127.0.0.1:15151',
        apiKey: '',
        dir: ''
      },
      idm: {
        exePath: '',
        dir: ''
      }
    }
  };
}

function renderSettings(adaptiveConcurrency: boolean): string {
  return renderToStaticMarkup(
    createElement(SettingsView, {
      config: createConfigFixture(adaptiveConcurrency),
      onUpdateConfig: async () => null,
      onSelectDirectory: async () => null,
      onOpenPath: () => {},
      onTestExternal: async () => ({ ok: true, message: 'ok' })
    })
  );
}

describe('gigabit diagnostics formatting', () => {
  it('formats active target threads, endpoint count, and throttle count when present', () => {
    expect(
      formatGigabitDiagnostics({
        threads: 32,
        activeTargetThreads: 24,
        endpointCount: 4,
        throttleCount: 2
      })
    ).toEqual({
      targetThreads: '24',
      endpointCount: '4',
      throttleCount: '2'
    });
  });

  it('falls back safely when gigabit fields are missing in legacy snapshots', () => {
    expect(formatGigabitDiagnostics({ threads: 16 })).toEqual({
      targetThreads: '16',
      endpointCount: '—',
      throttleCount: '0'
    });
  });

  it('sanitizes non-finite or negative edge values without throwing', () => {
    expect(
      formatGigabitDiagnostics({
        threads: 8,
        activeTargetThreads: Number.NaN,
        endpointCount: -3,
        throttleCount: Number.POSITIVE_INFINITY
      })
    ).toEqual({
      targetThreads: '8',
      endpointCount: '—',
      throttleCount: '0'
    });

    expect(
      formatGigabitDiagnostics({
        threads: 0,
        activeTargetThreads: -1,
        endpointCount: 0,
        throttleCount: -5
      })
    ).toEqual({
      targetThreads: '1',
      endpointCount: '—',
      throttleCount: '0'
    });
  });
});

describe('SettingsView adaptive concurrency toggle', () => {
  const switchPattern =
    /<button[^>]*role="switch"[^>]*aria-label="智能自适应并发（千兆优化）"[^>]*>/;

  it('renders the adaptive concurrency switch checked when enabled', () => {
    const html = renderSettings(true);
    expect(html).toContain('智能自适应并发（千兆优化）');
    expect(html).toContain(
      '根据实时带宽与源站限流信号自动调节并发连接数（上限不超过上方线程设置），避免高并发触发 CDN 限流'
    );
    const match = html.match(switchPattern);
    expect(match?.[0]).toBeTruthy();
    expect(match?.[0]).toContain('aria-checked="true"');
    expect(match?.[0]).toContain('class="switch on"');
  });

  it('renders the adaptive concurrency switch unchecked when disabled', () => {
    const html = renderSettings(false);
    const match = html.match(switchPattern);
    expect(match?.[0]).toBeTruthy();
    expect(match?.[0]).toContain('aria-checked="false"');
    expect(match?.[0]).toContain('class="switch"');
    expect(match?.[0]).not.toContain('switch on');
  });
});

describe('server speed-cap diagnostics', () => {
  it('treats Quark sp as a hint, not a measured speed, without leaking URL secrets', () => {
    const info = detectServerSpeedCap({
      panId: 'quark',
      url: 'https://dl-pc-zb.drive.quark.cn/path?sp=100&src_auth_key=TOP_SECRET_999&ork=SECRET_ORK',
      threads: 32,
      throttleCount: 0
    });
    expect(info).not.toBeNull();
    expect(info!.perStreamKbps).toBe(100);
    expect(info!.label).toBe('疑似单流限速（sp=100）');
    expect(info!.hint).toContain('实际');
    expect(info!.hint).toContain('单连接');
    expect(info!.hint).not.toContain('64');
    for (const secret of ['TOP_SECRET_999', 'SECRET_ORK', 'src_auth_key', 'dl-pc-zb']) {
      expect(info!.label).not.toContain(secret);
      expect(info!.hint).not.toContain(secret);
    }
  });

  it('returns null when sp is absent, zero, negative, non-numeric, oversized, malformed URL, or panId is not quark', () => {
    const cases: Array<Pick<DownloadTaskSnapshot, 'panId' | 'url' | 'threads' | 'throttleCount'>> = [
      { panId: 'quark', url: 'https://dl-pc-zb.drive.quark.cn/path?foo=bar', threads: 32, throttleCount: 0 },
      { panId: 'quark', url: 'https://dl-pc-zb.drive.quark.cn/path?sp=0', threads: 32, throttleCount: 0 },
      { panId: 'quark', url: 'https://dl-pc-zb.drive.quark.cn/path?sp=-5', threads: 32, throttleCount: 0 },
      { panId: 'quark', url: 'https://dl-pc-zb.drive.quark.cn/path?sp=abc', threads: 32, throttleCount: 0 },
      { panId: 'quark', url: 'https://dl-pc-zb.drive.quark.cn/path?sp=100000', threads: 32, throttleCount: 0 },
      { panId: 'quark', url: 'not-a-url', threads: 32, throttleCount: 0 },
      { panId: 'baidu', url: 'https://dl-pc-zb.drive.quark.cn/path?sp=100', threads: 32, throttleCount: 0 }
    ];
    for (const input of cases) {
      expect(detectServerSpeedCap(input)).toBeNull();
    }
  });

  it('works for valid small/medium positive integers (e.g. sp=200) and non-HTTP schemes return null', () => {
    expect(
      detectServerSpeedCap({
        panId: 'quark',
        url: 'javascript:alert(1)?sp=100',
        threads: 32,
        throttleCount: 0
      })
    ).toBeNull();

    const info = detectServerSpeedCap({
      panId: 'quark',
      url: 'https://dl-pc-zb.drive.quark.cn/file?sp=200',
      threads: 48,
      throttleCount: 0
    });
    expect(info).not.toBeNull();
    expect(info!.perStreamKbps).toBe(200);
    expect(info!.label).toBe('疑似单流限速（sp=200）');
  });

  it('falls back to finalUrl when url has no sp= query parameter', () => {
    const info = detectServerSpeedCap({
      panId: 'quark',
      url: 'https://dl-pc-zb.drive.quark.cn/redirect-entry',
      finalUrl: 'https://dl-pc-zb.drive.quark.cn/final-node?sp=100',
      threads: 48,
      throttleCount: 0
    });
    expect(info).not.toBeNull();
    expect(info!.perStreamKbps).toBe(100);
    expect(info!.label).toBe('疑似单流限速（sp=100）');
  });

  it('keeps the speed-cap hint generic and does not assume UC sp= semantics before real-account capture', () => {
    const quarkInfo = detectServerSpeedCap({
      panId: 'quark',
      url: 'https://dl-pc-zb.drive.quark.cn/file?sp=100',
      threads: 48,
      throttleCount: 0
    });
    expect(quarkInfo).not.toBeNull();
    expect(quarkInfo!.hint).toBe(
      '该链接带有 sp 参数，可能限制单连接速度。实际速度请参考传输中的连接数和单连接均速。'
    );
    expect(quarkInfo!.hint).not.toContain('夸克');

    expect(
      detectServerSpeedCap({
        panId: 'uc',
        url: 'https://dl-pc.drive.uc.cn/file?sp=100',
        threads: 48,
        throttleCount: 0
      })
    ).toBeNull();
  });
});
