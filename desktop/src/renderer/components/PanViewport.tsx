import { useEffect, useRef } from 'react';
import { Cloud, Layers, Loader2 } from 'lucide-react';
import type { PanBounds, PanMeta, PanViewState } from '../../shared/types';

export interface PanViewportProps {
  panMeta: PanMeta;
  panState: PanViewState;
  visible: boolean;
  hiddenReason: 'palette' | 'menu' | null;
  onBoundsChange: (bounds: PanBounds) => void | Promise<void>;
}

function sameBounds(a: PanBounds | null, b: PanBounds): boolean {
  return Boolean(a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);
}

export function PanViewport({
  panMeta,
  panState,
  visible,
  hiddenReason,
  onBoundsChange
}: PanViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lastBoundsRef = useRef<PanBounds | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const onBoundsChangeRef = useRef(onBoundsChange);
  onBoundsChangeRef.current = onBoundsChange;

  useEffect(() => {
    if (!visible) {
      // Clear cached bounds so returning to visible always re-syncs cleanly
      lastBoundsRef.current = null;
      return;
    }

    const el = containerRef.current;
    if (!el) return;

    const flushBounds = () => {
      const rect = el.getBoundingClientRect();
      const next: PanBounds = {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      };

      if (next.width <= 0 || next.height <= 0) {
        return;
      }

      if (sameBounds(lastBoundsRef.current, next)) {
        return;
      }

      lastBoundsRef.current = next;
      void onBoundsChangeRef.current(next);
    };

    const scheduleBounds = () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        flushBounds();
      }, 32);
    };

    // Synchronous first sync prevents stale first-frame bounds flash, with rAF secondary fallback
    flushBounds();
    const rafId = window.requestAnimationFrame(flushBounds);

    const observer = new ResizeObserver(scheduleBounds);
    observer.observe(el);
    window.addEventListener('resize', scheduleBounds);

    return () => {
      window.cancelAnimationFrame(rafId);
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      observer.disconnect();
      window.removeEventListener('resize', scheduleBounds);
    };
  }, [visible, panMeta.id]);

  return (
    <div ref={containerRef} className="pan-viewport">
      {panState.isLoading && <div className="pan-loading-bar" aria-hidden="true" />}

      <div className="pan-placeholder">
        <div
          className="pan-placeholder-icon"
          style={{
            color: panMeta.accentColor,
            backgroundColor: `${panMeta.accentColor}12`
          }}
        >
          {!visible ? (
            <Layers size={22} strokeWidth={1.9} />
          ) : panState.isLoading ? (
            <Loader2 size={22} strokeWidth={2} className="spin-loop" />
          ) : (
            <Cloud size={22} strokeWidth={1.9} />
          )}
        </div>

        {!visible ? (
          <>
            <div className="pan-placeholder-title">
              {hiddenReason === 'menu' ? '脚本菜单展开中' : '快捷命令面板已打开'}
            </div>
            <div className="pan-placeholder-sub">
              {panMeta.name} 视图已暂时让出前景，关闭浮层后将立即无感恢复。
            </div>
          </>
        ) : panState.isLoading ? (
          <>
            <div className="pan-placeholder-title">正在载入 {panMeta.name}…</div>
            <div className="pan-placeholder-sub">
              LinkSwift 增强脚本正在自动注入并接管直链解析。
            </div>
          </>
        ) : (
          <>
            <div className="pan-placeholder-title">{panMeta.name} 工作区</div>
            <div className="pan-placeholder-sub">
              按 Ctrl+K 可快速粘贴 9 大网盘分享链接或 HTTP/HTTPS 直链。
            </div>
          </>
        )}
      </div>
    </div>
  );
}
