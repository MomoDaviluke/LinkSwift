import { describe, expect, it, vi } from 'vitest';
import type { NativeBreadcrumb, NativeFileEntry } from '../../src/shared/types';

interface FolderJobStateLike {
  jobId: string;
  entryId: string;
  folderName: string;
  phase: 'expanding' | 'enqueueing';
  visitedDirs: number;
  filesFound: number;
  enqueued: number;
  totalFiles: number;
}

type FolderJobMapLike = Record<string, FolderJobStateLike>;

interface FolderProgressLike {
  jobId: string;
  phase: 'expanding' | 'enqueueing';
  visitedDirs: number;
  filesFound: number;
  enqueued: number;
  totalFiles: number;
}

interface WebDavDraft {
  name: string;
  baseUrl: string;
  rootPath: string;
  username: string;
  password: string;
  editingOrigin?: string;
  hasExistingPassword?: boolean;
}

const {
  driverUsesDirId,
  normalizeBreadcrumbDirId,
  toggleEntrySelection,
  selectAllDownloadable,
  getSelectedDownloadableEntries,
  computeSelectedTotalBytes,
  pushDirBreadcrumb,
  popBreadcrumbTo,
  mergePaginatedEntries,
  upsertFolderJob,
  updateFolderJobProgress,
  removeFolderJob,
  validateWebDavDraft
} = await vi.importActual<{
  driverUsesDirId: (driverId: string) => boolean;
  normalizeBreadcrumbDirId: (dirId: string | undefined) => string | undefined;
  toggleEntrySelection: (selectedIds: ReadonlySet<string>, entryId: string) => Set<string>;
  selectAllDownloadable: (items: readonly NativeFileEntry[]) => Set<string>;
  getSelectedDownloadableEntries: (
    items: readonly NativeFileEntry[],
    selectedIds: ReadonlySet<string>
  ) => NativeFileEntry[];
  computeSelectedTotalBytes: (entries: readonly NativeFileEntry[]) => number;
  pushDirBreadcrumb: (
    trail: readonly NativeBreadcrumb[],
    entry: NativeFileEntry
  ) => NativeBreadcrumb[];
  popBreadcrumbTo: (trail: readonly NativeBreadcrumb[], index: number) => NativeBreadcrumb[];
  mergePaginatedEntries: (
    existing: readonly NativeFileEntry[],
    incoming: readonly NativeFileEntry[]
  ) => NativeFileEntry[];
  upsertFolderJob: (jobs: FolderJobMapLike, job: FolderJobStateLike) => FolderJobMapLike;
  updateFolderJobProgress: (
    jobs: FolderJobMapLike,
    progress: FolderProgressLike
  ) => FolderJobMapLike;
  removeFolderJob: (jobs: FolderJobMapLike, jobId: string) => FolderJobMapLike;
  validateWebDavDraft: (draft: WebDavDraft) => string | null;
}>('../../src/renderer/nativeDriveHelpers');

function makeEntry(overrides: Partial<NativeFileEntry> = {}): NativeFileEntry {
  return {
    id: 'file-1',
    name: 'video.mp4',
    path: '/video.mp4',
    isDir: false,
    sizeBytes: 1024,
    updatedAt: 1700000000000,
    driverId: 'baidu',
    ...overrides
  };
}

describe('driverUsesDirId and normalizeBreadcrumbDirId', () => {
  it('identifies all 8 dirId-based native pans and excludes path/share drivers', () => {
    for (const id of ['quark', 'uc', 'aliyun', 'pan123', 'tcloud', 'mcloud', 'xunlei', 'guangya']) {
      expect(driverUsesDirId(id)).toBe(true);
    }
    for (const id of ['baidu', 'lanzou', 'webdav:mount-1', '']) {
      expect(driverUsesDirId(id)).toBe(false);
    }
  });

  it('normalizes empty root dirId to undefined while preserving canonical non-empty roots', () => {
    expect(normalizeBreadcrumbDirId(undefined)).toBeUndefined();
    expect(normalizeBreadcrumbDirId('')).toBeUndefined();
    expect(normalizeBreadcrumbDirId('0')).toBe('0');
    expect(normalizeBreadcrumbDirId('root')).toBe('root');
    expect(normalizeBreadcrumbDirId('-11')).toBe('-11');
    expect(normalizeBreadcrumbDirId('/')).toBe('/');
  });
});

