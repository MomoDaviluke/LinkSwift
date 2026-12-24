import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ResourceLedgerStore } from '../../src/main/store/resource-ledger';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-resource-ledger-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ResourceLedgerStore', () => {
  it('upserts items, dedupes by normalized URL, and merges non-empty metadata', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'resource-ledger.json');
    const store = new ResourceLedgerStore(file);

    const first = await store.upsert({
      url: 'https://PAN.BAIDU.COM/s/1abcDEF/',
      title: '初始资源',
      panId: 'baidu',
      extractCode: '1234',
      tags: ['文档', '工作'],
      pinned: true
    });

    expect(first.url).toBe('https://pan.baidu.com/s/1abcDEF/');
    expect(first.title).toBe('初始资源');
    expect(first.panId).toBe('baidu');
    expect(first.extractCode).toBe('1234');
    expect(first.pinned).toBe(true);
    expect(first.tags).toEqual(['文档', '工作']);
    expect(first.status).toBe('saved');

    // Same URL normalized (case + trailing slash) updates existing record, preserves pinned & extractCode
    const updated = await store.upsert({
      url: 'https://pan.baidu.com/s/1abcDEF',
      localPath: 'D:\\Downloads\\report.zip',
      sizeBytes: 1024 * 1024,
      status: 'completed',
      tags: ['工作', '已下载']
    });

    expect(updated.id).toBe(first.id);
    expect(updated.title).toBe('初始资源');
    expect(updated.extractCode).toBe('1234');
    expect(updated.localPath).toBe('D:\\Downloads\\report.zip');
    expect(updated.sizeBytes).toBe(1024 * 1024);
    expect(updated.status).toBe('completed');
    expect(updated.pinned).toBe(true);
    expect(updated.tags).toEqual(['文档', '工作', '已下载']);
    expect(updated.createdAt).toBe(first.createdAt);
    expect(updated.updatedAt).toBeGreaterThanOrEqual(first.updatedAt);

    expect(store.list()).toHaveLength(1);
    await store.flush();

    const reloaded = new ResourceLedgerStore(file);
    expect(reloaded.list()).toHaveLength(1);
    expect(reloaded.list()[0]).toMatchObject({
      id: first.id,
      title: '初始资源',
      extractCode: '1234',
      localPath: 'D:\\Downloads\\report.zip',
      pinned: true
    });
  });

  it('rejects non-http(s) URLs including javascript:, file:, data:, and invalid strings', async () => {
    const dir = makeTempDir();
    const store = new ResourceLedgerStore(join(dir, 'ledger.json'));

    await expect(store.upsert({ url: 'javascript:alert(1)' })).rejects.toThrow();
    await expect(store.upsert({ url: 'file:///C:/Windows/win.ini' })).rejects.toThrow();
    await expect(store.upsert({ url: 'data:text/html,hi' })).rejects.toThrow();
    await expect(store.upsert({ url: 'ftp://example.com/a.zip' })).rejects.toThrow();
    await expect(store.upsert({ url: 'https://user:pass@example.com/secret.zip' })).rejects.toThrow();
    await expect(store.upsert({ url: 'https://token@example.com/secret.zip' })).rejects.toThrow();
    await expect(store.upsert({ url: 'not-a-url' })).rejects.toThrow();
    await expect(store.upsert({ url: '' })).rejects.toThrow();

    expect(store.list()).toEqual([]);
  });

  it('normalizes multi-slash root URLs and drops UNC/device localPath values', async () => {
    const dir = makeTempDir();
    const store = new ResourceLedgerStore(join(dir, 'ledger.json'));

    const first = await store.upsert({
      url: 'https://example.com///',
      title: 'Root',
      localPath: '\\\\server\\share\\file.zip'
    });
    expect(first.localPath).toBeUndefined();

    const second = await store.upsert({
      url: 'https://example.com/',
      localPath: '//server/share/file.zip'
    });
    expect(second.id).toBe(first.id);
    expect(second.localPath).toBeUndefined();
    expect(store.list()).toHaveLength(1);
  });

  it('supports togglePin, remove, clearUnpinned, and returns cloned snapshots from list()', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'ledger.json');
    const store = new ResourceLedgerStore(file);

    const a = await store.upsert({ url: 'https://example.com/a.zip', title: 'A' });
    const b = await store.upsert({ url: 'https://example.com/b.zip', title: 'B', pinned: true });
    const c = await store.upsert({ url: 'https://example.com/c.zip', title: 'C' });

    const toggled = await store.togglePin(a.id);
    expect(toggled?.pinned).toBe(true);
    expect(await store.togglePin('missing-id')).toBeNull();

    const toggledBack = await store.togglePin(a.id);
    expect(toggledBack?.pinned).toBe(false);

    expect(await store.remove(c.id)).toBe(true);
    expect(await store.remove('missing-id')).toBe(false);

    // Mutating list() output does not mutate internal state
    const listed = store.list();
    listed[0].title = 'mutated';
    listed[0].tags.push('evil');
    expect(store.list().some((item) => item.title === 'mutated')).toBe(false);

    const cleared = await store.clearUnpinned();
    expect(cleared).toBe(1); // Only 'a' was unpinned
    expect(store.list().map((item) => item.id)).toEqual([b.id]);

    await store.flush();
    expect(new ResourceLedgerStore(file).list().map((item) => item.id)).toEqual([b.id]);
  });

  it('enforces 500 unpinned FIFO cap while never evicting pinned items', async () => {
    const dir = makeTempDir();
    const store = new ResourceLedgerStore(join(dir, 'ledger.json'));

    // Add 3 pinned items first (oldest timestamps)
    const pinnedIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const item = await store.upsert({
        url: `https://example.com/pinned-${i}.zip`,
        title: `Pinned ${i}`,
        pinned: true
      });
      pinnedIds.push(item.id);
    }

    // Add 510 unpinned items -> oldest 10 unpinned should be evicted, all 3 pinned preserved
    for (let i = 0; i < 510; i++) {
      await store.upsert({
        url: `https://example.com/unpinned-${i}.zip`,
        title: `Unpinned ${i}`
      });
    }

    const items = store.list();
    const pinned = items.filter((item) => item.pinned);
    const unpinned = items.filter((item) => !item.pinned);

    expect(pinned).toHaveLength(3);
    expect(pinned.map((i) => i.id).sort()).toEqual([...pinnedIds].sort());
    expect(unpinned).toHaveLength(500);
    expect(unpinned.some((i) => i.url === 'https://example.com/unpinned-0.zip')).toBe(false);
    expect(unpinned.some((i) => i.url === 'https://example.com/unpinned-9.zip')).toBe(false);
    expect(unpinned.some((i) => i.url === 'https://example.com/unpinned-10.zip')).toBe(true);
    expect(unpinned.some((i) => i.url === 'https://example.com/unpinned-509.zip')).toBe(true);
  });

  it('keeps an old pinned item when unpinned at the cap by moving it to index 0 and evicting the oldest unpinned item', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'cap-unpin.json');
    const store = new ResourceLedgerStore(file, { maxUnpinned: 3 });

    const oldPinned = await store.upsert({
      url: 'https://example.com/pinned-old.zip',
      title: 'Old Pinned',
      pinned: true
    });
    const u1 = await store.upsert({ url: 'https://example.com/u1.zip', title: 'U1' });
    const u2 = await store.upsert({ url: 'https://example.com/u2.zip', title: 'U2' });
    const u3 = await store.upsert({ url: 'https://example.com/u3.zip', title: 'U3' });

    // Unpin oldPinned while already at maxUnpinned=3 -> oldPinned moves to front, u1 (oldest) is evicted
    const unpinned = await store.togglePin(oldPinned.id);
    expect(unpinned).not.toBeNull();
    expect(unpinned?.pinned).toBe(false);

    const listed = store.list();
    expect(listed.map((item) => item.id)).toEqual([oldPinned.id, u3.id, u2.id]);
    expect(listed.some((item) => item.id === u1.id)).toBe(false);

    await store.flush();
    const reloaded = new ResourceLedgerStore(file, { maxUnpinned: 3 });
    expect(reloaded.list().map((item) => item.id)).toEqual([oldPinned.id, u3.id, u2.id]);
    expect(reloaded.list()[0].pinned).toBe(false);
  });

  it('preserves newer and pinned duplicates when loading persisted records', () => {
    const dir = makeTempDir();
    const file = join(dir, 'dupes.json');
    writeFileSync(
      file,
      JSON.stringify([
        {
          id: 'old-unpinned',
          url: 'https://pan.baidu.com/s/1dup/',
          title: 'Old Title',
          extractCode: '1234',
          pinned: false,
          tags: ['old'],
          createdAt: 1000,
          updatedAt: 1000
        },
        {
          id: 'new-pinned',
          url: 'https://pan.baidu.com/s/1dup',
          title: 'New Title',
          pinned: true,
          tags: ['new'],
          createdAt: 1500,
          updatedAt: 2000
        }
      ]),
      'utf8'
    );

    const loaded = new ResourceLedgerStore(file).list();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({
      id: 'new-pinned',
      title: 'New Title',
      extractCode: '1234',
      pinned: true,
      createdAt: 1000,
      updatedAt: 2000
    });
    expect(loaded[0].tags).toEqual(['new', 'old']);
  });

  it('survives corrupted JSON and malformed persisted records gracefully', () => {
    const dir = makeTempDir();
    const corruptFile = join(dir, 'corrupt.json');
    writeFileSync(corruptFile, '{{{not-json', 'utf8');
    expect(new ResourceLedgerStore(corruptFile).list()).toEqual([]);

    const mixedFile = join(dir, 'mixed.json');
    writeFileSync(
      mixedFile,
      JSON.stringify([
        null,
        'bad',
        { id: 'bad-url', url: 'javascript:alert(1)', title: 'xss' },
        { id: 'bad-file', url: 'file:///etc/passwd', title: 'lfi' },
        {
          id: 'good-1',
          url: 'https://pan.quark.cn/s/abcdef123',
          title: 'Valid Quark Share',
          panId: 'quark',
          extractCode: 'abcd',
          pinned: true,
          tags: ['ok', 42],
          createdAt: 1000,
          updatedAt: 2000
        }
      ]),
      'utf8'
    );

    const loaded = new ResourceLedgerStore(mixedFile).list();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({
      id: 'good-1',
      url: 'https://pan.quark.cn/s/abcdef123',
      title: 'Valid Quark Share',
      panId: 'quark',
      extractCode: 'abcd',
      pinned: true,
      tags: ['ok']
    });
  });
});
