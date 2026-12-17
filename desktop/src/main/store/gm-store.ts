import { AtomicJsonWriter, readJsonSafe } from './atomic-json';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneValue<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

export class GMStore {
  private readonly writer: AtomicJsonWriter;
  private readonly data: Map<string, unknown>;

  constructor(filePath: string) {
    this.writer = new AtomicJsonWriter(filePath);
    this.data = new Map();

    const loaded = readJsonSafe<unknown>(filePath, {});
    if (isPlainObject(loaded)) {
      for (const [key, value] of Object.entries(loaded)) {
        this.data.set(key, value);
      }
    }
  }

  get<T = unknown>(key: string, defaultValue?: T): T {
    if (!this.data.has(key)) {
      return defaultValue as T;
    }
    return cloneValue(this.data.get(key)) as T;
  }

  set(key: string, value: unknown): void {
    if (value === undefined) {
      if (this.data.delete(key)) {
        this.schedulePersist();
      }
      return;
    }

    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(value);
    } catch {
      // Ignore circular references or non-serializable values (e.g. BigInt) without polluting memory.
      return;
    }

    if (serialized === undefined) {
      return;
    }

    this.data.set(key, JSON.parse(serialized) as unknown);
    this.schedulePersist();
  }

  delete(key: string): boolean {
    const existed = this.data.delete(key);
    if (existed) {
      this.schedulePersist();
    }
    return existed;
  }

  listKeys(): string[] {
    return Array.from(this.data.keys());
  }

  getAll(): Record<string, unknown> {
    const snapshot: Record<string, unknown> = {};
    for (const [key, value] of this.data.entries()) {
      Object.defineProperty(snapshot, key, {
        value: cloneValue(value),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return snapshot;
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }

  private schedulePersist(): void {
    void this.writer.scheduleWrite(() => this.getAll()).catch(() => undefined);
  }
}
