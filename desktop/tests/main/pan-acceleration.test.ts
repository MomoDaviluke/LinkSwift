import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DownloadManager } from '../../src/main/download/download-manager';
import {
  PAN_ACCELERATION_POLICIES,
  applyPanAcceleration,
  applyPanHeaderDefaults,
  canAutoRefreshBaiduTask,
  canAutoRefreshDriverTask,
  getPanDownloadUserAgent,
  sanitizeDownloadSourceRef
} from '../../src/shared/pan-acceleration';

const tempDirs: string[] = [];
const managers: DownloadManager[] = [];

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.shutdown().catch(() => undefined)));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('pan acceleration policies', () => {
  it('defines a bounded target for all major netdisks and exposes their user agents', () => {
    expect(Object.keys(PAN_ACCELERATION_POLICIES)).toHaveLength(10);
    expect(PAN_ACCELERATION_POLICIES.baidu).toMatchObject({ threads: 32, userAgent: 'pan.baidu.com' });
    expect(PAN_ACCELERATION_POLICIES.quark.threads).toBe(48);
    expect(PAN_ACCELERATION_POLICIES.aliyun.referer).toBe('https://www.alipan.com/');
    expect(PAN_ACCELERATION_POLICIES.uc.extraHeaders?.['Sec-Ch-Ua']).toContain('Chromium');
    expect(PAN_ACCELERATION_POLICIES.uc.threads).toBe(48);
    expect(PAN_ACCELERATION_POLICIES.guangya.threads).toBe(24);
    expect(PAN_ACCELERATION_POLICIES.lanzou.threads).toBe(16);
    expect(getPanDownloadUserAgent('baidu')).toBe('pan.baidu.com');
    expect(getPanDownloadUserAgent('quark')).toContain('QuarkPC/');
    expect(getPanDownloadUserAgent('uc')).toContain('uc-cloud-drive/');
    expect(getPanDownloadUserAgent(undefined)).toBeUndefined();
  });

  it('fills only missing headers case-insensitively without mutating the caller', () => {
    const headers: Record<string, string> = { 'user-agent': 'custom-agent', referer: '   ' };
    const filled = applyPanHeaderDefaults(headers, 'aliyun');
    expect(filled).toEqual({ 'user-agent': 'custom-agent', referer: 'https://www.alipan.com/' });

    const pluginHeaders = applyPanHeaderDefaults({ 'user-agent': 'plugin' }, 'uc');
    expect(pluginHeaders['user-agent']).toBe('plugin');
    expect(pluginHeaders['Sec-Ch-Ua']).toContain('Chromium');
    expect(Object.keys(pluginHeaders).filter((key) => key.toLowerCase() === 'user-agent')).toHaveLength(1);
    expect(headers).toEqual({ 'user-agent': 'custom-agent', referer: '   ' });
  });

  it('does not override explicit extra headers such as Sec-Ch-Ua', () => {
    const result = applyPanAcceleration({
      url: 'https://dl.uc.cn/file/abc',
      panId: 'uc',
      headers: { 'sec-ch-ua': 'explicit-brands' }
    });
    expect(result.headers?.['sec-ch-ua']).toBe('explicit-brands');
    expect(result.headers?.['User-Agent']).toContain('uc-cloud-drive/');
    expect(Object.keys(result.headers ?? {}).filter((key) => key.toLowerCase() === 'sec-ch-ua')).toHaveLength(1);
  });

  it('uses the larger of configured default and pan target unless the task pins threads', () => {
    expect(applyPanAcceleration({ url: 'https://example.test/a', panId: 'baidu' }, 8).threads).toBe(32);
    expect(applyPanAcceleration({ url: 'https://example.test/a', panId: 'quark' }, 12).threads).toBe(48);
    expect(applyPanAcceleration({ url: 'https://example.test/a', panId: 'uc' }, 12).threads).toBe(48);
    expect(applyPanAcceleration({ url: 'https://example.test/a', panId: 'uc' }, 64).threads).toBe(64);
    expect(applyPanAcceleration({ url: 'https://example.test/a', panId: 'uc', threads: 8 }, 12).threads).toBe(8);
    expect(applyPanAcceleration({ url: 'https://example.test/a', panId: 'quark' }, 64).threads).toBe(64);
    expect(applyPanAcceleration({ url: 'https://example.test/a', panId: 'quark' }, 96).threads).toBe(64);
    expect(applyPanAcceleration({ url: 'https://example.test/a', panId: 'baidu', threads: 4 }, 8).threads).toBe(4);
    expect(applyPanAcceleration({ url: 'https://example.test/a', panId: 'baidu', threads: 999 }, 8).threads).toBe(999);
  });

  it('leaves direct or unknown-pan input untouched', () => {
    const input = { url: 'https://example.test/a' };
    expect(applyPanAcceleration(input, 8)).toBe(input);
  });
});

