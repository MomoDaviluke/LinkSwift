import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Bookmark,
  Check,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  HardDrive,
  Link2,
  Loader2,
  MemoryStick,
  Pause,
  Play,
  Plus,
  Search,
  Settings,
  ShieldAlert,
  Sparkles,
  Trash2,
  X
} from 'lucide-react';
import { formatBytes, formatSpeed, sanitizeFilename } from '../../shared/format';
import { detectShareLink, getPanMeta, PANS } from '../../shared/pans';
import type {
  AppConfig,
  DownloadTaskSnapshot,
  DriverSummary,
  EnqueueDownloadInput,
  PanId,
  PanRuntimeStats,
  PanViewState,
  ResourceLedgerItem,
  ResourceLedgerUpsertInput,
  ToastMessage,
  WebDavMountPublic
} from '../../shared/types';
import {
  filterLedgerItems,
  normalizeHexColor,
  partitionPans,
  resolveLedgerPrimaryAction
} from '../hubHelpers';

const FALLBACK_NATIVE_PANS: ReadonlySet<PanId> = new Set<PanId>(PANS.map((pan) => pan.id));

export interface HubViewProps {
  config: AppConfig | null;
  panStates: Record<PanId, PanViewState>;
  runtimeStats: PanRuntimeStats;
  ledgerItems: ResourceLedgerItem[];
  tasks: DownloadTaskSnapshot[];
  activeCount: number;
  totalSpeedBps: number;
  drivers?: DriverSummary[];
  webdavMounts?: WebDavMountPublic[];
  onSelectPan: (panId: PanId) => void;
  onSelectWebDavMount?: (mountId: string) => void;
  onAddWebDavMount?: () => void;
  onOpenShare: (panId: PanId, url: string, extractCode?: string) => void;
  onEnqueueDownload: (input: EnqueueDownloadInput) => Promise<DownloadTaskSnapshot | null>;
  onOpenDownloads: () => void;
  onOpenSettings: () => void;
  onOpenCommandPalette: (prefill?: string) => void;
  onOpenExternal: (url: string) => void;
  onHibernateIdle: () => void;
  onPauseAll: () => void;
  onResumeAll: () => void;
  onUpsertLedger: (input: ResourceLedgerUpsertInput) => Promise<ResourceLedgerItem | null>;
  onToggleLedgerPin: (id: string) => Promise<ResourceLedgerItem | null>;
  onRemoveLedgerItem: (id: string) => Promise<boolean>;
  onClearUnpinnedLedger: () => Promise<number>;
  onOpenPath: (targetPath: string) => void;
  onShowInFolder: (targetPath: string) => void;
  onCopyText: (text: string, msg?: string) => void;
  onShowToast: (toast: Omit<ToastMessage, 'id'>) => void;
}

const FORBIDDEN_SCHEME_RE = /^(?:javascript|data|file|vbscript|blob|view-source|about):/i;

function inferDirectFilename(rawUrl: string): string {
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

function formatCompactDomain(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return rawUrl;
  }
}

