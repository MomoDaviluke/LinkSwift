# LinkSwift Desktop 千兆级下载引擎实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 LinkSwift Desktop 内置下载引擎迁入独立 Electron `utilityProcess`（`UV_THREADPOOL_SIZE=16`），建立 `IDownloadEngine` 抽象边界，并引入多镜像/多 IP DNS 调度池、AIMD 自适应并发与 403/429 风控分级、大文件 `.part` 预分配、TLS 会话复用与千兆诊断观测，使其能够稳定承载满速千兆（≥ 125 MB/s ≈ 119.2 MiB/s）网盘直链与通用大文件直链下载。

**Architecture:**
主进程通过 `IDownloadEngine` 接口与下载引擎交互；生产环境由 `UtilityDownloadEngineProxy` 通过 Electron `utilityProcess.fork` + `MessagePort` RPC 驱动独立子进程 `worker-entry.ts`（内置 `DownloadManager`），并在子进程启动失败时安全回退至进程内 `DownloadManager`。子进程内每个 `TaskRunner` 组合 `EndpointPool`（多镜像 + `resolve4/6` 多 IP 健康表）与 `AdaptiveConcurrencyController`（AIMD 错峰爬坡、稳态锁定、429/503/并发 403 乘性减与冷却），配合 `probe.ts` 自定义 IP `lookup`（保留 TLS SNI）、`maxCachedSessions: 128`、`.part` 预分配与 128 MiB 写聚合缓冲，实现高吞吐、低碎片、抗风控且不阻塞主进程 UI 的千兆下载。

**Tech Stack:** TypeScript 5, Electron 34 (`utilityProcess`, `MessageChannelMain`), Node.js 20 (`node:http`, `node:https`, `node:dns`, `node:fs/promises`), React 18, Vitest, electron-vite.

**Design Spec:** `docs/superpowers/specs/2026-12-18-linkswift-gigabit-download-engine-design.md`

**Global Constraints:**
- 严禁修改仓库根目录 `package.json` 与 `（改）网盘直链下载助手.user.js`，所有代码变更严格限定在 `desktop/` 及 `docs/superpowers/` 目录内。
- 严禁破坏 `DesktopApi` / 现有 IPC 通道签名、`downloads.json`、`.meta.json` 持久化结构的向后兼容性；缺失新字段的旧配置文件/历史任务记录必须平滑加载。
- 严禁在 `download.jsonl` 中输出任何明文 IP、主机名、URL 或文件名（必须持续通过 `tests/desktop/run.mjs` 的脱敏正则断言）。
- 禁止执行 `git push` 或重置当前工作区已有的未提交变更；实现阶段每个任务独立验证，不混改无关文件。

**Review Focus:**
1. **DNS 多 IP 不可达或解析失败降级（Task 2 & Task 4）**：当 `dns.resolve4/6` 抛出错误、返回空数组，或返回不可达的 IPv6 地址导致连接超时/拒绝时，必须自动标记该 IP 冷却并回退到其它健康 IP 或系统默认 `dns.lookup`，且保持 HTTPS SNI (`servername`) 与原始 `Host` 正确。
2. **并发限流型 403 与真正链接失效 403/410 的边界（Task 3 & Task 5）**：已有 ≥ 1 条健康活跃流（近 3 秒有字节推进）时，新流/部分流返回 `403` 必须被分类为并发限流（降并发 + 退避重试 + `throttleCount++`），绝不误标 `expired`；若无健康活跃流且连续 3 次重试/探针仍 `403` 或任意 `410`，必须准确触发 `LINK_EXPIRED` 并标记 `expired`。
3. **`utilityProcess` 意外崩溃自愈与同步 `list()` 契约（Task 6 & Task 7）**：`utilityProcess` 崩溃时，未完成的 RPC 必须立刻 reject（不永久挂起），Proxy 按退避自动重启子进程并从 `downloads.json` 恢复任务为 `paused`；同时 `engine.list()` 维持同步返回本地快照缓存，确保 `ipc.ts:isAllowedLocalPath()` 零回归。
4. **`.part` 预分配异常边界（Task 5）**：当 `fh.truncate(totalBytes)` 遇到 `ENOSPC`（磁盘空间不足）时必须快速失败上报清晰错误而非静默继续；遇到文件系统不支持（`EOPNOTSUPP`/`EINVAL`/`EPERM`）时安全降级为按需写入，且仅对新建 `.part` 文件执行（续传已有 `.part` 不得截断覆盖）。
5. **日志脱敏不变量与性能门禁（Task 5 & Task 9）**：新增的 `targetThreads`、`endpoints`、`throttleCount`、`writeP95Ms` 字段必须为纯数字/有限值，不得附带 IP 或 URL；压测脚本须验证 1 Gbps 模拟直链下主进程事件循环无阻塞且吞吐达标。

---

## Task 1: 扩展共享类型与配置持久化（`mirrorUrls`、`adaptiveConcurrency` 与观测字段）

**Files:**
- Modify: `desktop/src/shared/types.ts`
- Modify: `desktop/src/main/store/config-store.ts`
- Test: `desktop/tests/main/config-store.test.ts`

**Interfaces:**
- **Consumes:** 现有 `AppConfig`、`AppConfigPatch`、`EnqueueDownloadInput`、`DownloadTaskSnapshot`、`UpdateTaskUrlInput`
- **Produces:**
  - `AppConfig.adaptiveConcurrency: boolean`（默认 `true`）
  - `EnqueueDownloadInput.mirrorUrls?: string[]`、`UpdateTaskUrlInput.mirrorUrls?: string[]`
  - `DownloadTaskSnapshot.mirrorUrls?: string[]`、`activeTargetThreads?: number`、`throttleCount?: number`、`endpointCount?: number`

