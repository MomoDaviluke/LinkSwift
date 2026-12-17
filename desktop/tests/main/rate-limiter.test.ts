import { describe, expect, it } from 'vitest';
import { TokenBucketRateLimiter } from '../../src/main/download/rate-limiter';

describe('TokenBucketRateLimiter', () => {
  it('passes through immediately when speed limit is 0 or negative', async () => {
    const limiter = new TokenBucketRateLimiter(0);
    expect(limiter.getLimit()).toBe(0);

    const start = performance.now();
    await limiter.consume(10 * 1024 * 1024);
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(50);

    limiter.setLimit(-100);
    expect(limiter.getLimit()).toBe(0);
    await limiter.consume(5 * 1024 * 1024);
  });

  it('throttles 100KB consumption at 200KB/s to approximately 500ms', async () => {
    const limiter = new TokenBucketRateLimiter(200 * 1024);
    expect(limiter.getLimit()).toBe(200 * 1024);

    const start = performance.now();
    await limiter.consume(100 * 1024);
    const elapsed = performance.now() - start;

    // 100KB / 200KB/s = 500ms (allow generous timer jitter on CI/Windows)
    expect(elapsed).toBeGreaterThanOrEqual(350);
    expect(elapsed).toBeLessThan(1500);
  });

  it('handles single consumption larger than 1 second capacity without deadlock', async () => {
    const limiter = new TokenBucketRateLimiter(200 * 1024);

    const start = performance.now();
    await limiter.consume(250 * 1024);
    const elapsed = performance.now() - start;

    // 250KB / 200KB/s = 1250ms
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(2800);
  });

  it('aborts waiting immediately when AbortSignal fires', async () => {
    const limiter = new TokenBucketRateLimiter(10 * 1024); // 10KB/s -> 50KB would take 5s
    const controller = new AbortController();

    const start = performance.now();
    const pending = limiter.consume(50 * 1024, controller.signal);

    setTimeout(() => controller.abort(), 40);

    await expect(pending).rejects.toThrow();
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(500);
  });

  it('rejects immediately when passed an already-aborted AbortSignal', async () => {
    const limiter = new TokenBucketRateLimiter(10 * 1024);
    const controller = new AbortController();
    controller.abort();

    await expect(limiter.consume(50 * 1024, controller.signal)).rejects.toThrow();
  });

  it('wakes up waiting consumers immediately when setLimit(0) removes the limit', async () => {
    const limiter = new TokenBucketRateLimiter(10 * 1024); // 10KB/s -> 100KB would take 10s
    const start = performance.now();

    const pending = limiter.consume(100 * 1024);
    setTimeout(() => {
      limiter.setLimit(0);
    }, 50);

    await pending;
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(600);
    expect(limiter.getLimit()).toBe(0);
  });
});
