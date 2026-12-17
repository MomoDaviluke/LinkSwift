import { describe, expect, it } from 'vitest';
import {
  clamp,
  formatBytes,
  formatEta,
  formatSpeed,
  resolveUniqueName,
  sanitizeFilename
} from '../../src/shared/format';

describe('sanitizeFilename', () => {
  it('strips path traversal and directory prefixes (POSIX and Windows)', () => {
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('..\\..\\Windows\\System32\\cmd.exe')).toBe('cmd.exe');
    expect(sanitizeFilename('/a/b/c/movie.mp4')).toBe('movie.mp4');
    expect(sanitizeFilename('C:\\Users\\demo\\report.pdf')).toBe('report.pdf');
  });

  it('replaces Windows illegal characters and control characters (including 0x7f) with underscore', () => {
    expect(sanitizeFilename('a<b>c:d"e|f?g*h.txt')).toBe('a_b_c_d_e_f_g_h.txt');
    expect(sanitizeFilename('hello\x00\x01\x1f\x7fworld.bin')).toBe('hello____world.bin');
  });

  it('trims surrounding whitespace and trailing dots', () => {
    expect(sanitizeFilename('  archive.zip...  ')).toBe('archive.zip');
    expect(sanitizeFilename('   notes.   ')).toBe('notes');
  });

  it('preserves dotfiles and multi-dot filenames', () => {
    expect(sanitizeFilename('.gitignore')).toBe('.gitignore');
    expect(sanitizeFilename('a.b.c.tar.gz')).toBe('a.b.c.tar.gz');
  });

  it('prefixes Windows reserved device names regardless of case, extension, or spaces before dot', () => {
    expect(sanitizeFilename('CON')).toBe('_CON');
    expect(sanitizeFilename('con.txt')).toBe('_con.txt');
    expect(sanitizeFilename('Prn.tar.gz')).toBe('_Prn.tar.gz');
    expect(sanitizeFilename('AUX')).toBe('_AUX');
    expect(sanitizeFilename('NUL.log')).toBe('_NUL.log');
    expect(sanitizeFilename('COM1')).toBe('_COM1');
    expect(sanitizeFilename('com9.dat')).toBe('_com9.dat');
    expect(sanitizeFilename('LPT1.bin')).toBe('_LPT1.bin');
    expect(sanitizeFilename('lpt9')).toBe('_lpt9');
    // Bypass attempts with whitespace around base name before dot
    expect(sanitizeFilename('NUL .txt')).toBe('_NUL .txt');
    expect(sanitizeFilename('CON .txt')).toBe('_CON .txt');
    expect(sanitizeFilename('   NUL   .txt')).toBe('_NUL   .txt');
    expect(sanitizeFilename('COM1 .log')).toBe('_COM1 .log');
    // Non-reserved neighbors remain untouched
    expect(sanitizeFilename('COM0.txt')).toBe('COM0.txt');
    expect(sanitizeFilename('CONSOLE.txt')).toBe('CONSOLE.txt');
  });

  it('truncates long filenames safely without leaving trailing dots/spaces or reserved names', () => {
    const longBase = 'a'.repeat(250);
    const result = sanitizeFilename(`${longBase}.tar.gz`);
    expect(result.length).toBeLessThanOrEqual(200);
    expect(result.endsWith('.gz')).toBe(true);

    const longNoExt = 'b'.repeat(260);
    const noExtResult = sanitizeFilename(longNoExt);
    expect(noExtResult.length).toBe(200);

    // Reserved name padded with spaces beyond 200 chars
    const paddedReserved = sanitizeFilename(`CON${' '.repeat(198)}.txt`);
    expect(paddedReserved.length).toBeLessThanOrEqual(200);
    expect(paddedReserved).toBe('_CON.txt');

    // Reserved name revealed only after truncation
    const truncatedToReserved = sanitizeFilename(`CON${' '.repeat(198)}a`);
    expect(truncatedToReserved).toBe('_CON');

    // Degenerate dot/space-only stems over 200 chars must fall back cleanly
    expect(sanitizeFilename(`.${' '.repeat(199)}.txt`)).toBe('download');
    expect(sanitizeFilename(`${'.'.repeat(199)}.a`)).toBe('download');
  });

  it('returns fallback for empty, whitespace-only, or dot-only names', () => {
    expect(sanitizeFilename('')).toBe('download');
    expect(sanitizeFilename('   ')).toBe('download');
    expect(sanitizeFilename('...')).toBe('download');
    expect(sanitizeFilename('..')).toBe('download');
    expect(sanitizeFilename('.')).toBe('download');
    expect(sanitizeFilename('///')).toBe('download');
    expect(sanitizeFilename('', 'custom.bin')).toBe('custom.bin');
  });
});

