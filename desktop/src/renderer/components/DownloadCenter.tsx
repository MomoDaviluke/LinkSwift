import { SpeedTrend } from './SpeedTrend';
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown, FileArchive, FileAudio, FileCode, FileImage, FileText, FileVideo,
  List, Rows3, Search, ArrowDownToLine,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Terminal,
  Trash2,
  X
} from 'lucide-react';
import {
  clamp,
  formatBytes,
  formatEta,
  formatSpeed,
  MAX_DOWNLOAD_THREADS,
  sanitizeFilename
} from '../../shared/format';
import { getPanMeta, isHttpUrl } from '../../shared/pans';
import { detectServerSpeedCap, downloadIssueText, formatGigabitDiagnostics, renewalCode } from '../downloadFeedback';
import type {
  AppConfig,
  CommandFormat,
  DownloadStatus,
  DownloadTaskSnapshot,
  EnqueueDownloadInput,
  ExternalPushRequest,
  ExternalPushTarget,
  UpdateTaskUrlInput
} from '../../shared/types';

export interface DownloadCenterProps {
  config: AppConfig | null;
  onDensity: (value: AppConfig['downloadDensity']) => void;
  onOpenLogs: () => void;
  tasks: DownloadTaskSnapshot[];
  totalSpeedBps: number;
  speedHistory: number[];
  onEnqueueDownload: (input: EnqueueDownloadInput) => Promise<DownloadTaskSnapshot | null>;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onRetry: (id: string) => void;
  onUpdateUrl: (input: UpdateTaskUrlInput) => Promise<boolean>;
  onRemove: (id: string, deleteFile?: boolean) => void;
  onClearCompleted: () => void;
  onPushExternal: (req: ExternalPushRequest) => Promise<unknown>;
  onCopyCommand: (
    format: CommandFormat,
    url: string,
    filename: string,
    headers?: Record<string, string>
  ) => void;
  onOpenPath: (targetPath: string) => void;
  onShowInFolder: (targetPath: string) => void;
  onOpenCommandPalette: () => void;
  onReturnToPan: () => void;
}

type FilterKey = 'all' | 'active' | 'paused' | 'completed' | 'issue';
type MenuKind = 'push' | 'copy';

const EXTERNAL_TARGETS: ReadonlyArray<{ target: ExternalPushTarget; label: string }> = [
  { target: 'aria2', label: 'Aria2' },
  { target: 'idm', label: 'IDM' },
  { target: 'bitcomet', label: 'BitComet' },
  { target: 'abdm', label: 'ABDM' }
];

const COMMAND_FORMATS: ReadonlyArray<{ format: CommandFormat; label: string }> = [
  { format: 'curl', label: '复制 curl 命令' },
  { format: 'aria2c', label: '复制 aria2c 命令' },
  { format: 'bitcomet', label: '复制 bc:// 链接' }
];

function isActiveGroup(status: DownloadStatus): boolean {
  return (
    status === 'queued' ||
    status === 'probing' ||
    status === 'downloading' ||
    status === 'merging'
  );
}

function isIssueGroup(status: DownloadStatus): boolean {
  return status === 'error' || status === 'expired' || status === 'canceled';
}

function getStatusBadge(status: DownloadStatus, errorMessage?: string): {
  label: string;
  tone: 'ok' | 'accent' | 'warn' | 'danger' | 'muted';
} {
  switch (status) {
    case 'downloading':
      return { label: '下载中', tone: 'accent' };
    case 'probing':
      return { label: '探测直链', tone: 'accent' };
    case 'merging':
      return { label: '合并分片', tone: 'accent' };
    case 'queued':
      return { label: '排队中', tone: 'muted' };
    case 'paused':
      return { label: '已暂停', tone: 'muted' };
    case 'completed':
      return { label: '已完成', tone: 'ok' };
    case 'expired':
      return { label: renewalCode(errorMessage) === '403' ? '访问受限' : '链接已过期', tone: 'warn' };
    case 'error':
      return { label: '下载异常', tone: 'danger' };
    case 'canceled':
      return { label: '已取消', tone: 'muted' };
  }
}

function deriveFilenameFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const seg = parsed.pathname.split('/').filter(Boolean).pop();
    if (seg) {
      return sanitizeFilename(decodeURIComponent(seg), 'download.bin');
    }
  } catch {
    // Fallback below
  }
  return 'download.bin';
}

function getFileIcon(filename: string) {
  const dot = filename.lastIndexOf('.');
  const ext = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : '';
  if (/^(zip|rar|7z|tar|gz|xz|bz2|iso|dmg)$/.test(ext)) return FileArchive;
  if (/^(mp4|mkv|avi|mov|wmv|flv|webm|m4v)$/.test(ext)) return FileVideo;
  if (/^(mp3|flac|wav|aac|ogg|m4a|wma)$/.test(ext)) return FileAudio;
  if (/^(png|jpe?g|gif|webp|svg|bmp|ico|heic)$/.test(ext)) return FileImage;
  if (/^(exe|msi|apk|deb|rpm|appimage|js|ts|tsx|py|go|rs|java|json|yaml|yml|sh|bat|ps1)$/.test(ext)) return FileCode;
  return FileText;
}

export function DownloadCenter({
  config, onDensity, onOpenLogs,
  tasks,
  totalSpeedBps,
  speedHistory,
  onEnqueueDownload,
  onPause,
  onResume,
  onRetry,
  onUpdateUrl,
  onRemove,
  onClearCompleted,
  onPushExternal,
  onCopyCommand,
  onOpenPath,
  onShowInFolder,
  onOpenCommandPalette,
  onReturnToPan
}: DownloadCenterProps) {
  const [filter, setFilter] = useState<FilterKey>('all');
  const [newFormOpen, setNewFormOpen] = useState(false);
  const [newUrl, setNewUrl] = useState('');
  const [newFilename, setNewFilename] = useState('');
  const [newThreads, setNewThreads] = useState<number>(config?.defaultThreads ?? 16);
  const [submitting, setSubmitting] = useState(false);

  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [expanded, setExpanded] = useState<string | null>(null);
  const density = config?.downloadDensity ?? 'standard';
  const toggle = useCallback((id: string) => setExpanded(prev => prev === id ? null : id), []);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollState, setScrollState] = useState({ scrollTop: 0, viewportHeight: 600 });

  useEffect(() => {
    if (config?.defaultThreads) {
      setNewThreads(config.defaultThreads);
    }
  }, [config?.defaultThreads]);

  const matches = useMemo(() => {
    const term = deferredQuery.trim().toLowerCase();
    return term ? tasks.filter(t => t.filename.toLowerCase().includes(term)
      || (t.panId ? getPanMeta(t.panId).name : '直链').toLowerCase().includes(term)) : tasks;
  }, [tasks, deferredQuery]);

  const counts = useMemo(() => {
    let active = 0, paused = 0;
    let completed = 0;
    let issue = 0;
    for (const task of matches) {
      if (isActiveGroup(task.status)) active += 1;
      else if (task.status === 'paused') paused++;
      else if (task.status === 'completed') completed += 1;
      else if (isIssueGroup(task.status)) issue += 1;
    }
    return { all: matches.length, active, paused, completed, issue };
  }, [matches]);

  const completedCount = useMemo(
    () => deferredQuery.trim() === '' ? counts.completed : tasks.reduce((n, t) => n + Number(t.status === 'completed'), 0),
    [deferredQuery, counts.completed, tasks]
  );

  const filteredTasks = useMemo(() => {
    if (filter === 'all') return matches;
    if (filter === 'active') return matches.filter((t) => isActiveGroup(t.status));
    if (filter === 'paused') return matches.filter(t => t.status === 'paused');
    if (filter === 'completed') return matches.filter((t) => t.status === 'completed');
    return matches.filter((t) => isIssueGroup(t.status));
  }, [matches, filter]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let rafId = 0;
    const syncScroll = () => {
      rafId = 0;
      const nextTop = el.scrollTop;
      const nextHeight = el.clientHeight || 600;
      setScrollState((prev) =>
        prev.scrollTop === nextTop && prev.viewportHeight === nextHeight
          ? prev
          : { scrollTop: nextTop, viewportHeight: nextHeight }
      );
    };
    const onScroll = () => {
      if (!rafId) rafId = window.requestAnimationFrame(syncScroll);
    };
    syncScroll();
    el.addEventListener('scroll', onScroll, { passive: true });
    const observer = new ResizeObserver(onScroll);
    observer.observe(el);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      el.removeEventListener('scroll', onScroll);
      observer.disconnect();
    };
  }, [filteredTasks.length > 0]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = 0;
    setScrollState((prev) => (prev.scrollTop === 0 ? prev : { ...prev, scrollTop: 0 }));
  }, [filter, deferredQuery]);

  const rowHeight = density === 'compact' ? 47 : 64;
  const shouldVirtualize = filteredTasks.length > VIRTUAL_THRESHOLD;
  const { visibleTasks, topSpacerPx, bottomSpacerPx } = useMemo(() => {
    if (!shouldVirtualize) {
      return { visibleTasks: filteredTasks, topSpacerPx: 0, bottomSpacerPx: 0 };
    }
    const startIndex = Math.max(0, Math.floor(scrollState.scrollTop / rowHeight) - VIRTUAL_OVERSCAN);
    const visibleCount = Math.ceil(Math.max(scrollState.viewportHeight, 300) / rowHeight) + VIRTUAL_OVERSCAN * 2;
    const endIndex = Math.min(filteredTasks.length, startIndex + visibleCount);
    return {
      visibleTasks: filteredTasks.slice(startIndex, endIndex),
      topSpacerPx: startIndex * rowHeight,
      bottomSpacerPx: (filteredTasks.length - endIndex) * rowHeight
    };
  }, [filteredTasks, shouldVirtualize, scrollState.scrollTop, scrollState.viewportHeight, rowHeight]);

  const trimmedNewUrl = newUrl.trim();
  const canSubmitNew = isHttpUrl(trimmedNewUrl) && !submitting;

  const handleCreateDownload = async () => {
    if (!canSubmitNew) return;
    setSubmitting(true);
    try {
      const threads = clamp(Math.round(newThreads || 8), 1, MAX_DOWNLOAD_THREADS);
      const created = await onEnqueueDownload({
        url: trimmedNewUrl,
        filename: newFilename.trim() || undefined,
        threads
      });
      if (created) {
        setNewUrl('');
        setNewFilename('');
        setNewFormOpen(false);
        setQuery('');
        setFilter('all');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handlePushNewExternal = async (target: ExternalPushTarget) => {
    if (!isHttpUrl(trimmedNewUrl)) return;
    const filename = newFilename.trim()
      ? sanitizeFilename(newFilename.trim())
      : deriveFilenameFromUrl(trimmedNewUrl);
    await onPushExternal({
      target,
      url: trimmedNewUrl,
      filename,
      dir: config?.downloadDir
    });
  };

  return (
    <section className="downloads view-enter" data-density={density} aria-label="下载中心">
      <div className="download-tools">
        <div className="total-speed" title="当前总下载速度">
          <span className="speed-icon-badge" data-active={totalSpeedBps > 0 ? 'true' : 'false'}>
            <ArrowDownToLine size={16} strokeWidth={2.2} />
          </span>
          {formatSpeed(totalSpeedBps)}
        </div>
        <SpeedTrend samples={speedHistory}/>
        <div className="density" role="group" aria-label="列表密度">
          {(['standard', 'compact'] as const).map(mode => (
            <button type="button" key={mode} data-density-option={mode}
              aria-pressed={density === mode} disabled={!config} onClick={() => onDensity(mode)}>
              {mode === 'standard' ? <Rows3 size={14}/> : <List size={14}/>}
              {mode === 'standard' ? '标准' : '紧凑'}
            </button>
          ))}
        </div>
          <button
            type="button"
            className={newFormOpen ? 'btn-soft active' : 'btn-cta'}
            onClick={() => setNewFormOpen((v) => !v)}
          >
            {newFormOpen ? <X size={13} /> : <Plus size={13.5} />}
            <span>{newFormOpen ? '收起表单' : '新建直链'}</span>
          </button>
      </div>
      <div className="toolbar-row">
        <div className="tabs-mini" role="tablist" aria-label="任务筛选">
          {(
            [
              { key: 'all', label: '全部', count: counts.all },
              { key: 'active', label: '进行中', count: counts.active },
              { key: 'paused', label: '已暂停', count: counts.paused },
              { key: 'completed', label: '已完成', count: counts.completed },
              { key: 'issue', label: '异常', count: counts.issue }
            ] as const
          ).map((tab) => (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={filter === tab.key}
              className={filter === tab.key ? 'on' : undefined}
              onClick={() => setFilter(tab.key)}
            >
              <span>{tab.label}</span>
              <span className="tab-cnt">{tab.count}</span>
            </button>
          ))}
        </div>
        <label className="task-search">
          <Search size={15} />
          <input type="search" aria-label="搜索任务" placeholder="搜索文件或网盘" value={query}
            onChange={event => setQuery(event.target.value)} />
        </label>
      </div>
      {/* Inline New Direct Link Form */}
      {newFormOpen && (
        <div className="new-task-panel">
          <div className="new-task-grid">
            <div className="field-group">
              <label className="field-label" htmlFor="ls-new-url">
                <span>直链地址 (HTTP / HTTPS)</span>
              </label>
              <input
                id="ls-new-url"
                type="url"
                className="text-input mono"
                placeholder="https://example.com/path/file.iso"
                value={newUrl}
                onChange={(e) => setNewUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && canSubmitNew) {
                    void handleCreateDownload();
                  }
                }}
                autoFocus
              />
            </div>

            <div className="field-group">
              <label className="field-label" htmlFor="ls-new-name">
                <span>文件名（可选）</span>
              </label>
              <input
                id="ls-new-name"
                type="text"
                className="text-input"
                placeholder="留空自动识别"
                value={newFilename}
                onChange={(e) => setNewFilename(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && canSubmitNew) {
                    void handleCreateDownload();
                  }
                }}
              />
            </div>

            <div className="field-group">
              <label className="field-label" htmlFor="ls-new-threads">
                <span>分片线程 (1–{MAX_DOWNLOAD_THREADS})</span>
              </label>
              <input
                id="ls-new-threads"
                type="number"
                min={1}
                max={MAX_DOWNLOAD_THREADS}
                className="text-input mono"
                value={newThreads}
                onChange={(e) =>
                  setNewThreads(clamp(Number(e.target.value) || 1, 1, MAX_DOWNLOAD_THREADS))
                }
              />
            </div>
          </div>

          <div className="new-task-foot">
            <div className="push-strip">
              <span className="push-label">推送到外部：</span>
              {EXTERNAL_TARGETS.map((item) => (
                <button
                  key={item.target}
                  type="button"
                  className="btn-xs"
                  disabled={!isHttpUrl(trimmedNewUrl)}
                  onClick={() => void handlePushNewExternal(item.target)}
                >
                  <Send size={11} />
                  {item.label}
                </button>
              ))}
            </div>

            <div className="toolbar-actions">
              <button
                type="button"
                className="btn-soft"
                onClick={() => setNewFormOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn-cta"
                disabled={!canSubmitNew}
                onClick={() => void handleCreateDownload()}
              >
                <Download size={13} />
                <span>{submitting ? '正在创建…' : '高速引擎下载'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <div ref={scrollRef} className="task-scroll">
      {/* Task Cards or Empty State */}
      {filteredTasks.length === 0 ? (
        <div className="empty-state">
          <div className="empty-icon">
            <Download size={20} strokeWidth={1.9} />
          </div>
          <div className="empty-title">
            {tasks.length === 0 ? '下载队列还是空的' : '当前筛选下没有匹配任务'}
          </div>
          <div className="empty-desc">
            {tasks.length === 0
              ? '在任意网盘页面点击 LinkSwift 直链下载，或按 Ctrl+K 粘贴分享口令 / HTTP 直链即可开始多线程高速下载。'
              : '试试其他关键词，或切换上方的状态筛选。'}
          </div>
          <div className="toolbar-actions toolbar-actions-top">
            <button
              type="button"
              className="btn-cta"
              onClick={() => setNewFormOpen(true)}
            >
              <Plus size={13.5} />
              新建直链任务
            </button>
            <button type="button" className="btn-soft" onClick={onOpenCommandPalette}>
              按 Ctrl+K 粘贴链接
            </button>
            <button type="button" className="btn-soft" onClick={onReturnToPan}>
              前往网盘
            </button>
          </div>
        </div>
      ) : (
        <div className="task-list" data-total-count={filteredTasks.length}>
          <div className="task-grid task-head">
            <span>文件 / 来源</span><span>进度</span><span>速度</span><span>剩余 / 耗时</span><span>操作</span>
          </div>
          {topSpacerPx > 0 && <div style={{ height: topSpacerPx }} aria-hidden="true" />}
          {visibleTasks.map(task => (
            <TaskRow key={task.id} task={task} expanded={expanded === task.id} toggle={toggle}
              onPause={onPause} onResume={onResume} onRetry={onRetry} onRemove={onRemove}
              onUpdateUrl={onUpdateUrl}
              onCopyCommand={onCopyCommand} onPushExternal={onPushExternal}
              onOpenPath={onOpenPath} onShowInFolder={onShowInFolder} />
          ))}
          {bottomSpacerPx > 0 && <div style={{ height: bottomSpacerPx }} aria-hidden="true" />}
        </div>
      )}
      </div>
      <footer className="download-footer">
        <span>{filteredTasks.length} 项</span>
        <button className="btn-xs" title={config?.downloadDir} disabled={!config}
          onClick={() => config && onOpenPath(config.downloadDir)}><FolderOpen size={14}/>保存目录</button>
        <button className="btn-xs" onClick={onOpenLogs}><FileText size={14}/>下载日志</button>
          <button
            type="button"
            className="btn-soft"
            disabled={!completedCount}
            onClick={() => {
              if (window.confirm(`清空全部 ${completedCount} 条已完成记录？本地文件将保留，清空后无法恢复记录。`)) onClearCompleted();
            }}
          >
            <Trash2 size={13} />
            <span>清空全部已完成记录</span>
          </button>
      </footer>
    </section>
  );
}

const VIRTUAL_THRESHOLD = 60;
const VIRTUAL_OVERSCAN = 8;

function displayTime(seconds: number | null) {
  if (seconds != null && seconds >= 0 && seconds < 1) return '不足1秒';
  return formatEta(seconds).replace('h ', '时').replace('m ', '分').replace('m', '分').replace('s', '秒');
}

type TaskRowProps = Pick<DownloadCenterProps, 'onPause' | 'onResume' | 'onRetry' | 'onRemove' |
  'onUpdateUrl' | 'onCopyCommand' | 'onPushExternal' | 'onOpenPath' | 'onShowInFolder'> & {
  task: DownloadTaskSnapshot;
  expanded: boolean;
  toggle: (id: string) => void;
};

const TaskRow = memo(function TaskRow({
  task, expanded, toggle, onPause, onResume, onRetry, onRemove, onUpdateUrl,
  onCopyCommand, onPushExternal, onOpenPath, onShowInFolder
}: TaskRowProps) {
  const [openMenu, setOpenMenu] = useState<MenuKind | null>(null);
  const [renewValue, setRenewValue] = useState('');
  const [renewBusy, setRenewBusy] = useState(false);
  useEffect(() => {
    if (!openMenu) return;
    if (!expanded) { setOpenMenu(null); return; }
    const close = (e: PointerEvent) => {
      if (!(e.target instanceof Element && e.target.closest('.dropdown-wrap'))) setOpenMenu(null);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [expanded, openMenu]);
  const toggleMenu = (kind: MenuKind) => setOpenMenu(prev => prev === kind ? null : kind);
  const handleRenewSubmit = async () => {
    const nextUrl = renewValue.trim();
    if (!isHttpUrl(nextUrl) || renewBusy) return;
    setRenewBusy(true);
    try {
      const ok = await onUpdateUrl({ id: task.id, url: nextUrl });
      if (ok) {
        setRenewValue('');
      }
    } finally {
      setRenewBusy(false);
    }
  };
  const statusInfo = getStatusBadge(task.status, task.errorMessage);
  const panMeta = task.panId ? getPanMeta(task.panId) : null;
  const pct =
    task.status === 'completed'
      ? 100
      : task.totalBytes > 0
        ? clamp((task.downloadedBytes / task.totalBytes) * 100, 0, 99.9)
        : 0;
  const pctText =
    task.totalBytes > 0 || task.status === 'completed' ? `${pct.toFixed(1)}%` : '--';

  const effectiveUrl = task.finalUrl || task.url;
  const size = formatBytes(task.downloadedBytes) +
    (task.totalBytes > 0 ? ' / ' + formatBytes(task.totalBytes) : '');
  const ext = task.filename.lastIndexOf('.');
  const isSplitName = ext > 0 && task.filename.length - ext <= 10;
  const elapsed = task.status === 'completed' && task.completedAt && task.completedAt > task.createdAt
    ? (task.completedAt - task.createdAt) / 1000 : 0;
  const eta = task.status === 'downloading' ? displayTime(task.etaSeconds) : elapsed ? displayTime(elapsed) : '—';
  const speed = task.status === 'downloading' ? formatSpeed(task.speedBps)
    : elapsed ? '均速 ' + formatSpeed(task.downloadedBytes / elapsed) : '—';
  const summary = elapsed ? '全程均速和耗时包含排队、暂停与重试时间' : undefined;
  const gigabit = expanded ? formatGigabitDiagnostics(task) : null;
  const serverCap = expanded ? detectServerSpeedCap(task) : null;
  const FileIcon = getFileIcon(task.filename);
  return (
    <article className="task-card" data-status={task.status} data-expanded={expanded}>
      <div className="task-grid task-line">
        <button className="task-title-wrap" onClick={() => toggle(task.id)} aria-expanded={expanded}
          title={task.filename}>
          <span className="file-icon" style={{color: panMeta?.accentColor}}><FileIcon size={18}/></span>
          <span className="task-title-meta">
            <span className={isSplitName ? 'task-filename task-filename-split' : 'task-filename'}>{isSplitName ? <><span>{task.filename.slice(0,ext)}</span><span>{task.filename.slice(ext)}</span></> : task.filename}</span>
            <span className="task-submeta">
              <span className={'status-chip ' + statusInfo.tone}>{statusInfo.label}</span>
              <span>{panMeta?.name ?? '直链'}</span>
            </span>
          </span>
        </button>
        <div className="task-progress" title={size}>
          <div className="progress-caption"><span>{size}</span><strong className="task-pct">{pctText}</strong></div>
          <div className="bar-bg" role="progressbar" aria-label="下载进度"
            aria-valuenow={pctText === '--' ? undefined : Number(pct.toFixed(1))}>
            <div className="bar-in" style={{transform: 'scaleX(' + pct / 100 + ')'}}/>
          </div>
        </div>
        <div className="task-speed" title={summary}>
          {speed}
          {eta !== '—' && <small>{elapsed ? '耗时 ' : ''}{eta}</small>}
        </div>
        <span className="task-eta" title={summary}>{eta}</span>
        <div className="task-quick">
          {(task.status === 'downloading' ||
            task.status === 'probing' ||
            task.status === 'queued') && (
            <button
              type="button"
              className="btn-xs"
              onClick={() => onPause(task.id)}
            >
              <Pause size={12} />
              暂停
            </button>
          )}

          {task.status === 'paused' && (
            <button
              type="button"
              className="btn-xs accent"
              onClick={() => onResume(task.id)}
            >
              <Play size={12} />
              继续
            </button>
          )}

          {(task.status === 'error' || task.status === 'canceled') && (
            <button
              type="button"
              className="btn-xs accent"
              onClick={() => onRetry(task.id)}
            >
              <RotateCcw size={12} />
              重试
            </button>
          )}
          {task.status === 'completed' && (
            <button
              type="button"
              className="btn-xs accent"
              onClick={() => onOpenPath(task.targetPath)}
            >
              <ExternalLink size={12} />
              打开文件
            </button>
          )}
          <button
            type="button"
            className="btn-xs danger"
            title={task.status === 'completed' ? '仅移除记录，保留本地文件' : '停止下载并清理临时文件'}
            onClick={() => {
              const message = task.status === 'completed'
                ? '移除「' + task.filename + '」的下载记录？本地文件将保留。'
                : '删除下载任务「' + task.filename + '」？将清理临时文件，已下载的进度无法恢复。';
              if (window.confirm(message)) onRemove(task.id, false);
            }}
          >
            <Trash2 size={12} />
            删除
          </button>
          <button className="details-toggle" aria-label={expanded ? '收起详情' : '展开详情'}
            title="任务详情和更多操作" aria-expanded={expanded} onClick={() => toggle(task.id)}>
            <ChevronDown size={16}/>
          </button>
        </div>
      </div>
      {task.status === 'error' && (
        <div className="task-callout error">
          <span>{downloadIssueText(task)}</span>
        </div>
      )}

      {/* Expired URL Renewal Inline Form */}
      {task.status === 'expired' && (
        <div className="task-callout expired">
          <span>{downloadIssueText(task)}</span>
          <div className="renew-row">
            <input
              type="url"
              className="text-input mono"
              placeholder="粘贴新直链 URL 续传…"
              value={renewValue}
              onChange={(e) => setRenewValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  void handleRenewSubmit();
                }
              }}
            />
            <button
              type="button"
              className="btn-cta"
              disabled={!isHttpUrl(renewValue) || renewBusy}
              onClick={() => void handleRenewSubmit()}
            >
              <RefreshCw size={12.5} />
              <span>{renewBusy ? '续传中…' : '更新直链续传'}</span>
            </button>
          </div>
        </div>
      )}
      {expanded && (
        <section className="transfer-details" onKeyDown={e => {
          if (e.key === 'Escape') openMenu ? setOpenMenu(null) : toggle(task.id);
        }}>
          <div className="diagnostics">
            <span>入口　{task.source === 'script' ? '脚本增强下载' : task.source === 'browser' ? '浏览器接管' : task.source === 'direct' ? '直链' : '未记录'}</span>
            <span>线程上限　{task.threads}</span>
            <span>{task.supportsRange ? '支持分片' : task.status === 'downloading' || task.status === 'completed' ? '单流模式' : '分片待确认'}</span>
            <span>当前连接　{task.liveStreams ?? '—'}</span>
            <span title="上一采样周期内有数据传输的连接数">传输中　{task.transferCount ?? '暂无采样'}</span>
            {task.status === 'downloading' && (
              <span title="当前总速度除以上一采样周期内有数据传输的连接数">
                单连接均速　{task.transferCount ? '约 ' + formatSpeed(task.speedBps / task.transferCount) : '暂无采样'}
              </span>
            )}
            <span>本次重试　{task.retryCount ?? '—'}</span>
            <span>目标并发　{gigabit!.targetThreads}</span>
            <span>边缘节点　{gigabit!.endpointCount}</span>
            <span>风控降档　{gigabit!.throttleCount}</span>
            {serverCap && (
              <span className="diag-cap" title={serverCap.hint}>
                {serverCap.label}
              </span>
            )}
          </div>
          {serverCap && task.status === 'downloading' && (task.throttleCount ?? 0) === 0 && (
            <div className="transfer-hint">{serverCap.hint}</div>
          )}
          {task.segments.length > 0 && (
            <div
              className="seg-grid"
              style={{
                gridTemplateColumns: `repeat(${Math.min(task.segments.length, 16)}, minmax(0, 1fr))`
              }}
              aria-label={`多线程分片进度，共 ${task.segments.length} 个分片`}
            >
              {task.segments.map((seg) => {
                const segLength = Math.max(1, seg.end - seg.start + 1);
                const segPct =
                  seg.state === 'done'
                    ? 100
                    : clamp((seg.downloaded / segLength) * 100, 0, 100);
                return (
                  <div
                    key={seg.index}
                    className={`seg-cell state-${seg.state}`}
                    title={`分片 #${seg.index + 1} · ${seg.state} · ${Math.round(segPct)}% (${formatBytes(seg.downloaded)} / ${formatBytes(segLength)})`}
                  >
                    <div className="seg-fill" style={{ transform: "scaleX(" + segPct / 100 + ")" }} />
                  </div>
                );
              })}
            </div>
          )}
          <div className="task-location">保存位置　{task.saveDir}</div>
          <div className="task-location">任务编号　{task.id}</div>
          <div className="task-actions">
            <div className="task-actions-left">
              {task.status === 'completed' ? (
                <button
                  type="button"
                  className="btn-xs"
                  onClick={() => onShowInFolder(task.targetPath)}
                >
                  <FolderOpen size={12} />
                  所在目录
                </button>
            ) : (
              <button
                type="button"
                className="btn-xs"
                onClick={() => onOpenPath(task.saveDir)}
              >
                <FolderOpen size={12} />
                打开目录
              </button>
            )}
          </div>

          <div className="task-actions-right">
            {/* External Push Menu */}
            <div className="dropdown-wrap">
              <button
                type="button"
                className="btn-xs"
                onClick={() => toggleMenu('push')}
              >
                <Send size={11.5} />
                推送外部
              </button>
              {openMenu === 'push' && (
                <div className="dropdown-menu" onClick={(e) => e.stopPropagation()}>
                  {EXTERNAL_TARGETS.map((item) => (
                    <button
                      key={item.target}
                      type="button"
                      className="dropdown-item"
                      onClick={() => {
                        setOpenMenu(null);
                        void onPushExternal({
                          target: item.target,
                          url: effectiveUrl,
                          filename: task.filename,
                          headers: task.headers,
                          dir: task.saveDir
                        });
                      }}
                    >
                      <span>推送到 {item.label}</span>
                      <Send size={12} />
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Copy Command Menu */}
            <div className="dropdown-wrap">
              <button
                type="button"
                className="btn-xs"
                onClick={() => toggleMenu('copy')}
              >
                <Terminal size={11.5} />
                复制命令
              </button>
              {openMenu === 'copy' && (
                <div className="dropdown-menu" onClick={(e) => e.stopPropagation()}>
                  {COMMAND_FORMATS.map((item) => (
                    <button
                      key={item.format}
                      type="button"
                      className="dropdown-item"
                      onClick={() => {
                        setOpenMenu(null);
                        onCopyCommand(
                          item.format,
                          effectiveUrl,
                          task.filename,
                          task.headers
                        );
                      }}
                    >
                      <span>{item.label}</span>
                      <Copy size={12} />
                    </button>
                  ))}
                </div>
              )}
            </div>

            {task.status === 'completed' && (
              <button type="button" className="btn-xs danger" onClick={() => {
                if (window.confirm('确定移除任务并删除本地文件「' + task.filename + '」？')) onRemove(task.id, true);
              }}>
                <Trash2 size={12} />
                删除记录并删文件
              </button>
            )}
          </div>
        </div>
        </section>
      )}
    </article>
  );
});
