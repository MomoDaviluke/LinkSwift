# LinkSwift Desktop v2.0 体验补全与发布收口实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (or superpowers:subagent-driven-development) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Complete LinkSwift Desktop v2.0 by extending 403/410 automatic link refresh to all 9 drive-based cloud drivers, adding one-click Focus/Game Mode speed throttling, adding zero-secret config/WebDAV/ledger export & import, and finishing docs/release hygiene with verified portable EXE delivery.

**Architecture:** Extend `sanitizeDownloadSourceRef` per-pan and add a single `DriverLinkRefreshProvider` backed by `DriverRegistry` (with `replaceHeaders: true` to prevent cross-host credential leaks); layer Focus Mode cleanly above `speedLimitBps` via `resolveEffectiveSpeedLimitBps(config)` synchronized across `TopBar`, Tray, and `SettingsView`; isolate backup serialization/redaction/merge logic in `portable-backup.ts` invoked exclusively from main-process file dialogs.

**Tech Stack:** Electron 34, TypeScript 5.7, React 18, Vite 6, electron-vite 3, Vitest 3, Lucide React.

**Spec:** `docs/superpowers/specs/2026-12-24-linkswift-v2-completion-design.md`

## Global Constraints

1. Never modify root `（改）网盘直链下载助手.user.js` or root `package.json`; keep all edits strictly inside `desktop/` and `docs/superpowers/`.
2. Never add new runtime dependencies to `desktop/package.json`.
3. Never run `git push`; keep work strictly local.
4. Never export or log secrets (Aria2 `secret`, BitComet `password`, ABDM `apiKey`, WebDAV `password`/`encryptedPassword`, `driver-auth.json`, `gm-store.json`, or query tokens), and never inherit stale `Cookie`/`Authorization` headers onto non-credential CDN hosts during link refresh.
5. Every new IPC handler uses `handleMain` (`assertMainSender`) and validates inputs; zero `node:*` imports in `desktop/src/shared/` and `desktop/src/renderer/`.
6. Preserve all 639 existing tests, `npm run typecheck`, `npm run build`, and `npm run test:desktop` passing.

## Review Focus

1. **Cross-host Cookie/Authorization leak on link refresh**: When a refreshed CDN URL omits `Cookie` (because the new CDN host is outside credential whitelist), `LinkRefreshCoordinator` must replace rather than merge headers (`replaceHeaders: true`) so old `Cookie` headers never leak.
2. **Focus Mode toggling must never clobber user's normal `speedLimitBps`**: Enabling Focus Mode (e.g. 2 MiB/s) while normal limit is `0` (unlimited) or `50 MiB/s` must keep `config.speedLimitBps` untouched and restore the exact previous limit on disable; Tray toggle must push `app:config-changed` to renderer so TopBar/Settings stay in sync.
3. **Zero-secret guarantee in portable backup export**: Exported JSON must never contain Aria2 `secret`, BitComet `password`, ABDM `apiKey`, WebDAV `password`/`encryptedPassword`, or sensitive URL query parameters (`access_token`, `BDUSS`, `token`, `sig`, `password`, etc.).
4. **Safe backup import against malicious/oversized/cross-machine payloads**: Reject files `> 4 MiB`, invalid JSON, unsupported `schemaVersion`, or non-object roots cleanly; never overwrite existing local WebDAV encrypted passwords or local external downloader secrets when importing matching entries; keep local `downloadDir` when imported path does not exist locally.
5. **Backward compatibility of Baidu `sourceRef` validation**: Expanding `sanitizeDownloadSourceRef` for alphanumeric pan IDs must keep Baidu strictly `/^\d{1,24}$/` so existing security tests and Baidu script flows remain unchanged.

---

### Task 1: All-Pan 403/410 Automatic Link Refresh (`DriverLinkRefreshProvider`)

