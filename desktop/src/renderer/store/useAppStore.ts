import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getPanMeta, isHttpUrl, PANS } from '../../shared/pans';
import { describeClipboardEvent, resolveStartupViewMode } from '../clipboardActions';
import { externalPushToast } from '../downloadFeedback';
import type {
  AppConfig,
  AppConfigPatch,
  BackupExportResult,
  BackupImportResult,
  ClipboardLinkEvent,
  CommandFormat,
  DownloadStatus,
  DownloadTaskSnapshot,
  DriverMode,
  DriverSummary,
  EnqueueDownloadInput,
  ExternalPushRequest,
  ExternalPushResult,
  ExternalTestResult,
  PanBounds,
  PanHibernateResult,
  PanId,
  PanNavAction,
  PanRuntimeStats,
  PanViewState,
  ResourceLedgerItem,
  ResourceLedgerUpsertInput,
  ThemeMode,
  ToastMessage,
  Unsubscribe,
  UpdateTaskUrlInput,
  WebDavMountInput,
  WebDavMountPublic,
  WebDavTestResult,
  WindowControlAction
} from '../../shared/types';

export type ViewMode = 'hub' | 'pan' | 'webdav' | 'downloads' | 'settings';

const DEFAULT_NATIVE_PANS: ReadonlySet<PanId> = new Set<PanId>(PANS.map((pan) => pan.id));

function resolvePanDisplayMode(
  panId: PanId,
  drivers: DriverSummary[],
  driversLoaded: boolean,
  overrides: Partial<Record<PanId, DriverMode>>
): DriverMode {
  const hasNative = driversLoaded
    ? drivers.some((driver) => driver.panId === panId && driver.mode === 'native')
    : DEFAULT_NATIVE_PANS.has(panId);
  if (!hasNative) {
    return 'compat-web';
  }
  return overrides[panId] ?? 'native';
}

