import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PANS } from '../../shared/pans';
import { externalPushToast } from '../downloadFeedback';
import type {
  AppConfig,
  AppConfigPatch,
  CommandFormat,
  DownloadTaskSnapshot,
  EnqueueDownloadInput,
  ExternalPushRequest,
  ExternalPushResult,
  ExternalTestResult,
  PanBounds,
  PanId,
  PanNavAction,
  PanViewState,
  ThemeMode,
  ToastMessage,
  Unsubscribe,
  UpdateTaskUrlInput,
  WindowControlAction
} from '../../shared/types';

export type ViewMode = 'pan' | 'downloads' | 'settings';

const SPEED_HISTORY_LENGTH = 60;
const TOAST_DURATION_MS = 4000;
const INITIAL_PAN_ID: PanId = 'baidu';

function createInitialPanStates(): Record<PanId, PanViewState> {
  const states = {} as Record<PanId, PanViewState>;
  for (const pan of PANS) {
    states[pan.id] = {
      panId: pan.id,
      url: pan.homeUrl,
      title: pan.name,
      canGoBack: false,
      canGoForward: false,
      isLoading: false,
      loggedIn: false,
      scriptReady: false,
      menuCommands: []
    };
  }
  return states;
}

function isActiveDownloadStatus(status: DownloadTaskSnapshot['status']): boolean {
  return (
    status === 'queued' ||
    status === 'probing' ||
    status === 'downloading' ||
    status === 'merging'
  );
}

function toErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) {
    return err.message;
  }
  if (typeof err === 'string' && err.trim()) {
    return err;
  }
  return fallback;
}

