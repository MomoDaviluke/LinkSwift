import { lazy, Suspense, useCallback, useMemo, useState } from 'react';
import { formatSpeed } from '../shared/format';
import { getPanMeta } from '../shared/pans';
import type {
  AppConfig,
  DriverCapabilities,
  DriverMode,
  PanId,
  PanNavAction,
  WebDavMountPublic,
  WindowControlAction
} from '../shared/types';
import { ClipboardBar } from './components/ClipboardBar';
import { DownloadCenter } from './components/DownloadCenter';
import { HubView } from './components/HubView';
import { NativeDriveView } from './components/NativeDriveView';
import { PanViewport } from './components/PanViewport';
import { Sidebar } from './components/Sidebar';
import { ScriptMenuPopover, TopBar } from './components/TopBar';
import { WebDavMountModal } from './components/WebDavMountModal';
import { useAppStore } from './store/useAppStore';

const FALLBACK_CAPABILITIES: Record<string, DriverCapabilities> = {
  baidu: { browse: true, search: true, directDownload: true, shareResolve: false, authKind: 'oauth' },
  quark: { browse: true, search: true, directDownload: true, shareResolve: false, authKind: 'cookie' },
  lanzou: { browse: false, search: false, directDownload: true, shareResolve: true, authKind: 'none' },
  webdav: { browse: true, search: true, directDownload: true, shareResolve: false, authKind: 'basic' }
};

const SettingsView = lazy(() =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const CommandPalette = lazy(() =>
  import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette }))
);

