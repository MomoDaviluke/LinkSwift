import { readFileSync } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface AtomicJsonWriterOptions {
  maxRenameRetries?: number;
  retryDelayMs?: number;
  spaces?: number;
  renameFn?: (oldPath: string, newPath: string) => Promise<void>;
}

interface Waiter {
  resolve: () => void;
  reject: (err: unknown) => void;
}

const DEFAULT_MAX_RENAME_RETRIES = 6;
const DEFAULT_RETRY_DELAY_MS = 20;
const DEFAULT_SPACES = 2;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

let globalTmpSeq = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cloneFallback<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

export function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    const raw = readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return cloneFallback(fallback);
  }
}

export class AtomicJsonWriter {
  private readonly filePath: string;
  private readonly maxRenameRetries: number;
  private readonly retryDelayMs: number;
  private readonly spaces: number;
  private readonly renameFn: (oldPath: string, newPath: string) => Promise<void>;

  private dirty = false;
  private pendingGetter: (() => unknown) | null = null;
  private pendingWaiters: Waiter[] = [];
  private drainPromise: Promise<void> | null = null;

  constructor(filePath: string, options: AtomicJsonWriterOptions = {}) {
    this.filePath = filePath;
    this.maxRenameRetries = Math.max(
      0,
      Math.trunc(options.maxRenameRetries ?? DEFAULT_MAX_RENAME_RETRIES)
    );
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
    this.spaces = options.spaces ?? DEFAULT_SPACES;
    this.renameFn = options.renameFn ?? rename;
  }

  write(data: unknown): Promise<void> {
    return this.scheduleWrite(() => data);
  }

  scheduleWrite(getData: () => unknown): Promise<void> {
    this.pendingGetter = getData;
    this.dirty = true;

    const promise = new Promise<void>((resolve, reject) => {
      this.pendingWaiters.push({ resolve, reject });
    });

    this.ensureDrain();
    return promise;
  }

  async flush(): Promise<void> {
    while (this.drainPromise) {
      await this.drainPromise;
    }
  }

  private ensureDrain(): void {
    if (this.drainPromise) return;
    // Defer start by one microtask so synchronous bursts in the same tick coalesce into one write.
    // drainPromise is cleared synchronously inside drain()'s finally block before any waiter
    // microtask runs, preventing a sequential write from observing a stale drainPromise.
    this.drainPromise = Promise.resolve().then(() => this.drain());
  }

  private async drain(): Promise<void> {
    try {
      while (this.dirty) {
        const getter = this.pendingGetter;
        const waiters = this.pendingWaiters;
        this.dirty = false;
        this.pendingGetter = null;
        this.pendingWaiters = [];

        if (!getter) {
          for (const waiter of waiters) waiter.resolve();
          continue;
        }

        try {
          const data = getter();
          const json = JSON.stringify(data, null, this.spaces);
          if (json === undefined) {
            throw new TypeError('Cannot serialize undefined to JSON');
          }
          await this.writeOnce(json);
          for (const waiter of waiters) waiter.resolve();
        } catch (err) {
          for (const waiter of waiters) waiter.reject(err);
        }
      }
    } finally {
      this.drainPromise = null;
      if (this.dirty) {
        this.ensureDrain();
      }
    }
  }

  private async writeOnce(json: string): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${++globalTmpSeq}.tmp`;

    try {
      const fh = await open(tmpPath, 'w');
      try {
        await fh.writeFile(json, 'utf8');
        await fh.datasync();
      } finally {
        await fh.close();
      }
      await this.renameWithRetry(tmpPath, this.filePath);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  private async renameWithRetry(src: string, dest: string): Promise<void> {
    for (let attempt = 0; attempt <= this.maxRenameRetries; attempt++) {
      try {
        await this.renameFn(src, dest);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt === this.maxRenameRetries) {
          throw err;
        }
        const delay = this.retryDelayMs * 2 ** attempt;
        if (delay > 0) {
          await sleep(delay);
        }
      }
    }
  }
}