describe('resolveUniqueName', () => {
  it('returns original name when it does not exist', () => {
    expect(resolveUniqueName('video.mp4', () => false)).toBe('video.mp4');
  });

  it('appends incrementing suffix before extension on collisions', () => {
    const existing = new Set(['video.mp4', 'video (1).mp4', 'video (2).mp4']);
    expect(resolveUniqueName('video.mp4', (c) => existing.has(c))).toBe(
      'video (3).mp4'
    );
  });

  it('handles filenames without extensions', () => {
    const existing = new Set(['README', 'README (1)']);
    expect(resolveUniqueName('README', (c) => existing.has(c))).toBe('README (2)');
  });

  it('treats dotfiles as having no extension', () => {
    const existing = new Set(['.env', '.env (1)']);
    expect(resolveUniqueName('.env', (c) => existing.has(c))).toBe('.env (2)');
  });

  it('handles multi-dot filenames by splitting at the last dot', () => {
    const existing = new Set(['archive.tar.gz']);
    expect(resolveUniqueName('archive.tar.gz', (c) => existing.has(c))).toBe(
      'archive.tar (1).gz'
    );
  });

  it('continues generating a non-colliding name past 10000 collisions', () => {
    let calls = 0;
    const seen = new Set<string>();
    const result = resolveUniqueName('file.zip', (candidate) => {
      calls++;
      seen.add(candidate);
      // Force collision for original + all 10000 numbered attempts + first 2 salted attempts
      return calls <= 10003;
    });
    expect(calls).toBe(10004);
    expect(result).toMatch(/^file \(\d+-3\)\.zip$/);
    expect(seen.has(result)).toBe(true);
  });
});

describe('formatBytes', () => {
  it('formats zero, negative, NaN, and Infinity safely', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(-1024)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('0 B');
    expect(formatBytes(Number.NEGATIVE_INFINITY)).toBe('0 B');
  });

  it('handles fractional byte values between 0 and 1 without undefined unit', () => {
    expect(formatBytes(0.5)).toBe('1 B');
    expect(formatBytes(0.1)).toBe('0 B');
    expect(formatBytes(0.99)).toBe('1 B');
  });

  it('formats B, KB, MB, GB, TB accurately and guards decimals', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1536, 2)).toBe('1.50 KB');
    expect(formatBytes(1536, Number.NaN)).toBe('1.5 KB');
    expect(formatBytes(1536, 99)).toBe(`${(1.5).toFixed(20)} KB`);
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB');
    expect(formatBytes(2.5 * 1024 ** 3)).toBe('2.5 GB');
    expect(formatBytes(3 * 1024 ** 4)).toBe('3.0 TB');
  });
});

describe('formatSpeed', () => {
  it('formats bytes per second with /s suffix including fractional values', () => {
    expect(formatSpeed(0)).toBe('0 B/s');
    expect(formatSpeed(-50)).toBe('0 B/s');
    expect(formatSpeed(Number.NaN)).toBe('0 B/s');
    expect(formatSpeed(0.5)).toBe('1 B/s');
    expect(formatSpeed(0.1)).toBe('0 B/s');
    expect(formatSpeed(0.99)).toBe('1 B/s');
    expect(formatSpeed(1024 * 1024 * 12.5)).toBe('12.5 MB/s');
  });
});

describe('formatEta', () => {
  it('handles null, undefined, negative, NaN, Infinity', () => {
    expect(formatEta(null)).toBe('--');
    expect(formatEta(undefined)).toBe('--');
    expect(formatEta(-1)).toBe('--');
    expect(formatEta(Number.NaN)).toBe('--');
    expect(formatEta(Number.POSITIVE_INFINITY)).toBe('--');
  });

  it('formats seconds, minutes, and hours cleanly', () => {
    expect(formatEta(0)).toBe('0s');
    expect(formatEta(45)).toBe('45s');
    expect(formatEta(65)).toBe('1m 05s');
    expect(formatEta(3661)).toBe('1h 01m');
  });
});

describe('clamp', () => {
  it('clamps values within [min, max] and falls back to min on NaN', () => {
    expect(clamp(5, 1, 10)).toBe(5);
    expect(clamp(-3, 0, 10)).toBe(0);
    expect(clamp(99, 0, 10)).toBe(10);
    expect(clamp(Number.NaN, 1, 16)).toBe(1);
  });
});
