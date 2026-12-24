# LinkSwift Desktop 网盘直链加速开发计划（pan-light 风格）

> 日期：2026-12-22 · 分支 `dev` · 基线：`cc6155b` + 工作区既有未提交改动
>
> 目标：在不替换现有 `utilityProcess` 下载引擎的前提下，为 LinkSwift Desktop 加入 pan-light 风格的多网盘加速链路：**按网盘画像自动选择并发与请求头 → 获取/复用官方直链 → 多连接 Range 分段下载 → 百度自有文件直链过期后自动刷新并断点续传**。

## 1. 结果定义与边界

**交付结果**

1. 所有 `PanId`（百度、夸克、阿里云盘、123、迅雷、移动云盘、天翼云盘、UC、光鸭、蓝奏）都有显式的加速画像，不再只有下载器层的全局默认值。
2. 从网盘页（userscript 注入）或浏览器下载接管进入的任务，自动补齐该网盘直链所需的 `User-Agent` / `Referer` / `Accept-Language` / 客户端提示头（仅补缺失或空白项，不覆盖调用方显式非空值），并采用该网盘的目标并发上限（可被单任务 `threads` 或更高的全局默认值抬高，最高 64）。
3. 百度「我的网盘」普通文件任务在下载引擎报告 `expired` 后，由主进程自动调用官方 `filemetas` 接口刷新 dlink（单飞、指数退避、无下载进展时累计最多 3 次），并经带前置状态条件的 `updateUrlAndResume` 原子地保留 `.part` 分片继续下载；刷新期间注入桥不提前判失败，耗尽后再向页面报错。
4. 新增可扩展 `LinkRefreshProvider` 接口；后续为夸克/UC/阿里云盘等接入刷新只需要新增 provider，不改调度器与下载引擎。

**非目标（本轮不做）**

- 不内置或调用共享 SVIP 账号，不实现 pan-light 的远程 `link-md5` 代下通道。
- 不修改仓库根目录 `（改）网盘直链下载助手.user.js`，不改根 `package.json`；桌面端只通过注入桥读取已解析文件对象的 `fs_id`。
- 不承诺服务端按账号/风控限速时可无限提速。客户端加速来自直链 + 多连接并发 + 正确请求画像 + 失效自动续链；服务端若按账号总额限速，客户端无法在合规前提下突破。
- 不新增 OAuth 流程：百度 token 沿用 userscript 已有的 `baidu_access_token` GM 存储。
- 不提交、不 push；不覆盖工作区已有未提交改动。

## 2. 现有基础（复用，不重写）

| 既有能力 | 位置 | 本轮用法 |
|---|---|---|
| 多网盘元数据与 PanId | `desktop/src/shared/pans.ts` | 画像表覆盖全部 10 个 PanId |
| userscript 直链解析、`SL.base.download` 接管、进度订阅 | `desktop/src/main/pan/script-injector.ts`、`desktop/src/preload/pan-preload.ts` | 接管点读取 `SL.temp.files[0][index].fs_id` 传 `sourceRef`；可刷新任务在刷新期间保持 pending |
| 浏览器下载接管与网盘 UA | `desktop/src/main/pan/view-manager.ts` | 复用共享画像，去掉重复 UA/头常量 |
| GM 存储 token | `desktop/src/main/store/gm-store.ts` | 读取 `baidu_access_token`；9019 时仅当值仍等于本次所用 token 才条件删除并广播删除 |
| 下载管理/断点续传/过期状态 | `desktop/src/main/download/download-manager.ts`、`task-runner.ts` | `enqueue` 应用画像；`updateUrlAndResume` 增加可选前置状态条件，在任务锁内校验 |
| Range 多流、Keep-Alive、AIMD 自适应并发 | `desktop/src/main/download/{probe,task-runner,adaptive-concurrency}.ts` | 直接复用 64 线程能力；不修改核心调度算法 |
| utilityProcess 代理与真实 worker 挂载 | `desktop/src/main/download/{utility-engine-proxy,worker-entry}.ts` | 复用 MessageChannel 测试夹具做真实 proxy/worker 集成验收 |

## 3. 架构与数据流

```
网盘页 userscript ──SL.base.download──▶ script-injector 接管
                                           │ 提取 sourceRef{panId,fileId,scope(仅 baidu drive 可自动刷新)}
                                           ▼
                                   IPC gm:enqueue-download
                                           │ DownloadManager.enqueue 应用画像
                                           ▼
DownloadManager ──▶ utilityProcess TaskRunner（Range 多流 + 自适应并发 + .part）
                                           │ 403/410 连续失败 → status='expired'
                                           ▼ telemetry（主进程 onTelemetry）
LinkRefreshCoordinator ──单飞/退避/无进展累计≤3次──▶ BaiduLinkRefreshProvider
                                           │ 官方 filemetas（access_token + pan.baidu.com UA）
                                           ▼ { url, headers }
   engine.updateUrlAndResume({ id, url, headers, expectedStatus:'expired' })
                                           │ worker 任务锁内校验当前仍为 expired，保留分片
                                           ├─ 成功：重新入队；页面继续收到进度
                                           └─ exhausted：notifyLinkRefresh → 网盘页 Promise 才 reject
```

**核心接口（新增/调整）**

