import { memo, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  HardDrive,
  LayoutGrid,
  Link2,
  Monitor,
  Moon,
  Plus,
  Settings,
  Sun
} from 'lucide-react';
import { formatSpeed } from '../../shared/format';
import { PANS } from '../../shared/pans';
import type {
  AppConfig,
  DriverMode,
  DriverSummary,
  PanId,
  PanViewState,
  ThemeMode,
  WebDavMountPublic
} from '../../shared/types';
import { partitionPans, normalizeHexColor } from '../hubHelpers';
import type { ViewMode } from '../store/useAppStore';

const FALLBACK_NATIVE_PANS: ReadonlySet<PanId> = new Set<PanId>(['baidu', 'quark', 'lanzou']);

export interface SidebarProps {
  viewMode: ViewMode;
  activePanId: PanId;
  panStates: Record<PanId, PanViewState>;
  config: AppConfig | null;
  totalSpeedBps: number;
  activeCount: number;
  totalTaskCount: number;
  pulseTick: number;
  theme: ThemeMode;
  drivers?: DriverSummary[];
  panDisplayModes?: Partial<Record<PanId, DriverMode>>;
  webdavMounts?: WebDavMountPublic[];
  activeWebDavMountId?: string | null;
  onSelectPan: (panId: PanId) => void;
  onSelectWebDavMount?: (mountId: string) => void;
  onAddWebDavMount?: () => void;
  onOpenHub: () => void;
  onOpenCommandPalette: () => void;
  onOpenDownloads: () => void;
  onOpenSettings: () => void;
  onOpenExternal: (url: string) => void;
  onCycleTheme: () => void;
}

