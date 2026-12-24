# LinkSwift Desktop v2.0 Native File Explorer & PanDriver Plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refactor LinkSwift Desktop from a browser-shell wrapper into a genuine native desktop cloud workspace powered by a pluggable `PanDriver` architecture (Wave-1 native drivers: Baidu, Quark, Lanzou, WebDAV/AList), an on-demand one-shot auth window, a unified native file explorer UI (`NativeDriveView`), and a seamless per-pan fallback to compat-web mode.

**Architecture:** Introduce a clean main-process plugin layer (`desktop/src/main/drivers/`) exposing a uniform `PanDriver` interface backed by `DriverRegistry`, `WebDavMountStore` (encrypted/opaque credentials in main only), and `AuthWindowManager` (single-flight one-shot OAuth/cookie window). Route `baidu`, `quark`, `lanzou`, and user `webdav:*` mounts natively in `useAppStore` + `NativeDriveView` with zero `WebContentsView`s created, while keeping remaining pans (and on-demand fallback) on the existing hibernating `PanViewManager`.

**Tech Stack:** Electron 34, TypeScript 5.7, React 18, Vite 6, electron-vite 3, Vitest 3, Lucide React.

**Spec:** `docs/superpowers/specs/2026-12-24-linkswift-native-v2-design.md`

## Global Constraints

1. Never modify root `（改）网盘直链下载助手.user.js` or root `package.json`; keep all edits strictly inside `desktop/` and `docs/superpowers/`.
2. Never add new runtime dependencies to `desktop/package.json`.
3. Never run `git commit`, `git reset`, `git checkout`, or `git push`.
4. Never return WebDAV passwords, Baidu `access_token`, or raw Cookie headers to the renderer process, error messages, logs, or `resource-ledger.json`.
5. Every new IPC handler uses `handleMain` (`assertMainSender`) and validates all inputs; zero `node:*` imports in `desktop/src/shared/` and `desktop/src/renderer/`.
6. Preserve all existing 492 tests, `npm run typecheck`, `npm run build`, and `npm run test:desktop` passing.

## Review Focus

1. **Secret leakage across IPC / WebDAV / Download / Ledger boundaries**: WebDAV `password` and `Authorization: Basic ...` headers must stay strictly in main/download-worker (never serialized back in `WebDavMountPublic`, never leaked in error strings or `resource-ledger.json`).
2. **WebDAV XML parsing & path traversal**: Malicious `PROPFIND` XML (XXE/entities, huge payloads, `..` traversal in `href`, or cross-origin `href`) must be rejected/neutralized without crashing or leaking credentials to foreign hosts.
3. **Baidu/Quark upstream response & download URL host validation**: Untrusted JSON responses with non-HTTPS download URLs, embedded credentials, or foreign hosts must be rejected before attaching auth headers/tokens.
4. **AuthWindow single-flight & listener leak**: Rapidly clicking login twice or closing the auth window mid-flow must not spawn duplicate windows, leak `session.cookies` listeners, or leave hanging promises.
5. **Native ↔ Compat-Web mode switching & WebContentsView occlusion**: Switching a native-capable pan from `'compat-web'` back to `'native'` must hide/detach the `WebContentsView` (`setVisible(false)`) immediately so the native explorer is never covered; browsing natively must keep `liveViewCount === 0`.

---

### Task 1: Shared Native Driver Types, `DriverRegistry`, and `WebDavMountStore`

**Files:**
- Modify: `desktop/src/shared/types.ts`
- Create: `desktop/src/main/drivers/types.ts`
- Create: `desktop/src/main/drivers/registry.ts`
- Create: `desktop/src/main/store/webdav-store.ts`
- Test: `desktop/tests/main/driver-registry.test.ts`, `desktop/tests/main/webdav-store.test.ts`

