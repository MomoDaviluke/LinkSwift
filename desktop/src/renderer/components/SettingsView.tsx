import { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  Gauge,
  HardDrive,
  Info,
  Layers,
  Loader2,
  MemoryStick,
  Monitor,
  Moon,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  ShieldCheck,
  Sliders,
  Star,
  Sun,
  Trash2,
  Upload,
  Wifi,
  XCircle
} from 'lucide-react';
import { clamp, MAX_DOWNLOAD_THREADS } from '../../shared/format';
import { getPanMeta } from '../../shared/pans';
import type {
  AbdmConfig,
  AppConfig,
  AppConfigPatch,
  AppVersionInfo,
  Aria2ServerConfig,
  BackupExportResult,
  BackupImportResult,
  BitCometConfig,
  CustomSiteEntry,
  ExternalPushTarget,
  ExternalTestResult,
  IdmConfig,
  PanId,
  PanRuntimeStats,
  StartupViewMode,
  ThemeMode,
  UpdateCheckResult,
  WebDavMountPublic
} from '../../shared/types';
import {
  getDefaultPanOrder,
  MAX_CUSTOM_SITES,
  movePanInOrder,
  normalizePanOrder,
  togglePanHidden,
  validateCustomSiteDraft
} from '../hubHelpers';

export interface SettingsViewProps {
  config: AppConfig | null;
  runtimeStats?: PanRuntimeStats;
  webdavMounts?: WebDavMountPublic[];
  onAddWebDavMount?: () => void;
  onEditWebDavMount?: (mount: WebDavMountPublic) => void;
  onRemoveWebDavMount?: (id: string) => Promise<boolean>;
  onUpdateConfig: (patch: AppConfigPatch, silent?: boolean) => Promise<AppConfig | null>;
  onSelectDirectory: (defaultPath?: string) => Promise<string | null>;
  onOpenPath: (targetPath: string) => void;
  onHibernateIdle?: () => void;
  onTestExternal: (
    target: ExternalPushTarget,
    override?: Partial<AppConfig['external']>
  ) => Promise<ExternalTestResult>;
  onExportBackup?: () => Promise<BackupExportResult>;
  onImportBackup?: () => Promise<BackupImportResult>;
}

const DEFAULT_RUNTIME_STATS: PanRuntimeStats = {
  liveViewCount: 0,
  maxCachedViews: 3,
  livePanIds: []
};

type ExternalTab = 'aria2' | 'abdm' | 'bitcomet' | 'idm';

const MB = 1024 * 1024;

