import { describe, expect, it } from 'vitest';
import { PANS } from '../../src/shared/pans';
import type {
  DriverAuthStatus,
  DriverCapabilities,
  NativeFileEntry,
  NativeListDirResult
} from '../../src/shared/types';
import { DriverRegistry } from '../../src/main/drivers/registry';
import { DriverError, type PanDriver, type ResolvedDownloadLink } from '../../src/main/drivers/types';

function makeMockDriver(overrides: Partial<PanDriver> & { id: string; name: string }): PanDriver {
  const defaultCaps: DriverCapabilities = {
    browse: true,
    search: true,
    directDownload: true,
    shareResolve: false,
    authKind: 'oauth'
  };
  return {
    capabilities: defaultCaps,
    async getAuthStatus(): Promise<DriverAuthStatus> {
      return { authenticated: true, mode: 'native' };
    },
    async listDir(): Promise<NativeListDirResult> {
      return {
        driverId: overrides.id,
        path: '/',
        breadcrumbs: [{ label: '根目录', path: '/' }],
        items: [],
        hasMore: false
      };
    },
    async getDownloadLink(entry: NativeFileEntry): Promise<ResolvedDownloadLink> {
      return {
        url: `https://example.com/${encodeURIComponent(entry.name)}`,
        filename: entry.name,
        headers: {}
      };
    },
    ...overrides
  };
}

describe('DriverError', () => {
  it('uses fixed Chinese defaults and retryable flags per error code', () => {
    const authErr = new DriverError('AUTH_REQUIRED');
    expect(authErr.name).toBe('DriverError');
    expect(authErr.code).toBe('AUTH_REQUIRED');
    expect(authErr.retryable).toBe(false);
    expect(authErr.message).toContain('登录');

    const netErr = new DriverError('NETWORK');
    expect(netErr.retryable).toBe(true);
    expect(netErr.message).toContain('网络');

    const rateErr = new DriverError('RATE_LIMITED', undefined, { retryable: false });
    expect(rateErr.retryable).toBe(false);

    const customErr = new DriverError('FORBIDDEN', '该文件已限制分享');
    expect(customErr.message).toBe('该文件已限制分享');
  });
});

describe('DriverRegistry', () => {
  it('registers, retrieves, checks, and unregisters drivers', () => {
    const registry = new DriverRegistry();
    const baidu = makeMockDriver({ id: 'baidu', panId: 'baidu', name: '百度网盘' });

    expect(registry.has('baidu')).toBe(false);
    expect(registry.get('baidu')).toBeUndefined();
    expect(registry.getModeForPan('baidu')).toBe('compat-web');

    registry.register(baidu);
    expect(registry.has('baidu')).toBe(true);
    expect(registry.get('baidu')).toBe(baidu);
    expect(registry.getModeForPan('baidu')).toBe('native');
    expect(registry.getModeForPan('aliyun')).toBe('compat-web');

    expect(registry.unregister('baidu')).toBe(true);
    expect(registry.unregister('baidu')).toBe(false);
    expect(registry.has('baidu')).toBe(false);
    expect(registry.getModeForPan('baidu')).toBe('compat-web');
  });

  it('rejects drivers with empty id', () => {
    const registry = new DriverRegistry();
    expect(() => registry.register(makeMockDriver({ id: '   ', name: 'Invalid' }))).toThrow();
  });

  it('lists deterministic summaries combining native pans, compat-web fallbacks, and sorted webdav mounts', () => {
    const registry = new DriverRegistry();

    const baidu = makeMockDriver({
      id: 'baidu',
      panId: 'baidu',
      name: '百度网盘',
      capabilities: {
        browse: true,
        search: true,
        directDownload: true,
        shareResolve: false,
        authKind: 'oauth'
      }
    });
    const lanzou = makeMockDriver({
      id: 'lanzou',
      panId: 'lanzou',
      name: '蓝奏云',
      capabilities: {
        browse: false,
        search: false,
        directDownload: true,
        shareResolve: true,
        authKind: 'none'
      }
    });
    const davB = makeMockDriver({
      id: 'webdav:b-mount',
      mountId: 'b-mount',
      name: 'NAS 备份',
      capabilities: {
        browse: true,
        search: true,
        directDownload: true,
        shareResolve: false,
        authKind: 'basic'
      }
    });
    const davA = makeMockDriver({
      id: 'webdav:a-mount',
      mountId: 'a-mount',
      name: 'OpenList',
      capabilities: {
        browse: true,
        search: true,
        directDownload: true,
        shareResolve: false,
        authKind: 'basic'
      }
    });

    // Register out of order to verify deterministic output ordering
    registry.register(davB);
    registry.register(lanzou);
    registry.register(davA);
    registry.register(baidu);

    const summaries = registry.listSummaries();
    expect(summaries).toHaveLength(PANS.length + 2);

    // First PANS.length entries follow PANS order
    expect(summaries.slice(0, PANS.length).map((s) => s.id)).toEqual(PANS.map((p) => p.id));

    const baiduSummary = summaries.find((s) => s.id === 'baidu');
    expect(baiduSummary).toMatchObject({
      id: 'baidu',
      panId: 'baidu',
      name: '百度网盘',
      mode: 'native',
      capabilities: {
        browse: true,
        search: true,
        directDownload: true,
        shareResolve: false,
        authKind: 'oauth'
      }
    });

    const quarkSummary = summaries.find((s) => s.id === 'quark');
    expect(quarkSummary).toMatchObject({
      id: 'quark',
      panId: 'quark',
      name: '夸克网盘',
      mode: 'compat-web',
      capabilities: {
        browse: false,
        search: false,
        directDownload: false,
        shareResolve: false,
        authKind: 'cookie'
      }
    });

    const lanzouSummary = summaries.find((s) => s.id === 'lanzou');
    expect(lanzouSummary).toMatchObject({
      id: 'lanzou',
      panId: 'lanzou',
      mode: 'native',
      capabilities: {
        browse: false,
        search: false,
        directDownload: true,
        shareResolve: true,
        authKind: 'none'
      }
    });

    // Extra dynamic mounts appended in deterministic id order
    expect(summaries.slice(PANS.length).map((s) => s.id)).toEqual([
      'webdav:a-mount',
      'webdav:b-mount'
    ]);
    expect(summaries[PANS.length]).toMatchObject({
      id: 'webdav:a-mount',
      mountId: 'a-mount',
      mode: 'native'
    });

    // Mutating returned summary capabilities must not affect internal driver capabilities
    baiduSummary!.capabilities.browse = false;
    expect(registry.get('baidu')?.capabilities.browse).toBe(true);
  });

  it('replaces existing driver when re-registered and detects panId-mapped native drivers', () => {
    const registry = new DriverRegistry();
    registry.register(makeMockDriver({ id: 'quark-custom', panId: 'quark', name: '夸克自定义' }));

    expect(registry.getModeForPan('quark')).toBe('native');
    const quarkRow = registry.listSummaries().find((s) => s.panId === 'quark');
    expect(quarkRow).toMatchObject({
      id: 'quark-custom',
      panId: 'quark',
      name: '夸克自定义',
      mode: 'native'
    });
  });
});