**Interfaces:**
- Produces in `desktop/src/shared/types.ts`:
  - `DriverMode = 'native' | 'compat-web'`
  - `DriverAuthKind = 'oauth' | 'cookie' | 'basic' | 'none'`
  - `DriverCapabilities = { browse: boolean; search: boolean; directDownload: boolean; shareResolve: boolean; authKind: DriverAuthKind }`
  - `DriverSummary = { id: string; panId?: PanId; mountId?: string; name: string; mode: DriverMode; capabilities: DriverCapabilities }`
  - `DriverAuthStatus = { authenticated: boolean; mode: DriverMode; detail?: string }`
  - `NativeBreadcrumb = { label: string; path: string; dirId?: string }`
  - `NativeFileEntry = { id: string; name: string; path: string; isDir: boolean; sizeBytes: number; updatedAt: number; mimeType?: string; parentId?: string; panId?: PanId; driverId: string }`
  - `NativeListDirOptions = { path?: string; dirId?: string; page?: number; pageSize?: number; orderBy?: 'name' | 'time' | 'size'; orderDir?: 'asc' | 'desc'; query?: string }`
  - `NativeListDirResult = { driverId: string; path: string; dirId?: string; breadcrumbs: NativeBreadcrumb[]; items: NativeFileEntry[]; hasMore: boolean; nextPage?: number }`
  - `NativeShareResolveResult = { driverId: string; kind: 'file' | 'folder' | 'password_required' | 'browser_required'; title: string; shareUrl: string; items: NativeFileEntry[]; error?: string }`
  - `WebDavMountPublic = { id: string; name: string; baseUrl: string; username: string; hasPassword: boolean; rootPath: string; accentColor?: string; createdAt: number; updatedAt: number }`
  - `WebDavMountInput = { id?: string; name: string; baseUrl: string; username?: string; password?: string; keepExistingPassword?: boolean; rootPath?: string; accentColor?: string }`
  - `WebDavTestResult = { ok: boolean; message: string }`
  - `NativeDownloadResult = { task: DownloadTaskSnapshot }`
- Produces in `desktop/src/main/drivers/types.ts`:
  - `ResolvedDownloadLink`, `PanDriver`, `DriverError`, `DriverErrorCode`
- Produces in `desktop/src/main/drivers/registry.ts`:
  - `DriverRegistry` (`register`, `unregister`, `get`, `has`, `listSummaries`, `getModeForPan`)
- Produces in `desktop/src/main/store/webdav-store.ts`:
  - `WebDavMountStore` with injectable `SecretCipher` (`encrypt`/`decrypt`, wired to Electron `safeStorage` in `index.ts`), strict `http:`/`https:` validation (rejecting embedded credentials & control chars), max 16 mounts, normalized `rootPath` (no `..`), returning ONLY `WebDavMountPublic` from `listPublic()` and keeping secrets private inside `getCredentials(id)`.

- [ ] **Step 1: Write failing tests for `DriverRegistry` and `WebDavMountStore`**
- [ ] **Step 2: Implement shared types, `drivers/types.ts`, `drivers/registry.ts`, and `store/webdav-store.ts`**
- [ ] **Step 3: Run `npm run typecheck` and `npm test` in `desktop/`**

---

### Task 2: Native `WebDavDriver` (RFC 4918 / OpenList / AList) & `LanzouDriver`

**Files:**
- Create: `desktop/src/main/drivers/webdav-xml.ts`
- Create: `desktop/src/main/drivers/webdav-driver.ts`
- Create: `desktop/src/main/drivers/lanzou-driver.ts`
- Test: `desktop/tests/main/webdav-driver.test.ts`, `desktop/tests/main/lanzou-driver.test.ts`

**Interfaces:**
- Produces in `desktop/src/main/drivers/webdav-xml.ts`:
  - `parseWebDavPropfindXml(xml: string, mountBaseUrl: string, currentPath: string): NativeFileEntry[]` (zero-dep safe XML parser rejecting `<!ENTITY` / `<!DOCTYPE` XXE, bounding XML size `<= 4 MiB`, decoding standard XML entities & URL-encoded hrefs, skipping the self-directory entry, rejecting cross-origin/traversal hrefs, sorting folders before files).
- Produces in `desktop/src/main/drivers/webdav-driver.ts`:
  - `WebDavDriver implements PanDriver` + `testWebDavConnection(input, fetchImpl)` (performs `PROPFIND` `Depth: 0`, returns clean Chinese status messages without leaking credentials).
  - `getDownloadLink(entry)` resolves target URL strictly on the mount's origin + normalized path and attaches `Authorization: Basic ...` header in main only.
- Produces in `desktop/src/main/drivers/lanzou-driver.ts`:
  - `LanzouDriver implements PanDriver` wrapping `LanzouResolver` (`capabilities: { browse: false, search: false, directDownload: true, shareResolve: true, authKind: 'none' }`), exposing `resolveShare(url, password?)` returning `NativeShareResolveResult` and `getDownloadLink(entry)` returning `ResolvedDownloadLink`.

