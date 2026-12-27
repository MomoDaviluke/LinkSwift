import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  FOLDER_DOWNLOAD_DEFAULTS,
  FolderDownloadAbortedError,
  planFolderDownload,
  resolveFolderSubdirPath,
  sanitizeFolderSegment
} from '../../src/main/drivers/folder-download';
import { DriverError, type PanDriver } from '../../src/main/drivers/types';
import type {
  NativeFileEntry,
  NativeListDirOptions,
  NativeListDirResult
} from '../../src/shared/types';

function fileEntry(
  id: string,
  name: string,
  sizeBytes = 0,
  path = `/${name}`,
  driverId = 'fake'
): NativeFileEntry {
  return {
    id,
    name,
    path,
    isDir: false,
    sizeBytes,
    updatedAt: 0,
    driverId
  };
}

function dirEntry(
  id: string,
  name: string,
  path = `/${name}`,
  driverId = 'fake'
): NativeFileEntry {
  return {
    id,
    name,
    path,
    isDir: true,
    sizeBytes: 0,
    updatedAt: 0,
    driverId
  };
}

type Listing =
  | NativeFileEntry[]
  | ((options: NativeListDirOptions) => NativeListDirResult | Promise<NativeListDirResult>);

function makeFakeDriver(options: {
  id?: string;
  panId?: PanDriver['panId'];
  browse?: boolean;
  listings: Record<string, Listing>;
  by?: 'id' | 'path';
}): { driver: PanDriver; calls: NativeListDirOptions[] } {
  const calls: NativeListDirOptions[] = [];
  const driverId = options.id ?? 'fake';
  const resolveListing = async (
    key: string,
    opts: NativeListDirOptions
  ): Promise<NativeListDirResult> => {
    calls.push({ ...opts });
    const entry = options.listings[key];
    if (entry === undefined) {
      return {
        driverId,
        path: opts.path ?? '/',
        dirId: opts.dirId,
        breadcrumbs: [],
        items: [],
        hasMore: false
      };
    }
    if (typeof entry === 'function') {
      return entry(opts);
    }
    return {
      driverId,
      path: opts.path ?? '/',
      dirId: opts.dirId,
      breadcrumbs: [],
      items: entry,
      hasMore: false
    };
  };

  const driver: PanDriver = {
    id: driverId,
    panId: options.panId,
    name: 'Fake Drive',
    capabilities: {
      browse: options.browse ?? true,
      search: false,
      directDownload: true,
      shareResolve: false,
      authKind: 'none'
    },
    getAuthStatus: async () => ({ authenticated: true, mode: 'native' }),
    listDir: async (opts: NativeListDirOptions = {}) => {
      const key =
        options.by === 'path' ? opts.path ?? '/' : opts.dirId ?? opts.path ?? '/';
      return resolveListing(key, opts);
    },
    getDownloadLink: async () => {
      throw new Error('not used in planner tests');
    }
  };
  return { driver, calls };
}