const INITIAL_RUNTIME_STATS: PanRuntimeStats = {
  liveViewCount: 0,
  maxCachedViews: 3,
  livePanIds: []
};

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
  const [viewMode, setViewModeState] = useState<ViewMode>('hub');
  const [activePanId, setActivePanId] = useState<PanId>(INITIAL_PAN_ID);
  const [panStates, setPanStates] = useState<Record<PanId, PanViewState>>(createInitialPanStates);
  const [runtimeStats, setRuntimeStats] = useState<PanRuntimeStats>(INITIAL_RUNTIME_STATS);
  const [drivers, setDrivers] = useState<DriverSummary[]>([]);
  const [driversLoaded, setDriversLoaded] = useState<boolean>(false);
  const [webdavMounts, setWebdavMounts] = useState<WebDavMountPublic[]>([]);
  const [panDisplayModes, setPanDisplayModes] = useState<Partial<Record<PanId, DriverMode>>>({});
  const [activeWebDavMountId, setActiveWebDavMountId] = useState<string | null>(null);
  const [ledgerItems, setLedgerItems] = useState<ResourceLedgerItem[]>([]);
  const [clipboardPrompt, setClipboardPrompt] = useState<ClipboardLinkEvent | null>(null);
  const [clipboardBusyEventId, setClipboardBusyEventId] = useState<string | null>(null);
  const [prefillCommandText, setPrefillCommandText] = useState<string | null>(null);
  const [tasks, setTasks] = useState<DownloadTaskSnapshot[]>([]);
  const [totalSpeedBps, setTotalSpeedBps] = useState<number>(0);
  const [activeCount, setActiveCount] = useState<number>(0);
  const speedSecond = useRef(0);
  const [speedHistory, setSpeedHistory] = useState<number[]>(() =>
    Array.from({ length: SPEED_HISTORY_LENGTH }, () => 0)
  );
  const [commandPaletteOpen, setCommandPaletteOpenState] = useState<boolean>(false);
  const [scriptMenuOpen, setScriptMenuOpenState] = useState<boolean>(false);
  const [webDavModalOpen, setWebDavModalOpenState] = useState<boolean>(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [pulseTick, setPulseTick] = useState<number>(0);

  const mountedRef = useRef<boolean>(true);
  const toastTimerRef = useRef<number | null>(null);
  const prevActiveCountRef = useRef<number>(0);
  const panSwitchSeqRef = useRef<number>(0);
  const configDirtyRef = useRef<boolean>(false);
  const userNavigatedRef = useRef<boolean>(false);
  const hasRealtimeTelemetryRef = useRef<boolean>(false);
  const panStateDirtyRef = useRef<Set<PanId>>(new Set());
  const panMountedRef = useRef<Map<PanId, boolean | undefined>>(new Map());
  const prevTaskStatusRef = useRef<Map<string, DownloadStatus>>(new Map());
  const clipboardPromptRef = useRef<ClipboardLinkEvent | null>(null);
  clipboardPromptRef.current = clipboardPrompt;
  const clipboardBusyEventIdRef = useRef<string | null>(null);
  const commandPaletteOpenRef = useRef<boolean>(false);
  commandPaletteOpenRef.current = commandPaletteOpen;
  const viewModeRef = useRef<ViewMode>(viewMode);
  viewModeRef.current = viewMode;
  const activePanIdRef = useRef<PanId>(activePanId);
  activePanIdRef.current = activePanId;
  const driversRef = useRef<DriverSummary[]>(drivers);
  driversRef.current = drivers;
  const driversLoadedRef = useRef<boolean>(driversLoaded);
  driversLoadedRef.current = driversLoaded;
  const panDisplayModesRef = useRef<Partial<Record<PanId, DriverMode>>>(panDisplayModes);
  panDisplayModesRef.current = panDisplayModes;
  const activeWebDavMountIdRef = useRef<string | null>(activeWebDavMountId);
  activeWebDavMountIdRef.current = activeWebDavMountId;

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
  const activePanHasNativeDriver = useMemo(
    () =>
      driversLoaded
        ? drivers.some((driver) => driver.panId === activePanId && driver.mode === 'native')
        : DEFAULT_NATIVE_PANS.has(activePanId),
    [drivers, driversLoaded, activePanId]
  );

  const activePanDisplayMode: DriverMode = useMemo(
    () => resolvePanDisplayMode(activePanId, drivers, driversLoaded, panDisplayModes),
    [activePanId, drivers, driversLoaded, panDisplayModes]
  );

  const shouldShowPanView =
    viewMode === 'pan' &&
    activePanDisplayMode === 'compat-web' &&
    !commandPaletteOpen &&
    !scriptMenuOpen &&
    !webDavModalOpen;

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
        if (commandPaletteOpenRef.current) {
          setPrefillCommandText(null);
          setCommandPaletteOpenState(false);
        } else {
          setCommandPaletteOpenState(true);
        }
        return;
      }
      if (event.key === 'Escape') {
        setCommandPaletteOpenState(false);
        setPrefillCommandText(null);
        setScriptMenuOpenState(false);
        setWebDavModalOpenState(false);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const refreshRuntimeStats = useCallback(async () => {
    const api = window.linkswift;
    if (!api?.pan?.getRuntimeStats) return;
    try {
      const stats = await api.pan.getRuntimeStats();
      if (mountedRef.current && stats) {
        setRuntimeStats(stats);
      }
    } catch {
      // Non-fatal during shutdown or early boot
    }
  }, []);

  const refreshLedger = useCallback(async () => {
    const api = window.linkswift;
    if (!api?.ledger?.list) return;
    try {
      const items = await api.ledger.list();
      if (mountedRef.current && Array.isArray(items)) {
        setLedgerItems(items);
      }
    } catch {
      // Non-fatal during shutdown or early boot
    }
  }, []);

  const refreshDrivers = useCallback(async () => {
    const api = window.linkswift;
    if (!api?.driver?.listDrivers) return;
    try {
      const list = await api.driver.listDrivers();
      if (mountedRef.current && Array.isArray(list)) {
        driversRef.current = list;
        driversLoadedRef.current = true;
        setDrivers(list);
        setDriversLoaded(true);
      }
    } catch {
      // Non-fatal during shutdown or early boot
    }
  }, []);

  const refreshWebDavMounts = useCallback(async () => {
    const api = window.linkswift;
    if (!api?.webdav?.listMounts) return;
    try {
      const mounts = await api.webdav.listMounts();
      if (mountedRef.current && Array.isArray(mounts)) {
        setWebdavMounts(mounts);
      }
    } catch {
      // Non-fatal during shutdown or early boot
    }
  }, []);

  const syncTasks = useCallback((list: DownloadTaskSnapshot[]) => {
    setTasks(list);
    let speed = 0;
    let active = 0;
    const statusMap = new Map<string, DownloadStatus>();
    for (const item of list) {
      statusMap.set(item.id, item.status);
      if (isActiveDownloadStatus(item.status)) {
        active += 1;
        speed += item.speedBps || 0;
      }
    }
    prevTaskStatusRef.current = statusMap;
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
        let completedTransition = false;
        const statusMap = prevTaskStatusRef.current;

        for (const task of payload.tasks) {
          const prevStatus = statusMap.get(task.id);
          if (task.status === 'completed' && prevStatus !== undefined && prevStatus !== 'completed') {
            completedTransition = true;
          }
          statusMap.set(task.id, task.status);
        }

        if (payload.activeOnly) {
          if (payload.tasks.length > 0) {
            const updates = new Map(payload.tasks.map((task) => [task.id, task]));
            setTasks((prev) => {
              let changed = false;
              const next = prev.map((task) => {
                const updated = updates.get(task.id);
                if (updated && updated !== task) {
                  changed = true;
                  return updated;
                }
                return task;
              });
              return changed ? next : prev;
            });
          }
        } else {
          hasRealtimeTelemetryRef.current = true;
          const nextMap = new Map<string, DownloadStatus>();
          for (const task of payload.tasks) {
            nextMap.set(task.id, task.status);
          }
          prevTaskStatusRef.current = nextMap;
          setTasks(payload.tasks);
        }

        if (completedTransition) {
          void refreshLedger();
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
        const prevMounted = panMountedRef.current.get(state.panId);
        panMountedRef.current.set(state.panId, state.mounted);
        panStateDirtyRef.current.add(state.panId);
        setPanStates((prev) => ({
          ...prev,
          [state.panId]: state
        }));
        if (prevMounted !== state.mounted) {
          void refreshRuntimeStats();
        }
      }),

      api.onToast((incoming) => {
        if (disposed) return;
        showToast(incoming);
      }),

      api.onOpenCommandPalette(() => {
        if (disposed) return;
        setScriptMenuOpenState(false);
        setCommandPaletteOpenState(true);
      }),

      api.onClipboardLink((incoming) => {
        if (disposed) return;
        setClipboardPrompt(incoming);
      }),

      api.onConfigChanged((next) => {
        if (disposed || !mountedRef.current) return;
        setConfig(next);
      })
    ];

    void (async () => {
      try {
        const [
          loadedConfig,
          loadedStates,
          loadedTasks,
          loadedStats,
          loadedLedger,
          loadedDriversResult,
          loadedMounts
        ] = await Promise.all([
          api.app.getConfig(),
          api.pan.getStates(),
          api.download.list(),
          api.pan.getRuntimeStats().catch(() => INITIAL_RUNTIME_STATS),
          api.ledger.list().catch(() => []),
          api.driver?.listDrivers
            ? api.driver
                .listDrivers()
                .then(
                  (list) => ({ ok: true as const, list: Array.isArray(list) ? list : [] }),
                  () => ({ ok: false as const, list: [] as DriverSummary[] })
                )
            : Promise.resolve({ ok: false as const, list: [] as DriverSummary[] }),
          api.webdav?.listMounts
            ? api.webdav.listMounts().catch(() => [] as WebDavMountPublic[])
            : Promise.resolve([] as WebDavMountPublic[])
        ]);
        if (disposed) return;

        if (loadedDriversResult.ok) {
          driversRef.current = loadedDriversResult.list;
          driversLoadedRef.current = true;
          setDrivers(loadedDriversResult.list);
          setDriversLoaded(true);
        }

        if (Array.isArray(loadedMounts)) {
          setWebdavMounts(loadedMounts);
        }

        if (!configDirtyRef.current) {
          setConfig(loadedConfig);
        }

        if (Array.isArray(loadedStates) && loadedStates.length > 0) {
          setPanStates((prev) => {
            const next = { ...prev };
            for (const st of loadedStates) {
              if (!panStateDirtyRef.current.has(st.panId)) {
                next[st.panId] = st;
                panMountedRef.current.set(st.panId, st.mounted);
              }
            }
            return next;
          });
        }

        if (loadedStats) {
          setRuntimeStats(loadedStats);
        }

        if (Array.isArray(loadedLedger)) {
          setLedgerItems(loadedLedger);
        }

        if (!hasRealtimeTelemetryRef.current) {
          syncTasks(loadedTasks);
        }

        if (!userNavigatedRef.current) {
          const resolution = resolveStartupViewMode(loadedConfig);
          setActivePanId(resolution.initialPanId);
          setViewModeState(resolution.viewMode);

          if (resolution.viewMode === 'pan') {
            const initialMode = resolvePanDisplayMode(
              resolution.initialPanId,
              driversRef.current,
              driversLoadedRef.current,
              panDisplayModesRef.current
            );
            if (initialMode === 'compat-web') {
              const seq = ++panSwitchSeqRef.current;
              try {
                const state = await api.pan.switch(resolution.initialPanId);
                if (!disposed && panSwitchSeqRef.current === seq && state) {
                  panMountedRef.current.set(state.panId, state.mounted);
                  panStateDirtyRef.current.add(state.panId);
                  setPanStates((prev) => ({
                    ...prev,
                    [state.panId]: state
                  }));
                }
                if (!disposed) {
                  void refreshRuntimeStats();
                }
              } catch (err) {
                if (!disposed && panSwitchSeqRef.current === seq) {
                  showToast({
                    level: 'error',
                    text: toErrorMessage(err, '恢复上次网盘失败')
                  });
                }
              }
            }
          }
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
  }, [refreshLedger, refreshRuntimeStats, showToast, syncTasks]);

  const setViewMode = useCallback((mode: ViewMode) => {
    userNavigatedRef.current = true;
    if (mode !== 'pan') {
      panSwitchSeqRef.current += 1;
      setScriptMenuOpenState(false);
    }
    setViewModeState(mode);
  }, []);

  const setCommandPaletteOpen = useCallback((open: boolean) => {
    if (open) {
      setScriptMenuOpenState(false);
      setWebDavModalOpenState(false);
    } else {
      setPrefillCommandText(null);
    }
    setCommandPaletteOpenState(open);
  }, []);

  const openCommandPaletteWithPrefill = useCallback((prefill?: string) => {
    setScriptMenuOpenState(false);
    setWebDavModalOpenState(false);
    setPrefillCommandText(prefill ?? null);
    setCommandPaletteOpenState(true);
  }, []);

  const clearPrefillCommandText = useCallback(() => {
    setPrefillCommandText(null);
  }, []);

  const setScriptMenuOpen = useCallback((open: boolean) => {
    if (open) {
      setCommandPaletteOpenState(false);
      setWebDavModalOpenState(false);
      setPrefillCommandText(null);
    }
    setScriptMenuOpenState(open);
  }, []);

  const setWebDavModalOpen = useCallback((open: boolean) => {
    if (open) {
      setCommandPaletteOpenState(false);
      setScriptMenuOpenState(false);
      setPrefillCommandText(null);
    }
    setWebDavModalOpenState(open);
  }, []);

  const switchPan = useCallback(
    async (panId: PanId) => {
      userNavigatedRef.current = true;
      const seq = ++panSwitchSeqRef.current;
      setActivePanId(panId);
      setScriptMenuOpenState(false);
      setViewModeState('pan');
      const mode = resolvePanDisplayMode(
        panId,
        driversRef.current,
        driversLoadedRef.current,
        panDisplayModesRef.current
      );
      if (mode === 'native') {
        return;
      }
      const api = window.linkswift;
      if (!api) return;
      try {
        const state = await api.pan.switch(panId);
        if (!mountedRef.current || panSwitchSeqRef.current !== seq) return;
        if (state) {
          panMountedRef.current.set(state.panId, state.mounted);
          panStateDirtyRef.current.add(state.panId);
          setPanStates((prev) => ({
            ...prev,
            [state.panId]: state
          }));
        }
        void refreshRuntimeStats();
      } catch (err) {
        if (!mountedRef.current || panSwitchSeqRef.current !== seq) return;
        showToast({
          level: 'error',
          text: toErrorMessage(err, '切换网盘失败')
        });
      }
    },
    [refreshRuntimeStats, showToast]
  );

  const setPanDisplayMode = useCallback(
    async (panId: PanId, mode: DriverMode) => {
      const hasNative = driversLoadedRef.current
        ? driversRef.current.some((driver) => driver.panId === panId && driver.mode === 'native')
        : DEFAULT_NATIVE_PANS.has(panId);
      const nextMode: DriverMode = hasNative ? mode : 'compat-web';

      if (nextMode === 'native') {
        panSwitchSeqRef.current += 1;
        setScriptMenuOpenState(false);
        const nextOverrides: Partial<Record<PanId, DriverMode>> = {
          ...panDisplayModesRef.current,
          [panId]: 'native'
        };
        panDisplayModesRef.current = nextOverrides;
        setPanDisplayModes(nextOverrides);
        return;
      }

      if (activePanIdRef.current !== panId || viewModeRef.current !== 'pan') {
        const nextOverrides: Partial<Record<PanId, DriverMode>> = {
          ...panDisplayModesRef.current,
          [panId]: 'compat-web'
        };
        panDisplayModesRef.current = nextOverrides;
        setPanDisplayModes(nextOverrides);
        return;
      }

      const api = window.linkswift;
      if (!api) return;
      const seq = ++panSwitchSeqRef.current;
      try {
        const state = await api.pan.switch(panId);
        if (!mountedRef.current || panSwitchSeqRef.current !== seq) return;
        const nextOverrides: Partial<Record<PanId, DriverMode>> = {
          ...panDisplayModesRef.current,
          [panId]: 'compat-web'
        };
        panDisplayModesRef.current = nextOverrides;
        setPanDisplayModes(nextOverrides);
        if (state) {
          panMountedRef.current.set(state.panId, state.mounted);
          panStateDirtyRef.current.add(state.panId);
          setPanStates((prev) => ({
            ...prev,
            [state.panId]: state
          }));
        }
        void refreshRuntimeStats();
      } catch (err) {
        if (!mountedRef.current || panSwitchSeqRef.current !== seq) return;
        showToast({
          level: 'error',
          text: toErrorMessage(err, '切换至网页兼容模式失败')
        });
      }
    },
    [refreshRuntimeStats, showToast]
  );

  const selectWebDavMount = useCallback((mountId: string) => {
    userNavigatedRef.current = true;
    panSwitchSeqRef.current += 1;
    setScriptMenuOpenState(false);
    setActiveWebDavMountId(mountId);
    setViewModeState('webdav');
  }, []);

  const upsertWebDavMount = useCallback(
    async (input: WebDavMountInput): Promise<WebDavMountPublic | null> => {
      const api = window.linkswift;
      if (!api?.webdav?.upsertMount) return null;
      try {
        const saved = await api.webdav.upsertMount(input);
        await Promise.all([refreshWebDavMounts(), refreshDrivers()]);
        if (mountedRef.current) {
          showToast({
            level: 'success',
            text: `已保存 WebDAV 挂载：${saved.name}`
          });
        }
        return saved;
      } catch (err) {
        showToast({
          level: 'error',
          text: toErrorMessage(err, '保存 WebDAV 挂载失败')
        });
        return null;
      }
    },
    [refreshDrivers, refreshWebDavMounts, showToast]
  );

  const removeWebDavMount = useCallback(
    async (id: string): Promise<boolean> => {
      const api = window.linkswift;
      if (!api?.webdav?.removeMount) return false;
      try {
        const removed = await api.webdav.removeMount(id);
        if (removed) {
          if (activeWebDavMountIdRef.current === id) {
            activeWebDavMountIdRef.current = null;
            setActiveWebDavMountId(null);
            if (viewModeRef.current === 'webdav') {
              setViewModeState('hub');
            }
          }
          await Promise.all([refreshWebDavMounts(), refreshDrivers()]);
          if (mountedRef.current) {
            showToast({ level: 'info', text: '已移除 WebDAV 挂载' });
          }
        }
        return removed;
      } catch (err) {
        showToast({
          level: 'error',
          text: toErrorMessage(err, '移除 WebDAV 挂载失败')
        });
        return false;
      }
    },
    [refreshDrivers, refreshWebDavMounts, showToast]
  );

  const testWebDavMount = useCallback(
    async (input: WebDavMountInput): Promise<WebDavTestResult> => {
      const api = window.linkswift;
      if (!api?.webdav?.testMount) {
        return { ok: false, message: '桌面接口未就绪' };
      }
      try {
        return await api.webdav.testMount(input);
      } catch (err) {
        return { ok: false, message: toErrorMessage(err, '测试 WebDAV 连接失败') };
      }
    },
    []
  );

  const openShareLink = useCallback(
    async (panId: PanId, url: string, extractCode?: string) => {
      const seq = ++panSwitchSeqRef.current;
      const api = window.linkswift;
      const panMeta = getPanMeta(panId);
      if (!api) return;

      try {
        const state = await api.pan.openShare(panId, url, extractCode);
        if (!mountedRef.current || panSwitchSeqRef.current !== seq) return;
        userNavigatedRef.current = true;
        const nextOverrides: Partial<Record<PanId, DriverMode>> = {
          ...panDisplayModesRef.current,
          [panId]: 'compat-web'
        };
        panDisplayModesRef.current = nextOverrides;
        setPanDisplayModes(nextOverrides);
        setActivePanId(panId);
        setCommandPaletteOpenState(false);
        setPrefillCommandText(null);
        setScriptMenuOpenState(false);
        setViewModeState('pan');
        if (state) {
          panMountedRef.current.set(state.panId, state.mounted);
          panStateDirtyRef.current.add(state.panId);
          setPanStates((prev) => ({
            ...prev,
            [state.panId]: state
          }));
        }
        if (extractCode) {
          const copied = await api.app.copyText(extractCode).catch(() => false);
          if (!mountedRef.current || panSwitchSeqRef.current !== seq) return;
          showToast({
            level: 'success',
            text: copied
              ? `已打开 ${panMeta.shortName} 并尝试自动填入提取码（已同步复制）`
              : `已打开 ${panMeta.shortName} 并尝试自动填入提取码`
          });
        }
        void refreshRuntimeStats();
        void refreshLedger();
      } catch (err) {
        if (!mountedRef.current || panSwitchSeqRef.current !== seq) return;
        showToast({
          level: 'error',
          text: toErrorMessage(err, '打开分享链接失败')
        });
      }
    },
    [refreshLedger, refreshRuntimeStats, showToast]
  );

  const hibernateIdlePans = useCallback(async (): Promise<PanHibernateResult | null> => {
    const api = window.linkswift;
    if (!api?.pan?.hibernateIdle) return null;
    try {
      const result = await api.pan.hibernateIdle();
      await refreshRuntimeStats();
      showToast({
        level: 'info',
        text:
          result.evictedCount > 0
            ? `已释放 ${result.evictedCount} 个闲置网盘页面内存`
            : '当前没有可释放的闲置网盘页面'
      });
      return result;
    } catch (err) {
      showToast({
        level: 'error',
        text: toErrorMessage(err, '释放闲置网盘内存失败')
      });
      return null;
    }
  }, [refreshRuntimeStats, showToast]);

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
        const removed = await api.download.remove(id, deleteFile);
        hasRealtimeTelemetryRef.current = true;
        setTasks((prev) => prev.filter((item) => item.id !== id));
        showToast({
          level: 'info',
          text: !removed ? '任务已不存在' : deleteFile ? '已删除任务及本地文件' : '已移除下载任务'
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

  const pauseAllDownloads = useCallback(async () => {
    const api = window.linkswift;
    if (!api?.download?.pauseAll) return;
    try {
      const count = await api.download.pauseAll();
      await refreshDownloads();
      showToast({
        level: 'info',
        text: count > 0 ? `已暂停 ${count} 个活跃任务` : '当前没有可暂停的活跃任务'
      });
    } catch (err) {
      showToast({ level: 'error', text: toErrorMessage(err, '全部暂停失败') });
    }
  }, [refreshDownloads, showToast]);

  const resumeAllDownloads = useCallback(async () => {
    const api = window.linkswift;
    if (!api?.download?.resumeAll) return;
    try {
      const count = await api.download.resumeAll();
      await refreshDownloads();
      showToast({
        level: 'info',
        text: count > 0 ? `已继续 ${count} 个下载任务` : '当前没有可继续的已暂停任务'
      });
    } catch (err) {
      showToast({ level: 'error', text: toErrorMessage(err, '全部继续失败') });
    }
  }, [refreshDownloads, showToast]);

  const dismissClipboardPrompt = useCallback(
    async (muteMs?: number, expectedEvent?: ClipboardLinkEvent) => {
      const target = expectedEvent ?? clipboardPromptRef.current;
      if (!expectedEvent || clipboardPromptRef.current?.id === expectedEvent.id) {
        clipboardPromptRef.current = null;
        setClipboardPrompt(null);
      }
      const api = window.linkswift;
      if (api?.clipboard?.dismiss) {
        try {
          await api.clipboard.dismiss(target?.rawText, muteMs);
        } catch {
          // Non-fatal
        }
      }
      if (muteMs && muteMs > 0) {
        const minutes = Math.max(1, Math.round(muteMs / 60_000));
        showToast({ level: 'info', text: `已暂停剪贴板监听 ${minutes} 分钟` });
      }
    },
    [showToast]
  );

  const acceptClipboardPrompt = useCallback(async () => {
    const current = clipboardPromptRef.current;
    if (!current || clipboardBusyEventIdRef.current === current.id) return;
    const api = window.linkswift;
    if (!api) return;

    const isStillActive = () =>
      mountedRef.current && clipboardPromptRef.current?.id === current.id;

    const { detected } = current;
    if (detected.kind === 'direct') {
      await dismissClipboardPrompt(undefined, current);
      await enqueueDownload({ url: detected.url });
      return;
    }

    if (detected.panId === 'lanzou') {
      clipboardBusyEventIdRef.current = current.id;
      setClipboardBusyEventId(current.id);
      try {
        const result = await api.pan.resolveLanzou(detected.url, detected.extractCode);
        if (!isStillActive()) return;
        if (result.kind === 'file' && result.files[0]?.downloadUrl) {
          const file = result.files[0];
          await dismissClipboardPrompt(undefined, current);
          await enqueueDownload({
            url: file.downloadUrl!,
            filename: file.name,
            headers: file.headers,
            panId: 'lanzou'
          });
          return;
        }
        if (result.kind === 'file' && result.files[0]?.shareUrl) {
          const file = result.files[0];
          const direct = await api.pan.resolveLanzouFile(file.shareUrl, detected.extractCode);
          if (!isStillActive()) return;
          await dismissClipboardPrompt(undefined, current);
          await enqueueDownload({
            url: direct.url,
            filename: direct.filename || file.name,
            headers: direct.headers,
            panId: 'lanzou'
          });
          return;
        }
        await dismissClipboardPrompt(undefined, current);
        if (result.kind === 'browser_required') {
          await openShareLink('lanzou', detected.url, detected.extractCode);
        } else {
          setPrefillCommandText(current.rawText || detected.url);
          setScriptMenuOpenState(false);
          setCommandPaletteOpenState(true);
        }
      } catch (err) {
        if (!isStillActive()) return;
        await dismissClipboardPrompt(undefined, current);
        setPrefillCommandText(current.rawText || detected.url);
        setScriptMenuOpenState(false);
        setCommandPaletteOpenState(true);
        showToast({
          level: 'info',
          text: `${toErrorMessage(err, '蓝奏云直链解析未完成')}，已为您打开快捷面板`
        });
      } finally {
        if (clipboardBusyEventIdRef.current === current.id) {
          clipboardBusyEventIdRef.current = null;
        }
        if (mountedRef.current) {
          setClipboardBusyEventId((prev) => (prev === current.id ? null : prev));
        }
      }
      return;
    }

    await dismissClipboardPrompt(undefined, current);
    await openShareLink(detected.panId, detected.url, detected.extractCode);
  }, [dismissClipboardPrompt, enqueueDownload, openShareLink, showToast]);

  const saveClipboardPromptToLedger = useCallback(async () => {
    const current = clipboardPromptRef.current;
    if (!current) return;
    const api = window.linkswift;
    if (!api?.ledger?.upsert) return;
    const isStillActive = () =>
      mountedRef.current && clipboardPromptRef.current?.id === current.id;
    const desc = describeClipboardEvent(current);
    try {
      const saved = await api.ledger.upsert({
        url: current.detected.url,
        title: desc.title,
        ...(current.detected.kind === 'pan' ? { panId: current.detected.panId } : {}),
        ...(current.detected.kind === 'pan' && current.detected.extractCode
          ? { extractCode: current.detected.extractCode }
          : {}),
        status: 'saved',
        pinned: true
      });
      if (!saved) {
        if (!isStillActive()) return;
        showToast({ level: 'error', text: '该链接包含不支持的格式或凭据，无法收藏到台账' });
        return;
      }
      await refreshLedger();
      if (!isStillActive()) return;
      await dismissClipboardPrompt(undefined, current);
      showToast({ level: 'success', text: '已收藏到跨盘资源台账' });
    } catch (err) {
      if (!isStillActive()) return;
      showToast({ level: 'error', text: toErrorMessage(err, '收藏到台账失败') });
    }
  }, [dismissClipboardPrompt, refreshLedger, showToast]);

  const upsertLedgerItem = useCallback(
    async (input: ResourceLedgerUpsertInput): Promise<ResourceLedgerItem | null> => {
      const api = window.linkswift;
      if (!api?.ledger?.upsert) return null;
      try {
        const saved = await api.ledger.upsert(input);
        await refreshLedger();
        return saved;
      } catch (err) {
        showToast({ level: 'error', text: toErrorMessage(err, '保存资源台账失败') });
        return null;
      }
    },
    [refreshLedger, showToast]
  );

  const toggleLedgerPin = useCallback(
    async (id: string): Promise<ResourceLedgerItem | null> => {
      const api = window.linkswift;
      if (!api?.ledger?.togglePin) return null;
      try {
        const updated = await api.ledger.togglePin(id);
        await refreshLedger();
        return updated;
      } catch (err) {
        showToast({ level: 'error', text: toErrorMessage(err, '切换置顶状态失败') });
        return null;
      }
    },
    [refreshLedger, showToast]
  );

  const removeLedgerItem = useCallback(
    async (id: string): Promise<boolean> => {
      const api = window.linkswift;
      if (!api?.ledger?.remove) return false;
      try {
        const removed = await api.ledger.remove(id);
        await refreshLedger();
        return removed;
      } catch (err) {
        showToast({ level: 'error', text: toErrorMessage(err, '删除台账记录失败') });
        return false;
      }
    },
    [refreshLedger, showToast]
  );

  const clearUnpinnedLedger = useCallback(async (): Promise<number> => {
    const api = window.linkswift;
    if (!api?.ledger?.clearUnpinned) return 0;
    try {
      const removed = await api.ledger.clearUnpinned();
      await refreshLedger();
      showToast({
        level: 'info',
        text: removed > 0 ? `已清理 ${removed} 条未收藏记录` : '当前没有可清理的未收藏记录'
      });
      return removed;
    } catch (err) {
      showToast({ level: 'error', text: toErrorMessage(err, '清理台账失败') });
      return 0;
    }
  }, [refreshLedger, showToast]);

  const openExternalUrl = useCallback(
    async (url: string) => {
      const api = window.linkswift;
      if (!api) return;
      if (!isHttpUrl(url)) {
        showToast({ level: 'error', text: '仅支持打开 http:// 或 https:// 链接' });
        return;
      }
      try {
        const ok = await api.app.openExternal(url);
        if (!ok) {
          showToast({ level: 'error', text: '未能打开外部链接' });
        }
      } catch (err) {
        showToast({ level: 'error', text: toErrorMessage(err, '打开外部链接失败') });
      }
    },
    [showToast]
  );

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

  const exportBackup = useCallback(async (): Promise<BackupExportResult> => {
    const api = window.linkswift;
    if (!api?.app?.exportBackup) {
      return { canceled: false, error: '当前环境暂不支持导出备份' };
    }
    try {
      const res = await api.app.exportBackup();
      if (res.canceled) return res;
      if (res.error) {
        showToast({ level: 'error', text: res.error });
        return res;
      }
      const mountsCount = res.counts?.webdavMounts ?? 0;
      const ledgerCount = res.counts?.ledgerItems ?? 0;
      showToast({
        level: 'success',
        text: `已导出无密备份（含 ${mountsCount} 个 WebDAV 挂载、${ledgerCount} 条资源台账）`
      });
      return res;
    } catch (err) {
      const msg = toErrorMessage(err, '导出备份失败');
      showToast({ level: 'error', text: msg });
      return { canceled: false, error: msg };
    }
  }, [showToast]);

  const importBackup = useCallback(async (): Promise<BackupImportResult> => {
    const api = window.linkswift;
    if (!api?.app?.importBackup) {
      return { canceled: false, error: '当前环境暂不支持导入备份' };
    }
    try {
      const res = await api.app.importBackup();
      if (res.canceled) return res;
      if (res.error) {
        showToast({ level: 'error', text: res.error });
        return res;
      }
      await Promise.all([
        api.app
          .getConfig()
          .then((fresh) => {
            if (mountedRef.current && fresh) {
              setConfig(fresh);
            }
          })
          .catch(() => undefined),
        refreshWebDavMounts(),
        refreshDrivers(),
        refreshLedger()
      ]);
      const info = res.imported;
      showToast({
        level: 'success',
        text: `已恢复配置（WebDAV +${info?.webdavAdded ?? 0}/更新 ${info?.webdavUpdated ?? 0}，台账 ${info?.ledgerImported ?? 0} 条）`
      });
      return res;
    } catch (err) {
      const msg = toErrorMessage(err, '导入备份失败');
      showToast({ level: 'error', text: msg });
      return { canceled: false, error: msg };
    }
  }, [showToast, refreshWebDavMounts, refreshDrivers, refreshLedger]);

  const activePanState = useMemo(() => panStates[activePanId], [panStates, activePanId]);

  return {
    config,
    viewMode,
    activePanId,
    panStates,
    activePanState,
    runtimeStats,
    drivers,
    webdavMounts,
    panDisplayModes,
    activePanHasNativeDriver,
    activePanDisplayMode,
    activeWebDavMountId,
    ledgerItems,
    clipboardPrompt,
    clipboardBusyEventId,
    prefillCommandText,
    tasks,
    totalSpeedBps,
    activeCount,
    speedHistory,
    commandPaletteOpen,
    scriptMenuOpen,
    webDavModalOpen,
    shouldShowPanView,
    toast,
    pulseTick,

    setViewMode,
    setCommandPaletteOpen,
    openCommandPaletteWithPrefill,
    clearPrefillCommandText,
    setScriptMenuOpen,
    setWebDavModalOpen,
    switchPan,
    setPanDisplayMode,
    selectWebDavMount,
    refreshDrivers,
    refreshWebDavMounts,
    upsertWebDavMount,
    removeWebDavMount,
    testWebDavMount,
    openShareLink,
    hibernateIdlePans,
    refreshRuntimeStats,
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
    pauseAllDownloads,
    resumeAllDownloads,
    dismissClipboardPrompt,
    acceptClipboardPrompt,
    saveClipboardPromptToLedger,
    upsertLedgerItem,
    toggleLedgerPin,
    removeLedgerItem,
    clearUnpinnedLedger,
    openExternalUrl,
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
    exportBackup,
    importBackup,
    showToast,
    dismissToast
  };
}

export type AppStore = ReturnType<typeof useAppStore>;
