import { describe, expect, it, vi } from 'vitest';
import {
  AUTO_REFRESHABLE_DRIVER_PANS,
  DriverLinkRefreshProvider,
  createDriverLinkRefreshProviders
} from '../../src/main/drivers/driver-link-refresh';
import { DriverRegistry } from '../../src/main/drivers/registry';
import { DriverError, type PanDriver, type ResolvedDownloadLink } from '../../src/main/drivers/types';
import { LinkRefreshCoordinator } from '../../src/main/pan/link-refresh';
import type { DownloadTaskSnapshot, NativeFileEntry, PanId, UpdateTaskUrlInput } from '../../src/shared/types';

function makeTask(overrides: Partial<DownloadTaskSnapshot> = {}): DownloadTaskSnapshot {
  return {
    id: 'task-1',
    url: 'https://dl.quark.cn/old.bin',
    filename: 'video.mp4',
    saveDir: 'C:/Downloads',
    targetPath: 'C:/Downloads/video.mp4',
    headers: {
      'User-Agent': 'OldUA',
      Cookie: '__pus=secret-old-cookie',
      Referer: 'https://pan.quark.cn/'
    },
    panId: 'quark',
    sourceRef: {
      panId: 'quark',
      fileId: 'fid_abc_123',
      scope: 'drive'
    },
    status: 'expired',
    totalBytes: 4096,
    downloadedBytes: 512,
    speedBps: 0,
    etaSeconds: null,
    threads: 16,
    supportsRange: true,
    segments: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  };
}

function makeFakeDriver(
  panId: PanId,
  getDownloadLinkImpl: (entry: NativeFileEntry) => Promise<ResolvedDownloadLink>
): PanDriver {
  return {
    id: panId,
    panId,
    name: `Mock ${panId}`,
    capabilities: {
      browse: true,
      search: true,
      directDownload: true,
      shareResolve: false,
      authKind: 'cookie'
    },
    getAuthStatus: async () => ({ authenticated: true, mode: 'native' }),
    listDir: async () => ({
      driverId: panId,
      path: '/',
      breadcrumbs: [],
      items: [],
      hasMore: false
    }),
    getDownloadLink: getDownloadLinkImpl
  };
}