- [ ] **Step 1: 为 `ConfigStore` 编写失败测试，覆盖 `adaptiveConcurrency` 默认值、更新持久化与非法值归一化**

在 `desktop/tests/main/config-store.test.ts` 追加测试用例：
```ts
it('defaults adaptiveConcurrency to true and persists boolean updates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ls-cfg-adaptive-'));
  try {
    const store = new ConfigStore(join(dir, 'config.json'), dir);
    expect(store.get().adaptiveConcurrency).toBe(true);

    const updated = store.update({ adaptiveConcurrency: false });
    expect(updated.adaptiveConcurrency).toBe(false);
    await store.flush();

    const reloaded = new ConfigStore(join(dir, 'config.json'), dir);
    expect(reloaded.get().adaptiveConcurrency).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('falls back adaptiveConcurrency to true when legacy config omits or corrupts it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ls-cfg-legacy-'));
  try {
    const cfgPath = join(dir, 'config.json');
    await writeFile(cfgPath, JSON.stringify({ defaultThreads: 16, adaptiveConcurrency: 'invalid' }), 'utf8');
    const store = new ConfigStore(cfgPath, dir);
    expect(store.get().adaptiveConcurrency).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: 运行单测确认新用例失败**

Run: `npx vitest run tests/main/config-store.test.ts`（在 `desktop/` 目录）
Expected: FAIL，提示 `adaptiveConcurrency` 属性不存在或为 `undefined`。

- [ ] **Step 3: 扩展 `desktop/src/shared/types.ts`**

在 `desktop/src/shared/types.ts` 中精确补充字段：
- `EnqueueDownloadInput` 与 `UpdateTaskUrlInput` 增加 `mirrorUrls?: string[];`
- `DownloadTaskSnapshot` 增加：
  ```ts
  mirrorUrls?: string[];
  activeTargetThreads?: number;
  throttleCount?: number;
  endpointCount?: number;
  ```
- `AppConfig` 增加 `adaptiveConcurrency: boolean;`
- `AppConfigPatch` 增加 `adaptiveConcurrency?: boolean;`

- [ ] **Step 4: 更新 `desktop/src/main/store/config-store.ts`**

- `createDefaultConfig` 中设置 `adaptiveConcurrency: true`。
- `normalizeConfig` 中增加：
  ```ts
  adaptiveConcurrency:
    typeof raw.adaptiveConcurrency === 'boolean'
      ? raw.adaptiveConcurrency
      : defaults.adaptiveConcurrency,
  ```
- `update()` 补丁合并时同样校验 `typeof patch.adaptiveConcurrency === 'boolean'`。

- [ ] **Step 5: 重新运行单测与类型检查**

Run: `npx vitest run tests/main/config-store.test.ts` 与 `npm run typecheck`（在 `desktop/` 目录）
Expected: PASS，全部用例通过且无 TS 报错。

---

## Task 2: 实现多镜像与多 IP DNS 调度池（`EndpointPool`）

**Files:**
- Create: `desktop/src/main/download/endpoint-pool.ts`
- Test: `desktop/tests/main/endpoint-pool.test.ts`

**Interfaces:**
- **Consumes:** `node:dns` (`promises.resolve4`, `promises.resolve6`)，支持依赖注入自定义 `DnsResolver` 便于单测完全离线确定性测试
- **Produces:**
  ```ts
  export interface EndpointCandidate {
    id: string;
    url: string;
    hostname: string;
    ip?: string;           // undefined 表示回退系统 dns.lookup
    family?: 4 | 6;
  }

  export interface EndpointPoolOptions {
    primaryUrl: string;
    mirrorUrls?: string[];
    dnsTtlMs?: number;     // 默认 60_000
    resolveDns?: (hostname: string) => Promise<Array<{ address: string; family: 4 | 6 }>>;
    now?: () => number;
  }

  export class EndpointPool {
    constructor(options: EndpointPoolOptions);
    refresh(): Promise<number>;
    addDynamicUrl(url: string): void;
    acquire(excludeIds?: ReadonlySet<string>): EndpointCandidate;
    release(id: string): void;
    reportThroughput(id: string, bytesPerSec: number): void;
    reportSuccess(id: string): void;
    reportThrottle(id: string, cooldownMs?: number): void;
    reportFailure(id: string, cooldownMs?: number): void;
    getEndpointCount(): number;
    getHealthyCount(): number;
  }
  ```

- [ ] **Step 1: 编写 `desktop/tests/main/endpoint-pool.test.ts` 覆盖核心选路与异常回退**

测试必须覆盖（对应 Review Focus #1）：
1. 多 IP 解析与均衡分配：同一 hostname 解析出 3 个 IPv4，连续 `acquire()` 优先分散到在途连接最少的 IP，而不是锁死第一个 IP。
2. 吞吐加权与冷却隔离：对某 IP 调用 `reportThrottle(id, 15_000)` 或 `reportFailure(id, 10_000)` 后，后续 `acquire()` 避开冷却节点，优先选择健康且 EWMA 吞吐更高的节点；冷却过期（推进 mock `now`）后自动恢复候选。
3. DNS 解析失败/空结果降级：`resolveDns` 抛 `ENOTFOUND` 或返回空数组时，仍返回 `ip: undefined` 的兜底候选，不抛错也不卡死。
4. IPv6 不可达自动降级：解析出 `[IPv6, IPv4]` 时，若 IPv6 报错进入冷却，下一次 `acquire()` 立刻切到 IPv4；且所有节点同时处于冷却时，选择最早结束冷却的节点兜底。
5. 动态镜像注册：`addDynamicUrl()` 去重加入新的重定向边缘 URL，并在下次 `acquire()` / `refresh()` 纳入池中，`getEndpointCount()` 返回当前发现的唯一节点数。
6. 60s TTL 缓存：TTL 内重复调用 `refresh()` 不重复触发 `resolveDns`，超期后重新解析。

- [ ] **Step 2: 运行测试确认失败（模块尚未创建）**

Run: `npx vitest run tests/main/endpoint-pool.test.ts`
Expected: FAIL（找不到 `endpoint-pool`）。

- [ ] **Step 3: 实现 `desktop/src/main/download/endpoint-pool.ts`**

核心实现要点：
- 默认 `resolveDns(hostname)`：若 `hostname` 本身是合法 IP 字面量（`net.isIP(hostname) !== 0`）直接返回该地址（跳过 DNS 查询）；否则并行调用 `dns.promises.resolve4` 与 `dns.promises.resolve6`（`Promise.allSettled`），合并去重（IPv4 排前、IPv6 排后），任一成功即生效，全失败返回 `[]`（使用 `ip: undefined` 兜底候选）。
- 节点打分策略（`acquire()`）：
  - 过滤 `excludeIds`（若过滤后为空则放宽）。
  - 区分健康节点（`cooldownUntil <= now`）与冷却节点；优先从健康节点选，全冷却时选 `cooldownUntil` 最早者。
  - 在健康节点中优先挑选 `inFlight` 最小者；相同 `inFlight` 时优先 `ewmaBps` 更高（未测速节点给予中性探索优先级，确保新节点获得探测机会）且错误次数更少的节点。
  - 选中后自增 `inFlight`，并在调用方流结束时通过 `release(id)` 归还（防负值下溢）。
- `addDynamicUrl(url)`：仅接收合法 `http:`/`https:` URL，限制单任务动态镜像池上限（如 16 个 URL）防内存膨胀。

- [ ] **Step 4: 运行测试验证通过**

Run: `npx vitest run tests/main/endpoint-pool.test.ts`
Expected: PASS。

---

## Task 3: 实现 AIMD 自适应并发控制器（`AdaptiveConcurrencyController`）

**Files:**
- Create: `desktop/src/main/download/adaptive-concurrency.ts`
- Test: `desktop/tests/main/adaptive-concurrency.test.ts`

**Interfaces:**
- **Consumes:** 任务配置的 `maxThreads`（1–64）、`enabled: boolean`、周期吞吐样本与错误信号
- **Produces:**
  ```ts
  export type ConcurrencyEvent =
    | { type: 'throttle'; retryAfterMs?: number }      // 429 / 503 / 并发型 403
    | { type: 'reset_storm' };                         // 短窗口多流 ECONNRESET/ETIMEDOUT

  export interface AdaptiveConcurrencyOptions {
    enabled: boolean;
    maxThreads: number;
    initialThreads?: number;       // 默认 enabled ? min(maxThreads, 12) : maxThreads
    stepUp?: number;               // 默认 4
    sampleIntervalMs?: number;     // 默认 2_000
    minGainRatio?: number;         // 默认 0.08
    holdGainRatio?: number;        // 默认 0.05
    backoffFactor?: number;        // 默认 0.6
    cooldownMs?: number;           // 默认 15_000
    now?: () => number;
  }

  export class AdaptiveConcurrencyController {
    constructor(options: AdaptiveConcurrencyOptions);
    getTargetThreads(): number;
    getThrottleCount(): number;
    getStaggerDelayMs(workerIndex: number): number;
    onSample(totalBytesPerSec: number, context: {
      activeWorkers: number;
      hasPendingWork: boolean;
      speedLimited: boolean;
    }): number;
    onSignal(event: ConcurrencyEvent): number;
    setMaxThreads(maxThreads: number): number;
  }
  ```

- [ ] **Step 1: 编写 `desktop/tests/main/adaptive-concurrency.test.ts`**

覆盖以下场景：
1. **关闭模式 (`enabled: false`)**：初始与运行期目标线程恒等于 `maxThreads`，不因 `onSample` / `onSignal` 改变。
2. **平滑起跑与错峰延迟**：`maxThreads = 64` 且 `enabled = true` 时，初始 `target = 12`；`getStaggerDelayMs(0..3) === 0`、`getStaggerDelayMs(4..7) === 25`、`getStaggerDelayMs(8..11) === 50`（批大小 4，间隔 25ms）。
3. **AIMD 加性增与稳态锁定**：每 2s 采样，若总速提升 ≥ 8%（或当前 `< 16` 且未触发风控），目标并发 `+4` 直至上限 `maxThreads`；当连续 2 个周期增益 `< 5%` 时进入 `hold` 稳态不再增加；限速状态 (`speedLimited: true`) 或无待下载/可偷段 (`hasPendingWork: false`) 时不升档。
4. **乘性减与 `Retry-After` 冷却**：触发 `throttle` 时，`target = max(2, floor(target * 0.6))`，`throttleCount` 自增 1，并在冷却期（默认 15s，或取 `max(15s, retryAfterMs)` 封顶 60s）内禁止升档；冷却结束后恢复试探升档。
5. **`reset_storm` 判定**：短时间内多流 reset 同样触发乘性减并记录冷却。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/main/adaptive-concurrency.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `desktop/src/main/download/adaptive-concurrency.ts`**

实现上述完整 AIMD 状态机（`ramp_up` / `steady` / `cooldown`），确保 `target` 始终处于 `[min(maxThreads, 2), maxThreads]`（当 `maxThreads === 1` 时保持 `1`），且所有时间判断均通过可注入的 `now()` 完成以保证测试零抖动。

- [ ] **Step 4: 运行测试验证通过**

Run: `npx vitest run tests/main/adaptive-concurrency.test.ts`
Expected: PASS。

---

## Task 4: 升级 HTTP/HTTPS 传输层（自定义 IP `lookup`、TLS 会话复用与 `Retry-After` 解析）

**Files:**
- Modify: `desktop/src/main/download/probe.ts`
- Create: `desktop/tests/main/probe.test.ts`

**Interfaces:**
- **Consumes:** `EndpointCandidate` 的 `ip` / `family`
- **Produces:**
  - `DownloadHttpError.retryAfterMs?: number`
  - `parseRetryAfterMs(headerValue?: string | string[], nowMs?: number): number | undefined`
  - `OpenHttpStreamOptions.resolvedIp?: string` 与 `OpenHttpStreamOptions.resolvedFamily?: 4 | 6`
  - `HttpsAgent` 显式配置 `maxCachedSessions: 128`

- [ ] **Step 1: 编写 `desktop/tests/main/probe.test.ts` 失败测试**

覆盖：
1. `parseRetryAfterMs` 解析秒数（如 `"10"` → `10000`）、HTTP-date（未来时间 → 差值毫秒，过期时间 → `0`）以及非法输入返回 `undefined`（并封顶 60_000ms 防异常头把任务永久锁死）。
2. `openHttpStream` 传入 `resolvedIp: '127.0.0.1', resolvedFamily: 4` 请求自定义 hostname（例如 `http://mock-cdn.local:<port>/file`）时，成功路由到本机测试 server，且 server 收到的 `Host` 请求头仍为 `mock-cdn.local:<port>`。
3. 302 重定向到不同主机名时，不再错误复用前一个主机的 `resolvedIp`（只对初始目标主机生效，重定向后恢复正常解析，防止跨主机连错 IP）。
4. `DownloadHttpError` 正确携带 `retryAfterMs`。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/main/probe.test.ts`
Expected: FAIL。

- [ ] **Step 3: 修改 `desktop/src/main/download/probe.ts`**

1. `HttpsAgent` 实例化参数新增 `maxCachedSessions: 128`。
2. 新增 `parseRetryAfterMs(headerValue?: string | string[], nowMs = Date.now()): number | undefined`。
3. `DownloadHttpError` 构造函数增加可选第四参数 `retryAfterMs?: number` 并暴露 `readonly retryAfterMs?: number`。
4. `OpenHttpStreamOptions` 增加 `resolvedIp?: string`、`resolvedFamily?: 4 | 6`。
5. 在 `singleHttpRequest` 中，当传入 `resolvedIp` 且 `targetUrl.hostname === pinnedHostname` 时，构造符合 Node `lookup` 回调签名的自定义函数（兼容 `{ all: true }` 与普通双参回调两种调用方式）：
   ```ts
   lookup: (_hostname, lookupOpts, cb) => {
     if (typeof lookupOpts === 'object' && lookupOpts?.all) {
       cb(null, [{ address: resolvedIp, family }]);
     } else {
       cb(null, resolvedIp, family);
     }
   }
   ```
   并对 HTTPS 请求显式确保 `servername: targetUrl.hostname` 与原始 `Host` 头不受影响。

- [ ] **Step 4: 运行测试与既有下载测试确认无回归**

Run: `npx vitest run tests/main/probe.test.ts tests/main/task-runner.test.ts`
Expected: PASS。

---

## Task 5: `TaskRunner` 与 `DownloadLog` 千兆核心集成（动态并发、403 分级、`.part` 预分配、写 P95 与隐私日志）

**Files:**
- Modify: `desktop/src/main/download/task-runner.ts`
- Modify: `desktop/src/main/download/download-log.ts`
- Modify: `desktop/tests/main/task-runner.test.ts`

**Interfaces:**
- **Consumes:** `EndpointPool`、`AdaptiveConcurrencyController`、`openHttpStream`（带 `resolvedIp`/`resolvedFamily`）、`parseRetryAfterMs`
- **Produces:**
  - `TaskRunnerOptions.adaptiveConcurrency?: boolean`
  - `TaskRunnerOptions.endpointPoolOptions?: Partial<EndpointPoolOptions>`（允许测试注入 mock DNS / 时钟）
  - `DownloadTaskSnapshot` 运行时填充 `activeTargetThreads`、`throttleCount`、`endpointCount`
  - `DownloadLog` `sample` 事件新增数值字段 `targetThreads`、`endpoints`、`throttleCount`、`writeP95Ms`（无任何 IP/URL/文件名）

- [ ] **Step 1: 在 `desktop/tests/main/task-runner.test.ts` 追加千兆关键场景失败测试**

追加 5 个针对性测试（覆盖 Review Focus #2, #4, #5）：
1. **并发限流型 403 不误判 `expired`**：本地 mock server 允许前 2 条并发连接正常以 Range 返回 206 数据，第 3+ 条并发连接返回 `403`；验证任务最终**成功完成**（`status === 'completed'`），SHA-256 完整一致，且 `throttleCount >= 1`、`activeTargetThreads` 发生下调。
2. **真实链接失效 403/410 准确标记 `expired`**：mock server 对所有 Range 请求均返回 `403`（无任何健康活跃流）或返回 `410`；验证任务准确进入 `expired` 状态并报错 `LINK_EXPIRED`。
3. **429 + `Retry-After` 触发降并发并平滑完成**：mock server 在连接数超阈值时返回 `429` + `Retry-After: 1`；验证任务自动降并发、记录 `throttleCount >= 1` 并最终完成。
4. **大文件 `.part` 预分配与续传保护**：新建 ≥ 4 MiB 文件下载启动后 `.part` 文件即预分配至 `totalBytes`；若暂停后以已有 `.part` 续传，原有已写入字节完整保留不被 `truncate` 清空；注入 `ENOSPC` 模拟失败时任务快速进入 `error` 状态（非静默忽略）。
5. **多镜像/多 IP 切换与日志脱敏**：主 URL 模拟限流/失败时自动切至 `mirrorUrls` 完成下载；`download.jsonl` 中包含 `targetThreads`、`endpoints`、`throttleCount`、`writeP95Ms` 数值，且**严禁出现 `127.0.0.1`、URL 或文件名**。

- [ ] **Step 2: 运行新增测试确认失败**

Run: `npx vitest run tests/main/task-runner.test.ts`
Expected: 新追加的 5 个用例 FAIL，原有测试 PASS。

- [ ] **Step 3: 升级 `desktop/src/main/download/download-log.ts`**

- `Details` 类型增加可选数值字段：`targetThreads?: number`、`endpoints?: number`、`throttleCount?: number`、`writeP95Ms?: number`。
- `DownloadLog.write()` 在输出字段时原样写入这 4 个有限数值（`Number.isFinite` 校验，绝不写入字符串或对象以杜绝隐私泄露）。
- `TransferLog` 增加可选回调或 setter 接收 `targetThreads`、`endpoints`、`throttleCount`、`writeP95Ms`，在 `sample()` 与 `annotate(snapshot)` 中同步更新 `snapshot.activeTargetThreads`、`snapshot.endpointCount`、`snapshot.throttleCount`。

- [ ] **Step 4: 升级 `desktop/src/main/download/task-runner.ts`**

按以下 6 个子改动精确实现，保持结构清晰：
1. **调优缓冲与写延迟采样**：
   - 将 `MAX_TASK_BUFFER_BYTES` 从 `64 MiB` 提升至 `128 * 1024 * 1024`，`MAX_SEGMENT_BUFFER_BYTES` 提升至 `8 * 1024 * 1024`（单流下限保持 `2 MiB`）。
   - 在 `flushBuffers` 每次 `fh.writev` 前后用 `performance.now()` 记录耗时，维护长度为 64 的环形缓冲，提供 `getWriteP95Ms()` 供采样上报。
2. **`.part` 大文件预分配（仅新建文件）**：
   - 在打开 `.part` 之前判断是否新建（非断点续传且 `partPath` 不存在，或现有 `.part` 大小为 0）。
   - 若新建且 `totalBytes >= 4 * 1024 * 1024`（4 MiB），调用 `await fh.truncate(totalBytes)`：
     - 捕获 `ENOSPC` / `EDQUOT` 时立刻清理空 `.part` 并抛出清晰错误（"磁盘空间不足，无法预分配目标文件"）；
     - 捕获 `EOPNOTSUPP` / `EINVAL` / `EPERM` 等文件系统不支持错误时记录降级继续正常写入。
3. **接入 `EndpointPool`**：
   - `TaskRunner` 初始化 `EndpointPool({ primaryUrl: task.url, mirrorUrls: task.mirrorUrls, ... })`，探测完成后异步 `refresh()` 并把 `probe.finalUrl`（若与主 URL 不同）注册进 `addDynamicUrl`。
   - 每个分片请求通过 `endpointPool.acquire(failedEndpointIds)` 获取节点，调用 `openHttpStream(candidate.url, headers, { resolvedIp: candidate.ip, resolvedFamily: candidate.family, ... })`。
   - 遇到 302 跳转到新边缘 URL 时调用 `endpointPool.addDynamicUrl(stream.finalUrl)`；流结束 `finally` 中调用 `endpointPool.release(candidate.id)`，并回报吞吐 `reportThroughput` / `reportThrottle` / `reportFailure`。
4. **接入 `AdaptiveConcurrencyController` 与动态 worker 池**：
   - 维护 `activeWorkerPromises: Set<Promise<void>>` 与 `ensureWorkers()`：
     - 启动时按 `controller.getTargetThreads()` 错峰拉起初始 worker（`getStaggerDelayMs(i)`）。
     - 每 2 秒定时调用 `controller.onSample(currentSpeedBps, { activeWorkers, hasPendingWork, speedLimited })`；当 `target` 增长时调用 `ensureWorkers()` 拉起额外 worker（错峰）；当 `target` 下降且活跃 worker 多于目标时，自然让完成当前段/遇错退出的 worker 不再领取新段，实现零浪费缩容。
5. **403 / 429 / 503 风控分级**：
   - 跟踪每条活跃流最近一次收到字节的时间戳 `lastByteAt`；定义 `hasHealthyActiveStream(now)`: 存在至少 1 条其他活跃流在近 3000ms 内有字节推进（且排除当前出错流自身）。
   - 在分片下载收到 HTTP `403` 时：
     - 若 `hasHealthyActiveStream(Date.now())` 为 `true`：归类为**并发限流型 403**，不抛 `LINK_EXPIRED`；调用 `controller.onSignal({ type: 'throttle', retryAfterMs })` 与 `endpointPool.reportThrottle(candidate.id)`，释放该段并按退避重试（可换节点）。
     - 若为 `false`：累计无活跃流连续 `403` 次数，达到 3 次（或收到 `410`）才抛出 `DownloadHttpError(..., 'LINK_EXPIRED')` 标记 `expired`。
   - 收到 `429` / `503` 时解析 `Retry-After`，调用 `controller.onSignal({ type: 'throttle', retryAfterMs })` 与 `endpointPool.reportThrottle`，使用 `retryAfterMs` 指导退避。
   - 维护短窗口（5s）连接重置计数，≥ 3 次并发 `ECONNRESET`/`ETIMEDOUT` 时触发 `controller.onSignal({ type: 'reset_storm' })`。
6. **快照与遥测输出**：
   - `buildSnapshot()` 同步填报 `activeTargetThreads: controller.getTargetThreads()`、`throttleCount: controller.getThrottleCount()`、`endpointCount: endpointPool.getEndpointCount()`。

- [ ] **Step 5: 运行全部 `task-runner` 与 `download-manager` 单测**

Run: `npx vitest run tests/main/task-runner.test.ts tests/main/download-manager.test.ts tests/main/chunk-scheduler.test.ts`
Expected: PASS。

---

## Task 6: 定义 `IDownloadEngine`、实现 `worker-entry.ts` 与 `UtilityDownloadEngineProxy`

**Files:**
- Create: `desktop/src/main/download/engine-interface.ts`
- Modify: `desktop/src/main/download/download-manager.ts`
- Create: `desktop/src/main/download/worker-entry.ts`
- Create: `desktop/src/main/download/utility-engine-proxy.ts`
- Create: `desktop/tests/main/utility-engine-proxy.test.ts`

**Interfaces:**
- **Consumes:** `DownloadManager`、`electron.utilityProcess`、`electron.MessageChannelMain`（通过可注入工厂参数便于 Vitest 使用 Node `MessageChannel` / mock 子进程做 100% 确定性测试）
- **Produces:**
  ```ts
  export interface IDownloadEngine {
    enqueue(
      input: EnqueueDownloadInput,
      source?: 'direct' | 'script' | 'browser',
      operation?: string
    ): Promise<DownloadTaskSnapshot>;
    pause(id: string): Promise<boolean>;
    resume(id: string): Promise<boolean>;
    retry(id: string): Promise<boolean>;
    updateUrlAndResume(input: UpdateTaskUrlInput): Promise<DownloadTaskSnapshot | null>;
    cancel(id: string): Promise<boolean>;
    remove(id: string, deleteFile?: boolean): Promise<boolean>;
    list(): DownloadTaskSnapshot[];
    clearCompleted(): Promise<number>;
    updateSettings(settings: DownloadManagerSettingsPatch): void;
    pauseAll(): Promise<void>;
    shutdown(): Promise<void>;
  }
  ```
  以及 `WorkerRpcRequest` / `WorkerRpcResponse` / `WorkerEventMessage` 协议类型。

- [ ] **Step 1: 编写 `desktop/tests/main/utility-engine-proxy.test.ts` 失败测试**

使用内存 `MessageChannel` + mock `UtilityProcessLike` 覆盖（对应 Review Focus #3）：
1. **RPC 完整往返与本地快照缓存同步**：通过 `UtilityDownloadEngineProxy` 发起 `enqueue`、`pause`、`resume`、`remove`、`updateSettings`、`clearCompleted`，验证 RPC 透传到对端 `DownloadManager`，且 `proxy.list()` 同步返回与远端一致的最新任务快照（包括收到 `telemetry` 广播后的自动更新）。
2. **启动初始化握手**：worker 启动完成发送 `ready` + 初始任务列表，proxy `list()` 立即具备持久化恢复后的历史任务；在 `ready` 之前到达的 `enqueue()` / `updateSettings()` 排队等待就绪后再执行，不丢消息。
3. **子进程意外崩溃自愈**：模拟 worker 触发 `exit(code=1)`：
   - 正在等待的 in-flight RPC 立刻 reject（错误包含 `worker exited`），不永久挂起；
   - Proxy 按退避策略自动重新 fork 新 worker，恢复就绪后后续 RPC 恢复正常；
   - `shutdown()` 触发的正常退出不会重启 worker。
4. **fork 失败安全降级**：当 `forkProcess` 抛出异常（如受限环境无法创建 `utilityProcess`）时，Proxy 记录告警并自动无缝回退到进程内 `DownloadManager`，`enqueue`/`list`/`shutdown` 照常工作。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/main/utility-engine-proxy.test.ts`
Expected: FAIL。

