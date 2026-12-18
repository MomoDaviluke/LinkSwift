import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Eraser,
  Globe,
  Minus,
  RotateCw,
  Sparkles,
  Square,
  X
} from 'lucide-react';
import type {
  PanMeta,
  PanNavAction,
  PanViewState,
  ToastMessage,
  WindowControlAction
} from '../../shared/types';
import type { ViewMode } from '../store/useAppStore';
import { Toast } from './Toast';

export interface TopBarProps {
  viewMode: ViewMode;
  panMeta: PanMeta;
  panState: PanViewState;
  activeDownloadCount: number;
  totalDownloadCount: number;
  scriptMenuOpen: boolean;
  toast: ToastMessage | null;
  onPanAction: (action: PanNavAction) => void;
  onToggleScriptMenu: () => void;
  onReturnToPan: () => void;
  onCopyUrl: (url: string) => void;
  onToastAction: (route: 'downloads' | 'settings') => void;
  onDismissToast: () => void;
  onWindowControl: (action: WindowControlAction) => void;
}

function formatCompactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname === '/' ? '' : parsed.pathname;
    const compact = `${parsed.hostname}${path}`;
    return compact.length > 42 ? `${compact.slice(0, 41)}…` : compact;
  } catch {
    return rawUrl;
  }
}

export function TopBar({
  viewMode,
  panMeta,
  panState,
  activeDownloadCount,
  totalDownloadCount,
  scriptMenuOpen,
  toast,
  onPanAction,
  onToggleScriptMenu,
  onReturnToPan,
  onCopyUrl,
  onToastAction,
  onDismissToast,
  onWindowControl
}: TopBarProps) {
  const [reloadSpin, setReloadSpin] = useState(false);
  const reloadTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (reloadTimerRef.current !== null) {
        window.clearTimeout(reloadTimerRef.current);
        reloadTimerRef.current = null;
      }
    };
  }, []);

  const currentUrl = panState.url || panMeta.homeUrl;

  const handleReload = () => {
    if (reloadTimerRef.current !== null) {
      window.clearTimeout(reloadTimerRef.current);
    }
    setReloadSpin(true);
    if (scriptMenuOpen) onToggleScriptMenu();
    onPanAction('reload');
    reloadTimerRef.current = window.setTimeout(() => {
      setReloadSpin(false);
      reloadTimerRef.current = null;
    }, 580);
  };

  const handlePanActionClick = (action: PanNavAction) => {
    if (scriptMenuOpen) onToggleScriptMenu();
    onPanAction(action);
  };

  return (
    <header className="topbar">
      <div className="topbar-left">
        {viewMode === 'pan' ? (
          <>
            <span className="topbar-title">{panMeta.name}</span>

            <span title="仅反映网页的登录标记，下载权限以网盘响应为准" className={`status-chip ${panState.loggedIn ? 'ok' : 'muted'}`}>
              {panState.loggedIn ? '检测到登录标记' : '登录待确认'}
            </span>

            <span className={`status-chip ${panState.scriptReady ? 'ok' : 'muted'}`}>
              {panState.scriptReady ? '脚本就绪' : '等待脚本'}
            </span>

            <span className="topbar-sep" aria-hidden="true" />

            <div className="nav-btn-group no-drag">
              <button
                type="button"
                className="icon-btn"
                onClick={() => handlePanActionClick('back')}
                disabled={!panState.canGoBack}
                title="后退"
                aria-label="后退"
              >
                <ArrowLeft size={14} strokeWidth={2} />
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={() => handlePanActionClick('forward')}
                disabled={!panState.canGoForward}
                title="前进"
                aria-label="前进"
              >
                <ArrowRight size={14} strokeWidth={2} />
              </button>
              <button
                type="button"
                className={`icon-btn${reloadSpin || panState.isLoading ? ' spin' : ''}`}
                onClick={handleReload}
                title="刷新页面"
                aria-label="刷新页面"
              >
                <RotateCw size={13.5} strokeWidth={2} />
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={() => handlePanActionClick('clear-cache')}
                title="清除当前网盘缓存并刷新"
                aria-label="清除当前网盘缓存"
              >
                <Eraser size={13.5} strokeWidth={2} />
              </button>
            </div>

            <button
              type="button"
              className="url-pill no-drag"
              onClick={() => onCopyUrl(currentUrl)}
              title={`点击复制当前地址：${currentUrl}`}
            >
              <Globe size={12} strokeWidth={2} />
              <span>{formatCompactUrl(currentUrl)}</span>
            </button>
          </>
        ) : viewMode === 'downloads' ? (
          <>
            <span className="topbar-title">下载中心</span>
            <span className={`status-chip ${activeDownloadCount > 0 ? 'accent' : 'muted'}`}>
              {activeDownloadCount > 0
                ? `${activeDownloadCount} 项进行中`
                : `共 ${totalDownloadCount} 项任务`}
            </span>
            <span className="topbar-sep" aria-hidden="true" />
            <button type="button" className="btn-soft" onClick={onReturnToPan}>
              <ArrowLeft size={13} strokeWidth={2.1} />
              <span>打开{panMeta.shortName}</span>
            </button>
          </>
        ) : (
          <>
            <span className="topbar-title">偏好设置</span>
            <span className="status-chip muted">外观 · 引擎 · 外部下载器</span>
            <span className="topbar-sep" aria-hidden="true" />
            <button type="button" className="btn-soft" onClick={onReturnToPan}>
              <ArrowLeft size={13} strokeWidth={2.1} />
              <span>打开{panMeta.shortName}</span>
            </button>
          </>
        )}
      </div>

      <div className="topbar-right">
        <div className="topbar-toast-slot">
          <Toast toast={toast} onAction={onToastAction} onDismiss={onDismissToast} />
        </div>

        {viewMode === 'pan' && (
          <button
            type="button"
            className={`btn-soft${scriptMenuOpen ? ' active' : ''}`}
            data-script-menu-trigger="true"
            onClick={onToggleScriptMenu}
            title="打开 LinkSwift 脚本菜单"
          >
            <Sparkles size={13} strokeWidth={2.1} />
            <span>脚本菜单</span>
            {panState.menuCommands.length > 0 && (
              <span className="badge-count">{panState.menuCommands.length}</span>
            )}
            <ChevronDown size={12} strokeWidth={2.2} />
          </button>
        )}

        <div className="win-ctrls no-drag">
          <button
            type="button"
            className="wc"
            onClick={() => onWindowControl('minimize')}
            title="最小化"
            aria-label="最小化"
          >
            <Minus size={14} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="wc"
            onClick={() => onWindowControl('maximize')}
            title="最大化 / 还原"
            aria-label="最大化或还原"
          >
            <Square size={11.5} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="wc close"
            onClick={() => onWindowControl('close')}
            title="关闭"
            aria-label="关闭窗口"
          >
            <X size={14} strokeWidth={2.1} />
          </button>
        </div>
      </div>
    </header>
  );
}