describe('DriverLinkRefreshProvider', () => {
  it('covers all 8 non-Baidu drive-based cloud pans', () => {
    expect([...AUTO_REFRESHABLE_DRIVER_PANS]).toEqual([
      'quark',
      'uc',
      'aliyun',
      'pan123',
      'tcloud',
      'mcloud',
      'xunlei',
      'guangya'
    ]);
    const registry = new DriverRegistry();
    const providers = createDriverLinkRefreshProviders(registry);
    expect(providers.map((p) => p.panId)).toEqual([...AUTO_REFRESHABLE_DRIVER_PANS]);
  });

  it('matches only drive-scoped tasks with valid fileId for its own pan', () => {
    const registry = new DriverRegistry();
    const provider = new DriverLinkRefreshProvider('quark', registry);

    expect(provider.canRefresh(makeTask())).toBe(true);
    expect(provider.canRefresh(makeTask({ panId: 'uc' }))).toBe(false);
    expect(
      provider.canRefresh(
        makeTask({ sourceRef: { panId: 'quark', fileId: 'fid_abc_123', scope: 'share' } })
      )
    ).toBe(false);
    expect(
      provider.canRefresh(
        makeTask({ sourceRef: { panId: 'quark', fileId: '../escape', scope: 'drive' } })
      )
    ).toBe(false);
    expect(provider.canRefresh(makeTask({ sourceRef: undefined }))).toBe(false);
  });

  it('calls registered driver.getDownloadLink and returns replaceHeaders=true with mirrorUrls', async () => {
    const getDownloadLink = vi.fn(async (entry: NativeFileEntry): Promise<ResolvedDownloadLink> => {
      expect(entry).toMatchObject({
        id: 'xl_file_99',
        name: 'movie.mkv',
        isDir: false,
        sizeBytes: 8192,
        panId: 'xunlei',
        driverId: 'xunlei'
      });
      return {
        url: 'https://cdn1.xunlei.com/fresh',
        filename: entry.name,
        headers: {},
        mirrorUrls: ['https://cdn2.xunlei.com/fresh'],
        panId: 'xunlei'
      };
    });

    const registry = new DriverRegistry();
    registry.register(makeFakeDriver('xunlei', getDownloadLink));
    const provider = new DriverLinkRefreshProvider('xunlei', registry);

    const refreshed = await provider.refresh(
      makeTask({
        panId: 'xunlei',
        filename: 'movie.mkv',
        totalBytes: 8192,
        sourceRef: { panId: 'xunlei', fileId: 'xl_file_99', scope: 'drive' }
      })
    );

    expect(getDownloadLink).toHaveBeenCalledTimes(1);
    expect(refreshed).toEqual({
      url: 'https://cdn1.xunlei.com/fresh',
      headers: {},
      mirrorUrls: ['https://cdn2.xunlei.com/fresh'],
      replaceHeaders: true
    });
  });

  it('replaces stale Cookie headers on LinkRefreshCoordinator when refreshed link omits Cookie', async () => {
    const registry = new DriverRegistry();
    registry.register(
      makeFakeDriver('quark', async () => ({
        url: 'https://dl-cdn.alicdn.com/public-signed-object',
        filename: 'video.mp4',
        headers: {
          'User-Agent': 'QuarkPC',
          Referer: 'https://pan.quark.cn/'
        },
        panId: 'quark'
      }))
    );

    const updateUrlAndResume = vi.fn(
      async (_input: UpdateTaskUrlInput): Promise<DownloadTaskSnapshot | null> =>
        makeTask({ status: 'queued' })
    );
    const events: string[] = [];
    const coordinator = new LinkRefreshCoordinator({
      engine: { updateUrlAndResume },
      providers: [new DriverLinkRefreshProvider('quark', registry)],
      baseDelayMs: 0,
      onEvent: (evt) => events.push(`${evt.panId}:${evt.outcome}`)
    });

    coordinator.handleTelemetry({
      tasks: [makeTask()],
      totalSpeedBps: 0,
      activeCount: 0,
      timestamp: Date.now()
    });

    await vi.waitFor(() => {
      expect(updateUrlAndResume).toHaveBeenCalledTimes(1);
    });

    const callArg = updateUrlAndResume.mock.calls[0][0];
    expect(callArg.url).toBe('https://dl-cdn.alicdn.com/public-signed-object');
    expect(callArg.headers).toEqual({
      'User-Agent': 'QuarkPC',
      Referer: 'https://pan.quark.cn/'
    });
    expect(callArg.headers).not.toHaveProperty('Cookie');
    expect(events).toEqual(['quark:attempt', 'quark:refreshed']);
    coordinator.stop();
  });

  it('immediately exhausts without retry when driver throws non-retryable AUTH_REQUIRED', async () => {
    const registry = new DriverRegistry();
    registry.register(
      makeFakeDriver('aliyun', async () => {
        throw new DriverError('AUTH_REQUIRED', '阿里云盘未登录', { retryable: false });
      })
    );

    const updateUrlAndResume = vi.fn();
    const outcomes: Array<{ outcome: string; errorCode?: string }> = [];
    const coordinator = new LinkRefreshCoordinator({
      engine: { updateUrlAndResume },
      providers: [new DriverLinkRefreshProvider('aliyun', registry)],
      maxAttempts: 3,
      baseDelayMs: 0,
      onEvent: (evt) => outcomes.push({ outcome: evt.outcome, errorCode: evt.errorCode })
    });

    coordinator.handleTelemetry({
      tasks: [
        makeTask({
          panId: 'aliyun',
          sourceRef: { panId: 'aliyun', fileId: 'file_ali_01', scope: 'drive' }
        })
      ],
      totalSpeedBps: 0,
      activeCount: 0,
      timestamp: Date.now()
    });

    await vi.waitFor(() => {
      expect(outcomes).toContainEqual({ outcome: 'exhausted', errorCode: 'AUTH_REQUIRED' });
    });
    expect(updateUrlAndResume).not.toHaveBeenCalled();
    coordinator.stop();
  });

  it('explicitly clears stale mirrorUrls when refreshed link returns only a primary URL', async () => {
    const registry = new DriverRegistry();
    registry.register(
      makeFakeDriver('xunlei', async () => ({
        url: 'https://cdn-fresh.xunlei.com/file.zip',
        filename: 'file.zip',
        headers: {},
        panId: 'xunlei'
      }))
    );

    const updateUrlAndResume = vi.fn(
      async (_input: UpdateTaskUrlInput): Promise<DownloadTaskSnapshot | null> =>
        makeTask({ status: 'queued' })
    );
    const coordinator = new LinkRefreshCoordinator({
      engine: { updateUrlAndResume },
      providers: [new DriverLinkRefreshProvider('xunlei', registry)],
      baseDelayMs: 0
    });

    coordinator.handleTelemetry({
      tasks: [
        makeTask({
          panId: 'xunlei',
          mirrorUrls: ['https://cdn-stale.xunlei.com/expired.zip'],
          sourceRef: { panId: 'xunlei', fileId: 'xl_99', scope: 'drive' }
        })
      ],
      totalSpeedBps: 0,
      activeCount: 0,
      timestamp: Date.now()
    });

    await vi.waitFor(() => {
      expect(updateUrlAndResume).toHaveBeenCalledTimes(1);
    });
    expect(updateUrlAndResume.mock.calls[0][0].mirrorUrls).toEqual([]);
    coordinator.stop();
  });

  it('rejects embedded credentials on refreshed URLs and caps/filters refreshed mirrorUrls', async () => {
    const registry = new DriverRegistry();
    registry.register(
      makeFakeDriver('quark', async () => ({
        url: 'https://user:secret@dl.quark.cn/file.bin',
        filename: 'file.bin',
        headers: {},
        panId: 'quark'
      }))
    );

    const updateUrlAndResume = vi.fn();
    const outcomes: Array<{ outcome: string; errorCode?: string }> = [];
    const coordinator = new LinkRefreshCoordinator({
      engine: { updateUrlAndResume },
      providers: [new DriverLinkRefreshProvider('quark', registry)],
      baseDelayMs: 0,
      onEvent: (evt) => outcomes.push({ outcome: evt.outcome, errorCode: evt.errorCode })
    });

    coordinator.handleTelemetry({
      tasks: [makeTask()],
      totalSpeedBps: 0,
      activeCount: 0,
      timestamp: Date.now()
    });

    await vi.waitFor(() => {
      expect(outcomes).toContainEqual({ outcome: 'exhausted', errorCode: 'INVALID_LINK' });
    });
    expect(updateUrlAndResume).not.toHaveBeenCalled();
    coordinator.stop();

    // Also verify mirror cap (16) and embedded-cred mirror dropping
    const mirrorRegistry = new DriverRegistry();
    const manyMirrors = [
      'https://u:p@cdn.xunlei.com/cred',
      'https://cdn.xunlei.com/bad\r\nheader',
      ...Array.from({ length: 20 }, (_, i) => `https://m${i}.xunlei.com/file`)
    ];
    mirrorRegistry.register(
      makeFakeDriver('xunlei', async () => ({
        url: 'https://primary.xunlei.com/file',
        filename: 'file.bin',
        headers: {},
        mirrorUrls: manyMirrors,
        panId: 'xunlei'
      }))
    );
    const updateMirrors = vi.fn(
      async (_input: UpdateTaskUrlInput): Promise<DownloadTaskSnapshot | null> =>
        makeTask({ status: 'queued' })
    );
    const coord2 = new LinkRefreshCoordinator({
      engine: { updateUrlAndResume: updateMirrors },
      providers: [new DriverLinkRefreshProvider('xunlei', mirrorRegistry)],
      baseDelayMs: 0
    });
    coord2.handleTelemetry({
      tasks: [
        makeTask({
          panId: 'xunlei',
          sourceRef: { panId: 'xunlei', fileId: 'xl_cap', scope: 'drive' }
        })
      ],
      totalSpeedBps: 0,
      activeCount: 0,
      timestamp: Date.now()
    });
    await vi.waitFor(() => {
      expect(updateMirrors).toHaveBeenCalledTimes(1);
    });
    const sentMirrors = updateMirrors.mock.calls[0][0].mirrorUrls ?? [];
    expect(sentMirrors).toHaveLength(16);
    expect(sentMirrors.some((u) => u.includes('u:p@'))).toBe(false);
    coord2.stop();
  });
});