- [ ] **Step 3: 创建 `desktop/src/main/download/engine-interface.ts` 并适配 `DownloadManager`**

- 在 `engine-interface.ts` 定义 `IDownloadEngine`、`DownloadEngineInitConfig`（不含不可序列化回调的纯 JSON 配置）及 RPC 协议类型（`init`、`rpc-req`、`rpc-res`、`telemetry`、`ready`、`settings`）。
- 在 `desktop/src/main/download/download-manager.ts`：
  - `DownloadManagerOptions` 与 `DownloadManagerSettingsPatch` 增加 `adaptiveConcurrency?: boolean`。
  - `DownloadManager implements IDownloadEngine`。
  - `enqueue` / `updateUrlAndResume` / `normalizeTask` 透传并持久化合法 `mirrorUrls?: string[]`（仅保留有效 `http/https` URL，去重）。
  - 创建 `TaskRunner` 时传入 `adaptiveConcurrency: this.adaptiveConcurrency`。

- [ ] **Step 4: 实现 `desktop/src/main/download/worker-entry.ts`（独立子进程入口）**

要点：
- 通过 `process.parentPort` 接收主进程发送的 `init` 消息（携带 `DownloadEngineInitConfig` 与可选 transferred `MessagePortMain` 或直接使用 `process.parentPort`）。
- 实例化 `DownloadManager`，将 `onTelemetry` 回调直接 `postMessage({ type: 'telemetry', payload })` 推回主进程；收到 `init` 后立刻推送 `{ type: 'ready', tasks: manager.list() }`。
- 分发所有 `rpc-req` 方法调用（`enqueue`, `pause`, `resume`, `retry`, `updateUrlAndResume`, `cancel`, `remove`, `list`, `clearCompleted`, `pauseAll`, `shutdown`），统一捕获异常序列化为 `{ type: 'rpc-res', id, ok: false, error }`；对 `settings` 单向通知调用 `manager.updateSettings(patch)`。
- 导出可独立测试的 `attachWorkerPort(port, createManager)` 函数，避免在 Vitest 环境中直接依赖 Electron `process.parentPort`。

