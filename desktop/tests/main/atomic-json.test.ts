import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AtomicJsonWriter, readJsonSafe } from '../../src/main/store/atomic-json';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-atomic-json-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('readJsonSafe', () => {
  it('returns a deep-cloned fallback when file does not exist', () => {
    const dir = makeTempDir();
    const fallback = { nested: { count: 1 } };
    const result = readJsonSafe(join(dir, 'missing.json'), fallback);

    expect(result).toEqual({ nested: { count: 1 } });
    result.nested.count = 99;
    expect(fallback.nested.count).toBe(1);
  });

  it('returns fallback when file contains corrupted JSON', () => {
    const dir = makeTempDir();
    const file = join(dir, 'corrupt.json');
    writeFileSync(file, '{not valid json', 'utf8');

    const result = readJsonSafe(file, { ok: true });
    expect(result).toEqual({ ok: true });
  });

  it('parses valid JSON from disk', () => {
    const dir = makeTempDir();
    const file = join(dir, 'valid.json');
    writeFileSync(file, JSON.stringify({ hello: 'world', n: 42 }), 'utf8');

    expect(readJsonSafe(file, {})).toEqual({ hello: 'world', n: 42 });
  });
});

describe('AtomicJsonWriter', () => {
  it('creates missing parent directories and writes JSON atomically without leftover tmp files', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'nested', 'deep', 'data.json');
    const writer = new AtomicJsonWriter(file);

    await writer.write({ version: 1, items: ['a', 'b'] });
    await writer.flush();

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, items: ['a', 'b'] });
    const files = readdirSync(join(dir, 'nested', 'deep'));
    expect(files).toEqual(['data.json']);
  });

  it('coalesces 25 same-tick concurrent writes, preserves final value, and leaves no tmp files', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'state.json');
    let renameCalls = 0;
    const seenTmpNames = new Set<string>();

    const writer = new AtomicJsonWriter(file, {
      renameFn: async (oldPath, newPath) => {
        renameCalls++;
        seenTmpNames.add(oldPath);
        await rename(oldPath, newPath);
      }
    });

    await Promise.all(Array.from({ length: 25 }, (_, i) => writer.write({ seq: i + 1 })));
    await writer.flush();

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ seq: 25 });
    expect(renameCalls).toBeLessThan(5);
    expect(seenTmpNames.size).toBe(renameCalls);
    for (const tmp of seenTmpNames) {
      expect(tmp).toMatch(new RegExp(`state\\.json\\.${process.pid}\\.\\d+\\.tmp$`));
    }
    expect(readdirSync(dir)).toEqual(['state.json']);
  });

  it('serializes writes and coalesces dirty writes arriving while a flush is in progress', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'in-flight.json');
    let inFlight = 0;
    let maxConcurrency = 0;
    let renameCalls = 0;
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let unblockFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      unblockFirst = resolve;
    });

    const writer = new AtomicJsonWriter(file, {
      renameFn: async (oldPath, newPath) => {
        inFlight++;
        maxConcurrency = Math.max(maxConcurrency, inFlight);
        renameCalls++;
        try {
          if (renameCalls === 1) {
            releaseFirst();
            await firstGate;
          }
          await rename(oldPath, newPath);
        } finally {
          inFlight--;
        }
      }
    });

    const p0 = writer.write({ value: 0 });
    await firstEntered;

    const batch = Array.from({ length: 10 }, (_, i) => writer.write({ value: i + 1 }));
    unblockFirst();

    await Promise.all([p0, ...batch]);
    await writer.flush();

    expect(maxConcurrency).toBe(1);
    expect(renameCalls).toBe(2);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ value: 10 });
    expect(readdirSync(dir)).toEqual(['in-flight.json']);
  });

  it('retries rename on transient Windows EPERM/EBUSY/EACCES errors and succeeds', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'retry.json');
    const codes = ['EPERM', 'EBUSY', 'EACCES'];
    let attempts = 0;

    const writer = new AtomicJsonWriter(file, {
      maxRenameRetries: 4,
      retryDelayMs: 5,
      renameFn: async (oldPath, newPath) => {
        attempts++;
        if (attempts <= codes.length) {
          const err = new Error(`mock ${codes[attempts - 1]}`) as NodeJS.ErrnoException;
          err.code = codes[attempts - 1];
          throw err;
        }
        await rename(oldPath, newPath);
      }
    });

    await writer.write({ retried: true });
    expect(attempts).toBe(4);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ retried: true });
    expect(readdirSync(dir)).toEqual(['retry.json']);
  });

  it('rejects waiters and cleans up temp file when rename exhausts retries', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'fail.json');

    const writer = new AtomicJsonWriter(file, {
      maxRenameRetries: 2,
      retryDelayMs: 2,
      renameFn: async () => {
        const err = new Error('locked') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }
    });

    await expect(writer.write({ doomed: true })).rejects.toThrow('locked');
    expect(readdirSync(dir)).toEqual([]);
  });

  it('evaluates scheduleWrite getter at flush time and propagates serialization errors', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'getter.json');
    const writer = new AtomicJsonWriter(file);

    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(writer.scheduleWrite(() => circular)).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);

    // Writer remains usable after a failed write
    let counter = 1;
    const p1 = writer.scheduleWrite(() => ({ counter }));
    counter = 7;
    const p2 = writer.scheduleWrite(() => ({ counter }));
    await Promise.all([p1, p2]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ counter: 7 });
  });

  it('handles back-to-back sequential awaited writes without stalling', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'seq.json');
    const writer = new AtomicJsonWriter(file);

    for (let i = 1; i <= 5; i++) {
      await writer.write({ step: i });
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ step: i });
    }
  });
});
