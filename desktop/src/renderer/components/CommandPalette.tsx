import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  Copy,
  Download,
  ExternalLink,
  Search,
  Send,
  ShieldAlert,
  Terminal
} from 'lucide-react';
import { sanitizeFilename } from '../../shared/format';
import { detectShareLink, getPanMeta, PANS } from '../../shared/pans';
import type {
  CommandFormat,
  DownloadTaskSnapshot,
  EnqueueDownloadInput,
  ExternalPushRequest,
  ExternalPushTarget,
  PanId
} from '../../shared/types';

export interface CommandPaletteProps {
  open: boolean;
  defaultDownloadDir?: string;
  onClose: () => void;
  onSelectPan: (panId: PanId) => void;
  onOpenShare: (panId: PanId, url: string, extractCode?: string) => void;
  onEnqueueDownload: (input: EnqueueDownloadInput) => Promise<DownloadTaskSnapshot | null>;
  onPushExternal: (req: ExternalPushRequest) => Promise<unknown>;
  onCopyCommand: (
    format: CommandFormat,
    url: string,
    filename: string,
    headers?: Record<string, string>
  ) => void;
  onCopyText: (text: string, successMessage?: string) => void;
}

const PUSH_TARGETS: ReadonlyArray<{ target: ExternalPushTarget; label: string }> = [
  { target: 'aria2', label: 'Aria2' },
  { target: 'idm', label: 'IDM' },
  { target: 'bitcomet', label: 'BitComet' },
  { target: 'abdm', label: 'ABDM' }
];

const CMD_FORMATS: ReadonlyArray<{ format: CommandFormat; label: string }> = [
  { format: 'curl', label: 'curl' },
  { format: 'aria2c', label: 'aria2c' },
  { format: 'bitcomet', label: 'bc://' }
];

const FORBIDDEN_SCHEME_RE =
  /^(?:javascript|data|file|vbscript|blob|view-source|about):/i;

function inferFilename(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const seg = parsed.pathname.split('/').filter(Boolean).pop();
    if (seg) {
      return sanitizeFilename(decodeURIComponent(seg), 'download.bin');
    }
  } catch {
    // Fallback
  }
  return 'download.bin';
}