- [ ] **Step 5: 实现 `desktop/src/main/download/utility-engine-proxy.ts`**

要点：
- 默认使用 Electron `utilityProcess.fork(workerPath, [], { serviceName: 'LinkSwift Download Engine', env: { ...process.env, UV_THREADPOOL_SIZE: '16' } })`。
- 支持注入 `forkWorker` 与 `createFallbackManager`（默认实例化 `DownloadManager`）便于测试与降级。
- 维护 `cachedTasks: Map<string, DownloadTaskSnapshot>`：
  - `ready` 消息全量刷新缓存；
  - `telemetry` 消息全量刷新缓存并转发给 `options.onTelemetry(payload)`；
  - `enqueue` / `updateUrlAndResume` / `remove` / `clearCompleted` RPC 成功后立即同步更新缓存，保证紧跟其后的同步 `list()` 实时准确。
- `updateSettings(patch)`：立即合并到本地最新配置（供重启 worker 时带入），并在 worker 就绪后发送 `settings` 消息。
- 崩溃重启策略：记录 60s 内连续崩溃次数（最多自动重启 3 次，退避 300ms / 1000ms / 2500ms）；若超过上限则降级为进程内 `DownloadManager` 兜底，保证不进入死循环也不让下载功能瘫痪。

- [ ] **Step 6: 运行测试验证通过**