```ts
// desktop/src/shared/pan-acceleration.ts
export interface PanAccelerationPolicy {
  panId: PanId;
  threads: number;
  userAgent?: string;
  referer?: string;
  acceptLanguage?: string;
  extraHeaders?: Readonly<Record<string, string>>;
}
export function getPanAccelerationPolicy(panId: PanId | undefined): PanAccelerationPolicy | undefined;
export function getPanDownloadUserAgent(panId: PanId | undefined): string | undefined;
/** 填充缺失/空白策略头并返回新对象，大小写不敏感，已有非空值优先 */
export function applyPanHeaderDefaults(headers: Record<string, string>, panId: PanId | undefined): Record<string, string>;
export function applyPanAcceleration(input: EnqueueDownloadInput, fallbackDefaultThreads?: number): EnqueueDownloadInput;
export function sanitizeDownloadSourceRef(raw: unknown, expectedPanId?: PanId): DownloadSourceRef | undefined;
export function canAutoRefreshBaiduTask(task: Pick<DownloadTaskSnapshot, 'panId' | 'sourceRef'>): boolean;

// desktop/src/shared/types.ts
export interface DownloadSourceRef { panId: PanId; fileId: string; scope: 'drive' | 'share'; }
// EnqueueDownloadInput / DownloadTaskSnapshot 增加可选 sourceRef?: DownloadSourceRef
// UpdateTaskUrlInput 增加可选 expectedStatus?: DownloadStatus（仅本次调用前置条件，不持久化）

// desktop/src/main/pan/link-refresh.ts
export interface RefreshedLink { url: string; headers?: Record<string, string>; }
export interface LinkRefreshEvent {
  taskId: string; panId: PanId; attempt: number;
  outcome: 'attempt' | 'refreshed' | 'exhausted' | 'aborted';
  errorCode?: string;
}
export interface LinkRefreshProvider {
  readonly panId: PanId;
  canRefresh(task: DownloadTaskSnapshot): boolean;
  refresh(task: DownloadTaskSnapshot): Promise<RefreshedLink>;
}

// desktop/src/main/pan/baidu-link.ts
export class BaiduLinkResolver {
  resolve(input: { fileId: string; accessToken: string }): Promise<{ url: string }>;
}
export class BaiduLinkRefreshProvider implements LinkRefreshProvider { /* ... */ }
export function invalidateStaleBaiduToken(
  store: Pick<GMStore, 'get' | 'delete'>, expiredToken: string
): boolean;
```

## 4. 网盘加速画像表

| PanId | 目标并发基线 | 缺失/空白时补齐的请求头 | 说明 |
|---|---:|---|---|
| `baidu` | 32 | `User-Agent: pan.baidu.com` | 与 userscript 现网验证值一致；>50MB 直链必需 |
| `quark` | 32 | 共享 `QuarkPC/...` UA | 直链 + Cookie 由桥接层处理 |
| `aliyun` | 32 | `Referer: https://www.alipan.com/` | 对齐浏览器接管默认值 |
| `uc` | 32 | 共享 `uc-cloud-drive/...` UA；`Sec-Ch-Ua: "Not=A?Brand";v="99", "Chromium";v="100", "Google Chrome";v="100"` | 对齐 userscript `$uc.api.ua.main` + `$uc.api.ua.secCh` |
| `guangya` | 24 | Android Chrome UA | 对齐 userscript `$guangya.api.ua.downloadLink` |
| `pan123` | 24 | 无 | 仅提升并发基线 |
| `xunlei` | 24 | 无 | 仅提升并发基线 |
| `mcloud` | 24 | 无 | 仅提升并发基线 |
| `tcloud` | 24 | 无 | 仅提升并发基线 |
| `lanzou` | 16 | `Accept-Language: zh-CN,zh;q=0.9` | 对齐浏览器接管链路 |

规则：

- 策略字段按统一列表处理：`User-Agent`、`Referer`、`Accept-Language` 与 `extraHeaders` 全部条目；大小写不敏感查找，已有非空值保留，已有同名空/空白值用既有键名填上，不产生大小写重复键。返回新对象，不修改入参。
- 并发：`threads = 有限数值的 input.threads ?? min(64, max(defaultThreads, policy.threads))`，最终仍由 `normalizeThreads` clamp 到 1..64。显式单任务 `threads` 优先。
- 画像只决定目标上限；真正并发仍由 `AdaptiveConcurrencyController` 从 12 起步、遇 403/429 回退。
- 画像不写入 Cookie/Authorization；Cookie 沿用既有 `gm:enqueue-download` 合并逻辑。
- 浏览器接管 `buildBrowserDownloadHeaders`：先按 effectivePan 选策略 UA（无则 cleanUserAgent），页面 URL 为 http(s) 时先填 `Referer=pageUrl`，再调用 `applyPanHeaderDefaults` 补其余缺失策略头（含 UC `Sec-Ch-Ua`），最后合并显式 `cookieHeader`。

## 5. 分任务实施步骤

### Batch A — 多网盘加速画像与下载器集成

**Task A1：共享画像模块**

- 新建 `desktop/src/shared/pan-acceleration.ts`，导出上节接口。
- 新建 `desktop/tests/main/pan-acceleration.test.ts`：
  1. 10 个 `PanId` 全部有画像且线程为 1..64 整数；
  2. 百度补 `pan.baidu.com`；夸克/UC/光鸭 UA 与 userscript 配置逐字一致；UC 同时补 `Sec-Ch-Ua`；
  3. 阿里云补默认 Referer、蓝奏补 Accept-Language；
  4. 已有任意大小写非空 User-Agent/Referer/Accept-Language/sec-ch-ua/Cookie 不被覆盖；已有同名空白值用原键名补；不产生重复大小写键；
  5. 无 `panId` 原样返回；不修改入参对象与 headers；
  6. 线程优先级：显式 `input.threads` > `max(fallbackDefaultThreads, policy.threads)`；无 fallback 用画像值；上限 64。