const ITEM_PITCH_PX = 38; // 36px height + 2px flex gap
export const Sidebar = memo(function Sidebar({
  viewMode,
  activePanId,
  panStates,
  config,
  totalSpeedBps,
  activeCount,
  totalTaskCount,
  pulseTick,
  theme,
  drivers,
  panDisplayModes,
  webdavMounts = [],
  activeWebDavMountId = null,
  onSelectPan,
  onSelectWebDavMount,
  onAddWebDavMount,
  onOpenHub,
  onOpenCommandPalette,
  onOpenDownloads,
  onOpenSettings,
  onOpenExternal,
  onCycleTheme
}: SidebarProps) {
  const [pulsing, setPulsing] = useState(false);
  const [moreExpanded, setMoreExpanded] = useState(false);

  useEffect(() => {
    if (pulseTick <= 0) return;
    setPulsing(true);
    const timer = window.setTimeout(() => setPulsing(false), 580);
    return () => window.clearTimeout(timer);
  }, [pulseTick]);

  const { visiblePans, hiddenPans } = useMemo(
    () => partitionPans(config?.panOrder, config?.hiddenPans),
    [config?.panOrder, config?.hiddenPans]
  );

  const customSites = config?.customSites ?? [];

  const nativePanSet = useMemo(() => {
    if (drivers && drivers.length > 0) {
      const set = new Set<PanId>();
      for (const driver of drivers) {
        if (driver.panId && driver.mode === 'native') {
          set.add(driver.panId);
        }
      }
      return set;
    }
    return FALLBACK_NATIVE_PANS;
  }, [drivers]);

  const activeVisibleIndex = useMemo(
    () => visiblePans.findIndex((p) => p.id === activePanId),
    [visiblePans, activePanId]
  );

  const isActivePanHidden = useMemo(
    () => viewMode === 'pan' && hiddenPans.some((p) => p.id === activePanId),
    [viewMode, hiddenPans, activePanId]
  );

  useEffect(() => {
    if (isActivePanHidden) {
      setMoreExpanded(true);
    }
  }, [isActivePanHidden]);

  const loggedInCount = useMemo(
    () => PANS.reduce((acc, pan) => acc + (panStates[pan.id]?.loggedIn ? 1 : 0), 0),
    [panStates]
  );

  const themeMeta =
    theme === 'dark'
      ? { icon: Moon, label: '深色', title: '跟随系统主题' }
      : theme === 'system'
        ? { icon: Monitor, label: '自动', title: '切换至浅色主题' }
        : { icon: Sun, label: '浅色', title: '切换至深色主题' };

  const ThemeIcon = themeMeta.icon;
  const isEngineBusy = activeCount > 0 || totalSpeedBps > 0;
  const sliderHidden = viewMode !== 'pan' || activeVisibleIndex === -1;
  const sliderIndex = activeVisibleIndex >= 0 ? activeVisibleIndex : 0;

  return (
    <aside className="sidebar">
      <div className="brand-row">
        <div className="logo-sq" aria-hidden="true">
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M7.2 18.2H6.5A4.3 4.3 0 0 1 5.9 9.65a5.6 5.6 0 0 1 10.95-1.15A3.9 3.9 0 0 1 17.6 18.2h-1.2"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M12.9 10.8L9.8 15.2h2.9l-.9 4.2 3.4-4.7h-2.9l.6-3.9Z"
              fill="currentColor"
            />
          </svg>
        </div>
        <div className="brand-meta">
          <div className="brand-name">LinkSwift</div>
          <div className="brand-sub">聚合工作台</div>
        </div>
      </div>

      <button
        type="button"
        className="quick-paste"
        onClick={onOpenCommandPalette}
        title="粘贴网盘分享口令或直链 (Ctrl+K)"
      >
        <Link2 size={13} strokeWidth={2.1} />
        <span className="quick-paste-text">粘贴链接</span>
        <kbd className="kbd">Ctrl K</kbd>
      </button>

      <div className="sidebar-primary-nav">
        <button
          type="button"
          className={`engine-pill${viewMode === 'hub' ? ' active-card' : ''}`}
          onClick={onOpenHub}
          aria-label="打开聚合台"
          title="打开聚合台"
        >
          <LayoutGrid size={16} strokeWidth={2.1} />
          <span>聚合台</span>
        </button>

        <button
          type="button"
          className={`engine-pill${viewMode === 'downloads' ? ' active-card' : ''}${pulsing ? ' pulse' : ''}`}
          data-busy={isEngineBusy ? 'true' : 'false'}
          onClick={onOpenDownloads}
          aria-label="打开下载中心"
          title="打开下载中心"
        >
          <Download size={16} strokeWidth={2.1} />
          <span>下载中心</span>
          <strong>
            {viewMode !== 'downloads' && isEngineBusy
              ? formatSpeed(totalSpeedBps)
              : totalTaskCount}
          </strong>
        </button>
      </div>

      <div className="sec-cap">
        <span>网盘工作区</span>
        <span className="sec-cap-right">
          <span>
            {loggedInCount}/{PANS.length}
          </span>
          <button
            type="button"
            className="sec-cap-action"
            onClick={onOpenSettings}
            title="自定义网盘排序与显隐"
          >
            管理
          </button>
        </span>
      </div>

      <div className="sidebar-scroll">
        <div className="drive-nav-wrap">
          <div
            className={`nav-slider${sliderHidden ? ' dim' : ''}`}
            style={{ transform: `translateY(${sliderIndex * ITEM_PITCH_PX}px)` }}
            aria-hidden="true"
          />
          <nav className="drive-nav" aria-label="常用网盘导航">
            {visiblePans.map((pan) => {
              const isActive = viewMode === 'pan' && activePanId === pan.id;
              const loggedIn = Boolean(panStates[pan.id]?.loggedIn);
              const isNativeCapable = nativePanSet.has(pan.id);
              const isNativeActive = isNativeCapable && (panDisplayModes?.[pan.id] ?? 'native') === 'native';
              return (
                <button
                  key={pan.id}
                  type="button"
                  aria-label={pan.name}
                  className={`d-item${isActive ? ' active' : ''}`}
                  onClick={() => onSelectPan(pan.id)}
                  title={`${pan.name}${isNativeCapable ? (isNativeActive ? ' · 原生文件台' : ' · 网页兼容模式') : ''}${loggedIn ? ' · 检测到登录标记' : ''}`}
                >
                  <span
                    className="d-badge"
                    style={{
                      backgroundColor: `${pan.accentColor}1c`,
                      color: pan.accentColor
                    }}
                  >
                    <b>{pan.shortName.slice(0, 1)}</b>
                  </span>
                  <span className="d-name">{pan.name}</span>
                  {isNativeCapable && (
                    <span className={`d-native-tag${isNativeActive ? '' : ' compat'}`}>
                      {isNativeActive ? '原生' : '兼容'}
                    </span>
                  )}
                  <span
                    className={`d-live${loggedIn ? '' : ' idle'}`}
                    title={loggedIn ? '检测到登录标记' : '登录待确认'}
                  />
                </button>
              );
            })}
          </nav>
        </div>

        {hiddenPans.length > 0 && (
          <div className="sidebar-more">
            <button
              type="button"
              className="sidebar-more-toggle"
              aria-expanded={moreExpanded}
              onClick={() => setMoreExpanded((v) => !v)}
              title={`展开其余 ${hiddenPans.length} 个网盘`}
            >
              {moreExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>更多网盘 ({hiddenPans.length})</span>
            </button>
            {moreExpanded && (
              <div className="sidebar-more-list">
                {hiddenPans.map((pan) => {
                  const isActive = viewMode === 'pan' && activePanId === pan.id;
                  const loggedIn = Boolean(panStates[pan.id]?.loggedIn);
                  return (
                    <button
                      key={pan.id}
                      type="button"
                      aria-label={pan.name}
                      className={`d-item compact${isActive ? ' active' : ''}`}
                      onClick={() => onSelectPan(pan.id)}
                      title={`${pan.name}${loggedIn ? ' · 检测到登录标记' : ''}`}
                    >
                      <span
                        className="d-badge"
                        style={{
                          backgroundColor: `${pan.accentColor}1c`,
                          color: pan.accentColor
                        }}
                      >
                        <b>{pan.shortName.slice(0, 1)}</b>
                      </span>
                      <span className="d-name">{pan.name}</span>
                      <span
                        className={`d-live${loggedIn ? '' : ' idle'}`}
                        title={loggedIn ? '检测到登录标记' : '登录待确认'}
                      />
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {(webdavMounts.length > 0 || onAddWebDavMount) && (
          <div className="sidebar-webdav">
            <div className="sec-cap compact">
              <span>WebDAV / AList</span>
              {onAddWebDavMount && (
                <button
                  type="button"
                  className="sec-cap-action"
                  onClick={onAddWebDavMount}
                  title="添加 WebDAV / OpenList / NAS 原生挂载"
                >
                  + 添加
                </button>
              )}
            </div>
            {webdavMounts.map((mount) => {
              const isActive = viewMode === 'webdav' && activeWebDavMountId === mount.id;
              const accent = normalizeHexColor(mount.accentColor, '#0f766e');
              return (
                <button
                  key={mount.id}
                  type="button"
                  className={`d-item compact${isActive ? ' active is-webdav-active' : ''}`}
                  onClick={() => onSelectWebDavMount?.(mount.id)}
                  title={`打开 WebDAV 挂载：${mount.name} (${mount.baseUrl})`}
                >
                  <span
                    className="d-badge"
                    style={{
                      backgroundColor: `${accent}1c`,
                      color: accent
                    }}
                  >
                    <HardDrive size={11} strokeWidth={2.2} />
                  </span>
                  <span className="d-name">{mount.name}</span>
                  <span className="d-native-tag">原生</span>
                </button>
              );
            })}
            {webdavMounts.length === 0 && onAddWebDavMount && (
              <button
                type="button"
                className="sidebar-webdav-add"
                onClick={onAddWebDavMount}
              >
                <Plus size={12.5} strokeWidth={2.2} />
                <span>添加挂载</span>
              </button>
            )}
          </div>
        )}

        {customSites.length > 0 && (
          <div className="sidebar-custom-sites">
            <div className="sec-cap compact">
              <span>自定义站点</span>
            </div>
            {customSites.map((site) => {
              const accent = normalizeHexColor(site.accentColor);
              return (
                <button
                  key={site.id}
                  type="button"
                  className="d-item compact"
                  onClick={() => onOpenExternal(site.url)}
                  title={`在外部浏览器打开：${site.url}`}
                >
                  <span
                    className="d-badge"
                    style={{
                      backgroundColor: `${accent}1c`,
                      color: accent
                    }}
                  >
                    <b>{site.name.slice(0, 1).toUpperCase()}</b>
                  </span>
                  <span className="d-name">{site.name}</span>
                  <ExternalLink size={11} className="d-ext" aria-hidden="true" />
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="side-bottom">
        <div className="side-utils">
          <button
            type="button"
            className={`util-btn${viewMode === 'settings' ? ' active' : ''}`}
            onClick={onOpenSettings}
            title="应用设置"
          >
            <Settings size={13} strokeWidth={2} />
            <span>设置</span>
          </button>
          <button
            type="button"
            className="util-btn"
            onClick={onCycleTheme}
            title={themeMeta.title}
          >
            <ThemeIcon size={13} strokeWidth={2} />
            <span>{themeMeta.label}</span>
          </button>
        </div>
      </div>
    </aside>
  );
});
