import type { DetectedLink, PanId, PanMeta } from './types';

export const PANS: readonly PanMeta[] = [
  {
    id: 'baidu',
    name: '百度网盘',
    shortName: '百度',
    homeUrl: 'https://pan.baidu.com/disk/main',
    domains: ['pan.baidu.com', 'yun.baidu.com'],
    accentColor: '#2932E1',
    cookieDomains: ['baidu.com'],
    authCookieNames: ['BDUSS', 'STOKEN'],
    shareUrlPatterns: [/^https?:\/\/(?:pan|yun)\.baidu\.com\/(?:s|share)\//i]
  },
  {
    id: 'quark',
    name: '夸克网盘',
    shortName: '夸克',
    homeUrl: 'https://pan.quark.cn/',
    domains: ['pan.quark.cn'],
    accentColor: '#5B5BFF',
    cookieDomains: ['quark.cn'],
    authCookieNames: ['__pus', '__puus'],
    shareUrlPatterns: [/^https?:\/\/pan\.quark\.cn\/s\//i]
  },
  {
    id: 'aliyun',
    name: '阿里云盘',
    shortName: '阿里',
    homeUrl: 'https://www.alipan.com/drive/file/backup',
    domains: ['www.alipan.com', 'www.aliyundrive.com', 'alipan.com', 'aliyundrive.com'],
    accentColor: '#6366F1',
    cookieDomains: ['alipan.com', 'aliyundrive.com'],
    authCookieNames: ['ctoken', 'token'],
    shareUrlPatterns: [/^https?:\/\/(?:www\.)?(?:alipan|aliyundrive)\.com\/s\//i]
  },
  {
    id: 'pan123',
    name: '123 云盘',
    shortName: '123',
    homeUrl: 'https://www.123pan.com/',
    domains: [
      '123pan.com',
      '123pan.cn',
      '123684.com',
      '123865.com',
      '123952.com',
      '123912.com'
    ],
    accentColor: '#1677FF',
    cookieDomains: [
      '123pan.com',
      '123pan.cn',
      '123684.com',
      '123865.com',
      '123952.com',
      '123912.com'
    ],
    authCookieNames: ['authorToken', 'token'],
    shareUrlPatterns: [
      /^https?:\/\/(?:[a-z0-9-]+\.)*(?:123pan\.com|123pan\.cn|123684\.com|123865\.com|123952\.com|123912\.com)\/(?:s|123pan)\//i
    ]
  },
  {
    id: 'xunlei',
    name: '迅雷云盘',
    shortName: '迅雷',
    homeUrl: 'https://pan.xunlei.com/',
    domains: ['pan.xunlei.com'],
    accentColor: '#007AFF',
    cookieDomains: ['xunlei.com'],
    authCookieNames: ['sessionid', 'userid'],
    shareUrlPatterns: [/^https?:\/\/pan\.xunlei\.com\/s\//i]
  },
  {
    id: 'mcloud',
    name: '移动云盘',
    shortName: '移动',
    homeUrl: 'https://yun.139.com/',
    domains: ['yun.139.com', 'caiyun.139.com'],
    accentColor: '#0085D0',
    cookieDomains: ['139.com'],
    authCookieNames: ['ORCHES-C-TOKEN', 'ORCHES-C-ACCOUNT', 'authorization'],
    shareUrlPatterns: [
      /^https?:\/\/(?:yun|caiyun)\.139\.com\/(?:shareweb|m\/i|w\/i|link)/i
    ]
  },
  {
    id: 'tcloud',
    name: '天翼云盘',
    shortName: '天翼',
    homeUrl: 'https://cloud.189.cn/web/main/',
    domains: ['cloud.189.cn'],
    accentColor: '#0B6EFD',
    cookieDomains: ['189.cn'],
    authCookieNames: ['COOKIE_LOGIN_USER', 'SSON'],
    shareUrlPatterns: [/^https?:\/\/cloud\.189\.cn\/(?:t\/|web\/share)/i]
  },
  {
    id: 'uc',
    name: 'UC 网盘',
    shortName: 'UC',
    homeUrl: 'https://drive.uc.cn/',
    domains: ['drive.uc.cn'],
    accentColor: '#FF6A00',
    cookieDomains: ['uc.cn'],
    authCookieNames: ['__pus', '__puus'],
    shareUrlPatterns: [/^https?:\/\/drive\.uc\.cn\/s\//i]
  },
  {
    id: 'guangya',
    name: '光鸭云盘',
    shortName: '光鸭',
    homeUrl: 'https://www.guangyapan.com/',
    domains: ['www.guangyapan.com', 'guangyapan.com'],
    accentColor: '#F59E0B',
    cookieDomains: ['guangyapan.com'],
    authCookieNames: ['token', 'session'],
    shareUrlPatterns: [/^https?:\/\/(?:www\.)?guangyapan\.com\/(?:s|box\/share)\//i]
  },
  {
    id: 'lanzou',
    name: '蓝奏云',
    shortName: '蓝奏',
    homeUrl: 'https://pc.woozooo.com/account.php?action=login',
    domains: [
      'woozooo.com',
      'lanzou.com',
      'lanzoub.com',
      'lanzouc.com',
      'lanzoud.com',
      'lanzoue.com',
      'lanzouf.com',
      'lanzoug.com',
      'lanzouh.com',
      'lanzoui.com',
      'lanzouj.com',
      'lanzouk.com',
      'lanzoul.com',
      'lanzoum.com',
      'lanzoun.com',
      'lanzouo.com',
      'lanzoup.com',
      'lanzouq.com',
      'lanzour.com',
      'lanzous.com',
      'lanzout.com',
      'lanzouu.com',
      'lanzouv.com',
      'lanzouw.com',
      'lanzoux.com',
      'lanzouy.com',
      'lanzou.cn',
      'lanzn.com',
      'lanzv.com'
    ],
    accentColor: '#0EA5E9',
    cookieDomains: ['woozooo.com'],
    authCookieNames: ['phpdisk_info'],
    shareUrlPatterns: [
      /^https?:\/\/(?:[a-z0-9-]+\.)*(?:lanzou[a-z]?\.com|lanzou\.cn|lanzn\.com|lanzv\.com|woozooo\.com)\/(?!mydisk\.php|account\.php)[A-Za-z0-9_-]{4,}/i
    ]
  }
];

const PAN_MAP = new Map<PanId, PanMeta>(PANS.map((pan) => [pan.id, pan]));

const URL_EXTRACT_RE =
  /https?:\/\/[^\s"'<>\u3000-\u303f\uff00-\uffef\u4e00-\u9fff\u2018-\u201f]+/i;

const FORBIDDEN_SCHEME_START_RE =
  /^(?:javascript|file|data|ftp|vbscript|blob|view-source|about):/i;

const FORBIDDEN_SCHEME_INLINE_RE =
  /(?:javascript|file|data|ftp|vbscript|blob|view-source|about):/i;

const EXTRACT_CODE_RE = /^[A-Za-z0-9]{4,8}$/;

const TEXT_CODE_PATTERNS: readonly RegExp[] = [
  /(?:提取码|访问码|密码|提取口令|分享口令)[:：=\s]*([A-Za-z0-9]{4,8})(?![A-Za-z0-9])/i,
  /(?<![A-Za-z0-9])pwd[:：=\s]+([A-Za-z0-9]{4,8})(?![A-Za-z0-9])/i
];

function trimTrailingPunctuation(rawUrl: string): string {
  let url = rawUrl;
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (
      last === '.' ||
      last === ',' ||
      last === ';' ||
      last === ':' ||
      last === '!' ||
      last === '?'
    ) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    if (last === ']') {
      const opens = (url.match(/\[/g) ?? []).length;
      const closes = (url.match(/\]/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    if (last === '}') {
      const opens = (url.match(/\{/g) ?? []).length;
      const closes = (url.match(/\}/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

export function isHttpUrl(raw: string): boolean {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function getPanMeta(id: PanId): PanMeta {
  const meta = PAN_MAP.get(id);
  if (!meta) {
    throw new Error(`Unknown pan id: ${id}`);
  }
  return meta;
}

export const REQUIRED_AUTH_COOKIE_NAMES: Partial<Record<PanId, readonly string[]>> = {
  quark: ['__puus'],
  uc: ['__puus'],
  mcloud: ['authorization']
};

export function getRequiredAuthCookieNames(panId: PanId): readonly string[] {
  return REQUIRED_AUTH_COOKIE_NAMES[panId] ?? getPanMeta(panId).authCookieNames;
}

function hostMatchesDomain(host: string, domain: string): boolean {
  const normalizedHost = host.toLowerCase();
  const normalizedDomain = domain.toLowerCase();
  return (
    normalizedHost === normalizedDomain ||
    normalizedHost.endsWith(`.${normalizedDomain}`)
  );
}

export function getPanByUrl(url: string): PanMeta | undefined {
  if (!isHttpUrl(url)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  for (const pan of PANS) {
    if (pan.domains.some((domain) => hostMatchesDomain(host, domain))) {
      return pan;
    }
  }
  return undefined;
}

function findCodeInSearchParams(params: URLSearchParams): string | undefined {
  for (const [key, value] of params.entries()) {
    const lower = key.toLowerCase();
    if (lower === 'pwd' || lower === 'passcode') {
      const trimmed = value.trim();
      if (EXTRACT_CODE_RE.test(trimmed)) {
        return trimmed;
      }
    }
  }
  return undefined;
}

function extractCodeFromUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const fromSearch = findCodeInSearchParams(parsed.searchParams);
    if (fromSearch) {
      return fromSearch;
    }
    const hashQueryIndex = parsed.hash.indexOf('?');
    if (hashQueryIndex !== -1) {
      const hashParams = new URLSearchParams(parsed.hash.slice(hashQueryIndex + 1));
      return findCodeInSearchParams(hashParams);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function extractCodeFromText(text: string): string | undefined {
  for (const pattern of TEXT_CODE_PATTERNS) {
    const match = pattern.exec(text);
    if (match?.[1] && EXTRACT_CODE_RE.test(match[1])) {
      return match[1];
    }
  }
  return undefined;
}

function isEmbeddedInForbiddenScheme(input: string, matchIndex: number): boolean {
  let tokenStart = matchIndex;
  while (tokenStart > 0 && !/\s/.test(input[tokenStart - 1])) {
    tokenStart--;
  }
  const tokenPrefix = input.slice(tokenStart, matchIndex);
  return FORBIDDEN_SCHEME_INLINE_RE.test(tokenPrefix);
}

export function detectShareLink(rawInput: string): DetectedLink | null {
  if (!rawInput || typeof rawInput !== 'string') return null;
  const trimmed = rawInput.trim();
  if (!trimmed || FORBIDDEN_SCHEME_START_RE.test(trimmed)) return null;

  const match = URL_EXTRACT_RE.exec(trimmed);
  if (!match) return null;

  if (isEmbeddedInForbiddenScheme(trimmed, match.index)) {
    return null;
  }

  const url = trimTrailingPunctuation(match[0]);
  if (!isHttpUrl(url)) return null;

  const pan =
    getPanByUrl(url) ??
    PANS.find((candidate) => candidate.shareUrlPatterns.some((re) => re.test(url)));

  if (pan) {
    const tail = trimmed.slice(match.index + match[0].length);
    const nextUrl = tail.search(URL_EXTRACT_RE);
    const restText = `${trimmed.slice(0, match.index)} ${nextUrl < 0 ? tail : tail.slice(0, nextUrl)}`;
    const extractCode = extractCodeFromUrl(url) ?? extractCodeFromText(restText);
    return extractCode
      ? { kind: 'pan', panId: pan.id, url, extractCode }
      : { kind: 'pan', panId: pan.id, url };
  }

  return { kind: 'direct', url };
}
