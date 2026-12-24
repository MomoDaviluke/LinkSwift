# Quark Native Auth & Download Speed Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix Quark (and UC) native-mode authentication expiry loops caused by `defaultSession` cookie clobbering and premature `__pus`-only auth detection, bring native Quark download resolution to parity with the userscript, and surface/optimize client-side concurrency for server-capped (`sp=100`) Quark links.

**Architecture:** Extract driver HTTP transport from `desktop/src/main/index.ts` into a dedicated `driver-fetch.ts` module that uses `credentials: 'omit'` (and `useSessionCookies: false` on manual redirects) while explicitly persisting `Set-Cookie` responses back into `PAN_SESSION_PARTITION`. Unify required auth cookie detection across `LoginMonitor`, `AuthWindowManager`, and `createPanCookieHelpers` so Quark/UC require `__puus` (not `__pus` alone), harden forced re-auth cookie cleanup and auth-window UA, add `acquire_dl_token` support to `QuarkDriver`, and add server-throttle diagnostics plus a higher adaptive concurrency ceiling for Quark.

**Tech Stack:** Electron 34 (`net.fetch`, `net.request`, `session.fromPartition`), TypeScript 5.7, React 18, Vitest 3, electron-vite, electron-builder.

**Spec / Root-Cause Basis:** Derived from live diagnosis of `LinkSwift Desktop v2.0.0` (`docs/superpowers/specs/2026-12-24-linkswift-native-v2-design.md`, Electron 34 `net.fetch` cookie-jar probe, and runtime telemetry in `%APPDATA%\linkswift-desktop\logs\download.jsonl`).

## Global Constraints

- Electron runtime: `electron@^34.0.0`, Node 20+, TypeScript strict mode (`npm run typecheck` in `desktop/` must pass with zero errors).
- Security & privacy boundaries:
  - Never log, persist to disk (`downloads.json`), or include in IPC error messages any `Cookie`, `Set-Cookie`, `src_auth_key`, `token`, or `Authorization` values.
  - Never forward `Cookie` headers to third-party download hosts (e.g., `.aliyuncs.com`); preserve `COOKIE_FORWARD_HOST_SUFFIXES` and `validateHttpsDownloadUrl` guards.
  - Preserve `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, and untrusted popup denial in `AuthWindowManager`.
- Honest performance boundary: Quark's `sp=<N>` query parameter is server-signed per-stream throttling tied to account tier (e.g., `sp=100` ≈ 100 KB/s per stream for non-SVIP / share-page links). Client changes may increase adaptive concurrency up to `MAX_DOWNLOAD_THREADS = 64` and clarify share-vs-drive behavior, but must never attempt to tamper with signed URLs or promise gigabit throughput on server-throttled links.
- Verification discipline: Every task uses TDD (failing test first -> minimal implementation -> passing test -> commit). Before final delivery, run full `npm run typecheck`, `npm test`, and `npm run test:desktop` in `desktop/`.

## Review Focus

1. **`defaultSession` cookie clobbering & `Set-Cookie` drift:** If Electron's `defaultSession` acquires any cookie for `.quark.cn` or another pan domain, `net.fetch` without `credentials: 'omit'` silently overwrites the driver's custom `Cookie` header; conversely, rolling `Set-Cookie: __puus=...` responses from `drive-pc.quark.cn` must be persisted back into `PAN_SESSION_PARTITION` (and only for trusted pan origins, never arbitrary redirect targets). (Pinned by Task 1 tests.)
2. **`__pus` arriving before `__puus` during login:** If `pan.quark.cn` writes `__pus` first and `drive-pc.quark.cn` writes `__puus` >500ms later, `AuthWindowManager` must NOT destroy the window on `__pus` alone, and `LoginMonitor` / `hasAuthCookies` must NOT report `authenticated: true` without `__puus`. (Pinned by Task 2 tests.)
3. **Stale SSO cookies surviving forced re-auth (`force: true`):** Clicking "重新授权" clears cookies and reloads `https://pan.quark.cn/`. If `uop.quark.cn` / `pan.quark.cn` SSO cookies or `localStorage` remain, the site can silently bounce back an expired or partial session. Forced re-auth must clear all cookies under `panMeta.cookieDomains` (including subdomains like `uop.quark.cn`) before loading the login URL. (Pinned by Task 2 tests.)
4. **`acquire_dl_token` failure modes in `QuarkDriver`:** If `drive-social-api.quark.cn` returns `31001`/`401`, `QuarkDriver.getDownloadLink` must invalidate any cached social token and throw `AUTH_REQUIRED` (without leaking cookie/token strings); if it fails transiently (network/5xx) or returns an empty token, `getDownloadLink` must still clean up and handle fallback/error predictably without hanging on stale cache. (Pinned by Task 3 tests.)
5. **Sensitive URL query scrubbing when parsing `sp=` diagnostics:** Parsing `sp=<N>` from a Quark download URL for UI diagnostics must only extract the numeric `sp` cap (e.g., `100`) and must never expose `src_auth_key`, `ork`, or other query parameters in UI text, snapshots, or logs. (Pinned by Task 4 tests.)