describe('selection helpers', () => {
  it('toggles selection without mutating original set', () => {
    const initial = new Set(['a']);
    const added = toggleEntrySelection(initial, 'b');
    expect([...added]).toEqual(['a', 'b']);
    expect([...initial]).toEqual(['a']);

    const removed = toggleEntrySelection(added, 'a');
    expect([...removed]).toEqual(['b']);
    expect([...added]).toEqual(['a', 'b']);
  });

  it('selects only downloadable files and skips directories', () => {
    const items: NativeFileEntry[] = [
      makeEntry({ id: 'dir-1', name: 'Movies', isDir: true, sizeBytes: 0 }),
      makeEntry({ id: 'f-1', name: 'a.zip', sizeBytes: 500 }),
      makeEntry({ id: 'f-2', name: 'b.zip', sizeBytes: 1500 }),
      makeEntry({ id: '', name: 'missing-id.zip', sizeBytes: 100 })
    ];
    expect([...selectAllDownloadable(items)]).toEqual(['f-1', 'f-2']);
  });

  it('returns selected downloadable entries preserving list order', () => {
    const items: NativeFileEntry[] = [
      makeEntry({ id: 'dir-1', isDir: true, sizeBytes: 0 }),
      makeEntry({ id: 'f-1', name: 'first.bin', sizeBytes: 200 }),
      makeEntry({ id: 'f-2', name: 'second.bin', sizeBytes: 300 }),
      makeEntry({ id: 'f-3', name: 'third.bin', sizeBytes: 400 })
    ];
    const selected = new Set(['f-3', 'dir-1', 'f-1', 'non-existent']);
    expect(getSelectedDownloadableEntries(items, selected).map((e) => e.id)).toEqual([
      'f-1',
      'f-3'
    ]);
  });

  it('computes total bytes safely ignoring dirs and invalid sizes', () => {
    const entries: NativeFileEntry[] = [
      makeEntry({ id: 'dir', isDir: true, sizeBytes: 9999 }),
      makeEntry({ id: 'a', sizeBytes: 1024 }),
      makeEntry({ id: 'b', sizeBytes: 2048 }),
      makeEntry({ id: 'c', sizeBytes: -50 }),
      makeEntry({ id: 'd', sizeBytes: Number.NaN }),
      makeEntry({ id: 'e', sizeBytes: 0 })
    ];
    expect(computeSelectedTotalBytes(entries)).toBe(3072);
  });
});

describe('breadcrumb helpers', () => {
  it('pushes dir entries using dirId and avoids duplicates by truncating', () => {
    const root: NativeBreadcrumb[] = [{ label: '全部文件', path: '/', dirId: '0' }];
    const docs = makeEntry({ id: 'dir-docs', name: '文档', path: '/文档', isDir: true });
    const sub = makeEntry({ id: 'dir-sub', name: '2026', path: '/文档/2026', isDir: true });

    const trail1 = pushDirBreadcrumb(root, docs);
    expect(trail1).toEqual([
      { label: '全部文件', path: '/', dirId: '0' },
      { label: '文档', path: '/文档', dirId: 'dir-docs' }
    ]);
    expect(root).toHaveLength(1);

    const trail2 = pushDirBreadcrumb(trail1, sub);
    expect(trail2).toHaveLength(3);

    const backToDocs = pushDirBreadcrumb(trail2, docs);
    expect(backToDocs).toEqual(trail1);
  });

  it('pops breadcrumb safely and clamps out-of-range indices', () => {
    const trail: NativeBreadcrumb[] = [
      { label: '全部文件', path: '/' },
      { label: 'A', path: '/A' },
      { label: 'B', path: '/A/B' }
    ];
    expect(popBreadcrumbTo(trail, 1)).toEqual([
      { label: '全部文件', path: '/' },
      { label: 'A', path: '/A' }
    ]);
    expect(popBreadcrumbTo(trail, -3)).toEqual([{ label: '全部文件', path: '/' }]);
    expect(popBreadcrumbTo(trail, 99)).toEqual(trail);
    expect(popBreadcrumbTo([], 0)).toEqual([]);
  });
});

