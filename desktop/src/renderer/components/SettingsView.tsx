import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  FolderOpen,
  Gauge,
  Info,
  Monitor,
  Moon,
  Plus,
  Save,
  Send,
  Sliders,
  Star,
  Sun,
  Trash2,
  Wifi,
  XCircle
} from 'lucide-react';
import { clamp, MAX_DOWNLOAD_THREADS } from '../../shared/format';
import type {
  AbdmConfig,
  AppConfig,
  AppConfigPatch,
  AppVersionInfo,
  Aria2ServerConfig,
  BitCometConfig,
  ExternalPushTarget,
  ExternalTestResult,
  IdmConfig,
  ThemeMode
} from '../../shared/types';

export interface SettingsViewProps {
  config: AppConfig | null;
  onUpdateConfig: (patch: AppConfigPatch, silent?: boolean) => Promise<AppConfig | null>;
  onSelectDirectory: (defaultPath?: string) => Promise<string | null>;
  onOpenPath: (targetPath: string) => void;
  onTestExternal: (
    target: ExternalPushTarget,
    override?: Partial<AppConfig['external']>
  ) => Promise<ExternalTestResult>;
}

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
  onUpdateConfig,
  onSelectDirectory,
  onOpenPath,
  onTestExternal
}: SettingsViewProps) {
  const [extTab, setExtTab] = useState<ExternalTab>('aria2');
  const [versionInfo, setVersionInfo] = useState<AppVersionInfo | null>(null);

  const [speedLimitMb, setSpeedLimitMb] = useState<string>('0');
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
  }, [config]);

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

        {/* Card 2: Built-in Multi-thread Download Engine */}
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
              <div className="range-wrap">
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
                <div className="field-group" style={{ gridColumn: '1 / -1' }}>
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

        {/* Card 4: About */}
        <section className="settings-card">
          <div className="settings-card-head">
            <div>
              <div className="settings-card-title">
                <Info size={16} strokeWidth={2.1} />
                <span>关于 LinkSwift Desktop</span>
              </div>
              <div className="settings-card-desc">
                9 大网盘直链高速下载桌面端 · 内置隔离网盘会话与多线程分片下载引擎
              </div>
            </div>
          </div>

          <div className="about-grid">
            <div className="about-item">
              <span className="about-k">应用版本</span>
              <span className="about-v">v{versionInfo?.appVersion ?? '1.0.0'}</span>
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

          <div className="license-note">
            <strong>开源许可：GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later)</strong>
            <br />
            本桌面端基于 LinkSwift 原版用户脚本构建，完整保留原版脚本的 9 大网盘直链解析能力，
            并通过独立持久分区、原生 GM_* 桥接与本地多线程分片引擎提供免浏览器插件的桌面体验。
          </div>
        </section>
      </div>
    </div>
  );
}
