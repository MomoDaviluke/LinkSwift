import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  KeyRound,
  Loader2,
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
  LanzouResolveResult,
  LanzouResolvedFile,
  PanId
} from '../../shared/types';

export interface CommandPaletteProps {
  open: boolean;
  initialQuery?: string;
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
  initialQuery,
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
  const [lanzouPassword, setLanzouPassword] = useState('');
  const [lanzouBusy, setLanzouBusy] = useState(false);
  const [lanzouBusyFileId, setLanzouBusyFileId] = useState<string | null>(null);
  const [lanzouError, setLanzouError] = useState<string | null>(null);
  const [lanzouResult, setLanzouResult] = useState<LanzouResolveResult | null>(null);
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
      setRawInput(initialQuery ?? '');
      setCodeCopied(false);
      setLanzouPassword('');
      setLanzouBusy(false);
      setLanzouBusyFileId(null);
      setLanzouError(null);
      setLanzouResult(null);
      const raf = window.requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [open, initialQuery]);

  useEffect(() => {
    setCodeCopied(false);
    setLanzouPassword('');
    setLanzouBusy(false);
    setLanzouBusyFileId(null);
    setLanzouError(null);
    setLanzouResult(null);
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

  const handleResolveLanzou = async (overridePassword?: string) => {
    if (lanzouBusy || detected?.kind !== 'pan' || detected.panId !== 'lanzou') return;
    const api = window.linkswift;
    if (!api?.pan?.resolveLanzou) {
      setLanzouError('蓝奏云解析接口未就绪，请尝试内置页面打开');
      return;
    }
    const pwd = (overridePassword ?? lanzouPassword ?? '').trim() || detected.extractCode;
    setLanzouBusy(true);
    setLanzouError(null);
    try {
      const result = await api.pan.resolveLanzou(detected.url, pwd);
      if (result.kind === 'browser_required') {
        handleOpenPanShare();
        return;
      }
      if (result.kind === 'file' && result.files[0]?.downloadUrl) {
        const file = result.files[0];
        submittedRef.current = true;
        onClose();
        await onEnqueueDownload({
          url: file.downloadUrl!,
          filename: file.name,
          headers: file.headers,
          panId: 'lanzou'
        });
        return;
      }
      setLanzouResult(result);
    } catch (err) {
      setLanzouError(err instanceof Error ? err.message : String(err));
    } finally {
      setLanzouBusy(false);
    }
  };

  const handleDownloadLanzouFile = async (file: LanzouResolvedFile) => {
    if (lanzouBusy || lanzouBusyFileId) return;
    const api = window.linkswift;
    if (!api?.pan?.resolveLanzouFile) return;
    const pwd =
      lanzouPassword.trim() ||
      (detected?.kind === 'pan' ? detected.extractCode : undefined);
    setLanzouBusyFileId(file.id);
    setLanzouError(null);
    try {
      const direct = file.downloadUrl
        ? { url: file.downloadUrl, filename: file.name, headers: file.headers ?? {} }
        : await api.pan.resolveLanzouFile(file.shareUrl, pwd);
      await onEnqueueDownload({
        url: direct.url,
        filename: direct.filename || file.name,
        headers: direct.headers,
        panId: 'lanzou'
      });
    } catch (err) {
      setLanzouError(err instanceof Error ? err.message : String(err));
    } finally {
      setLanzouBusyFileId(null);
    }
  };

  const handleDownloadAllLanzouFiles = async () => {
    if (!lanzouResult || lanzouResult.kind !== 'folder' || lanzouBusy) return;
    const api = window.linkswift;
    if (!api?.pan?.resolveLanzouFile) return;
    const pwd =
      lanzouPassword.trim() ||
      (detected?.kind === 'pan' ? detected.extractCode : undefined);
    setLanzouBusy(true);
    setLanzouError(null);
    try {
      for (let i = 0; i < lanzouResult.files.length; i++) {
        const file = lanzouResult.files[i];
        setLanzouBusyFileId(file.id);
        const direct = await api.pan.resolveLanzouFile(file.shareUrl, pwd);
        await onEnqueueDownload({
          url: direct.url,
          filename: direct.filename || file.name,
          headers: direct.headers,
          panId: 'lanzou'
        });
        if (i < lanzouResult.files.length - 1) {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      submittedRef.current = true;
      onClose();
    } catch (err) {
      setLanzouError(err instanceof Error ? err.message : String(err));
    } finally {
      setLanzouBusyFileId(null);
      setLanzouBusy(false);
    }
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
        if (detected.panId === 'lanzou') {
          void handleResolveLanzou();
        } else {
          handleOpenPanShare();
        }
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
          <Search size={16} strokeWidth={2.1} className="cmd-search-icon" />
          <input
            ref={inputRef}
            type="text"
            value={rawInput}
            onChange={(e) => setRawInput(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder="粘贴 10 大网盘分享链接/口令，输入直链 URL，或搜索网盘…"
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
                    style={{
                      backgroundColor: `${detectedPanMeta.accentColor}1c`,
                      color: detectedPanMeta.accentColor
                    }}
                  >
                    <span
                      className="cmd-badge-dot"
                      style={{ backgroundColor: detectedPanMeta.accentColor }}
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

              {detected.panId === 'lanzou' && (
                <div className="cmd-lanzou-stack">
                  {lanzouResult?.kind === 'password_required' && (
                    <div className="cmd-lanzou-pwd">
                      <KeyRound size={14} className="cmd-lanzou-pwd-icon" />
                      <input
                        type="text"
                        className="cmd-lanzou-pwd-input"
                        value={lanzouPassword}
                        onChange={(e) => setLanzouPassword(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            e.stopPropagation();
                            void handleResolveLanzou(lanzouPassword);
                          }
                        }}
                        placeholder="请输入蓝奏云提取密码"
                        autoFocus
                      />
                      <button
                        type="button"
                        className="btn-cta"
                        disabled={lanzouBusy || !lanzouPassword.trim()}
                        onClick={() => void handleResolveLanzou(lanzouPassword)}
                      >
                        {lanzouBusy ? <Loader2 size={13} className="spin-loop" /> : <ArrowRight size={13} />}
                        <span>验证并解析</span>
                      </button>
                    </div>
                  )}

                  {lanzouResult?.kind === 'folder' && (
                    <div className="cmd-lanzou-folder">
                      <div className="cmd-lanzou-folder-head">
                        <span className="cmd-lanzou-folder-title">
                          <FolderOpen size={13} />
                          <span>{lanzouResult.title}（{lanzouResult.files.length} 个文件）</span>
                        </span>
                        <button
                          type="button"
                          className="btn-xs"
                          disabled={lanzouBusy}
                          onClick={() => void handleDownloadAllLanzouFiles()}
                        >
                          {lanzouBusy ? <Loader2 size={11} className="spin-loop" /> : <Download size={11} />}
                          <span>全部下载</span>
                        </button>
                      </div>
                      {lanzouResult.files.map((file) => (
                        <div key={file.id} className="cmd-lanzou-file-row">
                          <span className="cmd-lanzou-file-name" title={file.name}>
                            {file.name}
                          </span>
                          {file.sizeText && (
                            <span className="cmd-lanzou-file-size">{file.sizeText}</span>
                          )}
                          <button
                            type="button"
                            className="btn-xs"
                            disabled={lanzouBusy || Boolean(lanzouBusyFileId)}
                            onClick={() => void handleDownloadLanzouFile(file)}
                          >
                            {lanzouBusyFileId === file.id ? (
                              <Loader2 size={11} className="spin-loop" />
                            ) : (
                              <Download size={11} />
                            )}
                            <span>下载</span>
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {lanzouError && (
                    <div className="task-callout error cmd-lanzou-error">
                      {lanzouError}
                    </div>
                  )}
                </div>
              )}

              <div className="cmd-detect-actions">
                {detected.panId === 'lanzou' ? (
                  <>
                    <button
                      type="button"
                      className="btn-xs"
                      onClick={handleOpenPanShare}
                    >
                      <ExternalLink size={12} />
                      <span>内置页面打开</span>
                    </button>
                    <button
                      type="button"
                      className="btn-cta"
                      disabled={lanzouBusy}
                      onClick={() => void handleResolveLanzou()}
                    >
                      {lanzouBusy ? (
                        <Loader2 size={13} className="spin-loop" />
                      ) : (
                        <Download size={13} />
                      )}
                      <span>{lanzouBusy ? '解析中…' : '直链高速下载'}</span>
                    </button>
                  </>
                ) : (
                  <>
                    <span className="push-label">
                      在内置 {detectedPanMeta.name} 页面打开并自动启用 LinkSwift 脚本
                    </span>
                    <button type="button" className="btn-cta" onClick={handleOpenPanShare}>
                      <ExternalLink size={13} />
                      <span>打开 {detectedPanMeta.shortName} 分享</span>
                      <ArrowRight size={13} />
                    </button>
                  </>
                )}
              </div>
            </div>
          ) : detected?.kind === 'direct' ? (
            <div className="cmd-detect-card">
              <div className="cmd-detect-head">
                <div className="cmd-detect-brand">
                  <span className="d-badge cmd-badge-direct">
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
              <div className="cmd-alert-head">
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
                {rawInput.trim() ? '匹配的网盘工作区' : '10 大网盘快速直达'}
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
                        style={{
                          backgroundColor: `${pan.accentColor}1c`,
                          color: pan.accentColor
                        }}
                      >
                        <b>{pan.shortName.slice(0, 1)}</b>
                      </span>
                      <span className="cmd-pan-meta">
                        <span className="cmd-pan-name">{pan.name}</span>
                        <span className="cmd-pan-domain">{pan.domains[0]}</span>
                      </span>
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
          <span>支持 10 大网盘分享口令 + 提取码自动识别</span>
        </div>
      </div>
    </div>
  );
}