describe('mergePaginatedEntries', () => {
  it('deduplicates incoming entries by id while preserving order', () => {
    const existing = [makeEntry({ id: '1', name: 'one' }), makeEntry({ id: '2', name: 'two' })];
    const incoming = [
      makeEntry({ id: '2', name: 'two-dup' }),
      makeEntry({ id: '3', name: 'three' }),
      makeEntry({ id: '1', name: 'one-dup' }),
      makeEntry({ id: '4', name: 'four' }),
      makeEntry({ id: '4', name: 'four-dup' })
    ];
    const merged = mergePaginatedEntries(existing, incoming);
    expect(merged.map((e) => `${e.id}:${e.name}`)).toEqual([
      '1:one',
      '2:two',
      '3:three',
      '4:four'
    ]);
    expect(existing).toHaveLength(2);
  });
});

describe('validateWebDavDraft', () => {
  const validDraft: WebDavDraft = {
    name: '家庭 OpenList',
    baseUrl: 'https://alist.example.com/dav',
    rootPath: '/media',
    username: 'admin',
    password: 'secret'
  };

  it('accepts valid drafts including empty rootPath or literal encoded percent', () => {
    expect(validateWebDavDraft(validDraft)).toBeNull();
    expect(validateWebDavDraft({ ...validDraft, rootPath: '/' })).toBeNull();
    expect(validateWebDavDraft({ ...validDraft, rootPath: '' })).toBeNull();
    expect(validateWebDavDraft({ ...validDraft, rootPath: '/100%25' })).toBeNull();
    expect(validateWebDavDraft({ ...validDraft, baseUrl: 'http://192.168.1.10:5244/dav' })).toBeNull();
  });

  it('validates name constraints', () => {
    expect(validateWebDavDraft({ ...validDraft, name: '   ' })).toBeTruthy();
    expect(validateWebDavDraft({ ...validDraft, name: 'a'.repeat(49) })).toBeTruthy();
    expect(validateWebDavDraft({ ...validDraft, name: 'bad\nname' })).toBeTruthy();
  });

  it('validates baseUrl protocol, credentials, and control chars', () => {
    expect(validateWebDavDraft({ ...validDraft, baseUrl: '' })).toBeTruthy();
    expect(validateWebDavDraft({ ...validDraft, baseUrl: 'ftp://nas.local/dav' })).toBeTruthy();
    expect(validateWebDavDraft({ ...validDraft, baseUrl: 'https://user:pass@nas.local/dav' })).toBeTruthy();
    expect(validateWebDavDraft({ ...validDraft, baseUrl: 'https://nas.local/\r\ndav' })).toBeTruthy();
    expect(validateWebDavDraft({ ...validDraft, baseUrl: 'not-a-url' })).toBeTruthy();
  });

  it('rejects rootPath traversal, backslashes, and unsafe encoded segments', () => {
    expect(validateWebDavDraft({ ...validDraft, rootPath: '/a/../b' })).toBeTruthy();
    expect(validateWebDavDraft({ ...validDraft, rootPath: '/a\\b' })).toBeTruthy();
    expect(validateWebDavDraft({ ...validDraft, rootPath: '/%2e%2e/secret' })).toBeTruthy();
    expect(validateWebDavDraft({ ...validDraft, rootPath: '/%252e%252e/secret' })).toBeTruthy();
    expect(validateWebDavDraft({ ...validDraft, rootPath: '/bad%zz' })).toBeTruthy();
  });

  it('handles editing origin change with existing password left blank', () => {
    expect(
      validateWebDavDraft({
        ...validDraft,
        baseUrl: 'https://alist.example.com/new-dav',
        password: '',
        editingOrigin: 'https://alist.example.com',
        hasExistingPassword: true
      })
    ).toBeNull();

    expect(
      validateWebDavDraft({
        ...validDraft,
        baseUrl: 'https://other.example.com/dav',
        password: '',
        editingOrigin: 'https://alist.example.com',
        hasExistingPassword: true
      })
    ).toContain('重新输入密码');

    expect(
      validateWebDavDraft({
        ...validDraft,
        baseUrl: 'https://other.example.com/dav',
        password: 'new-password',
        editingOrigin: 'https://alist.example.com',
        hasExistingPassword: true
      })
    ).toBeNull();
  });
});

