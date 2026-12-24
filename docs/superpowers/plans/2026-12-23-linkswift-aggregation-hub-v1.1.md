# LinkSwift Desktop v1.1 Aggregation Hub & Low-Footprint Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade LinkSwift Desktop into a clean, low-footprint, human-centric multi-cloud aggregation platform with a lightweight Hub startup view, customizable sidebar & custom site shortcuts, automatic idle/tray WebContentsView hibernation, discreet clipboard link capture with extraction-code auto-fill, cross-pan resource ledger, per-pan download archiving, and enhanced tray/notifications.

**Architecture:** All enhancements live strictly inside `desktop/` using clean modular seams (`shared/` contracts, `main/store/` atomic persistence, `main/pan/` view lifecycle & hibernation, `main/clipboard-watcher.ts` capture service, sandboxed `preload/shell-preload.ts` bridge, and porcelain/obsidian React components in `renderer/`). Core subsystems expose extensible interfaces (`CustomSiteEntry`, `LinkMatcher`, `ResourceLedgerStore`, `PanRuntimeStats`) so open-source contributors can plug in additional sources or behaviors without modifying core plumbing.

**Tech Stack:** Electron 34, TypeScript 5.7, React 18, Vite 6, electron-vite 3, Vitest 3, Lucide React.

**Spec:** `docs/superpowers/specs/2026-12-23-linkswift-aggregation-hub-v1.1-design.md`

## Global Constraints

