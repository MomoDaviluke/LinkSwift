import { PANS, getRequiredAuthCookieNames } from '../../shared/pans';
import type { PanId } from '../../shared/types';

type Marker = { domain?: string; name: string; value: string };
const names = new Set(
  PANS.flatMap(pan => getRequiredAuthCookieNames(pan.id).map(name => name.toLowerCase()))
);

export class LoginMonitor {
  private timer?: ReturnType<typeof setTimeout>;
  private revision = 0;
  private disposed = false;

  constructor(
    private readonly read: () => Promise<Marker[]>,
    private readonly update: (id: PanId, detected: boolean) => void
  ) {}

  readonly changed = (_event: unknown, marker: Marker): void => {
    if (names.has(marker.name.toLowerCase())) this.schedule();
  };

  schedule(): void {
    if (this.disposed || this.timer) return;
    const revision = ++this.revision;
    this.timer = setTimeout(async () => {
      this.timer = undefined;
      const rows = await this.read().catch(() => null);
      if (!rows || revision !== this.revision) return;
      const markers = rows.filter(row => row.value && names.has(row.name.toLowerCase()));
      for (const pan of PANS) {
        const requiredNames = getRequiredAuthCookieNames(pan.id);
        this.update(pan.id, markers.some(row => {
          const domain = row.domain?.replace(/^\./, '').toLowerCase();
          return domain && pan.cookieDomains.some(d => domain === d || domain.endsWith('.' + d))
            && requiredNames.some(n => n.toLowerCase() === row.name.toLowerCase());
        }));
      }
    }, 100);
  }

  dispose(): void {
    this.disposed = true;
    this.revision++;
    clearTimeout(this.timer);
  }
}
