import { getPanByUrl, getPanMeta, isHttpUrl, PANS } from '../shared/pans';
import type { PanId, PanMeta, ResourceLedgerItem } from '../shared/types';

export const MAX_CUSTOM_SITES = 12;
const MAX_CUSTOM_SITE_NAME_LENGTH = 40;
const MAX_CUSTOM_SITE_URL_LENGTH = 2048;
const HAS_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

const ALL_PAN_IDS: readonly PanId[] = PANS.map((pan) => pan.id);
const VALID_PAN_IDS = new Set<PanId>(ALL_PAN_IDS);
const PAN_META_MAP = new Map<PanId, PanMeta>(PANS.map((pan) => [pan.id, pan]));

export function getDefaultPanOrder(): PanId[] {
  return [...ALL_PAN_IDS];
}

function isValidPanId(value: unknown): value is PanId {
  return typeof value === 'string' && VALID_PAN_IDS.has(value as PanId);
}

export function normalizePanOrder(panOrder?: readonly PanId[]): PanId[] {
  const seen = new Set<PanId>();
  const normalized: PanId[] = [];

  if (Array.isArray(panOrder)) {
    for (const id of panOrder) {
      if (isValidPanId(id) && !seen.has(id)) {
        seen.add(id);
        normalized.push(id);
      }
    }
  }

  for (const id of ALL_PAN_IDS) {
    if (!seen.has(id)) {
      seen.add(id);
      normalized.push(id);
    }
  }

  return normalized;
}

export function normalizeHiddenPans(hiddenPans?: readonly PanId[]): PanId[] {
  if (!Array.isArray(hiddenPans)) return [];
  const seen = new Set<PanId>();
  const normalized: PanId[] = [];

  for (const id of hiddenPans) {
    if (isValidPanId(id) && !seen.has(id)) {
      seen.add(id);
      normalized.push(id);
    }
  }

  return normalized;
}

export function partitionPans(
  panOrder?: PanId[],
  hiddenPans?: PanId[]
): { visiblePans: PanMeta[]; hiddenPans: PanMeta[] } {
  const orderedIds = normalizePanOrder(panOrder);
  const hiddenSet = new Set<PanId>(normalizeHiddenPans(hiddenPans));

  const visible: PanMeta[] = [];
  const hidden: PanMeta[] = [];

  for (const id of orderedIds) {
    const meta = PAN_META_MAP.get(id);
    if (!meta) continue;
    if (hiddenSet.has(id)) {
      hidden.push(meta);
    } else {
      visible.push(meta);
    }
  }

  return { visiblePans: visible, hiddenPans: hidden };
}

export function movePanInOrder(
  panOrder: PanId[],
  panId: PanId,
  direction: 'up' | 'down'
): PanId[] {
  const next = normalizePanOrder(panOrder);
  const idx = next.indexOf(panId);
  if (idx === -1) return next;

  const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (targetIdx < 0 || targetIdx >= next.length) {
    return next;
  }

  const temp = next[idx];
  next[idx] = next[targetIdx];
  next[targetIdx] = temp;
  return next;
}

export function togglePanHidden(hiddenPans: PanId[], panId: PanId): PanId[] {
  const normalized = normalizeHiddenPans(hiddenPans);
  if (!isValidPanId(panId)) return normalized;

  if (normalized.includes(panId)) {
    return normalized.filter((id) => id !== panId);
  }
  return [...normalized, panId];
}

export interface LedgerFilterOptions {
  tab: 'all' | 'pinned';
  panId: PanId | 'all';
  query: string;
}

export function filterLedgerItems(
  items: ResourceLedgerItem[],
  opts: LedgerFilterOptions
): ResourceLedgerItem[] {
  const q = opts.query.trim().toLowerCase();

  const filtered = items.filter((item) => {
    if (opts.tab === 'pinned' && !item.pinned) {
      return false;
    }
    if (opts.panId !== 'all' && item.panId !== opts.panId) {
      return false;
    }
    if (!q) {
      return true;
    }

    const panMeta = item.panId ? PAN_META_MAP.get(item.panId) : undefined;
    const haystacks: string[] = [
      item.title || '',
      item.url || '',
      item.extractCode || '',
      panMeta?.name || '',
      panMeta?.shortName || '',
      ...(Array.isArray(item.tags) ? item.tags : [])
    ];

    return haystacks.some((field) => field.toLowerCase().includes(q));
  });

  return filtered.sort((a, b) => {
    if (a.pinned !== b.pinned) {
      return a.pinned ? -1 : 1;
    }
    if (b.updatedAt !== a.updatedAt) {
      return b.updatedAt - a.updatedAt;
    }
    return b.createdAt - a.createdAt;
  });
}

export function normalizeHexColor(raw?: string, fallback = '#475569'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed;
  }
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return fallback;
}

export type CustomSiteValidationResult =
  | { ok: true; name: string; url: string }
  | { ok: false; error: string };

export function validateCustomSiteDraft(
  rawName: string,
  rawUrl: string
): CustomSiteValidationResult {
  const url = rawUrl.trim();
  if (!url) {
    return { ok: false, error: '请输入站点地址（http:// 或 https://）' };
  }
  if (url.length > MAX_CUSTOM_SITE_URL_LENGTH || HAS_CONTROL_CHARS_RE.test(url)) {
    return { ok: false, error: '站点地址长度超限或包含非法字符' };
  }
  if (!isHttpUrl(url)) {
    return { ok: false, error: '仅支持 http:// 或 https:// 协议的站点地址' };
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: '站点地址格式无效' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: '站点地址不允许包含内嵌用户名或密码' };
  }

  const sanitizedName = rawName.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, MAX_CUSTOM_SITE_NAME_LENGTH);
  const name = sanitizedName || parsed.hostname.slice(0, MAX_CUSTOM_SITE_NAME_LENGTH);

  return { ok: true, name, url };
}

export type LedgerPrimaryAction =
  | { kind: 'download'; label: '下载' }
  | { kind: 'open-share'; label: '打开原链'; panId: PanId }
  | { kind: 'open-file'; label: '打开文件'; localPath: string }
  | { kind: 'open-pan'; label: '打开网盘'; panId: PanId };

export function resolveLedgerPrimaryAction(item: ResourceLedgerItem): LedgerPrimaryAction {
  if (!item.panId) {
    return { kind: 'download', label: '下载' };
  }
  const isNavigablePanUrl =
    getPanByUrl(item.url)?.id === item.panId ||
    getPanMeta(item.panId).shareUrlPatterns.some((re) => re.test(item.url));
  if (isNavigablePanUrl) {
    return { kind: 'open-share', label: '打开原链', panId: item.panId };
  }
  if (item.localPath) {
    return { kind: 'open-file', label: '打开文件', localPath: item.localPath };
  }
  return { kind: 'open-pan', label: '打开网盘', panId: item.panId };
}
