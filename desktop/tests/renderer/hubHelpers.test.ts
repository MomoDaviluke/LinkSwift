import { describe, expect, it, vi } from 'vitest';
import { PANS } from '../../src/shared/pans';
import type { PanId, PanMeta, ResourceLedgerItem } from '../../src/shared/types';

const {
  partitionPans,
  movePanInOrder,
  togglePanHidden,
  filterLedgerItems,
  validateCustomSiteDraft,
  normalizeHexColor,
  resolveLedgerPrimaryAction
} = await vi.importActual<{
  partitionPans: (
    panOrder?: PanId[],
    hiddenPans?: PanId[]
  ) => { visiblePans: PanMeta[]; hiddenPans: PanMeta[] };
  movePanInOrder: (panOrder: PanId[], panId: PanId, direction: 'up' | 'down') => PanId[];
  togglePanHidden: (hiddenPans: PanId[], panId: PanId) => PanId[];
  filterLedgerItems: (
    items: ResourceLedgerItem[],
    opts: { tab: 'all' | 'pinned'; panId: PanId | 'all'; query: string }
  ) => ResourceLedgerItem[];
  validateCustomSiteDraft: (
    rawName: string,
    rawUrl: string
  ) => { ok: true; name: string; url: string } | { ok: false; error: string };
  normalizeHexColor: (raw?: string, fallback?: string) => string;
  resolveLedgerPrimaryAction: (item: ResourceLedgerItem) =>
    | { kind: 'download'; label: '下载' }
    | { kind: 'open-share'; label: '打开原链'; panId: PanId }
    | { kind: 'open-file'; label: '打开文件'; localPath: string }
    | { kind: 'open-pan'; label: '打开网盘'; panId: PanId };
}>('../../src/renderer/hubHelpers');

const ALL_IDS = PANS.map((p) => p.id);

function makeLedgerItem(overrides: Partial<ResourceLedgerItem> = {}): ResourceLedgerItem {
  return {
    id: 'item-1',
    title: 'Sample Archive.zip',
    url: 'https://pan.baidu.com/s/1abc',
    panId: 'baidu',
    extractCode: 'wxyz',
    pinned: false,
    tags: ['backup'],
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides
  };
}

describe('partitionPans', () => {
  it('returns all pans as visible in default order when args are omitted', () => {
    const result = partitionPans();
    expect(result.visiblePans.map((p) => p.id)).toEqual(ALL_IDS);
    expect(result.hiddenPans).toEqual([]);
  });

  it('normalizes duplicate and invalid ids and backfills missing pans', () => {
    const partial: PanId[] = ['lanzou', 'bogus' as PanId, 'quark', 'lanzou'];
    const result = partitionPans(partial, ['uc', 'fake' as PanId, 'uc']);

    const combinedIds = [
      ...result.visiblePans.map((p) => p.id),
      ...result.hiddenPans.map((p) => p.id)
    ];
    expect(combinedIds).toHaveLength(PANS.length);
    expect(new Set(combinedIds).size).toBe(PANS.length);
    expect(result.visiblePans[0].id).toBe('lanzou');
    expect(result.visiblePans[1].id).toBe('quark');
    expect(result.hiddenPans.map((p) => p.id)).toEqual(['uc']);
  });
});

describe('movePanInOrder', () => {
  it('moves a pan up and down cleanly', () => {
    const movedUp = movePanInOrder(['baidu', 'quark', 'aliyun'], 'quark', 'up');
    expect(movedUp.slice(0, 3)).toEqual(['quark', 'baidu', 'aliyun']);
    expect(movedUp).toHaveLength(PANS.length);

    const movedDown = movePanInOrder(movedUp, 'quark', 'down');
    expect(movedDown.slice(0, 3)).toEqual(['baidu', 'quark', 'aliyun']);
  });

  it('clamps at start and end boundaries without mutating input', () => {
    const input: PanId[] = [...ALL_IDS];
    const atTop = movePanInOrder(input, ALL_IDS[0], 'up');
    expect(atTop).toEqual(ALL_IDS);
    expect(atTop).not.toBe(input);

    const lastId = ALL_IDS[ALL_IDS.length - 1];
    const atBottom = movePanInOrder(input, lastId, 'down');
    expect(atBottom).toEqual(ALL_IDS);
  });
});

describe('togglePanHidden', () => {
  it('adds and removes valid pan ids purely', () => {
    const base: PanId[] = ['guangya'];
    const added = togglePanHidden(base, 'uc');
    expect(added).toEqual(['guangya', 'uc']);
    expect(base).toEqual(['guangya']);

    const removed = togglePanHidden(added, 'guangya');
    expect(removed).toEqual(['uc']);
  });

  it('deduplicates existing entries and ignores invalid ids', () => {
    expect(togglePanHidden(['uc', 'uc', 'invalid' as PanId], 'invalid' as PanId)).toEqual(['uc']);
  });
});