export interface ScriptMenuPopoverProps {
  panMeta: PanMeta;
  panState: PanViewState;
  onTrigger: (commandId: string) => void;
  onClose: () => void;
}

export function ScriptMenuPopover({
  panMeta,
  panState,
  onTrigger,
  onClose
}: ScriptMenuPopoverProps) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        (target.closest('.script-menu-panel') || target.closest('[data-script-menu-trigger]'))
      ) {
        return;
      }
      onCloseRef.current();
    };
    document.addEventListener('pointerdown', handlePointerDown, { capture: true });
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, { capture: true });
    };
  }, []);

  return (
    <div className="script-menu-backdrop" onClick={onClose}>
      <div
        className="script-menu-panel"
        onClick={(e) => e.stopPropagation()}
        role="menu"
        aria-label={`${panMeta.name} 脚本菜单`}
      >
        <div className="script-menu-head">
          <h3>{panMeta.name} · 脚本菜单</h3>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 24, height: 24 }}
            onClick={onClose}
            aria-label="关闭脚本菜单"
          >
            <X size={13} />
          </button>
        </div>

        <div className="script-menu-list">
          {panState.menuCommands.length > 0 ? (
            panState.menuCommands.map((cmd) => (
              <button
                key={cmd.id}
                type="button"
                className="script-menu-item"
                role="menuitem"
                onClick={() => onTrigger(cmd.id)}
              >
                <span>{cmd.title}</span>
                <ChevronRight size={14} strokeWidth={2} />
              </button>
            ))
          ) : (
            <div className="script-menu-empty">
              等待脚本在网盘页面加载完成…
              <br />
              登录或进入文件列表后，LinkSwift 菜单项将自动显示于此。
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