**Files:**
- Modify: `desktop/src/shared/pan-acceleration.ts`
- Modify: `desktop/src/main/pan/link-refresh.ts`
- Create: `desktop/src/main/drivers/driver-link-refresh.ts`
- Modify: `desktop/src/main/drivers/quark-driver.ts`
- Modify: `desktop/src/main/drivers/uc-driver.ts`
- Modify: `desktop/src/main/drivers/aliyun-driver.ts`
- Modify: `desktop/src/main/drivers/pan123-driver.ts`
- Modify: `desktop/src/main/drivers/tcloud-driver.ts`
- Modify: `desktop/src/main/drivers/mcloud-driver.ts`
- Modify: `desktop/src/main/drivers/xunlei-driver.ts`
- Modify: `desktop/src/main/drivers/guangya-driver.ts`
- Modify: `desktop/src/main/index.ts`
- Test: `desktop/tests/main/driver-link-refresh.test.ts`, `desktop/tests/main/pan-acceleration.test.ts`

**Interfaces:**
- Produces in `desktop/src/shared/pan-acceleration.ts`:
  - `isValidSourceFileId(panId: PanId, fileId: string): boolean`
  - `canAutoRefreshDriverTask(task: Pick<DownloadTaskSnapshot, 'panId' | 'sourceRef'>): boolean`
  - Updated `sanitizeDownloadSourceRef(raw: unknown, expectedPanId?: PanId): DownloadSourceRef | undefined` (per-pan ID patterns; `baidu` stays `/^\d{1,24}$/`).
- Produces in `desktop/src/main/pan/link-refresh.ts`:
  - `RefreshedLink` extended with `mirrorUrls?: string[]; replaceHeaders?: boolean;`
  - `runUpdate` forwards `mirrorUrls` when present and replaces headers cleanly when `replaceHeaders === true`.
- Produces in `desktop/src/main/drivers/driver-link-refresh.ts`:
  - `AUTO_REFRESHABLE_DRIVER_PANS: readonly PanId[]` (`['quark', 'uc', 'aliyun', 'pan123', 'tcloud', 'mcloud', 'xunlei', 'guangya']`)
  - `DriverLinkRefreshProvider implements LinkRefreshProvider` (`constructor(panId: PanId, registry: Pick<DriverRegistry, 'get'>)`)
  - `createDriverLinkRefreshProviders(registry: Pick<DriverRegistry, 'get'>): LinkRefreshProvider[]`

