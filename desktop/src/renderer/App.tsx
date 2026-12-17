import { useMemo } from 'react';
import { getPanMeta } from '../shared/pans';
import { CommandPalette } from './components/CommandPalette';
import { DownloadCenter } from './components/DownloadCenter';
import { PanViewport } from './components/PanViewport';
import { SettingsView } from './components/SettingsView';
import { Sidebar } from './components/Sidebar';
import { ScriptMenuPopover, TopBar } from './components/TopBar';
import { useAppStore } from './store/useAppStore';

export function App() {
  const store = useAppStore();

  const activePanMeta = useMemo(() => getPanMeta(store.activePanId), [store.activePanId]);

  const hiddenReason = store.scriptMenuOpen
    ? 'menu'
    : store.commandPaletteOpen
      ? 'palette'
      : null;

  return (
    <div className="desktop-shell">
      <Sidebar
        viewMode={store.viewMode}
        activePanId={store.activePanId}
        panStates={store.panStates}
        totalSpeedBps={store.totalSpeedBps}
        activeCount={store.activeCount}
        totalTaskCount={store.tasks.length}
        speedHistory={store.speedHistory}
        pulseTick={store.pulseTick}
        theme={store.config?.theme ?? 'light'}
        onSelectPan={(panId) => void store.switchPan(panId)}
        onOpenCommandPalette={() => store.setCommandPaletteOpen(true)}
        onOpenDownloads={() => store.setViewMode('downloads')}
        onOpenSettings={() => store.setViewMode('settings')}
        onCycleTheme={() => void store.cycleTheme()}
      />

      <main className="canvas-island">
        <TopBar
          viewMode={store.viewMode}
          panMeta={activePanMeta}
          panState={store.activePanState}
          activeDownloadCount={store.activeCount}
          totalDownloadCount={store.tasks.length}
          scriptMenuOpen={store.scriptMenuOpen}
          toast={store.toast}
          onPanAction={(action) => void store.panAction(store.activePanId, action)}
          onToggleScriptMenu={() => store.setScriptMenuOpen(!store.scriptMenuOpen)}
          onReturnToPan={() => store.setViewMode('pan')}
          onCopyUrl={(url) => void store.copyText(url, '已复制当前网盘页面地址')}
          onToastAction={(route) => store.setViewMode(route)}
          onDismissToast={store.dismissToast}
          onWindowControl={(action) => void store.windowControl(action)}
        />

        <div className="canvas-stage">
          {store.viewMode === 'pan' && (
            <>
              <PanViewport
                panMeta={activePanMeta}
                panState={store.activePanState}
                visible={store.shouldShowPanView}
                hiddenReason={hiddenReason}
                onBoundsChange={store.setPanBounds}
              />
              {store.scriptMenuOpen && (
                <ScriptMenuPopover
                  panMeta={activePanMeta}
                  panState={store.activePanState}
                  onTrigger={(commandId) =>
                    void store.triggerScriptMenu(store.activePanId, commandId)
                  }
                  onClose={() => store.setScriptMenuOpen(false)}
                />
              )}
            </>
          )}

          {store.viewMode === 'downloads' && (
            <DownloadCenter
              config={store.config}
              tasks={store.tasks}
              totalSpeedBps={store.totalSpeedBps}
              activeCount={store.activeCount}
              onEnqueueDownload={store.enqueueDownload}
              onPause={(id) => void store.pauseDownload(id)}
              onResume={(id) => void store.resumeDownload(id)}
              onRetry={(id) => void store.retryDownload(id)}
              onUpdateUrl={store.updateDownloadUrl}
              onRemove={(id, deleteFile) => void store.removeDownload(id, deleteFile)}
              onClearCompleted={() => void store.clearCompletedDownloads()}
              onPushExternal={store.pushExternal}
              onCopyCommand={(format, url, filename, headers) =>
                void store.copyCommand(format, url, filename, headers)
              }
              onOpenPath={(targetPath) => void store.openPath(targetPath)}
              onShowInFolder={(targetPath) => void store.showInFolder(targetPath)}
              onOpenCommandPalette={() => store.setCommandPaletteOpen(true)}
              onReturnToPan={() => store.setViewMode('pan')}
            />
          )}

          {store.viewMode === 'settings' && (
            <SettingsView
              config={store.config}
              onUpdateConfig={store.updateConfig}
              onSelectDirectory={store.selectDirectory}
              onOpenPath={(targetPath) => void store.openPath(targetPath)}
              onTestExternal={store.testExternal}
            />
          )}
        </div>
      </main>

      <CommandPalette
        open={store.commandPaletteOpen}
        defaultDownloadDir={store.config?.downloadDir}
        onClose={() => store.setCommandPaletteOpen(false)}
        onSelectPan={(panId) => void store.switchPan(panId)}
        onOpenShare={(panId, url, code) => void store.openShareLink(panId, url, code)}
        onEnqueueDownload={store.enqueueDownload}
        onPushExternal={store.pushExternal}
        onCopyCommand={(format, url, filename, headers) =>
          void store.copyCommand(format, url, filename, headers)
        }
        onCopyText={(text, msg) => void store.copyText(text, msg)}
      />
    </div>
  );
}

export default App;