**Task A2：下载器与浏览器接管接入**

- `download-manager.ts` 的 `enqueue`：组装 snapshot 前 `const accelerated = applyPanAcceleration(input, this.defaultThreads)`，`threads`/`headers` 取应用后的值；旧任务恢复不追溯改写。
- `view-manager.ts`：删除本地 `PAN_DOWNLOAD_UAS` 及硬编码 aliyun/lanzou 头分支，按上节规则调用共享 helper。
- 验证：`pan-acceleration.test.ts`、`view-manager-helpers.test.ts`（补 UC `Sec-Ch-Ua` 与显式页面 Referer 保留用例）、`download-manager.test.ts`。

**Batch A 验收**：定向 Vitest、`npm run typecheck` 通过；独立纯净子代理 review 通过；产出 Batch A 交接记录。

### Batch B — 百度直链原生刷新、断点续链与页面等待闭环

**Task B1：`sourceRef` 透传与原子条件更新**

- `desktop/src/shared/types.ts`：新增 `DownloadSourceRef`、`EnqueueDownloadInput/DownloadTaskSnapshot.sourceRef?`、`UpdateTaskUrlInput.expectedStatus?`。
- `pan-acceleration.ts`：实现 `sanitizeDownloadSourceRef`（已知 panId、与预期一致、fileId 为字符串或安全非负整数规范化为 1–24 位数字、scope 合法；非法丢弃）与 `canAutoRefreshBaiduTask`。
- `download-manager.ts`：
  - `enqueue` 写入规范化 `sourceRef`；`cloneTask` 与 `loadPersistedTasks` 恢复；旧 JSON 缺失兼容。
  - `updateUrlAndResume` 在 `withTaskLock` 内取到 task 后立即校验 `input.expectedStatus`，不匹配返回 `null`；若曾暂停 active runner/re-fetch，则改动任何字段前再次校验。条件不满足不修改队列/状态/分片、不持久化。
- `ipc.ts`：`gm:enqueue-download` 用 `sanitizeDownloadSourceRef(rawInput.sourceRef, panId)`；`download:enqueue` 用 `sanitizeDownloadSourceRef(rawInput.sourceRef)` 透传（仅当合法）。`download:update-url` 不透传 `expectedStatus`，保持手动更新语义。
- `script-injector.ts`：仅 `panId==='baidu'` 时从 `SL.temp.files[0][Number(extra.index)].fs_id` 读取字符串或安全整数；`scope = SL.temp.page === 'share' ? 'share' : 'drive'`（未知值按 drive）；任何读取异常/非法值静默不传；随 `bridge.enqueueDownload` 发送。
- 测试：sanitize 边界；VM 沙盒断言百度 drive 携带 sourceRef、share 为 share、非法 fs_id 不带；manager enqueue/reload 保留 sourceRef；manager `expectedStatus:'expired'` 不匹配（如 canceled/completed/queued）返回 null 且不复活任务，匹配时保留分片并重新入队。

**Task B2：百度官方链路 Resolver**

- 新建 `desktop/src/main/pan/baidu-link.ts`：
  - `BaiduLinkResolver` 构造注入 `fetchImpl(url, { method:'GET', headers })`（主进程传 Electron `net.fetch`，测试传 fake）。
  - `resolve({ fileId, accessToken })`：校验数字 fileId 与非空 token；请求 `https://pan.baidu.com/rest/2.0/xpan/multimedia?method=filemetas&dlink=1&fsids=[<fileId>]&access_token=<token>`，请求头 `User-Agent: pan.baidu.com`。
  - `errno===0` 且 `list[]` 找到匹配 `fs_id` 的 http(s) `dlink` → 若 URL 尚无 `access_token` 参数则补上，返回 URL。
  - 错误映射 `BaiduLinkError { code, retryable }`：`TOKEN_EXPIRED`(9019, 非重试)、`ACCOUNT_RESTRICTED`(9013)、`PAGE_EXPIRED`(112)、`FILE_NOT_FOUND`(-9/无匹配)、`TOKEN_MISSING`（非重试）；`UPSTREAM`/`NETWORK`（重试）。错误消息为中文短句，不含 URL、token、原始响应体；构造器 options 类型只声明所需 `fetch` 形状，避免 Node/DOM 类型摩擦。
- 测试 `desktop/tests/main/baidu-link.test.ts`（fake fetch）：请求 URL/UA/fsids/编码正确、补 token、保留已有 token、缺 list/无匹配/非法 dlink 报错、错误码/网络/非 2xx 映射与 retryable、所有错误文本不含 token。

**Task B3：`BaiduLinkRefreshProvider` 与条件清理 token**