export function App() {
  const store = useAppStore();
  const {
    activePanId,
    scriptMenuOpen,
    commandPaletteOpen,
    switchPan,
    setCommandPaletteOpen,
    setViewMode,
    cycleTheme,
    panAction,
    setScriptMenuOpen,
    copyText,
    triggerScriptMenu,
    updateConfig,
    showToast,
    clearCompletedDownloads,
    openShareLink,
    windowControl,
    setWebDavModalOpen,
    setPanDisplayMode,
    selectWebDavMount,
    removeWebDavMount
  } = store;

  const [editingWebDavMount, setEditingWebDavMount] = useState<WebDavMountPublic | null>(null);

  const activePanMeta = useMemo(() => getPanMeta(activePanId), [activePanId]);

  const activeWebDavMount = useMemo(
    () =>
      store.activeWebDavMountId
        ? store.webdavMounts.find((m) => m.id === store.activeWebDavMountId) ?? null
        : null,
    [store.activeWebDavMountId, store.webdavMounts]
  );

  const activeNativeDriverId =
    store.viewMode === 'webdav'
      ? activeWebDavMount
        ? `webdav:${activeWebDavMount.id}`
        : null
      : store.viewMode === 'pan' && store.activePanDisplayMode === 'native'
        ? activePanId
        : null;

  const activeDriverSummary = useMemo(
    () =>
      activeNativeDriverId
        ? store.drivers.find((d) => d.id === activeNativeDriverId) ?? null
        : null,
    [store.drivers, activeNativeDriverId]
  );

  const activeDriverCapabilities = useMemo<DriverCapabilities>(() => {
    if (activeDriverSummary) {
      return activeDriverSummary.capabilities;
    }
    if (store.viewMode === 'webdav') {
      return FALLBACK_CAPABILITIES.webdav;
    }
    return FALLBACK_CAPABILITIES[activePanId] ?? FALLBACK_CAPABILITIES.baidu;
  }, [activeDriverSummary, store.viewMode, activePanId]);

  const handleOpenAddWebDavMount = useCallback(() => {
    setEditingWebDavMount(null);
    setWebDavModalOpen(true);
  }, [setWebDavModalOpen]);

  const handleOpenEditWebDavMount = useCallback(
    (mount: WebDavMountPublic) => {
      setEditingWebDavMount(mount);
      setWebDavModalOpen(true);
    },
    [setWebDavModalOpen]
  );

  const handleEditActiveWebDavMount = useCallback(() => {
    if (!activeWebDavMount) return;
    setEditingWebDavMount(activeWebDavMount);
    setWebDavModalOpen(true);
  }, [activeWebDavMount, setWebDavModalOpen]);

  const handleCloseWebDavModal = useCallback(() => {
    setWebDavModalOpen(false);
    setEditingWebDavMount(null);
  }, [setWebDavModalOpen]);

  const handleSetPanDisplayMode = useCallback(
    (panId: PanId, mode: DriverMode) => {
      void setPanDisplayMode(panId, mode);
    },
    [setPanDisplayMode]
  );

  const handleSelectWebDavMount = useCallback(
    (mountId: string) => {
      selectWebDavMount(mountId);
    },
    [selectWebDavMount]
  );

  const handleSwitchActiveToCompat = useCallback(() => {
    void setPanDisplayMode(activePanId, 'compat-web');
  }, [activePanId, setPanDisplayMode]);

  const handleRemoveWebDavMount = useCallback(
    async (id: string) => removeWebDavMount(id),
    [removeWebDavMount]
  );

  const hiddenReason = scriptMenuOpen
    ? 'menu'
    : commandPaletteOpen
      ? 'palette'
      : null;

  const handleSelectPan = useCallback((panId: PanId) => {
    void switchPan(panId);
  }, [switchPan]);

  const handleOpenCommandPalette = useCallback(() => {
    setCommandPaletteOpen(true);
  }, [setCommandPaletteOpen]);

  const handleOpenCommandPaletteWithPrefill = useCallback(
    (prefill?: string) => {
      store.openCommandPaletteWithPrefill(prefill);
    },
    [store.openCommandPaletteWithPrefill]
  );

  const handleOpenHub = useCallback(() => {
    setViewMode('hub');
  }, [setViewMode]);

  const handleToggleFocusMode = useCallback(() => {
    const current = store.config;
    if (!current) return;
    const next = !current.focusModeEnabled;
    void updateConfig({ focusModeEnabled: next }, true).then((saved) => {
      if (!saved) return;
      showToast({
        level: 'info',
        text: next
          ? `已开启专注/游戏模式（限速 ${formatSpeed(saved.focusModeSpeedLimitBps)}）`
          : saved.speedLimitBps > 0
            ? `已关闭专注模式，恢复常规限速 ${formatSpeed(saved.speedLimitBps)}`
            : '已关闭专注模式，恢复不限速下载'
      });
    });
  }, [store.config, updateConfig, showToast]);

  const handleHibernateIdle = useCallback(() => {
    void store.hibernateIdlePans();
  }, [store.hibernateIdlePans]);

  const handlePauseAll = useCallback(() => {
    void store.pauseAllDownloads();
  }, [store.pauseAllDownloads]);

  const handleResumeAll = useCallback(() => {
    void store.resumeAllDownloads();
  }, [store.resumeAllDownloads]);

  const handleOpenExternal = useCallback(
    (url: string) => {
      void store.openExternalUrl(url);
    },
    [store.openExternalUrl]
  );

  const handleCloseCommandPalette = useCallback(() => {
    setCommandPaletteOpen(false);
  }, [setCommandPaletteOpen]);

  const handleOpenDownloads = useCallback(() => {
    setViewMode('downloads');
  }, [setViewMode]);

  const handleOpenSettings = useCallback(() => {
    setViewMode('settings');
  }, [setViewMode]);

  const handleCycleTheme = useCallback(() => {
    void cycleTheme();
  }, [cycleTheme]);

  const handlePanAction = useCallback((action: PanNavAction) => {
    void panAction(activePanId, action);
  }, [panAction, activePanId]);

  const handleToggleScriptMenu = useCallback(() => {
    setScriptMenuOpen(!scriptMenuOpen);
  }, [setScriptMenuOpen, scriptMenuOpen]);

  const handleCloseScriptMenu = useCallback(() => {
    setScriptMenuOpen(false);
  }, [setScriptMenuOpen]);

  const handleReturnToPan = useCallback(() => {
    void switchPan(activePanId);
  }, [switchPan, activePanId]);

  const handleCopyUrl = useCallback((url: string) => {
    void copyText(url, '已复制当前网盘页面地址');
  }, [copyText]);

  const handleToastAction = useCallback((route: 'downloads' | 'settings') => {
    setViewMode(route);
  }, [setViewMode]);

  const handleWindowControl = useCallback((action: WindowControlAction) => {
    void windowControl(action);
  }, [windowControl]);

  const handleTriggerScriptMenu = useCallback((commandId: string) => {
    void triggerScriptMenu(activePanId, commandId);
  }, [triggerScriptMenu, activePanId]);

  const handleDensity = useCallback((downloadDensity: AppConfig['downloadDensity']) => {
    void updateConfig({ downloadDensity }, true);
  }, [updateConfig]);

  const handleOpenLogs = useCallback(async () => {
    const ok = await window.linkswift.app.openDownloadLogs().catch(() => false);
    if (!ok) showToast({ level: 'error', text: '无法打开下载日志目录' });
  }, [showToast]);

  const handleClearCompleted = useCallback(() => {
    void clearCompletedDownloads();
  }, [clearCompletedDownloads]);

  const handleOpenShare = useCallback((panId: PanId, url: string, code?: string) => {
    void openShareLink(panId, url, code);
  }, [openShareLink]);

  const handleCopyText = useCallback((text: string, msg?: string) => {
    void copyText(text, msg);
  }, [copyText]);

  const handleAcceptClipboard = useCallback(() => {
    void store.acceptClipboardPrompt();
  }, [store.acceptClipboardPrompt]);

  const handleSaveClipboard = useCallback(() => {
    void store.saveClipboardPromptToLedger();
  }, [store.saveClipboardPromptToLedger]);

  const handleMuteClipboard = useCallback((muteMs: number) => {
    void store.dismissClipboardPrompt(muteMs);
  }, [store.dismissClipboardPrompt]);

  const handleDismissClipboard = useCallback(() => {
    void store.dismissClipboardPrompt();
  }, [store.dismissClipboardPrompt]);

  return (
    <div className="desktop-shell">
      <Sidebar
        viewMode={store.viewMode}
        activePanId={activePanId}
        panStates={store.panStates}
        config={store.config}
        totalSpeedBps={store.totalSpeedBps}
        activeCount={store.activeCount}
        totalTaskCount={store.tasks.length}
        pulseTick={store.pulseTick}
        theme={store.config?.theme ?? 'light'}
        drivers={store.drivers}
        panDisplayModes={store.panDisplayModes}
        webdavMounts={store.webdavMounts}
        activeWebDavMountId={store.activeWebDavMountId}
        onSelectPan={handleSelectPan}
        onSelectWebDavMount={handleSelectWebDavMount}
        onAddWebDavMount={handleOpenAddWebDavMount}
        onOpenHub={handleOpenHub}
        onOpenCommandPalette={handleOpenCommandPalette}
        onOpenDownloads={handleOpenDownloads}
        onOpenSettings={handleOpenSettings}
        onOpenExternal={handleOpenExternal}
        onCycleTheme={handleCycleTheme}
      />

      <main className="canvas-island">
        <TopBar
          viewMode={store.viewMode}
          panMeta={activePanMeta}
          panState={store.activePanState}
          runtimeStats={store.runtimeStats}
          activeDownloadCount={store.activeCount}
          totalDownloadCount={store.tasks.length}
          scriptMenuOpen={scriptMenuOpen}
          toast={store.toast}
          activePanHasNativeDriver={store.activePanHasNativeDriver}
          activePanDisplayMode={store.activePanDisplayMode}
          activeWebDavMount={activeWebDavMount}
          focusModeEnabled={store.config?.focusModeEnabled ?? false}
          focusModeSpeedLimitBps={store.config?.focusModeSpeedLimitBps ?? 2 * 1024 * 1024}
          onToggleFocusMode={handleToggleFocusMode}
          onSetPanDisplayMode={handleSetPanDisplayMode}
          onEditWebDavMount={handleEditActiveWebDavMount}
          onPanAction={handlePanAction}
          onToggleScriptMenu={handleToggleScriptMenu}
          onReturnToPan={handleReturnToPan}
          onOpenHub={handleOpenHub}
          onHibernateIdle={handleHibernateIdle}
          onCopyUrl={handleCopyUrl}
          onToastAction={handleToastAction}
          onDismissToast={store.dismissToast}
          onWindowControl={handleWindowControl}
        />

        <div className="canvas-stage">
          {store.viewMode === 'pan' && store.activePanDisplayMode === 'compat-web' && (
            <>
              {store.clipboardPrompt && (
                <ClipboardBar
                  event={store.clipboardPrompt}
                  variant="inline"
                  busy={store.clipboardBusyEventId === store.clipboardPrompt.id}
                  onAccept={handleAcceptClipboard}
                  onSave={handleSaveClipboard}
                  onMute={handleMuteClipboard}
                  onDismiss={handleDismissClipboard}
                />
              )}
              <PanViewport
                panMeta={activePanMeta}
                panState={store.activePanState}
                visible={store.shouldShowPanView}
                hiddenReason={hiddenReason}
                onBoundsChange={store.setPanBounds}
              />
              {scriptMenuOpen && (
                <ScriptMenuPopover
                  panMeta={activePanMeta}
                  panState={store.activePanState}
                  onTrigger={handleTriggerScriptMenu}
                  onClose={handleCloseScriptMenu}
                />
              )}
            </>
          )}

          {((store.viewMode === 'pan' && store.activePanDisplayMode === 'native') ||
            store.viewMode === 'webdav') &&
            (activeNativeDriverId ? (
              <NativeDriveView
                driverId={activeNativeDriverId}
                title={
                  store.viewMode === 'webdav'
                    ? activeWebDavMount?.name ?? 'WebDAV 挂载'
                    : activePanMeta.name
                }
                accentColor={
                  store.viewMode === 'webdav'
                    ? activeWebDavMount?.accentColor || '#0f766e'
                    : activePanMeta.accentColor
                }
                panId={store.viewMode === 'pan' ? activePanId : undefined}
                capabilities={activeDriverCapabilities}
                hasCompatMode={store.viewMode === 'pan'}
                onSwitchToCompat={
                  store.viewMode === 'pan' ? handleSwitchActiveToCompat : undefined
                }
                onEditMount={
                  store.viewMode === 'webdav' && activeWebDavMount
                    ? handleEditActiveWebDavMount
                    : undefined
                }
                refreshKey={activeWebDavMount?.updatedAt}
                onShowToast={store.showToast}
              />
            ) : (
              <div className="native-drive view-enter">
                <div className="nd-empty">
                  <h3>未找到对应的 WebDAV 挂载</h3>
                  <p>该挂载可能已被移除，请从侧边栏重新选择或新增挂载。</p>
                  <button type="button" className="btn-cta" onClick={handleOpenAddWebDavMount}>
                    添加 WebDAV 挂载
                  </button>
                </div>
              </div>
            ))}

          {store.viewMode === 'hub' && (
            <HubView
              config={store.config}
              panStates={store.panStates}
              runtimeStats={store.runtimeStats}
              ledgerItems={store.ledgerItems}
              tasks={store.tasks}
              activeCount={store.activeCount}
              totalSpeedBps={store.totalSpeedBps}
              drivers={store.drivers}
              webdavMounts={store.webdavMounts}
              onSelectPan={handleSelectPan}
              onSelectWebDavMount={handleSelectWebDavMount}
              onAddWebDavMount={handleOpenAddWebDavMount}
              onOpenShare={handleOpenShare}
              onEnqueueDownload={store.enqueueDownload}
              onOpenDownloads={handleOpenDownloads}
              onOpenSettings={handleOpenSettings}
              onOpenCommandPalette={handleOpenCommandPaletteWithPrefill}
              onOpenExternal={handleOpenExternal}
              onHibernateIdle={handleHibernateIdle}
              onPauseAll={handlePauseAll}
              onResumeAll={handleResumeAll}
              onUpsertLedger={store.upsertLedgerItem}
              onToggleLedgerPin={store.toggleLedgerPin}
              onRemoveLedgerItem={store.removeLedgerItem}
              onClearUnpinnedLedger={store.clearUnpinnedLedger}
              onOpenPath={store.openPath}
              onShowInFolder={store.showInFolder}
              onCopyText={handleCopyText}
              onShowToast={store.showToast}
            />
          )}

          {store.viewMode === 'downloads' && (
            <DownloadCenter
              config={store.config}
              onDensity={handleDensity}
              onOpenLogs={handleOpenLogs}
              tasks={store.tasks}
              totalSpeedBps={store.totalSpeedBps}
              speedHistory={store.speedHistory}
              onEnqueueDownload={store.enqueueDownload}
              onPause={store.pauseDownload}
              onResume={store.resumeDownload}
              onRetry={store.retryDownload}
              onUpdateUrl={store.updateDownloadUrl}
              onRemove={store.removeDownload}
              onClearCompleted={handleClearCompleted}
              onPushExternal={store.pushExternal}
              onCopyCommand={store.copyCommand}
              onOpenPath={store.openPath}
              onShowInFolder={store.showInFolder}
              onOpenCommandPalette={handleOpenCommandPalette}
              onReturnToPan={handleReturnToPan}
            />
          )}

          {store.viewMode === 'settings' && (
            <Suspense fallback={null}>
              <SettingsView
                config={store.config}
                runtimeStats={store.runtimeStats}
                webdavMounts={store.webdavMounts}
                onAddWebDavMount={handleOpenAddWebDavMount}
                onEditWebDavMount={handleOpenEditWebDavMount}
                onRemoveWebDavMount={handleRemoveWebDavMount}
                onUpdateConfig={store.updateConfig}
                onSelectDirectory={store.selectDirectory}
                onOpenPath={store.openPath}
                onHibernateIdle={handleHibernateIdle}
                onTestExternal={store.testExternal}
                onExportBackup={store.exportBackup}
                onImportBackup={store.importBackup}
              />
            </Suspense>
          )}
        </div>
      </main>

      {!(store.viewMode === 'pan' && store.activePanDisplayMode === 'compat-web') &&
        store.clipboardPrompt && (
        <ClipboardBar
          event={store.clipboardPrompt}
          variant="floating"
          busy={store.clipboardBusyEventId === store.clipboardPrompt.id}
          onAccept={handleAcceptClipboard}
          onSave={handleSaveClipboard}
          onMute={handleMuteClipboard}
          onDismiss={handleDismissClipboard}
        />
      )}

      {store.webDavModalOpen && (
        <WebDavMountModal
          open={store.webDavModalOpen}
          mount={editingWebDavMount}
          onClose={handleCloseWebDavModal}
          onTest={store.testWebDavMount}
          onSave={store.upsertWebDavMount}
          onRemove={handleRemoveWebDavMount}
        />
      )}

      {commandPaletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={commandPaletteOpen}
            initialQuery={store.prefillCommandText ?? undefined}
            defaultDownloadDir={store.config?.downloadDir}
            onClose={handleCloseCommandPalette}
            onSelectPan={handleSelectPan}
            onOpenShare={handleOpenShare}
            onEnqueueDownload={store.enqueueDownload}
            onPushExternal={store.pushExternal}
            onCopyCommand={store.copyCommand}
            onCopyText={handleCopyText}
          />
        </Suspense>
      )}
    </div>
  );
}

export default App;
