import { PANS } from '../../shared/pans';
import type { DriverCapabilities, DriverMode, DriverSummary, PanId } from '../../shared/types';
import type { PanDriver } from './types';

const COMPAT_WEB_CAPABILITIES: DriverCapabilities = {
  browse: false,
  search: false,
  directDownload: false,
  shareResolve: false,
  authKind: 'cookie'
};

function cloneCapabilities(capabilities: DriverCapabilities): DriverCapabilities {
  return {
    browse: capabilities.browse,
    search: capabilities.search,
    directDownload: capabilities.directDownload,
    shareResolve: capabilities.shareResolve,
    authKind: capabilities.authKind
  };
}

function toNativeSummary(driver: PanDriver): DriverSummary {
  return {
    id: driver.id,
    ...(driver.panId ? { panId: driver.panId } : {}),
    ...(driver.mountId ? { mountId: driver.mountId } : {}),
    name: driver.name,
    mode: 'native',
    capabilities: cloneCapabilities(driver.capabilities)
  };
}

export class DriverRegistry {
  private readonly drivers = new Map<string, PanDriver>();

  register(driver: PanDriver): void {
    const id = typeof driver?.id === 'string' ? driver.id.trim() : '';
    if (!id) {
      throw new Error('驱动 ID 不能为空');
    }
    this.drivers.set(id, driver);
  }

  unregister(driverId: string): boolean {
    if (typeof driverId !== 'string') return false;
    return this.drivers.delete(driverId);
  }

  get(driverId: string): PanDriver | undefined {
    if (typeof driverId !== 'string') return undefined;
    return this.drivers.get(driverId);
  }

  has(driverId: string): boolean {
    if (typeof driverId !== 'string') return false;
    return this.drivers.has(driverId);
  }

  getModeForPan(panId: PanId): DriverMode {
    return this.findDriverForPan(panId) ? 'native' : 'compat-web';
  }

  listSummaries(): DriverSummary[] {
    const summaries: DriverSummary[] = [];
    const emittedDriverIds = new Set<string>();

    for (const pan of PANS) {
      const nativeDriver = this.findDriverForPan(pan.id);
      if (nativeDriver) {
        summaries.push(toNativeSummary(nativeDriver));
        emittedDriverIds.add(nativeDriver.id);
      } else {
        summaries.push({
          id: pan.id,
          panId: pan.id,
          name: pan.name,
          mode: 'compat-web',
          capabilities: cloneCapabilities(COMPAT_WEB_CAPABILITIES)
        });
      }
    }

    const extraDrivers = Array.from(this.drivers.values())
      .filter((driver) => !emittedDriverIds.has(driver.id))
      .sort((a, b) => a.id.localeCompare(b.id));

    for (const driver of extraDrivers) {
      summaries.push(toNativeSummary(driver));
    }

    return summaries;
  }

  private findDriverForPan(panId: PanId): PanDriver | undefined {
    const direct = this.drivers.get(panId);
    if (direct) return direct;
    for (const driver of this.drivers.values()) {
      if (driver.panId === panId) {
        return driver;
      }
    }
    return undefined;
  }
}
