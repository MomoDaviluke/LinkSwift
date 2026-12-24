import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  isAllowedShellNavigation,
  validateLocalPath,
  validatePanShareUrl
} from '../../src/main/security-guards';

describe('security-guards', () => {
  describe('validateLocalPath', () => {
    it.each([
      '\\\\a\\b',
      '\\\\attacker\\share\\file.bin',
      '//a/b',
      '//attacker/share/file.bin',
      '\\/a\\b',
      '\\/attacker\\share',
      '/\\a\\b',
      '/\\attacker\\share',
      '\\/?\\C:\\foo',
      '/\\?\\C:\\foo',
      '\\\\?\\C:\\foo',
      '\\\\.\\pipe\\secret',
      '  \\/attacker\\share  '
    ])('rejects UNC and device paths: %s', (input) => {
      expect(validateLocalPath(input)).toBeNull();
    });

    it.each([
      'relative/path.txt',
      'relative\\path.txt',
      './local.txt',
      '.\\local.txt',
      '../escape.txt',
      '..\\escape.txt',
      '',
      '   ',
      'C:\\Users\\demo\\bad\0file.txt'
    ])('rejects relative, empty, or NUL-containing paths: %s', (input) => {
      expect(validateLocalPath(input)).toBeNull();
    });

    it('rejects non-string inputs', () => {
      expect(validateLocalPath(null)).toBeNull();
      expect(validateLocalPath(undefined)).toBeNull();
      expect(validateLocalPath(42)).toBeNull();
      expect(validateLocalPath({})).toBeNull();
    });

    it('allows valid absolute local paths and returns resolved path', () => {
      const validDir = tmpdir();
      expect(validateLocalPath(validDir)).toBe(resolve(validDir));

      const validFile = resolve(validDir, 'linkswift-download.zip');
      expect(validateLocalPath(`  ${validFile}  `)).toBe(validFile);

      if (process.platform === 'win32') {
        expect(validateLocalPath('C:\\Users\\demo\\Downloads\\file.zip')).toBe(
          resolve('C:\\Users\\demo\\Downloads\\file.zip')
        );
        expect(validateLocalPath('C:/Users/demo/Downloads/file.zip')).toBe(
          resolve('C:/Users/demo/Downloads/file.zip')
        );
      }
    });
  });

  describe('isAllowedShellNavigation', () => {
    const rendererIndexFileUrl = 'file:///C:/Program%20Files/LinkSwift/resources/renderer/index.html';

    it('allows exact local file shell URL in production mode', () => {
      expect(isAllowedShellNavigation(rendererIndexFileUrl, undefined, rendererIndexFileUrl)).toBe(
        true
      );
      expect(
        isAllowedShellNavigation(
          'file:///c:/program%20files/linkswift/resources/renderer/index.html#/downloads',
          undefined,
          rendererIndexFileUrl
        )
      ).toBe(true);
    });

    it.each([
      'file://attacker.example/C:/Program%20Files/LinkSwift/resources/renderer/index.html',
      'file://evil.local/C:/Program%20Files/LinkSwift/resources/renderer/index.html',
      'file://127.0.0.1/C:/Program%20Files/LinkSwift/resources/renderer/index.html',
      'file://192.168.1.10/C:/Program%20Files/LinkSwift/resources/renderer/index.html',
      'file:///C:/Program%20Files/LinkSwift/resources/renderer/other.html',
      'file:///C:/Windows/win.ini',
      'https://evil.com',
      'http://localhost:5173/',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'not-a-valid-url'
    ])('rejects untrusted URL in production mode: %s', (targetUrl) => {
      expect(isAllowedShellNavigation(targetUrl, undefined, rendererIndexFileUrl)).toBe(false);
    });

    it('enforces exact dev origin when rendererDevUrl is set', () => {
      const devUrl = 'http://localhost:5173';
      expect(isAllowedShellNavigation('http://localhost:5173/', devUrl, rendererIndexFileUrl)).toBe(
        true
      );
      expect(
        isAllowedShellNavigation('http://localhost:5173/downloads', devUrl, rendererIndexFileUrl)
      ).toBe(true);
      expect(isAllowedShellNavigation('http://localhost:5174/', devUrl, rendererIndexFileUrl)).toBe(
        false
      );
      expect(isAllowedShellNavigation('https://evil.com', devUrl, rendererIndexFileUrl)).toBe(
        false
      );
      expect(isAllowedShellNavigation(rendererIndexFileUrl, devUrl, rendererIndexFileUrl)).toBe(
        false
      );
    });
  });

  describe('validatePanShareUrl', () => {
    it('accepts valid http/https URLs belonging to the requested pan', () => {
      expect(validatePanShareUrl('baidu', 'https://pan.baidu.com/s/1abc?pwd=1234')).toBe(
        'https://pan.baidu.com/s/1abc?pwd=1234'
      );
      expect(validatePanShareUrl('quark', '  https://pan.quark.cn/s/9xyz  ')).toBe(
        'https://pan.quark.cn/s/9xyz'
      );
      expect(validatePanShareUrl('lanzou', 'https://wwa.lanzoui.com/iTest123')).toBe(
        'https://wwa.lanzoui.com/iTest123'
      );
    });

    it('rejects cross-pan, non-HTTP, credentialed, control-char, and malformed URLs', () => {
      expect(validatePanShareUrl('baidu', 'https://pan.quark.cn/s/9xyz')).toBeNull();
      expect(validatePanShareUrl('baidu', 'https://evil.example/s/1abc')).toBeNull();
      expect(validatePanShareUrl('baidu', 'https://user:pass@pan.baidu.com/s/1abc')).toBeNull();
      expect(validatePanShareUrl('baidu', 'https://user@pan.baidu.com/s/1abc')).toBeNull();
      expect(validatePanShareUrl('baidu', 'https://pan.baidu.com/s/1a\nbc')).toBeNull();
      expect(validatePanShareUrl('baidu', 'https://pan.baidu.com/s/1a\0bc')).toBeNull();
      expect(validatePanShareUrl('baidu', 'javascript:alert(1)')).toBeNull();
      expect(validatePanShareUrl('baidu', 'file:///C:/secret')).toBeNull();
      expect(validatePanShareUrl('baidu', 'not-a-url')).toBeNull();
      expect(validatePanShareUrl('baidu', null)).toBeNull();
    });
  });
});