- 同文件实现 provider：`panId='baidu'`；`canRefresh` 用 `canAutoRefreshBaiduTask`；分享任务不自动刷新。
- 构造注入 `getAccessToken(): string | undefined`、`onTokenExpired?: (expiredToken: string) => void`。
- `refresh(task)`：读取 token；空值抛 `TOKEN_MISSING`；成功返回 `{ url, headers: { 'User-Agent': 'pan.baidu.com' } }`；捕获 `BaiduLinkError.code==='TOKEN_EXPIRED'` 时调用一次 `onTokenExpired(accessToken)` 后重抛。
- 导出 `invalidateStaleBaiduToken(store, expiredToken)`：仅当 `store.get<string>('baidu_access_token') === expiredToken` 时 `delete` 并返回 true，否则 false。
- 测试：provider 无 token、成功、9019 回调收到本次 token、非 9019 不回调、分享任务 canRefresh=false；`invalidateStaleBaiduToken` 用 fake store 验证：同值删除返回 true；GM 已被用户更新为新 token 时不删除返回 false。

**Task B4：通用 `LinkRefreshCoordinator`（刷新预算 + 原子条件更新）**

- 新建 `desktop/src/main/pan/link-refresh.ts`：接口及 `LinkRefreshCoordinator(options)`；options 含 `engine: Pick<IDownloadEngine,'updateUrlAndResume'>`、`providers`、`maxAttempts=3`、`baseDelayMs=2000`、`maxDelayMs=10000`、`onEvent?`、可注入 timer 或直接依赖 fake timers。
- 每任务状态 `{ attempts, baselineBytes, inFlight, waiting, updating, exhausted, generation, controlEpoch, timer?, pendingExpiredTask? }`。`attempts` 统计无进展期间已发起的 resolver 调用（每次调用先递增再请求），**只有 `downloadedBytes` 真实增长才清零**（以及新任务/停止清理）。不再把“用户手动重试”当作预算重置：手动 retry/resume/pause 会通过 `task.controlEpoch` 取消旧自动化，但不会让失败任务获得额外自动刷新次数；只有真的下载到字节才重置。
- `controlEpoch` 是 worker 维护的单调计数（`DownloadTaskSnapshot.controlEpoch`，随任务快照回传，旧任务缺省为 0）。`retry`/`resume` 成功迁移状态时加一；`pause` 真正改变状态时加一；`updateUrlAndResume` 自身不加，因此协调器能区分“本次更新造成的 queued/probing”与“用户手动操作”。测试 fake engine 可在外部 retry 时返回更高 epoch。
- 全量 telemetry（`!activeOnly`）中已跟踪任务消失（例如用户从下载中心删除等待中的任务）→ 取消 timer、递增 generation、删除状态，并向页面发出终止事件 `{ outcome:'aborted', errorCode:'TASK_REMOVED', attempt }`，使注入桥 Promise 结算且 owner 被释放；随后该在途刷新结果因 generation/状态不存在而丢弃。
- 统一状态迁移（`inFlight` 只表示 provider/resolver 的 await；`updating` 只表示 engine.updateUrlAndResume 的 await；退避 timer 期间两者皆 false 且 `waiting=true`）：

```text
def recordProgress(task):                 # 只有真实字节进展才重置
    attempts = 0; exhausted = false; lastErrorCode = undefined
    baselineBytes = task.downloadedBytes

def invalidatePendingWork():              # 丢弃旧 timer/resolver/RPC 的回写资格
    cancelTimer(); waiting = false; inFlight = false
    updating = false; pendingExpiredTask = null; generation++

onTelemetry(task):
    if state is exhausted and task becomes absent in full telemetry:
        abortMissing()                    # 发 aborted/TASK_REMOVED（未发过终态时）
    if task.status in {completed, canceled, error}:
        disposeState(); delete state      # 普通终态由页面进度快照结算；error 不再单独发刷新终止事件
    elif task.controlEpoch > state.controlEpoch:
        state.controlEpoch = task.controlEpoch
        invalidatePendingWork()           # 外部暂停/继续/重试：旧 promise 即使稍后 settle 也因 generation 不符被丢弃
        if task.downloadedBytes > baselineBytes: recordProgress(task)
        if task.status == 'expired': continue expired flow（旧自动流程已失效，attempts 保留）
    elif task.status == 'expired':
        if state.updating:
            pendingExpiredTask = task     # RPC await 中提前再次 expired：不启动第二个刷新
            return
        if downloadedBytes > baselineBytes: recordProgress(task)
        # 继续 expired 启动/复核流程
    else:                                 # queued/probing/downloading/paused
        if state.updating:                # 本次更新造成的过渡：不取消当前 RPC、不启动 resolver、不重置预算
            state.lastTask = task         # 但保存最新已提交快照，供 RPC 回执丢失时对账
            pendingExpiredTask = null     # 更新后的 active 快照晚于早先缓存的 expired，旧 pending 已失效
            if downloadedBytes > baselineBytes: recordProgress(task)
        elif state.waiting or state.inFlight:
            invalidatePendingWork()       # 可能来自已提交但回执超时的更新；取消退避/丢弃 resolver 结果，但预算不变
            if downloadedBytes > baselineBytes: recordProgress(task)
        elif downloadedBytes > baselineBytes: recordProgress(task)
        else: pass                        # exhausted 后无进展的 queued/downloading 仍保持 exhausted
```

