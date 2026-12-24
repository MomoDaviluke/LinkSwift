import { describe, expect, it } from 'vitest';
import { getArchiveSubdirName, resolveArchiveSaveDir } from '../../src/shared/archive-path';
import { PANS } from '../../src/shared/pans';
import type { PanId } from '../../src/shared/types';

describe('archive-path', () => {
  it('maps every known PanId to a safe single-segment folder name', () => {
    for (const pan of PANS) {
      const name = getArchiveSubdirName(pan.id);
      expect(name.length).toBeGreaterThan(0);
      expect(name).not.toMatch(/[<>:"/\\|?*\x00-\x1f]/);
      expect(name).not.toBe('.');
      expect(name).not.toBe('..');
    }
    expect(getArchiveSubdirName('baidu')).toBe('百度网盘');
    expect(getArchiveSubdirName('quark')).toBe('夸克网盘');
    expect(getArchiveSubdirName('lanzou')).toBe('蓝奏云');
  });

  it('falls back to 直链下载 when panId is omitted or unknown/malicious', () => {
    expect(getArchiveSubdirName(undefined)).toBe('直链下载');
    expect(getArchiveSubdirName('' as unknown as PanId)).toBe('直链下载');
    expect(getArchiveSubdirName('../evil' as unknown as PanId)).toBe('直链下载');
    expect(getArchiveSubdirName('..\\..\\Windows\\System32' as unknown as PanId)).toBe('直链下载');
    expect(getArchiveSubdirName('CON' as unknown as PanId)).toBe('直链下载');
    expect(getArchiveSubdirName('unknown-pan' as unknown as PanId)).toBe('直链下载');
  });

  it('returns baseDir unchanged when archiveByPan is false', () => {
    expect(resolveArchiveSaveDir('D:\\Downloads', 'baidu', false)).toBe('D:\\Downloads');
    expect(resolveArchiveSaveDir('/home/user/Downloads', 'quark', false)).toBe('/home/user/Downloads');
    expect(resolveArchiveSaveDir('D:\\Downloads\\', undefined, false)).toBe('D:\\Downloads\\');
  });

  it('joins baseDir and pan folder using baseDir path separator style when archiveByPan is true', () => {
    expect(resolveArchiveSaveDir('D:\\Downloads', 'baidu', true)).toBe('D:\\Downloads\\百度网盘');
    expect(resolveArchiveSaveDir('D:\\Downloads\\', 'quark', true)).toBe('D:\\Downloads\\夸克网盘');
    expect(resolveArchiveSaveDir('C:\\', 'aliyun', true)).toBe('C:\\阿里云盘');
    expect(resolveArchiveSaveDir('/home/user/Downloads', 'lanzou', true)).toBe(
      '/home/user/Downloads/蓝奏云'
    );
    expect(resolveArchiveSaveDir('/home/user/Downloads/', undefined, true)).toBe(
      '/home/user/Downloads/直链下载'
    );
    expect(resolveArchiveSaveDir('/', undefined, true)).toBe('/直链下载');
    expect(resolveArchiveSaveDir('downloads', 'pan123', true)).toBe('downloads/123 云盘');
  });

  it('never escapes baseDir even with traversal-like panId inputs', () => {
    const resolved = resolveArchiveSaveDir(
      'D:\\Downloads',
      '../../etc/passwd' as unknown as PanId,
      true
    );
    expect(resolved).toBe('D:\\Downloads\\直链下载');
    expect(resolved).not.toContain('..');
  });

  it('handles empty, whitespace-padded, and Windows drive-only roots cleanly', () => {
    expect(resolveArchiveSaveDir('', 'baidu', true)).toBe('');
    expect(resolveArchiveSaveDir('   ', 'baidu', true)).toBe('   ');
    expect(resolveArchiveSaveDir('  D:\\Downloads\\  ', 'baidu', true)).toBe('D:\\Downloads\\百度网盘');
    expect(resolveArchiveSaveDir('  /home/user/Downloads/  ', 'quark', true)).toBe(
      '/home/user/Downloads/夸克网盘'
    );
    expect(resolveArchiveSaveDir('C:', 'baidu', true)).toBe('C:\\百度网盘');
    expect(resolveArchiveSaveDir('  C:  ', 'aliyun', true)).toBe('C:\\阿里云盘');
  });
});
