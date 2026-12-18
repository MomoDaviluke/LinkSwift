import { useEffect, useMemo, useState } from 'react';
import { Download, Link2, Monitor, Moon, Settings, Sun } from 'lucide-react';
import { formatSpeed } from '../../shared/format';
import { PANS } from '../../shared/pans';
import type { PanId, PanViewState, ThemeMode } from '../../shared/types';
import type { ViewMode } from '../store/useAppStore';

export interface SidebarProps {
  viewMode: ViewMode;
  activePanId: PanId;
  panStates: Record<PanId, PanViewState>;
  totalSpeedBps: number;
  activeCount: number;
  totalTaskCount: number;
  pulseTick: number;
  theme: ThemeMode;
  onSelectPan: (panId: PanId) => void;
  onOpenCommandPalette: () => void;
  onOpenDownloads: () => void;
  onOpenSettings: () => void;
  onCycleTheme: () => void;
}

const ITEM_PITCH_PX = 38; // 36px height + 2px flex gap
export function Sidebar({
  viewMode,
  activePanId,
  panStates,
  totalSpeedBps,
  activeCount,
  totalTaskCount,
  pulseTick,
  theme,
  onSelectPan,
  onOpenCommandPalette,
  onOpenDownloads,
  onOpenSettings,
  onCycleTheme
}: SidebarProps) {
  const [pulsing, setPulsing] = useState(false);

  useEffect(() => {
    if (pulseTick <= 0) return;
    setPulsing(true);
    const timer = window.setTimeout(() => setPulsing(false), 580);
    return () => window.clearTimeout(timer);
  }, [pulseTick]);

  const activeIndex = useMemo(() => {
    const idx = PANS.findIndex((p) => p.id === activePanId);
    return idx >= 0 ? idx : 0;
  }, [activePanId]);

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
          <div className="brand-sub">下载管理器</div>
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

        <button
          type="button"
          className={`engine-pill${viewMode === 'downloads' ? ' active-card' : ''}${pulsing ? ' pulse' : ''}`}
          onClick={onOpenDownloads}
          aria-label="打开下载中心"
          title="打开下载中心"
        >
          <Download size={17}/>
          <span>下载中心</span>
          <strong>{viewMode !== 'downloads' && isEngineBusy ? formatSpeed(totalSpeedBps) : totalTaskCount}</strong>
        </button>

      <div className="sec-cap">
        <span>网盘工作区</span>
        <span>
          {loggedInCount}/{PANS.length}
        </span>
      </div>

      <div className="drive-nav-wrap">
        <div
          className={`nav-slider${viewMode !== 'pan' ? ' dim' : ''}`}
          style={{ transform: `translateY(${activeIndex * ITEM_PITCH_PX}px)` }}
          aria-hidden="true"
        />
        <nav className="drive-nav" aria-label="9 大网盘导航">
          {PANS.map((pan) => {
            const isActive = viewMode === 'pan' && activePanId === pan.id;
            const loggedIn = Boolean(panStates[pan.id]?.loggedIn);
            return (
              <button
                key={pan.id}
                type="button"
                aria-label={pan.name}
                className={`d-item${isActive ? ' active' : ''}`}
                onClick={() => onSelectPan(pan.id)}
                title={`${pan.name}${loggedIn ? ' · 检测到登录标记' : ''}`}
              >
                <span
                  className="d-badge"
                  style={{
                    backgroundColor: `${pan.accentColor}1c`
                  }}
                >
                  <b style={{ color: pan.accentColor }}>{pan.shortName.slice(0, 1)}</b>
                </span>
                <span className="d-name">{pan.name}</span>
                <span
                  className={`d-live${loggedIn ? '' : ' idle'}`}
                  title={loggedIn ? '检测到登录标记' : '登录待确认'}
                />
              </button>
            );
          })}
        </nav>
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
}