Run: `npx vitest run tests/main/utility-engine-proxy.test.ts tests/main/download-manager.test.ts`
Expected: PASS。

---

## Task 7: 主进程接线、双构建配置更新与端到端 `utilityProcess` 验收

**Files:**
- Modify: `desktop/src/main/index.ts`
- Modify: `desktop/src/main/ipc.ts`
- Modify: `desktop/src/main/pan/view-manager.ts`
- Modify: `desktop/electron.vite.config.ts`
- Modify: `desktop/tests/desktop/electron.vite.config.ts`
- Modify: `desktop/tests/desktop/session.ts`

**Interfaces:**
- **Consumes:** `IDownloadEngine`、`UtilityDownloadEngineProxy`
- **Produces:**
  - 生产与测试构建产物同时输出 `out/main/index.js` 与 `out/main/download-worker.js`
  - `ipc.ts` 的 `config:update` 同步向引擎传递 `adaptiveConcurrency`
  - `download:enqueue` 与 `download:update-url` 校验并透传可选 `mirrorUrls`（数组内逐项校验 `isHttpUrl`，上限 16 条）

- [ ] **Step 1: 更新 `desktop/electron.vite.config.ts` 与 `desktop/tests/desktop/electron.vite.config.ts`**

在两份配置的 `main.build.rollupOptions.input` 中增加 `download-worker` 入口：
```ts
input: {
  index: resolve(__dirname, 'src/main/index.ts'),
  'download-worker': resolve(__dirname, 'src/main/download/worker-entry.ts')
}
```
（`tests/desktop/electron.vite.config.ts` 中为 `index: resolve(root, 'tests/desktop/session.ts')` 与 `'download-worker': resolve(root, 'src/main/download/worker-entry.ts')`）。

