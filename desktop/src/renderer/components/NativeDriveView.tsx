import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  File as FileIcon,
  Folder,
  FolderDown,
  FolderOpen,
  Globe,
  HardDrive,
  KeyRound,
  Link2,
  Loader2,
  LogOut,
  Pencil,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  X
} from 'lucide-react';
import { formatBytes } from '../../shared/format';
import { detectShareLink } from '../../shared/pans';
import type {
  DriverAuthStatus,
  DriverCapabilities,
  NativeBreadcrumb,
  NativeFileEntry,
  PanId,
  ToastMessage
} from '../../shared/types';
import {
  computeSelectedTotalBytes,
  driverUsesDirId,
  getSelectedDownloadableEntries,
  mergePaginatedEntries,
  normalizeBreadcrumbDirId,
  popBreadcrumbTo,
  pushDirBreadcrumb,
  removeFolderJob,
  selectAllDownloadable,
  toggleEntrySelection,
  updateFolderJobProgress,
  upsertFolderJob,
  type FolderJobMap
} from '../nativeDriveHelpers';

export interface NativeDriveViewProps {
  driverId: string;
  title: string;
  accentColor?: string;
  panId?: PanId;
  capabilities: DriverCapabilities;
  hasCompatMode?: boolean;
  onSwitchToCompat?: () => void;
  onEditMount?: () => void;
  onShowToast: (toast: Omit<ToastMessage, 'id'>) => void;
  onEnqueued?: () => void;
  refreshKey?: string | number;
}

type OrderBy = 'name' | 'time' | 'size';
type OrderDir = 'asc' | 'desc';

const DEFAULT_ROOT_CRUMB: NativeBreadcrumb = { label: '全部文件', path: '/' };
const AUTH_ERROR_RE = /登录|授权|过期|凭据|认证|401|未找到可复用/;

function formatEntryTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return '—';
  }
  const ms = timestamp < 1e12 ? timestamp * 1000 : timestamp;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return '—';
  }
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

function toSafeMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) {
    return err.message;
  }
  if (typeof err === 'string' && err.trim()) {
    return err;
  }
  return fallback;
}

