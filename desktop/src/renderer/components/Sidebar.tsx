import { useEffect, useMemo, useState } from 'react';
import { Link2, Monitor, Moon, Settings, Sun } from 'lucide-react';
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
  speedHistory: number[];
  pulseTick: number;
  theme: ThemeMode;
  onSelectPan: (panId: PanId) => void;
  onOpenCommandPalette: () => void;
  onOpenDownloads: () => void;
  onOpenSettings: () => void;
  onCycleTheme: () => void;
}

const ITEM_PITCH_PX = 38; // 36px height + 2px flex gap
const SPARK_WIDTH = 180;
const SPARK_HEIGHT = 22;

function buildSparklinePaths(samples: number[]): {
  linePath: string;
  areaPath: string;
  hasSignal: boolean;
} {
  const count = Math.max(2, samples.length);
  const maxVal = Math.max(...samples, 0);
  const hasSignal = maxVal > 0;
  const ceiling = hasSignal ? maxVal * 1.12 : 1;
  const stepX = SPARK_WIDTH / (count - 1);

  const points = samples.map((val, idx) => {
    const x = +(idx * stepX).toFixed(2);
    const ratio = hasSignal ? Math.min(1, Math.max(0, val / ceiling)) : 0;
    const y = +(SPARK_HEIGHT - 2.5 - ratio * (SPARK_HEIGHT - 5.5)).toFixed(2);
    return { x, y };
  });

  const linePath = points
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x} ${pt.y}`)
    .join(' ');
  const last = points[points.length - 1];
  const areaPath = `${linePath} L${last.x} ${SPARK_HEIGHT} L0 ${SPARK_HEIGHT} Z`;

  return { linePath, areaPath, hasSignal };
}

export function Sidebar({
  viewMode,
  activePanId,
  panStates,
  totalSpeedBps,
  activeCount,
  totalTaskCount,
  speedHistory,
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

  const spark = useMemo(() => buildSparklinePaths(speedHistory), [speedHistory]);

  const themeMeta =
    theme === 'dark'
      ? { icon: Moon, label: '暗黑', title: '当前：曜石暗黑（点击切换跟随系统）' }
      : theme === 'system'
        ? { icon: Monitor, label: '自动', title: '当前：跟随系统（点击切换 2A 温润白瓷）' }
        : { icon: Sun, label: '白瓷', title: '当前：2A 温润白瓷（点击切换曜石暗黑）' };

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
          <div className="brand-sub">Desktop</div>
        </div>
      </div>

      <button
        type="button"
        className="quick-paste"
        onClick={onOpenCommandPalette}
        title="粘贴网盘分享口令或直链 (Ctrl+K)"
      >
        <Link2 size={13} strokeWidth={2.1} />
        <span className="quick-paste-text">粘贴分享或直链…</span>
        <kbd className="kbd">Ctrl K</kbd>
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
                className={`d-item${isActive ? ' active' : ''}`}
                onClick={() => onSelectPan(pan.id)}
                title={`${pan.name}${loggedIn ? ' · 已登录' : ''}`}
              >
                <span
                  className="d-badge"
                  style={{
                    backgroundColor: `${pan.accentColor}1c`
                  }}
                >
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: '50%',
                      backgroundColor: pan.accentColor,
                      boxShadow: `0 0 0 2px ${pan.accentColor}26`
                    }}
                  />
                </span>
                <span className="d-name">{pan.name}</span>
                <span
                  className={`d-live${loggedIn ? '' : ' idle'}`}
                  title={loggedIn ? '已登录' : '未登录'}
                />
              </button>
            );
          })}
        </nav>
      </div>

      <div className="side-bottom">
        <button
          type="button"
          className={`engine-pill${viewMode === 'downloads' ? ' active-card' : ''}${pulsing ? ' pulse' : ''}`}
          onClick={onOpenDownloads}
          title="打开下载中心"
        >
          <div className="eng-top">
            <span className={`eng-dot${isEngineBusy ? ' is-active' : ''}`}>
              <i />
              高速引擎
            </span>
            <span className={`eng-count-pill${activeCount > 0 ? '' : ' idle'}`}>
              {activeCount > 0 ? `${activeCount} 活跃` : '待命'}
            </span>
          </div>

          <div className="eng-num">
            {isEngineBusy ? (
              <>
                <strong>{formatSpeed(totalSpeedBps)}</strong>
                <span>下载中心 →</span>
              </>
            ) : (
              <>
                <strong className="idle-text">下载中心</strong>
                <span>{totalTaskCount > 0 ? `${totalTaskCount} 条任务` : '0 活跃'}</span>
              </>
            )}
          </div>

          <svg
            className="eng-spark"
            viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id="linkswift-spark-fill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--spark-fill-top)" />
                <stop offset="100%" stopColor="var(--spark-fill-bottom)" />
              </linearGradient>
            </defs>
            {spark.hasSignal && <path d={spark.areaPath} fill="url(#linkswift-spark-fill)" />}
            <path
              d={spark.linePath}
              fill="none"
              stroke="var(--spark-stroke)"
              strokeWidth={spark.hasSignal ? 1.6 : 1.1}
              strokeOpacity={spark.hasSignal ? 0.95 : 0.28}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>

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
