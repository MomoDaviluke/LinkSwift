import { useEffect, useMemo, useState } from 'react';
import {
  Check,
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
import { clamp, formatBytes, formatEta, formatSpeed, sanitizeFilename } from '../../shared/format';
import { getPanMeta, isHttpUrl } from '../../shared/pans';
import { downloadIssueText, renewalCode } from '../downloadFeedback';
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
  tasks: DownloadTaskSnapshot[];
  totalSpeedBps: number;
  activeCount: number;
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

type FilterKey = 'all' | 'active' | 'completed' | 'issue';
type MenuKind = 'push' | 'copy' | 'delete';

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
    status === 'paused' ||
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

export function DownloadCenter({
  config,
  tasks,
  totalSpeedBps,
  activeCount,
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
  const [newThreads, setNewThreads] = useState<number>(config?.defaultThreads ?? 8);
  const [submitting, setSubmitting] = useState(false);

  const [openMenu, setOpenMenu] = useState<{ taskId: string; kind: MenuKind } | null>(null);
  const [renewUrls, setRenewUrls] = useState<Record<string, string>>({});
  const [renewBusyId, setRenewBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (config?.defaultThreads) {
      setNewThreads(config.defaultThreads);
    }
  }, [config?.defaultThreads]);

  useEffect(() => {
    if (!openMenu) return;
    const handleOutside = () => setOpenMenu(null);
    window.addEventListener('click', handleOutside);
    return () => window.removeEventListener('click', handleOutside);
  }, [openMenu]);

  const counts = useMemo(() => {
    let active = 0;
    let completed = 0;
    let issue = 0;
    for (const task of tasks) {
      if (isActiveGroup(task.status)) active += 1;
      else if (task.status === 'completed') completed += 1;
      else if (isIssueGroup(task.status)) issue += 1;
    }
    return { all: tasks.length, active, completed, issue };
  }, [tasks]);

  const filteredTasks = useMemo(() => {
    if (filter === 'all') return tasks;
    if (filter === 'active') return tasks.filter((t) => isActiveGroup(t.status));
    if (filter === 'completed') return tasks.filter((t) => t.status === 'completed');
    return tasks.filter((t) => isIssueGroup(t.status));
  }, [tasks, filter]);

  const trimmedNewUrl = newUrl.trim();
  const canSubmitNew = isHttpUrl(trimmedNewUrl) && !submitting;

  const handleCreateDownload = async () => {
    if (!canSubmitNew) return;
    setSubmitting(true);
    try {
      const threads = clamp(Math.round(newThreads || 8), 1, 16);
      const created = await onEnqueueDownload({
        url: trimmedNewUrl,
        filename: newFilename.trim() || undefined,
        threads
      });
      if (created) {
        setNewUrl('');
        setNewFilename('');
        setNewFormOpen(false);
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

  const handleRenewSubmit = async (taskId: string) => {
    const nextUrl = (renewUrls[taskId] || '').trim();
    if (!isHttpUrl(nextUrl) || renewBusyId === taskId) return;
    setRenewBusyId(taskId);
    try {
      const ok = await onUpdateUrl({ id: taskId, url: nextUrl });
      if (ok) {
        setRenewUrls((prev) => {
          const next = { ...prev };
          delete next[taskId];
          return next;
        });
      }
    } finally {
      setRenewBusyId(null);
    }
  };

  const toggleMenu = (e: React.MouseEvent, taskId: string, kind: MenuKind) => {
    e.stopPropagation();
    setOpenMenu((prev) =>
      prev && prev.taskId === taskId && prev.kind === kind ? null : { taskId, kind }
    );
  };

  return (
    <div className="scroll-view view-enter">
      {/* KPI Summary Strip */}
      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">
            <span>实时总速率</span>
            <span className={`status-chip ${activeCount > 0 ? 'accent' : 'muted'}`}>
              {activeCount > 0 ? `${activeCount} 并发` : '待命'}
            </span>
          </div>
          <div className={`kpi-value${totalSpeedBps > 0 ? ' accent' : ''}`}>
            {formatSpeed(totalSpeedBps)}
          </div>
          <div className="kpi-sub">
            内置多线程分片引擎 · 默认 {config?.defaultThreads ?? 8} 线程
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>队列概览</span>
            <span className={`status-chip ${counts.issue > 0 ? 'warn' : 'ok'}`}>
              {counts.issue > 0 ? `${counts.issue} 异常` : '运行平稳'}
            </span>
          </div>
          <div className="kpi-value">
            {counts.completed} / {counts.all}
          </div>
          <div className="kpi-sub">
            已完成 {counts.completed} · 活跃/暂停 {counts.active} · 异常 {counts.issue}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>默认保存目录</span>
            {config?.downloadDir && (
              <button
                type="button"
                className="btn-xs"
                onClick={() => onOpenPath(config.downloadDir)}
                title="打开默认下载目录"
              >
                <FolderOpen size={12} />
                打开
              </button>
            )}
          </div>
          <div className="kpi-value path-val" title={config?.downloadDir || ''}>
            {config?.downloadDir || '加载中…'}
          </div>
          <div className="kpi-sub">可在偏好设置中更改默认保存位置</div>
        </div>
      </div>

      {/* Filter & Toolbar */}
      <div className="toolbar-row">
        <div className="tabs-mini" role="tablist" aria-label="任务筛选">
          {(
            [
              { key: 'all', label: '全部', count: counts.all },
              { key: 'active', label: '下载中', count: counts.active },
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

        <div className="toolbar-actions">
          <button
            type="button"
            className={newFormOpen ? 'btn-soft active' : 'btn-cta'}
            onClick={() => setNewFormOpen((v) => !v)}
          >
            {newFormOpen ? <X size={13} /> : <Plus size={13.5} />}
            <span>{newFormOpen ? '收起表单' : '新建直链'}</span>
          </button>
          <button
            type="button"
            className="btn-soft"
            disabled={counts.completed === 0}
            onClick={onClearCompleted}
          >
            <Trash2 size={13} />
            <span>清空已完成</span>
          </button>
        </div>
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
                <span>分片线程 (1–16)</span>
              </label>
              <input
                id="ls-new-threads"
                type="number"
                min={1}
                max={16}
                className="text-input mono"
                value={newThreads}
                onChange={(e) => setNewThreads(clamp(Number(e.target.value) || 1, 1, 16))}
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
              : '切换上方筛选标签可查看其他状态的下载任务。'}
          </div>
          <div className="toolbar-actions" style={{ marginTop: 4 }}>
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
        <div className="task-list">
          {filteredTasks.map((task) => {
            const statusInfo = getStatusBadge(task.status, task.errorMessage);
            const panMeta = task.panId ? getPanMeta(task.panId) : null;
            const pct =
              task.status === 'completed'
                ? 100
                : task.totalBytes > 0
                  ? clamp((task.downloadedBytes / task.totalBytes) * 100, 0, 100)
                  : 0;
            const pctText =
              task.totalBytes > 0 || task.status === 'completed' ? `${pct.toFixed(1)}%` : '--';

            const cardClass = [
              'task-card',
              task.status === 'paused' ? 'is-paused' : '',
              task.status === 'completed' ? 'is-completed' : '',
              task.status === 'error' ? 'is-error' : '',
              task.status === 'expired' ? 'is-expired' : ''
            ]
              .filter(Boolean)
              .join(' ');

            const barClass = [
              'bar-in',
              task.status === 'downloading' ||
              task.status === 'probing' ||
              task.status === 'merging'
                ? 'is-active'
                : '',
              task.status === 'completed' ? 'is-completed' : '',
              task.status === 'expired' ? 'is-warn' : '',
              task.status === 'error' ? 'is-danger' : ''
            ]
              .filter(Boolean)
              .join(' ');

            const effectiveUrl = task.finalUrl || task.url;
            const renewValue = renewUrls[task.id] ?? '';
            const isPushOpen = openMenu?.taskId === task.id && openMenu.kind === 'push';
            const isCopyOpen = openMenu?.taskId === task.id && openMenu.kind === 'copy';
            const isDeleteOpen = openMenu?.taskId === task.id && openMenu.kind === 'delete';

            return (
              <article key={task.id} className={cardClass}>
                <div className="task-top">
                  <div className="task-title-wrap">
                    <span
                      className="d-badge"
                      style={{
                        backgroundColor: panMeta
                          ? `${panMeta.accentColor}1c`
                          : 'var(--accent-soft)',
                        color: panMeta ? panMeta.accentColor : 'var(--accent-ink)'
                      }}
                      title={panMeta ? `来源：${panMeta.name}` : '直链任务'}
                    >
                      {panMeta ? (
                        <span
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: '50%',
                            backgroundColor: panMeta.accentColor
                          }}
                        />
                      ) : (
                        <Download size={12} strokeWidth={2.2} />
                      )}
                    </span>

                    <div className="task-title-meta">
                      <div className="task-filename" title={task.filename}>
                        {task.filename}
                      </div>
                      <div className="task-submeta">
                        <span className={`status-chip ${statusInfo.tone}`}>
                          {statusInfo.label}
                        </span>
                        {panMeta && <span>{panMeta.name}</span>}
                        <span>
                          {task.totalBytes > 0
                            ? `${formatBytes(task.downloadedBytes)} / ${formatBytes(task.totalBytes)}`
                            : formatBytes(task.downloadedBytes)}
                        </span>
                        <span>
                          {task.threads} 线程 · {task.supportsRange ? 'Range 并发' : '单流模式'}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="task-metrics">
                    {task.status === 'downloading' && (
                      <>
                        <span className="task-speed">{formatSpeed(task.speedBps)}</span>
                        <span>ETA {formatEta(task.etaSeconds)}</span>
                      </>
                    )}
                    <span className="task-pct">{pctText}</span>
                  </div>
                </div>

                {/* Primary Progress Bar */}
                <div className="bar-bg">
                  <div className={barClass} style={{ width: `${pct}%` }} />
                </div>

                {/* Multi-Thread Segment Visualization Grid */}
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
                          <div className="seg-fill" style={{ width: `${segPct}%` }} />
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Error Notice */}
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
                        onChange={(e) =>
                          setRenewUrls((prev) => ({ ...prev, [task.id]: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            void handleRenewSubmit(task.id);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="btn-cta"
                        disabled={!isHttpUrl(renewValue) || renewBusyId === task.id}
                        onClick={() => void handleRenewSubmit(task.id)}
                      >
                        <RefreshCw size={12.5} />
                        <span>{renewBusyId === task.id ? '续传中…' : '更新直链续传'}</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* Task Action Strip */}
                <div className="task-actions">
                  <div className="task-actions-left">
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

                    {task.status === 'completed' ? (
                      <>
                        <button
                          type="button"
                          className="btn-xs accent"
                          onClick={() => onOpenPath(task.targetPath)}
                        >
                          <ExternalLink size={12} />
                          打开文件
                        </button>
                        <button
                          type="button"
                          className="btn-xs"
                          onClick={() => onShowInFolder(task.targetPath)}
                        >
                          <FolderOpen size={12} />
                          所在目录
                        </button>
                      </>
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
                        onClick={(e) => toggleMenu(e, task.id, 'push')}
                      >
                        <Send size={11.5} />
                        推送外部
                      </button>
                      {isPushOpen && (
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
                        onClick={(e) => toggleMenu(e, task.id, 'copy')}
                      >
                        <Terminal size={11.5} />
                        复制命令
                      </button>
                      {isCopyOpen && (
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

                    {/* Delete Menu */}
                    <div className="dropdown-wrap">
                      <button
                        type="button"
                        className="btn-xs danger"
                        onClick={(e) => toggleMenu(e, task.id, 'delete')}
                      >
                        <Trash2 size={11.5} />
                        删除
                      </button>
                      {isDeleteOpen && (
                        <div className="dropdown-menu" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className="dropdown-item"
                            onClick={() => {
                              setOpenMenu(null);
                              onRemove(task.id, false);
                            }}
                          >
                            <span>仅移除任务记录</span>
                            <Check size={12} />
                          </button>
                          <button
                            type="button"
                            className="dropdown-item danger"
                            onClick={() => {
                              setOpenMenu(null);
                              onRemove(task.id, true);
                            }}
                          >
                            <span>删除记录并删文件</span>
                            <Trash2 size={12} />
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