function createAria2Node(index: number): Aria2ServerConfig {
  return {
    id: `aria2-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: `Aria2 节点 ${index}`,
    rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
    secret: '',
    dir: '',
    isDefault: false
  };
}

export function SettingsView({
  config,
  runtimeStats = DEFAULT_RUNTIME_STATS,
  webdavMounts = [],
  onAddWebDavMount,
  onEditWebDavMount,
  onRemoveWebDavMount,
  onUpdateConfig,
  onSelectDirectory,
  onOpenPath,
  onHibernateIdle,
  onTestExternal,
  onExportBackup,
  onImportBackup
}: SettingsViewProps) {
  const [extTab, setExtTab] = useState<ExternalTab>('aria2');
  const [versionInfo, setVersionInfo] = useState<AppVersionInfo | null>(null);
  const [newSiteName, setNewSiteName] = useState('');
  const [newSiteUrl, setNewSiteUrl] = useState('');
  const [newSiteError, setNewSiteError] = useState<string | null>(null);
  const [addingSite, setAddingSite] = useState(false);
  const [backupBusy, setBackupBusy] = useState<'export' | 'import' | null>(null);
  const [backupStatus, setBackupStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const [importSyncTick, setImportSyncTick] = useState(0);
  const mountedRef = useRef(true);
  const updateBusyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const panOrderRef = useRef<PanId[]>(getDefaultPanOrder());
  const hiddenPansRef = useRef<PanId[]>([]);
  const customSitesRef = useRef<CustomSiteEntry[]>([]);
  const pendingPanOrderRef = useRef(0);
  const pendingHiddenPansRef = useRef(0);
  const pendingCustomSitesRef = useRef(0);
  const addingSiteRef = useRef(false);
  const configRef = useRef<AppConfig | null>(config);
  configRef.current = config;

  const [speedLimitMb, setSpeedLimitMb] = useState<string>('0');
  const [focusSpeedLimitMb, setFocusSpeedLimitMb] = useState<string>('2');
  const [aria2Draft, setAria2Draft] = useState<Aria2ServerConfig[]>([]);
  const [abdmDraft, setAbdmDraft] = useState<AbdmConfig>({
    rpcUrl: 'http://127.0.0.1:15151',
    apiKey: '',
    dir: ''
  });
  const [bitcometDraft, setBitcometDraft] = useState<BitCometConfig>({
    rpcUrl: 'http://127.0.0.1:8080/panel/task_add_httpftp_result',
    username: '',
    password: '',
    dir: ''
  });
  const [idmDraft, setIdmDraft] = useState<IdmConfig>({
    exePath: '',
    dir: ''
  });

  const [testResults, setTestResults] = useState<Record<string, ExternalTestResult>>({});
  const [testingMap, setTestingMap] = useState<Record<string, boolean>>({});
  const testingRef = useRef<Record<string, boolean>>({});

  const dirtyRef = useRef({
    speed: false,
    focusSpeed: false,
    aria2: false,
    abdm: false,
    bitcomet: false,
    idm: false
  });

  useEffect(() => {
    if (!config) return;
    if (!dirtyRef.current.speed) {
      const mbVal = config.speedLimitBps > 0 ? +(config.speedLimitBps / MB).toFixed(2) : 0;
      setSpeedLimitMb(String(mbVal));
    }
    if (!dirtyRef.current.focusSpeed) {
      const focusMb = +(config.focusModeSpeedLimitBps / MB).toFixed(2);
      setFocusSpeedLimitMb(String(focusMb));
    }
    if (!dirtyRef.current.aria2) {
      setAria2Draft(config.external.aria2.map((s) => ({ ...s })));
    }
    if (!dirtyRef.current.abdm) {
      setAbdmDraft({ ...config.external.abdm });
    }
    if (!dirtyRef.current.bitcomet) {
      setBitcometDraft({ ...config.external.bitcomet });
    }
    if (!dirtyRef.current.idm) {
      setIdmDraft({ ...config.external.idm });
    }
    if (pendingPanOrderRef.current === 0) {
      panOrderRef.current = normalizePanOrder(config.panOrder);
    }
    if (pendingHiddenPansRef.current === 0) {
      hiddenPansRef.current = Array.isArray(config.hiddenPans) ? [...config.hiddenPans] : [];
    }
    if (pendingCustomSitesRef.current === 0) {
      customSitesRef.current = Array.isArray(config.customSites)
        ? config.customSites.map((s) => ({ ...s }))
        : [];
    }
  }, [config, importSyncTick]);

  useEffect(() => {
    const api = window.linkswift;
    if (!api) return;
    let active = true;
    api.app
      .getVersionInfo()
      .then((info) => {
        if (active) setVersionInfo(info);
      })
      .catch(() => {
        // Fallback labels are shown automatically
      });
    return () => {
      active = false;
    };
  }, []);

  if (!config) {
    return (
      <div className="scroll-view view-enter">
        <div className="settings-wrap">
          <div className="settings-card">
            <div className="setting-label">正在加载配置…</div>
          </div>
        </div>
      </div>
    );
  }

  const handlePickDownloadDir = async () => {
    const chosen = await onSelectDirectory(config.downloadDir);
    if (chosen) {
      await onUpdateConfig({ downloadDir: chosen });
    }
  };

  const handleCheckUpdates = async () => {
    const api = window.linkswift?.update;
    if (!api || updateBusyRef.current) return;
    updateBusyRef.current = true;
    setUpdateBusy(true);
    try {
      const result = await api.check(true);
      if (mountedRef.current) {
        setUpdateResult(result);
      }
    } catch (err) {
      if (mountedRef.current) {
        setUpdateResult({
          status: 'error',
          currentVersion: versionInfo?.appVersion ?? '2.0.0',
          checkedAt: Date.now(),
          fromCache: false,
          message:
            err instanceof Error && err.message.trim()
              ? err.message
              : '检查更新失败，请稍后重试'
        });
      }
    } finally {
      updateBusyRef.current = false;
      if (mountedRef.current) {
        setUpdateBusy(false);
      }
    }
  };

  const handleOpenUpdateRelease = async (url: string) => {
    const api = window.linkswift?.update;
    if (!api) return;
    try {
      const opened = await api.openRelease(url);
      if (!opened && mountedRef.current) {
        setUpdateResult((prev) =>
          prev
            ? {
                ...prev,
                message: '更新链接未通过安全校验或无法打开，请手动访问 GitHub Releases'
              }
            : prev
        );
      }
    } catch {
      if (mountedRef.current) {
        setUpdateResult((prev) =>
          prev ? { ...prev, message: '无法打开浏览器，请检查系统默认浏览器设置' } : prev
        );
      }
    }
  };

  const handleCommitSpeedLimit = async () => {
    const parsed = Number.parseFloat(speedLimitMb);
    const safeMb = Number.isFinite(parsed)
      ? clamp(Math.round(parsed * 100) / 100, 0, 10000)
      : 0;
    setSpeedLimitMb(String(safeMb));
    const bps = Math.round(safeMb * MB);
    if (bps === config.speedLimitBps) {
      dirtyRef.current.speed = false;
      return;
    }
    const saved = await onUpdateConfig({ speedLimitBps: bps });
    if (saved) {
      dirtyRef.current.speed = false;
    }
  };

  const handleCommitFocusSpeedLimit = async (overrideMb?: number) => {
    const parsed = overrideMb ?? Number.parseFloat(focusSpeedLimitMb);
    const safeMb = Number.isFinite(parsed)
      ? clamp(Math.round(parsed * 100) / 100, 0.1, 1024)
      : 2;
    setFocusSpeedLimitMb(String(safeMb));
    const bps = Math.round(safeMb * MB);
    if (bps === config.focusModeSpeedLimitBps) {
      dirtyRef.current.focusSpeed = false;
      return;
    }
    const saved = await onUpdateConfig({ focusModeSpeedLimitBps: bps }, true);
    if (saved) {
      dirtyRef.current.focusSpeed = false;
    }
  };

  const updateAria2Field = (
    id: string,
    field: keyof Omit<Aria2ServerConfig, 'id' | 'isDefault'>,
    value: string
  ) => {
    dirtyRef.current.aria2 = true;
    setAria2Draft((prev) =>
      prev.map((item) => (item.id === id ? { ...item, [field]: value } : item))
    );
  };

  const handleSaveAria2 = async () => {
    const saved = await onUpdateConfig({ external: { aria2: aria2Draft } });
    if (saved) {
      dirtyRef.current.aria2 = false;
      setAria2Draft(saved.external.aria2.map((s) => ({ ...s })));
    }
  };

  const handleSetDefaultAria2 = async (id: string) => {
    const next = aria2Draft.map((item) => ({ ...item, isDefault: item.id === id }));
    setAria2Draft(next);
    const saved = await onUpdateConfig({ external: { aria2: next } });
    if (saved) {
      dirtyRef.current.aria2 = false;
      setAria2Draft(saved.external.aria2.map((s) => ({ ...s })));
    }
  };

  const handleAddAria2 = () => {
    dirtyRef.current.aria2 = true;
    setAria2Draft((prev) => {
      const node = createAria2Node(prev.length + 1);
      if (prev.length === 0) node.isDefault = true;
      return [...prev, node];
    });
  };

  const handleRemoveAria2 = async (id: string) => {
    if (aria2Draft.length <= 1) return;
    const filtered = aria2Draft.filter((item) => item.id !== id);
    if (!filtered.some((item) => item.isDefault) && filtered.length > 0) {
      filtered[0] = { ...filtered[0], isDefault: true };
    }
    setAria2Draft(filtered);
    const saved = await onUpdateConfig({ external: { aria2: filtered } });
    if (saved) {
      dirtyRef.current.aria2 = false;
      setAria2Draft(saved.external.aria2.map((s) => ({ ...s })));
    }
  };

  const handleSaveAbdm = async () => {
    const saved = await onUpdateConfig({ external: { abdm: abdmDraft } });
    if (saved) {
      dirtyRef.current.abdm = false;
      setAbdmDraft({ ...saved.external.abdm });
    }
  };

  const handleSaveBitcomet = async () => {
    const saved = await onUpdateConfig({ external: { bitcomet: bitcometDraft } });
    if (saved) {
      dirtyRef.current.bitcomet = false;
      setBitcometDraft({ ...saved.external.bitcomet });
    }
  };

  const handleSaveIdm = async () => {
    const saved = await onUpdateConfig({ external: { idm: idmDraft } });
    if (saved) {
      dirtyRef.current.idm = false;
      setIdmDraft({ ...saved.external.idm });
    }
  };

  const handleTestAria2Node = async (server: Aria2ServerConfig) => {
    const key = `aria2:${server.id}`;
    if (testingRef.current[key]) return;
    testingRef.current[key] = true;
    setTestingMap((prev) => ({ ...prev, [key]: true }));
    try {
      const res = await onTestExternal('aria2', {
        aria2: [{ ...server, isDefault: true }]
      });
      setTestResults((prev) => ({ ...prev, [key]: res }));
    } finally {
      delete testingRef.current[key];
      setTestingMap((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const handleTestSingle = async (
    target: Exclude<ExternalPushTarget, 'aria2'>,
    override: Partial<AppConfig['external']>
  ) => {
    if (testingRef.current[target]) return;
    testingRef.current[target] = true;
    setTestingMap((prev) => ({ ...prev, [target]: true }));
    try {
      const res = await onTestExternal(target, override);
      setTestResults((prev) => ({ ...prev, [target]: res }));
    } finally {
      delete testingRef.current[target];
      setTestingMap((prev) => {
        const next = { ...prev };
        delete next[target];
        return next;
      });
    }
  };

  const themeOptions: ReadonlyArray<{ mode: ThemeMode; label: string; icon: typeof Sun }> = [
    { mode: 'light', label: '2A 温润白瓷', icon: Sun },
    { mode: 'dark', label: '曜石暗黑', icon: Moon },
    { mode: 'system', label: '跟随系统', icon: Monitor }
  ];

  const startupOptions: ReadonlyArray<{ mode: StartupViewMode; label: string }> = [
    { mode: 'hub', label: '聚合台' },
    { mode: 'downloads', label: '下载中心' },
    { mode: 'last-pan', label: '上次网盘' }
  ];

  const idleTimeoutOptions = [0, 3, 5, 10, 15];
  const currentIdleTimeout = config.viewIdleTimeoutMinutes ?? 5;
  const hasCustomIdleTimeout = !idleTimeoutOptions.includes(currentIdleTimeout);

  const orderedPanIds = normalizePanOrder(config.panOrder);
  const hiddenPanSet = new Set<PanId>(config.hiddenPans ?? []);
  const customSites = config.customSites ?? [];

  const handleMovePan = async (panId: PanId, direction: 'up' | 'down') => {
    const nextOrder = movePanInOrder(panOrderRef.current, panId, direction);
    panOrderRef.current = nextOrder;
    pendingPanOrderRef.current += 1;
    let saved: AppConfig | null = null;
    try {
      saved = await onUpdateConfig({ panOrder: nextOrder }, true);
    } finally {
      pendingPanOrderRef.current = Math.max(0, pendingPanOrderRef.current - 1);
      if (pendingPanOrderRef.current === 0) {
        if (saved) {
          panOrderRef.current = normalizePanOrder(saved.panOrder);
        } else if (configRef.current) {
          panOrderRef.current = normalizePanOrder(configRef.current.panOrder);
        }
      }
    }
  };

  const handleTogglePanHidden = async (panId: PanId) => {
    const nextHidden = togglePanHidden(hiddenPansRef.current, panId);
    hiddenPansRef.current = nextHidden;
    pendingHiddenPansRef.current += 1;
    let saved: AppConfig | null = null;
    try {
      saved = await onUpdateConfig({ hiddenPans: nextHidden }, true);
    } finally {
      pendingHiddenPansRef.current = Math.max(0, pendingHiddenPansRef.current - 1);
      if (pendingHiddenPansRef.current === 0) {
        if (saved) {
          hiddenPansRef.current = Array.isArray(saved.hiddenPans) ? [...saved.hiddenPans] : [];
        } else if (configRef.current) {
          hiddenPansRef.current = Array.isArray(configRef.current.hiddenPans)
            ? [...configRef.current.hiddenPans]
            : [];
        }
      }
    }
  };

  const handleResetPanLayout = async () => {
    const defaultOrder = getDefaultPanOrder();
    panOrderRef.current = defaultOrder;
    hiddenPansRef.current = [];
    pendingPanOrderRef.current += 1;
    pendingHiddenPansRef.current += 1;
    let saved: AppConfig | null = null;
    try {
      saved = await onUpdateConfig(
        { panOrder: defaultOrder, hiddenPans: [] },
        false
      );
    } finally {
      pendingPanOrderRef.current = Math.max(0, pendingPanOrderRef.current - 1);
      pendingHiddenPansRef.current = Math.max(0, pendingHiddenPansRef.current - 1);
      if (pendingPanOrderRef.current === 0) {
        if (saved) {
          panOrderRef.current = normalizePanOrder(saved.panOrder);
        } else if (configRef.current) {
          panOrderRef.current = normalizePanOrder(configRef.current.panOrder);
        }
      }
      if (pendingHiddenPansRef.current === 0) {
        if (saved) {
          hiddenPansRef.current = Array.isArray(saved.hiddenPans) ? [...saved.hiddenPans] : [];
        } else if (configRef.current) {
          hiddenPansRef.current = Array.isArray(configRef.current.hiddenPans)
            ? [...configRef.current.hiddenPans]
            : [];
        }
      }
    }
  };

  const normalizeSiteUrlKey = (rawUrl: string): string => {
    try {
      return new URL(rawUrl.trim()).href;
    } catch {
      return rawUrl.trim().toLowerCase();
    }
  };

  const handleAddCustomSite = async () => {
    if (addingSiteRef.current) return;
    const currentSites = customSitesRef.current;
    if (currentSites.length >= MAX_CUSTOM_SITES) {
      setNewSiteError(`最多添加 ${MAX_CUSTOM_SITES} 个自定义站点`);
      return;
    }
    const validation = validateCustomSiteDraft(newSiteName, newSiteUrl);
    if (!validation.ok) {
      setNewSiteError(validation.error);
      return;
    }
    const targetKey = normalizeSiteUrlKey(validation.url);
    if (currentSites.some((site) => normalizeSiteUrlKey(site.url) === targetKey)) {
      setNewSiteError('该站点地址已存在，请勿重复添加');
      return;
    }

    const existingIds = new Set(currentSites.map((s) => s.id));
    let nextId = `site-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    let suffix = 2;
    while (existingIds.has(nextId)) {
      nextId = `site-${Date.now()}-${suffix++}`;
    }

    const entry: CustomSiteEntry = {
      id: nextId,
      name: validation.name,
      url: validation.url
    };
    const nextSites = [...currentSites, entry];
    customSitesRef.current = nextSites;
    pendingCustomSitesRef.current += 1;
    addingSiteRef.current = true;
    setAddingSite(true);
    setNewSiteError(null);
    let saved: AppConfig | null = null;
    try {
      saved = await onUpdateConfig({ customSites: nextSites });
      if (saved) {
        setNewSiteName('');
        setNewSiteUrl('');
      }
    } finally {
      addingSiteRef.current = false;
      setAddingSite(false);
      pendingCustomSitesRef.current = Math.max(0, pendingCustomSitesRef.current - 1);
      if (pendingCustomSitesRef.current === 0) {
        if (saved) {
          customSitesRef.current = saved.customSites.map((s) => ({ ...s }));
        } else if (configRef.current) {
          customSitesRef.current = Array.isArray(configRef.current.customSites)
            ? configRef.current.customSites.map((s) => ({ ...s }))
            : [];
        }
      }
    }
  };

  const handleRemoveCustomSite = async (id: string) => {
    setNewSiteError(null);
    const nextSites = customSitesRef.current.filter((s) => s.id !== id);
    customSitesRef.current = nextSites;
    pendingCustomSitesRef.current += 1;
    let saved: AppConfig | null = null;
    try {
      saved = await onUpdateConfig({ customSites: nextSites });
    } finally {
      pendingCustomSitesRef.current = Math.max(0, pendingCustomSitesRef.current - 1);
      if (pendingCustomSitesRef.current === 0) {
        if (saved) {
          customSitesRef.current = saved.customSites.map((s) => ({ ...s }));
        } else if (configRef.current) {
          customSitesRef.current = Array.isArray(configRef.current.customSites)
            ? configRef.current.customSites.map((s) => ({ ...s }))
            : [];
        }
      }
    }
  };

  const renderTestResult = (key: string) => {
    const res = testResults[key];
    if (!res) return null;
    return (
      <div className={`test-result ${res.ok ? 'ok' : 'fail'}`}>
        {res.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
        <span>
          {res.message}
          {res.version ? `（版本：${res.version}）` : ''}
        </span>
      </div>
    );
  };

  return (
    <div className="scroll-view view-enter">
      <div className="settings-wrap">
        {/* Card 1: General & Appearance */}
        <section className="settings-card">
          <div className="settings-card-head">
            <div>
              <div className="settings-card-title">
                <Sliders size={16} strokeWidth={2.1} />
                <span>常规与外观</span>
              </div>
              <div className="settings-card-desc">管理默认保存路径、主题风格与系统托盘行为</div>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">默认下载目录</div>
              <div className="setting-help">内置高速下载引擎及新建任务的默认落盘目录</div>
            </div>
            <div className="setting-control">
              <span className="path-box" title={config.downloadDir}>
                {config.downloadDir}
              </span>
              <button type="button" className="btn-soft" onClick={() => void handlePickDownloadDir()}>
                更改目录
              </button>
              <button
                type="button"
                className="icon-btn"
                title="在资源管理器中打开"
                onClick={() => onOpenPath(config.downloadDir)}
              >
                <FolderOpen size={14} />
              </button>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">界面主题</div>
              <div className="setting-help">支持 2A 温润白瓷、曜石暗黑与系统深浅色联动</div>
            </div>
            <div className="setting-control">
              <div className="segmented" role="radiogroup" aria-label="界面主题">
                {themeOptions.map((opt) => {
                  const Icon = opt.icon;
                  return (
                    <button
                      key={opt.mode}
                      type="button"
                      role="radio"
                      aria-checked={config.theme === opt.mode}
                      className={config.theme === opt.mode ? 'active' : undefined}
                      onClick={() => void onUpdateConfig({ theme: opt.mode }, true)}
                    >
                      <Icon size={13} />
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">关闭主窗口时最小化到托盘</div>
              <div className="setting-help">保持后台多线程下载不中断，点击托盘图标可随时唤回</div>
            </div>
            <div className="setting-control">
              <button
                type="button"
                role="switch"
                aria-checked={config.minimizeToTray}
                className={`switch${config.minimizeToTray ? ' on' : ''}`}
                onClick={() => void onUpdateConfig({ minimizeToTray: !config.minimizeToTray })}
              >
                <span className="switch-thumb" />
              </button>
            </div>
          </div>
        </section>

        {/* Card 2: Aggregation Hub & Low-Footprint */}
        <section className="settings-card">
          <div className="settings-card-head">
            <div>
              <div className="settings-card-title">
                <Layers size={16} strokeWidth={2.1} />
                <span>聚合与低占用</span>
              </div>
              <div className="settings-card-desc">
                控制默认启动页、后台网盘休眠策略、剪贴板智能识别、网盘排序显隐及自定义站点
              </div>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">默认启动页</div>
              <div className="setting-help">选择「聚合台」可实现零网盘网页冷启动，大幅降低初始内存占用</div>
            </div>
            <div className="setting-control">
              <div className="segmented" role="radiogroup" aria-label="默认启动页">
                {startupOptions.map((opt) => (
                  <button
                    key={opt.mode}
                    type="button"
                    role="radio"
                    aria-checked={config.startupView === opt.mode}
                    className={config.startupView === opt.mode ? 'active' : undefined}
                    onClick={() => void onUpdateConfig({ startupView: opt.mode }, true)}
                  >
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">后台网盘闲置休眠</div>
              <div className="setting-help">
                超过设定时长未访问的后台网盘页将自动回收释放内存，保留登录态与页面地址
              </div>
            </div>
            <div className="setting-control">
              <select
                className="settings-select"
                aria-label="后台网盘闲置休眠时长"
                value={String(currentIdleTimeout)}
                onChange={(e) =>
                  void onUpdateConfig(
                    { viewIdleTimeoutMinutes: Number(e.target.value) },
                    true
                  )
                }
              >
                <option value="0">关闭自动休眠</option>
                <option value="3">3 分钟</option>
                <option value="5">5 分钟</option>
                <option value="10">10 分钟</option>
                <option value="15">15 分钟</option>
                {hasCustomIdleTimeout && (
                  <option value={String(currentIdleTimeout)}>
                    {currentIdleTimeout} 分钟（自定义）
                  </option>
                )}
              </select>
              <button
                type="button"
                className="btn-soft"
                onClick={onHibernateIdle}
                disabled={!onHibernateIdle || runtimeStats.liveViewCount === 0}
                title="立即释放闲置网盘页内存"
              >
                <MemoryStick size={13} />
                <span>释放 ({runtimeStats.liveViewCount}/{runtimeStats.maxCachedViews})</span>
              </button>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">缩到托盘自动休眠网盘</div>
              <div className="setting-help">隐藏到系统托盘时释放所有网盘页面内存，不影响后台下载引擎运行</div>
            </div>
            <div className="setting-control">
              <button
                type="button"
                role="switch"
                aria-label="缩到托盘自动休眠网盘"
                aria-checked={config.hibernateOnTray}
                className={`switch${config.hibernateOnTray ? ' on' : ''}`}
                onClick={() => void onUpdateConfig({ hibernateOnTray: !config.hibernateOnTray }, true)}
              >
                <span className="switch-thumb" />
              </button>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">剪贴板链接智能识别</div>
              <div className="setting-help">后台轻量识别 10 大网盘分享口令与 HTTP(S) 直链，浮条不抢占焦点</div>
            </div>
            <div className="setting-control">
              <button
                type="button"
                role="switch"
                aria-label="剪贴板链接智能识别"
                aria-checked={config.clipboardWatch}
                className={`switch${config.clipboardWatch ? ' on' : ''}`}
                onClick={() => void onUpdateConfig({ clipboardWatch: !config.clipboardWatch }, true)}
              >
                <span className="switch-thumb" />
              </button>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">按网盘自动分类归档下载目录</div>
              <div className="setting-help">开启后，默认下载目录内将按网盘短名（如「百度网盘」或「直链下载」）自动创建子文件夹</div>
            </div>
            <div className="setting-control">
              <button
                type="button"
                role="switch"
                aria-label="按网盘自动分类归档下载目录"
                aria-checked={config.archiveByPan}
                className={`switch${config.archiveByPan ? ' on' : ''}`}
                onClick={() => void onUpdateConfig({ archiveByPan: !config.archiveByPan }, true)}
              >
                <span className="switch-thumb" />
              </button>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">下载完成系统通知</div>
              <div className="setting-help">任务完成或直链失效需要续链时发送系统通知，点击通知可快速聚焦窗口</div>
            </div>
            <div className="setting-control">
              <button
                type="button"
                role="switch"
                aria-label="下载完成系统通知"
                aria-checked={config.notifyOnComplete}
                className={`switch${config.notifyOnComplete ? ' on' : ''}`}
                onClick={() => void onUpdateConfig({ notifyOnComplete: !config.notifyOnComplete }, true)}
              >
                <span className="switch-thumb" />
              </button>
            </div>
          </div>

          {/* Pan visibility & ordering */}
          <div className="settings-subcard">
            <div className="toolbar-row">
              <div>
                <div className="setting-label">网盘显示与排序</div>
                <div className="setting-help">隐藏的网盘会收纳进侧边栏「更多网盘」折叠菜单，不占用常用区域</div>
              </div>
              <button type="button" className="btn-xs" onClick={() => void handleResetPanLayout()}>
                <RotateCcw size={12} />
                <span>恢复默认</span>
              </button>
            </div>

            <div className="settings-pan-order">
              {orderedPanIds.map((panId, idx) => {
                const pan = getPanMeta(panId);
                const isHidden = hiddenPanSet.has(panId);
                return (
                  <div
                    key={panId}
                    className={`settings-pan-row${isHidden ? ' is-hidden' : ''}`}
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
                    <span className="settings-pan-name">{pan.name}</span>
                    {isHidden && <span className="settings-pan-tag">已隐藏</span>}
                    <div className="settings-pan-actions">
                      <button
                        type="button"
                        className="icon-btn compact-xs"
                        disabled={idx === 0}
                        onClick={() => void handleMovePan(panId, 'up')}
                        title="上移"
                        aria-label={`上移 ${pan.name}`}
                      >
                        <ArrowUp size={12} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn compact-xs"
                        disabled={idx === orderedPanIds.length - 1}
                        onClick={() => void handleMovePan(panId, 'down')}
                        title="下移"
                        aria-label={`下移 ${pan.name}`}
                      >
                        <ArrowDown size={12} />
                      </button>
                      <button
                        type="button"
                        className={`btn-xs${isHidden ? '' : ' accent'}`}
                        onClick={() => void handleTogglePanHidden(panId)}
                        title={isHidden ? '在常用列表显示' : '收纳至更多网盘'}
                      >
                        {isHidden ? <EyeOff size={12} /> : <Eye size={12} />}
                        <span>{isHidden ? '已隐藏' : '显示'}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* WebDAV / AList Native Mounts */}
          <div className="settings-subcard">
            <div className="toolbar-row">
              <div>
                <div className="setting-label">WebDAV / AList 原生挂载</div>
                <div className="setting-help">
                  将 OpenList / AList / NAS 直接挂载为原生文件台，密码仅在主进程加密保存（{webdavMounts.length}/16）
                </div>
              </div>
              {onAddWebDavMount && (
                <button
                  type="button"
                  className="btn-xs accent"
                  disabled={webdavMounts.length >= 16}
                  onClick={onAddWebDavMount}
                >
                  <Plus size={12} />
                  <span>添加挂载</span>
                </button>
              )}
            </div>

            {webdavMounts.length === 0 ? (
              <div className="settings-empty-note">
                尚未添加原生 WebDAV 挂载点。点击右上角「添加挂载」即可连接 OpenList / AList 或群晖/威联通 NAS。
              </div>
            ) : (
              <div className="settings-custom-sites">
                {webdavMounts.map((mount) => (
                  <div key={mount.id} className="settings-site-row">
                    <div className="settings-site-meta">
                      <HardDrive size={13.5} className="settings-site-icon" aria-hidden="true" />
                      <span className="settings-pan-name">{mount.name}</span>
                      <span className="settings-site-url" title={`${mount.baseUrl}${mount.rootPath}`}>
                        {mount.baseUrl}
                        {mount.rootPath !== '/' ? mount.rootPath : ''}
                      </span>
                    </div>
                    <div className="settings-pan-actions">
                      {onEditWebDavMount && (
                        <button
                          type="button"
                          className="btn-xs"
                          onClick={() => onEditWebDavMount(mount)}
                          aria-label={`编辑挂载 ${mount.name}`}
                        >
                          <Pencil size={11.5} />
                          <span>编辑</span>
                        </button>
                      )}
                      {onRemoveWebDavMount && (
                        <button
                          type="button"
                          className="btn-xs danger"
                          onClick={() => void onRemoveWebDavMount(mount.id)}
                          aria-label={`删除挂载 ${mount.name}`}
                        >
                          <Trash2 size={11.5} />
                          <span>删除</span>
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Custom Sites */}
          <div className="settings-subcard">
            <div className="toolbar-row">
              <div>
                <div className="setting-label">自定义站点（AList / WebDAV / NAS）</div>
                <div className="setting-help">
                  添加到聚合台与侧边栏的快捷入口，仅支持 http:// 或 https:// 地址（{customSites.length}/{MAX_CUSTOM_SITES}）
                </div>
              </div>
            </div>

            <div className="settings-site-form">
              <input
                type="text"
                className="text-input"
                value={newSiteName}
                onChange={(e) => {
                  setNewSiteName(e.target.value);
                  if (newSiteError) setNewSiteError(null);
                }}
                placeholder="名称（如：家庭 AList）"
                aria-label="自定义站点名称"
              />
              <input
                type="text"
                className="text-input mono"
                value={newSiteUrl}
                onChange={(e) => {
                  setNewSiteUrl(e.target.value);
                  if (newSiteError) setNewSiteError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleAddCustomSite();
                  }
                }}
                placeholder="https://alist.example.com"
                aria-label="自定义站点地址"
              />
              <button
                type="button"
                className="btn-cta"
                disabled={addingSite || customSites.length >= MAX_CUSTOM_SITES}
                onClick={() => void handleAddCustomSite()}
              >
                <Plus size={13} />
                <span>{addingSite ? '添加中…' : '添加'}</span>
              </button>
            </div>

            {newSiteError && (
              <div className="test-result fail">
                <XCircle size={13} />
                <span>{newSiteError}</span>
              </div>
            )}

            {customSites.length > 0 && (
              <div className="settings-custom-sites">
                {customSites.map((site) => (
                  <div key={site.id} className="settings-site-row">
                    <div className="settings-site-meta">
                      <span className="settings-pan-name">{site.name}</span>
                      <span className="settings-site-url" title={site.url}>
                        {site.url}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn-xs danger"
                      onClick={() => void handleRemoveCustomSite(site.id)}
                      aria-label={`删除站点 ${site.name}`}
                    >
                      <Trash2 size={11.5} />
                      <span>删除</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* Card 3: Built-in Multi-thread Download Engine */}
        <section className="settings-card">
          <div className="settings-card-head">
            <div>
              <div className="settings-card-title">
                <Gauge size={16} strokeWidth={2.1} />
                <span>内置多线程下载引擎</span>
              </div>
              <div className="settings-card-desc">
                支持 HTTP Range 分片并发、断点续传、过期直链热替换与全局令牌桶限速
              </div>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">默认分片线程数</div>
              <div className="setting-help">
                单个任务同时开启的分片连接数（推荐 8–32，单连接限速网盘可适当调高）
              </div>
            </div>
            <div className="setting-control">
              <div className="range-wrap range-wrap-presets">
                <div className="preset-group" role="group" aria-label="线程预设">
                  {(
                    [
                      { value: 16, label: '16 均衡' },
                      { value: 32, label: '32 高速' },
                      { value: 48, label: '48 千兆' }
                    ] as const
                  ).map((preset) => (
                    <button
                      key={preset.value}
                      type="button"
                      className={`preset-pill${config.defaultThreads === preset.value ? ' active' : ''}`}
                      onClick={() => void onUpdateConfig({ defaultThreads: preset.value }, true)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                <input
                  type="range"
                  min={1}
                  max={MAX_DOWNLOAD_THREADS}
                  step={1}
                  className="range-input"
                  value={config.defaultThreads}
                  onChange={(e) =>
                    void onUpdateConfig(
                      { defaultThreads: clamp(Number(e.target.value), 1, MAX_DOWNLOAD_THREADS) },
                      true
                    )
                  }
                />
                <span className="range-pill">{config.defaultThreads} 线程</span>
              </div>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">智能自适应并发（千兆优化）</div>
              <div className="setting-help">
                根据实时带宽与源站限流信号自动调节并发连接数（上限不超过上方线程设置），避免高并发触发 CDN 限流
              </div>
            </div>
            <div className="setting-control">
              <button
                type="button"
                role="switch"
                aria-label="智能自适应并发（千兆优化）"
                aria-checked={config.adaptiveConcurrency}
                className={`switch${config.adaptiveConcurrency ? ' on' : ''}`}
                onClick={() =>
                  void onUpdateConfig(
                    { adaptiveConcurrency: !config.adaptiveConcurrency },
                    true
                  )
                }
              >
                <span className="switch-thumb" />
              </button>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">全局最大并发任务数</div>
              <div className="setting-help">同时处于下载状态的任务上限，超出将自动排队</div>
            </div>
            <div className="setting-control">
              <div className="range-wrap">
                <input
                  type="range"
                  min={1}
                  max={5}
                  step={1}
                  className="range-input"
                  value={config.maxConcurrentTasks}
                  onChange={(e) =>
                    void onUpdateConfig(
                      { maxConcurrentTasks: clamp(Number(e.target.value), 1, 5) },
                      true
                    )
                  }
                />
                <span className="range-pill">{config.maxConcurrentTasks} 任务</span>
              </div>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">全局下载限速</div>
              <div className="setting-help">输入 0 表示不限制带宽，保留充足网络余量</div>
            </div>
            <div className="setting-control">
              <div className="num-input-wrap">
                <input
                  type="number"
                  min={0}
                  step={0.5}
                  className="text-input"
                  value={speedLimitMb}
                  onChange={(e) => {
                    dirtyRef.current.speed = true;
                    setSpeedLimitMb(e.target.value);
                  }}
                  onBlur={() => void handleCommitSpeedLimit()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      void handleCommitSpeedLimit();
                    }
                  }}
                />
                <span className="push-label">MB/s</span>
              </div>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">专注 / 游戏模式一键限速</div>
              <div className="setting-help">
                开启时立即套用下方专注限速，避免下载抢占游戏延迟或会议带宽；关闭后精准恢复上方常规限速
              </div>
            </div>
            <div className="setting-control">
              <div className="range-wrap range-wrap-presets">
                <div className="preset-group" role="group" aria-label="专注限速预设">
                  {[1, 2, 5, 10].map((mb) => {
                    const targetBps = mb * MB;
                    return (
                      <button
                        key={mb}
                        type="button"
                        className={`preset-pill${config.focusModeSpeedLimitBps === targetBps ? ' active' : ''}`}
                        onClick={() => void handleCommitFocusSpeedLimit(mb)}
                      >
                        {mb} MB/s
                      </button>
                    );
                  })}
                </div>
                <div className="num-input-wrap">
                  <input
                    type="number"
                    min={0.1}
                    max={1024}
                    step={0.5}
                    aria-label="专注模式限速 MB/s"
                    className="text-input"
                    value={focusSpeedLimitMb}
                    onChange={(e) => {
                      dirtyRef.current.focusSpeed = true;
                      setFocusSpeedLimitMb(e.target.value);
                    }}
                    onBlur={() => void handleCommitFocusSpeedLimit()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        void handleCommitFocusSpeedLimit();
                      }
                    }}
                  />
                  <span className="push-label">MB/s</span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="专注 / 游戏模式一键限速"
                  aria-checked={config.focusModeEnabled}
                  className={`switch${config.focusModeEnabled ? ' on' : ''}`}
                  onClick={() =>
                    void onUpdateConfig({ focusModeEnabled: !config.focusModeEnabled }, true)
                  }
                >
                  <span className="switch-thumb" />
                </button>
              </div>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">自动接管 LinkSwift 增强下载</div>
              <div className="setting-help">
                在网盘内触发 LinkSwift 直链下载时，自动送入内置多线程下载引擎并携带完整请求头
              </div>
            </div>
            <div className="setting-control">
              <button
                type="button"
                role="switch"
                aria-checked={config.autoInterceptScriptDownload}
                className={`switch${config.autoInterceptScriptDownload ? ' on' : ''}`}
                onClick={() =>
                  void onUpdateConfig({
                    autoInterceptScriptDownload: !config.autoInterceptScriptDownload
                  })
                }
              >
                <span className="switch-thumb" />
              </button>
            </div>
          </div>
        </section>

        {/* Card 3: External Downloaders */}
        <section className="settings-card">
          <div className="settings-card-head">
            <div>
              <div className="settings-card-title">
                <Send size={16} strokeWidth={2.1} />
                <span>外部下载器配置</span>
              </div>
              <div className="settings-card-desc">
                一键将网盘直链及鉴权 Header 推送至 Aria2、ABDM、BitComet 或 IDM
              </div>
            </div>
          </div>

          <div className="ext-tabs" role="tablist" aria-label="外部下载器类型">
            {(
              [
                { id: 'aria2', label: `Aria2 (${aria2Draft.length})` },
                { id: 'abdm', label: 'ABDM' },
                { id: 'bitcomet', label: 'BitComet' },
                { id: 'idm', label: 'IDM' }
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={extTab === tab.id}
                className={`btn-soft${extTab === tab.id ? ' active' : ''}`}
                onClick={() => setExtTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {extTab === 'aria2' && (
            <div className="ext-section">
              <div className="toolbar-row">
                <span className="setting-help">
                  支持配置多台本地或 NAS 上的 Aria2 JSON-RPC 节点，一键切换默认推送目标。
                </span>
                <div className="toolbar-actions">
                  <button type="button" className="btn-soft" onClick={handleAddAria2}>
                    <Plus size={13} />
                    新增节点
                  </button>
                  <button
                    type="button"
                    className="btn-cta"
                    onClick={() => void handleSaveAria2()}
                  >
                    <Save size={13} />
                    保存 Aria2
                  </button>
                </div>
              </div>

              <div className="aria2-list">
                {aria2Draft.map((server) => {
                  const testKey = `aria2:${server.id}`;
                  return (
                    <div
                      key={server.id}
                      className={`aria2-server-card${server.isDefault ? ' is-default' : ''}`}
                    >
                      <div className="aria2-server-head">
                        <div className="toolbar-actions">
                          <span className="setting-label">{server.name || '未命名节点'}</span>
                          {server.isDefault ? (
                            <span className="status-chip accent">默认节点</span>
                          ) : (
                            <button
                              type="button"
                              className="btn-xs"
                              onClick={() => void handleSetDefaultAria2(server.id)}
                            >
                              <Star size={11} />
                              设为默认
                            </button>
                          )}
                        </div>

                        <div className="toolbar-actions">
                          <button
                            type="button"
                            className="btn-xs"
                            disabled={Boolean(testingMap[testKey])}
                            onClick={() => void handleTestAria2Node(server)}
                          >
                            <Wifi size={11.5} />
                            {testingMap[testKey] ? '测试中…' : '测试连接'}
                          </button>
                          <button
                            type="button"
                            className="btn-xs danger"
                            disabled={aria2Draft.length <= 1}
                            onClick={() => void handleRemoveAria2(server.id)}
                          >
                            <Trash2 size={11.5} />
                            删除
                          </button>
                        </div>
                      </div>

                      <div className="form-grid-2">
                        <div className="field-group">
                          <label className="field-label">节点名称</label>
                          <input
                            type="text"
                            className="text-input"
                            value={server.name}
                            onChange={(e) => updateAria2Field(server.id, 'name', e.target.value)}
                            placeholder="本地 Aria2 / NAS"
                          />
                        </div>
                        <div className="field-group">
                          <label className="field-label">RPC 地址</label>
                          <input
                            type="text"
                            className="text-input mono"
                            value={server.rpcUrl}
                            onChange={(e) => updateAria2Field(server.id, 'rpcUrl', e.target.value)}
                            placeholder="http://127.0.0.1:6800/jsonrpc"
                          />
                        </div>
                        <div className="field-group">
                          <label className="field-label">RPC 密钥 (Secret)</label>
                          <input
                            type="password"
                            className="text-input mono"
                            value={server.secret}
                            onChange={(e) => updateAria2Field(server.id, 'secret', e.target.value)}
                            placeholder="留空则无鉴权"
                          />
                        </div>
                        <div className="field-group">
                          <label className="field-label">远端保存目录（可选）</label>
                          <input
                            type="text"
                            className="text-input mono"
                            value={server.dir}
                            onChange={(e) => updateAria2Field(server.id, 'dir', e.target.value)}
                            placeholder="留空使用 Aria2 默认目录"
                          />
                        </div>
                      </div>

                      {renderTestResult(testKey)}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {extTab === 'abdm' && (
            <div className="ext-section">
              <div className="form-grid-2">
                <div className="field-group">
                  <label className="field-label">ABDM RPC 地址</label>
                  <input
                    type="text"
                    className="text-input mono"
                    value={abdmDraft.rpcUrl}
                    onChange={(e) => {
                      dirtyRef.current.abdm = true;
                      setAbdmDraft((prev) => ({ ...prev, rpcUrl: e.target.value }));
                    }}
                    placeholder="http://127.0.0.1:15151"
                  />
                </div>
                <div className="field-group">
                  <label className="field-label">API Key（可选）</label>
                  <input
                    type="password"
                    className="text-input mono"
                    value={abdmDraft.apiKey}
                    onChange={(e) => {
                      dirtyRef.current.abdm = true;
                      setAbdmDraft((prev) => ({ ...prev, apiKey: e.target.value }));
                    }}
                    placeholder="如启用鉴权请填写"
                  />
                </div>
                <div className="field-group field-span-full">
                  <label className="field-label">保存目录（可选）</label>
                  <input
                    type="text"
                    className="text-input mono"
                    value={abdmDraft.dir}
                    onChange={(e) => {
                      dirtyRef.current.abdm = true;
                      setAbdmDraft((prev) => ({ ...prev, dir: e.target.value }));
                    }}
                    placeholder="留空使用 ABDM 默认下载目录"
                  />
                </div>
              </div>

              {renderTestResult('abdm')}

              <div className="toolbar-row">
                <span className="setting-help">兼容 AB Download Manager HTTP 集成端口。</span>
                <div className="toolbar-actions">
                  <button
                    type="button"
                    className="btn-soft"
                    disabled={Boolean(testingMap.abdm)}
                    onClick={() => void handleTestSingle('abdm', { abdm: abdmDraft })}
                  >
                    <Wifi size={13} />
                    {testingMap.abdm ? '测试中…' : '测试连接'}
                  </button>
                  <button
                    type="button"
                    className="btn-cta"
                    onClick={() => void handleSaveAbdm()}
                  >
                    <Save size={13} />
                    保存 ABDM
                  </button>
                </div>
              </div>
            </div>
          )}

          {extTab === 'bitcomet' && (
            <div className="ext-section">
              <div className="form-grid-2">
                <div className="field-group">
                  <label className="field-label">BitComet WebUI 地址</label>
                  <input
                    type="text"
                    className="text-input mono"
                    value={bitcometDraft.rpcUrl}
                    onChange={(e) => {
                      dirtyRef.current.bitcomet = true;
                      setBitcometDraft((prev) => ({ ...prev, rpcUrl: e.target.value }));
                    }}
                    placeholder="http://127.0.0.1:8080/panel/task_add_httpftp_result"
                  />
                </div>
                <div className="field-group">
                  <label className="field-label">保存目录（可选）</label>
                  <input
                    type="text"
                    className="text-input mono"
                    value={bitcometDraft.dir}
                    onChange={(e) => {
                      dirtyRef.current.bitcomet = true;
                      setBitcometDraft((prev) => ({ ...prev, dir: e.target.value }));
                    }}
                    placeholder="留空使用 BitComet 默认目录"
                  />
                </div>
                <div className="field-group">
                  <label className="field-label">WebUI 用户名</label>
                  <input
                    type="text"
                    className="text-input"
                    value={bitcometDraft.username}
                    onChange={(e) => {
                      dirtyRef.current.bitcomet = true;
                      setBitcometDraft((prev) => ({ ...prev, username: e.target.value }));
                    }}
                    placeholder="留空则不使用 Basic Auth"
                  />
                </div>
                <div className="field-group">
                  <label className="field-label">WebUI 密码</label>
                  <input
                    type="password"
                    className="text-input"
                    value={bitcometDraft.password}
                    onChange={(e) => {
                      dirtyRef.current.bitcomet = true;
                      setBitcometDraft((prev) => ({ ...prev, password: e.target.value }));
                    }}
                    placeholder="WebUI 登录密码"
                  />
                </div>
              </div>

              {renderTestResult('bitcomet')}

              <div className="toolbar-row">
                <span className="setting-help">
                  请在 BitComet 选项中开启远程下载 WebUI 界面以接收推送。
                </span>
                <div className="toolbar-actions">
                  <button
                    type="button"
                    className="btn-soft"
                    disabled={Boolean(testingMap.bitcomet)}
                    onClick={() => void handleTestSingle('bitcomet', { bitcomet: bitcometDraft })}
                  >
                    <Wifi size={13} />
                    {testingMap.bitcomet ? '测试中…' : '测试连接'}
                  </button>
                  <button
                    type="button"
                    className="btn-cta"
                    onClick={() => void handleSaveBitcomet()}
                  >
                    <Save size={13} />
                    保存 BitComet
                  </button>
                </div>
              </div>
            </div>
          )}

          {extTab === 'idm' && (
            <div className="ext-section">
              <div className="form-grid-2">
                <div className="field-group">
                  <label className="field-label">IDMan.exe 路径</label>
                  <input
                    type="text"
                    className="text-input mono"
                    value={idmDraft.exePath}
                    onChange={(e) => {
                      dirtyRef.current.idm = true;
                      setIdmDraft((prev) => ({ ...prev, exePath: e.target.value }));
                    }}
                    placeholder="留空自动探测 Program Files 路径"
                  />
                </div>
                <div className="field-group">
                  <label className="field-label">保存目录（可选）</label>
                  <input
                    type="text"
                    className="text-input mono"
                    value={idmDraft.dir}
                    onChange={(e) => {
                      dirtyRef.current.idm = true;
                      setIdmDraft((prev) => ({ ...prev, dir: e.target.value }));
                    }}
                    placeholder="留空使用默认下载目录"
                  />
                </div>
              </div>

              {renderTestResult('idm')}

              <div className="toolbar-row">
                <span className="setting-help">
                  仅限 Windows 平台，通过 CLI 参数调用 Internet Download Manager。
                </span>
                <div className="toolbar-actions">
                  <button
                    type="button"
                    className="btn-soft"
                    disabled={Boolean(testingMap.idm)}
                    onClick={() => void handleTestSingle('idm', { idm: idmDraft })}
                  >
                    <Wifi size={13} />
                    {testingMap.idm ? '检测中…' : '检测状态'}
                  </button>
                  <button
                    type="button"
                    className="btn-cta"
                    onClick={() => void handleSaveIdm()}
                  >
                    <Save size={13} />
                    保存 IDM
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>

        {/* Card 4: Portable Backup & Migration */}
        <section className="settings-card">
          <div className="settings-card-head">
            <div>
              <div className="settings-card-title">
                <ShieldCheck size={16} strokeWidth={2.1} />
                <span>配置与台账无密迁移</span>
              </div>
              <div className="settings-card-desc">
                导出或恢复偏好设置、自定义站点、WebDAV 挂载列表与跨盘资源台账，方便便携版换机迁移
              </div>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-label">无密备份文件（JSON）</div>
              <div className="setting-help">
                导出严格剥离所有密码、Token、Aria2 Secret 与 Cookie；导入时保留本机既有加密密码与有效下载目录
              </div>
            </div>
            <div className="setting-control">
              <button
                type="button"
                className="btn-soft"
                disabled={backupBusy !== null || !onExportBackup}
                onClick={() => {
                  if (!onExportBackup) return;
                  setBackupBusy('export');
                  setBackupStatus(null);
                  void onExportBackup()
                    .then((res) => {
                      if (!mountedRef.current || res.canceled) return;
                      if (res.error) {
                        setBackupStatus({ ok: false, text: res.error });
                      } else {
                        setBackupStatus({
                          ok: true,
                          text: `已导出无密备份（WebDAV ${res.counts?.webdavMounts ?? 0} 个 · 台账 ${res.counts?.ledgerItems ?? 0} 条）`
                        });
                      }
                    })
                    .finally(() => {
                      if (mountedRef.current) setBackupBusy(null);
                    });
                }}
              >
                <Download size={13} />
                <span>{backupBusy === 'export' ? '导出中…' : '导出无密备份'}</span>
              </button>
              <button
                type="button"
                className="btn-cta"
                disabled={backupBusy !== null || !onImportBackup}
                onClick={() => {
                  if (!onImportBackup) return;
                  setBackupBusy('import');
                  setBackupStatus(null);
                  void onImportBackup()
                    .then((res) => {
                      if (!mountedRef.current || res.canceled) return;
                      if (res.error) {
                        setBackupStatus({ ok: false, text: res.error });
                      } else {
                        dirtyRef.current = {
                          speed: false,
                          focusSpeed: false,
                          aria2: false,
                          abdm: false,
                          bitcomet: false,
                          idm: false
                        };
                        setImportSyncTick((n) => n + 1);
                        const info = res.imported;
                        setBackupStatus({
                          ok: true,
                          text: `已恢复配置（新增挂载 ${info?.webdavAdded ?? 0} · 更新 ${info?.webdavUpdated ?? 0} · 跳过 ${info?.webdavSkipped ?? 0} · 台账 ${info?.ledgerImported ?? 0} 条）`
                        });
                      }
                    })
                    .finally(() => {
                      if (mountedRef.current) setBackupBusy(null);
                    });
                }}
              >
                <Upload size={13} />
                <span>{backupBusy === 'import' ? '导入中…' : '导入备份恢复'}</span>
              </button>
            </div>
          </div>

          {backupStatus && (
            <div className={`test-result ${backupStatus.ok ? 'ok' : 'fail'}`}>
              {backupStatus.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
              <span>{backupStatus.text}</span>
            </div>
          )}
        </section>

        {/* Card 5: About */}
        <section className="settings-card">
          <div className="settings-card-head">
            <div>
              <div className="settings-card-title">
                <Info size={16} strokeWidth={2.1} />
                <span>关于 LinkSwift Desktop</span>
              </div>
              <div className="settings-card-desc">
                10 大网盘直链高速下载桌面端 · 内置隔离网盘会话与多线程分片下载引擎
              </div>
            </div>
          </div>

          <div className="about-grid">
            <div className="about-item">
              <span className="about-k">应用版本</span>
              <span className="about-v">v{versionInfo?.appVersion ?? '2.0.0'}</span>
            </div>
            <div className="about-item">
              <span className="about-k">原版 LinkSwift 脚本</span>
              <span className="about-v">v{versionInfo?.scriptVersion ?? '1.1.4'}</span>
            </div>
            <div className="about-item">
              <span className="about-k">Electron 运行时</span>
              <span className="about-v">v{versionInfo?.electronVersion ?? '—'}</span>
            </div>
            <div className="about-item">
              <span className="about-k">Node.js 运行时</span>
              <span className="about-v">v{versionInfo?.nodeVersion ?? '—'}</span>
            </div>
          </div>

          <div className="settings-subcard update-check-card">
            <div className="toolbar-row">
              <div>
                <div className="setting-label">应用内更新检查</div>
                <div className="setting-help">
                  从 GitHub Releases 获取最新版本信息，由你确认后前往 GitHub 下载；不会静默下载或自动覆盖当前程序
                </div>
              </div>
              <div className="toolbar-actions">
                <button
                  type="button"
                  className="btn-cta"
                  disabled={updateBusy}
                  onClick={() => void handleCheckUpdates()}
                >
                  {updateBusy ? (
                    <Loader2 size={13} className="spin-loop" />
                  ) : (
                    <RefreshCw size={13} />
                  )}
                  <span>{updateBusy ? '正在检查…' : '检查更新'}</span>
                </button>
              </div>
            </div>

            {updateResult && (
              <div className={`update-result is-${updateResult.status}`}>
                <div className="update-result-head">
                  <div className="update-version-line">
                    <span className="update-version-pill">
                      当前版本 v{updateResult.currentVersion || (versionInfo?.appVersion ?? '2.0.0')}
                    </span>
                    {updateResult.latestVersion && (
                      <span
                        className={`update-version-pill${
                          updateResult.status === 'update-available' ? ' is-new' : ''
                        }`}
                      >
                        最新版本 v{updateResult.latestVersion}
                      </span>
                    )}
                  </div>
                  {updateResult.fromCache && <span className="status-chip muted">10 分钟内缓存</span>}
                </div>

                <div
                  className={`update-message${
                    updateResult.status === 'update-available' ? ' has-update' : ''
                  }`}
                >
                  {updateResult.status === 'update-available' ? (
                    <CheckCircle2 size={14} />
                  ) : updateResult.status === 'error' || updateResult.status === 'rate-limited' ? (
                    <XCircle size={14} />
                  ) : (
                    <CheckCircle2 size={14} />
                  )}
                  <span>{updateResult.message}</span>
                </div>

                {updateResult.releaseName && (
                  <div className="update-release-name">{updateResult.releaseName}</div>
                )}

                {updateResult.releaseNotes && (
                  <pre className="update-notes" aria-label="更新日志摘要">
                    {updateResult.releaseNotes}
                  </pre>
                )}

                {updateResult.status === 'update-available' &&
                  (updateResult.releaseUrl || updateResult.downloadUrl) && (
                    <div className="update-actions">
                      {updateResult.releaseUrl && (
                        <button
                          type="button"
                          className="btn-cta"
                          onClick={() => {
                            if (updateResult.releaseUrl) {
                              void handleOpenUpdateRelease(updateResult.releaseUrl);
                            }
                          }}
                        >
                          <ExternalLink size={13} />
                          <span>去 GitHub 查看 Release</span>
                        </button>
                      )}
                      {updateResult.downloadUrl && (
                        <button
                          type="button"
                          className="btn-soft"
                          onClick={() => {
                            if (updateResult.downloadUrl) {
                              void handleOpenUpdateRelease(updateResult.downloadUrl);
                            }
                          }}
                        >
                          <Download size={13} />
                          <span>打开安装包下载链接</span>
                        </button>
                      )}
                    </div>
                  )}

                {updateResult.status === 'update-available' &&
                  !updateResult.releaseUrl &&
                  !updateResult.downloadUrl && (
                    <div className="update-actions">
                      <button
                        type="button"
                        className="btn-soft"
                        onClick={() =>
                          void handleOpenUpdateRelease(
                            'https://github.com/MomoDaviluke/LinkSwift/releases'
                          )
                        }
                      >
                        <ExternalLink size={13} />
                        <span>前往 GitHub Releases 手动查看</span>
                      </button>
                    </div>
                  )}
              </div>
            )}
          </div>

          <div className="license-note">
            <strong>开源许可：GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later)</strong>
            <br />
            本桌面端基于 LinkSwift 原版用户脚本构建，完整保留原版脚本的 9 大网盘直链解析能力并新增蓝奏云原生解析，
            并通过独立持久分区、原生 GM_* 桥接与本地多线程分片引擎提供免浏览器插件的桌面体验。
          </div>
        </section>
      </div>
    </div>
  );
}
