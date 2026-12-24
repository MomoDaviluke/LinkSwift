import dns from 'node:dns';
import net from 'node:net';

export interface EndpointCandidate {
  id: string;
  url: string;
  hostname: string;
  ip?: string;
  family?: 4 | 6;
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface EndpointPoolOptions {
  primaryUrl: string;
  mirrorUrls?: string[];
  dnsTtlMs?: number;
  resolveDns?: (hostname: string) => Promise<ResolvedAddress[]>;
  now?: () => number;
}

interface InternalEndpoint extends EndpointCandidate {
  inFlight: number;
  ewmaBps: number;
  successes: number;
  failures: number;
  cooldownUntil: number;
  lastAcquiredSeq: number;
}

interface TrackedUrl {
  url: string;
  hostname: string;
}

interface DnsCacheEntry {
  addresses: ResolvedAddress[];
  cachedAt: number;
}

const DEFAULT_DNS_TTL_MS = 60_000;
const DEFAULT_THROTTLE_COOLDOWN_MS = 15_000;
const DEFAULT_FAILURE_COOLDOWN_MS = 10_000;
const MAX_TRACKED_URLS = 16;
const EWMA_ALPHA = 0.35;

function parseHttpUrl(rawUrl: string): TrackedUrl | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const rawHost = parsed.hostname;
    const hostname =
      rawHost.startsWith('[') && rawHost.endsWith(']')
        ? rawHost.slice(1, -1)
        : rawHost;
    if (!hostname) {
      return null;
    }
    return {
      url: parsed.toString(),
      hostname
    };
  } catch {
    return null;
  }
}

async function defaultResolveDns(hostname: string): Promise<ResolvedAddress[]> {
  const bareHost =
    hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;

  const ipFamily = net.isIP(bareHost);
  if (ipFamily === 4 || ipFamily === 6) {
    return [{ address: bareHost, family: ipFamily }];
  }

  const [v4Result, v6Result] = await Promise.allSettled([
    dns.promises.resolve4(bareHost),
    dns.promises.resolve6(bareHost)
  ]);

  const seen = new Set<string>();
  const resolved: ResolvedAddress[] = [];

  if (v4Result.status === 'fulfilled') {
    for (const address of v4Result.value) {
      if (address && !seen.has(address)) {
        seen.add(address);
        resolved.push({ address, family: 4 });
      }
    }
  }

  // Prefer IPv4 exclusively when available to avoid broken or throttled dual-stack IPv6 routes.
  if (resolved.length > 0) {
    return resolved;
  }

  if (v6Result.status === 'fulfilled') {
    for (const address of v6Result.value) {
      if (address && !seen.has(address)) {
        seen.add(address);
        resolved.push({ address, family: 6 });
      }
    }
  }

  return resolved;
}

function normalizeResolvedAddresses(addresses: ResolvedAddress[]): ResolvedAddress[] {
  const seen = new Set<string>();
  const result: ResolvedAddress[] = [];

  for (const entry of addresses) {
    if (!entry || typeof entry.address !== 'string' || !entry.address) {
      continue;
    }
    if (entry.family !== 4 && entry.family !== 6) {
      continue;
    }
    if (seen.has(entry.address)) {
      continue;
    }
    seen.add(entry.address);
    result.push({ address: entry.address, family: entry.family });
  }

  return result;
}

function createEndpointRecord(
  id: string,
  url: string,
  hostname: string,
  ip?: string,
  family?: 4 | 6
): InternalEndpoint {
  return {
    id,
    url,
    hostname,
    ip,
    family,
    inFlight: 0,
    ewmaBps: 0,
    successes: 0,
    failures: 0,
    cooldownUntil: 0,
    lastAcquiredSeq: 0
  };
}

function isUnexplored(ep: InternalEndpoint): boolean {
  return ep.ewmaBps === 0 && ep.successes === 0 && ep.failures === 0;
}

function effectiveScore(ep: InternalEndpoint): number {
  return ep.ewmaBps / (1 + ep.failures * 0.25);
}

export class EndpointPool {
  private readonly trackedUrls = new Map<string, TrackedUrl>();
  private readonly endpoints = new Map<string, InternalEndpoint>();
  private readonly dnsCache = new Map<string, DnsCacheEntry>();
  private readonly dnsTtlMs: number;
  private readonly resolveDnsFn: (hostname: string) => Promise<ResolvedAddress[]>;
  private readonly nowFn: () => number;
  private acquireSeq = 0;