- [ ] **Step 2: 将 `ipc.ts`、`view-manager.ts` 与 `index.ts` 切换至 `IDownloadEngine`**

1. `desktop/src/main/pan/view-manager.ts`：把 `DownloadManager` 类型引用替换为 `IDownloadEngine`。
2. `desktop/src/main/ipc.ts`：
   - `RegisterIpcDeps.downloadManager` 类型改为 `IDownloadEngine`。
   - `config:update` 中 `downloadManager.updateSettings(...)` 增加 `adaptiveConcurrency: updated.adaptiveConcurrency`。
   - `download:enqueue` 与 `download:update-url` 中若存在 `rawInput.mirrorUrls`，校验为字符串数组且每项满足 `isHttpUrl`，过滤后透传（最多 16 个）。
3. `desktop/src/main/index.ts`：
   - `downloadManager` 变量类型改为 `IDownloadEngine | null`。
   - `ensureCoreServices()` 中实例化 `UtilityDownloadEngineProxy({ workerPath: join(__dirname, 'download-worker.js'), stateFilePath: ..., logDir: ..., defaultDownloadDir: ..., defaultThreads: ..., maxConcurrentTasks: ..., speedLimitBps: ..., adaptiveConcurrency: initialConfig.adaptiveConcurrency, onTelemetry: ... })`。