export function NativeDriveView({
  driverId,
  title,
  accentColor = '#2f5cf5',
  panId,
  capabilities,
  hasCompatMode = false,
  onSwitchToCompat,
  onEditMount,
  onShowToast,
  onEnqueued,
  refreshKey
}: NativeDriveViewProps) {
  const requiresAuth =
    capabilities.authKind === 'oauth' ||
    capabilities.authKind === 'cookie' ||
    capabilities.authKind === 'token';
  const isShareOnly = capabilities.shareResolve && !capabilities.browse;

  const [authChecking, setAuthChecking] = useState(requiresAuth);
  const [authStatus, setAuthStatus] = useState<DriverAuthStatus | null>(
    requiresAuth ? null : { authenticated: true, mode: 'native' }
  );
  const [authenticating, setAuthenticating] = useState(false);

  const [items, setItems] = useState<NativeFileEntry[]>([]);
  const [breadcrumbs, setBreadcrumbs] = useState<NativeBreadcrumb[]>([DEFAULT_ROOT_CRUMB]);
  const [currentPath, setCurrentPath] = useState('/');
  const [currentDirId, setCurrentDirId] = useState<string | undefined>(undefined);
  const [hasMore, setHasMore] = useState(false);
  const [nextPage, setNextPage] = useState<number | undefined>(undefined);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);

  const [searchInput, setSearchInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [orderBy, setOrderBy] = useState<OrderBy>('name');
  const [orderDir, setOrderDir] = useState<OrderDir>('asc');

  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [downloadBusyIds, setDownloadBusyIds] = useState<Set<string>>(() => new Set());
  const [batchDownloading, setBatchDownloading] = useState(false);
  const [folderBusyIds, setFolderBusyIds] = useState<Set<string>>(() => new Set());
  const [folderJobs, setFolderJobs] = useState<FolderJobMap>({});
  const [folderResult, setFolderResult] = useState<{
    folderName: string;
    ok: boolean;
    text: string;
    warnings: string[];
  } | null>(null);

  // Share-resolve mode (e.g. Lanzou)
  const [shareUrl, setShareUrl] = useState('');
  const [sharePassword, setSharePassword] = useState('');
  const [shareTitle, setShareTitle] = useState('');
  const [shareKind, setShareKind] = useState<
    'idle' | 'file' | 'folder' | 'password_required' | 'browser_required'
  >('idle');
  const [resolvingShare, setResolvingShare] = useState(false);

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const driverIdRef = useRef(driverId);
  driverIdRef.current = driverId;
  const breadcrumbsRef = useRef(breadcrumbs);
  breadcrumbsRef.current = breadcrumbs;
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;
  const currentDirIdRef = useRef(currentDirId);
  currentDirIdRef.current = currentDirId;
  const orderByRef = useRef(orderBy);
  orderByRef.current = orderBy;
  const orderDirRef = useRef(orderDir);
  orderDirRef.current = orderDir;
  const activeQueryRef = useRef(activeQuery);
  activeQueryRef.current = activeQuery;
  const preSearchBreadcrumbsRef = useRef<NativeBreadcrumb[] | null>(null);
  const sharePwdInputRef = useRef<HTMLInputElement | null>(null);
  const selectAllRef = useRef<HTMLInputElement | null>(null);
  const folderJobsRef = useRef(folderJobs);
  folderJobsRef.current = folderJobs;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const api = window.linkswift;
    if (!api?.onFolderDownloadProgress) return;
    return api.onFolderDownloadProgress((progress) => {
      if (!mountedRef.current) return;
      setFolderJobs((prev) => updateFolderJobProgress(prev, progress));
    });
  }, []);

  const loadDirectory = useCallback(
    async (opts: {
      path?: string;
      dirId?: string;
      query?: string;
      orderBy?: OrderBy;
      orderDir?: OrderDir;
      page?: number;
      cursor?: string;
      append?: boolean;
      overrideBreadcrumbs?: NativeBreadcrumb[];
    }) => {
      const api = window.linkswift?.driver;
      if (!api) return;
      const targetDriverId = driverIdRef.current;
      const targetPath = opts.path ?? currentPathRef.current;
      const targetDirId = opts.dirId;
      const targetQuery = opts.query ?? activeQueryRef.current;
      const targetOrderBy = opts.orderBy ?? orderByRef.current;
      const targetOrderDir = opts.orderDir ?? orderDirRef.current;
      const append = Boolean(opts.append);

      const seq = ++reqSeqRef.current;
      if (append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
        setError(null);
        setSelectedIds(new Set());
        setHasMore(false);
        setNextPage(undefined);
        setNextCursor(undefined);
      }

      try {
        const result = await api.listDir(targetDriverId, {
          path: targetPath,
          ...(targetDirId ? { dirId: targetDirId } : {}),
          ...(opts.page ? { page: opts.page } : {}),
          ...(opts.cursor ? { cursor: opts.cursor } : {}),
          ...(targetQuery ? { query: targetQuery } : {}),
          orderBy: targetOrderBy,
          orderDir: targetOrderDir
        });
        if (!mountedRef.current || reqSeqRef.current !== seq || driverIdRef.current !== targetDriverId) {
          return;
        }

        if (append) {
          setItems((prev) => mergePaginatedEntries(prev, result.items));
        } else {
          setItems(result.items);
          if (!targetQuery) {
            setCurrentPath(result.path || targetPath || '/');
            setCurrentDirId(targetDirId ?? result.dirId);
          }
          if (opts.overrideBreadcrumbs && opts.overrideBreadcrumbs.length > 0) {
            const isDefaultRootPlaceholder =
              opts.overrideBreadcrumbs.length === 1 &&
              opts.overrideBreadcrumbs[0] === DEFAULT_ROOT_CRUMB;
            if (
              isDefaultRootPlaceholder &&
              !targetQuery &&
              !targetDirId &&
              result.breadcrumbs &&
              result.breadcrumbs.length > 0
            ) {
              setBreadcrumbs(result.breadcrumbs);
            } else {
              setBreadcrumbs(opts.overrideBreadcrumbs);
            }
          } else if (targetQuery) {
            setBreadcrumbs([
              DEFAULT_ROOT_CRUMB,
              { label: `搜索：“${targetQuery}”`, path: targetPath }
            ]);
          } else if (result.breadcrumbs && result.breadcrumbs.length > 0) {
            setBreadcrumbs(result.breadcrumbs);
          } else {
            setBreadcrumbs([DEFAULT_ROOT_CRUMB]);
          }
        }
        setHasMore(Boolean(result.hasMore));
        setNextPage(result.nextPage);
        setNextCursor(result.nextCursor);
        setError(null);
      } catch (err) {
        if (!mountedRef.current || reqSeqRef.current !== seq || driverIdRef.current !== targetDriverId) {
          return;
        }
        const message = toSafeMessage(err, '读取目录失败，请稍后重试');
        setError(message);
        if (!append) {
          setItems([]);
          setHasMore(false);
          setNextPage(undefined);
          setNextCursor(undefined);
        }
      } finally {
        if (mountedRef.current && reqSeqRef.current === seq) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    []
  );

  // Reset state cleanly on driverId switch and hydrate auth / root directory
  useEffect(() => {
    const seq = ++reqSeqRef.current;
    setItems([]);
    setBreadcrumbs([DEFAULT_ROOT_CRUMB]);
    setCurrentPath('/');
    setCurrentDirId(undefined);
    setHasMore(false);
    setNextPage(undefined);
    setNextCursor(undefined);
    setSelectedIds(new Set());
    setDownloadBusyIds(new Set());
    setBatchDownloading(false);
    setFolderBusyIds(new Set());
    setFolderJobs({});
    folderJobsRef.current = {};
    setFolderResult(null);
    setSearchInput('');
    setActiveQuery('');
    activeQueryRef.current = '';
    preSearchBreadcrumbsRef.current = null;
    setError(null);
    setLoading(false);
    setLoadingMore(false);
    setAuthenticating(false);
    setShareUrl('');
    setSharePassword('');
    setShareTitle('');
    setShareKind('idle');
    setResolvingShare(false);

    if (isShareOnly) {
      setAuthChecking(false);
      setAuthStatus({ authenticated: true, mode: 'native' });
      return;
    }

    const api = window.linkswift?.driver;
    if (!api) {
      setAuthChecking(false);
      setAuthStatus({ authenticated: true, mode: 'native' });
      return;
    }

    if (!requiresAuth) {
      setAuthChecking(false);
      setAuthStatus({ authenticated: true, mode: 'native' });
      void loadDirectory({
        path: '/',
        dirId: undefined,
        query: '',
        orderBy: orderByRef.current,
        orderDir: orderDirRef.current,
        overrideBreadcrumbs: [DEFAULT_ROOT_CRUMB]
      });
      return;
    }

    setAuthChecking(true);
    setAuthStatus(null);
    void api
      .getAuthStatus(driverId)
      .then((status) => {
        if (!mountedRef.current || reqSeqRef.current !== seq || driverIdRef.current !== driverId) {
          return;
        }
        setAuthStatus(status);
        setAuthChecking(false);
        if (status.authenticated) {
          void loadDirectory({
            path: '/',
            dirId: undefined,
            query: '',
            orderBy: orderByRef.current,
            orderDir: orderDirRef.current,
            overrideBreadcrumbs: [DEFAULT_ROOT_CRUMB]
          });
        }
      })
      .catch((err) => {
        if (!mountedRef.current || reqSeqRef.current !== seq || driverIdRef.current !== driverId) {
          return;
        }
        setAuthChecking(false);
        setAuthStatus({ authenticated: false, mode: 'native' });
        setError(toSafeMessage(err, '检测登录状态失败'));
      });
  }, [driverId, requiresAuth, isShareOnly, loadDirectory, refreshKey]);

  const downloadableItems = useMemo(
    () => items.filter((item) => !item.isDir && item.id),
    [items]
  );

  const selectedFiles = useMemo(
    () => getSelectedDownloadableEntries(items, selectedIds),
    [items, selectedIds]
  );

  const selectedTotalBytes = useMemo(
    () => computeSelectedTotalBytes(selectedFiles),
    [selectedFiles]
  );

  const allSelected =
    downloadableItems.length > 0 && selectedFiles.length === downloadableItems.length;
  const someSelected = selectedFiles.length > 0 && !allSelected;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someSelected;
    }
  }, [someSelected]);

  const handleAuthenticate = async (force = false) => {
    if (!panId || authenticating) return;
    const api = window.linkswift?.driver;
    if (!api) return;
    const seq = ++reqSeqRef.current;
    const targetDriverId = driverId;
    setAuthenticating(true);
    setError(null);
    try {
      const status = await api.authenticate(panId, force);
      if (!mountedRef.current || reqSeqRef.current !== seq || driverIdRef.current !== targetDriverId) {
        return;
      }
      setAuthenticating(false);
      setAuthStatus(status);
      if (status.authenticated) {
        setSearchInput('');
        setActiveQuery('');
        activeQueryRef.current = '';
        preSearchBreadcrumbsRef.current = null;
        onShowToast({ level: 'success', text: `${title} 授权成功` });
        await loadDirectory({
          path: '/',
          dirId: undefined,
          query: '',
          overrideBreadcrumbs: [DEFAULT_ROOT_CRUMB]
        });
      }
    } catch (err) {
      if (!mountedRef.current || reqSeqRef.current !== seq || driverIdRef.current !== targetDriverId) {
        return;
      }
      setAuthenticating(false);
      const msg = toSafeMessage(err, '打开授权登录窗口失败');
      setError(msg);
      onShowToast({ level: 'error', text: msg });
    }
  };

  const handleLogout = async () => {
    const api = window.linkswift?.driver;
    if (!api) return;
    const seq = ++reqSeqRef.current;
    const targetDriverId = driverId;
    try {
      await api.logout(targetDriverId);
      if (!mountedRef.current || reqSeqRef.current !== seq || driverIdRef.current !== targetDriverId) {
        return;
      }
      setItems([]);
      setSelectedIds(new Set());
      setBreadcrumbs([DEFAULT_ROOT_CRUMB]);
      setCurrentPath('/');
      setCurrentDirId(undefined);
      setHasMore(false);
      setNextPage(undefined);
      setNextCursor(undefined);
      setError(null);
      setAuthenticating(false);
      setLoading(false);
      setLoadingMore(false);
      setSearchInput('');
      setActiveQuery('');
      activeQueryRef.current = '';
      preSearchBreadcrumbsRef.current = null;
      setAuthStatus({ authenticated: false, mode: 'native' });
      onShowToast({ level: 'info', text: `已退出 ${title} 原生授权` });
    } catch (err) {
      if (!mountedRef.current || driverIdRef.current !== targetDriverId) return;
      onShowToast({ level: 'error', text: toSafeMessage(err, '退出登录失败') });
    }
  };

  const handleEnterFolder = (entry: NativeFileEntry) => {
    if (driverUsesDirId(driverId)) {
      const baseTrail = activeQueryRef.current ? [DEFAULT_ROOT_CRUMB] : breadcrumbsRef.current;
      const nextTrail = pushDirBreadcrumb(baseTrail, entry);
      void loadDirectory({
        path: entry.path || '/',
        dirId: entry.id,
        query: '',
        overrideBreadcrumbs: nextTrail
      });
    } else {
      void loadDirectory({
        path: entry.path || '/',
        dirId: undefined,
        query: ''
      });
    }
    setActiveQuery('');
    activeQueryRef.current = '';
    preSearchBreadcrumbsRef.current = null;
    setSearchInput('');
  };

  const handleBreadcrumbClick = (index: number) => {
    const nextTrail = popBreadcrumbTo(breadcrumbsRef.current, index);
    const target = nextTrail[nextTrail.length - 1] ?? DEFAULT_ROOT_CRUMB;
    setActiveQuery('');
    activeQueryRef.current = '';
    preSearchBreadcrumbsRef.current = null;
    setSearchInput('');
    void loadDirectory({
      path: target.path || '/',
      dirId: index === 0 ? normalizeBreadcrumbDirId(target.dirId) : target.dirId,
      query: '',
      overrideBreadcrumbs: nextTrail
    });
  };

  const handleGoUp = () => {
    if (activeQuery) {
      const savedTrail = preSearchBreadcrumbsRef.current;
      preSearchBreadcrumbsRef.current = null;
      setActiveQuery('');
      activeQueryRef.current = '';
      setSearchInput('');
      void loadDirectory({
        path: currentPath,
        dirId: currentDirId,
        query: '',
        overrideBreadcrumbs:
          savedTrail && savedTrail.length > 0
            ? savedTrail
            : currentPath === '/' && !currentDirId
              ? [DEFAULT_ROOT_CRUMB]
              : breadcrumbs
      });
      return;
    }
    if (breadcrumbs.length <= 1) return;
    handleBreadcrumbClick(breadcrumbs.length - 2);
  };

  const handleRefresh = () => {
    if (isShareOnly) {
      if (shareUrl.trim()) {
        void handleResolveShare();
      }
      return;
    }
    const query = activeQueryRef.current || activeQuery;
    void loadDirectory({
      path: currentPath,
      dirId: query && driverUsesDirId(driverId) ? undefined : currentDirId,
      query,
      overrideBreadcrumbs: query ? undefined : breadcrumbs
    });
  };

  const handleSearchSubmit = () => {
    const trimmed = searchInput.trim();
    const wasSearching = Boolean(activeQueryRef.current);
    let restoreTrail: NativeBreadcrumb[] | undefined;
    if (trimmed && !wasSearching) {
      preSearchBreadcrumbsRef.current = breadcrumbsRef.current;
    } else if (!trimmed && wasSearching) {
      restoreTrail = preSearchBreadcrumbsRef.current ?? undefined;
      preSearchBreadcrumbsRef.current = null;
    }
    setActiveQuery(trimmed);
    activeQueryRef.current = trimmed;
    void loadDirectory({
      path: currentPath,
      dirId: trimmed && driverUsesDirId(driverId) ? undefined : currentDirId,
      query: trimmed,
      overrideBreadcrumbs:
        trimmed
          ? undefined
          : restoreTrail && restoreTrail.length > 0
            ? restoreTrail
            : currentPath === '/' && !currentDirId
              ? [DEFAULT_ROOT_CRUMB]
              : breadcrumbs
    });
  };

  const handleClearSearch = () => {
    setSearchInput('');
    if (activeQuery) {
      const savedTrail = preSearchBreadcrumbsRef.current;
      preSearchBreadcrumbsRef.current = null;
      setActiveQuery('');
      activeQueryRef.current = '';
      void loadDirectory({
        path: currentPath,
        dirId: currentDirId,
        query: '',
        overrideBreadcrumbs:
          savedTrail && savedTrail.length > 0
            ? savedTrail
            : currentPath === '/' && !currentDirId
              ? [DEFAULT_ROOT_CRUMB]
              : breadcrumbs
      });
    }
  };

  const handleOrderByChange = (nextOrderBy: OrderBy) => {
    setOrderBy(nextOrderBy);
    if (!isShareOnly) {
      const query = activeQueryRef.current || activeQuery;
      void loadDirectory({
        path: currentPath,
        dirId: query && driverUsesDirId(driverId) ? undefined : currentDirId,
        query,
        orderBy: nextOrderBy,
        orderDir,
        overrideBreadcrumbs: query ? undefined : breadcrumbs
      });
    }
  };

  const handleToggleOrderDir = () => {
    const nextDir: OrderDir = orderDir === 'asc' ? 'desc' : 'asc';
    setOrderDir(nextDir);
    if (!isShareOnly) {
      const query = activeQueryRef.current || activeQuery;
      void loadDirectory({
        path: currentPath,
        dirId: query && driverUsesDirId(driverId) ? undefined : currentDirId,
        query,
        orderBy,
        orderDir: nextDir,
        overrideBreadcrumbs: query ? undefined : breadcrumbs
      });
    }
  };

  const handleLoadMore = () => {
    if (!hasMore || loadingMore || loading || (nextPage === undefined && !nextCursor)) return;
    const query = activeQueryRef.current || activeQuery;
    void loadDirectory({
      path: currentPath,
      dirId: query && driverUsesDirId(driverId) ? undefined : currentDirId,
      query,
      ...(nextPage !== undefined ? { page: nextPage } : {}),
      ...(nextCursor ? { cursor: nextCursor } : {}),
      append: true
    });
  };

  const handleToggleAll = () => {
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(selectAllDownloadable(items));
    }
  };

  const handleDownloadEntries = async (entries: NativeFileEntry[], isBatch: boolean) => {
    const files = entries.filter((entry) => !entry.isDir);
    if (files.length === 0) return;
    const api = window.linkswift?.driver;
    if (!api) return;
    const targetDriverId = driverIdRef.current;

    if (isBatch) {
      if (batchDownloading) return;
      setBatchDownloading(true);
    } else {
      const id = files[0].id;
      setDownloadBusyIds((prev) => {
        const next = new Set(prev);
        next.add(id);
        return next;
      });
    }

    try {
      const result = await api.downloadEntries(targetDriverId, files);
      if (!mountedRef.current || driverIdRef.current !== targetDriverId) return;

      if (result.enqueued > 0 && result.failed.length === 0) {
        onShowToast({
          level: 'success',
          text:
            files.length === 1
              ? `已加入高速下载：${files[0].name}`
              : `已批量加入 ${result.enqueued} 项高速下载`,
          actionLabel: '查看下载',
          actionRoute: 'downloads'
        });
        if (isBatch) {
          setSelectedIds(new Set());
        }
        onEnqueued?.();
      } else if (result.enqueued > 0 && result.failed.length > 0) {
        const firstErr = result.failed[0]?.error ?? '部分文件获取直链失败';
        onShowToast({
          level: 'info',
          text: `已入队 ${result.enqueued} 项，${result.failed.length} 项失败：${firstErr}`,
          actionLabel: '查看下载',
          actionRoute: 'downloads'
        });
        if (isBatch) {
          const failedNames = new Set(result.failed.map((f) => f.name));
          setSelectedIds((prev) => {
            const next = new Set<string>();
            for (const item of files) {
              if (failedNames.has(item.name) && prev.has(item.id)) {
                next.add(item.id);
              }
            }
            return next;
          });
        }
        onEnqueued?.();
      } else {
        const firstErr = result.failed[0]?.error ?? '未能获取下载直链';
        onShowToast({
          level: 'error',
          text: firstErr
        });
      }
    } catch (err) {
      if (!mountedRef.current || driverIdRef.current !== targetDriverId) return;
      onShowToast({
        level: 'error',
        text: toSafeMessage(err, '创建下载任务失败')
      });
    } finally {
      if (mountedRef.current && driverIdRef.current === targetDriverId) {
        if (isBatch) {
          setBatchDownloading(false);
        } else {
          const id = files[0].id;
          setDownloadBusyIds((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        }
      }
    }
  };

  const handleDownloadFolder = async (entry: NativeFileEntry) => {
    const api = window.linkswift?.driver;
    if (!api || !entry.isDir || !entry.id || folderBusyIds.has(entry.id)) return;
    const targetDriverId = driverIdRef.current;
    const jobId = `fd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

    setFolderBusyIds((prev) => {
      const next = new Set(prev);
      next.add(entry.id);
      return next;
    });
    setFolderResult(null);
    setFolderJobs((prev) =>
      upsertFolderJob(prev, {
        jobId,
        entryId: entry.id,
        folderName: entry.name,
        phase: 'expanding',
        visitedDirs: 0,
        filesFound: 0,
        enqueued: 0,
        totalFiles: 0
      })
    );

    try {
      const result = await api.downloadFolder({
        driverId: targetDriverId,
        entry,
        jobId
      });
      if (!mountedRef.current || driverIdRef.current !== targetDriverId) return;

      const warnings = Array.isArray(result.warnings) ? result.warnings : [];
      if (result.canceled) {
        const text =
          result.enqueued > 0
            ? `已取消「${entry.name}」文件夹下载，已入队 ${result.enqueued} 个文件`
            : `已取消「${entry.name}」文件夹下载`;
        setFolderResult({ folderName: entry.name, ok: true, text, warnings });
        onShowToast({ level: 'info', text });
        if (result.enqueued > 0) onEnqueued?.();
      } else if (result.enqueued === 0 && result.failed.length === 0) {
        const text =
          result.totalFiles === 0
            ? `「${entry.name}」是空文件夹，没有可下载的文件`
            : `「${entry.name}」没有可下载的文件`;
        setFolderResult({ folderName: entry.name, ok: true, text, warnings });
        onShowToast({ level: 'info', text });
      } else if (result.failed.length > 0) {
        const firstErr = result.failed[0]?.error ?? '部分文件获取直链失败';
        const summary = `已展开「${entry.name}」共 ${result.totalFiles} 个文件，入队 ${result.enqueued} 项，${result.failed.length} 项失败：${firstErr}`;
        setFolderResult({
          folderName: entry.name,
          ok: result.enqueued > 0,
          text: summary,
          warnings
        });
        if (result.enqueued > 0) {
          onShowToast({
            level: 'info',
            text: summary,
            actionLabel: '查看下载',
            actionRoute: 'downloads'
          });
          onEnqueued?.();
        } else {
          onShowToast({ level: 'error', text: summary });
        }
      } else {
        const sizeText = result.totalBytes > 0 ? `（${formatBytes(result.totalBytes)}）` : '';
        const skipText =
          result.skippedDirs > 0
            ? `，${result.truncated ? '截断' : '跳过'} ${result.skippedDirs} 个目录`
            : '';
        const text = `已展开「${entry.name}」共 ${result.totalFiles} 个文件${sizeText}${skipText}，全部加入下载队列`;
        setFolderResult({ folderName: entry.name, ok: true, text, warnings });
        onShowToast({
          level: 'success',
          text: `已加入 ${result.enqueued} 项文件夹下载：${entry.name}`,
          actionLabel: '查看下载',
          actionRoute: 'downloads'
        });
        onEnqueued?.();
      }
    } catch (err) {
      if (!mountedRef.current || driverIdRef.current !== targetDriverId) return;
      const message = toSafeMessage(err, '展开文件夹失败，请稍后重试');
      setFolderResult({ folderName: entry.name, ok: false, text: message, warnings: [] });
      onShowToast({ level: 'error', text: message });
    } finally {
      if (mountedRef.current && driverIdRef.current === targetDriverId) {
        setFolderBusyIds((prev) => {
          if (!prev.has(entry.id)) return prev;
          const next = new Set(prev);
          next.delete(entry.id);
          return next;
        });
        setFolderJobs((prev) => removeFolderJob(prev, jobId));
      }
    }
  };

  const handleCancelFolderDownload = async (jobId: string) => {
    const active = folderJobsRef.current[jobId];
    const api = window.linkswift?.driver;
    if (!active || !api || typeof api.cancelFolderDownload !== 'function') return;
    try {
      const canceled = await api.cancelFolderDownload(jobId);
      if (!canceled && mountedRef.current) {
        setFolderResult({
          folderName: active.folderName,
          ok: true,
          text: `「${active.folderName}」的展开任务已完成或无需取消`,
          warnings: []
        });
      }
    } catch {
      // Best effort: the pending downloadFolder promise still reports the final state.
    }
  };

  const handleResolveShare = async () => {
    const rawInput = shareUrl.trim();
    if (!rawInput || resolvingShare) return;
    const api = window.linkswift?.driver;
    if (!api) return;

    const detected = detectShareLink(rawInput);
    const targetUrl =
      detected?.kind === 'pan' && detected.panId === 'lanzou' ? detected.url : rawInput;
    const effectivePwd =
      sharePassword.trim() ||
      (detected?.kind === 'pan' && detected.panId === 'lanzou' && detected.extractCode
        ? detected.extractCode
        : '');
    if (
      !sharePassword.trim() &&
      detected?.kind === 'pan' &&
      detected.panId === 'lanzou' &&
      detected.extractCode
    ) {
      setSharePassword(detected.extractCode);
    }

    const seq = ++reqSeqRef.current;
    const targetDriverId = driverIdRef.current;
    setResolvingShare(true);
    setError(null);
    setSelectedIds(new Set());

    try {
      const result = await api.resolveShare(targetDriverId, targetUrl, effectivePwd || undefined);
      if (!mountedRef.current || reqSeqRef.current !== seq || driverIdRef.current !== targetDriverId) {
        return;
      }

      setShareKind(result.kind);
      setShareTitle(result.title || '');
      if (result.kind === 'password_required') {
        setItems([]);
        setError(result.error || '该分享需要提取密码，请输入密码后重新解析');
        window.setTimeout(() => {
          sharePwdInputRef.current?.focus();
        }, 20);
        return;
      }
      if (result.kind === 'browser_required') {
        setItems([]);
        setError(result.error || '该链接触发了网页验证，请切到网页兼容模式完成操作');
        return;
      }
      setItems(result.items);
      if (result.items.length === 0) {
        setError(result.error || '未在分享链接中找到可下载文件');
      }
    } catch (err) {
      if (!mountedRef.current || reqSeqRef.current !== seq || driverIdRef.current !== targetDriverId) {
        return;
      }
      const msg = toSafeMessage(err, '解析分享链接失败，请检查地址与提取码');
      setError(msg);
      if (/密码/.test(msg)) {
        setShareKind('password_required');
        window.setTimeout(() => {
          sharePwdInputRef.current?.focus();
        }, 20);
      }
    } finally {
      if (mountedRef.current && reqSeqRef.current === seq) {
        setResolvingShare(false);
      }
    }
  };

  const isAuthError = Boolean(error && requiresAuth && AUTH_ERROR_RE.test(error));

  // ==================== Auth Checking / Auth Gate ====================
  if (requiresAuth && authChecking) {
    return (
      <div className="native-drive view-enter">
        <div className="nd-auth-wrap">
          <div className="nd-auth-card">
            <Loader2 size={24} className="spin-loop nd-auth-spinner" />
            <p className="nd-auth-desc">正在检查 {title} 原生授权状态…</p>
          </div>
        </div>
      </div>
    );
  }

  if (requiresAuth && !authStatus?.authenticated) {
    return (
      <div className="native-drive view-enter">
        <div className="nd-auth-wrap">
          <div className="nd-auth-card">
            <div
              className="nd-auth-badge"
              style={{
                backgroundColor: `${accentColor}1a`,
                color: accentColor,
                borderColor: `${accentColor}38`
              }}
            >
              <ShieldCheck size={24} strokeWidth={1.9} />
            </div>
            <h2 className="nd-auth-title">连接 {title} 原生文件台</h2>
            <p className="nd-auth-desc">
              仅在登录时弹出轻量一次性授权窗口，获取凭据后立即自动销毁窗口，平时零网页进程占用。
            </p>
            {error && (
              <div className="nd-error-inline" role="alert">
                <AlertCircle size={14} />
                <span>{error}</span>
              </div>
            )}
            <div className="nd-auth-actions">
              <button
                type="button"
                className="btn-cta nd-auth-cta"
                onClick={() => void handleAuthenticate()}
                disabled={authenticating || !panId}
              >
                {authenticating ? (
                  <Loader2 size={14} className="spin-loop" />
                ) : (
                  <KeyRound size={14} />
                )}
                <span>{authenticating ? '等待完成登录…' : '一键安全登录'}</span>
              </button>
              {hasCompatMode && onSwitchToCompat && (
                <button
                  type="button"
                  className="btn-soft"
                  onClick={onSwitchToCompat}
                  disabled={authenticating}
                >
                  <Globe size={13} />
                  <span>切到网页兼容模式</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ==================== Unified File Explorer ====================
  return (
    <div className="native-drive view-enter">
      {/* Toolbar */}
      {isShareOnly ? (
        <div className="nd-toolbar nd-share-toolbar">
          <form
            className="nd-share-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleResolveShare();
            }}
          >
            <div className="nd-search-box nd-share-url-box">
              <Link2 size={14} className="nd-input-icon" aria-hidden="true" />
              <input
                type="text"
                className="nd-search-input"
                value={shareUrl}
                onChange={(e) => setShareUrl(e.target.value)}
                placeholder="粘贴蓝奏云分享链接或整段口令（自动识别提取码）…"
                aria-label="蓝奏云分享链接"
              />
              {shareUrl && (
                <button
                  type="button"
                  className="icon-btn compact-xs"
                  onClick={() => {
                    setShareUrl('');
                    setSharePassword('');
                    setItems([]);
                    setShareTitle('');
                    setShareKind('idle');
                    setError(null);
                    setSelectedIds(new Set());
                  }}
                  aria-label="清空链接"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <div className="nd-search-box nd-share-pwd-box">
              <KeyRound size={13} className="nd-input-icon" aria-hidden="true" />
              <input
                ref={sharePwdInputRef}
                type="text"
                className="nd-search-input"
                value={sharePassword}
                onChange={(e) => setSharePassword(e.target.value)}
                placeholder="提取码（可选）"
                aria-label="提取密码"
                maxLength={64}
              />
            </div>

            <button
              type="submit"
              className="btn-cta"
              disabled={resolvingShare || !shareUrl.trim()}
            >
              {resolvingShare ? (
                <Loader2 size={13} className="spin-loop" />
              ) : (
                <Sparkles size={13} />
              )}
              <span>{resolvingShare ? '解析中…' : '解析分享'}</span>
            </button>
          </form>
        </div>
      ) : (
        <div className="nd-toolbar">
          <div className="nd-nav-left">
            <button
              type="button"
              className="icon-btn"
              onClick={handleGoUp}
              disabled={loading || (breadcrumbs.length <= 1 && !activeQuery)}
              title="返回上级"
              aria-label="返回上级"
            >
              <ChevronLeft size={15} strokeWidth={2.1} />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={handleRefresh}
              disabled={loading}
              title="刷新目录"
              aria-label="刷新目录"
            >
              <RefreshCw size={13.5} className={loading ? 'spin-loop' : undefined} />
            </button>

            <nav className="nd-breadcrumbs" aria-label="目录路径">
              {breadcrumbs.map((crumb, idx) => {
                const isLast = idx === breadcrumbs.length - 1;
                return (
                  <span key={`${crumb.path}-${crumb.dirId ?? idx}`} className="nd-crumb-seg">
                    {idx > 0 && <ChevronRight size={12} className="nd-crumb-sep" aria-hidden="true" />}
                    <button
                      type="button"
                      className={`nd-crumb-btn${isLast ? ' active' : ''}`}
                      onClick={() => handleBreadcrumbClick(idx)}
                      disabled={isLast && !activeQuery}
                      title={crumb.path}
                    >
                      {idx === 0 && !activeQuery && (
                        <HardDrive size={12} strokeWidth={2} aria-hidden="true" />
                      )}
                      <span>{crumb.label}</span>
                    </button>
                  </span>
                );
              })}
            </nav>
          </div>

          <div className="nd-nav-right">
            {capabilities.search && (
              <div className="nd-search-box">
                <Search size={13} className="nd-input-icon" aria-hidden="true" />
                <input
                  type="text"
                  className="nd-search-input"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleSearchSubmit();
                    } else if (e.key === 'Escape' && (searchInput || activeQuery)) {
                      e.stopPropagation();
                      handleClearSearch();
                    }
                  }}
                  placeholder="搜索文件，回车确认"
                  aria-label="搜索文件"
                />
                {(searchInput || activeQuery) && (
                  <button
                    type="button"
                    className="icon-btn compact-xs"
                    onClick={handleClearSearch}
                    title="清除搜索"
                    aria-label="清除搜索"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            )}

            <div className="nd-sort-group">
              <select
                className="settings-select nd-sort-select"
                value={orderBy}
                onChange={(e) => handleOrderByChange(e.target.value as OrderBy)}
                aria-label="排序字段"
              >
                <option value="name">名称</option>
                <option value="time">修改时间</option>
                <option value="size">大小</option>
              </select>
              <button
                type="button"
                className="icon-btn"
                onClick={handleToggleOrderDir}
                title={orderDir === 'asc' ? '当前升序，点击切换降序' : '当前降序，点击切换升序'}
                aria-label={orderDir === 'asc' ? '切换降序' : '切换升序'}
              >
                {orderDir === 'asc' ? <ArrowUp size={13.5} /> : <ArrowDown size={13.5} />}
              </button>
            </div>

            {onEditMount && driverId.startsWith('webdav:') && (
              <button type="button" className="btn-soft nd-quiet-btn" onClick={onEditMount}>
                <Pencil size={12.5} />
                <span>编辑挂载</span>
              </button>
            )}

            {requiresAuth && (
              <button
                type="button"
                className="btn-soft nd-quiet-btn"
                onClick={() => void handleLogout()}
                title="退出当前原生授权"
              >
                <LogOut size={12.5} />
                <span>退出登录</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Share result header if resolved */}
      {isShareOnly && shareTitle && items.length > 0 && (
        <div className="nd-share-meta">
          <FolderOpen size={14} strokeWidth={2} />
          <span className="nd-share-meta-title">{shareTitle}</span>
          <span className="status-chip muted">{items.length} 个文件</span>
        </div>
      )}

      {/* Error banner */}
      {error && (
        <div className="nd-error-banner" role="alert">
          <div className="nd-error-text">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
          <div className="nd-error-actions">
            {isAuthError && panId && (
              <button
                type="button"
                className="btn-xs accent"
                onClick={() => void handleAuthenticate(true)}
                disabled={authenticating}
              >
                <KeyRound size={12} />
                <span>重新授权</span>
              </button>
            )}
            <button
              type="button"
              className="btn-xs"
              onClick={handleRefresh}
              disabled={loading || resolvingShare}
            >
              <RefreshCw size={12} />
              <span>重试</span>
            </button>
            {hasCompatMode && onSwitchToCompat && (
              <button
                type="button"
                className={shareKind === 'browser_required' ? 'btn-cta' : 'btn-xs'}
                onClick={onSwitchToCompat}
              >
                <Globe size={12} />
                <span>切到网页兼容模式</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Folder recursive download progress / result */}
      {Object.values(folderJobs).map((job) => (
        <div
          key={job.jobId}
          className="nd-folder-banner is-busy"
          role="status"
          aria-live="polite"
        >
          <div className="nd-folder-banner-text">
            <Loader2 size={15} className="spin-loop" />
            <span>
              {job.phase === 'expanding'
                ? `正在展开文件夹「${job.folderName}」… 已遍历 ${job.visitedDirs} 个目录，发现 ${job.filesFound} 个文件`
                : `正在为「${job.folderName}」创建子目录并入队… 已入队 ${job.enqueued}/${job.totalFiles}`}
            </span>
          </div>
          <div className="nd-error-actions">
            <button
              type="button"
              className="btn-xs"
              onClick={() => void handleCancelFolderDownload(job.jobId)}
              aria-label={`取消展开文件夹 ${job.folderName}`}
            >
              <X size={12} />
              <span>取消</span>
            </button>
          </div>
        </div>
      ))}

      {folderResult && (
        <div
          className={`nd-folder-banner ${folderResult.ok ? 'is-ok' : 'is-fail'}`}
          role="status"
          aria-live="polite"
        >
          <div className="nd-folder-banner-text">
            {folderResult.ok ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
            <div className="nd-folder-banner-copy">
              <span>{folderResult.text}</span>
              {folderResult.warnings.length > 0 && (
                <ul className="nd-folder-warnings">
                  {folderResult.warnings.map((warning, idx) => (
                    <li key={idx}>{warning}</li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          <div className="nd-error-actions">
            <button
              type="button"
              className="icon-btn compact-xs"
              onClick={() => setFolderResult(null)}
              title="关闭展开结果"
              aria-label="关闭文件夹展开结果"
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      {/* File Table Area */}
      <div className="nd-table-scroll">
        {loading && items.length === 0 ? (
          <div className="nd-skeleton-list" aria-busy="true" aria-label="加载目录中">
            {Array.from({ length: 7 }).map((_, i) => (
              <div key={i} className="nd-skeleton-row">
                <span className="nd-skel-box sm" />
                <span className="nd-skel-box icon" />
                <span className="nd-skel-box name" style={{ width: `${38 + (i % 4) * 12}%` }} />
                <span className="nd-skel-box meta" />
                <span className="nd-skel-box meta sm" />
              </div>
            ))}
          </div>
        ) : items.length === 0 ? (
          !error && (
            <div className="nd-empty">
              <div
                className="nd-empty-icon"
                style={{ backgroundColor: `${accentColor}14`, color: accentColor }}
              >
                {isShareOnly ? <Link2 size={24} /> : <FolderOpen size={24} />}
              </div>
              <h3>
                {isShareOnly
                  ? '粘贴蓝奏云分享链接即可原生解析'
                  : activeQuery
                    ? '未找到匹配的文件'
                    : '当前目录为空'}
              </h3>
              <p>
                {isShareOnly
                  ? '支持单文件、多文件目录及带提取密码分享，一键多选直进内置高速下载引擎。'
                  : activeQuery
                    ? `没有找到包含「${activeQuery}」的文件或文件夹。`
                    : '点击右上角刷新或返回上级目录查看其他文件。'}
              </p>
              {activeQuery && (
                <button type="button" className="btn-soft" onClick={handleClearSearch}>
                  清除搜索条件
                </button>
              )}
            </div>
          )
        ) : (
          <div className="nd-table" role="grid" aria-label={`${title} 文件列表`}>
            <div className="nd-row nd-header" role="row">
              <span className="nd-col-check" role="columnheader">
                <input
                  ref={selectAllRef}
                  type="checkbox"
                  className="nd-checkbox"
                  checked={allSelected}
                  disabled={downloadableItems.length === 0}
                  onChange={handleToggleAll}
                  aria-label="全选可下载文件"
                />
              </span>
              <span className="nd-col-name" role="columnheader">名称</span>
              <span className="nd-col-time" role="columnheader">修改时间</span>
              <span className="nd-col-size" role="columnheader">大小</span>
              <span className="nd-col-act" role="columnheader">操作</span>
            </div>

            {items.map((entry) => {
              const isSelected = !entry.isDir && selectedIds.has(entry.id);
              const isBusy = downloadBusyIds.has(entry.id);
              return (
                <div
                  key={entry.id}
                  role="row"
                  className={`nd-row nd-item${entry.isDir ? ' is-dir' : ''}${isSelected ? ' is-selected' : ''}`}
                  onClick={() => {
                    if (entry.isDir) {
                      handleEnterFolder(entry);
                    } else if (entry.id) {
                      setSelectedIds((prev) => toggleEntrySelection(prev, entry.id));
                    }
                  }}
                >
                  <span
                    className="nd-col-check"
                    role="gridcell"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {!entry.isDir ? (
                      <input
                        type="checkbox"
                        className="nd-checkbox"
                        checked={isSelected}
                        onChange={() =>
                          setSelectedIds((prev) => toggleEntrySelection(prev, entry.id))
                        }
                        aria-label={`选择 ${entry.name}`}
                      />
                    ) : null}
                  </span>

                  <span className="nd-col-name" role="gridcell" title={entry.name}>
                    <span
                      className={`nd-entry-icon${entry.isDir ? ' is-dir' : ''}`}
                      style={
                        entry.isDir
                          ? { backgroundColor: `${accentColor}16`, color: accentColor }
                          : undefined
                      }
                      aria-hidden="true"
                    >
                      {entry.isDir ? <Folder size={14} strokeWidth={2} /> : <FileIcon size={13.5} strokeWidth={1.9} />}
                    </span>
                    <span className="nd-entry-name">{entry.name}</span>
                  </span>

                  <span className="nd-col-time" role="gridcell">
                    {formatEntryTime(entry.updatedAt)}
                  </span>

                  <span className="nd-col-size" role="gridcell">
                    {entry.isDir ? '—' : entry.sizeBytes > 0 ? formatBytes(entry.sizeBytes) : '—'}
                  </span>

                  <span
                    className="nd-col-act"
                    role="gridcell"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {entry.isDir ? (
                      <span className="nd-row-act-group">
                        <button
                          type="button"
                          className="btn-xs"
                          onClick={() => handleEnterFolder(entry)}
                        >
                          打开
                        </button>
                        <button
                          type="button"
                          className="btn-xs accent"
                          disabled={folderBusyIds.has(entry.id) || batchDownloading}
                          onClick={() => void handleDownloadFolder(entry)}
                          title="递归展开该文件夹并按子目录批量加入下载队列"
                        >
                          {folderBusyIds.has(entry.id) ? (
                            <Loader2 size={11.5} className="spin-loop" />
                          ) : (
                            <FolderDown size={11.5} />
                          )}
                          <span>{folderBusyIds.has(entry.id) ? '展开中' : '下载文件夹'}</span>
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn-xs accent"
                        disabled={isBusy || batchDownloading}
                        onClick={() => void handleDownloadEntries([entry], false)}
                      >
                        {isBusy ? (
                          <Loader2 size={11.5} className="spin-loop" />
                        ) : (
                          <Download size={11.5} />
                        )}
                        <span>{isBusy ? '入队中' : '高速下载'}</span>
                      </button>
                    )}
                  </span>
                </div>
              );
            })}

            {hasMore && (nextPage !== undefined || Boolean(nextCursor)) && (
              <div className="nd-pagination">
                <button
                  type="button"
                  className="btn-soft"
                  onClick={handleLoadMore}
                  disabled={loadingMore}
                >
                  {loadingMore && <Loader2 size={13} className="spin-loop" />}
                  <span>{loadingMore ? '加载中…' : '加载更多'}</span>
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Sticky Batch Action Bar */}
      {selectedFiles.length > 0 && (
        <div className="nd-batch-bar" role="region" aria-label="批量操作栏">
          <div className="nd-batch-meta">
            <strong>已选 {selectedFiles.length} 项</strong>
            {selectedTotalBytes > 0 && (
              <span className="nd-batch-size">共 {formatBytes(selectedTotalBytes)}</span>
            )}
          </div>
          <div className="nd-batch-actions">
            <button
              type="button"
              className="btn-soft"
              onClick={() => setSelectedIds(new Set())}
              disabled={batchDownloading}
            >
              取消选择
            </button>
            <button
              type="button"
              className="btn-cta"
              onClick={() => void handleDownloadEntries(selectedFiles, true)}
              disabled={batchDownloading}
            >
              {batchDownloading ? (
                <Loader2 size={13} className="spin-loop" />
              ) : (
                <Download size={13} />
              )}
              <span>{batchDownloading ? '正在入队…' : `批量高速下载 (${selectedFiles.length})`}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
