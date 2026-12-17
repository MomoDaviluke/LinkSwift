import { createAbortError } from './probe';

interface WakeupHandle {
  wake: () => void;
}

export class TokenBucketRateLimiter {
  private limitBps: number;
  private tokens = 0;
  private lastRefillMs: number;
  private readonly waiters = new Set<WakeupHandle>();

  constructor(bytesPerSecond = 0) {
    this.limitBps = normalizeLimit(bytesPerSecond);
    this.lastRefillMs = performance.now();
  }

  getLimit(): number {
    return this.limitBps;
  }

  setLimit(bytesPerSecond: number): void {
    const nextLimit = normalizeLimit(bytesPerSecond);
    this.refill();
    this.limitBps = nextLimit;
    if (nextLimit <= 0) {
      this.tokens = 0;
    } else if (this.tokens > nextLimit) {
      this.tokens = nextLimit;
    }
    this.wakeAllWaiters();
  }

  async consume(bytes: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    if (this.limitBps <= 0 || !Number.isFinite(bytes) || bytes <= 0) {
      return;
    }

    let remaining = bytes;

    while (remaining > 0) {
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      if (this.limitBps <= 0) {
        return;
      }

      this.refill();

      if (this.tokens >= remaining) {
        this.tokens -= remaining;
        return;
      }

      if (this.tokens > 0) {
        remaining -= this.tokens;
        this.tokens = 0;
      }

      // Cap single wait step to 1s capacity so requests larger than capacity never deadlock
      const stepBytes = Math.min(remaining, Math.max(1, this.limitBps));
      const waitMs = Math.max(1, Math.ceil((stepBytes / this.limitBps) * 1000));
      await this.waitInterruptible(waitMs, signal);
    }
  }

  private refill(): void {
    const now = performance.now();
    const elapsedSec = Math.max(0, (now - this.lastRefillMs) / 1000);
    this.lastRefillMs = now;

    if (this.limitBps <= 0) {
      this.tokens = 0;
      return;
    }

    this.tokens = Math.min(this.limitBps, this.tokens + elapsedSec * this.limitBps);
  }

  private wakeAllWaiters(): void {
    const snapshot = [...this.waiters];
    for (const handle of snapshot) {
      handle.wake();
    }
  }

  private waitInterruptible(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError(signal.reason));
        return;
      }

      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const handle: WakeupHandle = {
        wake: () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        }
      };

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(createAbortError(signal?.reason));
      };

      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        this.waiters.delete(handle);
        signal?.removeEventListener('abort', onAbort);
      };

      this.waiters.add(handle);
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      }, ms);
    });
  }
}

function normalizeLimit(bytesPerSecond: number): number {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
    return 0;
  }
  return Math.floor(bytesPerSecond);
}
