import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { getPanByUrl, isHttpUrl } from '../../shared/pans';
import type {
  LanzouDirectLinkResult,
  LanzouResolveResult,
  LanzouResolvedFile
} from '../../shared/types';

export const LANZOU_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';
export const LANZOU_ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 8;
const MAX_FOLDER_PAGES = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface LanzouHttpResponse {
  statusCode: number;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface LanzouHttpRequestOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  followRedirects?: boolean;
  skipBody?: boolean;
  timeoutMs?: number;
}

export type LanzouHttpClient = (
  url: string,
  options?: LanzouHttpRequestOptions
) => Promise<LanzouHttpResponse>;

function assertLanzouUrl(rawUrl: string): URL {
  if (!isHttpUrl(rawUrl)) {
    throw new Error('仅支持 http/https 蓝奏云分享链接');
  }
  const trimmed = rawUrl.trim();
  const pan = getPanByUrl(trimmed);
  if (!pan || pan.id !== 'lanzou') {
    throw new Error('不是有效的蓝奏云域名链接');
  }
  return new URL(trimmed);
}

function getHeaderString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return undefined;
}

function readResponseText(
  res: import('node:http').IncomingMessage,
  skipBody: boolean
): Promise<string> {
  if (skipBody) {
    res.resume();
    return Promise.resolve('');
  }
  const encoding = (getHeaderString(res.headers['content-encoding']) ?? '').trim().toLowerCase();
  const stream =
    encoding === 'br'
      ? res.pipe(createBrotliDecompress())
      : encoding === 'deflate'
        ? res.pipe(createInflate())
        : encoding === 'gzip' || encoding === 'x-gzip'
          ? res.pipe(createGunzip())
          : res;

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    stream.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    stream.on('error', reject);
    res.on('error', reject);
  });
}

function singleLanzouRequest(
  targetUrl: URL,
  options: LanzouHttpRequestOptions
): Promise<LanzouHttpResponse> {
  const method = options.method ?? 'GET';
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const reqFn = targetUrl.protocol === 'https:' ? httpsRequest : httpRequest;

  const headers: Record<string, string> = {
    'User-Agent': LANZOU_USER_AGENT,
    'Accept-Language': LANZOU_ACCEPT_LANGUAGE,
    'Accept-Encoding': 'gzip, deflate, br',
    ...(options.headers ?? {})
  };
  const bodyBuf = options.body ? Buffer.from(options.body, 'utf8') : null;
  if (bodyBuf && !headers['Content-Length']) {
    headers['Content-Length'] = String(bodyBuf.byteLength);
  }

  return new Promise((resolve, reject) => {
    const req = reqFn(
      targetUrl,
      { method, headers, timeout: timeoutMs },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const shouldStopEarly =
          options.skipBody || (options.followRedirects === false && REDIRECT_STATUSES.has(statusCode));

        if (shouldStopEarly) {
          res.destroy();
          resolve({
            statusCode,
            url: targetUrl.toString(),
            headers: res.headers,
            body: ''
          });
          return;
        }

        readResponseText(res, false).then(
          (body) => {
            resolve({
              statusCode,
              url: targetUrl.toString(),
              headers: res.headers,
              body
            });
          },
          reject
        );
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`蓝奏云请求超时 (${timeoutMs}ms)`));
    });
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export const defaultLanzouHttpClient: LanzouHttpClient = async (rawUrl, options = {}) => {
  let currentUrl = new URL(rawUrl);
  if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
    throw new Error('仅支持 http/https 协议');
  }
  const followRedirects = options.followRedirects !== false;
  let method = options.method ?? 'GET';
  let body = options.body;
  const headers = { ...(options.headers ?? {}) };

  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const res = await singleLanzouRequest(currentUrl, {
      ...options,
      method,
      body,
      headers,
      followRedirects
    });

    const location = getHeaderString(res.headers.location);
    if (followRedirects && REDIRECT_STATUSES.has(res.statusCode) && location) {
      if (i === MAX_REDIRECTS) {
        throw new Error('蓝奏云重定向次数过多');
      }
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new Error('蓝奏云重定向协议不受支持');
      }
      if (method === 'POST' && (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 303)) {
        method = 'GET';
        body = undefined;
        delete headers['Content-Type'];
        delete headers['Content-Length'];
      }
      currentUrl = nextUrl;
      continue;
    }

    return res;
  }

  throw new Error('蓝奏云重定向次数过多');
};