describe('download source refs', () => {
  it('accepts only a matching pan and numeric drive/share file id', () => {
    expect(sanitizeDownloadSourceRef({ panId: 'baidu', fileId: '123456', scope: 'drive' })).toEqual({
      panId: 'baidu',
      fileId: '123456',
      scope: 'drive'
    });
    expect(sanitizeDownloadSourceRef({ panId: 'baidu', fileId: 42, scope: 'share' }, 'baidu')).toEqual({
      panId: 'baidu',
      fileId: '42',
      scope: 'share'
    });
    expect(sanitizeDownloadSourceRef({ panId: 'quark', fileId: '42', scope: 'drive' }, 'baidu')).toBeUndefined();
    expect(sanitizeDownloadSourceRef({ panId: 'baidu', fileId: '../42', scope: 'drive' })).toBeUndefined();
    expect(sanitizeDownloadSourceRef({ panId: 'baidu', fileId: '4'.repeat(25), scope: 'drive' })).toBeUndefined();
    expect(sanitizeDownloadSourceRef({ panId: 'baidu', fileId: '42', scope: 'other' })).toBeUndefined();
    expect(sanitizeDownloadSourceRef(null)).toBeUndefined();
  });

  it('allows automatic refresh only for numeric Baidu drive tasks', () => {
    expect(canAutoRefreshBaiduTask({ panId: 'baidu', sourceRef: { panId: 'baidu', fileId: '42', scope: 'drive' } })).toBe(true);
    expect(canAutoRefreshBaiduTask({ panId: 'baidu', sourceRef: { panId: 'baidu', fileId: '42', scope: 'share' } })).toBe(false);
    expect(canAutoRefreshBaiduTask({ panId: 'baidu' })).toBe(false);
    expect(canAutoRefreshBaiduTask({ panId: 'quark', sourceRef: { panId: 'baidu', fileId: '42', scope: 'drive' } })).toBe(false);
  });

  it('validates per-pan alphanumeric source refs for all native cloud drivers', () => {
    expect(sanitizeDownloadSourceRef({ panId: 'quark', fileId: 'fid_abc123', scope: 'drive' })).toEqual({
      panId: 'quark',
      fileId: 'fid_abc123',
      scope: 'drive'
    });
    expect(sanitizeDownloadSourceRef({ panId: 'aliyun', fileId: '65f1a2b3-c4d5', scope: 'drive' })).toEqual({
      panId: 'aliyun',
      fileId: '65f1a2b3-c4d5',
      scope: 'drive'
    });
    expect(sanitizeDownloadSourceRef({ panId: 'tcloud', fileId: '-11', scope: 'drive' })).toEqual({
      panId: 'tcloud',
      fileId: '-11',
      scope: 'drive'
    });
    expect(sanitizeDownloadSourceRef({ panId: 'mcloud', fileId: '00019700101000000001', scope: 'drive' })).toEqual({
      panId: 'mcloud',
      fileId: '00019700101000000001',
      scope: 'drive'
    });
    expect(sanitizeDownloadSourceRef({ panId: 'quark', fileId: '../escape', scope: 'drive' })).toBeUndefined();
    expect(sanitizeDownloadSourceRef({ panId: 'mcloud', fileId: 'a/b', scope: 'drive' })).toBeUndefined();
    expect(sanitizeDownloadSourceRef({ panId: 'pan123', fileId: 'not-numeric', scope: 'drive' })).toBeUndefined();
    expect(
      canAutoRefreshDriverTask({
        panId: 'quark',
        sourceRef: { panId: 'quark', fileId: 'fid_abc123', scope: 'drive' }
      })
    ).toBe(true);
    expect(
      canAutoRefreshDriverTask({
        panId: 'lanzou',
        sourceRef: { panId: 'lanzou', fileId: 'abc123', scope: 'drive' }
      })
    ).toBe(false);
  });
});

describe('DownloadManager policy integration', () => {
  it('applies the pan profile on enqueue, clamps threads, and keeps only valid source refs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'linkswift-pan-accel-'));
    tempDirs.push(dir);
    const manager = new DownloadManager({
      stateFilePath: join(dir, 'downloads.json'),
      defaultDownloadDir: dir,
      defaultThreads: 8,
      maxConcurrentTasks: 1,
      speedLimitBps: 0,
      telemetryIntervalMs: 60_000
    });
    managers.push(manager);

    const snap = await manager.enqueue({
      url: 'http://127.0.0.1:9/probe.bin',
      panId: 'baidu',
      headers: { 'User-Agent': 'explicit-agent' },
      sourceRef: { panId: 'baidu', fileId: '12345', scope: 'drive' }
    });
    expect(snap.threads).toBe(32);
    expect(snap.headers['User-Agent']).toBe('explicit-agent');
    expect(snap.sourceRef).toEqual({ panId: 'baidu', fileId: '12345', scope: 'drive' });

    const invalid = await manager.enqueue({
      url: 'http://127.0.0.1:9/other.bin',
      panId: 'baidu',
      sourceRef: { panId: 'baidu', fileId: 'not-numeric', scope: 'drive' }
    });
    expect(invalid.headers['User-Agent']).toBe('pan.baidu.com');
    expect(invalid.threads).toBe(32);
    expect(invalid.sourceRef).toBeUndefined();
  });
});
