import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  SCRIPT_MATCH_PATTERNS,
  buildInjectionBundle,
  matchesScriptPattern,
  readVendorAssets,
  resolveVendorDir,
  stripUserScriptHeader
} from '../../src/main/pan/script-injector';

const VENDOR_DIR = resolve(__dirname, '../../resources/vendor');

describe('script-injector', () => {
  describe('matchesScriptPattern', () => {
    it('exports all @match rules from the userscript', () => {
      expect(SCRIPT_MATCH_PATTERNS.length).toBeGreaterThanOrEqual(35);
    });

    it.each([
      // Baidu (pan & yun + openapi)
      'https://pan.baidu.com/disk/home',
      'https://yun.baidu.com/disk/home#/all',
      'https://pan.baidu.com/disk/timeline',
      'https://yun.baidu.com/disk/timeline?page=1',
      'https://pan.baidu.com/disk/main#/index?category=all',
      'https://yun.baidu.com/disk/main',
      'https://pan.baidu.com/youth/pan/main',
      'https://yun.baidu.com/youth/pan/main',
      'https://pan.baidu.com/disk/base',
      'https://yun.baidu.com/disk/base',
      'https://pan.baidu.com/pfile/video?path=/a.mp4',
      'https://yun.baidu.com/pfile/doc',
      'https://pan.baidu.com/s/1abcdef',
      'https://pan.baidu.com/aipan/file',
      'https://yun.baidu.com/s/1abcdef',
      'https://yun.baidu.com/aipan/file',
      'https://pan.baidu.com/share/init?surl=abc',
      'https://yun.baidu.com/share/link?uk=1',
      'https://pan.baidu.com/embed/123',
      'https://yun.baidu.com/embed/123',
      'https://openapi.baidu.com/oauth/2.0/authorize?response_type=token',
      // Aliyun
      'https://www.aliyundrive.com/s/abcdef',
      'https://www.aliyundrive.com/drive/file/backup',
      'https://www.alipan.com/s/abcdef',
      'https://www.alipan.com/drive/file/backup',
      // China Mobile (139)
      'https://yun.139.com/w/#/',
      'https://caiyun.139.com/m/i?abc',
      // China Telecom (189)
      'https://cloud.189.cn/web/main/',
      'https://cloud.189.cn/web/share?code=1234',
      // Xunlei
      'https://pan.xunlei.com/s/VN12345',
      // Guangya
      'https://www.guangyapan.com/box/share/abc',
      // Quark
      'https://pan.quark.cn/s/12345678',
      'http://pan.quark.cn/',
      // UC
      'https://drive.uc.cn/s/abcdef',
      // 123pan all 6 domains (with subdomains and bare domains)
      'https://www.123pan.com/s/abcd-1234.html',
      'https://123pan.com/s/abcd-1234.html',
      'https://www.123pan.cn/s/abcd-1234.html',
      'https://123pan.cn/',
      'https://www.123684.com/s/abcd-1234.html',
      'https://123684.com/s/abcd-1234.html',
      'https://www.123865.com/s/abcd-1234.html',
      'https://share.123865.com/s/abcd',
      'https://www.123952.com/s/abcd-1234.html',
      'https://www.123912.com/s/abcd-1234.html',
      'https://login.123912.com/'
    ])('matches supported URL: %s', (url) => {
      expect(matchesScriptPattern(url)).toBe(true);
    });

    it.each([
      // Subdomain spoofing / host suffix attacks
      'https://evil123pan.com/s/abc',
      'https://pan.baidu.com.evil.com/disk/main',
      'https://evil.pan.baidu.com/disk/main',
      'https://123pan.com.attacker.org/s/abc',
      'https://evil-pan.quark.cn/s/abc',
      'https://www.alipan.com.evil.com/s/abc',
      // Non-http(s) protocols
      'javascript:alert(1)',
      'file:///C:/Users/test/index.html',
      'data:text/html,<script>alert(1)</script>',
      'chrome://settings',
      'ftp://pan.quark.cn/file.zip',
      // Unrelated sites or unmatched paths
      'https://example.com/',
      'https://www.baidu.com/',
      'https://pan.baidu.com/login',
      'https://www.alipan.com/about',
      'https://cloud.189.cn/about',
      'not a url',
      ''
    ])('rejects unsupported or spoofed URL: %s', (url) => {
      expect(matchesScriptPattern(url)).toBe(false);
    });
  });

  describe('stripUserScriptHeader', () => {
    it('strips the ==UserScript== header block including @require and @resource', () => {
      const sample = [
        '// ==UserScript==',
        '// @name LinkSwift',
        '// @require https://unpkg.com/jquery@3.6.0/dist/jquery.min.js',
        '// @resource SwalLigt https://unpkg.com/sweetalert2@11.4.8/dist/sweetalert2.min.css',
        '// ==/UserScript==',
        '',
        '(function(){ console.log("ok"); })();'
      ].join('\n');

      const stripped = stripUserScriptHeader(sample);
      expect(stripped).not.toContain('==UserScript==');
      expect(stripped).not.toContain('unpkg.com');
      expect(stripped).toContain('console.log("ok")');
    });
  });

  describe('resolveVendorDir & readVendorAssets', () => {
    it('resolves packaged vs development vendor directory paths', () => {
      expect(resolveVendorDir(true, 'C:\\app\\resources', 'C:\\app')).toBe(
        resolve('C:\\app\\resources', 'vendor')
      );
      expect(resolveVendorDir(false, 'C:\\app\\resources', 'C:\\repo\\desktop')).toBe(
        resolve('C:\\repo\\desktop', 'resources', 'vendor')
      );
    });

    it('loads all 6 real vendor files cleanly', () => {
      const assets = readVendorAssets(VENDOR_DIR);
      expect(assets.jquery.length).toBeGreaterThan(10_000);
      expect(assets.sweetalert2Js.length).toBeGreaterThan(10_000);
      expect(assets.sweetalert2Css.length).toBeGreaterThan(1_000);
      expect(assets.sweetalert2DarkCss.length).toBeGreaterThan(1_000);
      expect(assets.md5.length).toBeGreaterThan(1_000);
      expect(assets.userscript.length).toBeGreaterThan(100_000);
    });
  });

  describe('buildInjectionBundle', () => {
    it('builds a syntactically valid offline IIFE bundle without unpkg.com', () => {
      const nonce = 'test-nonce-a1b2c3d4';
      const bundle = buildInjectionBundle(VENDOR_DIR, {
        nonce,
        panId: 'baidu',
        isSubWindow: false
      });

      // Must parse as valid JavaScript without SyntaxError
      expect(() => new Function(bundle)).not.toThrow();

      // Offline invariant: zero external unpkg.com references
      expect(bundle).not.toContain('unpkg.com');

      // One-time nonce claim
      expect(bundle).toContain('__LINKSWIFT_BRIDGE_BOOTSTRAP__');
      expect(bundle).toContain('.claim(');
      expect(bundle).toContain(JSON.stringify(nonce));

      // AMD/UMD isolation & jQuery noConflict
      expect(bundle).toContain('define = undefined');
      expect(bundle).toContain('module = undefined');
      expect(bundle).toContain('exports = undefined');
      expect(bundle).toContain('noConflict(true)');

      // Full GM_* surface
      expect(bundle).toContain('GM_info');
      expect(bundle).toContain('GM_getValue');
      expect(bundle).toContain('GM_setValue');
      expect(bundle).toContain('GM_deleteValue');
      expect(bundle).toContain('GM_getResourceText');
      expect(bundle).toContain('SwalLigt');
      expect(bundle).toContain('SwalDark');
      expect(bundle).toContain('GM_setClipboard');
      expect(bundle).toContain('GM_openInTab');
      expect(bundle).toContain('GM_registerMenuCommand');
      expect(bundle).toContain('GM_xmlhttpRequest');
      expect(bundle).toContain('onabortCalled');
      expect(bundle).toContain('settled: false');
      expect(bundle).toContain('if (entry.aborted || entry.settled) return;');

      // Desktop bridge takeover contract
      expect(bundle).toContain('getAutoInterceptSync');
      expect(bundle).toContain('enqueueDownload');
      expect(bundle).toContain('controlDownload');
      expect(bundle).not.toContain('bridge.cancelDownload');
      expect(bundle).toContain('SL.base.download');
      expect(bundle).toContain('SL.temp.request');
      expect(bundle).toContain('response: null');
      expect(bundle).toContain('notifyScriptReady');
    });

    it('overrides window.close only when isSubWindow is true', () => {
      const mainBundle = buildInjectionBundle(VENDOR_DIR, {
        nonce: 'nonce-main',
        panId: 'baidu',
        isSubWindow: false
      });
      const subBundle = buildInjectionBundle(VENDOR_DIR, {
        nonce: 'nonce-sub',
        panId: 'baidu',
        isSubWindow: true
      });

      expect(() => new Function(subBundle)).not.toThrow();
      expect(mainBundle).toContain('const __IS_SUB_WINDOW__ = false;');
      expect(subBundle).toContain('const __IS_SUB_WINDOW__ = true;');
      expect(subBundle).toContain('bridge.closeSelf()');
    });

    it('reuses cached bundle body across calls with distinct nonce, panId, and isSubWindow headers', () => {
      const first = buildInjectionBundle(VENDOR_DIR, {
        nonce: 'nonce-first-1111',
        panId: 'baidu',
        isSubWindow: false
      });
      const second = buildInjectionBundle(VENDOR_DIR, {
        nonce: 'nonce-second-2222',
        panId: 'quark',
        isSubWindow: true
      });

      expect(first).toContain('const __LINKSWIFT_NONCE__ = "nonce-first-1111";');
      expect(first).toContain('const __PAN_ID__ = "baidu";');
      expect(first).toContain('const __IS_SUB_WINDOW__ = false;');

      expect(second).toContain('const __LINKSWIFT_NONCE__ = "nonce-second-2222";');
      expect(second).toContain('const __PAN_ID__ = "quark";');
      expect(second).toContain('const __IS_SUB_WINDOW__ = true;');
      expect(second).not.toContain('nonce-first-1111');
      expect(() => new Function(first)).not.toThrow();
      expect(() => new Function(second)).not.toThrow();
    });

    it('uses a single shared throttled WeakMap/WeakSet observer in synced waitForKeyElements', () => {
      const assets = readVendorAssets(VENDOR_DIR);
      const startIdx = assets.userscript.indexOf('waitForKeyElements(selectorElem');
      expect(startIdx).toBeGreaterThan(-1);
      const fnSection = assets.userscript.slice(startIdx, startIdx + 5500);

      expect(fnSection).toContain('observers: new WeakMap()');
      expect(fnSection).toContain('processed: new WeakSet()');
      expect(fnSection).toContain('attributeFilter: ["style"]');
      expect(fnSection).not.toContain('characterData: true');
      expect(fnSection).toContain('visibilitychange');
      expect(fnSection).toContain('removeTaskByKey');
      expect(fnSection).toContain('querySelectorAll');

      // Exercise the real observer sharing & bWaitOnce teardown behavior in a minimal VM
      const fnEnd = assets.userscript.indexOf('\n\t\t},', startIdx);
      expect(fnEnd).toBeGreaterThan(startIdx);
      const methodSource = assets.userscript.slice(startIdx, fnEnd + 4);

      let observerCount = 0;
      const observedCalls: Array<Record<string, unknown>> = [];
      let disconnected = 0;
      class FakeMutationObserver {
        cb: () => void;
        constructor(cb: () => void) {
          observerCount++;
          this.cb = cb;
        }
        observe(_el: unknown, opts: Record<string, unknown>) {
          observedCalls.push(opts);
        }
        disconnect() {
          disconnected++;
        }
      }

      const nodesA = [{ id: 'a' }];
      const nodesB = [{ id: 'b' }];
      const doc = {
        documentElement: {},
        hidden: false,
        addEventListener: () => {},
        removeEventListener: () => {},
        querySelectorAll: (sel: string) => (sel === '.ad' ? nodesA : sel === '.once' ? nodesB : [])
      };
      const fakeJquery = (x: unknown) => x;

      const ctx = vm.createContext({
        document: doc,
        $: fakeJquery,
        MutationObserver: FakeMutationObserver,
        WeakMap,
        WeakSet,
        Map,
        Set,
        Array,
        Date,
        Math,
        String,
        Boolean,
        setTimeout,
        clearTimeout
      });
      const host = vm.runInContext(`({ ${methodSource} })`, ctx) as {
        waitForKeyElements: (
          sel: string | { nodeType: number },
          cb: (el: unknown) => boolean | void,
          once?: boolean,
          iframe?: string | null,
          key?: string
        ) => void;
      };

      const seenA: unknown[] = [];
      const seenB: unknown[] = [];
      host.waitForKeyElements('.ad', (el) => {
        seenA.push(el);
      }, true);
      host.waitForKeyElements('.once', (el) => {
        seenB.push(el);
        return true;
      }, true);

      expect(observerCount).toBe(1);
      expect(observedCalls[0]).toEqual({ childList: true, subtree: true });
      expect(seenA).toHaveLength(1);
      expect(seenB).toHaveLength(1);

      // Baidu theme overrides pass a style node to addStyle before the download menu mounts.
      const style = { nodeType: 1, toString: () => '[object HTMLStyleElement]' };
      const seenStyles: unknown[] = [];
      host.waitForKeyElements(style, (el) => {
        seenStyles.push(el);
        return true;
      }, true);
      expect(seenStyles).toEqual([style]);

      // Replacing the remaining task with a cancelling task should disconnect the shared observer cleanly
      host.waitForKeyElements('.ad', () => true, true, null, 'wkfe_0');
      expect(disconnected).toBeGreaterThanOrEqual(1);
    });

    it('blocks handle.abort() from firing bridge.xhrAbort or opts.onabort after terminal XHR states', () => {
      const tempVendorDir = mkdtempSync(resolve(tmpdir(), 'linkswift-injector-test-'));
      try {
        writeFileSync(resolve(tempVendorDir, 'jquery.min.js'), 'window.jQuery = { noConflict: () => ({}) };');
        writeFileSync(resolve(tempVendorDir, 'sweetalert2.min.js'), 'window.Swal = {};');
        writeFileSync(resolve(tempVendorDir, 'sweetalert2.min.css'), '/* light */');
        writeFileSync(resolve(tempVendorDir, 'sweetalert2-dark.min.css'), '/* dark */');
        writeFileSync(resolve(tempVendorDir, 'md5.min.js'), 'window.md5 = () => "";');
        writeFileSync(
          resolve(tempVendorDir, 'linkswift.user.js'),
          'window.__gmXhr = GM_xmlhttpRequest;'
        );

        const nonce = 'nonce-xhr-settled';
        const bundle = buildInjectionBundle(tempVendorDir, {
          nonce,
          panId: 'baidu',
          isSubWindow: false
        });

        let xhrEventListener: ((ev: Record<string, unknown>) => void) | null = null;
        const sentRequests: Array<{ requestId: string }> = [];
        const xhrAbort = vi.fn();

        const mockBridge = {
          getStoreSnapshotSync: () => ({}),
          onStoreChanged: () => () => {},
          deleteValue: () => {},
          setValue: () => {},
          setClipboard: () => {},
          openInTab: () => {},
          onTriggerMenu: () => () => {},
          registerMenu: () => {},
          onXhrEvent: (cb: (ev: Record<string, unknown>) => void) => {
            xhrEventListener = cb;
            return () => {};
          },
          xhrSend: (payload: { requestId: string }) => {
            sentRequests.push(payload);
          },
          xhrAbort,
          getAutoInterceptSync: () => false,
          notifyScriptReady: () => {}
        };

        const sandboxWindow: Record<string, unknown> = {
          __LINKSWIFT_BRIDGE_BOOTSTRAP__: {
            claim: (candidate: string) => (candidate === nonce ? mockBridge : null)
          }
        };
        const context = vm.createContext({
          window: sandboxWindow,
          Blob,
          Uint8Array,
          ArrayBuffer,
          URLSearchParams,
          structuredClone,
          console
        });

        vm.runInContext(bundle, context);

        type XhrHandle = { abort: () => void };
        const gmXhr = sandboxWindow.__gmXhr as (opts: Record<string, unknown>) => XhrHandle;
        expect(typeof gmXhr).toBe('function');
        expect(xhrEventListener).not.toBeNull();

        // 1. After 'load' (including re-entrant abort inside onload), handle.abort() is blocked
        const onabortAfterLoad = vi.fn();
        let loadHandle!: XhrHandle;
        const onload = vi.fn(() => {
          loadHandle.abort();
        });
        loadHandle = gmXhr({ url: 'https://pan.baidu.com/api/load', onload, onabort: onabortAfterLoad });
        const loadId = sentRequests.at(-1)!.requestId;
        xhrEventListener!({ requestId: loadId, type: 'load', status: 200, statusText: 'OK', responseText: 'ok' });
        loadHandle.abort();
        expect(onload).toHaveBeenCalledTimes(1);
        expect(onabortAfterLoad).not.toHaveBeenCalled();
        expect(xhrAbort).not.toHaveBeenCalled();

        // 2. After 'timeout', handle.abort() is blocked
        const ontimeout = vi.fn();
        const onabortAfterTimeout = vi.fn();
        const timeoutHandle = gmXhr({
          url: 'https://pan.baidu.com/api/timeout',
          ontimeout,
          onabort: onabortAfterTimeout
        });
        const timeoutId = sentRequests.at(-1)!.requestId;
        xhrEventListener!({ requestId: timeoutId, type: 'timeout', error: 'Timeout' });
        timeoutHandle.abort();
        expect(ontimeout).toHaveBeenCalledTimes(1);
        expect(onabortAfterTimeout).not.toHaveBeenCalled();
        expect(xhrAbort).not.toHaveBeenCalled();

        // 3. After 'error', handle.abort() is blocked
        const onerror = vi.fn();
        const onabortAfterError = vi.fn();
        const errorHandle = gmXhr({
          url: 'https://pan.baidu.com/api/error',
          onerror,
          onabort: onabortAfterError
        });
        const errorId = sentRequests.at(-1)!.requestId;
        xhrEventListener!({ requestId: errorId, type: 'error', error: 'Network error' });
        errorHandle.abort();
        expect(onerror).toHaveBeenCalledTimes(1);
        expect(onabortAfterError).not.toHaveBeenCalled();
        expect(xhrAbort).not.toHaveBeenCalled();

        // 4. After main-side 'abort', handle.abort() does not trigger onabort a second time or send xhrAbort
        const onabortFromMain = vi.fn();
        const mainAbortHandle = gmXhr({
          url: 'https://pan.baidu.com/api/abort',
          onabort: onabortFromMain
        });
        const mainAbortId = sentRequests.at(-1)!.requestId;
        xhrEventListener!({ requestId: mainAbortId, type: 'abort' });
        mainAbortHandle.abort();
        expect(onabortFromMain).toHaveBeenCalledTimes(1);
        expect(xhrAbort).not.toHaveBeenCalled();

        // 5. While still pending, handle.abort() calls bridge.xhrAbort and opts.onabort exactly once
        const onabortManual = vi.fn();
        const manualHandle = gmXhr({
          url: 'https://pan.baidu.com/api/manual-abort',
          onabort: onabortManual
        });
        const manualId = sentRequests.at(-1)!.requestId;
        manualHandle.abort();
        manualHandle.abort();
        expect(xhrAbort).toHaveBeenCalledTimes(1);
        expect(xhrAbort).toHaveBeenCalledWith(manualId);
        expect(onabortManual).toHaveBeenCalledTimes(1);
      } finally {
        rmSync(tempVendorDir, { recursive: true, force: true });
      }
    });
  });
});