describe('folder job map helpers (multi-job cancellation safety)', () => {
  function makeJob(jobId: string, folderName: string): FolderJobStateLike {
    return {
      jobId,
      entryId: `entry-${jobId}`,
      folderName,
      phase: 'expanding',
      visitedDirs: 0,
      filesFound: 0,
      enqueued: 0,
      totalFiles: 0
    };
  }

  it('keeps concurrent folder jobs independently addressable by jobId', () => {
    let jobs: FolderJobMapLike = {};
    jobs = upsertFolderJob(jobs, makeJob('job-a', 'Photos'));
    jobs = upsertFolderJob(jobs, makeJob('job-b', 'Videos'));
    expect(Object.keys(jobs).sort()).toEqual(['job-a', 'job-b']);
    expect(jobs['job-a'].folderName).toBe('Photos');
    expect(jobs['job-b'].folderName).toBe('Videos');

    jobs = updateFolderJobProgress(jobs, {
      jobId: 'job-a',
      phase: 'enqueueing',
      visitedDirs: 4,
      filesFound: 9,
      enqueued: 6,
      totalFiles: 9
    });
    expect(jobs['job-a']).toMatchObject({
      phase: 'enqueueing',
      visitedDirs: 4,
      filesFound: 9,
      enqueued: 6,
      totalFiles: 9
    });
    // Progress for job A must never overwrite job B's independent banner/cancel entry.
    expect(jobs['job-b']).toMatchObject({
      phase: 'expanding',
      visitedDirs: 0,
      filesFound: 0,
      folderName: 'Videos'
    });

    const updatedForB = updateFolderJobProgress(jobs, {
      jobId: 'job-b',
      phase: 'expanding',
      visitedDirs: 2,
      filesFound: 3,
      enqueued: 0,
      totalFiles: 3
    });
    expect(updatedForB['job-b']).toMatchObject({ visitedDirs: 2, filesFound: 3 });
    expect(updatedForB['job-a']).toMatchObject({ phase: 'enqueueing', enqueued: 6 });

    // Settling job A only removes job A; job B stays cancellable through its own jobId.
    jobs = removeFolderJob(updatedForB, 'job-a');
    expect(Object.keys(jobs)).toEqual(['job-b']);
    expect(jobs['job-b'].folderName).toBe('Videos');

    // A stale progress event for the finished job cannot resurrect or mutate the map.
    const staleSnapshot = jobs;
    const afterStale = updateFolderJobProgress(staleSnapshot, {
      jobId: 'job-a',
      phase: 'enqueueing',
      visitedDirs: 5,
      filesFound: 10,
      enqueued: 10,
      totalFiles: 10
    });
    expect(afterStale).toBe(staleSnapshot);
    expect(Object.keys(afterStale)).toEqual(['job-b']);
    expect(removeFolderJob(jobs, 'missing-job')).toBe(jobs);
  });

  it('allows two concurrent jobs to be cancelled independently by jobId', () => {
    let jobs: FolderJobMapLike = {};
    jobs = upsertFolderJob(jobs, makeJob('job-1', 'One'));
    jobs = upsertFolderJob(jobs, makeJob('job-2', 'Two'));

    jobs = removeFolderJob(jobs, 'job-1');
    expect(Object.keys(jobs)).toEqual(['job-2']);
    expect(jobs['job-2'].jobId).toBe('job-2');

    jobs = removeFolderJob(jobs, 'job-2');
    expect(jobs).toEqual({});
  });
});