- `error` 归属普通终态：协调器清理状态/计时器并递增 generation，不再自动刷新，也不发 `exhausted/aborted`；页面已由 `handleSnapshot` 的 error 分支 reject。
- 启动/重试流程：
  - 入口若 `exhausted`、`inFlight`、`waiting` 或 `updating` 直接返回（`updating` 的 expired 已在上面另存 pending）；`attempts >= maxAttempts` 则置 exhausted 并 emit exhausted。退避等待时 `waiting=true`、`inFlight=false`，重复 telemetry 不重复启动。timer 到点先校验 generation、`waiting` 与 `lastTask.status === 'expired'`，再清 `timer=null`、`waiting=false`，走同一启动路径递增 attempts 并置 `inFlight=true`，调用 provider（调用次数严格 1→2→3，不重复递增）；若最新快照已不是 expired，则不得调用 provider 或 RPC。
  - 选择首个 `canRefresh(task)` 的 provider；没有则返回。`inFlight` 只在 `provider.refresh(task)` await 期间为真。
  - `attempts++`；记录本次 `generation` 与 `attempt`；`inFlight=true`；emit `attempt`；调用 `provider.refresh(task)`。provider resolve/reject 后先校验 `isCurrent(generation) && inFlight && attempts === attempt`，否则丢弃（手动暂停/重试/取消/删除/stop 后旧回调不得写回或清掉新流程标志）。成功先 `inFlight=false`；失败先 `inFlight=false` 再进入 `failAttempt`。
  - 成功：大小写不敏感合并 `task.headers` 与 `result.headers`（provider UA 覆盖旧 UA 且去重）；置 `updating=true`、清空旧 `pendingExpiredTask`；`await engine.updateUrlAndResume({ id, url, headers, expectedStatus:'expired' })`（该 RPC 自身不增加 controlEpoch）。返回后若 generation 已失效直接返回（不碰新流程）；有效则先 `updating=false`。
    - 返回非 null → emit `refreshed`；再取 `pendingExpiredTask` 清空；仅当它未被更新后的 active 快照清除（即 expired 确实晚于最后一次 active 观察）才交给同一 generation/预算的 expired 流程（若期间已有真实字节进展则先重置预算）。
    - 返回 null（worker 判定已取消/完成/不再 expired）→ 发 `aborted`（errorCode `UPDATE_REJECTED`）并清理，不重试也不发 exhausted。
    - 成功不重置 attempts；新链接无进展再次 expired 继续累计到 maxAttempts。
  - RPC reject（proxy 超时、worker 退出/崩溃等，结果不确定）：若 generation 已失效（外部操作或 stop 已作废本次）直接返回；否则 `updating=false`。读取并清空 `pendingExpiredTask`：若其存在（只可能是最后一次 active 快照之后到达的 expired；更早的 pending 已由 active 分支清除）则设为最新 `lastTask`，若 `downloadedBytes > baselineBytes` 先 `recordProgress`。**若最新 `lastTask.status !== 'expired'`（例如 RPC 挂起期间已收到 queued/probing/downloading/merging），视为 worker 已提交更新：直接返回，不调度退避、不调用 provider、不发 aborted/exhausted，预算保持；后续由 telemetry 驱动。** 只有最新观察状态仍为 expired（无 active 快照或随后明确再次 expired）才进入 `failAttempt`（默认 `UPSTREAM`、可重试）。不确定期间到达的 active telemetry 绝不清零预算；字节增长才由 `recordProgress` 重置。任何路径不得遗留 `inFlight` 或 `updating` 为真。
  - 可重试失败（`retryable !== false` 且 `attempts < maxAttempts`）：`inFlight=false`；按 `min(maxDelayMs, baseDelayMs * 2^(attempts-1))` 设置 timer，并置 `waiting=true`、`inFlight=false`；重复 telemetry 不重复启动；否则（不可重试或次数用尽）置 exhausted、`inFlight=false`、`waiting=false`，emit exhausted（仅 `taskId/panId/attempt/errorCode`），直到有真实字节进展或任务清理前不再自动刷新。
- `stop()`：清所有 timer、`stopped=true`、递增 generation、清空状态；在途完成后因 generation/stopped 不更新、不 emit。
- 测试 `desktop/tests/main/link-refresh.test.ts`（fake timers + fake engine 模拟 expectedStatus/controlEpoch）：成功刷新传 `expectedStatus:'expired'`、headers 合并/大小写覆盖；重复 telemetry 单飞；可重试失败按 2s/4s 退避，断言 `provider.refresh` 实际调用次数恰为 1→2→3 且重复 telemetry 不重复递增/调用；不可重试只调用一次并 exhausted；3 次耗尽后再来 telemetry 不再自动触发；刷新成功→queued/probing→立即再次 expired 无进展总调用仍 ≤3；仅实际 `downloadedBytes` 增长才重置预算（`error` 终态后清理）；等待退避时外部手动重试（controlEpoch+1）取消 timer 但**不**重置预算；RPC 返回 null 发 aborted/UPDATE_REJECTED 不重试；RPC 无 active 快照时 reject 一次后成功、持续 reject 最终 exhausted 仅一次终止事件；**RPC 挂起期间收到 queued 后 reject：推进 2s/10s 不再次调用 refresh、不 emit aborted/exhausted，attempt 事件序号保持 1→2 且预算保持 1 次；之后真正再次 expired 才进行第 2 次自动刷新并用 attempt=2**；**RPC 挂起期间先 expired 再 queued，随后 RPC resolve 或 reject：active 快照使旧 pendingExpiredTask 失效；两种结算均不再次 refresh、不 emit aborted/exhausted，resolve 仅 emit 一次 refreshed，reject 不发 refreshed；后续真正 expired 使用第 2 次预算**；**worker 已提交但 RPC reject 后 queued/downloading/expired 无进展总自动调用仍 ≤3 且预算不清零**；**provider 挂起期间 controlEpoch+1 的旧 resolve/reject 不改状态不发事件**；**RPC 挂起期间 controlEpoch+1 的旧 resolve(null/non-null)/reject 均不 emit refreshed/aborted/exhausted、不改任务 URL，新流程状态不受影响**；RPC await 中提前到达且之后没有 active 快照的 expired 只保存一个 pending，RPC 成功后消费；RPC reject 且 pending 有字节增长则按进展重置、无增长保留预算；`error` 快照清理状态且不发刷新事件；stop 后无后续调用/事件；事件永不含 URL/token。

