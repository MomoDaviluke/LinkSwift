import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GMStore } from '../../src/main/store/gm-store';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-gm-store-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('GMStore', () => {
  it('initializes empty when file is missing or corrupted', () => {
    const dir = makeTempDir();
    const empty = new GMStore(join(dir, 'missing.json'));
    expect(empty.listKeys()).toEqual([]);
    expect(empty.getAll()).toEqual({});
    expect(empty.get('missing', 'fallback')).toBe('fallback');

    const corruptFile = join(dir, 'corrupt.json');
    writeFileSync(corruptFile, 'not-json', 'utf8');
    expect(new GMStore(corruptFile).getAll()).toEqual({});

    const arrayFile = join(dir, 'array.json');
    writeFileSync(arrayFile, '[1,2,3]', 'utf8');
    expect(new GMStore(arrayFile).getAll()).toEqual({});
  });

  it('supports synchronous get/set/delete/listKeys/getAll with isolated clones', () => {
    const dir = makeTempDir();
    const store = new GMStore(join(dir, 'gm.json'));

    const obj = { nested: [1, 2] };
    store.set('config', obj);
    obj.nested.push(3);

    const read = store.get<{ nested: number[] }>('config');
    expect(read).toEqual({ nested: [1, 2] });
    read.nested.push(99);
    expect(store.get('config')).toEqual({ nested: [1, 2] });

    store.set('flag', false);
    expect(store.get('flag', true)).toBe(false);
    expect(store.listKeys().sort()).toEqual(['config', 'flag']);
    expect(store.getAll()).toEqual({ config: { nested: [1, 2] }, flag: false });

    expect(store.delete('flag')).toBe(true);
    expect(store.delete('flag')).toBe(false);
    expect(store.get('flag', 'gone')).toBe('gone');

    store.set('config', undefined);
    expect(store.listKeys()).toEqual([]);
  });

  it('persists 20 consecutive writes and restores all values on reload', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'gm.json');
    const store = new GMStore(file);

    for (let i = 0; i < 20; i++) {
      store.set(`key_${i}`, { index: i, label: `v${i}` });
    }
    store.delete('key_5');
    store.set('key_19', { index: 19, label: 'updated' });

    await store.flush();

    const reloaded = new GMStore(file);
    expect(reloaded.listKeys()).toHaveLength(19);
    expect(reloaded.get('key_0')).toEqual({ index: 0, label: 'v0' });
    expect(reloaded.get('key_5', null)).toBeNull();
    expect(reloaded.get('key_19')).toEqual({ index: 19, label: 'updated' });
  });

  it('safely ignores circular references and non-serializable values without polluting memory', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'gm.json');
    const store = new GMStore(file);

    store.set('safe', 'initial');

    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;

    expect(() => store.set('safe', circular)).not.toThrow();
    expect(() => store.set('bad_new', circular)).not.toThrow();
    expect(() => store.set('bigint', BigInt(10))).not.toThrow();

    expect(store.get('safe')).toBe('initial');
    expect(store.get('bad_new', 'absent')).toBe('absent');
    expect(store.get('bigint', 'absent')).toBe('absent');

    await store.flush();
    const reloaded = new GMStore(file);
    expect(reloaded.getAll()).toEqual({ safe: 'initial' });
  });
});
