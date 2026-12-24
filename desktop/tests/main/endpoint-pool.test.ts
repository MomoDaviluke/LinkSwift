import { describe, expect, it, vi } from 'vitest';
import { EndpointPool } from '../../src/main/download/endpoint-pool';

describe('EndpointPool', () => {
  it('spreads concurrent and sequential acquires across 3 resolved IPv4 endpoints', async () => {
    const resolveDns = vi.fn(async () => [
      { address: '198.51.100.1', family: 4 as const },
      { address: '198.51.100.2', family: 4 as const },
      { address: '198.51.100.3', family: 4 as const }
    ]);

    const pool = new EndpointPool({
      primaryUrl: 'https://cdn.example.com/archive.zip',
      resolveDns
    });

    const count = await pool.refresh();
    expect(count).toBe(3);
    expect(pool.getEndpointCount()).toBe(3);
    expect(pool.getHealthyCount()).toBe(3);

    // Concurrent acquires should spread across all 3 IPs instead of sticking to IP #1
    const first = pool.acquire();
    const second = pool.acquire();
    const third = pool.acquire();

    expect(new Set([first.ip, second.ip, third.ip])).toEqual(
      new Set(['198.51.100.1', '198.51.100.2', '198.51.100.3'])
    );
    expect(first.family).toBe(4);
    expect(first.hostname).toBe('cdn.example.com');

    pool.release(first.id);
    pool.release(second.id);
    pool.release(third.id);

    // Sequential acquires with no feedback should still round-robin across all 3 IPs
    const seqIps: Array<string | undefined> = [];
    for (let i = 0; i < 3; i++) {
      const picked = pool.acquire();
      seqIps.push(picked.ip);
      pool.release(picked.id);
    }
    expect(new Set(seqIps).size).toBe(3);
  });

  it('prefers higher EWMA throughput, avoids cooling endpoints, and recovers after cooldown expires', async () => {
    let clock = 10_000;
    const pool = new EndpointPool({
      primaryUrl: 'https://cdn.example.com/file.bin',
      now: () => clock,
      resolveDns: async () => [
        { address: '203.0.113.10', family: 4 as const },
        { address: '203.0.113.20', family: 4 as const }
      ]
    });

    await pool.refresh();

    const a = pool.acquire();
    pool.reportThroughput(a.id, 10_000_000);
    pool.reportSuccess(a.id);
    pool.release(a.id);

    const b = pool.acquire();
    expect(b.id).not.toBe(a.id);
    pool.reportThroughput(b.id, 2_000_000);
    pool.reportSuccess(b.id);
    pool.release(b.id);

    // Both explored: higher EWMA endpoint (a) should be preferred
    const fastPick = pool.acquire();
    expect(fastPick.id).toBe(a.id);
    pool.release(fastPick.id);

    // Throttle fastPick -> cooldown 15_000ms
    pool.reportThrottle(a.id, 15_000);
    expect(pool.getHealthyCount()).toBe(1);

    const fallbackToSlower = pool.acquire();
    expect(fallbackToSlower.id).toBe(b.id);
    pool.release(fallbackToSlower.id);

    // Advance just before cooldown expiry -> still cooling
    clock += 14_999;
    expect(pool.getHealthyCount()).toBe(1);
    const stillSlower = pool.acquire();
    expect(stillSlower.id).toBe(b.id);
    pool.release(stillSlower.id);

    // Advance past cooldown expiry -> fastPick recovers
    clock += 1;
    expect(pool.getHealthyCount()).toBe(2);
    // Report another sample on a so its EWMA remains clearly dominant even with 1 failure penalty
    pool.reportThroughput(a.id, 12_000_000);
    pool.reportSuccess(a.id);
    const recovered = pool.acquire();
    expect(recovered.id).toBe(a.id);
    pool.release(recovered.id);
  });

  it('gracefully falls back to ip: undefined when DNS rejects with ENOTFOUND or returns empty array', async () => {
    const rejectingPool = new EndpointPool({
      primaryUrl: 'https://missing.example.invalid/asset.iso',
      resolveDns: async () => {
        const err = new Error('getaddrinfo ENOTFOUND missing.example.invalid') as NodeJS.ErrnoException;
        err.code = 'ENOTFOUND';
        throw err;
      }
    });

    await expect(rejectingPool.refresh()).resolves.toBe(1);
    expect(rejectingPool.getEndpointCount()).toBe(1);
    expect(rejectingPool.getHealthyCount()).toBe(1);

    const candidate1 = rejectingPool.acquire();
    expect(candidate1.url).toBe('https://missing.example.invalid/asset.iso');
    expect(candidate1.hostname).toBe('missing.example.invalid');
    expect(candidate1.ip).toBeUndefined();
    rejectingPool.release(candidate1.id);

    const emptyPool = new EndpointPool({
      primaryUrl: 'https://empty-dns.example.com/asset.iso',
      resolveDns: async () => []
    });

    await expect(emptyPool.refresh()).resolves.toBe(1);
    const candidate2 = emptyPool.acquire();
    expect(candidate2.ip).toBeUndefined();
    emptyPool.release(candidate2.id);
  });

  it('fails over immediately from unreachable IPv6 to IPv4 and picks earliest-cooldown when all are cooling', async () => {
    let clock = 50_000;
    const pool = new EndpointPool({
      primaryUrl: 'https://dualstack.example.com/big.tar.gz',
      now: () => clock,
      resolveDns: async () => [
        { address: '2001:db8::1', family: 6 as const },
        { address: '192.0.2.50', family: 4 as const }
      ]
    });

    await pool.refresh();
    expect(pool.getEndpointCount()).toBe(2);

    const first = pool.acquire();
    const secondCandidate = pool.acquire();
    pool.release(first.id);
    pool.release(secondCandidate.id);

    // Unexplored IPv4 must be preferred ahead of unexplored IPv6
    expect(first.family).toBe(4);
    expect(secondCandidate.family).toBe(6);

    const v6 = secondCandidate;
    const v4 = first;
    expect(v6.ip).toBe('2001:db8::1');
    expect(v4.ip).toBe('192.0.2.50');

    // Simulate unreachable IPv6 failure (longer cooldown)
    pool.reportFailure(v6.id, 20_000);
    expect(pool.getHealthyCount()).toBe(1);

    // Immediate failover to healthy IPv4
    const failover = pool.acquire();
    expect(failover.id).toBe(v4.id);
    pool.release(failover.id);

    // Fail IPv4 with shorter cooldown (5_000 < 20_000) -> all cooling
    pool.reportFailure(v4.id, 5_000);
    expect(pool.getHealthyCount()).toBe(0);

    // All-cooling fallback must pick the earliest cooldownUntil (v4)
    const earliestCooling = pool.acquire();
    expect(earliestCooling.id).toBe(v4.id);
    pool.release(earliestCooling.id);

    // Verify excludeIds relaxation when all candidates are excluded
    const relaxed = pool.acquire(new Set([v4.id, v6.id]));
    expect(relaxed.id).toBe(v4.id);
    pool.release(relaxed.id);
  });

  it('validates, deduplicates, and caps dynamic URLs at 16', async () => {
    const pool = new EndpointPool({
      primaryUrl: 'https://primary.example.com/file.bin',
      mirrorUrls: [
        'https://primary.example.com/file.bin', // duplicate of primary
        'ftp://unsupported.example.com/file.bin', // non-http(s) ignored
        'https://mirror1.example.com/file.bin'
      ],
      resolveDns: async () => []
    });

    // Initial tracked URLs: primary + mirror1 = 2
    expect(pool.getEndpointCount()).toBe(2);

    // Invalid / non-http(s) / duplicate URLs should be ignored
    pool.addDynamicUrl('not-a-valid-url');
    pool.addDynamicUrl('javascript:alert(1)');
    pool.addDynamicUrl('file:///C:/temp/test.bin');
    pool.addDynamicUrl('https://mirror1.example.com/file.bin');
    expect(pool.getEndpointCount()).toBe(2);

    // Add 20 more unique valid URLs -> total tracked URLs capped at 16
    for (let i = 2; i <= 21; i++) {
      pool.addDynamicUrl(`https://mirror${i}.example.com/file.bin`);
    }
    expect(pool.getEndpointCount()).toBe(16);

    // Newly added dynamic mirror should be immediately selectable in acquire()
    const picked = pool.acquire(new Set([
      'https://primary.example.com/file.bin#fallback',
      'https://mirror1.example.com/file.bin#fallback'
    ]));
    expect(picked.url).toMatch(/^https:\/\/mirror\d+\.example\.com\/file\.bin$/);
    pool.release(picked.id);
  });

  it('caches DNS results for 60s TTL, re-resolves on expiry, and preserves healthy stats for persistent IPs', async () => {
    let clock = 100_000;
    const resolveDns = vi
      .fn<() => Promise<Array<{ address: string; family: 4 | 6 }>>>()
      .mockResolvedValueOnce([
        { address: '198.51.100.1', family: 4 },
        { address: '198.51.100.2', family: 4 }
      ])
      .mockResolvedValueOnce([
        { address: '198.51.100.2', family: 4 },
        { address: '198.51.100.3', family: 4 }
      ]);

    const pool = new EndpointPool({
      primaryUrl: 'https://ttl.example.com/data.bin',
      dnsTtlMs: 60_000,
      now: () => clock,
      resolveDns
    });

    await pool.refresh();
    expect(resolveDns).toHaveBeenCalledTimes(1);
    expect(pool.getEndpointCount()).toBe(2);

    // Record high throughput on .2 and lower throughput on .3 later
    const c1 = pool.acquire();
    const c2 = pool.acquire();
    const ip2 = c1.ip === '198.51.100.2' ? c1 : c2;
    pool.reportThroughput(ip2.id, 25_000_000);
    pool.reportSuccess(ip2.id);
    pool.release(c1.id);
    pool.release(c2.id);

    // Refresh within 60s TTL -> cache hit, no DNS call
    clock += 59_999;
    await pool.refresh();
    expect(resolveDns).toHaveBeenCalledTimes(1);
    expect(pool.getEndpointCount()).toBe(2);

    // Advance 1ms to hit 60_000ms TTL -> re-resolves and reconciles (.1 removed, .2 kept, .3 added)
    clock += 1;
    await pool.refresh();
    expect(resolveDns).toHaveBeenCalledTimes(2);
    expect(pool.getEndpointCount()).toBe(2);

    // Probe newly added .3, record lower throughput, and confirm .2 preserved its 25 MB/s EWMA
    const probeNew = pool.acquire();
    expect(probeNew.ip).toBe('198.51.100.3');
    pool.reportThroughput(probeNew.id, 1_000_000);
    pool.reportSuccess(probeNew.id);
    pool.release(probeNew.id);

    const preferred = pool.acquire();
    expect(preferred.ip).toBe('198.51.100.2');
    pool.release(preferred.id);
  });

  it('bypasses DNS for IPv4 and IPv6 literal URLs with default resolver', async () => {
    const v4Pool = new EndpointPool({
      primaryUrl: 'http://127.0.0.1:8080/f'
    });
    expect(await v4Pool.refresh()).toBe(1);
    const v4 = v4Pool.acquire();
    expect(v4.ip).toBe('127.0.0.1');
    expect(v4.family).toBe(4);
    expect(v4.hostname).toBe('127.0.0.1');
    v4Pool.release(v4.id);

    const v6Pool = new EndpointPool({
      primaryUrl: 'http://[::1]:8080/f'
    });
    expect(await v6Pool.refresh()).toBe(1);
    const v6 = v6Pool.acquire();
    expect(v6.ip).toBe('::1');
    expect(v6.family).toBe(6);
    expect(v6.hostname).toBe('::1');
    v6Pool.release(v6.id);
  });

  it('guards against double-release, invalid throughput values, and hides raw URLs on constructor error', async () => {
    expect(() => new EndpointPool({ primaryUrl: 'ftp://secret.example.com/file?token=supersecret' })).toThrow(
      'Invalid primaryUrl for EndpointPool'
    );
    try {
      new EndpointPool({ primaryUrl: 'not-a-url?token=supersecret' });
    } catch (err) {
      expect((err as Error).message).not.toContain('supersecret');
    }

    const pool = new EndpointPool({
      primaryUrl: 'https://cdn.example.com/file.bin',
      resolveDns: async () => [
        { address: '198.51.100.1', family: 4 as const },
        { address: '198.51.100.2', family: 4 as const }
      ]
    });
    await pool.refresh();

    const first = pool.acquire();
    // Double release must never drive inFlight negative (which would starve the other endpoint)
    pool.release(first.id);
    pool.release(first.id);
    pool.release(first.id);

    // Invalid throughput values (NaN, negative) must be ignored without corrupting EWMA
    pool.reportThroughput(first.id, 10_000_000);
    pool.reportSuccess(first.id);
    pool.reportThroughput(first.id, Number.NaN);
    pool.reportThroughput(first.id, -1);

    // Second endpoint is still unexplored and has inFlight === 0, so it must be picked next
    const second = pool.acquire();
    expect(second.id).not.toBe(first.id);
    pool.reportThroughput(second.id, 1_000_000);
    pool.reportSuccess(second.id);
    pool.release(second.id);

    // First endpoint kept its clean 10 MB/s EWMA (not NaN) and wins the next pick
    const next = pool.acquire();
    expect(next.id).toBe(first.id);
    pool.release(next.id);
  });

  it('preserves previously resolved IPs and stats when a subsequent TTL DNS refresh fails transiently', async () => {
    let clock = 10_000;
    const resolveDns = vi
      .fn<() => Promise<Array<{ address: string; family: 4 | 6 }>>>()
      .mockResolvedValueOnce([
        { address: '198.51.100.10', family: 4 },
        { address: '198.51.100.20', family: 4 }
      ])
      .mockRejectedValueOnce(new Error('ETIMEOUT transient dns failure'));

    const pool = new EndpointPool({
      primaryUrl: 'https://transient.example.com/archive.bin',
      dnsTtlMs: 60_000,
      now: () => clock,
      resolveDns
    });

    await pool.refresh();
    expect(pool.getEndpointCount()).toBe(2);

    const a = pool.acquire();
    const b = pool.acquire();
    const fast = a.ip === '198.51.100.20' ? a : b;
    const slow = a.ip === '198.51.100.10' ? a : b;
    pool.reportThroughput(fast.id, 30_000_000);
    pool.reportSuccess(fast.id);
    pool.reportThroughput(slow.id, 2_000_000);
    pool.reportSuccess(slow.id);
    pool.release(a.id);
    pool.release(b.id);

    // Advance past TTL and trigger a transient DNS failure
    clock += 60_000;
    await expect(pool.refresh()).resolves.toBe(2);
    expect(resolveDns).toHaveBeenCalledTimes(2);
    expect(pool.getEndpointCount()).toBe(2);

    // Existing IP endpoints and EWMA stats must be preserved (not wiped to #fallback)
    const picked = pool.acquire();
    expect(picked.ip).toBe('198.51.100.20');
    pool.release(picked.id);
  });
});