export function CommandPalette({
  open,
  defaultDownloadDir,
  onClose,
  onSelectPan,
  onOpenShare,
  onEnqueueDownload,
  onPushExternal,
  onCopyCommand,
  onCopyText
}: CommandPaletteProps) {
  const [rawInput, setRawInput] = useState('');
  const [codeCopied, setCodeCopied] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const submittedRef = useRef<boolean>(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (open) {
      submittedRef.current = false;
      setRawInput('');
      setCodeCopied(false);
      const raf = window.requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [open]);

  useEffect(() => {
    setCodeCopied(false);
  }, [rawInput]);

  const detected = useMemo(() => detectShareLink(rawInput), [rawInput]);
  const isForbiddenScheme = useMemo(
    () => FORBIDDEN_SCHEME_RE.test(rawInput.trim()),
    [rawInput]
  );

  const matchedPans = useMemo(() => {
    const q = rawInput.trim().toLowerCase();
    if (!q || detected) return PANS;
    return PANS.filter(
      (pan) =>
        pan.name.toLowerCase().includes(q) ||
        pan.shortName.toLowerCase().includes(q) ||
        pan.id.toLowerCase().includes(q) ||
        pan.domains.some((d) => d.toLowerCase().includes(q))
    );
  }, [rawInput, detected]);

  if (!open) {
    return null;
  }

  const handleOpenPanShare = () => {
    if (submittedRef.current || detected?.kind !== 'pan') return;
    submittedRef.current = true;
    onOpenShare(detected.panId, detected.url, detected.extractCode);
    onClose();
  };

  const handleSelectPanItem = (panId: PanId) => {
    if (submittedRef.current) return;
    submittedRef.current = true;
    onSelectPan(panId);
    onClose();
  };

  const handleEnqueueDirect = async () => {
    if (submittedRef.current || detected?.kind !== 'direct') return;
    submittedRef.current = true;
    const url = detected.url;
    onClose();
    await onEnqueueDownload({ url });
  };

  const handlePushDirect = async (target: ExternalPushTarget) => {
    if (submittedRef.current || detected?.kind !== 'direct') return;
    submittedRef.current = true;
    const url = detected.url;
    const filename = inferFilename(url);
    onClose();
    await onPushExternal({
      target,
      url,
      filename,
      dir: defaultDownloadDir
    });
  };

  const handleCopyDirectCommand = (format: CommandFormat) => {
    if (submittedRef.current || detected?.kind !== 'direct') return;
    submittedRef.current = true;
    const url = detected.url;
    const filename = inferFilename(url);
    onCopyCommand(format, url, filename);
    onClose();
  };

  const handleCopyExtractCode = (code: string) => {
    onCopyText(code, `已复制提取码：${code}`);
    setCodeCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCodeCopied(false);
      copyTimerRef.current = null;
    }, 1800);
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (detected?.kind === 'pan') {
        handleOpenPanShare();
      } else if (detected?.kind === 'direct') {
        void handleEnqueueDirect();
      } else if (rawInput.trim() && matchedPans.length > 0) {
        handleSelectPanItem(matchedPans[0].id);
      }
    }
  };

  const detectedPanMeta = detected?.kind === 'pan' ? getPanMeta(detected.panId) : null;

  return (
    <div
      className="cmd-backdrop"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="快捷粘贴与网盘直达面板"
    >
      <div className="cmd-box" onClick={(e) => e.stopPropagation()}>
        <div className="cmd-input-row">
          <Search size={16} strokeWidth={2.1} style={{ color: 'var(--accent)', flexShrink: 0 }} />
          <input
            ref={inputRef}
            type="text"
            value={rawInput}
            onChange={(e) => setRawInput(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder="粘贴 9 大网盘分享链接/口令，输入直链 URL，或搜索网盘…"
          />
          <kbd className="kbd">ESC</kbd>
        </div>

        <div className="cmd-body">
          {detected?.kind === 'pan' && detectedPanMeta ? (
            <div className="cmd-detect-card">
              <div className="cmd-detect-head">
                <div className="cmd-detect-brand">
                  <span
                    className="d-badge"
                    style={{ backgroundColor: `${detectedPanMeta.accentColor}1c` }}
                  >
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: '50%',
                        backgroundColor: detectedPanMeta.accentColor
                      }}
                    />
                  </span>
                  <span>识别为 {detectedPanMeta.name} 分享链接</span>
                </div>
                <span className="status-chip accent">Enter 直达</span>
              </div>

              <div className="cmd-url-preview">{detected.url}</div>

              {detected.extractCode && (
                <div className="cmd-code-row">
                  <span>
                    提取码 <span className="cmd-code-val">{detected.extractCode}</span>
                    （打开时将自动复制到剪贴板）
                  </span>
                  <button
                    type="button"
                    className="btn-xs"
                    onClick={() => handleCopyExtractCode(detected.extractCode!)}
                  >
                    {codeCopied ? <Check size={11.5} /> : <Copy size={11.5} />}
                    {codeCopied ? '已复制' : '复制提取码'}
                  </button>
                </div>
              )}

              <div className="cmd-detect-actions">
                <span className="push-label">
                  在内置 {detectedPanMeta.name} 页面打开并自动启用 LinkSwift 脚本
                </span>
                <button type="button" className="btn-cta" onClick={handleOpenPanShare}>
                  <ExternalLink size={13} />
                  <span>打开 {detectedPanMeta.shortName} 分享</span>
                  <ArrowRight size={13} />
                </button>
              </div>
            </div>
          ) : detected?.kind === 'direct' ? (
            <div className="cmd-detect-card">
              <div className="cmd-detect-head">
                <div className="cmd-detect-brand">
                  <span
                    className="d-badge"
                    style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent-ink)' }}
                  >
                    <Download size={13} strokeWidth={2.2} />
                  </span>
                  <span>识别为 HTTP/HTTPS 直链</span>
                </div>
                <span className="status-chip ok">Enter 高速下载</span>
              </div>

              <div className="cmd-url-preview">{detected.url}</div>

              <div className="cmd-detect-actions">
                <div className="push-strip">
                  {PUSH_TARGETS.map((item) => (
                    <button
                      key={item.target}
                      type="button"
                      className="btn-xs"
                      onClick={() => void handlePushDirect(item.target)}
                    >
                      <Send size={11} />
                      {item.label}
                    </button>
                  ))}
                  {CMD_FORMATS.map((item) => (
                    <button
                      key={item.format}
                      type="button"
                      className="btn-xs"
                      onClick={() => handleCopyDirectCommand(item.format)}
                    >
                      <Terminal size={11} />
                      {item.label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  className="btn-cta"
                  onClick={() => void handleEnqueueDirect()}
                >
                  <Download size={13} />
                  <span>内置引擎下载</span>
                </button>
              </div>
            </div>
          ) : isForbiddenScheme ? (
            <div className="task-callout error">
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 620 }}>
                <ShieldAlert size={15} />
                <span>已拦截不安全的协议链接</span>
              </div>
              <span>
                出于安全原因，仅支持 HTTP / HTTPS 协议的网盘分享链接或直链（不支持
                javascript:、file:、data: 等协议）。
              </span>
            </div>
          ) : (
            <>
              <div className="cmd-section-title">
                {rawInput.trim() ? '匹配的网盘工作区' : '9 大网盘快速直达'}
              </div>

              {matchedPans.length > 0 ? (
                <div className="cmd-pan-grid">
                  {matchedPans.map((pan) => (
                    <button
                      key={pan.id}
                      type="button"
                      className="cmd-pan-btn"
                      onClick={() => handleSelectPanItem(pan.id)}
                    >
                      <span
                        className="d-badge"
                        style={{ backgroundColor: `${pan.accentColor}1c` }}
                      >
                        <span
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: '50%',
                            backgroundColor: pan.accentColor
                          }}
                        />
                      </span>
                      <span>{pan.name}</span>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="script-menu-empty">
                  未识别到有效链接或匹配网盘。请粘贴完整分享口令（支持自动提取提取码）或
                  http(s):// 直链地址。
                </div>
              )}
            </>
          )}
        </div>

        <div className="cmd-foot">
          <div className="cmd-hints">
            <span>
              <kbd className="kbd">Enter</kbd> 执行首选操作
            </span>
            <span>
              <kbd className="kbd">Esc</kbd> 关闭面板
            </span>
          </div>
          <span>支持 9 大网盘分享口令 + 提取码自动识别</span>
        </div>
      </div>
    </div>
  );
}