describe('folder-download planner', () => {
  it('exposes safe default limits (maxDepth=8, maxFiles=500, maxPagesPerDir=50)', () => {
    expect(FOLDER_DOWNLOAD_DEFAULTS).toEqual({
      maxDepth: 8,
      maxFiles: 500,
      maxPagesPerDir: 50
    });
  });

  it('recursively expands multi-level folders into relativeSubdir entries with accurate totals', async () => {
    const root = dirEntry('root', 'Photos', '/Photos');
    const { driver } = makeFakeDriver({
      listings: {
        root: [
          dirEntry('d2024', '2024', '/Photos/2024'),
          fileEntry('f-cover', 'cover.jpg', 100, '/Photos/cover.jpg')
        ],
        d2024: [
          fileEntry('f-a', 'a.png', 200, '/Photos/2024/a.png'),
          dirEntry('d-day1', 'day 1', '/Photos/2024/day 1')
        ],
        'd-day1': [
          fileEntry('f-b', 'b.png', 300, '/Photos/2024/day 1/b.png'),
          fileEntry('f-zero', 'empty.txt', 0, '/Photos/2024/day 1/empty.txt')
        ]
      }
    });

    const plan = await planFolderDownload(driver, root);

    expect(plan.driverId).toBe('fake');
    expect(plan.rootEntry.id).toBe('root');
    expect(plan.dirsVisited).toBe(3);
    expect(plan.skippedDirs).toBe(0);
    expect(plan.emptyDirs).toBe(0);
    expect(plan.truncated).toBe(false);
    expect(plan.truncationReasons).toEqual([]);
    expect(plan.totalBytes).toBe(600);

    const byName = Object.fromEntries(plan.files.map((file) => [file.filename, file]));
    expect(Object.keys(byName).sort()).toEqual(['a.png', 'b.png', 'cover.jpg', 'empty.txt']);

    expect(byName['cover.jpg']).toMatchObject({
      relativeSubdir: '',
      relativePath: 'cover.jpg',
      sizeBytes: 100
    });
    expect(byName['a.png']).toMatchObject({
      relativeSubdir: '2024',
      relativePath: '2024/a.png',
      sizeBytes: 200
    });
    expect(byName['b.png']).toMatchObject({
      relativeSubdir: '2024/day 1',
      relativePath: '2024/day 1/b.png',
      sizeBytes: 300
    });
    expect(byName['b.png'].entry.id).toBe('f-b');
  });

  it('walks path-keyed drivers (WebDAV style) that ignore dirId', async () => {
    const root = dirEntry('root-id', 'Docs', '/Docs');
    const { driver, calls } = makeFakeDriver({
      by: 'path',
      listings: {
        '/Docs': [dirEntry('sub-id', 'Sub', '/Docs/Sub'), fileEntry('root-file', 'readme.md', 10, '/Docs/readme.md')],
        '/Docs/Sub': [fileEntry('sub-file', 'deep.txt', 20, '/Docs/Sub/deep.txt')]
      }
    });

    const plan = await planFolderDownload(driver, root);

    expect(plan.files.map((file) => file.relativePath).sort()).toEqual([
      'Sub/deep.txt',
      'readme.md'
    ]);
    expect(plan.totalBytes).toBe(30);
    expect(calls.some((call) => call.path === '/Docs/Sub')).toBe(true);
  });

  it('follows page-based pagination until hasMore is false', async () => {
    const root = dirEntry('root', 'Paged', '/Paged');
    const { driver, calls } = makeFakeDriver({
      listings: {
        root: (opts) => {
          const page = opts.page ?? 1;
          if (page === 1) {
            return {
              driverId: 'fake',
              path: '/Paged',
              breadcrumbs: [],
              items: [fileEntry('p1', 'page1.txt', 1, '/Paged/page1.txt')],
              hasMore: true,
              nextPage: 2
            };
          }
          if (page === 2) {
            return {
              driverId: 'fake',
              path: '/Paged',
              breadcrumbs: [],
              items: [fileEntry('p2', 'page2.txt', 2, '/Paged/page2.txt')],
              hasMore: true,
              nextPage: 3
            };
          }
          return {
            driverId: 'fake',
            path: '/Paged',
            breadcrumbs: [],
            items: [fileEntry('p3', 'page3.txt', 3, '/Paged/page3.txt')],
            hasMore: false
          };
        }
      }
    });

    const plan = await planFolderDownload(driver, root);

    expect(plan.files.map((file) => file.filename)).toEqual([
      'page1.txt',
      'page2.txt',
      'page3.txt'
    ]);
    expect(plan.totalBytes).toBe(6);
    expect(plan.truncated).toBe(false);
    expect(calls.map((call) => call.page)).toEqual([1, 2, 3]);
  });

  it('follows cursor-based pagination and de-duplicates repeated items across pages', async () => {
    const root = dirEntry('root', 'Cursor', '/Cursor');
    const { driver, calls } = makeFakeDriver({
      listings: {
        root: (opts) => {
          if (!opts.cursor) {
            return {
              driverId: 'fake',
              path: '/Cursor',
              breadcrumbs: [],
              items: [fileEntry('c1', 'one.bin', 5, '/Cursor/one.bin')],
              hasMore: true,
              nextCursor: 'cursor-2'
            };
          }
          return {
            driverId: 'fake',
            path: '/Cursor',
            breadcrumbs: [],
            items: [
              fileEntry('c1', 'one.bin', 5, '/Cursor/one.bin'),
              fileEntry('c2', 'two.bin', 7, '/Cursor/two.bin')
            ],
            hasMore: false
          };
        }
      }
    });

    const plan = await planFolderDownload(driver, root);

    expect(plan.files.map((file) => file.filename)).toEqual(['one.bin', 'two.bin']);
    expect(plan.totalBytes).toBe(12);
    expect(calls.map((call) => call.cursor)).toEqual([undefined, 'cursor-2']);
  });

  it('truncates pagination at maxPagesPerDir and reports the page-limit hint', async () => {
    const root = dirEntry('root', 'ManyPages', '/ManyPages');
    const { driver } = makeFakeDriver({
      listings: {
        root: (opts) => {
          const page = opts.page ?? 1;
          return {
            driverId: 'fake',
            path: '/ManyPages',
            breadcrumbs: [],
            items: [fileEntry(`pg-${page}`, `pg-${page}.bin`, 1, `/ManyPages/pg-${page}.bin`)],
            hasMore: true,
            nextPage: page + 1
          };
        }
      }
    });

    const plan = await planFolderDownload(driver, root, { maxPagesPerDir: 2 });

    expect(plan.files.map((file) => file.filename)).toEqual(['pg-1.bin', 'pg-2.bin']);
    expect(plan.truncated).toBe(true);
    expect(plan.truncationReasons).toContain('max-pages');
    expect(plan.warnings.some((warning) => warning.includes('分页'))).toBe(true);
  });

  it('handles empty directories without failing', async () => {
    const root = dirEntry('root', 'EmptyRoot', '/EmptyRoot');
    const { driver } = makeFakeDriver({ listings: { root: [] } });

    const plan = await planFolderDownload(driver, root);

    expect(plan.files).toEqual([]);
    expect(plan.totalBytes).toBe(0);
    expect(plan.dirsVisited).toBe(1);
    expect(plan.emptyDirs).toBe(1);
    expect(plan.truncated).toBe(false);
  });

  it('counts nested empty subdirectories as visited empty directories', async () => {
    const root = dirEntry('root', 'Root', '/Root');
    const { driver } = makeFakeDriver({
      listings: {
        root: [dirEntry('empty-1', 'empty', '/Root/empty'), fileEntry('f1', 'a.txt', 1, '/Root/a.txt')],
        'empty-1': []
      }
    });

    const plan = await planFolderDownload(driver, root);

    expect(plan.files.map((file) => file.filename)).toEqual(['a.txt']);
    expect(plan.emptyDirs).toBe(1);
    expect(plan.dirsVisited).toBe(2);
    expect(plan.truncated).toBe(false);
  });

  it('visits same-path sibling folders with distinct ids', async () => {
    const { driver } = makeFakeDriver({ listings: {
      root: [dirEntry('a', 'same'), dirEntry('b', 'same')],
      a: [fileEntry('1', 'one')], b: [fileEntry('2', 'two')]
    } });
    const plan = await planFolderDownload(driver, dirEntry('root', 'Root'));
    expect(plan.files.map(f => f.filename).sort()).toEqual(['one', 'two']);
    expect(plan.skippedByCycle).toBe(0);
  });

  it('stops cyclic directory graphs using visited directory ids and reports skipped dirs', async () => {
    const root = dirEntry('root', 'Loop', '/Loop');
    const { driver, calls } = makeFakeDriver({
      listings: {
        root: [dirEntry('d1', 'sub', '/Loop/sub'), fileEntry('f-root', 'root.txt', 1, '/Loop/root.txt')],
        d1: [
          fileEntry('f-sub', 'sub.txt', 2, '/Loop/sub/sub.txt'),
          // A malicious/buggy drive that points back to an ancestor directory.
          dirEntry('root', 'loop-back', '/Loop/loop-back'),
          dirEntry('d1', 'self', '/Loop/sub/self')
        ]
      }
    });

    const plan = await planFolderDownload(driver, root);

    expect(plan.files.map((file) => file.filename).sort()).toEqual(['root.txt', 'sub.txt']);
    expect(plan.skippedByCycle).toBe(2);
    expect(plan.skippedDirs).toBe(2);
    expect(plan.truncated).toBe(false);
    expect(plan.warnings.some((warning) => warning.includes('环状'))).toBe(true);
    // root listed once, d1 listed once; the two cycle entries are never listed again.
    expect(calls).toHaveLength(2);
  });

  it('honors pre-seeded visitedDirIds to avoid re-descending into known directories', async () => {
    const root = dirEntry('root', 'Root', '/Root');
    const { driver, calls } = makeFakeDriver({
      listings: {
        root: [dirEntry('known', 'known', '/Root/known'), fileEntry('f1', 'a.txt', 1, '/Root/a.txt')],
        known: [fileEntry('f2', 'should-not-appear.txt', 1, '/Root/known/b.txt')]
      }
    });

    const plan = await planFolderDownload(driver, root, { visitedDirIds: ['known'] });

    expect(plan.files.map((file) => file.filename)).toEqual(['a.txt']);
    expect(plan.skippedByCycle).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it('treats case-different directory paths as distinct on case-sensitive drives', async () => {
    const root = dirEntry('root', 'Root', '/Root');
    const { driver } = makeFakeDriver({
      listings: {
        root: [
          dirEntry('d-Media', 'Media', '/Root/Media'),
          dirEntry('d-media', 'media', '/Root/media')
        ],
        'd-Media': [fileEntry('f-upper', 'Upper.txt', 1, '/Root/Media/Upper.txt')],
        'd-media': [fileEntry('f-lower', 'lower.txt', 2, '/Root/media/lower.txt')]
      }
    });

    const plan = await planFolderDownload(driver, root);

    expect(plan.skippedByCycle).toBe(0);
    expect(plan.skippedDirs).toBe(0);
    expect(plan.dirsVisited).toBe(3);
    expect(plan.files.map((file) => file.relativePath).sort()).toEqual([
      'Media/Upper.txt',
      'media/lower.txt'
    ]);
    expect(plan.totalBytes).toBe(3);
  });

  it('still detects real cycles when directory ids repeat under different paths', async () => {
    const root = dirEntry('root', 'Root', '/Root');
    const { driver, calls } = makeFakeDriver({
      listings: {
        root: [dirEntry('d1', 'Sub', '/Root/Sub')],
        d1: [
          dirEntry('d1', 'Alias', '/Root/Alias'),
          fileEntry('f1', 'inside.txt', 1, '/Root/Sub/inside.txt')
        ]
      }
    });

    const plan = await planFolderDownload(driver, root);

    expect(plan.files.map((file) => file.filename)).toEqual(['inside.txt']);
    expect(plan.skippedByCycle).toBe(1);
    expect(calls).toHaveLength(2);
  });

  it('truncates traversal at maxDepth and reports skipped directories', async () => {
    const root = dirEntry('root', 'Deep', '/Deep');
    const { driver, calls } = makeFakeDriver({
      listings: {
        root: [dirEntry('d1', 'l1', '/Deep/l1')],
        d1: [fileEntry('f1', 'l1.txt', 1, '/Deep/l1/l1.txt'), dirEntry('d2', 'l2', '/Deep/l1/l2')],
        d2: [fileEntry('f2', 'l2.txt', 2, '/Deep/l1/l2/l2.txt'), dirEntry('d3', 'l3', '/Deep/l1/l2/l3')],
        d3: [fileEntry('f3', 'l3.txt', 3, '/Deep/l1/l2/l3/l3.txt')]
      }
    });

    const plan = await planFolderDownload(driver, root, { maxDepth: 2 });

    expect(plan.files.map((file) => file.filename).sort()).toEqual(['l1.txt', 'l2.txt']);
    expect(plan.skippedByDepth).toBe(1);
    expect(plan.skippedDirs).toBe(1);
    expect(plan.truncated).toBe(true);
    expect(plan.truncationReasons).toContain('max-depth');
    expect(calls).toHaveLength(3);
  });

  it('enforces the default maxDepth of 8 on very deep trees', async () => {
    const listings: Record<string, Listing> = {};
    const root = dirEntry('root', 'Root', '/Root');
    listings.root = [dirEntry('d-1', 'l1', '/Root/l1')];
    for (let depth = 1; depth <= 12; depth++) {
      const items: NativeFileEntry[] = [
        fileEntry(`file-${depth}`, `f${depth}.txt`, depth, `/Root/f${depth}.txt`)
      ];
      if (depth < 12) {
        items.push(
          dirEntry(`d-${depth + 1}`, `l${depth + 1}`, `/Root/l${depth + 1}`)
        );
      }
      listings[`d-${depth}`] = items;
    }
    const { driver, calls } = makeFakeDriver({ listings });

    const plan = await planFolderDownload(driver, root);

    // root (depth 0) + d-1..d-8 (depth 1..8) are listed; d-9 at depth 9 is skipped.
    expect(plan.dirsVisited).toBe(9);
    expect(calls).toHaveLength(9);
    expect(plan.skippedByDepth).toBe(1);
    expect(plan.truncated).toBe(true);
    expect(plan.truncationReasons).toContain('max-depth');
    expect(plan.files.map((file) => file.filename)).not.toContain('f9.txt');
  });

  it('truncates at maxFiles and skips remaining queued directories', async () => {
    const root = dirEntry('root', 'Files', '/Files');
    const { driver, calls } = makeFakeDriver({
      listings: {
        root: [
          fileEntry('a', 'a.txt', 1, '/Files/a.txt'),
          fileEntry('b', 'b.txt', 2, '/Files/b.txt'),
          fileEntry('c', 'c.txt', 3, '/Files/c.txt'),
          fileEntry('d', 'd.txt', 4, '/Files/d.txt')
        ]
      }
    });

    const plan = await planFolderDownload(driver, root, { maxFiles: 2 });

    expect(plan.files.map((file) => file.filename)).toEqual(['a.txt', 'b.txt']);
    expect(plan.totalBytes).toBe(3);
    expect(plan.truncated).toBe(true);
    expect(plan.truncationReasons).toContain('max-files');
    expect(plan.warnings.some((warning) => warning.includes('文件数'))).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('counts unprocessed queued directories as skippedByFileLimit when maxFiles is reached', async () => {
    const root = dirEntry('root', 'Root', '/Root');
    const { driver, calls } = makeFakeDriver({
      listings: {
        root: [
          fileEntry('a', 'a.txt', 1, '/Root/a.txt'),
          dirEntry('d1', 'sub1', '/Root/sub1'),
          dirEntry('d2', 'sub2', '/Root/sub2'),
          fileEntry('b', 'b.txt', 1, '/Root/b.txt')
        ],
        d1: [fileEntry('c', 'c.txt', 1, '/Root/sub1/c.txt')],
        d2: [fileEntry('d', 'd.txt', 1, '/Root/sub2/d.txt')]
      }
    });

    const plan = await planFolderDownload(driver, root, { maxFiles: 1 });

    expect(plan.files.map((file) => file.filename)).toEqual(['a.txt']);
    expect(plan.truncated).toBe(true);
    expect(plan.truncationReasons).toContain('max-files');
    // sub1/sub2 were never listed after the file cap tripped.
    expect(calls).toHaveLength(1);
    expect(plan.skippedByFileLimit).toBeGreaterThanOrEqual(1);
    expect(plan.skippedDirs).toBeGreaterThanOrEqual(1);
  });

  it('rejects immediately when the AbortSignal is already aborted', async () => {
    const root = dirEntry('root', 'Root', '/Root');
    const { driver, calls } = makeFakeDriver({ listings: { root: [] } });
    const controller = new AbortController();
    controller.abort();

    await expect(
      planFolderDownload(driver, root, { signal: controller.signal })
    ).rejects.toBeInstanceOf(FolderDownloadAbortedError);
    expect(calls).toHaveLength(0);
  });

  it('aborts mid-traversal between directory listings', async () => {
    const root = dirEntry('root', 'Root', '/Root');
    const controller = new AbortController();
    const { driver, calls } = makeFakeDriver({
      listings: {
        root: [
          fileEntry('a', 'a.txt', 1, '/Root/a.txt'),
          dirEntry('d1', 'sub1', '/Root/sub1'),
          dirEntry('d2', 'sub2', '/Root/sub2')
        ],
        d1: [fileEntry('b', 'b.txt', 1, '/Root/sub1/b.txt')],
        d2: [fileEntry('c', 'c.txt', 1, '/Root/sub2/c.txt')]
      }
    });

    const progress = vi.fn(() => {
      controller.abort();
    });

    await expect(
      planFolderDownload(driver, root, { signal: controller.signal, onProgress: progress })
    ).rejects.toMatchObject({ code: 'ABORTED' });
    expect(progress).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
  });

  it('sanitizes traversal segments, illegal characters, and Windows reserved names', async () => {
    const baseDir = resolve('/tmp/linkswift-folder-sanitize');
    const root = dirEntry('root', 'Root', '/Root');
    const { driver } = makeFakeDriver({
      listings: {
        root: [
          dirEntry('d-traverse', '../escape', '/../escape'),
          dirEntry('d-dotdot', '..', '/dotdot'),
          dirEntry('d-reserved', 'CON', '/CON'),
          fileEntry('f-con', 'CON', 1, '/CON'),
          fileEntry('f-nul', 'nul.txt', 2, '/nul.txt'),
          fileEntry('f-illegal', 'a<b>c:d|e?.txt', 3, '/a<b>c:d|e?.txt'),
          fileEntry('f-traverse', '../../etc/passwd', 4, '/../../etc/passwd'),
          fileEntry('f-trailing', 'weird. . ', 5, '/weird. . '),
          fileEntry('f-empty', '...', 6, '/...')
        ],
        'd-traverse': [
          fileEntry('f-inside-traverse', 'inside.txt', 7, '/escape/inside.txt')
        ],
        'd-dotdot': [fileEntry('f-inside-dotdot', 'inside2.txt', 8, '/../inside2.txt')],
        'd-reserved': [fileEntry('f-inside-reserved', 'ok.txt', 9, '/CON/ok.txt')]
      }
    });

    const plan = await planFolderDownload(driver, root);

    expect(plan.files.length).toBeGreaterThan(0);

    for (const file of plan.files) {
      const segments = file.relativePath.split('/');
      for (const segment of segments) {
        expect(segment).not.toBe('');
        expect(segment).not.toBe('.');
        expect(segment).not.toBe('..');
        expect(segment).not.toMatch(/[\\/<>:"|?*\x00-\x1f\x7f]/);
        expect(segment).not.toMatch(/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i);
      }
      // Every resolved target stays strictly inside the chosen base directory.
      const resolvedTarget = resolveFolderSubdirPath(baseDir, file.relativeSubdir);
      expect(resolvedTarget === baseDir || resolvedTarget.startsWith(baseDir + '\\') || resolvedTarget.startsWith(baseDir + '/')).toBe(true);
      expect(join(resolvedTarget, file.filename).startsWith(baseDir)).toBe(true);
    }

    const names = plan.files.map((file) => file.filename);
    expect(names).toContain('_CON');
    expect(names).toContain('_nul.txt');
    expect(names).toContain('passwd');
    expect(names).toContain('inside.txt');
    expect(names).toContain('inside2.txt');
    expect(names).toContain('ok.txt');
    expect(names).toContain('a_b_c_d_e_.txt');

    for (const file of plan.files) {
      expect(file.relativeSubdir).not.toContain('..');
      expect(file.relativeSubdir).not.toContain('\\');
    }
  });

  it('sanitizes standalone segments and resolves safe subdirectories', () => {
    expect(sanitizeFolderSegment('CON')).toBe('_CON');
    expect(sanitizeFolderSegment('NUL.txt')).toBe('_NUL.txt');
    expect(sanitizeFolderSegment('  ..  ', 'fallback')).toBe('fallback');
    expect(sanitizeFolderSegment('', 'fallback')).toBe('fallback');
    expect(sanitizeFolderSegment('../evil', 'fallback')).toBe('evil');
    expect(sanitizeFolderSegment('a/b\\c', 'fallback')).toBe('c');

    const base = resolve('/tmp/linkswift-safe-base');
    expect(resolveFolderSubdirPath(base, '')).toBe(base);
    expect(resolveFolderSubdirPath(base, 'a/b')).toBe(join(base, 'a', 'b'));
    expect(() => resolveFolderSubdirPath(base, '../evil')).toThrow();
    expect(() => resolveFolderSubdirPath(base, 'a/../../evil')).toThrow();
    expect(() => resolveFolderSubdirPath(base, 'a/./b')).toThrow();
    expect(() => resolveFolderSubdirPath(base, '/absolute')).toThrow();
  });

  it('rejects Windows reserved device names and trailing dots/spaces in resolved subdirectories', () => {
    const base = resolve('/tmp/linkswift-safe-base');

    for (const reserved of [
      'CON',
      'con',
      'PRN',
      'AUX',
      'NUL',
      'NUL.txt',
      'COM1',
      'COM9.log',
      'LPT1',
      'lpt9',
      'sub/COM2',
      'sub/deep/AUX.png'
    ]) {
      expect(() => resolveFolderSubdirPath(base, reserved)).toThrow();
    }

    expect(() => resolveFolderSubdirPath(base, 'trailing.')).toThrow();
    expect(() => resolveFolderSubdirPath(base, 'trailing ')).toThrow();
    expect(() => resolveFolderSubdirPath(base, 'sub/name. ')).toThrow();

    // Non-reserved look-alikes stay valid.
    expect(resolveFolderSubdirPath(base, 'console')).toBe(join(base, 'console'));
    expect(resolveFolderSubdirPath(base, 'COM10')).toBe(join(base, 'COM10'));
    expect(resolveFolderSubdirPath(base, '.hidden')).toBe(join(base, '.hidden'));
  });

  it('rejects non-browsable drivers and non-directory roots with DriverError', async () => {
    const root = dirEntry('root', 'Root', '/Root');
    const { driver: shareOnly } = makeFakeDriver({ browse: false, listings: {} });
    await expect(planFolderDownload(shareOnly, root)).rejects.toMatchObject({
      name: 'DriverError',
      code: 'UNSUPPORTED'
    });

    const { driver } = makeFakeDriver({ listings: {} });
    await expect(
      planFolderDownload(driver, fileEntry('f1', 'a.txt', 1, '/a.txt'))
    ).rejects.toMatchObject({ name: 'DriverError', code: 'INVALID_PATH' });
    await expect(planFolderDownload(driver, fileEntry('f1', 'a.txt'))).rejects.toBeInstanceOf(
      DriverError
    );
  });

  it('skips malformed entries returned by a driver without aborting the plan', async () => {
    const root = dirEntry('root', 'Root', '/Root');
    const { driver } = makeFakeDriver({
      listings: {
        root: [
          { id: '', name: 'bad', path: '/bad', isDir: false, sizeBytes: 1, updatedAt: 0, driverId: 'fake' },
          { id: 'weird', name: '', path: '/weird', isDir: false, sizeBytes: 1, updatedAt: 0, driverId: 'fake' },
          fileEntry('good', 'good.txt', 10, '/Root/good.txt')
        ]
      }
    });

    const plan = await planFolderDownload(driver, root);
    expect(plan.files.map((file) => file.filename)).toEqual(['good.txt']);
  });

  it('reports accumulated warnings for every truncation reason', async () => {
    const root = dirEntry('root', 'Root', '/Root');
    const { driver } = makeFakeDriver({
      listings: {
        root: [dirEntry('d1', 'sub', '/Root/sub'), fileEntry('a', 'a.txt', 1, '/Root/a.txt')],
        d1: (opts) => ({
          driverId: 'fake',
          path: '/Root/sub',
          breadcrumbs: [],
          items: [fileEntry(`p${opts.page ?? 1}`, `p${opts.page ?? 1}.txt`, 1, '/Root/sub/p.txt')],
          hasMore: true,
          nextPage: (opts.page ?? 1) + 1
        })
      }
    });

    const plan = await planFolderDownload(driver, root, {
      maxDepth: 1,
      maxPagesPerDir: 2,
      maxFiles: 50
    });

    expect(plan.truncated).toBe(true);
    expect(plan.truncationReasons).toContain('max-pages');
    expect(plan.warnings.length).toBeGreaterThan(0);
  });
});
