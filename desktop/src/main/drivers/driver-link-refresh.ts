import { canAutoRefreshDriverTask } from '../../shared/pan-acceleration';
import type { DownloadTaskSnapshot, NativeFileEntry, PanId } from '../../shared/types';
import type { LinkRefreshProvider, RefreshedLink } from '../pan/link-refresh';
import type { DriverRegistry } from './registry';
import { DriverError } from './types';

/** All non-Baidu cloud pans that support native drive-scoped link refresh. */
export const AUTO_REFRESHABLE_DRIVER_PANS: readonly PanId[] = [
  'quark',
  'uc',
  'aliyun',
  'pan123',
  'tcloud',
  'mcloud',
  'xunlei',
  'guangya'
];

export class DriverLinkRefreshProvider implements LinkRefreshProvider {
  readonly panId: PanId;
  private readonly registry: Pick<DriverRegistry, 'get'>;

  constructor(panId: PanId, registry: Pick<DriverRegistry, 'get'>) {
    this.panId = panId;
    this.registry = registry;
  }

  canRefresh(task: DownloadTaskSnapshot): boolean {
    return task.panId === this.panId && canAutoRefreshDriverTask(task);
  }

  async refresh(task: DownloadTaskSnapshot): Promise<RefreshedLink> {
    if (!this.canRefresh(task) || !task.sourceRef) {
      throw new DriverError('UNSUPPORTED', '当前任务缺少有效的网盘续链信息', {
        retryable: false
      });
    }

    const driver = this.registry.get(this.panId);
    if (!driver) {
      throw new DriverError('UNSUPPORTED', '未找到对应的网盘原生驱动', {
        retryable: false
      });
    }

    const entry: NativeFileEntry = {
      id: task.sourceRef.fileId,
      name: task.filename || 'download',
      path: `/${task.filename || 'download'}`,
      isDir: false,
      sizeBytes: task.totalBytes > 0 ? Math.floor(task.totalBytes) : 0,
      updatedAt: 0,
      panId: this.panId,
      driverId: driver.id
    };

    const resolved = await driver.getDownloadLink(entry);
    return {
      url: resolved.url,
      headers: { ...resolved.headers },
      ...(resolved.mirrorUrls && resolved.mirrorUrls.length > 0
        ? { mirrorUrls: [...resolved.mirrorUrls] }
        : {}),
      // Replace headers completely so stale Cookie/Authorization headers from a prior host
      // can never leak onto a refreshed CDN URL whose host is outside the credential whitelist.
      replaceHeaders: true
    };
  }
}

export function createDriverLinkRefreshProviders(
  registry: Pick<DriverRegistry, 'get'>
): LinkRefreshProvider[] {
  return AUTO_REFRESHABLE_DRIVER_PANS.map((panId) => new DriverLinkRefreshProvider(panId, registry));
}
