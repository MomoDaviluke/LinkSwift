import { getPanMeta, PANS } from '../shared/pans';
import type { AppConfig, ClipboardLinkEvent, PanId } from '../shared/types';

export interface StartupViewResolution {
  viewMode: 'hub' | 'downloads' | 'pan';
  initialPanId: PanId;
}

export interface ClipboardEventDescription {
  badge: string;
  title: string;
  subtitle: string;
  primaryLabel: string;
  actionKind: 'direct' | 'lanzou' | 'pan-share';
  accentColor: string;
}

const DIRECT_ACCENT_COLOR = '#16a34a';

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function truncateText(value: string, maxLen: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen - 1)}…`;
}

function inferDirectTitle(rawUrl: string): { title: string; subtitle: string } {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments.length > 0 ? safeDecodeSegment(segments[segments.length - 1]) : '';
    const hostname = parsed.hostname;
    if (last) {
      return {
        title: truncateText(last, 46),
        subtitle: hostname
      };
    }
    return {
      title: truncateText(hostname, 46),
      subtitle: 'HTTP(S) 直链'
    };
  } catch {
    return {
      title: truncateText(rawUrl, 46),
      subtitle: 'HTTP(S) 直链'
    };
  }
}

function compactShareUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname === '/' ? '' : parsed.pathname;
    return truncateText(`${parsed.hostname}${path}`, 46);
  } catch {
    return truncateText(rawUrl, 46);
  }
}

export function resolveStartupViewMode(
  config: Pick<AppConfig, 'startupView' | 'panOrder' | 'hiddenPans'>
): StartupViewResolution {
  const hiddenSet = new Set<PanId>(Array.isArray(config.hiddenPans) ? config.hiddenPans : []);
  const order =
    Array.isArray(config.panOrder) && config.panOrder.length > 0
      ? config.panOrder
      : PANS.map((pan) => pan.id);

  const firstVisiblePan =
    order.find((panId) => !hiddenSet.has(panId)) ?? order[0] ?? 'baidu';

  if (config.startupView === 'downloads') {
    return { viewMode: 'downloads', initialPanId: firstVisiblePan };
  }
  if (config.startupView === 'last-pan') {
    return { viewMode: 'pan', initialPanId: firstVisiblePan };
  }
  return { viewMode: 'hub', initialPanId: firstVisiblePan };
}

export function describeClipboardEvent(event: ClipboardLinkEvent): ClipboardEventDescription {
  const { detected } = event;

  if (detected.kind === 'direct') {
    const { title, subtitle } = inferDirectTitle(detected.url);
    return {
      badge: '直链',
      title,
      subtitle,
      primaryLabel: '直接下载',
      actionKind: 'direct',
      accentColor: DIRECT_ACCENT_COLOR
    };
  }

  const meta = getPanMeta(detected.panId);
  const title = compactShareUrl(detected.url);

  if (detected.panId === 'lanzou') {
    return {
      badge: '蓝奏云',
      title,
      subtitle: detected.extractCode
        ? `提取码 ${detected.extractCode} · 自动尝试解析直链`
        : '蓝奏云分享链接 · 自动尝试解析直链',
      primaryLabel: '蓝奏秒下',
      actionKind: 'lanzou',
      accentColor: meta.accentColor
    };
  }

  return {
    badge: meta.shortName,
    title,
    subtitle: detected.extractCode
      ? `提取码 ${detected.extractCode} · 打开后自动尝试填入`
      : `${meta.name}分享链接`,
    primaryLabel: detected.extractCode ? '打开并填码' : '一键打开',
    actionKind: 'pan-share',
    accentColor: meta.accentColor
  };
}