- [ ] **Step 1: Write failing unit tests for `webdav-xml` (XML parsing, namespaces like `D:`/`d:`/default, Chinese URL-encoded filenames, XXE rejection, cross-origin/traversal href rejection), `WebDavDriver` (`listDir`, `search` client-side filter, `getDownloadLink`, `testWebDavConnection`), and `LanzouDriver`**
- [ ] **Step 2: Implement `webdav-xml.ts`, `webdav-driver.ts`, and `lanzou-driver.ts`**
- [ ] **Step 3: Run `npm run typecheck` and `npm test` in `desktop/`**

---

### Task 3: Native `BaiduDriver`, `QuarkDriver` & One-Shot `AuthWindowManager`

**Files:**
- Create: `desktop/src/main/drivers/baidu-driver.ts`
- Create: `desktop/src/main/drivers/quark-driver.ts`
- Create: `desktop/src/main/drivers/auth-window.ts`
- Test: `desktop/tests/main/baidu-driver.test.ts`, `desktop/tests/main/quark-driver.test.ts`, `desktop/tests/main/auth-window.test.ts`

**Interfaces:**
- Produces in `desktop/src/main/drivers/baidu-driver.ts`:
  - `BaiduDriver implements PanDriver`:
    - `getAuthStatus()`: checks `gmStore.get('baidu_access_token')` (non-empty string).
    - `listDir(opts)`: calls `https://pan.baidu.com/rest/2.0/xpan/file?method=list` (or `method=search` when `opts.query` is non-empty), maps items (`fs_id`, `server_filename`, `path`, `isdir`, `size`, `server_mtime * 1000`), builds clean breadcrumbs from `dir`, maps `errno: -6 | 9019` to `AUTH_REQUIRED` (invalidating stale token safely via `invalidateStaleBaiduToken`) without leaking token or body.
    - `getDownloadLink(entry)`: calls existing `BaiduLinkResolver.resolve(entry.id, accessToken)` and returns `ResolvedDownloadLink` with `User-Agent: pan.baidu.com` and `sourceRef: { panId: 'baidu', fileId: entry.id, scope: 'drive' }`.
- Produces in `desktop/src/main/drivers/quark-driver.ts`:
  - `QuarkDriver implements PanDriver`:
    - Uses `getCookieHeader('https://drive-pc.quark.cn/')` from `PAN_SESSION_PARTITION` session and Quark PC UA.
    - `getAuthStatus()`: checks presence of `__pus` or `__puus` cookie in session.
    - `listDir(opts)`: calls `https://drive-pc.quark.cn/1/clouddrive/file/sort` (or `/file/search` when `opts.query` non-empty), maps `fid`, `file_name`, `dir`, `size`, `updated_at`, maintains folder breadcrumbs cleanly, maps `401/403/31001` to `AUTH_REQUIRED`.
    - `getDownloadLink(entry)`: `POST https://drive-pc.quark.cn/1/clouddrive/file/download?pr=ucpro&fr=pc&sys=win32&ve=6.9.7.761` with `{ fids: [entry.id] }`, strictly validates returned `download_url` (`https:`, no embedded credentials, allowed quark/uc/aliyun CDN host or strict `https:` without private/loopback IP), returns `ResolvedDownloadLink` with Quark PC UA + Cookie header.
- Produces in `desktop/src/main/drivers/auth-window.ts`:
  - `AuthWindowManager`: single-flight `authenticate(panId)` opening a sandboxed `BrowserWindow` on `PAN_SESSION_PARTITION`:
    - For `baidu`: loads Baidu OAuth authorize URL, intercepts `#access_token=...` on `will-redirect` / `did-navigate` / `did-navigate-in-page`, writes token to `gmStore` (broadcasting `gm:changed`), closes window immediately, resolves `{ authenticated: true }`.
    - For `quark` (and cookie-based pans): loads pan home/login URL, watches `session.cookies.on('changed')` for pan's `authCookieNames`, closes window automatically once authenticated, resolves `{ authenticated: true }`.
    - Cleans up listeners and resolves `{ authenticated: false }` cleanly if user closes window manually or `dispose()` runs.