---

## File Structure Map

| File | Action | Responsibility |
| :--- | :--- | :--- |
| `desktop/src/main/drivers/driver-fetch.ts` | Create | Isolated `createDriverFetch` + `manualRedirectFetch` using `credentials: 'omit'` / `useSessionCookies: false` and optional `Set-Cookie` persistence into `PAN_SESSION_PARTITION`. |
| `desktop/tests/main/driver-fetch.test.ts` | Create | Unit tests for `createDriverFetch` header forwarding, `credentials: 'omit'`, `Set-Cookie` forwarding to trusted hosts, and manual redirect behavior. |
| `desktop/src/shared/pans.ts` | Modify | Export single-source `getRequiredAuthCookieNames(panId)` (requiring `__puus` for `quark`/`uc`, `authorization` for `mcloud`, default `authCookieNames` otherwise). |
| `desktop/src/main/pan/login-monitor.ts` | Modify | Use `getRequiredAuthCookieNames` so sidebar green-dot detection matches native driver auth requirements. |
| `desktop/src/main/drivers/auth-window.ts` | Modify | Use `getRequiredAuthCookieNames`, full pan-domain cookie cleanup on `force: true`, clean Chrome UA (no `Electron/`), and optional `verifyAuth` confirmation callback before closing the auth window. |
| `desktop/src/main/index.ts` | Modify | Wire `createDriverFetch` from `driver-fetch.ts` with `panSession` `Set-Cookie` persistence; add `pan.quark.cn` cookie merge in `createPanCookieHelpers('quark')`; wire full pan cookie clear on forced re-auth and `verifyAuth` for Quark. |
| `desktop/tests/main/auth-window.test.ts` | Modify | Update Quark cookie auth tests to require `__puus` (reject `__pus`-only), verify `force: true` full cookie clear, and test `verifyAuth` gating. |
| `desktop/tests/main/login-monitor.test.ts` | Create or Modify | Verify `LoginMonitor` does not light up Quark/UC on `__pus` alone and lights up once `__puus` is present. |
| `desktop/src/main/drivers/quark-driver.ts` | Modify | Add `acquireSocialToken` (`drive-social-api.quark.cn/.../acquire_dl_token`) with 60s-buffered TTL cache, pass `{ fids, speedup_session: '', token }` to `file/download`, and clear cache on `logout()` / `AUTH_REQUIRED`. |
| `desktop/tests/main/quark-driver.test.ts` | Modify | Test `acquire_dl_token` caching, expiry refresh, `31001` auth handling, cache invalidation on logout/error, and non-leaking errors. |
| `desktop/src/shared/pan-acceleration.ts` | Modify | Increase Quark default adaptive thread ceiling from `32` to `48` (still capped by `MAX_DOWNLOAD_THREADS = 64` and governed by adaptive throttle backoff). |
| `desktop/tests/main/pan-acceleration.test.ts` | Modify | Update Quark thread ceiling expectation and confirm adaptive backoff contract remains intact. |
| `desktop/src/renderer/downloadFeedback.ts` | Modify | Add pure helper `detectServerSpeedCapKbps(panId, url)` and `formatServerCapHint(...)` to detect Quark `sp=<N>` without exposing URL secrets. |
| `desktop/src/renderer/components/DownloadCenter.tsx` | Modify | Display a compact server-throttle diagnostic pill/hint when a downloading task shows a known server-signed speed cap (`sp=100`) with zero client throttling. |
| `desktop/tests/renderer/downloadFeedback.test.ts` | Modify | Test `sp=100` detection, invalid/missing `sp` handling, non-Quark URLs, and guarantee secret query parameters are never included in formatted hints. |