**Task B5：注入桥等待刷新闭环**

- `link-refresh.ts` 定义/导出 `LinkRefreshEvent`（仅 taskId、panId、attempt、outcome、errorCode?）。
- `pan-preload.ts`：`PanRuntimeBridge` 增 `onLinkRefresh(taskId, cb): Unsubscribe`，监听 `gm:link-refresh-event` 并只回调匹配 taskId 的事件；类型从 main 作 type-only 导入。**防丢失缓冲**：模块加载时即注册 `ipcRenderer.on('gm:link-refresh-event')`，按 taskId 缓存早于订阅到达的事件（每任务最多 32 条、全局最多 256 条，超出丢最旧）；`onLinkRefresh(taskId)` 订阅时先同步重放该 taskId 已缓冲的事件（包含 `exhausted`/`aborted`）再监听后续；收到终态事件后不再保留该任务缓冲。这样即使事件在 `enqueueDownload` RPC 返回前已到达 renderer，也不会丢。
- `script-injector.ts` 包装：
  - 接管时先计算 `sourceRef`（B1）与 `autoRecoverable = __PAN_ID__==='baidu' && sourceRef?.scope==='drive'`。
  - 订阅刷新事件（`typeof bridge.onLinkRefresh === 'function'` 时）：`outcome==='exhausted'` 或 `outcome==='aborted'` → 若仍 pending，置 settled、退订进度/刷新事件、reject 通用中文错误（分别提示重新打开网盘页面 / 任务已取消或移除），不暴露内部错误细节。
  - `handleSnapshot`：`snap.status==='expired' && autoRecoverable` 时**不 reject、不取消进度订阅**，保持 Promise pending，可回报当前进度且 speed=0；其他终态按原逻辑。成功后后续 queued/downloading/completed 快照按原逻辑 resolve。取消/完成时清两个订阅；取消时原 abort 逻辑不变。
  - 非 eligible 任务保持原行为：expired 立即 reject。
- `ipc.ts`：`IpcBridgeHandle` 增 `notifyLinkRefresh(event)`：
  - `notifyLinkRefresh` 发给 `panTaskOwners.get(event.taskId)` 对应存活 webContents；若 owner 尚未登记（极快失败导致事件早于 `gm:enqueue-download` 登记），把事件放入 `pendingLinkRefreshEvents`（按 taskId，全局上限 128，终态仅保留最后一条），待该任务 enqueue 返回并登记 owner 时立即补发并移除；`exhausted`/`aborted` 发送后删除 owner 与待发缓冲。owner 已销毁则清理缓冲并删除 owner。
  - `broadcastTelemetry` 中原 `TERMINAL_DOWNLOAD_STATUSES` 清理逻辑改为：若 `canAutoRefreshBaiduTask(task)` 且 `task.status==='expired'` 则保留 owner（等待 exhausted/aborted 或后续进度），其余终态仍删除。确保 import `canAutoRefreshBaiduTask` 自 shared。
  - 注入桥 `exhausted` 与 `aborted` 均为页面 Promise 终止事件（通用中文失败提示）；`attempt`/`refreshed` 不改变 Promise 结算。
- 测试：
  - VM script-injector：eligible 百度 drive 在 expired 快照后 Promise 仍 pending；收到 `exhausted` 或 `aborted({errorCode:'TASK_REMOVED'})` 后 reject 且退订；expired 后收到 queued/downloading/completed（或 refreshed 后进度）能 resolve；非 eligible（share/非百度/无 sourceRef）expired 立即 reject；sourceRef 提取如 B1。
  - **事件早到不丢失**：提取可单测的 preload 缓冲模块（如 `desktop/src/preload/link-refresh-buffer.ts`，由 pan-preload 使用）测试：先 `accept(event)` 后 `subscribe(taskId, cb)` 会重放匹配事件且不串 taskId、终态后清理、容量上限生效；并确定性测试“enqueue RPC 尚未返回但 exhausted/aborted 已到”的路径（preload 缓冲或注入桥假 bridge 预触发事件）最终 Promise reject 而非永久 pending。
  - ipc owner 生命周期：将 `shouldReleasePanTaskOwner(task)`、pending event 缓冲与登记补发逻辑提取为可测模块（如 `desktop/src/main/pan/pan-task-events.ts`），测试：expired eligible 不释放；exhausted/aborted 通知后释放；无 owner 时缓存、登记 owner 后补发；等待任务从下载中心被删除触发 coordinator aborted 并释放 owner，页面 Promise 终止。

**Task B6：主进程装配**