- [ ] **Step 3: 更新 `desktop/tests/desktop/session.ts` 使用真实 `UtilityDownloadEngineProxy`**

在 `tests/desktop/session.ts` 中改用 `UtilityDownloadEngineProxy`（指向 `join(__dirname, 'download-worker.js')`），使 `npm run test:desktop` 离线桌面验收真实走通 Electron `utilityProcess` 启动、下载、暂停恢复、`download.jsonl` 脱敏校验与优雅 `shutdown()`。

- [ ] **Step 4: 运行构建、类型检查与桌面端到端验收**

Run（在 `desktop/` 目录）：
1. `npm run typecheck`
2. `npm run build`（验证 `out/main/download-worker.js` 已生成）
3. `npm run test:desktop`

Expected: 全部 PASS，`out/main/download-worker.js` 存在，且 `tests/desktop/run.mjs` 脱敏正则与离线下载验收全部通过。

---

## Task 8: 渲染层设置项与千兆诊断信息展示

**Files:**
- Modify: `desktop/src/renderer/components/SettingsView.tsx`
- Modify: `desktop/src/renderer/components/DownloadCenter.tsx`
- Modify: `desktop/src/renderer/utils/downloadFeedback.ts`（如需抽离格式化辅助函数）或新增纯函数辅助并测试
- Modify: `desktop/tests/renderer/downloadFeedback.test.ts`
- Modify: `desktop/tests/desktop/session.ts`（在真实 Electron 窗口中校验设置页“智能自适应并发”开关及展开详情诊断文本渲染）