---

### Task 1: Isolated Driver Fetch with `credentials: 'omit'` and `Set-Cookie` Persistence

**Files:**
- Create: `desktop/src/main/drivers/driver-fetch.ts`
- Modify: `desktop/src/main/index.ts:440-597`, `desktop/src/main/index.ts:775-785`
- Test: `desktop/tests/main/driver-fetch.test.ts`

**Interfaces:**
- Consumes: `TcloudFetch`, `TcloudFetchResponse` from `desktop/src/main/drivers/tcloud-driver.ts`; Electron `net` API; `CookieBridge['applySetCookie']` from `desktop/src/main/pan/gm-xhr.ts`.
- Produces:
  ```ts
  export interface DriverFetchOptions {
    fetchImpl?: typeof net.fetch;
    requestImpl?: typeof net.request;
    persistSetCookies?: (url: string, setCookieHeaders: string[]) => Promise<void>;
    shouldPersistCookiesForUrl?: (url: string) => boolean;
  }
  export function createDriverFetch(options?: DriverFetchOptions): TcloudFetch;
  ```

- [ ] **Step 1: Write the failing unit tests in `desktop/tests/main/driver-fetch.test.ts`**

Create `desktop/tests/main/driver-fetch.test.ts` covering:
1. `passes credentials: "omit" and forwards custom Cookie/User-Agent/Referer headers verbatim` — asserts `fetchImpl` is called with `credentials: 'omit'` and the exact `headers` object.
2. `persists Set-Cookie headers via persistSetCookies for allowed HTTPS pan URLs` — mocks `headers.getSetCookie()` returning `['__puus=refreshed; Domain=.quark.cn; Path=/; HttpOnly']`, asserts `persistSetCookies(url, ['__puus=...'])` is awaited before resolving.
3. `skips persistSetCookies when shouldPersistCookiesForUrl returns false or response has no Set-Cookie` — asserts `persistSetCookies` is not called for untrusted hosts or empty arrays.
4. `swallows persistSetCookies failures without breaking the HTTP response` — asserts a rejected `persistSetCookies` still returns the parsed response.
5. `passes useSessionCookies: false on manual redirect requests` — mocks `requestImpl` when `init.redirect === 'manual'`, asserts `requestImpl` receives `useSessionCookies: false` and captures `location` header cleanly on redirect.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- tests/main/driver-fetch.test.ts` (cwd: `desktop/`)
Expected: FAIL with module not found (`../../src/main/drivers/driver-fetch`).

- [ ] **Step 3: Implement `desktop/src/main/drivers/driver-fetch.ts` and wire in `desktop/src/main/index.ts`**

- Move `readIncomingHeader`, `MAX_MANUAL_FETCH_BODY_BYTES`, `manualRedirectFetch`, and `createDriverFetch` from `desktop/src/main/index.ts` into `desktop/src/main/drivers/driver-fetch.ts`.
- In `createDriverFetch`:
  - Call `fetchImpl(url, { method, headers, body, signal, credentials: 'omit' })` so Electron's `defaultSession` cookie jar never overwrites explicit driver `Cookie` headers and never caches pan cookies in `defaultSession`.
  - Extract response `Set-Cookie` headers via `typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []` (falling back to single `res.headers.get('set-cookie')` if non-empty).
  - If `setCookies.length > 0` and `persistSetCookies` is provided and `(shouldPersistCookiesForUrl?.(res.url || url) ?? true)`, await `persistSetCookies(res.url || url, setCookies).catch(() => undefined)`.
- In `manualRedirectFetch`:
  - Pass `useSessionCookies: false` to `requestImpl({ method, url, redirect: 'manual', useSessionCookies: false })`.
  - Persist `res.headers['set-cookie']` (when array/string and allowed by `shouldPersistCookiesForUrl`) through `persistSetCookies` before resolving.
- In `desktop/src/main/index.ts`:
  - Replace inline `manualRedirectFetch` / `createDriverFetch` with `createDriverFetch({ persistSetCookies: cookieBridge.applySetCookie, shouldPersistCookiesForUrl })`, where `cookieBridge = createPanSessionCookieBridge(session.fromPartition(PAN_SESSION_PARTITION))` and `shouldPersistCookiesForUrl` restricts persistence to `https:` hosts matching `PANS` `cookieDomains` (e.g., `quark.cn`, `uc.cn`, `189.cn`, `139.com`, `baidu.com`).

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -- tests/main/driver-fetch.test.ts && npm run typecheck` (cwd: `desktop/`)
Expected: PASS (all new `driver-fetch` tests pass, zero TS errors).

