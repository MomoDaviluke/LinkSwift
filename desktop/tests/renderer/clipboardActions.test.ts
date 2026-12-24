import { describe, expect, it, vi } from 'vitest';
import type { AppConfig, ClipboardLinkEvent, PanId } from '../../src/shared/types';

// The Node test project doesn't include src/renderer. Let Vitest load the actual module.
const { describeClipboardEvent, resolveStartupViewMode } = await vi.importActual<{
  resolveStartupViewMode: (
    config: Pick<AppConfig, 'startupView' | 'panOrder' | 'hiddenPans'>
  ) => { viewMode: 'hub' | 'downloads' | 'pan'; initialPanId: PanId };
  describeClipboardEvent: (event: ClipboardLinkEvent) => {
    badge: string;
    title: string;
    subtitle: string;
    primaryLabel: string;
    actionKind: 'direct' | 'lanzou' | 'pan-share';
    accentColor: string;
  };
}>('../../src/renderer/clipboardActions');

function makeEvent(
  detected: ClipboardLinkEvent['detected'],
  rawText?: string
): ClipboardLinkEvent {
  return {
    id: 'evt-1',
    detected,
    rawText: rawText ?? detected.url,
    capturedAt: 1700000000000
  };
}

describe('resolveStartupViewMode', () => {
  const defaultOrder: PanId[] = ['baidu', 'quark', 'aliyun', 'pan123', 'lanzou'];

  it('returns hub mode with first visible pan when startupView is hub', () => {
    expect(
      resolveStartupViewMode({
        startupView: 'hub',
        panOrder: defaultOrder,
        hiddenPans: []
      })
    ).toEqual({
      viewMode: 'hub',
      initialPanId: 'baidu'
    });
  });

  it('returns downloads mode with first visible pan when startupView is downloads', () => {
    expect(
      resolveStartupViewMode({
        startupView: 'downloads',
        panOrder: defaultOrder,
        hiddenPans: []
      })
    ).toEqual({
      viewMode: 'downloads',
      initialPanId: 'baidu'
    });
  });

  it('returns pan mode with first visible pan when startupView is last-pan', () => {
    expect(
      resolveStartupViewMode({
        startupView: 'last-pan',
        panOrder: defaultOrder,
        hiddenPans: []
      })
    ).toEqual({
      viewMode: 'pan',
      initialPanId: 'baidu'
    });
  });

  it('skips hidden leading pans when resolving initialPanId', () => {
    expect(
      resolveStartupViewMode({
        startupView: 'last-pan',
        panOrder: defaultOrder,
        hiddenPans: ['baidu', 'quark']
      })
    ).toEqual({
      viewMode: 'pan',
      initialPanId: 'aliyun'
    });
  });

  it('falls back to panOrder[0] when all pans are hidden', () => {
    expect(
      resolveStartupViewMode({
        startupView: 'hub',
        panOrder: ['quark', 'aliyun'],
        hiddenPans: ['quark', 'aliyun']
      })
    ).toEqual({
      viewMode: 'hub',
      initialPanId: 'quark'
    });
  });

  it('falls back to baidu when panOrder is empty', () => {
    expect(
      resolveStartupViewMode({
        startupView: 'last-pan',
        panOrder: [],
        hiddenPans: []
      })
    ).toEqual({
      viewMode: 'pan',
      initialPanId: 'baidu'
    });
  });
});

describe('describeClipboardEvent', () => {
  it('describes direct HTTP(S) URLs with decoded filename title', () => {
    const desc = describeClipboardEvent(
      makeEvent({
        kind: 'direct',
        url: 'https://cdn.example.com/files/%E6%B5%8B%E8%AF%95%E5%8C%85.zip?token=abc'
      })
    );
    expect(desc.badge).toBe('直链');
    expect(desc.primaryLabel).toBe('直接下载');
    expect(desc.actionKind).toBe('direct');
    expect(desc.title).toBe('测试包.zip');
    expect(desc.subtitle).toBe('cdn.example.com');
    expect(desc.accentColor).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('falls back to hostname for direct URL without pathname filename', () => {
    const desc = describeClipboardEvent(
      makeEvent({
        kind: 'direct',
        url: 'https://download.example.org/'
      })
    );
    expect(desc.badge).toBe('直链');
    expect(desc.title).toBe('download.example.org');
    expect(desc.actionKind).toBe('direct');
  });

  it('handles malformed percent encoding in direct URLs without throwing', () => {
    const desc = describeClipboardEvent(
      makeEvent({
        kind: 'direct',
        url: 'https://cdn.example.com/file%E0%A4%A.zip'
      })
    );
    expect(desc.badge).toBe('直链');
    expect(desc.title).toContain('file');
  });

  it('describes Lanzou share links with instant action', () => {
    const desc = describeClipboardEvent(
      makeEvent({
        kind: 'pan',
        panId: 'lanzou',
        url: 'https://wwab.lanzoul.com/iXyZ1234',
        extractCode: 'abcd'
      })
    );
    expect(desc.badge).toBe('蓝奏云');
    expect(desc.primaryLabel).toBe('蓝奏秒下');
    expect(desc.actionKind).toBe('lanzou');
    expect(desc.subtitle).toContain('abcd');
    expect(desc.accentColor).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('describes Baidu share link with extract code as 打开并填码', () => {
    const desc = describeClipboardEvent(
      makeEvent({
        kind: 'pan',
        panId: 'baidu',
        url: 'https://pan.baidu.com/s/1abcDEF',
        extractCode: 'wxyz'
      })
    );
    expect(desc.badge).toBe('百度');
    expect(desc.primaryLabel).toBe('打开并填码');
    expect(desc.actionKind).toBe('pan-share');
    expect(desc.subtitle).toContain('wxyz');
  });

  it('describes Quark share link without extract code as 一键打开', () => {
    const desc = describeClipboardEvent(
      makeEvent({
        kind: 'pan',
        panId: 'quark',
        url: 'https://pan.quark.cn/s/987654abcdef'
      })
    );
    expect(desc.badge).toBe('夸克');
    expect(desc.primaryLabel).toBe('一键打开');
    expect(desc.actionKind).toBe('pan-share');
    expect(desc.subtitle).toContain('夸克网盘');
  });
});