- `index.ts` 新增可控依赖最小化：导入 `net`（electron）与 `{ BaiduLinkResolver, BaiduLinkRefreshProvider, invalidateStaleBaiduToken }`、`LinkRefreshCoordinator`。
- `ensureCoreServices` 在 engine 创建后：构造 resolver（`fetchImpl: (url, init) => net.fetch(url, init)`）、provider（`getAccessToken: () => gmStore?.get<string>('baidu_access_token')`；`onTokenExpired: (expiredToken) => { if (gmStore && invalidateStaleBaiduToken(gmStore, expiredToken)) viewManager?.broadcastGmChange({ key:'baidu_access_token', deleted:true }); }`）、coordinator（`engine: downloadManager`、`onEvent` → `ipcHandle?.notifyLinkRefresh(event)`，exhausted 时另发通用中文 toast）。模块级变量 `refreshCoordinator`。
- `onTelemetry` 中先处理 powerSaveBlocker，再 `refreshCoordinator?.handleTelemetry(payload)`，再 `ipcHandle?.broadcastTelemetry(payload)`（顺序保证页面先收到 expired 进度，随后可能收到 exhausted）。notify 时 ipcHandle 可能尚未创建，但任务运行后已创建。
- `before-quit` 的异步清理开头调用 `refreshCoordinator?.stop(); refreshCoordinator=null;`。
- 不修改 `IDownloadEngine` 方法集合与 worker RPC 协议名；仅 `UpdateTaskUrlInput` 携带可选条件字段。

**Task B7：真实 proxy/worker 集成验收**

- 新增 `desktop/tests/main/pan-acceleration.integration.test.ts`（或在 `utility-engine-proxy.test.ts` 追加 describe），复用 `createChannelMockWorker`/`MessageChannel + attachWorkerPort` 方式，让 `UtilityDownloadEngineProxy` 驱动真实 `DownloadManager/TaskRunner`，本地 HTTP 服务模拟：
  1. 首次 Range 下载部分成功后返回 403/410 进入 `expired` telemetry；协调器经 fake provider 得到新的本地 URL/headers；`updateUrlAndResume(expectedStatus:'expired')` 成功，第二次服务端从 Range 续传，最终文件 SHA-256 与原始数据一致，且 `.part` 被复用（不从头重下）。
  2. 取消竞态：expired telemetry 触发刷新后、RPC 前取消任务；条件更新返回 null，任务保持 canceled，无新活跃 runner。
  3. 连续再过期：新链接同样立即 403，无字节进展时刷新总次数 ≤3，最终 exhausted。
  4. token 更新竞态也接入真实 proxy/worker 集成：用可控 deferred fake fetch 让 provider 的 resolver 请求挂起并最终返回 9019；挂起期间将内存 token 存储更新为新值并记录广播调用；释放响应后断言新 token 未被删除、未广播删除、provider 调用了 onTokenExpired(旧 token)、任务最终 exhausted 且之后不再自动重试。另在 baidu-link 单测中覆盖同值删除/新值不删。
- 该测试必须实际走 `attachWorkerPort` + `UtilityDownloadEngineProxy`，不接受只用 fake engine 代替；若环境限制导致无法稳定运行，记录具体失败证据并保留 fake engine 单测，不声称已通过。

**Batch B 验收**：新增与既有 Vitest 全绿；`npm run typecheck`、`npm run build` 通过；独立纯净子代理 review 通过；产出交接文档（含证据、验证命令与剩余风险）。

## 6. 需要修改/新增的文件清单

| 文件 | 类型 |
|---|---|
| `desktop/src/shared/pan-acceleration.ts` | 新增（已初建，需补 `extraHeaders`/`applyPanHeaderDefaults`/`canAutoRefreshBaiduTask`） |
| `desktop/src/main/pan/baidu-link.ts` | 新增（resolver/provider/条件删 token） |
| `desktop/src/main/pan/link-refresh.ts` | 新增（接口/事件/协调器） |
| `desktop/src/shared/types.ts` | 修改（sourceRef、expectedStatus、controlEpoch 可选字段） |
| `desktop/src/main/download/download-manager.ts` | 修改（画像、sourceRef、条件更新、controlEpoch 递增） |
| `desktop/src/main/pan/view-manager.ts` | 修改（共享画像头） |
| `desktop/src/main/pan/script-injector.ts` | 修改（sourceRef、等待刷新/耗尽事件） |
| `desktop/src/preload/pan-preload.ts` | 修改（onLinkRefresh） |
| `desktop/src/main/ipc.ts` | 修改（sourceRef 透传、owner 生命周期、notifyLinkRefresh） |
| `desktop/src/main/index.ts` | 修改（装配 resolver/provider/协调器/条件删 token） |
| `desktop/tests/main/{pan-acceleration,baidu-link,link-refresh,pan-acceleration.integration}.test.ts` | 新增 |
| `desktop/tests/main/{script-injector,download-manager,view-manager-helpers}.test.ts` | 追加 |

## 7. 安全、兼容与回滚