- [ ] **Step 5: Commit**

```bash
git add desktop/src/main/drivers/driver-fetch.ts desktop/src/main/index.ts desktop/tests/main/driver-fetch.test.ts
git commit -m "fix(desktop): isolate driver fetch from defaultSession cookies and persist Set-Cookie to pan partition"
```

---

### Task 2: Unify Quark/UC `__puus` Requirement, Full Force-Reauth Cleanup, and Clean Auth Window

**Files:**
- Modify: `desktop/src/shared/pans.ts`
- Modify: `desktop/src/main/pan/login-monitor.ts`
- Modify: `desktop/src/main/drivers/auth-window.ts:19-35`, `165-195`, `645-715`, `798-855`
- Modify: `desktop/src/main/index.ts:599-678`, `desktop/src/main/index.ts:880-930`
- Modify: `desktop/src/main/pan/view-manager.ts:69-81` (export `buildCleanChromeUserAgent`)
- Test: `desktop/tests/main/auth-window.test.ts`, `desktop/tests/main/login-monitor.test.ts`

**Interfaces:**
- Produces in `desktop/src/shared/pans.ts`:
  ```ts
  export const REQUIRED_AUTH_COOKIE_NAMES: Partial<Record<PanId, readonly string[]>> = {
    quark: ['__puus'],
    uc: ['__puus'],
    mcloud: ['authorization']
  };
  export function getRequiredAuthCookieNames(panId: PanId): readonly string[];
  ```
- Consumes in `AuthWindowManagerOptions` (`desktop/src/main/drivers/auth-window.ts`):
  ```ts
  verifyCookieAuth?: (panId: PanId) => Promise<boolean>;
  clearPanCookies?: (panId: PanId) => Promise<void>;
  ```

- [ ] **Step 1: Write failing tests in `desktop/tests/main/auth-window.test.ts` and `desktop/tests/main/login-monitor.test.ts`**

In `desktop/tests/main/auth-window.test.ts`:
1. Update existing Quark cookie-capture tests (`returns immediately for cookie pan...`, `captures Quark auth cookie...`, `cancels confirmation...`) to use `__puus` for valid auth and explicitly assert that writing `__pus` alone does **NOT** trigger confirmation or destroy the auth window (even after advancing timers past `cookieConfirmDelayMs`).
2. Add test `keeps auth window open when __pus arrives first and closes only after __puus arrives and passes verifyCookieAuth`:
   - Emit `__pus` on `.quark.cn`, advance 1000ms -> `win.destroy` not called.
   - Emit `__puus` on `.quark.cn`, mock `verifyCookieAuth` returning `false` first (window stays open), then emit updated `__puus` with `verifyCookieAuth` returning `true` -> settles `{ authenticated: true, mode: 'native', detail: '夸克网盘登录成功' }` and destroys window.
3. Add test `clears all pan cookies via clearPanCookies and origin storage on force re-auth for cookie pans`:
   - Call `manager.authenticate('quark', { force: true })` with existing `__puus` in session -> asserts `clearPanCookies('quark')` is called before `createWindow`, window opens `https://pan.quark.cn/`, and does not short-circuit.