describe('filterLedgerItems', () => {
  const items: ResourceLedgerItem[] = [
    makeLedgerItem({
      id: 'a',
      title: 'Project Video.mp4',
      url: 'https://pan.baidu.com/s/video',
      panId: 'baidu',
      extractCode: '1111',
      pinned: false,
      tags: ['media'],
      updatedAt: 5000
    }),
    makeLedgerItem({
      id: 'b',
      title: 'Design Kit',
      url: 'https://pan.quark.cn/s/design',
      panId: 'quark',
      extractCode: 'q9z2',
      pinned: true,
      tags: ['ui', 'figma'],
      updatedAt: 3000
    }),
    makeLedgerItem({
      id: 'c',
      title: 'Release ISO',
      url: 'https://cdn.example.com/release.iso',
      panId: undefined,
      extractCode: undefined,
      pinned: true,
      tags: ['direct'],
      updatedAt: 4000
    }),
    makeLedgerItem({
      id: 'd',
      title: 'Notes',
      url: 'https://wwab.lanzoul.com/iNote',
      panId: 'lanzou',
      extractCode: 'ab12',
      pinned: false,
      tags: ['docs'],
      updatedAt: 6000
    })
  ];

  it('sorts pinned first then updatedAt desc', () => {
    const result = filterLedgerItems(items, { tab: 'all', panId: 'all', query: '' });
    expect(result.map((i) => i.id)).toEqual(['c', 'b', 'd', 'a']);
  });

  it('filters by pinned tab and panId', () => {
    expect(
      filterLedgerItems(items, { tab: 'pinned', panId: 'all', query: '' }).map((i) => i.id)
    ).toEqual(['c', 'b']);
    expect(
      filterLedgerItems(items, { tab: 'all', panId: 'lanzou', query: '' }).map((i) => i.id)
    ).toEqual(['d']);
  });

  it('matches case-insensitively across title, url, extractCode, tags, and pan names', () => {
    expect(
      filterLedgerItems(items, { tab: 'all', panId: 'all', query: 'FIGMA' }).map((i) => i.id)
    ).toEqual(['b']);
    expect(
      filterLedgerItems(items, { tab: 'all', panId: 'all', query: 'q9z2' }).map((i) => i.id)
    ).toEqual(['b']);
    expect(
      filterLedgerItems(items, { tab: 'all', panId: 'all', query: '蓝奏' }).map((i) => i.id)
    ).toEqual(['d']);
    expect(
      filterLedgerItems(items, { tab: 'all', panId: 'all', query: 'example.com' }).map((i) => i.id)
    ).toEqual(['c']);
  });
});

describe('validateCustomSiteDraft', () => {
  it('accepts valid http/https URLs and defaults name to hostname', () => {
    expect(validateCustomSiteDraft('My AList', 'https://alist.example.com/dav')).toEqual({
      ok: true,
      name: 'My AList',
      url: 'https://alist.example.com/dav'
    });
    expect(validateCustomSiteDraft('   ', 'http://192.168.1.2:5244')).toEqual({
      ok: true,
      name: '192.168.1.2',
      url: 'http://192.168.1.2:5244'
    });
  });

  it('rejects non-http protocols, control characters, and embedded credentials', () => {
    expect(validateCustomSiteDraft('Bad', 'javascript:alert(1)').ok).toBe(false);
    expect(validateCustomSiteDraft('Bad', 'file:///etc/passwd').ok).toBe(false);
    expect(validateCustomSiteDraft('Bad', 'https://user:pass@nas.local/').ok).toBe(false);
    expect(validateCustomSiteDraft('Bad', 'https://example.com/\nfoo').ok).toBe(false);
    expect(validateCustomSiteDraft('Bad', '').ok).toBe(false);
  });
});

describe('normalizeHexColor', () => {
  it('expands 3-digit hex colors, keeps 6-digit hex colors, and falls back on invalid values', () => {
    expect(normalizeHexColor('#abc')).toBe('#aabbcc');
    expect(normalizeHexColor(' #2F5 ')).toBe('#22FF55');
    expect(normalizeHexColor('#1a2b3c')).toBe('#1a2b3c');
    expect(normalizeHexColor('not-a-color')).toBe('#475569');
    expect(normalizeHexColor(undefined, '#123456')).toBe('#123456');
  });
});

describe('resolveLedgerPrimaryAction', () => {
  it('returns download action for direct links without panId', () => {
    const item = makeLedgerItem({
      panId: undefined,
      url: 'https://cdn.example.com/archive.zip'
    });
    expect(resolveLedgerPrimaryAction(item)).toEqual({
      kind: 'download',
      label: '下载'
    });
  });

  it('returns open-share action for navigable pan share URLs', () => {
    const item = makeLedgerItem({
      panId: 'baidu',
      url: 'https://pan.baidu.com/s/1abcDEF'
    });
    expect(resolveLedgerPrimaryAction(item)).toEqual({
      kind: 'open-share',
      label: '打开原链',
      panId: 'baidu'
    });
  });

  it('returns open-file action for completed pan CDN downloads with localPath', () => {
    const item = makeLedgerItem({
      panId: 'aliyun',
      url: 'https://cn-beijing-data.aliyundrive.net/object/file.zip',
      localPath: 'C:\\Downloads\\file.zip',
      status: 'completed'
    });
    expect(resolveLedgerPrimaryAction(item)).toEqual({
      kind: 'open-file',
      label: '打开文件',
      localPath: 'C:\\Downloads\\file.zip'
    });
  });

  it('returns open-pan action for completed pan CDN downloads without localPath', () => {
    const item = makeLedgerItem({
      panId: 'quark',
      url: 'https://dl-pc-zb.pds.quark.cn/file.bin',
      localPath: undefined,
      status: 'completed'
    });
    expect(resolveLedgerPrimaryAction(item)).toEqual({
      kind: 'open-pan',
      label: '打开网盘',
      panId: 'quark'
    });
  });
});