export function isWafChallengePage(html: string): boolean {
  if (!html) return false;
  if (html.includes('acw_sc__v2')) return true;
  return (
    /var\s+arg1\s*=\s*'[0-9A-Fa-f]{20,}'/.test(html) &&
    !/ajaxm\.php|filemoreajax\.php|\/fn\?/i.test(html)
  );
}

export function stripHtmlComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, '');
}

export function stripJsComments(code: string): string {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = code[i + 1];

    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (inSingle) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }

    if (inDouble) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (inTemplate) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i++;
      } else if (ch === '`') {
        inTemplate = false;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '`') inTemplate = true;
    out += ch;
  }

  return out;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();
}

function extractPageTitle(html: string): string {
  const headingPatterns = [
    /<div[^>]*class=["'][^"']*\bb\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
    /<div[^>]*class=["'][^"']*n_box_3fn[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
    /<div[^>]*id=["']filenajax["'][^>]*>([\s\S]*?)<\/div>/i,
    /<title>([\s\S]*?)<\/title>/i
  ];
  for (const re of headingPatterns) {
    const match = re.exec(html);
    if (match?.[1]) {
      const stripped = decodeHtmlEntities(match[1].replace(/<[^>]+>/g, '').trim());
      if (stripped) {
        return stripped.replace(/\s*-\s*蓝奏云.*$/i, '').trim() || stripped;
      }
    }
  }
  return '蓝奏云文件';
}

function extractJsVars(js: string): Map<string, string> {
  const vars = new Map<string, string>();
  const assignRe = /\b(?:var|let|const)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:'([^']*)'|"([^"]*)"|(\d+))/g;
  let match: RegExpExecArray | null;
  while ((match = assignRe.exec(js)) !== null) {
    const name = match[1];
    const val = match[2] ?? match[3] ?? match[4] ?? '';
    vars.set(name, val);
  }
  return vars;
}

function resolveJsToken(raw: string, vars: Map<string, string>): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  if (/^\d+$/.test(trimmed)) {
    return trimmed;
  }
  if (vars.has(trimmed)) {
    return vars.get(trimmed)!;
  }
  return trimmed;
}

function extractAjaxDataFields(
  js: string,
  vars: Map<string, string>,
  anchorPattern: RegExp
): Record<string, string> {
  const anchor = anchorPattern.exec(js);
  const scope = anchor ? js.slice(anchor.index, anchor.index + 1800) : js;
  const dataMatch = /\bdata\s*:\s*\{([^}]*)\}/.exec(scope);
  const fields: Record<string, string> = {};
  if (!dataMatch?.[1]) {
    return fields;
  }

  const pairRe = /['"]?([A-Za-z0-9_$]+)['"]?\s*:\s*('(?:\\'|[^'])*'|"(?:\\"|[^"])*"|[A-Za-z0-9_$]+)/g;
  let m: RegExpExecArray | null;
  while ((m = pairRe.exec(dataMatch[1])) !== null) {
    const key = m[1];
    const rawVal = m[2];
    if (key === 'p' || key === 'pwd') {
      continue;
    }
    fields[key] = resolveJsToken(rawVal, vars);
  }
  return fields;
}

function findAjaxPath(js: string, filename: 'ajaxm.php' | 'filemoreajax.php'): string | null {
  const escaped = filename.replace('.', '\\.');
  const re = new RegExp(`['"](/?${escaped}[^'"]*)['"]`, 'i');
  const match = re.exec(js);
  if (!match?.[1]) return null;
  return match[1].startsWith('/') ? match[1] : `/${match[1]}`;
}