function createToastId(): string {
  return `toast-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function useAppStore() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [viewMode, setViewModeState] = useState<ViewMode>('downloads');
  const [activePanId, setActivePanId] = useState<PanId>(INITIAL_PAN_ID);
  const [panStates, setPanStates] = useState<Record<PanId, PanViewState>>(createInitialPanStates);
  const [tasks, setTasks] = useState<DownloadTaskSnapshot[]>([]);
  const [totalSpeedBps, setTotalSpeedBps] = useState<number>(0);
  const [activeCount, setActiveCount] = useState<number>(0);
  const speedSecond = useRef(0);
  const [speedHistory, setSpeedHistory] = useState<number[]>(() =>
    Array.from({ length: SPEED_HISTORY_LENGTH }, () => 0)
  );
  const [commandPaletteOpen, setCommandPaletteOpenState] = useState<boolean>(false);
  const [scriptMenuOpen, setScriptMenuOpenState] = useState<boolean>(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [pulseTick, setPulseTick] = useState<number>(0);

  const mountedRef = useRef<boolean>(true);
  const toastTimerRef = useRef<number | null>(null);
  const prevActiveCountRef = useRef<number>(0);
  const panSwitchSeqRef = useRef<number>(0);
  const configDirtyRef = useRef<boolean>(false);
  const hasRealtimeTelemetryRef = useRef<boolean>(false);
  const panStateDirtyRef = useRef<Set<PanId>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  }, []);

  const showToast = useCallback(
    (incoming: Omit<ToastMessage, 'id'> & { id?: string }) => {
      if (!mountedRef.current) return;
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      const next: ToastMessage = {
        ...incoming,
        id: incoming.id || createToastId()
      };
      setToast(next);
      toastTimerRef.current = window.setTimeout(() => {
        if (!mountedRef.current) return;
        setToast((cur) => (cur?.id === next.id ? null : cur));
        toastTimerRef.current = null;
      }, TOAST_DURATION_MS);
    },
    []
  );

  // Clean up toast timer on unmount
  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Theme resolution & system dark-mode listener
  useEffect(() => {
    const theme: ThemeMode = config?.theme ?? 'light';
    const media = window.matchMedia('(prefers-color-scheme: dark)');

    const applyTheme = () => {
      const resolved = theme === 'system' ? (media.matches ? 'dark' : 'light') : theme;
      document.documentElement.dataset.theme = resolved;
    };

    applyTheme();

    const handleChange = () => {
      if (theme === 'system') {
        applyTheme();
      }
    };

    media.addEventListener('change', handleChange);
    return () => {
      media.removeEventListener('change', handleChange);
    };
  }, [config?.theme]);

  // Native WebContentsView occlusion sync
  const shouldShowPanView = viewMode === 'pan' && !commandPaletteOpen && !scriptMenuOpen;

  useEffect(() => {
    const api = window.linkswift;
    if (!api) return;
    api.pan.setVisible(shouldShowPanView).catch(() => {
      // Non-fatal during shutdown or early boot
    });
  }, [shouldShowPanView]);

  // Global keyboard shortcuts: Ctrl/Cmd+K & Escape
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !event.repeat &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'k'
      ) {
        event.preventDefault();
        setScriptMenuOpenState(false);
        setCommandPaletteOpenState((prev) => !prev);
        return;
      }
      if (event.key === 'Escape') {
        setCommandPaletteOpenState(false);
        setScriptMenuOpenState(false);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const syncTasks = useCallback((list: DownloadTaskSnapshot[]) => {
    setTasks(list);
    let speed = 0;
    let active = 0;
    for (const item of list) {
      if (isActiveDownloadStatus(item.status)) {
        active += 1;
        speed += item.speedBps || 0;
      }
    }
    setTotalSpeedBps(speed);
    setActiveCount(active);
    prevActiveCountRef.current = active;
  }, []);

  // Initial hydration + IPC event subscriptions
  useEffect(() => {
    const api = window.linkswift;
    if (!api) return;

    let disposed = false;

    const unsubscribers: Unsubscribe[] = [
      api.onTelemetry((payload) => {
        if (disposed) return;
        if (payload.activeOnly) {
          const updates = new Map(payload.tasks.map(task => [task.id, task]));
          setTasks(prev => prev.map(task => updates.get(task.id) ?? task));
        } else {
          hasRealtimeTelemetryRef.current = true;
          setTasks(payload.tasks);
        }
        setTotalSpeedBps(payload.totalSpeedBps);
        setActiveCount(payload.activeCount);
        const second = Math.floor(payload.timestamp / 1000);
        if (second !== speedSecond.current) {
          const gap = Math.min(SPEED_HISTORY_LENGTH, Math.max(1, second - speedSecond.current));
          speedSecond.current = second;
          setSpeedHistory(prev => [...prev.slice(gap), ...Array(gap - 1).fill(0), Math.max(0, payload.totalSpeedBps)]);
        }
        if (!payload.activeCount && prevActiveCountRef.current) {
          setSpeedHistory(Array(SPEED_HISTORY_LENGTH).fill(0));
        }
        if (payload.activeCount > prevActiveCountRef.current) {
          setPulseTick((t) => t + 1);
        }
        prevActiveCountRef.current = payload.activeCount;
      }),

      api.onPanStateChanged((state) => {
        if (disposed) return;
        panStateDirtyRef.current.add(state.panId);
        setPanStates((prev) => ({
          ...prev,
          [state.panId]: state
        }));
      }),

      api.onToast((incoming) => {
        if (disposed) return;
        showToast(incoming);
      }),

      api.onOpenCommandPalette(() => {
        if (disposed) return;
        setScriptMenuOpenState(false);
        setCommandPaletteOpenState(true);
      })
    ];

    void (async () => {
      try {
        const [loadedConfig, loadedStates, loadedTasks] = await Promise.all([
          api.app.getConfig(),
          api.pan.getStates(),
          api.download.list()
        ]);
        if (disposed) return;

        if (!configDirtyRef.current) {
          setConfig(loadedConfig);
        }

        if (Array.isArray(loadedStates) && loadedStates.length > 0) {
          setPanStates((prev) => {
            const next = { ...prev };
            for (const st of loadedStates) {
              if (!panStateDirtyRef.current.has(st.panId)) {
                next[st.panId] = st;
              }
            }
            return next;
          });
        }

        if (!hasRealtimeTelemetryRef.current) {
          syncTasks(loadedTasks);
        }

      } catch (err) {
        if (!disposed) {
          showToast({
            level: 'error',
            text: toErrorMessage(err, '初始化桌面状态失败')
          });
        }
      }
    })();

    return () => {
      disposed = true;
      for (const unsub of unsubscribers) {
        try {
          unsub();
        } catch {
          // Ignore unsubscribe cleanup error
        }
      }
    };
  }, [showToast, syncTasks]);

  const setViewMode = useCallback((mode: ViewMode) => {
    if (mode !== 'pan') {
      setScriptMenuOpenState(false);
    }
    setViewModeState(mode);
  }, []);

  const setCommandPaletteOpen = useCallback((open: boolean) => {
    if (open) {
      setScriptMenuOpenState(false);
    }
    setCommandPaletteOpenState(open);
  }, []);

  const setScriptMenuOpen = useCallback((open: boolean) => {
    if (open) {
      setCommandPaletteOpenState(false);
    }
    setScriptMenuOpenState(open);
  }, []);

  const switchPan = useCallback(
    async (panId: PanId) => {
      const seq = ++panSwitchSeqRef.current;
      setActivePanId(panId);
      setScriptMenuOpenState(false);
      setViewModeState('pan');
      const api = window.linkswift;
      if (!api) return;
      try {
        const state = await api.pan.switch(panId);
        if (!mountedRef.current || panSwitchSeqRef.current !== seq) return;
        if (state) {
          panStateDirtyRef.current.add(state.panId);
          setPanStates((prev) => ({
            ...prev,
            [state.panId]: state
          }));
        }
      } catch (err) {
        if (!mountedRef.current || panSwitchSeqRef.current !== seq) return;
        showToast({
          level: 'error',
          text: toErrorMessage(err, '切换网盘失败')
        });
      }
    },
    [showToast]
  );

  const openShareLink = useCallback(
    async (panId: PanId, url: string, extractCode?: string) => {
      const seq = ++panSwitchSeqRef.current;
      const api = window.linkswift;
      setActivePanId(panId);
      setCommandPaletteOpenState(false);
      setScriptMenuOpenState(false);
      setViewModeState('pan');
      if (!api) return;

      try {
        if (extractCode) {
          await api.app.copyText(extractCode);
          if (!mountedRef.current || panSwitchSeqRef.current !== seq) return;
          showToast({
            level: 'success',
            text: `已自动复制提取码 ${extractCode}，正在打开分享链接`
          });
        }
        const state = await api.pan.openShare(panId, url);
        if (!mountedRef.current || panSwitchSeqRef.current !== seq) return;
        if (state) {
          panStateDirtyRef.current.add(state.panId);
          setPanStates((prev) => ({
            ...prev,
            [state.panId]: state
          }));
        }
      } catch (err) {
        if (!mountedRef.current || panSwitchSeqRef.current !== seq) return;
        showToast({
          level: 'error',
          text: toErrorMessage(err, '打开分享链接失败')
        });
      }
    },
    [showToast]
  );

  const panAction = useCallback(
    async (panId: PanId, action: PanNavAction) => {
      setScriptMenuOpenState(false);
      const api = window.linkswift;
      if (!api) return;
      try {
        await api.pan.action(panId, action);
        if (action === 'clear-cache') {
          showToast({
            level: 'success',
            text: '已清除当前网盘缓存并刷新'
          });
        }
      } catch (err) {
        showToast({
          level: 'error',
          text: toErrorMessage(err, '执行页面操作失败')
        });
      }
    },
    [showToast]
  );

  const setPanBounds = useCallback(async (bounds: PanBounds) => {
    const api = window.linkswift;
    if (!api) return;
    try {
      await api.pan.setBounds(bounds);
    } catch {
      // Ignore transient bounds sync failure
    }
  }, []);

  const triggerScriptMenu = useCallback(
    async (panId: PanId, commandId: string) => {
      setScriptMenuOpenState(false);
      const api = window.linkswift;
      if (!api) return;
      try {
        await api.pan.triggerMenu(panId, commandId);
      } catch (err) {
        showToast({
          level: 'error',
          text: toErrorMessage(err, '触发脚本菜单失败')
        });
      }
    },
    [showToast]
  );

  const refreshDownloads = useCallback(async () => {
    const api = window.linkswift;
    if (!api) return;
    try {
      const list = await api.download.list();
      syncTasks(list);
    } catch {
      // Telemetry stream will reconcile on next tick
    }
  }, [syncTasks]);

  const enqueueDownload = useCallback(
    async (input: EnqueueDownloadInput): Promise<DownloadTaskSnapshot | null> => {
      const api = window.linkswift;
      if (!api) return null;
      try {
        const created = await api.download.enqueue(input);
        hasRealtimeTelemetryRef.current = true;
        setPulseTick((t) => t + 1);
        setTasks((prev) => {
          const rest = prev.filter((item) => item.id !== created.id);
          return [created, ...rest];
        });
        showToast({
          level: 'success',
          text: `已加入高速下载：${created.filename}`,
          actionLabel: '查看下载',
          actionRoute: 'downloads'
        });
        return created;
      } catch (err) {
        showToast({
          level: 'error',
          text: toErrorMessage(err, '创建下载任务失败')
        });
        return null;
      }
    },
    [showToast]
  );

  const pauseDownload = useCallback(
    async (id: string) => {
      const api = window.linkswift;
      if (!api) return;
      try {
        await api.download.pause(id);
        await refreshDownloads();
      } catch (err) {
        showToast({ level: 'error', text: toErrorMessage(err, '暂停任务失败') });
      }
    },
    [refreshDownloads, showToast]
  );

  const resumeDownload = useCallback(
    async (id: string) => {
      const api = window.linkswift;
      if (!api) return;
      try {
        await api.download.resume(id);
        await refreshDownloads();
      } catch (err) {
        showToast({ level: 'error', text: toErrorMessage(err, '继续任务失败') });
      }
    },
    [refreshDownloads, showToast]
  );

  const retryDownload = useCallback(
    async (id: string) => {
      const api = window.linkswift;
      if (!api) {
        showToast({ level: 'error', text: '桌面接口未就绪，暂时无法重试' });
        return;
      }
      try {
        const accepted = await api.download.retry(id);
        if (!accepted) {
          showToast({ level: 'info', text: '本次重试未受理，请查看任务状态' });
        }
        await refreshDownloads();
      } catch (err) {
        showToast({ level: 'error', text: toErrorMessage(err, '重试任务失败') });
      }
    },
    [refreshDownloads, showToast]
  );

  const updateDownloadUrl = useCallback(
    async (input: UpdateTaskUrlInput): Promise<boolean> => {
      const api = window.linkswift;
      if (!api) return false;
      try {
        const updated = await api.download.updateUrl(input);
        if (!updated) {
          showToast({ level: 'error', text: '未能更新任务直链' });
          return false;
        }
        showToast({ level: 'success', text: `已更新直链并继续下载：${updated.filename}` });
        await refreshDownloads();
        return true;
      } catch (err) {
        showToast({ level: 'error', text: toErrorMessage(err, '更新直链续传失败') });
        return false;
      }
    },
    [refreshDownloads, showToast]
  );

  const removeDownload = useCallback(
    async (id: string, deleteFile = false) => {
      const api = window.linkswift;
      if (!api) return;
      try {
        await api.download.remove(id, deleteFile);
        hasRealtimeTelemetryRef.current = true;
        setTasks((prev) => prev.filter((item) => item.id !== id));
        showToast({
          level: 'info',
          text: deleteFile ? '已删除任务及本地文件' : '已移除下载记录'
        });
        await refreshDownloads();
      } catch (err) {
        showToast({ level: 'error', text: toErrorMessage(err, '删除任务失败') });
      }
    },
    [refreshDownloads, showToast]
  );

  const clearCompletedDownloads = useCallback(async () => {
    const api = window.linkswift;
    if (!api) return;
    try {
      const removed = await api.download.clearCompleted();
      if (removed > 0) {
        showToast({ level: 'info', text: `已清空 ${removed} 条已完成记录` });
      }
      await refreshDownloads();
    } catch (err) {
      showToast({ level: 'error', text: toErrorMessage(err, '清空已完成记录失败') });
    }
  }, [refreshDownloads, showToast]);

  const pushExternal = useCallback(
    async (req: ExternalPushRequest): Promise<ExternalPushResult> => {
      const api = window.linkswift;
      if (!api) {
        const message = '桌面接口未就绪，暂时无法推送';
        showToast({ level: 'error', text: message });
        return { ok: false, message };
      }
      let result: ExternalPushResult;
      try {
        result = await api.external.push(req);
      } catch (err) {
        result = { ok: false, message: toErrorMessage(err, '推送至外部下载器失败') };
      }
      showToast(externalPushToast(req.target, result));
      return result;
    },
    [showToast]
  );

  const testExternal = useCallback(
    async (
      target: ExternalPushRequest['target'],
      override?: Partial<AppConfig['external']>
    ): Promise<ExternalTestResult> => {
      const api = window.linkswift;
      if (!api) {
        return { ok: false, message: '桌面接口未就绪' };
      }
      try {
        return await api.external.test(target, override);
      } catch (err) {
        return { ok: false, message: toErrorMessage(err, '测试连接失败') };
      }
    },
    []
  );

  const copyCommand = useCallback(
    async (
      format: CommandFormat,
      url: string,
      filename: string,
      headers?: Record<string, string>
    ) => {
      const api = window.linkswift;
      if (!api) return;
      try {
        await api.external.copyCommand(format, url, filename, headers);
        const label = format === 'bitcomet' ? 'bc:// 链接' : `${format} 命令`;
        showToast({ level: 'success', text: `已复制 ${label} 到剪贴板` });
      } catch (err) {
        showToast({ level: 'error', text: toErrorMessage(err, '复制下载命令失败') });
      }
    },
    [showToast]
  );

  const copyText = useCallback(
    async (text: string, successMessage?: string) => {
      const api = window.linkswift;
      if (!api) return;
      try {
        await api.app.copyText(text);
        showToast({ level: 'success', text: successMessage || '已复制到剪贴板' });
      } catch (err) {
        showToast({ level: 'error', text: toErrorMessage(err, '复制失败') });
      }
    },
    [showToast]
  );

  const updateConfig = useCallback(
    async (patch: AppConfigPatch, silent = false): Promise<AppConfig | null> => {
      const api = window.linkswift;
      if (!api) return null;
      configDirtyRef.current = true;
      try {
        const next = await api.app.updateConfig(patch);
        if (!mountedRef.current) return next;
        setConfig(next);
        if (!silent) {
          showToast({ level: 'success', text: '设置已保存' });
        }
        return next;
      } catch (err) {
        showToast({ level: 'error', text: toErrorMessage(err, '保存设置失败') });
        return null;
      }
    },
    [showToast]
  );

  const cycleTheme = useCallback(async () => {
    const current: ThemeMode = config?.theme ?? 'light';
    const next: ThemeMode =
      current === 'light' ? 'dark' : current === 'dark' ? 'system' : 'light';
    const label =
      next === 'light' ? '2A 温润白瓷' : next === 'dark' ? '曜石暗黑' : '跟随系统';
    const updated = await updateConfig({ theme: next }, true);
    if (updated) {
      showToast({ level: 'info', text: `主题已切换：${label}` });
    }
  }, [config?.theme, showToast, updateConfig]);

  const selectDirectory = useCallback(
    async (defaultPath?: string): Promise<string | null> => {
      const api = window.linkswift;
      if (!api) return null;
      try {
        return await api.app.selectDirectory(defaultPath);
      } catch (err) {
        showToast({ level: 'error', text: toErrorMessage(err, '选择目录失败') });
        return null;
      }
    },
    [showToast]
  );

  const openPath = useCallback(
    async (targetPath: string) => {
      const api = window.linkswift;
      if (!api) return;
      try {
        const ok = await api.app.openPath(targetPath);
        if (!ok) {
          showToast({ level: 'error', text: '无法打开目标文件，可能已被移动或删除' });
        }
      } catch (err) {
        showToast({ level: 'error', text: toErrorMessage(err, '打开文件失败') });
      }
    },
    [showToast]
  );

  const showInFolder = useCallback(
    async (targetPath: string) => {
      const api = window.linkswift;
      if (!api) return;
      try {
        const ok = await api.app.showInFolder(targetPath);
        if (!ok) {
          showToast({ level: 'error', text: '无法定位文件所在目录' });
        }
      } catch (err) {
        showToast({ level: 'error', text: toErrorMessage(err, '打开目录失败') });
      }
    },
    [showToast]
  );

  const windowControl = useCallback(async (action: WindowControlAction) => {
    const api = window.linkswift;
    if (!api) return;
    try {
      await api.app.windowControl(action);
    } catch {
      // Ignore window control rejection
    }
  }, []);

  const activePanState = useMemo(() => panStates[activePanId], [panStates, activePanId]);

  return {
    config,
    viewMode,
    activePanId,
    panStates,
    activePanState,
    tasks,
    totalSpeedBps,
    activeCount,
    speedHistory,
    commandPaletteOpen,
    scriptMenuOpen,
    shouldShowPanView,
    toast,
    pulseTick,

    setViewMode,
    setCommandPaletteOpen,
    setScriptMenuOpen,
    switchPan,
    openShareLink,
    panAction,
    setPanBounds,
    triggerScriptMenu,
    enqueueDownload,
    pauseDownload,
    resumeDownload,
    retryDownload,
    updateDownloadUrl,
    removeDownload,
    clearCompletedDownloads,
    pushExternal,
    testExternal,
    copyCommand,
    copyText,
    updateConfig,
    cycleTheme,
    selectDirectory,
    openPath,
    showInFolder,
    windowControl,
    showToast,
    dismissToast
  };
}

export type AppStore = ReturnType<typeof useAppStore>;