function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  const d = new Date(timestamp);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export const HubView = memo(function HubView({
  config,
  panStates,
  runtimeStats,
  ledgerItems,
  tasks,
  activeCount,
  totalSpeedBps,
  drivers,
  webdavMounts = [],
  onSelectPan,
  onSelectWebDavMount,
  onAddWebDavMount,
  onOpenShare,
  onEnqueueDownload,
  onOpenDownloads,
  onOpenSettings,
  onOpenCommandPalette,
  onOpenExternal,
  onHibernateIdle,
  onPauseAll,
  onResumeAll,
  onUpsertLedger,
  onToggleLedgerPin,
  onRemoveLedgerItem,
  onClearUnpinnedLedger,
  onOpenPath,
  onShowInFolder,
  onCopyText,
  onShowToast
}: HubViewProps) {
  const [omniInput, setOmniInput] = useState('');
  const [resolvingLanzou, setResolvingLanzou] = useState(false);
  const [ledgerTab, setLedgerTab] = useState<'all' | 'pinned'>('all');
  const [ledgerPanFilter, setLedgerPanFilter] = useState<PanId | 'all'>('all');
  const [copiedCodeId, setCopiedCodeId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const omniReqSeqRef = useRef(0);
  const omniInputRef = useRef(omniInput);
  omniInputRef.current = omniInput;
  const copyCodeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      omniReqSeqRef.current += 1;
      if (copyCodeTimerRef.current !== null) {
        window.clearTimeout(copyCodeTimerRef.current);
        copyCodeTimerRef.current = null;
      }
    };
  }, []);

  const updateOmniInput = useCallback((nextValue: string) => {
    omniReqSeqRef.current += 1;
    omniInputRef.current = nextValue;
    setOmniInput(nextValue);
    setResolvingLanzou(false);
  }, []);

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

  const detected = useMemo(() => detectShareLink(omniInput), [omniInput]);
  const isForbiddenScheme = useMemo(
    () => FORBIDDEN_SCHEME_RE.test(omniInput.trim()),
    [omniInput]
  );

  const hasPausedTasks = useMemo(
    () => tasks.some((t) => t.status === 'paused'),
    [tasks]
  );

  const pinnedCount = useMemo(
    () => ledgerItems.reduce((acc, item) => acc + (item.pinned ? 1 : 0), 0),
    [ledgerItems]
  );
  const unpinnedCount = ledgerItems.length - pinnedCount;

  const filterQuery = detected || isForbiddenScheme ? '' : omniInput;

  const filteredLedger = useMemo(
    () =>
      filterLedgerItems(ledgerItems, {
        tab: ledgerTab,
        panId: ledgerPanFilter,
        query: filterQuery
      }),
    [ledgerItems, ledgerTab, ledgerPanFilter, filterQuery]
  );

  const handleCopyCode = useCallback(
    (itemId: string, code: string) => {
      onCopyText(code, `已复制提取码：${code}`);
      setCopiedCodeId(itemId);
      if (copyCodeTimerRef.current !== null) {
        window.clearTimeout(copyCodeTimerRef.current);
      }
      copyCodeTimerRef.current = window.setTimeout(() => {
        copyCodeTimerRef.current = null;
        if (mountedRef.current) {
          setCopiedCodeId((prev) => (prev === itemId ? null : prev));
        }
      }, 1600);
    },
    [onCopyText]
  );

  const handleOmniPrimaryAction = useCallback(async () => {
    if (!detected || resolvingLanzou) return;

    const seq = ++omniReqSeqRef.current;
    const submittedInput = omniInput;
    const isStillActive = () =>
      mountedRef.current && omniReqSeqRef.current === seq;
    const clearIfUnchanged = () => {
      if (isStillActive() && omniInputRef.current === submittedInput) {
        omniInputRef.current = '';
        setOmniInput('');
      }
    };

    if (detected.kind === 'direct') {
      const created = await onEnqueueDownload({
        url: detected.url,
        filename: inferDirectFilename(detected.url)
      });
      if (created) {
        clearIfUnchanged();
      }
      return;
    }

    if (detected.panId === 'lanzou') {
      const api = window.linkswift;
      if (!api?.pan?.resolveLanzou) {
        onOpenCommandPalette(submittedInput);
        return;
      }
      setResolvingLanzou(true);
      try {
        const result = await api.pan.resolveLanzou(detected.url, detected.extractCode);
        if (!isStillActive()) return;
        if (result.kind === 'file' && result.files[0]?.downloadUrl) {
          const file = result.files[0];
          const created = await onEnqueueDownload({
            url: file.downloadUrl!,
            filename: file.name,
            headers: file.headers,
            panId: 'lanzou'
          });
          if (created) clearIfUnchanged();
          return;
        }
        if (result.kind === 'file' && result.files[0]?.shareUrl) {
          const file = result.files[0];
          const direct = await api.pan.resolveLanzouFile(file.shareUrl, detected.extractCode);
          if (!isStillActive()) return;
          const created = await onEnqueueDownload({
            url: direct.url,
            filename: direct.filename || file.name,
            headers: direct.headers,
            panId: 'lanzou'
          });
          if (created) clearIfUnchanged();
          return;
        }
        if (result.kind === 'browser_required') {
          onOpenShare('lanzou', detected.url, detected.extractCode);
          clearIfUnchanged();
          return;
        }
        onOpenCommandPalette(submittedInput);
      } catch (err) {
        if (!isStillActive()) return;
        onShowToast({
          level: 'info',
          text: `${err instanceof Error ? err.message : '蓝奏云解析未完成'}，已打开快捷面板`
        });
        onOpenCommandPalette(submittedInput);
      } finally {
        if (isStillActive()) {
          setResolvingLanzou(false);
        }
      }
      return;
    }

    onOpenShare(detected.panId, detected.url, detected.extractCode);
    clearIfUnchanged();
  }, [detected, omniInput, onEnqueueDownload, onOpenCommandPalette, onOpenShare, onShowToast, resolvingLanzou]);

  const handleSaveDetectedToLedger = useCallback(async () => {
    if (!detected) return;
    const isDirect = detected.kind === 'direct';
    const meta = isDirect ? undefined : getPanMeta(detected.panId);
    const title = isDirect
      ? inferDirectFilename(detected.url)
      : `${meta?.shortName ?? ''}分享 · ${formatCompactDomain(detected.url)}`;

    const saved = await onUpsertLedger({
      url: detected.url,
      title,
      ...(isDirect ? {} : { panId: detected.panId }),
      ...(detected.kind === 'pan' && detected.extractCode
        ? { extractCode: detected.extractCode }
        : {}),
      status: 'saved',
      pinned: true
    });
    if (saved) {
      onShowToast({ level: 'success', text: '已收藏到跨盘资源台账' });
    }
  }, [detected, onShowToast, onUpsertLedger]);

  const detectedMeta = detected?.kind === 'pan' ? getPanMeta(detected.panId) : null;
  const primaryActionLabel = detected
    ? detected.kind === 'direct'
      ? '直接下载'
      : detected.panId === 'lanzou'
        ? resolvingLanzou
          ? '解析中…'
          : '蓝奏秒下'
        : detected.extractCode
          ? '打开并填码'
          : '一键打开'
    : '';

  const liveViewCount = runtimeStats.liveViewCount;
  const maxCachedViews = runtimeStats.maxCachedViews || 3;

  return (
    <div className="scroll-view view-enter">
      <div className="hub-view">
        {/* Omni-Input Bar */}
        <section className="hub-omni" aria-label="万能链接识别与资源搜索">
          <div className={`hub-omni-box${detected ? ' has-link' : ''}${isForbiddenScheme ? ' is-error' : ''}`}>
            <span className="hub-omni-icon" aria-hidden="true">
              {detected ? <Link2 size={16} strokeWidth={2.1} /> : <Search size={16} strokeWidth={2} />}
            </span>
            <input
              type="text"
              className="hub-omni-input"
              value={omniInput}
              onChange={(e) => updateOmniInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && detected) {
                  e.preventDefault();
                  void handleOmniPrimaryAction();
                } else if (e.key === 'Escape' && omniInput) {
                  e.stopPropagation();
                  updateOmniInput('');
                }
              }}
              placeholder="粘贴 10 大网盘分享口令（含提取码）、HTTP(S) 直链，或输入关键词筛选台账…"
              aria-label="粘贴分享链接或搜索资源台账"
            />
            {omniInput && (
              <button
                type="button"
                className="icon-btn compact-xs"
                onClick={() => updateOmniInput('')}
                title="清空输入"
                aria-label="清空输入"
              >
                <X size={13} />
              </button>
            )}
          </div>

          {isForbiddenScheme && (
            <div className="hub-omni-detect warn">
              <ShieldAlert size={14} />
              <span>出于安全考虑，仅支持 http:// 或 https:// 链接。</span>
            </div>
          )}

          {detected && (
            <div className="hub-omni-detect">
              <div className="hub-omni-detect-meta">
                <span
                  className="hub-detect-pill"
                  style={
                    detectedMeta
                      ? {
                          backgroundColor: `${detectedMeta.accentColor}1a`,
                          color: detectedMeta.accentColor,
                          borderColor: `${detectedMeta.accentColor}38`
                        }
                      : undefined
                  }
                >
                  {detectedMeta ? detectedMeta.name : 'HTTP(S) 直链'}
                </span>
                <span className="hub-detect-url" title={detected.url}>
                  {formatCompactDomain(detected.url)}
                </span>
                {detected.kind === 'pan' && detected.extractCode && (
                  <button
                    type="button"
                    className="hub-code-pill"
                    onClick={() => onCopyText(detected.extractCode!, `已复制提取码：${detected.extractCode}`)}
                    title="点击复制提取码"
                  >
                    提取码 {detected.extractCode}
                  </button>
                )}
              </div>

              <div className="hub-omni-detect-actions">
                <button
                  type="button"
                  className="btn-soft"
                  onClick={() => void handleSaveDetectedToLedger()}
                  title="收藏到跨盘资源台账"
                >
                  <Bookmark size={13} />
                  <span>收藏</span>
                </button>
                <button
                  type="button"
                  className="btn-cta"
                  disabled={resolvingLanzou}
                  onClick={() => void handleOmniPrimaryAction()}
                >
                  {resolvingLanzou ? (
                    <Loader2 size={13} className="spin-loop" />
                  ) : detected.kind === 'direct' ? (
                    <Download size={13} />
                  ) : (
                    <Sparkles size={13} />
                  )}
                  <span>{primaryActionLabel}</span>
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Lightweight Engine & Memory Status Strip */}
        <section className="hub-status-strip" aria-label="引擎与内存状态">
          <div className="hub-status-left">
            <span className={`status-chip ${liveViewCount > 0 ? 'accent' : 'ok'}`}>
              <MemoryStick size={12} strokeWidth={2.2} />
              {liveViewCount > 0
                ? `${liveViewCount}/${maxCachedViews} 活跃网盘页`
                : '零网页占用'}
            </span>

            <button
              type="button"
              className="hub-status-link"
              onClick={onOpenDownloads}
              title="打开下载中心"
            >
              <Download size={13} strokeWidth={2} />
              <span>
                {activeCount > 0
                  ? `${activeCount} 项下载中 · ${formatSpeed(totalSpeedBps)}`
                  : tasks.length > 0
                    ? `下载队列 ${tasks.length} 项 · 空闲`
                    : '下载引擎待机'}
              </span>
            </button>
          </div>

          <div className="hub-status-actions">
            {tasks.length > 0 && activeCount > 0 && (
              <button type="button" className="btn-xs" onClick={onPauseAll}>
                <Pause size={12} />
                <span>全部暂停</span>
              </button>
            )}
            {tasks.length > 0 && hasPausedTasks && (
              <button type="button" className="btn-xs" onClick={onResumeAll}>
                <Play size={12} />
                <span>全部继续</span>
              </button>
            )}
            <button
              type="button"
              className="btn-soft hub-free-mem-btn"
              onClick={onHibernateIdle}
              disabled={liveViewCount === 0}
              title={
                liveViewCount > 0
                  ? '立即回收闲置的后台网盘页面以释放内存'
                  : '当前没有活跃网盘网页需要释放'
              }
            >
              <MemoryStick size={13} />
              <span>释放闲置内存</span>
            </button>
          </div>
        </section>

        {/* Frequently Used Pans & Custom Sites Matrix */}
        <section className="hub-section" aria-label="常用网盘矩阵">
          <div className="hub-section-head">
            <div className="hub-section-title">
              <h2>常用网盘</h2>
              <span className="hub-section-count">
                {visiblePans.length} 个网盘
                {webdavMounts.length > 0 ? ` · ${webdavMounts.length} 个 WebDAV 挂载` : ''}
                {customSites.length > 0 ? ` · ${customSites.length} 个自定义站点` : ''}
              </span>
            </div>
            <div className="hub-section-actions">
              {onAddWebDavMount && (
                <button type="button" className="btn-xs accent" onClick={onAddWebDavMount}>
                  <Plus size={12} />
                  <span>添加 WebDAV / AList</span>
                </button>
              )}
              <button type="button" className="btn-xs" onClick={onOpenSettings}>
                <Settings size={12} />
                <span>管理网盘</span>
              </button>
            </div>
          </div>

          {visiblePans.length === 0 && webdavMounts.length === 0 && customSites.length === 0 ? (
            <div className="hub-empty compact">
              <span>已隐藏全部网盘，点击右上角「管理网盘」可重新开启显示。</span>
            </div>
          ) : (
            <div className="hub-pan-grid">
              {visiblePans.map((pan) => {
                const st = panStates[pan.id];
                const isMounted = Boolean(st?.mounted);
                const loggedIn = Boolean(st?.loggedIn);
                const isNative = nativePanSet.has(pan.id);
                return (
                  <button
                    key={pan.id}
                    type="button"
                    className="hub-pan-card"
                    onClick={() => onSelectPan(pan.id)}
                    title={`打开 ${pan.name}${isNative ? ' · 支持原生文件台' : ''}${loggedIn ? ' · 检测到登录标记' : ''}${isMounted ? ' · 页面活跃中' : ' · 已休眠省内存'}`}
                  >
                    <span
                      className="hub-pan-badge"
                      style={{
                        backgroundColor: `${pan.accentColor}1a`,
                        color: pan.accentColor,
                        borderColor: `${pan.accentColor}33`
                      }}
                    >
                      {pan.shortName.slice(0, 1)}
                    </span>
                    <span className="hub-pan-meta">
                      <span className="hub-pan-name-row">
                        <span className="hub-pan-name">{pan.name}</span>
                        {isNative && <span className="hub-native-tag">原生</span>}
                        <span
                          className={`hub-login-dot${loggedIn ? ' is-logged' : ''}`}
                          title={loggedIn ? '检测到登录标记' : '登录待确认'}
                        />
                      </span>
                      <span className={`hub-pan-state${isMounted ? ' is-live' : ''}`}>
                        {isMounted ? '活跃' : isNative ? '零网页 · 原生' : '休眠'}
                      </span>
                    </span>
                  </button>
                );
              })}

              {webdavMounts.map((mount) => {
                const accent = normalizeHexColor(mount.accentColor, '#0f766e');
                return (
                  <button
                    key={mount.id}
                    type="button"
                    className="hub-pan-card is-webdav"
                    onClick={() => onSelectWebDavMount?.(mount.id)}
                    title={`打开原生 WebDAV 挂载：${mount.name} (${mount.baseUrl})`}
                  >
                    <span
                      className="hub-pan-badge"
                      style={{
                        backgroundColor: `${accent}1a`,
                        color: accent,
                        borderColor: `${accent}33`
                      }}
                    >
                      <HardDrive size={14} strokeWidth={2.1} />
                    </span>
                    <span className="hub-pan-meta">
                      <span className="hub-pan-name-row">
                        <span className="hub-pan-name">{mount.name}</span>
                        <span className="hub-native-tag">原生</span>
                      </span>
                      <span className="hub-pan-state">
                        WebDAV · {formatCompactDomain(mount.baseUrl)}
                      </span>
                    </span>
                  </button>
                );
              })}

              {customSites.map((site) => {
                const accent = normalizeHexColor(site.accentColor);
                return (
                  <button
                    key={site.id}
                    type="button"
                    className="hub-pan-card is-custom"
                    onClick={() => onOpenExternal(site.url)}
                    title={`在外部浏览器打开：${site.url}`}
                  >
                    <span
                      className="hub-pan-badge"
                      style={{
                        backgroundColor: `${accent}1a`,
                        color: accent,
                        borderColor: `${accent}33`
                      }}
                    >
                      {site.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="hub-pan-meta">
                      <span className="hub-pan-name-row">
                        <span className="hub-pan-name">{site.name}</span>
                        <ExternalLink size={11} className="hub-ext-icon" aria-hidden="true" />
                      </span>
                      <span className="hub-pan-state">{formatCompactDomain(site.url)}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Cross-Pan Resource Ledger */}
        <section className="hub-section hub-ledger-section" aria-label="跨盘资源台账">
          <div className="hub-section-head hub-ledger-head">
            <div className="hub-section-title">
              <h2>跨盘资源台账</h2>
              <div className="tabs-mini" role="tablist" aria-label="台账视图">
                <button
                  type="button"
                  role="tab"
                  aria-selected={ledgerTab === 'all'}
                  className={ledgerTab === 'all' ? 'active' : undefined}
                  onClick={() => setLedgerTab('all')}
                >
                  全部 ({ledgerItems.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={ledgerTab === 'pinned'}
                  className={ledgerTab === 'pinned' ? 'active' : undefined}
                  onClick={() => setLedgerTab('pinned')}
                >
                  收藏 ({pinnedCount})
                </button>
              </div>
              {filterQuery.trim() && (
                <span className="status-chip accent">筛选：{filterQuery.trim()}</span>
              )}
            </div>

            <div className="hub-ledger-controls">
              <select
                className="hub-ledger-select"
                value={ledgerPanFilter}
                onChange={(e) => setLedgerPanFilter(e.target.value as PanId | 'all')}
                aria-label="按网盘筛选台账"
              >
                <option value="all">全部来源</option>
                {visiblePans.map((pan) => (
                  <option key={pan.id} value={pan.id}>
                    {pan.name}
                  </option>
                ))}
                {hiddenPans.map((pan) => (
                  <option key={pan.id} value={pan.id}>
                    {pan.name}（已隐藏）
                  </option>
                ))}
              </select>

              <button
                type="button"
                className="btn-xs"
                disabled={unpinnedCount === 0}
                onClick={() => void onClearUnpinnedLedger()}
                title="清空所有未收藏的历史记录（保留已收藏项）"
              >
                清空未收藏
              </button>
            </div>
          </div>

          {filteredLedger.length === 0 ? (
            <div className="hub-empty">
              <p>
                {ledgerItems.length === 0
                  ? '暂无跨盘资源记录。打开分享链接、完成下载或点击上方「收藏」后，将自动汇总于此。'
                  : '没有匹配的台账记录，请尝试切换筛选条件或清空搜索关键词。'}
              </p>
            </div>
          ) : (
            <div className="hub-ledger-list">
              {filteredLedger.map((item) => {
                const panMeta = item.panId ? getPanMeta(item.panId) : undefined;
                const primaryAction = resolveLedgerPrimaryAction(item);
                return (
                  <article key={item.id} className={`hub-ledger-row${item.pinned ? ' is-pinned' : ''}`}>
                    <span
                      className="hub-ledger-badge"
                      style={
                        panMeta
                          ? {
                              backgroundColor: `${panMeta.accentColor}1a`,
                              color: panMeta.accentColor,
                              borderColor: `${panMeta.accentColor}30`
                            }
                          : undefined
                      }
                    >
                      {panMeta ? panMeta.shortName : '直链'}
                    </span>

                    <div className="hub-ledger-info">
                      <div className="hub-ledger-title" title={item.title}>
                        {item.title}
                      </div>
                      <div className="hub-ledger-sub">
                        <span>{formatCompactDomain(item.url)}</span>
                        <span>·</span>
                        <span>{formatRelativeTime(item.updatedAt)}</span>
                        {item.sizeBytes && item.sizeBytes > 0 && (
                          <>
                            <span>·</span>
                            <span>{formatBytes(item.sizeBytes)}</span>
                          </>
                        )}
                      </div>
                    </div>

                    {item.extractCode && (
                      <button
                        type="button"
                        className="hub-code-pill"
                        onClick={() => handleCopyCode(item.id, item.extractCode!)}
                        title="点击复制提取码"
                      >
                        {copiedCodeId === item.id ? <Check size={11} /> : <Copy size={11} />}
                        <span>{item.extractCode}</span>
                      </button>
                    )}

                    <div className="hub-ledger-actions">
                      {primaryAction.kind === 'download' ? (
                        <>
                          <button
                            type="button"
                            className="btn-xs accent"
                            onClick={() =>
                              void onEnqueueDownload({
                                url: item.url,
                                filename: item.title || inferDirectFilename(item.url)
                              })
                            }
                            title="加入内置多线程下载"
                          >
                            <Download size={11.5} />
                            <span>{primaryAction.label}</span>
                          </button>
                          <button
                            type="button"
                            className="icon-btn compact-xs"
                            onClick={() => onOpenExternal(item.url)}
                            title="在外部浏览器打开原链"
                            aria-label="打开原链"
                          >
                            <ArrowUpRight size={13} />
                          </button>
                        </>
                      ) : primaryAction.kind === 'open-share' ? (
                        <button
                          type="button"
                          className="btn-xs accent"
                          onClick={() =>
                            onOpenShare(primaryAction.panId, item.url, item.extractCode)
                          }
                          title="在网盘工作区打开原链"
                        >
                          <ArrowUpRight size={12} />
                          <span>{primaryAction.label}</span>
                        </button>
                      ) : primaryAction.kind === 'open-file' ? (
                        <button
                          type="button"
                          className="btn-xs accent"
                          onClick={() => onOpenPath(primaryAction.localPath)}
                          title="打开本地已下载文件"
                        >
                          <FolderOpen size={12} />
                          <span>{primaryAction.label}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn-xs accent"
                          onClick={() => onSelectPan(primaryAction.panId)}
                          title="打开对应网盘工作区"
                        >
                          <ArrowUpRight size={12} />
                          <span>{primaryAction.label}</span>
                        </button>
                      )}

                      {item.localPath && (
                        <button
                          type="button"
                          className="icon-btn compact-xs"
                          onClick={() => onShowInFolder(item.localPath!)}
                          title="打开本地目录"
                          aria-label="打开本地目录"
                        >
                          <FolderOpen size={13} />
                        </button>
                      )}

                      <button
                        type="button"
                        className={`icon-btn compact-xs${item.pinned ? ' is-pinned' : ''}`}
                        onClick={() => void onToggleLedgerPin(item.id)}
                        title={item.pinned ? '取消收藏' : '收藏并置顶'}
                        aria-label={item.pinned ? '取消收藏' : '收藏并置顶'}
                      >
                        <Bookmark size={13} fill={item.pinned ? 'currentColor' : 'none'} />
                      </button>

                      <button
                        type="button"
                        className="icon-btn compact-xs danger-hover"
                        onClick={() => void onRemoveLedgerItem(item.id)}
                        title="删除此记录"
                        aria-label="删除此记录"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
});