- [ ] **Step 1: Write failing tests in `desktop/tests/main/driver-link-refresh.test.ts` and extend `desktop/tests/main/pan-acceleration.test.ts`**
  - Verify per-pan `sanitizeDownloadSourceRef` accepts valid IDs for Quark/UC/Aliyun/123/Tcloud/Mcloud/Xunlei/Guangya and still rejects non-numeric or `>24`-digit Baidu IDs and `../` traversal.
  - Verify `DriverLinkRefreshProvider` calls `driver.getDownloadLink` with synthesized `NativeFileEntry`, returns `{ url, headers, mirrorUrls, replaceHeaders: true }`, and maps `DriverError('AUTH_REQUIRED', ..., { retryable: false })` cleanly.
  - Verify `LinkRefreshCoordinator` with `DriverLinkRefreshProvider` replaces stale `Cookie` headers when refreshed link omits `Cookie` (Review Focus #1) and forwards `mirrorUrls`.
- [ ] **Step 2: Run targeted vitest (`npx vitest run tests/main/driver-link-refresh.test.ts tests/main/pan-acceleration.test.ts`) to confirm failure**
- [ ] **Step 3: Implement `pan-acceleration.ts`, `link-refresh.ts`, `driver-link-refresh.ts`, add `sourceRef` to the 8 cloud drivers' `getDownloadLink`, and register `createDriverLinkRefreshProviders(driverRegistry)` in `index.ts`**
- [ ] **Step 4: Run `npm run typecheck` and `npm test` in `desktop/` — expect 0 failures**

---

### Task 2: Focus / Game Mode One-Click Speed Limit

**Files:**
- Modify: `desktop/src/shared/types.ts`
- Modify: `desktop/src/main/store/config-store.ts`
- Modify: `desktop/src/main/ipc.ts`
- Modify: `desktop/src/main/index.ts`
- Modify: `desktop/src/renderer/components/TopBar.tsx`
- Modify: `desktop/src/renderer/components/SettingsView.tsx`
- Modify: `desktop/src/renderer/App.tsx`
- Modify: `desktop/src/renderer/styles/app.css`
- Test: `desktop/tests/main/config-store.test.ts`

**Interfaces:**
- Produces in `desktop/src/shared/types.ts`:
  - `AppConfig` & `AppConfigPatch` fields: `focusModeEnabled: boolean`, `focusModeSpeedLimitBps: number`
- Produces in `desktop/src/main/store/config-store.ts`:
  - `DEFAULT_FOCUS_SPEED_LIMIT_BPS = 2 * 1024 * 1024`
  - `MIN_FOCUS_SPEED_LIMIT_BPS = 64 * 1024`
  - `MAX_FOCUS_SPEED_LIMIT_BPS = 1024 * 1024 * 1024`
  - `resolveEffectiveSpeedLimitBps(config: Pick<AppConfig, 'speedLimitBps' | 'focusModeEnabled' | 'focusModeSpeedLimitBps'>): number`
- Produces in `desktop/src/main/index.ts` & `desktop/src/main/ipc.ts`:
  - `applyRuntimeConfig(updated)` / `ipcHandle.notifyConfigChanged(updated)` broadcasts `app:config-changed` whenever Tray or Import updates config, and always applies `resolveEffectiveSpeedLimitBps(updated)` to `downloadManager.updateSettings(...)`.
  - Tray checkbox item toggles `focusModeEnabled` cleanly while preserving `speedLimitBps`.
- Produces in UI:
  - `TopBar` shows a compact Focus Mode toggle button (highlighted with active MiB/s badge when enabled).
  - `SettingsView` adds Focus/Game Mode toggle + speed limit presets (`1 / 2 / 5 / 10 MiB/s` + custom MiB/s input) under Download Engine card.

- [ ] **Step 1: Write failing tests in `desktop/tests/main/config-store.test.ts`**
  - Verify defaults (`focusModeEnabled: false`, `focusModeSpeedLimitBps: 2 * 1024 * 1024`), clamping of `focusModeSpeedLimitBps` (`< 64 KiB/s`, negative, NaN, `> 1024 MiB/s`), and `resolveEffectiveSpeedLimitBps` returning `focusModeSpeedLimitBps` when enabled vs untouched `speedLimitBps` when disabled (Review Focus #2).
- [ ] **Step 2: Run targeted vitest (`npx vitest run tests/main/config-store.test.ts`) to confirm failure**
- [ ] **Step 3: Implement types, `config-store.ts`, `index.ts` (init + Tray toggle + effective speed limit + `notifyConfigChanged`), `ipc.ts` (effective speed limit + `notifyConfigChanged`), and wire `TopBar`, `App.tsx`, `SettingsView.tsx`, and `app.css`**
- [ ] **Step 4: Run `npm run typecheck` and `npm test` in `desktop/` — expect 0 failures**

---

### Task 3: Zero-Secret Portable Backup Export & Import

**Files:**
- Create: `desktop/src/main/store/portable-backup.ts`
- Modify: `desktop/src/shared/types.ts`
- Modify: `desktop/src/preload/shell-preload.ts`
- Modify: `desktop/src/main/ipc.ts`
- Modify: `desktop/src/renderer/components/SettingsView.tsx`
- Modify: `desktop/tests/desktop/session.ts`
- Test: `desktop/tests/main/portable-backup.test.ts`

**Interfaces:**
- Produces in `desktop/src/shared/types.ts`:
  - `BackupExportResult = { canceled: boolean; filePath?: string; counts?: { webdavMounts: number; ledgerItems: number }; error?: string }`
  - `BackupImportResult = { canceled: boolean; imported?: { configUpdated: boolean; webdavAdded: number; webdavUpdated: number; webdavSkipped: number; ledgerImported: number }; error?: string }`
  - `DesktopApi.app.exportBackup(): Promise<BackupExportResult>`
  - `DesktopApi.app.importBackup(): Promise<BackupImportResult>`
- Produces in `desktop/src/main/store/portable-backup.ts`:
  - `BACKUP_SCHEMA_VERSION = 1`
  - `MAX_BACKUP_FILE_BYTES = 4 * 1024 * 1024`
  - `PortableBackupPayload`
  - `buildPortableBackup(input: { appVersion: string; config: AppConfig; webdavMounts: WebDavMountPublic[]; ledgerItems: ResourceLedgerItem[] }): PortableBackupPayload`
  - `parsePortableBackup(rawText: string): PortableBackupPayload`
  - `mergeImportedConfig(current: AppConfig, imported: PortableBackupPayload['config'], options: { dirExists: (path: string) => boolean }): AppConfigPatch`

- [ ] **Step 1: Write failing tests in `desktop/tests/main/portable-backup.test.ts`**
  - Verify `buildPortableBackup` strips ALL secrets (`aria2[].secret`, `bitcomet.password`, `abdm.apiKey`, `webdav` password fields, sensitive URL query params in ledger items) — serialize output to string and assert zero secret substrings appear (Review Focus #3).
  - Verify `parsePortableBackup` rejects `> 4 MiB` input, malformed JSON, unsupported `schemaVersion`, and non-object payloads (Review Focus #4).
  - Verify `mergeImportedConfig` preserves local Aria2 `secret` / BitComet `password` / ABDM `apiKey`, preserves local `downloadDir` when imported path does not exist locally, and preserves `focusModeEnabled`/`focusModeSpeedLimitBps` & preferences cleanly.
  - Verify WebDAV import merge helper skips/updates metadata without clobbering existing encrypted passwords and enforces `MAX_WEBDAV_MOUNTS`.
- [ ] **Step 2: Run targeted vitest (`npx vitest run tests/main/portable-backup.test.ts`) to confirm failure**
- [ ] **Step 3: Implement `portable-backup.ts`, wire `app:export-backup` & `app:import-backup` in `ipc.ts` (with `dialog.showSaveDialog` / `dialog.showOpenDialog`, `stat` size guard `<= 4 MiB`, `onWebDavMountsChanged()`, `notifyConfigChanged()`, `applyRuntimeConfig`), expose in `shell-preload.ts` & `types.ts`, update `tests/desktop/session.ts`, and add Backup/Migration card in `SettingsView.tsx`**
- [ ] **Step 4: Run `npm run typecheck`, `npm test`, and `npm run build` in `desktop/` — expect 0 failures**

---

### Task 4: Independent Clean-Subagent Whole-Branch Review & Remediation

**Files:**
- All files changed across Tasks 1–3

- [ ] **Step 1: Dispatch fresh `research` subagent (read-only, `Model: 'inherit'`) to audit full `git diff` against Spec, Global Constraints, and all 5 Review Focus points**
- [ ] **Step 2: Fix every verified finding (if any), add regression tests, and re-verify until review verdict is PASS**

---

### Task 5: Handoff Docs Update, Release Cleanup, Full Verification & Portable EXE Delivery

**Files:**
- Modify: `docs/superpowers/handoffs/2026-12-24-linkswift-native-v2-handoff.md`
- Modify: `docs/superpowers/handoffs/2026-12-24-linkswift-desktop-next-dev-handoff.md`
- Clean: stale debug directories and old `1.0.0` artifacts inside `desktop/release/` only
- Build: `desktop/release/LinkSwift-Desktop-2.0.0-portable.exe` and copy to `C:\Users\Administrator\Desktop\LinkSwift-Desktop-2.0.0-portable.exe`

- [ ] **Step 1: Run full verification suite (`npm run typecheck`, `npm test`, `npm run build`, `Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue; npm run test:desktop`) — verify exit 0 on all 4**
- [ ] **Step 2: Clean stale debug/1.0.0 folders inside `desktop/release/` and package fresh `LinkSwift-Desktop-2.0.0-portable.exe` (`npx electron-builder --win portable --x64`)**
- [ ] **Step 3: Copy `LinkSwift-Desktop-2.0.0-portable.exe` to Desktop and verify identical byte length and SHA-256**
- [ ] **Step 4: Update both 2026-12-24 handoff documents with final verified counts, capabilities, SHA-256, and remaining real-account smoke test checklist**