  constructor(options: EndpointPoolOptions) {
    const primary = parseHttpUrl(options.primaryUrl);
    if (!primary) {
      throw new Error('Invalid primaryUrl for EndpointPool');
    }

    this.dnsTtlMs =
      typeof options.dnsTtlMs === 'number' && Number.isFinite(options.dnsTtlMs) && options.dnsTtlMs > 0
        ? options.dnsTtlMs
        : DEFAULT_DNS_TTL_MS;
    this.resolveDnsFn = options.resolveDns ?? defaultResolveDns;
    this.nowFn = options.now ?? (() => Date.now());

    this.registerUrl(primary);
    if (options.mirrorUrls) {
      for (const mirror of options.mirrorUrls) {
        this.addDynamicUrl(mirror);
      }
    }
  }

  addDynamicUrl(url: string): void {
    if (this.trackedUrls.size >= MAX_TRACKED_URLS) {
      return;
    }
    const parsed = parseHttpUrl(url);
    if (!parsed || this.trackedUrls.has(parsed.url)) {
      return;
    }
    this.registerUrl(parsed);
  }

  async refresh(): Promise<number> {
    const now = this.nowFn();
    const hostnames = new Set<string>();
    for (const tracked of this.trackedUrls.values()) {
      hostnames.add(tracked.hostname);
    }

    await Promise.all(
      Array.from(hostnames).map(async (hostname) => {
        const cached = this.dnsCache.get(hostname);
        if (cached && now - cached.cachedAt < this.dnsTtlMs) {
          return;
        }
        try {
          const raw = await this.resolveDnsFn(hostname);
          const normalized = normalizeResolvedAddresses(raw);
          if (normalized.length > 0 || !cached || cached.addresses.length === 0) {
            this.dnsCache.set(hostname, {
              addresses: normalized,
              cachedAt: this.nowFn()
            });
          }
        } catch {
          // Preserve previously resolved IPs across transient DNS refresh failures;
          // on initial DNS error with no prior IPs, keep fallback candidate active.
          if (!cached || cached.addresses.length === 0) {
            this.dnsCache.delete(hostname);
          }
        }
      })
    );

    this.reconcileAllEndpoints();
    return this.endpoints.size;
  }

  acquire(excludeIds?: ReadonlySet<string>): EndpointCandidate {
    const all = Array.from(this.endpoints.values());
    if (all.length === 0) {
      throw new Error('EndpointPool has no endpoints available');
    }

    let pool = all;
    if (excludeIds && excludeIds.size > 0) {
      const filtered = all.filter((ep) => !excludeIds.has(ep.id));
      if (filtered.length > 0) {
        pool = filtered;
      }
    }

    const now = this.nowFn();
    const healthy = pool.filter((ep) => ep.cooldownUntil <= now);
    const chosen =
      healthy.length > 0 ? this.pickBestHealthy(healthy) : this.pickEarliestCooling(pool);

    this.acquireSeq += 1;
    chosen.inFlight += 1;
    chosen.lastAcquiredSeq = this.acquireSeq;

    return {
      id: chosen.id,
      url: chosen.url,
      hostname: chosen.hostname,
      ip: chosen.ip,
      family: chosen.family
    };
  }

  release(id: string): void {
    const ep = this.endpoints.get(id);
    if (!ep) {
      return;
    }
    ep.inFlight = Math.max(0, ep.inFlight - 1);
  }

  reportThroughput(id: string, bytesPerSec: number): void {
    if (!Number.isFinite(bytesPerSec) || bytesPerSec < 0) {
      return;
    }
    const ep = this.endpoints.get(id);
    if (!ep) {
      return;
    }
    if (ep.ewmaBps === 0 && bytesPerSec > 0) {
      ep.ewmaBps = bytesPerSec;
    } else {
      ep.ewmaBps = EWMA_ALPHA * bytesPerSec + (1 - EWMA_ALPHA) * ep.ewmaBps;
    }
  }

  reportSuccess(id: string): void {
    const ep = this.endpoints.get(id);
    if (!ep) {
      return;
    }
    ep.successes += 1;
    ep.failures = Math.max(0, ep.failures - 1);
    if (ep.cooldownUntil <= this.nowFn()) {
      ep.cooldownUntil = 0;
    }
  }

  reportThrottle(id: string, cooldownMs = DEFAULT_THROTTLE_COOLDOWN_MS): void {
    const ep = this.endpoints.get(id);
    if (!ep) {
      return;
    }
    const safeCooldown =
      Number.isFinite(cooldownMs) && cooldownMs >= 0
        ? cooldownMs
        : DEFAULT_THROTTLE_COOLDOWN_MS;
    ep.cooldownUntil = Math.max(ep.cooldownUntil, this.nowFn() + safeCooldown);
    ep.failures += 1;
  }

