import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PanId } from '../../shared/types';

export const SCRIPT_MATCH_PATTERNS: readonly string[] = [
  '*://pan.baidu.com/disk/home*',
  '*://yun.baidu.com/disk/home*',
  '*://pan.baidu.com/disk/timeline*',
  '*://yun.baidu.com/disk/timeline*',
  '*://pan.baidu.com/disk/main*',
  '*://yun.baidu.com/disk/main*',
  '*://pan.baidu.com/youth/pan/main*',
  '*://yun.baidu.com/youth/pan/main*',
  '*://pan.baidu.com/disk/base*',
  '*://yun.baidu.com/disk/base*',
  '*://pan.baidu.com/pfile/*',
  '*://yun.baidu.com/pfile/*',
  '*://pan.baidu.com/s/*',
  '*://pan.baidu.com/aipan/*',
  '*://yun.baidu.com/s/*',
  '*://yun.baidu.com/aipan/*',
  '*://pan.baidu.com/share/*',
  '*://yun.baidu.com/share/*',
  '*://pan.baidu.com/embed/*',
  '*://yun.baidu.com/embed/*',
  '*://openapi.baidu.com/*',
  '*://www.aliyundrive.com/s/*',
  '*://www.aliyundrive.com/drive*',
  '*://www.alipan.com/s/*',
  '*://www.alipan.com/drive*',
  '*://yun.139.com/*',
  '*://caiyun.139.com/*',
  '*://cloud.189.cn/web/*',
  '*://pan.xunlei.com/*',
  '*://www.guangyapan.com/*',
  '*://pan.quark.cn/*',
  '*://drive.uc.cn/*',
  '*://*.123pan.com/*',
  '*://*.123pan.cn/*',
  '*://*.123684.com/*',
  '*://*.123865.com/*',
  '*://*.123952.com/*',
  '*://*.123912.com/*'
] as const;

interface CompiledMatchRule {
  wildcardSubdomain: boolean;
  host: string;
  pathRegex: RegExp;
}