- [ ] **Step 1: Write failing unit tests for `BaiduDriver`, `QuarkDriver`, and `AuthWindowManager`**
- [ ] **Step 2: Implement `baidu-driver.ts`, `quark-driver.ts`, and `auth-window.ts`**
- [ ] **Step 3: Run `npm run typecheck` and `npm test` in `desktop/`**

---

### Task 4: Wire Native Driver IPC, Preload Bridge, Main Bootstrap & Renderer Store Routing

**Files:**
- Modify: `desktop/src/shared/types.ts` (`DesktopApi` additions for `driver` & `webdav`)
- Modify: `desktop/src/preload/shell-preload.ts`
- Modify: `desktop/src/main/ipc.ts`
- Modify: `desktop/src/main/index.ts`
- Modify: `desktop/src/renderer/store/useAppStore.ts`
- Modify: `desktop/tests/desktop/session.ts`
- Test: `desktop/tests/main/driver-ipc-security.test.ts` (or unit tests verifying driver routing / safeStorage cipher fallback / `DesktopApi` parity)

**Interfaces:**
- Produces in `DesktopApi` (`types.ts` + `shell-preload.ts` + `ipc.ts`):
  - `driver`:
    - `listDrivers(): Promise<DriverSummary[]>`
    - `getAuthStatus(driverId: string): Promise<DriverAuthStatus>`
    - `authenticate(panId: PanId): Promise<DriverAuthStatus>`
    - `logout(driverId: string): Promise<boolean>`
    - `listDir(driverId: string, options?: NativeListDirOptions): Promise<NativeListDirResult>`
    - `resolveShare(driverId: string, url: string, password?: string): Promise<NativeShareResolveResult>`
    - `downloadEntries(driverId: string, entries: NativeFileEntry[]): Promise<{ enqueued: number; failed: Array<{ name: string; error: string }> }>` (resolves download links in main + enqueues straight into gigabit `downloadManager`, keeping WebDAV/Quark/Baidu auth headers strictly in main!)
  - `webdav`:
    - `listMounts(): Promise<WebDavMountPublic[]>`
    - `upsertMount(input: WebDavMountInput): Promise<WebDavMountPublic>`
    - `removeMount(id: string): Promise<boolean>`
    - `testMount(input: WebDavMountInput): Promise<WebDavTestResult>`
- Produces in `useAppStore.ts`:
  - `ViewMode = 'hub' | 'pan' | 'webdav' | 'downloads' | 'settings'`
  - `panViewModes: Partial<Record<PanId, DriverMode>>` (native-capable pans `baidu`/`quark`/`lanzou` default to `'native'`; others `'compat-web'`; user can toggle per pan cleanly!).
  - `activeWebDavMountId: string | null`, `webdavMounts: WebDavMountPublic[]`, `drivers: DriverSummary[]`
  - **CRITICAL occlusion invariant**: `shouldShowPanView = viewMode === 'pan' && activePanDisplayMode === 'compat-web' && !commandPaletteOpen && !scriptMenuOpen` — so clicking `baidu`, `quark`, `lanzou`, or any WebDAV mount NEVER creates or shows a `WebContentsView`!
  - `switchPan(panId)`: when pan is in `'native'` mode, updates `activePanId` + `viewMode = 'pan'` WITHOUT calling `api.pan.switch(panId)` (zero WebView spawned!); only calls `api.pan.switch(panId)` when in `'compat-web'` mode!
  - `setPanDisplayMode(panId, mode)`: toggles between `'native'` and `'compat-web'` seamlessly (calling `api.pan.switch(panId)` when switching to `'compat-web'`, and hiding view immediately when switching back to `'native'`).
  - `selectWebDavMount(mountId)` + CRUD actions (`upsertWebDavMount`, `removeWebDavMount`, `testWebDavMount`).

- [ ] **Step 1: Add `DesktopApi` methods, wire `DriverRegistry`, `WebDavMountStore`, `AuthWindowManager`, and all 4 Wave-1 drivers in `index.ts`, `ipc.ts`, and `shell-preload.ts`**
- [ ] **Step 2: Update `useAppStore.ts` with native-first routing, `webdav` view mode, and `shouldShowPanView` occlusion guarantee**
- [ ] **Step 3: Update `desktop/tests/desktop/session.ts` stubs & add tests verifying native routing & zero-WebView cold path**
- [ ] **Step 4: Run `npm run typecheck`, `npm test`, and `npm run build`**