  reportFailure(id: string, cooldownMs = DEFAULT_FAILURE_COOLDOWN_MS): void {
    const ep = this.endpoints.get(id);
    if (!ep) {
      return;
    }
    const safeCooldown =
      Number.isFinite(cooldownMs) && cooldownMs >= 0
        ? cooldownMs
        : DEFAULT_FAILURE_COOLDOWN_MS;
    ep.cooldownUntil = Math.max(ep.cooldownUntil, this.nowFn() + safeCooldown);
    ep.failures += 1;
  }

  getEndpointCount(): number {
    return this.endpoints.size;
  }

  getHealthyCount(): number {
    const now = this.nowFn();
    let count = 0;
    for (const ep of this.endpoints.values()) {
      if (ep.cooldownUntil <= now) {
        count += 1;
      }
    }
    return count;
  }

  private registerUrl(tracked: TrackedUrl): void {
    this.trackedUrls.set(tracked.url, tracked);
    this.reconcileUrl(tracked);
  }

  private reconcileAllEndpoints(): void {
    const expectedIds = new Set<string>();
    for (const tracked of this.trackedUrls.values()) {
      const ids = this.reconcileUrl(tracked);
      for (const id of ids) {
        expectedIds.add(id);
      }
    }

    for (const id of Array.from(this.endpoints.keys())) {
      if (!expectedIds.has(id)) {
        this.endpoints.delete(id);
      }
    }
  }

  private reconcileUrl(tracked: TrackedUrl): string[] {
    const cached = this.dnsCache.get(tracked.hostname);
    const hasResolvedIps = cached !== undefined && cached.addresses.length > 0;

    if (hasResolvedIps) {
      const ids: string[] = [];
      // Remove fallback endpoint for this URL if concrete IPs exist
      this.endpoints.delete(`${tracked.url}#fallback`);
      for (const addr of cached.addresses) {
        const id = `${tracked.url}#${addr.address}`;
        ids.push(id);
        if (!this.endpoints.has(id)) {
          this.endpoints.set(
            id,
            createEndpointRecord(id, tracked.url, tracked.hostname, addr.address, addr.family)
          );
        }
      }
      return ids;
    }

    const fallbackId = `${tracked.url}#fallback`;
    if (!this.endpoints.has(fallbackId)) {
      this.endpoints.set(
        fallbackId,
        createEndpointRecord(fallbackId, tracked.url, tracked.hostname)
      );
    }
    return [fallbackId];
  }

  private pickBestHealthy(candidates: InternalEndpoint[]): InternalEndpoint {
    let best = candidates[0];
    for (let i = 1; i < candidates.length; i++) {
      const current = candidates[i];
      if (this.compareHealthy(current, best) < 0) {
        best = current;
      }
    }
    return best;
  }

  private compareHealthy(a: InternalEndpoint, b: InternalEndpoint): number {
    if (a.inFlight !== b.inFlight) {
      return a.inFlight - b.inFlight;
    }

    const aUnexplored = isUnexplored(a);
    const bUnexplored = isUnexplored(b);
    if (aUnexplored !== bUnexplored) {
      return aUnexplored ? -1 : 1;
    }

    if (!aUnexplored && !bUnexplored) {
      const scoreDiff = effectiveScore(b) - effectiveScore(a);
      if (scoreDiff !== 0) {
        return scoreDiff;
      }
      if (a.failures !== b.failures) {
        return a.failures - b.failures;
      }
      if (a.successes !== b.successes) {
        return b.successes - a.successes;
      }
    } else if (a.family !== b.family && (a.family === 4 || b.family === 4)) {
      return a.family === 4 ? -1 : 1;
    }

    return a.lastAcquiredSeq - b.lastAcquiredSeq;
  }

  private pickEarliestCooling(candidates: InternalEndpoint[]): InternalEndpoint {
    let best = candidates[0];
    for (let i = 1; i < candidates.length; i++) {
      const current = candidates[i];
      if (current.cooldownUntil !== best.cooldownUntil) {
        if (current.cooldownUntil < best.cooldownUntil) {
          best = current;
        }
        continue;
      }
      if (current.inFlight !== best.inFlight) {
        if (current.inFlight < best.inFlight) {
          best = current;
        }
        continue;
      }
      if (current.lastAcquiredSeq < best.lastAcquiredSeq) {
        best = current;
      }
    }
    return best;
  }
}