function escapeRegexChars(str: string): string {
  return str.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function compileMatchPattern(pattern: string): CompiledMatchRule {
  const match = /^\*:\/\/([^/]+)(\/.*)$/.exec(pattern);
  if (!match) {
    throw new Error(`Invalid @match pattern: ${pattern}`);
  }
  const rawHost = match[1].toLowerCase();
  const rawPath = match[2];
  const wildcardSubdomain = rawHost.startsWith('*.');
  const host = wildcardSubdomain ? rawHost.slice(2) : rawHost;
  const regexBody = escapeRegexChars(rawPath).replace(/\*/g, '.*');
  return {
    wildcardSubdomain,
    host,
    pathRegex: new RegExp(`^${regexBody}$`)
  };
}

const COMPILED_MATCH_RULES: readonly CompiledMatchRule[] =
  SCRIPT_MATCH_PATTERNS.map(compileMatchPattern);

export function matchesScriptPattern(url: string): boolean {
  if (!url || typeof url !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) return false;

  const pathAndSearch = `${parsed.pathname}${parsed.search}`;

  for (const rule of COMPILED_MATCH_RULES) {
    const hostMatched = rule.wildcardSubdomain
      ? hostname === rule.host || hostname.endsWith(`.${rule.host}`)
      : hostname === rule.host;

    if (hostMatched && rule.pathRegex.test(pathAndSearch)) {
      return true;
    }
  }

  return false;
}

const USERSCRIPT_HEADER_RE = /^\uFEFF?\/\/\s*==UserScript==[\s\S]*?\/\/\s*==\/UserScript==\s*/;

export function stripUserScriptHeader(source: string): string {
  return source.replace(USERSCRIPT_HEADER_RE, '');
}

export interface VendorAssets {
  jquery: string;
  sweetalert2Js: string;
  sweetalert2Css: string;
  sweetalert2DarkCss: string;
  md5: string;
  userscript: string;
}

export function resolveVendorDir(
  isPackaged: boolean,
  resourcesPath: string,
  appPath: string
): string {
  return isPackaged ? resolve(resourcesPath, 'vendor') : resolve(appPath, 'resources', 'vendor');
}

function readRequiredAsset(vendorDir: string, filename: string): string {
  const fullPath = resolve(vendorDir, filename);
  const content = readFileSync(fullPath, 'utf8');
  if (!content || content.trim().length === 0) {
    throw new Error(`Vendor asset is empty: ${fullPath}`);
  }
  return content;
}

const assetCache = new Map<string, VendorAssets>();
const bundleBodyCache = new Map<string, { suffix: string }>();

export function readVendorAssets(vendorDir: string): VendorAssets {
  const normalizedDir = resolve(vendorDir);
  const cached = assetCache.get(normalizedDir);
  if (cached) {
    return cached;
  }

  const assets: VendorAssets = {
    jquery: readRequiredAsset(normalizedDir, 'jquery.min.js'),
    sweetalert2Js: readRequiredAsset(normalizedDir, 'sweetalert2.min.js'),
    sweetalert2Css: readRequiredAsset(normalizedDir, 'sweetalert2.min.css'),
    sweetalert2DarkCss: readRequiredAsset(normalizedDir, 'sweetalert2-dark.min.css'),
    md5: readRequiredAsset(normalizedDir, 'md5.min.js'),
    userscript: readRequiredAsset(normalizedDir, 'linkswift.user.js')
  };

  assetCache.set(normalizedDir, assets);
  return assets;
}

export interface BuildInjectionBundleOptions {
  nonce: string;
  panId?: PanId;
  isSubWindow?: boolean;
}

function escapeJsStringLiteral(value: string): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function buildInjectionBundle(
  vendorDir: string,
  options: BuildInjectionBundleOptions
): string {
  const normalizedDir = resolve(vendorDir);
  const nonceLiteral = escapeJsStringLiteral(options.nonce);
  const panIdLiteral = options.panId ? escapeJsStringLiteral(options.panId) : 'null';
  const isSubWindowLiteral = options.isSubWindow === true ? 'true' : 'false';

  let cachedBody = bundleBodyCache.get(normalizedDir);
  if (!cachedBody) {
    const assets = readVendorAssets(normalizedDir);
    const strippedUserscript = stripUserScriptHeader(assets.userscript);
    const swalLightLiteral = escapeJsStringLiteral(assets.sweetalert2Css);
    const swalDarkLiteral = escapeJsStringLiteral(assets.sweetalert2DarkCss);
    cachedBody = {
      suffix: `
  const __bootstrap = window.__LINKSWIFT_BRIDGE_BOOTSTRAP__;
  const bridge = __bootstrap && typeof __bootstrap.claim === 'function'
    ? __bootstrap.claim(__LINKSWIFT_NONCE__)
    : null;
  if (!bridge) return;

  if (__IS_SUB_WINDOW__) {
    try {
      window.close = function() {
        bridge.closeSelf();
      };
    } catch {}
  }

  const __clone = (value) => {
    if (value === undefined || value === null || typeof value !== 'object') return value;
    try {
      return typeof structuredClone === 'function'
        ? structuredClone(value)
        : JSON.parse(JSON.stringify(value));
    } catch {
      return value;
    }
  };

  const __gmCache = Object.create(null);
  try {
    const initialSnapshot = bridge.getStoreSnapshotSync();
    if (initialSnapshot && typeof initialSnapshot === 'object') {
      for (const k of Object.keys(initialSnapshot)) {
        __gmCache[k] = initialSnapshot[k];
      }
    }
  } catch {}

  bridge.onStoreChanged((change) => {
    if (!change || typeof change.key !== 'string') return;
    if (change.deleted) {
      delete __gmCache[change.key];
    } else {
      __gmCache[change.key] = __clone(change.value);
    }
  });

  const __resources = Object.create(null);
  __resources['SwalLigt'] = ${swalLightLiteral};
  __resources['SwalDark'] = ${swalDarkLiteral};

  const unsafeWindow = window;

  const GM_info = {
    script: {
      name: 'LinkSwift',
      version: '1.1.4',
      author: 'Hmjz100、油小猴',
      icon: ''
    },
    scriptHandler: 'LinkSwift Desktop',
    version: '2.0.0'
  };

  function GM_getValue(key, defaultValue) {
    if (Object.prototype.hasOwnProperty.call(__gmCache, key)) {
      return __clone(__gmCache[key]);
    }
    return defaultValue;
  }

  function GM_setValue(key, value) {
    if (value === undefined) {
      delete __gmCache[key];
      bridge.deleteValue(String(key));
      return;
    }
    __gmCache[key] = __clone(value);
    bridge.setValue(String(key), value);
  }

  function GM_deleteValue(key) {
    delete __gmCache[key];
    bridge.deleteValue(String(key));
  }

  function GM_listValues() {
    return Object.keys(__gmCache);
  }

  function GM_getResourceText(name) {
    return typeof __resources[name] === 'string' ? __resources[name] : '';
  }

  function GM_setClipboard(text) {
    bridge.setClipboard(String(text ?? ''));
  }

  function GM_openInTab(url, opts) {
    const active = typeof opts === 'boolean'
      ? opts
      : (opts && typeof opts === 'object' ? opts.active !== false : true);
    bridge.openInTab(String(url ?? ''), { active });
    return { close() {} };
  }

  let __menuSeq = 0;
  const __menuHandlers = new Map();
  bridge.onTriggerMenu((commandId) => {
    const handler = __menuHandlers.get(commandId);
    if (typeof handler === 'function') {
      try {
        handler();
      } catch (err) {
        console.error('[LinkSwift] menu command error:', err);
      }
    }
  });

  function GM_registerMenuCommand(title, fn) {
    const id = 'menu-' + (++__menuSeq);
    if (typeof fn === 'function') {
      __menuHandlers.set(id, fn);
    }
    bridge.registerMenu(id, String(title ?? ''));
    return id;
  }

  let __xhrSeq = 0;
  const __xhrPending = new Map();

  function __normalizeXhrData(data) {
    if (data === undefined || data === null) return null;
    if (typeof data === 'string') return data;
    if (typeof data === 'number' || typeof data === 'boolean') return String(data);
    if (typeof URLSearchParams !== 'undefined' && data instanceof URLSearchParams) {
      return data.toString();
    }
    if (data instanceof ArrayBuffer) {
      return new Uint8Array(data);
    }
    if (ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    return String(data);
  }

  function __normalizeXhrHeaders(rawHeaders) {
    if (!rawHeaders || typeof rawHeaders !== 'object') return undefined;
    const out = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) {
        out[k] = v.map((item) => String(item ?? ''));
      } else {
        out[k] = String(v);
      }
    }
    return out;
  }

  bridge.onXhrEvent((ev) => {
    if (!ev || typeof ev.requestId !== 'string') return;
    const entry = __xhrPending.get(ev.requestId);
    if (!entry) return;

    if (typeof ev.responseHeaders === 'string') {
      entry.responseHeaders = ev.responseHeaders;
    }

    if (ev.type === 'abort') {
      entry.settled = true;
      __xhrPending.delete(ev.requestId);
      if (!entry.onabortCalled) {
        entry.onabortCalled = true;
        if (typeof entry.opts.onabort === 'function') {
          try {
            entry.opts.onabort({
              status: 0,
              statusText: 'Aborted',
              finalUrl: ev.finalUrl || entry.opts.url,
              readyState: 4
            });
          } catch {}
        }
      }
      return;
    }

    if (entry.aborted) return;

    if (ev.type === 'loadstart') {
      if (typeof entry.opts.onloadstart === 'function') {
        entry.opts.onloadstart({
          readyState: 1,
          finalUrl: entry.opts.url
        });
      }
      return;
    }

    if (ev.type === 'readystatechange') {
      if (typeof entry.opts.onreadystatechange === 'function') {
        entry.opts.onreadystatechange({
          readyState: ev.readyState ?? 2,
          status: ev.status ?? 0,
          statusText: ev.statusText ?? '',
          finalUrl: ev.finalUrl || entry.opts.url,
          responseHeaders: ev.responseHeaders ?? ''
        });
      }
      return;
    }

    if (ev.type === 'progress') {
      if (typeof entry.opts.onprogress === 'function') {
        entry.opts.onprogress({
          readyState: 3,
          status: ev.status ?? 200,
          statusText: ev.statusText ?? '',
          finalUrl: ev.finalUrl || entry.opts.url,
          responseHeaders: ev.responseHeaders ?? '',
          lengthComputable: Boolean(ev.lengthComputable),
          loaded: ev.loaded ?? 0,
          total: ev.total ?? 0
        });
      }
      return;
    }

    if (ev.type === 'load') {
      entry.settled = true;
      __xhrPending.delete(ev.requestId);
      const responseType = entry.responseType;
      let response;
      let responseText = '';

      if (responseType === 'blob') {
        const bytes = ev.responseBytes instanceof Uint8Array
          ? ev.responseBytes
          : new Uint8Array(0);
        response = new Blob([bytes], { type: ev.contentType || 'application/octet-stream' });
      } else if (responseType === 'arraybuffer') {
        const bytes = ev.responseBytes instanceof Uint8Array
          ? ev.responseBytes
          : new Uint8Array(0);
        response = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      } else if (responseType === 'json') {
        responseText = typeof ev.responseText === 'string' ? ev.responseText : '';
        if (ev.responseJson !== undefined) {
          response = ev.responseJson;
        } else {
          try {
            response = JSON.parse(responseText);
          } catch {
            response = null;
          }
        }
      } else {
        responseText = typeof ev.responseText === 'string' ? ev.responseText : '';
        response = responseText;
      }

      if (typeof entry.opts.onload === 'function') {
        entry.opts.onload({
          readyState: 4,
          status: ev.status ?? 0,
          statusText: ev.statusText ?? '',
          finalUrl: ev.finalUrl || entry.opts.url,
          responseHeaders: ev.responseHeaders ?? '',
          response,
          responseText
        });
      }
      return;
    }

    if (ev.type === 'timeout') {
      entry.settled = true;
      __xhrPending.delete(ev.requestId);
      if (typeof entry.opts.ontimeout === 'function') {
        entry.opts.ontimeout({
          readyState: 4,
          status: 0,
          statusText: 'Timeout',
          finalUrl: ev.finalUrl || entry.opts.url,
          error: ev.error || 'Timeout'
        });
      }
      return;
    }

    if (ev.type === 'error') {
      entry.settled = true;
      __xhrPending.delete(ev.requestId);
      if (typeof entry.opts.onerror === 'function') {
        entry.opts.onerror({
          readyState: 4,
          status: ev.status ?? 0,
          statusText: ev.statusText ?? '',
          finalUrl: ev.finalUrl || entry.opts.url,
          error: ev.error || 'Network error'
        });
      }
    }
  });

  function GM_xmlhttpRequest(opts) {
    const requestId = 'xhr-' + Date.now().toString(36) + '-' + (++__xhrSeq);
    const responseType = typeof opts?.responseType === 'string'
      ? opts.responseType.toLowerCase()
      : '';
    const entry = {
      opts: opts || {},
      responseType,
      aborted: false,
      settled: false,
      onabortCalled: false,
      responseHeaders: ''
    };
    __xhrPending.set(requestId, entry);

    const payload = {
      requestId,
      method: opts?.method ? String(opts.method) : 'GET',
      url: String(opts?.url ?? ''),
      headers: __normalizeXhrHeaders(opts?.headers),
      data: __normalizeXhrData(opts?.data),
      responseType,
      timeout: typeof opts?.timeout === 'number' && Number.isFinite(opts.timeout) ? opts.timeout : undefined,
      linkTrace: opts?.linkTrace,
      anonymous: opts?.anonymous === true
    };

    bridge.xhrSend(payload);

    // Return object with abort as an own property (required by Object.getOwnPropertyNames in LinkSwift)
    const handle = {
      abort: function() {
        if (entry.aborted || entry.settled) return;
        entry.aborted = true;
        entry.settled = true;
        __xhrPending.delete(requestId);
        bridge.xhrAbort(requestId);
        if (!entry.onabortCalled) {
          entry.onabortCalled = true;
          if (typeof entry.opts.onabort === 'function') {
            try {
              entry.opts.onabort({
                status: 0,
                statusText: 'Aborted',
                finalUrl: entry.opts.url,
                readyState: 4
              });
            } catch {}
          }
        }
      },
      getAllResponseHeaders: function() {
        return entry.responseHeaders;
      }
    };
    return handle;
  }

  const GM = {
    xmlHttpRequest: GM_xmlhttpRequest,
    getValue: async (key, defaultValue) => GM_getValue(key, defaultValue),
    setValue: async (key, value) => GM_setValue(key, value),
    deleteValue: async (key) => GM_deleteValue(key),
    listValues: async () => GM_listValues(),
    getResourceText: async (name) => GM_getResourceText(name),
    setClipboard: (text) => GM_setClipboard(text),
    openInTab: (url, opts) => GM_openInTab(url, opts),
    registerMenuCommand: (title, fn) => GM_registerMenuCommand(title, fn),
    info: GM_info
  };

  // AMD/UMD isolation for bundled offline vendor libraries
  const __HOST_KEYS = ['$', 'jQuery', 'Swal', 'swal', 'Sweetalert2', 'SweetAlert', 'sweetAlert', 'md5'];
  const __savedGlobals = Object.create(null);
  const __hadGlobal = Object.create(null);
  for (const key of __HOST_KEYS) {
    __hadGlobal[key] = Object.prototype.hasOwnProperty.call(window, key);
    __savedGlobals[key] = window[key];
  }

  const __vendors = (function() {
    const define = undefined, module = undefined, exports = undefined;
    void define; void module; void exports;
    ${assets.jquery}
    ;
    const __jq = window.jQuery ? window.jQuery.noConflict(true) : window.$;
    ${assets.sweetalert2Js}
    ;
    const __swal = window.Swal || window.Sweetalert2;
    ${assets.md5}
    ;
    const __md5 = window.md5;
    return { $: __jq, jQuery: __jq, Swal: __swal, md5: __md5 };
  }).call(window);

  for (const key of __HOST_KEYS) {
    try {
      if (__hadGlobal[key]) {
        window[key] = __savedGlobals[key];
      } else {
        delete window[key];
      }
    } catch {}
  }

  const $ = __vendors.$;
  const jQuery = __vendors.jQuery;
  const Swal = __vendors.Swal;
  const md5 = __vendors.md5;

  // Execute bundled LinkSwift userscript (header stripped)
  ${strippedUserscript}
  ;

  // Desktop Bridge: zero-intrusion takeover of SL.base.download
  (function installDesktopBridge() {
    function __formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
      const val = bytes / Math.pow(1024, i);
      return (i === 0 ? Math.round(val) : val.toFixed(1)) + ' ' + units[i];
    }

    function __formatEta(seconds) {
      if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '--';
      const total = Math.round(seconds);
      if (total < 60) return total + 's';
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const s = total % 60;
      if (h > 0) return h + 'h ' + String(m).padStart(2, '0') + 'm';
      return m + 'm ' + String(s).padStart(2, '0') + 's';
    }

    const SL = window.SL;
    if (SL && SL.base && typeof SL.base.download === 'function') {
      const origDownload = SL.base.download.bind(SL.base);

      SL.base.download = function(url, headers, extra) {
        if (!bridge.getAutoInterceptSync()) {
          return origDownload(url, headers, extra);
        }

        const cleanHeaders = {};
        if (headers && typeof headers === 'object') {
          for (const [k, v] of Object.entries(headers)) {
            if (typeof v === 'string') {
              cleanHeaders[k] = v;
            } else if (typeof v === 'number' || typeof v === 'boolean') {
              cleanHeaders[k] = String(v);
            }
          }
        }

        let taskId = null;
        let detached = false;
        let settled = false;
        let unsubscribe = null;
        let unsubscribeRefresh = null;
        let busy = false;

        let sourceRef;
        if (
          __PAN_ID__ === 'baidu' &&
          extra &&
          extra.index !== undefined &&
          SL.temp &&
          Array.isArray(SL.temp.files) &&
          SL.temp.files[0] &&
          typeof SL.temp.files[0] === 'object'
        ) {
          const file = SL.temp.files[0][Number(extra.index)];
          const rawFsId = file && (typeof file.fs_id === 'number' || typeof file.fs_id === 'string')
            ? String(file.fs_id)
            : '';
          if (/^[0-9]{1,24}$/.test(rawFsId)) {
            sourceRef = {
              panId: 'baidu',
              fileId: rawFsId,
              scope: SL.temp.page === 'share' ? 'share' : 'drive'
            };
          }
        }
        const autoRecoverable = __PAN_ID__ === 'baidu' && !!sourceRef && sourceRef.scope === 'drive';
        const canWaitForRefresh = autoRecoverable && typeof bridge.onLinkRefresh === 'function';

        const cleanupSubscriptions = () => {
          if (unsubscribe) {
            unsubscribe();
            unsubscribe = null;
          }
          if (unsubscribeRefresh) {
            unsubscribeRefresh();
            unsubscribeRefresh = null;
          }
        };

        // The userscript calls abort() when its dialog closes or its file list resets.
        // Detach the old UI without firing its success/error callbacks on a reused row.
        const detach = () => bridge.controlDownload(taskId, 'detach').catch(() => {
          console.warn('增强下载暂停失败，请检查下载中心');
        });
        const abortHandle = {
          abort: function() {
            if (settled) return;
            detached = true;
            settled = true;
            cleanupSubscriptions();
            if (taskId) void detach();
          }
        };

        if (extra && extra.index !== undefined && SL.temp && SL.temp.request) {
          SL.temp.request[extra.index] = abortHandle;
        }

        const renderControl = (status) => {
          if (!/^[0-9]+$/.test(String(extra?.index)) || typeof document === 'undefined') return;
          const button = document.querySelector('.pl-popup .item[data-index="' + extra.index + '"] .downing button[type="stop"]');
          if (!button) return;
          const paused = status === 'paused';
          button.classList?.replace('danger', 'info');
          button.textContent = paused ? '继续' : '暂停';
          button.title = '关闭窗口将暂停，可在下载中心继续';
          button.disabled = busy || !taskId || settled;
          button.onclick = async (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!taskId || busy || settled) return;
            busy = true;
            button.disabled = true;
            try {
              const ok = await bridge.controlDownload(taskId, paused ? 'resume' : 'pause');
              if (!ok) button.textContent = '请查看下载中心';
            } catch {
              button.textContent = '操作失败，重试';
            } finally {
              busy = false;
              button.disabled = settled;
            }
          };
        };
        renderControl('queued');
        const promise = new Promise((resolve, reject) => {

          const handleLinkRefresh = (event) => {
            if (!event || settled || !canWaitForRefresh) return;
            if (event.outcome !== 'exhausted' && event.outcome !== 'aborted') return;
            settled = true;
            cleanupSubscriptions();
            reject(new Error(event.outcome === 'aborted'
              ? '下载任务已被取消或移除，请重新发起下载'
              : '下载直链刷新失败，请重新打开网盘页面后重试'));
          };

          const handleSnapshot = (snap) => {
            if (!snap || settled) return;
            const total = snap.totalBytes > 0 ? snap.totalBytes : (Number(extra?.size) || 0);
            const loaded = snap.downloadedBytes || 0;
            const progress = total > 0
              ? Math.min(100, (loaded / total) * 100)
              : (snap.status === 'completed' ? 100 : 0);

            renderControl(snap.status);
            if (typeof extra?.onProgress === 'function') {
              try {
                extra.onProgress({
                  progress,
                  loaded,
                  total,
                  speed: snap.speedBps || 0,
                  speedText: snap.status === 'paused' ? '已暂停' : __formatBytes(snap.speedBps || 0) + '/s',
                  etaText: __formatEta(snap.etaSeconds)
                });
              } catch {}
            }

            if (snap.status === 'completed') {
              settled = true;
              cleanupSubscriptions();
              resolve({
                status: 200,
                statusText: 'OK',
                readyState: 4,
                response: null,
                finalUrl: snap.finalUrl || url
              });
              return;
            }

            if (snap.status === 'expired' && canWaitForRefresh) {
              // The main-process refresh coordinator keeps this task alive until it either
              // resumes downloading or emits a terminal exhausted/aborted event.
              return;
            }

            if (snap.status === 'error' || snap.status === 'canceled' || snap.status === 'expired') {
              settled = true;
              cleanupSubscriptions();
              reject(new Error(snap.errorMessage || ('Download ' + snap.status)));
            }
          };

          const sizeNum = extra && Number(extra.size) > 0 ? Number(extra.size) : undefined;
          bridge.enqueueDownload({
            url: String(url),
            filename: extra && extra.name ? String(extra.name) : undefined,
            size: sizeNum,
            headers: cleanHeaders,
            linkTrace: extra?.linkTrace,
            panId: __PAN_ID__ || undefined,
            ...(sourceRef ? { sourceRef: sourceRef } : {})
          }).then((initialSnap) => {
            taskId = initialSnap.id;
            if (detached) {
              void detach();
              return;
            }
            unsubscribe = bridge.onTaskProgress(taskId, handleSnapshot);
            if (canWaitForRefresh) {
              unsubscribeRefresh = bridge.onLinkRefresh(taskId, handleLinkRefresh);
            }
            handleSnapshot(initialSnap);
          }).catch((err) => {
            if (!settled) {
              settled = true;
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          });
        });

        promise.abort = abortHandle.abort;
        return promise;
      };
    }

    bridge.notifyScriptReady();
  })();
}).call(window);
`
    };
    bundleBodyCache.set(normalizedDir, cachedBody);
  }

  return `(function() {
  const __LINKSWIFT_NONCE__ = ${nonceLiteral};
  const __PAN_ID__ = ${panIdLiteral};
  const __IS_SUB_WINDOW__ = ${isSubWindowLiteral};
${cachedBody.suffix}`;
}
