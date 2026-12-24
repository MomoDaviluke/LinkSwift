import { useEffect, useMemo, useRef, useState, type FocusEvent } from 'react';
import { BellOff, Download, ExternalLink, Loader2, Star, X, Zap } from 'lucide-react';
import type { ClipboardLinkEvent } from '../../shared/types';
import { describeClipboardEvent } from '../clipboardActions';

export const CLIPBOARD_AUTO_DISMISS_MS = 12_000;
export const CLIPBOARD_MUTE_TEN_MINUTES_MS = 10 * 60 * 1000;

export interface ClipboardBarProps {
  event: ClipboardLinkEvent | null;
  variant: 'floating' | 'inline';
  busy?: boolean;
  onAccept: () => void | Promise<void>;
  onSave: () => void | Promise<void>;
  onMute: (muteMs: number) => void | Promise<void>;
  onDismiss: () => void | Promise<void>;
}

export function ClipboardBar({
  event,
  variant,
  busy = false,
  onAccept,
  onSave,
  onMute,
  onDismiss
}: ClipboardBarProps) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  const timerRef = useRef<number | null>(null);
  const remainingRef = useRef<number>(CLIPBOARD_AUTO_DISMISS_MS);
  const startedAtRef = useRef<number>(0);
  const activeEventIdRef = useRef<string | null>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const eventId = event?.id ?? null;

  useEffect(() => {
    if (activeEventIdRef.current !== eventId) {
      activeEventIdRef.current = eventId;
      remainingRef.current = CLIPBOARD_AUTO_DISMISS_MS;
      startedAtRef.current = 0;
      setFocused(false);
    }
  }, [eventId]);

  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (!eventId) {
      return undefined;
    }

    if (paused || busy) {
      if (startedAtRef.current > 0) {
        const elapsed = Date.now() - startedAtRef.current;
        remainingRef.current = Math.max(0, remainingRef.current - elapsed);
        startedAtRef.current = 0;
      }
      return undefined;
    }

    const waitMs = Math.max(0, remainingRef.current);
    if (waitMs === 0) {
      void onDismissRef.current();
      return undefined;
    }

    startedAtRef.current = Date.now();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      startedAtRef.current = 0;
      remainingRef.current = 0;
      void onDismissRef.current();
    }, waitMs);

    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [eventId, paused, busy]);

  const description = useMemo(
    () => (event ? describeClipboardEvent(event) : null),
    [event]
  );

  if (!event || !description) {
    return null;
  }

  const handleBlur = (e: FocusEvent<HTMLElement>) => {
    const next = e.relatedTarget;
    if (next instanceof Node && e.currentTarget.contains(next)) {
      return;
    }
    setFocused(false);
  };

  const ActionIcon =
    description.actionKind === 'direct'
      ? Download
      : description.actionKind === 'lanzou'
        ? Zap
        : ExternalLink;

  return (
    <section
      className={`clipboard-bar ${variant}${paused || busy ? ' is-paused' : ''}`}
      role="status"
      aria-live="polite"
      aria-label={`检测到剪贴板链接：${description.badge}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={handleBlur}
    >
      <div className="clipboard-bar-main">
        <span
          className="clipboard-bar-badge"
          style={{
            color: description.accentColor,
            backgroundColor: `${description.accentColor}1a`,
            borderColor: `${description.accentColor}38`
          }}
        >
          {description.badge}
        </span>

        <div className="clipboard-bar-copy">
          <span className="clipboard-bar-title" title={event.detected.url}>
            {description.title}
          </span>
          <span className="clipboard-bar-sub" title={description.subtitle}>
            {description.subtitle}
          </span>
        </div>
      </div>

      <div className="clipboard-bar-actions">
        <button
          type="button"
          className="btn-cta clipboard-bar-cta"
          disabled={busy}
          onClick={() => void onAccept()}
        >
          {busy ? (
            <Loader2 size={12.5} strokeWidth={2.2} className="spin-loop" />
          ) : (
            <ActionIcon size={12.5} strokeWidth={2.2} />
          )}
          <span>{busy ? '处理中…' : description.primaryLabel}</span>
        </button>

        <button
          type="button"
          className="icon-btn compact-xs clipboard-bar-icon-btn"
          disabled={busy}
          onClick={() => void onSave()}
          title="收藏到跨盘资源台账"
          aria-label="收藏到跨盘资源台账"
        >
          <Star size={12.5} strokeWidth={2} />
        </button>

        <button
          type="button"
          className="icon-btn compact-xs clipboard-bar-icon-btn"
          onClick={() => void onMute(CLIPBOARD_MUTE_TEN_MINUTES_MS)}
          title="静音剪贴板监听 10 分钟"
          aria-label="静音 10 分钟"
        >
          <BellOff size={12.5} strokeWidth={2} />
        </button>

        <button
          type="button"
          className="icon-btn compact-xs clipboard-bar-icon-btn"
          onClick={() => void onDismiss()}
          title="忽略此链接"
          aria-label="忽略"
        >
          <X size={13} strokeWidth={2.1} />
        </button>
      </div>

      <div className="clipboard-bar-progress" aria-hidden="true">
        <span
          key={event.id}
          className="clipboard-bar-progress-fill"
          style={{
            backgroundColor: description.accentColor,
            animationDuration: `${CLIPBOARD_AUTO_DISMISS_MS}ms`
          }}
        />
      </div>
    </section>
  );
}