4. Add test `strips Electron token from default auth window User-Agent` (testing a small exported helper or checking `loadURL` / window setup).

In `desktop/tests/main/login-monitor.test.ts` (create if not already present; check first):
1. `does not mark quark or uc as logged in when only __pus cookie exists`.
2. `marks quark and uc as logged in when non-empty __puus cookie exists on .quark.cn / .uc.cn`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- tests/main/auth-window.test.ts tests/main/login-monitor.test.ts` (cwd: `desktop/`)
Expected: FAIL on `__pus`-only assertions and missing `clearPanCookies` / `verifyCookieAuth` / `getRequiredAuthCookieNames`.

- [ ] **Step 3: Implement shared `getRequiredAuthCookieNames`, full cookie cleanup, `pan.quark.cn` merge, and `verifyCookieAuth`**

1. **`desktop/src/shared/pans.ts`:**
   - Export `REQUIRED_AUTH_COOKIE_NAMES` (`quark: ['__puus']`, `uc: ['__puus']`, `mcloud: ['authorization']`) and `getRequiredAuthCookieNames(panId: PanId): readonly string[]`.
2. **`desktop/src/main/pan/login-monitor.ts`:**
   - Replace `pan.authCookieNames` matching with `getRequiredAuthCookieNames(pan.id)` so sidebar green dot only lights up when required cookies (e.g. `__puus` for Quark/UC) are present.
3. **`desktop/src/main/pan/view-manager.ts`:**
   - Export `buildCleanChromeUserAgent(baseUa: string): string`.
4. **`desktop/src/main/drivers/auth-window.ts`:**
   - Re-export `REQUIRED_AUTH_COOKIE_NAMES` from `../../shared/pans` (preserving existing test imports) and use `getRequiredAuthCookieNames(panMeta.id)`.
   - In `defaultCreateWindow`: set clean Chrome UA on `win.webContents.setUserAgent(buildCleanChromeUserAgent(win.webContents.getUserAgent()))`.
   - Accept optional `verifyCookieAuth?: (panId: PanId) => Promise<boolean>` and `clearPanCookies?: (panId: PanId) => Promise<void>` in `AuthWindowManagerOptions`.
   - On `force: true` for cookie pans: await `this.clearPanCookies?.(panId)` and clear `localstorage`/`sessionstorage` for pan origins (best-effort) before creating the window.
   - Inside the `cookieConfirmDelayMs` callback: after `hasExistingPanAuthCookies` returns `true`, if `this.verifyCookieAuth` is provided, await `this.verifyCookieAuth(panId)` and only settle `{ authenticated: true }` when it returns `true` (otherwise keep listening for subsequent cookie updates).
5. **`desktop/src/main/index.ts`:**
   - In `createPanCookieHelpers(panId)`:
     - Use `getRequiredAuthCookieNames(panId)` in `hasAuthCookies`.
     - For `quark` (and `uc`), when `getCookieHeader(url)` is called with a trusted `https:` target matching `.quark.cn` (or `.uc.cn`), also append cookies from `panMeta.homeUrl` (`https://pan.quark.cn/` or `https://drive.uc.cn/`) without overriding existing names—matching the existing `tcloud` pattern so host-only `pan.quark.cn` cookies (like `ctoken`, `b-user-id`) are included alongside `.quark.cn` cookies.
     - Add `clearAllPanCookies(panId)` removing ALL cookies under `panMeta.cookieDomains` (including subdomains such as `uop.quark.cn` and `pan.quark.cn`), and use it for `clearAuthCookies` on `quark`/`uc` (or wire it into `AuthWindowManager`'s `clearPanCookies` option).
   - Wire `verifyCookieAuth` into `AuthWindowManager` in `index.ts`: for `quark`, call `driverRegistry.get('quark')?.listDir({ page: 1, pageSize: 1 })` and return `true` on success, `false` on `AUTH_REQUIRED` (and `true` on transient network errors so offline flakiness doesn't trap the user, or keep retryable). Specifically: return `false` only when `err instanceof DriverError && err.code === 'AUTH_REQUIRED'`, otherwise `true`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -- tests/main/auth-window.test.ts tests/main/login-monitor.test.ts && npm run typecheck` (cwd: `desktop/`)
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add desktop/src/shared/pans.ts desktop/src/main/pan/login-monitor.ts desktop/src/main/pan/view-manager.ts desktop/src/main/drivers/auth-window.ts desktop/src/main/index.ts desktop/tests/main/auth-window.test.ts desktop/tests/main/login-monitor.test.ts
git commit -m "fix(desktop): require __puus for Quark/UC auth, clear full SSO cookies on re-auth, and verify session before closing auth window"
```

---

### Task 3: Bring `QuarkDriver.getDownloadLink` to Parity with Userscript `acquire_dl_token`

**Files:**
- Modify: `desktop/src/main/drivers/quark-driver.ts:39-55`, `desktop/src/main/drivers/quark-driver.ts:241-334`
- Test: `desktop/tests/main/quark-driver.test.ts`

**Interfaces:**
- Consumes: `QuarkFetch`, `DriverError` in `desktop/src/main/drivers/quark-driver.ts`.
- Produces: Internal `acquireSocialToken(cookieHeader: string): Promise<string>` cached on the `QuarkDriver` instance with 60s safety margin (`expired_timestamp > Date.now() + 60_000`), cleared on `logout()` and on `AUTH_REQUIRED` / `file/download` non-zero errors.

- [ ] **Step 1: Write failing tests in `desktop/tests/main/quark-driver.test.ts`**

Add tests to `desktop/tests/main/quark-driver.test.ts`:
1. `acquires and caches social download token before calling file/download and sends speedup_session + token`:
   - First `getDownloadLink`: calls `POST https://drive-social-api.quark.cn/1/clouddrive/chat/conv/file/acquire_dl_token?pr=ucpro&fr=pc&sys=win32&ve=6.9.7.761&fr=win&la=zh-CN&ch=pckk%40product_guanwan` then `POST QUARK_DOWNLOAD_URL` with body `{ fids: ['f_ok'], speedup_session: '', token: 'tok_1' }`.
   - Second `getDownloadLink` within TTL (`expired_timestamp > now + 60_000`): reuses `'tok_1'` without calling `acquire_dl_token` a second time.
2. `clears cached social token on logout() and on 31001 auth error`:
   - After caching `'tok_1'`, calling `logout()` clears cache so next `getDownloadLink` re-fetches token.
   - If `acquire_dl_token` returns `code: 31001`, throws `DriverError('AUTH_REQUIRED')` without leaking cookie/token values.
3. `gracefully falls back to empty token if acquire_dl_token returns transient non-auth error`:
   - If `acquire_dl_token` fails with HTTP 500 or network error, `getDownloadLink` still attempts `file/download` with `token: ''` (matching userscript share fallback) and succeeds if `file/download` succeeds.
4. Update existing `getDownloadLink` unit test mocks in `quark-driver.test.ts` so URL-dispatched `fetchImpl` handles both `acquire_dl_token` and `file/download` cleanly.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- tests/main/quark-driver.test.ts` (cwd: `desktop/`)
Expected: FAIL because `QuarkDriver.getDownloadLink` does not call `acquire_dl_token` or send `token`/`speedup_session`.

- [ ] **Step 3: Implement `acquireSocialToken` in `desktop/src/main/drivers/quark-driver.ts`**

- Add constant:
  ```ts
  const QUARK_SOCIAL_TOKEN_URL =
    'https://drive-social-api.quark.cn/1/clouddrive/chat/conv/file/acquire_dl_token?pr=ucpro&fr=pc&sys=win32&ve=6.9.7.761&fr=win&la=zh-CN&ch=pckk%40product_guanwan';
  ```
- Maintain private `socialTokenCache: { token: string; expiredTimestamp: number } | null = null`.
- In `acquireSocialToken(cookieHeader: string)`:
  - Return cached token when `expiredTimestamp > Date.now() + 60_000`.
  - Compute `time = Math.floor(Date.now() / 1000)` and POST `{ conversation_id: '300000' + time, conversation_type: 3, msg_id: time + '000' }` with `QUARK_PC_UA`, `QUARK_REFERER`, `Cookie: cookieHeader`, `Content-Type: application/json`, `Accept: application/json`.
  - On `DriverError` with `code === 'AUTH_REQUIRED'`, clear `socialTokenCache` and rethrow.
  - On other non-auth failures, clear `socialTokenCache` and return `''` so `file/download` can still proceed if Quark allows tokenless requests.
  - On valid `{ data: { token, expired_timestamp } }`, store in `socialTokenCache` and return `token`.
- In `getDownloadLink`:
  - Call `const token = await this.acquireSocialToken(cookieHeader)`.
  - Send `body: JSON.stringify({ fids: [entry.id], speedup_session: '', token })`.
  - If `file/download` throws, clear `this.socialTokenCache = null` before rethrowing.
- In `logout()`: set `this.socialTokenCache = null` before `clearAuthCookies()`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -- tests/main/quark-driver.test.ts && npm run typecheck` (cwd: `desktop/`)
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add desktop/src/main/drivers/quark-driver.ts desktop/tests/main/quark-driver.test.ts
git commit -m "feat(desktop): add Quark acquire_dl_token preflight with TTL caching to native QuarkDriver"
```

---

### Task 4: Quark Concurrency Tuning & Server Speed-Cap (`sp=`) Diagnostics

**Files:**
- Modify: `desktop/src/shared/pan-acceleration.ts:25-31`
- Modify: `desktop/src/renderer/downloadFeedback.ts`
- Modify: `desktop/src/renderer/components/DownloadCenter.tsx:705-745`
- Test: `desktop/tests/main/pan-acceleration.test.ts`, `desktop/tests/renderer/downloadFeedback.test.ts`

**Interfaces:**
- Produces in `desktop/src/renderer/downloadFeedback.ts`:
  ```ts
  export interface ServerSpeedCapInfo {
    perStreamKbps: number;
    label: string;
    hint: string;
  }
  export function detectServerSpeedCap(
    task: Pick<DownloadTaskSnapshot, 'panId' | 'url' | 'threads' | 'throttleCount'>
  ): ServerSpeedCapInfo | null;
  ```

- [ ] **Step 1: Write failing tests in `desktop/tests/main/pan-acceleration.test.ts` and `desktop/tests/renderer/downloadFeedback.test.ts`**

In `desktop/tests/main/pan-acceleration.test.ts`:
1. Assert `PAN_ACCELERATION_POLICIES.quark.threads === 48` (and `applyPanAcceleration({ url, panId: 'quark' }, 12).threads === 48`, while explicit `fallbackDefaultThreads = 64` still yields `64`).

In `desktop/tests/renderer/downloadFeedback.test.ts`:
1. `detects Quark sp=100 per-stream server cap and returns actionable hint`:
   - Input `{ panId: 'quark', url: 'https://dl-pc-zb.drive.quark.cn/path?sp=100&src_auth_key=TOP_SECRET', threads: 32, throttleCount: 0 }`.
   - Expect `perStreamKbps: 100`, `label` containing `100 KB/s`, `hint` mentioning `转存` / `会员` / `线程`, and assert neither `label` nor `hint` contains `TOP_SECRET` or `src_auth_key`.
2. `returns null when sp is absent, zero, non-numeric, or panId is not quark`:
   - Test missing `sp`, `sp=0`, `sp=abc`, malformed URL, and `panId: 'baidu'`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- tests/main/pan-acceleration.test.ts tests/renderer/downloadFeedback.test.ts` (cwd: `desktop/`)
Expected: FAIL (`quark.threads` is `32`; `detectServerSpeedCap` does not exist).

- [ ] **Step 3: Implement Quark thread ceiling update and `detectServerSpeedCap` UI diagnostic**

1. **`desktop/src/shared/pan-acceleration.ts`:**
   - Update `quark` policy from `threads: 32` to `threads: 48` (existing adaptive concurrency starts at 12 and ramps up only when healthy, backing off immediately on 403/429/resets).
2. **`desktop/src/renderer/downloadFeedback.ts`:**
   - Implement `detectServerSpeedCap(task)`:
     - Only inspect when `task.panId === 'quark'` and `typeof task.url === 'string'`.
     - Parse URL inside `try/catch`; read `searchParams.get('sp')`; match `/^[1-9]\d{0,4}$/`.
     - Parse integer `perStreamKbps`; return `{ perStreamKbps, label: '源站单流限速 ~' + perStreamKbps + ' KB/s', hint: '夸克服务端按单连接限速（非会员或分享直链常见）；若为会员建议先转存个人盘再下，或将默认线程调至 64 提升并发叠加。' }`.
3. **`desktop/src/renderer/components/DownloadCenter.tsx`:**
   - In the expanded task diagnostics row (near `线程上限` / `风控降档`), when `const serverCap = detectServerSpeedCap(task)` is non-null, render a subtle diagnostic chip displaying `serverCap.label` with `title={serverCap.hint}` and a one-line muted hint below the diagnostics bar when `task.status === 'downloading'`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -- tests/main/pan-acceleration.test.ts tests/renderer/downloadFeedback.test.ts && npm run typecheck` (cwd: `desktop/`)
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add desktop/src/shared/pan-acceleration.ts desktop/src/renderer/downloadFeedback.ts desktop/src/renderer/components/DownloadCenter.tsx desktop/tests/main/pan-acceleration.test.ts desktop/tests/renderer/downloadFeedback.test.ts
git commit -m "feat(desktop): tune Quark adaptive thread ceiling to 48 and surface server sp= speed-cap diagnostics"
```

---

### Task 5: Real Electron Verification, Full Test Suite, and Portable EXE Delivery

**Files:**
- Modify: `desktop/tests/desktop/run.mjs` (or add focused offline Electron check for `driver-fetch` cookie isolation)
- Build artifact: `desktop/release/` portable EXE (and copy to Desktop only if requested during execution)

**Interfaces:**
- Consumes: `createDriverFetch` from Task 1, `AuthWindowManager` & `LoginMonitor` from Task 2, `QuarkDriver` from Task 3, `pan-acceleration` & `downloadFeedback` from Task 4.

- [ ] **Step 1: Add offline Electron check verifying `createDriverFetch` cookie isolation**

Add a check (in `desktop/tests/desktop/run.mjs` or a dedicated Electron verification test invoked by `npm run test:desktop`) against a local `127.0.0.1` HTTP echo server:
1. Seed `session.defaultSession.cookies` with a poison cookie (`__puus=stale_default_jar`).
2. Call `createDriverFetch({ persistSetCookies })` with `headers: { Cookie: '__puus=real_pan_cookie' }`.
3. Assert the server receives `__puus=real_pan_cookie` (NOT `stale_default_jar`).
4. Have the server respond with `Set-Cookie: __puus=rotated_value; Path=/; HttpOnly`, and assert `persistSetCookies` receives the rotated cookie while `defaultSession` still does NOT receive `rotated_value`.

- [ ] **Step 2: Run complete verification suite**

Run in `desktop/`:
```powershell
npm run typecheck; if ($LASTEXITCODE -eq 0) { npm test }; if ($LASTEXITCODE -eq 0) { npm run test:desktop }
```
Expected: All typechecks, all Vitest unit/integration tests, and Electron desktop acceptance tests exit 0.

- [ ] **Step 3: Build production bundle & portable Windows EXE**

Run in `desktop/`:
```powershell
npm run pack:win
```
Verify:
- Output portable EXE exists under `desktop/release/`.
- Compute SHA-256 checksum and verify clean launch.
- Live manual smoke test checklist for user:
  1. Open Quark Native mode -> click "重新授权" -> scan QR / log in -> verify window waits until `__puus` is minted and directory loads without `登录已过期`.
  2. Download a file from Quark Native mode -> verify `acquire_dl_token` succeeds and task starts with up to 48 threads (or 64 if set in Settings).
  3. On a non-SVIP / `sp=100` download -> verify expanded task card displays `源站单流限速 ~100 KB/s` hint cleanly with no URL secrets exposed.

- [ ] **Step 4: Commit verification updates**

```bash
git add desktop/tests/desktop/run.mjs
git commit -m "test(desktop): add offline Electron check for driver-fetch cookie isolation and Set-Cookie persistence"
```