---

### Task 5: Native Unified File Explorer (`NativeDriveView`), WebDAV Mount Manager UI, Updated `Sidebar`, `TopBar`, `HubView` & `App`

**Files:**
- Create: `desktop/src/renderer/components/NativeDriveView.tsx`
- Create: `desktop/src/renderer/components/WebDavMountModal.tsx`
- Modify: `desktop/src/renderer/components/Sidebar.tsx`
- Modify: `desktop/src/renderer/components/TopBar.tsx`
- Modify: `desktop/src/renderer/components/HubView.tsx`
- Modify: `desktop/src/renderer/components/SettingsView.tsx`
- Modify: `desktop/src/renderer/App.tsx`
- Modify: `desktop/src/renderer/styles/app.css`
- Test: `desktop/tests/renderer/nativeDriveHelpers.test.ts`

**Interfaces:**
- `NativeDriveView.tsx`:
  - Renders unified native desktop file explorer for any native `driverId` (`baidu`, `quark`, `lanzou`, `webdav:<id>`):
    - Auth gate card when `!authStatus.authenticated` (1-click `一键安全登录` + `切到网页兼容模式` fallback).
    - For `lanzou` (`shareResolve && !browse`): clean native share-link + password bar resolving single files or folders directly into the same multi-select file table!
    - For browseable drivers (`baidu`, `quark`, `webdav:*`): breadcrumbs, Up button, Refresh, search box, sort dropdown, multi-select checkboxes + Select All, folder navigation on click/double-click, single-file `高速下载` button, sticky batch action bar (`已选 N 项 · 批量高速下载`), pagination (`加载更多` when `hasMore`).
    - Strictly guarded with `mountedRef` + request sequence tokens so rapid folder clicks or pan switches never overwrite state with stale responses.
- `WebDavMountModal.tsx` (or inline card in `SettingsView` + quick add trigger from `Sidebar`/`HubView`):
  - Clean modal/form to add, test connection, edit, or delete WebDAV / OpenList(AList) / NAS mounts (password input is write-only, never pre-filled with secrets).
- `Sidebar.tsx`:
  - Shows subtle `原生` dot/tag or crisp visual indicator; adds dedicated **WebDAV / AList 挂载** section with `+ 添加挂载` button so mounted WebDAV drives sit right alongside cloud drives as first-class native entries!
- `TopBar.tsx`:
  - When `viewMode === 'pan'` on a native-capable pan: shows `原生模式` chip + `网页兼容` toggle button (or `切回原生` when currently in compat-web mode); when `viewMode === 'webdav'`, shows mount name, `WebDAV 原生` badge, and quick `管理挂载` / `返回聚合台`.
- `HubView.tsx`:
  - Displays mounted WebDAV / AList drives right in the workspace matrix alongside visible pans (clicking opens them natively inside `NativeDriveView`!).
- `App.tsx`:
  - Renders `<NativeDriveView />` when `viewMode === 'webdav'` OR (`viewMode === 'pan' && activePanDisplayMode === 'native'`), and renders `<PanViewport />` ONLY when `viewMode === 'pan' && activePanDisplayMode === 'compat-web'`.

- [ ] **Step 1: Create `nativeDriveHelpers.ts` (pure sorting/selection/breadcrumb/size helpers) + unit tests**
- [ ] **Step 2: Implement `NativeDriveView.tsx`, `WebDavMountModal.tsx`, and wire into `Sidebar`, `TopBar`, `HubView`, `SettingsView`, `App`, and `app.css`**
- [ ] **Step 3: Run `npm run typecheck`, `npm test`, and `npm run build`**

---

### Task 6: Full-Stack Verification, Electron Acceptance, Final Whole-Branch Review & Portable EXE Delivery

**Files:**
- Create: `docs/superpowers/handoffs/2026-12-24-linkswift-native-v2-handoff.md`

- [ ] **Step 1: Run full verification (`npm run typecheck`, `npm test`, `npm run build`, `npm run test:desktop`)**
- [ ] **Step 2: Run final whole-branch independent review on `inherit` model; fix & re-verify any findings**
- [ ] **Step 3: Package updated Windows portable EXE (`electron-builder --win portable --x64`) and verify size + SHA-256**
- [ ] **Step 4: Write v2.0 handoff document**