- `sourceRef` 仅包含 panId/数字 fileId/scope，不含凭据，允许随任务持久化。
- **token 持久化事实**：百度 dlink 需要 `access_token`（userscript 现有逻辑同样把 token 拼到 dlink 后交给下载器）。刷新得到的新 URL 会经 `updateUrlAndResume` 存入任务并在 `downloads.json`、分片 `.meta` 中与既有 URL 同样落盘；本轮不新增 token 字段/文件/日志。token 仅作为 resolver 参数与请求 query，不进入 `sourceRef`、事件、toast、错误消息或下载日志；测试断言错误文本与事件不含 token。不要声称 token 只驻留内存。
- 9019 只条件删除“本次使用的旧 token”：GM 当前值已变化（用户重新授权）绝不删除；删除时向已打开网盘视图广播 `gm:changed { key:'baidu_access_token', deleted:true }`，让页面缓存同步失效。`onTokenExpired` 在 provider 捕获本次错误后同步调用一次。
- 自动刷新只在 `expired` 状态触发；无进展自动刷新总预算不超过 3 次，刷新成功但新链接立即失效同样消耗同一预算；只有真实字节进展或任务清理（完成/取消/删除）才重置预算。手动 retry/resume/pause 通过 `controlEpoch` 作废旧在途自动化，但不增加自动刷新次数（最新计划修订）。
- 续传更新在 worker 任务锁内按 `expectedStatus:'expired'` 原子校验；取消/删除/完成后的过期结果不会复活任务。条件字段不持久化，手动更新语义不变。
- 刷新期间页面 Promise 保持 pending，仅 exhausted 后 reject；取消/完成清理订阅；非 eligible 任务仍立即失败。
- `updateUrlAndResume` 保留已有分片与 `.part`，只替换 URL/headers；`.part` 的 Range 续传行为由真实 proxy/worker 集成测试验收。
- 旧的 `downloads.json` 没有 `sourceRef` 也能加载；旧任务不会自动刷新，线程/头保持原持久化值。
- 回滚：代码为增量模块；移除 `index.ts` 协调器装配关闭自动刷新，移除 `applyPanAcceleration` 调用回到原全局线程/headers；移除 `expectedStatus` 使用不影响旧调用方；无数据迁移。

## 8. 验证计划

1. Batch A 后：`npm run typecheck`；`npx vitest run tests/main/pan-acceleration.test.ts tests/main/view-manager-helpers.test.ts tests/main/download-manager.test.ts`。
2. Batch B 后：`npm test`（全量）；`npm run typecheck`；`npm run build`。
3. 独立纯净子代理 review：Plan 修订版一次；Batch A 一次；Batch B 一次；交接文档一次。每次 review 必须给出 findings（含 file:line 证据）与 pass/fail；fail 则修复后再审，直到 pass。
4. 手动冒烟（需用户自有登录态，本机自动化无法代替真实验收）：在百度网盘页面下载一个 >50MB 自有文件，确认任务 `panId='baidu'`、`threads>=32`、请求头 `User-Agent: pan.baidu.com`、进度正常；必要时用旧链接验证 expired→自动刷新→页面不提前报错→续传。记录到交接文档“未验证/需人工验收”项，不伪造结果。

## 9. 后续扩展（本轮只留接口，不实现）

- 夸克/UC/阿里云盘/123 provider：在各自网盘页面通过同一个注入桥暴露“重新解析该 sourceRef”的页面内能力，或补充受控主进程 resolver；实现 `LinkRefreshProvider` 后注册到协调器即可。
- 可选 `RelayLinkProvider`：仅面向用户自有合法会员/服务端加速中继，HTTPS + 用户授权 + 可关闭，默认关闭；绝不硬编码共享账号。
- 实测调优：根据各网盘真实 403/429 曲线调整画像线程基线与自适应参数。

## 10. 实现期评审补充（以最终代码为准）

- **解析超时覆盖完整响应**：`BaiduLinkResolver` 的单个 AbortController/timer 覆盖从请求发起到 `response.json()` 解析完成的整个操作；超时以可重试 `NETWORK` 拒绝并触发 abort，只在最外层 `finally` 清除 timer。即使底层响应体忽略 abort、永远不 settle，`Promise.race` 仍会让 provider 落定，协调器得以按预算退避或 `exhausted`，页面不会永久悬挂。测试覆盖响应头已返回但 `json()` 卡住的场景。
- **dlink 主机与协议约束**：只接受无 userinfo 的 HTTPS dlink，主机必须是 `baidu.com` / `baidupcs.com` 或其子域；其他主机、明文 HTTP、畸形 URL 一律以可重试 `INVALID_RESPONSE` 拒绝，且在追加或沿用 `access_token` 前完成校验。错误文案固定，不包含上游响应、URL 或 token。
- **终态通知永不因普通容量淘汰而丢失**：主进程 `PanTaskEventRouter` 的 `maxPending` 与 preload `LinkRefreshEventBuffer` 的 `maxTotal` 只约束 `attempt`/`refreshed` 这类可丢弃的进度噪声；早到的终态事件按任务各保留槽位，不参与普通 FIFO 淘汰，等待 `register`/`subscribe` 时优先补发。主进程终态由注册、取消、删除或清空回收；preload 终态在订阅重放后回收。小容量压力测试覆盖 `maxPending=1/2`、`maxTotal=1` 以及多个终态早到时仍必达。
- **生命周期回归**：`stop()` 后挂起的 provider、RPC、退避 timer 均不得再调用引擎或发出事件；事件序列化结果不得包含 URL、文件名或凭据；`forget` 留下有界 tombstone 阻止迟到事件复活 owner/pending，同时仍允许“终态先缓存、owner 后登记”的正常补发。
- **真实集成验证结果**：`UtilityDownloadEngineProxy + attachWorkerPort + DownloadManager/TaskRunner` 集成用例覆盖部分进度过期后经刷新复用 `.part` 并校验 SHA-256、取消后晚到刷新结果不复活、无进展连续过期最多 3 次且仅一次 `exhausted`、9019 在途时新 token 不被删除；这些是本地受控服务验收，不等同于真实登录态网盘端到端验收。