1. Never modify root `（改）网盘直链下载助手.user.js` or root `package.json`; keep all changes strictly inside `desktop/` and `docs/superpowers/`.
2. Never reset or discard pre-existing uncommitted files in the working tree.
3. Never run `git push`; all commits (if any) stay strictly local.
4. Keep `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, and zero `node:*` imports in `desktop/src/shared/` and `desktop/src/renderer/`.
5. Every new IPC handler in `desktop/src/main/ipc.ts` must enforce `assertMainSender`, strict input validation, and `http:`/`https:`-only URL checks (reject `javascript:`, `file:`, `data:`, UNC paths, and path traversal).
6. Do not add new runtime dependencies to `desktop/package.json`.
7. Preserve existing 405 tests passing (`npm test`), zero `npm run typecheck` errors, and clean `npm run build`.
8. Preserve existing porcelain/obsidian visual language (`tokens.css`, `app.css`) with `prefers-reduced-motion` support and zero intrusive popups or ads.

## Review Focus

1. **Corrupted or partial `config.json` / `resource-ledger.json`**: Missing new fields, invalid `panOrder` duplicates/unknown IDs, `hiddenPans` containing bogus values, or non-HTTP `customSites` URLs must normalize safely without throwing or losing user settings.
2. **Archive path traversal or invalid Windows directory names**: `resolveArchiveSaveDir` must never escape `baseDir` or produce illegal Windows path segments regardless of `panId` or malformed inputs.
3. **Hibernating a view while active download extraction / OAuth subwindow is in flight**: Idle hibernation must never kill the currently active visible view or a pan with an open OAuth/auth subwindow; `hibernateAll` on tray hide must preserve `lastUrl` and persistent cookies, and cleanly abort orphaned `gmXhrService` requests without leaking listeners.
4. **Clipboard watcher feedback loop & spam**: Copying a link inside LinkSwift (`app:copyText`) or keeping the same link in clipboard across polls must never re-trigger `ClipboardBar`; huge (>2048 chars) or non-link clipboard strings must be ignored cheaply.
5. **WebContentsView occlusion & dynamic sidebar slider drift**: Showing `ClipboardBar`, `HubView`, `CommandPalette`, `ScriptMenuPopover`, or collapsing hidden pans in `Sidebar` must never leave native `WebContentsView` painting over React overlays or misaligning `.nav-slider`.

---

### Task 1: Shared Types, Config Extensions, Archive Path Resolver & Resource Ledger Store

**Files:**
- Modify: `desktop/src/shared/types.ts`
- Create: `desktop/src/shared/archive-path.ts`
- Modify: `desktop/src/main/store/config-store.ts`
- Create: `desktop/src/main/store/resource-ledger.ts`
- Modify: `desktop/src/main/download/download-manager.ts`
- Modify: `desktop/src/main/download/utility-engine-proxy.ts`
- Modify: `desktop/src/main/download/worker-entry.ts`
- Modify: `desktop/src/main/download/engine-interface.ts`
- Test: `desktop/tests/shared/archive-path.test.ts`, `desktop/tests/main/resource-ledger.test.ts`, `desktop/tests/main/config-store.test.ts`, `desktop/tests/main/download-manager.test.ts`

**Interfaces:**
- Produces in `desktop/src/shared/types.ts`:
  - `StartupViewMode = 'hub' | 'downloads' | 'last-pan'`
  - `CustomSiteEntry = { id: string; name: string; url: string; accentColor?: string }`
  - `PanRuntimeStats = { liveViewCount: number; maxCachedViews: number; livePanIds: PanId[] }`
  - `PanHibernateResult = { evictedCount: number; evictedPanIds: PanId[]; liveViewCount: number }`
  - `ClipboardLinkEvent = { id: string; detected: DetectedLink; rawText: string; capturedAt: number }`
  - `ResourceLedgerItem = { id: string; title: string; url: string; panId?: PanId; extractCode?: string; localPath?: string; sizeBytes?: number; status?: DownloadStatus | 'saved'; pinned: boolean; tags: string[]; createdAt: number; updatedAt: number }`
  - `ResourceLedgerUpsertInput = { title?: string; url: string; panId?: PanId; extractCode?: string; localPath?: string; sizeBytes?: number; status?: DownloadStatus | 'saved'; pinned?: boolean; tags?: string[] }`
  - Extended `AppConfig` & `AppConfigPatch`: `startupView`, `panOrder`, `hiddenPans`, `customSites`, `viewIdleTimeoutMinutes`, `hibernateOnTray`, `archiveByPan`, `clipboardWatch`, `notifyOnComplete`
  - Extended `PanViewState`: optional `mounted?: boolean`
  - Extended `DesktopApi` signatures for Tasks 2–5 (`pan.hibernateIdle`, `pan.getRuntimeStats`, `pan.openShare(panId, url, extractCode?)`, `pan.openCustomSite`, `download.pauseAll`, `download.resumeAll`, `clipboard.checkNow`, `clipboard.dismiss`, `ledger.list/upsert/togglePin/remove/clear`, `onClipboardLink`)
- Produces in `desktop/src/shared/archive-path.ts`:
  - `getArchiveSubdirName(panId?: PanId): string`
  - `resolveArchiveSaveDir(baseDir: string, panId: PanId | undefined, archiveByPan: boolean): string`
- Produces in `desktop/src/main/store/resource-ledger.ts`:
  - `export class ResourceLedgerStore` with `list()`, `upsert(input)`, `togglePin(id)`, `remove(id)`, `clearUnpinned()`, `flush()`

- [ ] **Step 1: Write failing tests for `archive-path`, `resource-ledger`, `config-store` new fields, and `DownloadManager` archiveByPan**
  - `archive-path.test.ts`: verifies `archiveByPan=false` returns `baseDir` unchanged; `archiveByPan=true` appends sanitized pan folder name (e.g., `百度网盘` or `直链下载` when `panId` omitted); rejects/sanitizes unknown `panId` without path traversal.
  - `resource-ledger.test.ts`: verifies upsert dedupe by normalized URL (merging `extractCode`/`localPath`/`title`), `togglePin`, 500 unpinned FIFO cap preserving pinned entries, atomic reload from disk, and corrupted JSON recovery.
  - `config-store.test.ts`: verifies defaults (`startupView: 'hub'`, `viewIdleTimeoutMinutes: 5`, `hibernateOnTray: true`, `archiveByPan: false`, `clipboardWatch: true`, `notifyOnComplete: true`, full `panOrder`, empty `hiddenPans`/`customSites`), deduplication & missing-pan backfill in `panOrder`, clamping `viewIdleTimeoutMinutes` to `0..60`, rejecting non-HTTP `customSites` URLs and capping at 12.
  - `download-manager.test.ts`: verifies `setArchiveByPan(true)` routes default-dir downloads into per-pan subfolder while preserving explicit `input.saveDir` overrides.
- [ ] **Step 2: Run targeted tests to confirm they fail**
  - Run: `Set-Location desktop; npx vitest run tests/shared/archive-path.test.ts tests/main/resource-ledger.test.ts tests/main/config-store.test.ts`
- [ ] **Step 3: Implement shared types, `archive-path.ts`, `config-store.ts` normalization, `resource-ledger.ts`, and `archiveByPan` propagation in download engine/proxy/worker**
  - Keep `archive-path.ts` pure (zero `node:*` imports; use string path joining compatible with Windows/POSIX or pass `path.join` in main).
  - Add `archiveByPan?: boolean` to `DownloadManagerOptions`, `updateSettings({ archiveByPan })` on `IDownloadEngine` / `DownloadManager` / `UtilityDownloadEngineProxy` / `worker-entry.ts`.
  - Add `pauseAll(): Promise<number>` and `resumeAll(): Promise<number>` on `DownloadManager` / `UtilityDownloadEngineProxy` / `worker-entry.ts` / `IDownloadEngine` so Task 3 tray/UI can invoke them cleanly.
- [ ] **Step 4: Run tests and typecheck to verify PASS**
  - Run: `Set-Location desktop; npm run typecheck; npm test`

---

### Task 2: Low-Footprint `PanViewManager` — Background Throttling, Idle Hibernation, Tray Sleep & Share Auto-Fill

**Files:**
- Modify: `desktop/src/main/pan/view-manager.ts`
- Create: `desktop/src/main/pan/share-autofill.ts`
- Test: `desktop/tests/main/view-manager-hibernation.test.ts`, `desktop/tests/main/share-autofill.test.ts`

**Interfaces:**
- Consumes: `PanRuntimeStats`, `PanHibernateResult`, `CustomSiteEntry` from `desktop/src/shared/types.ts`
- Produces in `desktop/src/main/pan/share-autofill.ts`:
  - `buildExtractCodeAutofillScript(code: string): string` (pure, safely JSON-serialized script that only targets visible password/code inputs on share pages without clicking destructive buttons; returns `'filled' | 'not-found'`, strictly validates `code` length `1..16` and strips control chars)
- Produces on `PanViewManager`:
  - `setIdleTimeoutMinutes(minutes: number): void`
  - `hibernateInactive(now?: number): PanHibernateResult`
  - `hibernateAll(options?: { keepActive?: boolean }): PanHibernateResult`
  - `getRuntimeStats(): PanRuntimeStats`
  - `openShare(panId: PanId, url: string, extractCode?: string): Promise<PanViewState>`
  - `openCustomUrl(url: string): Promise<void>` (or opens vetted `http:`/`https:` URL in a bounded custom view / external safe handler — let's open custom sites cleanly inside a dedicated reusable custom view slot or managed view subject to the same `hibernateAll` lifecycle, OR if simpler and zero-bloat, open in a dedicated `'custom'` managed `WebContentsView` inside `PanViewManager` with `sandbox: true` and no userscript injection! Let's check: keeping `PanId` clean and adding `openCustomSite(site: CustomSiteEntry)` + `clearCustomSite()` in `PanViewManager` is super clean and gives real in-app AList/WebDAV viewing while obeying tray hibernation!).

- [ ] **Step 1: Write failing unit tests for `share-autofill.ts` and `PanViewManager` hibernation lifecycle**
  - `share-autofill.test.ts`: verifies safe serialization of quotes/backslashes/newlines, rejects empty or overly long codes, produces valid JS expression.
  - `view-manager-hibernation.test.ts`: verifies `lastActiveAt` tracking, `hibernateInactive(now)` evicts views older than timeout while sparing active view and views with open subwindows, preserves `lastUrl` in state for next switch, `hibernateAll({ keepActive: false })` releases all views on tray hide, `setAudioMuted(true)` on detach / `false` on attach, `getRuntimeStats()` reports accurate live counts, and `disposeAll()` clears interval timer.
- [ ] **Step 2: Run targeted tests to verify they fail**
- [ ] **Step 3: Implement `share-autofill.ts` and upgrade `PanViewManager`**
  - Enable `backgroundThrottling: true` in `WebContentsView` `webPreferences`.
  - Maintain `lastActiveAt` on `ManagedPanView`, `lastUrls: Map<PanId, string>`, and periodic 30s idle sweep timer (`.unref()`).
  - Protect views with open child subwindows (`subWindows` associated with `panId`) from idle eviction.
  - Update `PanViewState.mounted` on mount/evict/hibernate and emit state changes so UI stays accurate.
  - In `openShare(panId, url, extractCode?)`: store sanitized one-shot `extractCode` for that `panId`, and on `did-finish-load` (plus a single delayed retry at 900ms for SPA hydration) execute `buildExtractCodeAutofillScript(code)` safely, clearing the one-shot code immediately once filled or navigated away.
- [ ] **Step 4: Run targeted tests + full `npm test` + `npm run typecheck`**

---

### Task 3: Discreet Clipboard Watcher, Enhanced Tray, Native Notifications & Sandboxed IPC Bridge

**Files:**
- Create: `desktop/src/main/clipboard-watcher.ts`
- Modify: `desktop/src/main/index.ts`
- Modify: `desktop/src/main/ipc.ts`
- Modify: `desktop/src/preload/shell-preload.ts`
- Test: `desktop/tests/main/clipboard-watcher.test.ts`

**Interfaces:**
- Consumes: `ClipboardLinkEvent`, `ResourceLedgerStore`, `PanViewManager.hibernateInactive/hibernateAll/getRuntimeStats/openShare`, `DownloadManager.pauseAll/resumeAll`
- Produces in `desktop/src/main/clipboard-watcher.ts`:
  - `export type LinkMatcher = (text: string) => DetectedLink | null`
  - `export class ClipboardWatcher` with `start()`, `stop()`, `setEnabled(enabled: boolean)`, `ignoreText(text: string)`, `pauseFor(ms: number)`, `checkNow(force?: boolean): ClipboardLinkEvent | null`, `dispose()`
- Produces IPC channels in `desktop/src/main/ipc.ts` & `desktop/src/preload/shell-preload.ts`:
  - `pan:hibernate-idle`, `pan:get-runtime-stats`, `pan:open-share` (accepting optional 3rd arg `extractCode?: string`)
  - `download:pause-all`, `download:resume-all`
  - `clipboard:check-now`, `clipboard:dismiss`
  - `ledger:list`, `ledger:upsert`, `ledger:toggle-pin`, `ledger:remove`, `ledger:clear-unpinned`
  - Event push: `clipboard:link-detected`

- [ ] **Step 1: Write failing tests for `ClipboardWatcher`**
  - Tests: detects 10-pan share links (with extract code) and direct HTTP(S) links; ignores plain text, empty strings, and >2048-char strings; dedupes identical clipboard text across polls; suppresses self-copied text registered via `ignoreText(text)`; respects `setEnabled(false)` and `pauseFor(ms)`; supports custom `LinkMatcher` plugin hook; `checkNow(true)` forces immediate read for tray action.
- [ ] **Step 2: Run targeted test to confirm failure**
- [ ] **Step 3: Implement `ClipboardWatcher`, wire `ResourceLedgerStore` + `ClipboardWatcher` + enhanced `Tray` + `Notification` in `index.ts`, expose validated handlers in `ipc.ts` and `shell-preload.ts`**
  - In `index.ts`:
    - Instantiate `ResourceLedgerStore(join(userDataDir, 'resource-ledger.json'))` and `ClipboardWatcher`.
    - On `mainWindow` hide to tray (`minimizeToTray`): if `configStore.get().hibernateOnTray`, call `viewManager?.hibernateAll({ keepActive: false })`.
    - Throttle tray tooltip updates (`>= 1000ms`): display active count + formatted speed when downloading, `LinkSwift Desktop` when idle.
    - Upgrade tray context menu with: `显示主窗口`, `粘贴并识别剪贴板链接`, `全部暂停` / `全部继续`, `释放闲置网盘内存`, `剪贴板链接监听` (checkbox synced to config), `退出`.
    - Add native OS `Notification` on download transition into `completed` or `expired` (tracking previous task status map so each completion notifies at most once; gated by `config.notifyOnComplete`; clicking notification focuses window).
    - Sync `archiveByPan`, `viewIdleTimeoutMinutes`, `clipboardWatch` whenever `app:update-config` runs.
    - Auto-upsert into `ResourceLedgerStore` when `pan:open-share` runs or when a download reaches `completed` (non-blocking, sanitized, no tokens/headers stored).
    - Mark text copied by `app:copy-text` via `clipboardWatcher.ignoreText(text)` to eliminate feedback loops.
    - Flush `resourceLedgerStore` and stop `clipboardWatcher` in `before-quit`.
- [ ] **Step 4: Run `npm run typecheck` and `npm test`**

---

### Task 4: Renderer Store Integration & Discreet Floating `ClipboardBar`

**Files:**
- Modify: `desktop/src/renderer/store/useAppStore.ts`
- Create: `desktop/src/renderer/components/ClipboardBar.tsx`
- Modify: `desktop/src/renderer/styles/app.css`
- Test: `desktop/tests/renderer/clipboardBarLogic.test.ts` (pure helper/state tests)

**Interfaces:**
- Consumes: Extended `window.linkswift` API from Task 3
- Produces in `desktop/src/renderer/store/useAppStore.ts`:
  - `ViewMode = 'hub' | 'pan' | 'downloads' | 'settings'`
  - State: `runtimeStats: PanRuntimeStats`, `ledgerItems: ResourceLedgerItem[]`, `clipboardPrompt: ClipboardLinkEvent | null`, `clipboardMutedUntil: number`
  - Actions: `hibernateIdlePans()`, `refreshRuntimeStats()`, `pauseAllDownloads()`, `resumeAllDownloads()`, `dismissClipboardPrompt(muteMs?)`, `acceptClipboardPrompt()`, `upsertLedgerItem()`, `toggleLedgerPin()`, `removeLedgerItem()`, `clearUnpinnedLedger()`, `openShareLink(panId, url, code?)` (passing `code` to `pan.openShare`)
  - `shouldShowPanView`: `viewMode === 'pan' && !commandPaletteOpen && !scriptMenuOpen` (and `ClipboardBar` renders cleanly when in `hub`/`downloads`/`settings`, or pauses WebView occlusion cleanly if displayed while in `pan` view — even cleaner: when `viewMode === 'pan'` and `clipboardPrompt` is active, show the prompt in TopBar/safe strip OR hide pan view only if user clicks expand; best ergonomic solution: render `ClipboardBar` inside an always-visible non-occluded bottom-right floating bar when not on `pan`, and when on `pan` render a compact inline banner in `TopBar` / above `PanViewport` so it is NEVER covered by native `WebContentsView` and NEVER flickers the pan page!).
- Produces `ClipboardBar` component with auto-dismiss (12s, pauses on hover), 1-click actions:
  - Direct link: `直接下载` (enqueues immediately) / `收藏` / `忽略`
  - Lanzou share: `蓝奏秒下` (calls `resolveLanzou` → if single file with direct link, enqueues immediately; if password/folder, opens `CommandPalette` prefilled!) / `打开页面` / `忽略`
  - Other pan share: `打开并填码` (switches to pan + `openShare(panId, url, extractCode)`) / `收藏` / `忽略`
  - Quick mute button: `暂停监听 10 分钟`.

- [ ] **Step 1: Write unit tests for clipboard action routing & startup view resolution helpers**
- [ ] **Step 2: Run targeted tests to confirm failure**
- [ ] **Step 3: Update `useAppStore.ts`, create `ClipboardBar.tsx`, and add porcelain/obsidian styles in `app.css`**
  - Ensure `startupView` from loaded `AppConfig` initializes initial `viewMode` cleanly on first boot without flashing a pan `WebContentsView` when `startupView === 'hub'`.
  - Ensure `openShareLink` passes `extractCode` through to `window.linkswift.pan.openShare(panId, url, code)` and refreshes `ledgerItems`.
- [ ] **Step 4: Run `npm run typecheck` and `npm test`**

---

### Task 5: Aggregation Hub (`HubView`), Decluttered Customizable `Sidebar`, `TopBar` & `SettingsView`

**Files:**
- Create: `desktop/src/renderer/components/HubView.tsx`
- Modify: `desktop/src/renderer/components/Sidebar.tsx`
- Modify: `desktop/src/renderer/components/TopBar.tsx`
- Modify: `desktop/src/renderer/components/SettingsView.tsx`
- Modify: `desktop/src/renderer/App.tsx`
- Modify: `desktop/src/renderer/styles/app.css`
- Test: `desktop/tests/renderer/panOrderHelpers.test.ts`

**Interfaces:**
- Consumes: `useAppStore` state & actions from Task 4
- Produces:
  - `HubView.tsx`:
    - Top omni-box: paste any 10-pan share link (with extract code), HTTP(S) direct link, or type keywords to filter cross-pan resource ledger; shows instant detected badge & 1-click CTA (`一键直达` / `直接下载` / `蓝奏解析`).
    - Compact pinned/visible pan grid: shows each visible pan's accent badge, login marker, live/hibernated indicator, click to open; plus user's `customSites` quick cards (opens externally or in browser safely with clear badge).
    - Cross-pan Resource Ledger section: tabs (`全部` / `收藏` / pan filter), search box, one-click actions (`打开原链` / `复制提取码` / `打开本地目录` / `置顶收藏` / `删除`).
    - Compact runtime strip: live WebView count (`N/3 活跃页面`), active download count & speed, `一键释放闲置内存` button.
  - `Sidebar.tsx`:
    - Top nav adds `聚合台` (`hub`) button above/alongside `下载中心`.
    - Renders visible pans in `config.panOrder` excluding `config.hiddenPans`, with `.nav-slider` accurately synced to `visiblePans` index (hidden gracefully when active pan is in collapsed "更多网盘").
    - Collapsible `更多网盘 (K)` section when `hiddenPans.length > 0`, plus subtle `自定义` button jumping to Settings pan manager.
  - `TopBar.tsx`:
    - Supports `viewMode === 'hub'` header (`聚合工作台` + live memory chip + `释放闲置内存` button when `liveViewCount > 0`).
    - Renders compact non-occluded clipboard capture banner when `viewMode === 'pan'` and `clipboardPrompt` is active so native `WebContentsView` never covers it.
  - `SettingsView.tsx`:
    - New **「聚合与低占用」** settings card:
      - Startup view selector (`聚合台` / `下载中心` / `上次网盘`)
      - Pan visibility & order manager (toggle hide/show, move up/down, reset order)
      - Custom sites manager (add/remove `http:`/`https:` shortcuts like AList/WebDAV/NAS, max 12)
      - Idle view hibernation selector (`关闭`, `3 分钟`, `5 分钟`, `10 分钟`, `15 分钟`) + `缩到托盘自动休眠网盘` toggle + `立即释放闲置内存` button
      - `剪贴板链接智能监听` toggle, `按网盘自动分类归档` toggle, `下载完成系统通知` toggle.

- [ ] **Step 1: Write unit tests for visible/hidden pan ordering & ledger filtering helpers**
- [ ] **Step 2: Run targeted tests to verify failure**
- [ ] **Step 3: Implement `HubView.tsx`, upgrade `Sidebar.tsx`, `TopBar.tsx`, `SettingsView.tsx`, `App.tsx`, and styles in `app.css`**
- [ ] **Step 4: Run `npm run typecheck`, `npm test`, and `npm run build`**

---

### Task 6: Final Verification, Electron Real-Runtime Smoke, Portable EXE Build & Handoff

**Files:**
- Create: `docs/superpowers/handoffs/2026-12-23-linkswift-aggregation-hub-v1.1-handoff.md`

- [ ] **Step 1: Run full verification suite in `desktop/`**
  - `npm run typecheck`
  - `npm test`
  - `npm run build`
  - Verify `git diff -- "（改）网盘直链下载助手.user.js" package.json` has zero new changes from us (note: root script was pre-dirty before our session; verify its diff was not touched by our tasks).
- [ ] **Step 2: Run real packaged/built Electron smoke test**
  - Launch Electron app with isolated `--user-data-dir` (clearing `ELECTRON_RUN_AS_NODE`), confirm clean boot into Hub with 0 initial pan views, no main/renderer errors, and clean exit (`EXIT_CODE=0`).
- [ ] **Step 3: Run independent whole-branch review subagent (`Model: "inherit"`)**
  - Review all files added/modified in v1.1 for spec compliance, security, memory leaks, occlusion bugs, and regressions; fix any findings and re-verify.
- [ ] **Step 4: Build updated Windows portable EXE (`npm run pack:win` or portable target) and write final handoff document**