function parseJsonSafe<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export class LanzouResolver {
  private readonly httpClient: LanzouHttpClient;

  constructor(httpClient: LanzouHttpClient = defaultLanzouHttpClient) {
    this.httpClient = httpClient;
  }

  async resolveShare(rawUrl: string, password?: string): Promise<LanzouResolveResult> {
    const shareUrlObj = assertLanzouUrl(rawUrl);
    const shareUrl = shareUrlObj.toString();
    const origin = shareUrlObj.origin;

    const pageRes = await this.httpClient(shareUrl, {
      method: 'GET',
      headers: {
        Referer: `${origin}/`
      }
    });
    if (pageRes.statusCode >= 400) {
      throw new Error(`蓝奏云页面加载失败（HTTP ${pageRes.statusCode}）`);
    }

    const effectiveOrigin = (() => {
      try {
        return new URL(pageRes.url).origin;
      } catch {
        return origin;
      }
    })();

    if (isWafChallengePage(pageRes.body)) {
      return {
        kind: 'browser_required',
        title: '需要内置浏览器校验',
        shareUrl,
        files: []
      };
    }

    const cleanHtml = stripHtmlComments(pageRes.body);
    const cleanJs = stripJsComments(cleanHtml);
    const title = extractPageTitle(cleanHtml);
    const trimmedPwd = password?.trim() ?? '';

    if (/文件取消分享了|来晚啦.*文件取消|不存在或已删除/.test(cleanHtml)) {
      throw new Error('蓝奏云文件已取消分享或不存在');
    }

    // 1. Folder share (filemoreajax.php)
    if (/filemoreajax\.php/i.test(cleanJs)) {
      return this.resolveFolder(cleanJs, effectiveOrigin, shareUrl, title, trimmedPwd);
    }

    // 2. Password-protected single file (no iframe, has pwdload/请输入密码 + ajaxm.php)
    const isPasswordFile =
      /(?:pwdload|请输入密码|id=["']pwd["']|id=['"]pwd['"])/i.test(cleanHtml) &&
      /ajaxm\.php/i.test(cleanJs);
    if (isPasswordFile) {
      if (!trimmedPwd) {
        return {
          kind: 'password_required',
          title,
          shareUrl,
          files: []
        };
      }
      const direct = await this.resolvePasswordFile(cleanJs, effectiveOrigin, pageRes.url, title, trimmedPwd);
      return {
        kind: 'file',
        title: direct.filename,
        shareUrl,
        files: [
          {
            id: shareUrlObj.pathname.replace(/^\/+/, '') || 'file',
            name: direct.filename,
            shareUrl,
            downloadUrl: direct.url,
            headers: direct.headers
          }
        ]
      };
    }

    // 3. Public single file via <iframe src="/fn?...">
    const iframeMatch = /<iframe[^>]+src=["'](\/fn\?[^"']+)["']/i.exec(cleanHtml);
    if (iframeMatch?.[1]) {
      const iframeUrl = new URL(decodeHtmlEntities(iframeMatch[1]), effectiveOrigin).toString();
      const iframeRes = await this.httpClient(iframeUrl, {
        method: 'GET',
        headers: { Referer: pageRes.url }
      });
      if (iframeRes.statusCode >= 400) {
        throw new Error(`蓝奏云下载页加载失败（HTTP ${iframeRes.statusCode}）`);
      }

      if (isWafChallengePage(iframeRes.body)) {
        return {
          kind: 'browser_required',
          title,
          shareUrl,
          files: []
        };
      }

      const iframeCleanJs = stripJsComments(stripHtmlComments(iframeRes.body));
      const direct = await this.resolveIframeFile(
        iframeCleanJs,
        effectiveOrigin,
        iframeUrl,
        title
      );
      return {
        kind: 'file',
        title: direct.filename,
        shareUrl,
        files: [
          {
            id: shareUrlObj.pathname.replace(/^\/+/, '') || 'file',
            name: direct.filename,
            shareUrl,
            downloadUrl: direct.url,
            headers: direct.headers
          }
        ]
      };
    }

    throw new Error('未能识别该蓝奏云分享页面结构，请尝试使用「内置页面打开」');
  }

  async resolveDirectLink(rawUrl: string, password?: string): Promise<LanzouDirectLinkResult> {
    const resolved = await this.resolveShare(rawUrl, password);
    if (resolved.kind === 'password_required') {
      throw new Error('该蓝奏云文件需要提取密码');
    }
    if (resolved.kind !== 'file' || !resolved.files[0]?.downloadUrl) {
      throw new Error('该链接为文件夹或未获取到直链');
    }
    return {
      url: resolved.files[0].downloadUrl,
      filename: resolved.files[0].name,
      headers: resolved.files[0].headers ?? {
        'User-Agent': LANZOU_USER_AGENT,
        'Accept-Language': LANZOU_ACCEPT_LANGUAGE
      }
    };
  }

  private async resolveIframeFile(
    cleanJs: string,
    origin: string,
    referer: string,
    fallbackTitle: string
  ): Promise<LanzouDirectLinkResult> {
    const ajaxPath = findAjaxPath(cleanJs, 'ajaxm.php') ?? '/ajaxm.php';
    const vars = extractJsVars(cleanJs);
    const dataFields = extractAjaxDataFields(cleanJs, vars, /ajaxm\.php/i);

    if (!dataFields.action) {
      dataFields.action = 'downprocess';
    }
    if (!dataFields.sign) {
      const signMatch =
        /['"]sign['"]\s*:\s*('(?:\\'|[^'])*'|"(?:\\"|[^"])*"|[A-Za-z_$][A-Za-z0-9_$]*)/.exec(
          cleanJs
        );
      if (signMatch?.[1]) {
        dataFields.sign = resolveJsToken(signMatch[1], vars);
      }
    }
    if (!dataFields.sign) {
      throw new Error('未能提取蓝奏云下载签名参数');
    }

    const ajaxUrl = new URL(ajaxPath, origin).toString();
    const ajaxRes = await this.httpClient(ajaxUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Origin: origin,
        Referer: referer
      },
      body: new URLSearchParams(dataFields).toString()
    });

    const json = parseJsonSafe<{ zt?: number; dom?: string; url?: string; inf?: string | number }>(
      ajaxRes.body
    );
    if (!json || Number(json.zt) !== 1 || !json.dom || !json.url) {
      const reason = typeof json?.inf === 'string' && json.inf ? json.inf : '解析蓝奏云直链失败';
      throw new Error(reason);
    }

    return this.followIntermediateDownload(
      `${json.dom.replace(/\/+$/, '')}/file/${String(json.url).replace(/^\/+/, '')}`,
      origin,
      typeof json.inf === 'string' && json.inf.trim() ? json.inf.trim() : fallbackTitle
    );
  }

  private async resolvePasswordFile(
    cleanJs: string,
    origin: string,
    referer: string,
    fallbackTitle: string,
    password: string
  ): Promise<LanzouDirectLinkResult> {
    const ajaxPath = findAjaxPath(cleanJs, 'ajaxm.php') ?? '/ajaxm.php';
    const vars = extractJsVars(cleanJs);
    const dataFields = extractAjaxDataFields(cleanJs, vars, /ajaxm\.php/i);

    if (!dataFields.action) {
      dataFields.action = 'downprocess';
    }
    if (!dataFields.sign) {
      const signMatch =
        /['"]?sign['"]?\s*:\s*('(?:\\'|[^'])*'|"(?:\\"|[^"])*"|[A-Za-z_$][A-Za-z0-9_$]*)/.exec(
          cleanJs
        );
      if (signMatch?.[1]) {
        dataFields.sign = resolveJsToken(signMatch[1], vars);
      }
    }
    if (!dataFields.sign) {
      throw new Error('未能提取蓝奏云密码验证参数');
    }
    dataFields.p = password;

    const ajaxUrl = new URL(ajaxPath, origin).toString();
    const ajaxRes = await this.httpClient(ajaxUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Origin: origin,
        Referer: referer
      },
      body: new URLSearchParams(dataFields).toString()
    });

    const json = parseJsonSafe<{ zt?: number; dom?: string; url?: string; inf?: string | number }>(
      ajaxRes.body
    );
    if (!json || Number(json.zt) !== 1 || !json.dom || !json.url) {
      const reason =
        typeof json?.inf === 'string' && json.inf ? json.inf : '蓝奏云密码不正确或已失效';
      throw new Error(reason);
    }

    return this.followIntermediateDownload(
      `${json.dom.replace(/\/+$/, '')}/file/${String(json.url).replace(/^\/+/, '')}`,
      origin,
      typeof json.inf === 'string' && json.inf.trim() ? json.inf.trim() : fallbackTitle
    );
  }

  private async resolveFolder(
    cleanJs: string,
    origin: string,
    shareUrl: string,
    title: string,
    password: string
  ): Promise<LanzouResolveResult> {
    const needsPwd =
      /(?:pwdload|请输入密码|id=["']pwd["']|id=['"]pwd['"])/i.test(cleanJs) ||
      /\bpwd\s*:\s*pwd\b/.test(cleanJs);
    if (needsPwd && !password) {
      return {
        kind: 'password_required',
        title,
        shareUrl,
        files: []
      };
    }

    const ajaxPath = findAjaxPath(cleanJs, 'filemoreajax.php') ?? '/filemoreajax.php';
    const vars = extractJsVars(cleanJs);
    const dataFields = extractAjaxDataFields(cleanJs, vars, /filemoreajax\.php/i);
    const ajaxUrl = new URL(ajaxPath, origin).toString();

    const files: LanzouResolvedFile[] = [];
    for (let pg = 1; pg <= MAX_FOLDER_PAGES; pg++) {
      const bodyFields: Record<string, string> = {
        ...dataFields,
        pg: String(pg)
      };
      if (password) {
        bodyFields.pwd = password;
      }

      const res = await this.httpClient(ajaxUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          Origin: origin,
          Referer: shareUrl
        },
        body: new URLSearchParams(bodyFields).toString()
      });

      const json = parseJsonSafe<{
        zt?: number;
        info?: string;
        text?: Array<{
          id?: string;
          name_all?: string;
          name?: string;
          size?: string;
          time?: string;
        }>;
      }>(res.body);

      if (!json || Number(json.zt) !== 1) {
        if (pg === 1) {
          throw new Error(json?.info || '蓝奏云文件夹解析失败或密码不正确');
        }
        break;
      }

      if (!Array.isArray(json.text) || json.text.length === 0) {
        break;
      }

      for (const item of json.text) {
        if (!item?.id) continue;
        const name = decodeHtmlEntities(String(item.name_all || item.name || item.id));
        files.push({
          id: String(item.id),
          name,
          sizeText: item.size ? String(item.size) : undefined,
          timeText: item.time ? String(item.time) : undefined,
          shareUrl: `${origin}/${String(item.id).replace(/^\/+/, '')}`
        });
      }

      if (json.text.length < 18) {
        break;
      }
    }

    if (files.length === 0) {
      throw new Error('蓝奏云文件夹为空或未能读取文件列表');
    }

    return {
      kind: 'folder',
      title,
      shareUrl,
      files
    };
  }

  private async followIntermediateDownload(
    intermediateUrl: string,
    origin: string,
    filename: string
  ): Promise<LanzouDirectLinkResult> {
    const headers: Record<string, string> = {
      'User-Agent': LANZOU_USER_AGENT,
      'Accept-Language': LANZOU_ACCEPT_LANGUAGE,
      Referer: `${origin}/`
    };

    const res = await this.httpClient(intermediateUrl, {
      method: 'GET',
      headers,
      followRedirects: false,
      skipBody: true
    });

    const location = getHeaderString(res.headers.location);
    if (REDIRECT_STATUSES.has(res.statusCode) && location) {
      const resolvedUrl = new URL(location, intermediateUrl).toString();
      if (!isHttpUrl(resolvedUrl)) {
        throw new Error('蓝奏云返回的下载地址协议不受支持');
      }
      return {
        url: resolvedUrl,
        filename,
        headers
      };
    }

    if (res.statusCode >= 200 && res.statusCode < 300) {
      return {
        url: intermediateUrl,
        filename,
        headers
      };
    }

    throw new Error(`蓝奏云直链跳转失败（HTTP ${res.statusCode}）`);
  }
}

const defaultResolver = new LanzouResolver();

export function resolveLanzouShare(url: string, password?: string): Promise<LanzouResolveResult> {
  return defaultResolver.resolveShare(url, password);
}

export function resolveLanzouDirectLink(
  shareUrl: string,
  password?: string
): Promise<LanzouDirectLinkResult> {
  return defaultResolver.resolveDirectLink(shareUrl, password);
}