**Interfaces:**
- **Consumes:** `AppConfig.adaptiveConcurrency`、`DownloadTaskSnapshot.activeTargetThreads` / `endpointCount` / `throttleCount`
- **Produces:** 设置页“智能自适应并发（千兆优化）”开关 + 下载中心展开详情的实时并发水位/节点数/风控降档诊断项（通过 `react-dom/server` `renderToStaticMarkup` 或纯格式化函数测试，兼容 `vitest.config.ts` 的 `environment: 'node'` 与 `include: ['tests/**/*.test.ts']`）

- [ ] **Step 1: 在 `desktop/tests/renderer/downloadFeedback.test.ts` 补充渲染/格式化测试**

（说明：`desktop/vitest.config.ts` 当前使用 `environment: 'node'` 且仅匹配 `tests/**/*.test.ts`，未安装 jsdom/testing-library，因此通过纯辅助函数 + `renderToStaticMarkup` 做零依赖单元测试，交互切换则在 `tests/desktop/session.ts` 的真实 Electron 渲染进程中断言。）

测试断言：
1. 诊断格式化辅助函数在提供 `activeTargetThreads` / `endpointCount` / `throttleCount` 时返回精确显示文案，在缺失字段（历史快照）时回退为 `task.threads` / `'—'` / `0`，不抛错。
2. `renderToStaticMarkup` 渲染 `SettingsView` 包含“智能自适应并发（千兆优化）”标签与对应勾选状态。

- [ ] **Step 2: 运行渲染层测试确认失败**

Run: `npx vitest run tests/renderer/downloadFeedback.test.ts`
Expected: 新用例 FAIL。

- [ ] **Step 3: 更新 `SettingsView.tsx`、`DownloadCenter.tsx` 与 `tests/desktop/session.ts`**

1. `SettingsView.tsx`：紧接“默认多线程数”滑块下方新增一行 `.setting-row`（复用现有 `.switch` / toggle 样式，不破坏现有布局）：
   - 标题：`智能自适应并发（千兆优化）`
   - 说明：`根据实时带宽与源站限流信号自动调节并发连接数（上限不超过上方线程设置），避免高并发触发 CDN 限流`
   - 控件：绑定 `config.adaptiveConcurrency`，切换触发 `onUpdateConfig({ adaptiveConcurrency: next }, true)`。
2. `DownloadCenter.tsx`：在展开详情 `.diagnostics` 区域（约 L639–L646）补充 3 个精简标签：
   - `目标并发　{task.activeTargetThreads ?? task.threads}`
   - `边缘节点　{task.endpointCount ?? '—'}`
   - `风控降档　{task.throttleCount ?? 0}`
3. `tests/desktop/session.ts`：校验渲染进程中设置页开关与下载详情诊断项正常显示且无布局溢出。

- [ ] **Step 4: 运行渲染层测试、类型检查与桌面验收**

Run: `npx vitest run tests/renderer/downloadFeedback.test.ts`、`npm run typecheck` 与 `npm run test:desktop`
Expected: PASS。

---

## Task 9: 千兆多场景本地压测脚本与全量回归验证

**Files:**
- Create: `desktop/scripts/bench-gigabit.mjs`

**Interfaces:**
- **Consumes:** 通过 Vitest/Vite 内置 `esbuild`（或 `npx vite-node` / 编译后的 `out/main/download-worker.js`）加载下载引擎，确保可直接通过 `node scripts/bench-gigabit.mjs` 复跑而无需额外全局依赖
- **Produces:** 输出结构化吞吐、写延迟 P95、风控恢复率与事件循环 P99 延迟报告

- [ ] **Step 1: 编写 `desktop/scripts/bench-gigabit.mjs`**

实现 3 组可重复本地压测场景（全部绑定 `127.0.0.1` 临时端口，完成后自动清理临时目录；使用 `vite` 自带的 `esbuild` 将 `src/main/download/` 内存打包或通过 `npm run build` 产出的 `out/main/` 运行，不新增任何 `package.json` 依赖）：
1. **Scenario A — 千兆裸速压测（512 MiB 本地直链）**：单 server 无限速，64 线程 + AIMD，报告吞吐（MiB/s & Mbps）、`.part` 预分配耗时、磁盘 `writev` P95 耗时、SHA-256 校验结果。
2. **Scenario B — 单连接限速 + 多镜像节点聚合（模拟限速网盘/多边缘 CDN）**：启动 3 个本地镜像 server，每连接限速 8 MiB/s，验证 `EndpointPool` + AIMD 自动把总速拉升至接近千兆（≥ 120 MiB/s）。
3. **Scenario C — 高并发 429 / 并发型 403 风控注入**：连接数超过 16 时对新增连接返回 `429` 或 `403`，验证引擎自动降并发至安全窗口、不误标 `expired` 并 100% 完成下载。
4. 同时在执行期间用 `monitorEventLoopDelay`（`node:perf_hooks`）记录主进程侧事件循环 P99 延迟（通过独立 `utilityProcess` 或子进程运行引擎时主进程滞后应 < 15ms）。

- [ ] **Step 2: 运行压测脚本并记录实测数据**

Run: `npm run build` 后执行 `node scripts/bench-gigabit.mjs`（在 `desktop/` 目录）
Expected: 全部 3 个场景 PASS，Scenario A 吞吐 ≥ 300 MiB/s，Scenario B 聚合吞吐突破单连接限速且逼近千兆，Scenario C 零误判 `expired` 且完整性校验通过。

- [ ] **Step 3: 运行完整回归验收套件**

Run（在 `desktop/` 目录依次执行）：
1. `npm run typecheck`
2. `npm test`
3. `npm run test:desktop`
4. `npm run build`
5. 仓库根目录 `git diff --check` 与 `git status --short`（确认未触碰根目录 `package.json` 和 `（改）网盘直链下载助手.user.js`）

Expected: 全部命令 exit 0，测试全绿，无空白符告警，工作区隔离完全合规。
