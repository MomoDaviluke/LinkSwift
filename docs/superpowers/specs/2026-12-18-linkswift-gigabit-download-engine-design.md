# LinkSwift Desktop 千兆级下载引擎架构设计规格

> 日期：2026-12-18 · 基线：`dev`（`8a5d373` + 当前未提交的 UI 与第一轮引擎吞吐优化）

## 1. 目标与成功标准

将 LinkSwift Desktop 内置下载引擎升级为**可稳定承载满速千兆（≥ 125 MB/s ≈ 119.2 MiB/s）**的独立下载子系统，同时覆盖两类核心场景：
1. **网盘直链（百度 / 夸克 / 阿里等）**：突破单连接限速、避免高并发触发 CDN 429/403 误判任务过期、支持多节点/多镜像并发。
2. **通用大文件 HTTP/HTTPS 直链（镜像站 / CDN / 对象存储）**：突破单 IP 限速、libuv 线程池争抢、NTFS 随机写碎片及 Electron 主进程事件循环耦合。

### 硬性指标
- **本地/受控吞吐**：独立 `utilityProcess` 进程运行内置引擎，1 Gbps 模拟直链 & 64 线程高并发下 CPU 隔离不影响主进程 UI 响应；单任务无瓶颈上限 ≥ 300 MiB/s（为 1 Gbps 留足 ≥ 2.5× 余量，支持未来 2.5 Gbps）。
- **风控韧性**：高并发下遭遇 `429` / `503` / 并发型 `403`（已有活跃健康流时部分新流返回 403）自动降并发并退避，**不得误标 `expired` 导致任务中断**；全流 403/410 或无活跃健康流连续 403/410 仍准确判定 `expired`。
- **可维护性与零额外依赖**：保持纯 TypeScript + Node 20 / Electron 34 原生 API，不引入 Go/Rust 二进制、不新增原生 C++ 插件依赖；抽离 `IDownloadEngine` 抽象边界，为未来按需热插拔外部/原生内核保留扩展点。
- **兼容性与回归约束**：
  - 严守工作区隔离：不修改仓库根目录 `package.json` 与 `（改）网盘直链下载助手.user.js`。
  - 保留全部现有 `DesktopApi` / IPC 通道、`downloads.json`、`.meta.json` 持久化格式向后兼容。
  - `npm run typecheck`、`npm test`、`npm run test:desktop`、`npm run build` 全部通过。

---

## 2. 总体架构

```mermaid
flowchart LR
  Renderer["React Renderer"] <-->|ipcMain / ipcRenderer| Main["Electron Main Process"]
  Main -->|"IDownloadEngine (RPC over MessagePort)"| Proxy["UtilityDownloadEngineProxy"]
  Proxy <-->|"utilityProcess.fork (UV_THREADPOOL_SIZE=16)"| Worker["Download Utility Process"]
  Worker --> DM["DownloadManager"]
  DM --> TR["TaskRunner (per task)"]
  TR --> AIMD["AdaptiveConcurrencyController"]
  TR --> Pool["EndpointPool (Multi-Mirror + Multi-IP DNS)"]
  TR --> Http["HTTP/HTTPS Keep-Alive + TLS Session Reuse"]
  TR --> Disk["Preallocated .part + Coalesced writev"]
```

### 关键架构决策
1. **下载引擎迁出主进程（Electron `utilityProcess`）**：
   - 新增独立构建入口 `src/main/download/worker-entry.ts`（打包输出 `out/main/download-worker.js`），由主进程通过 `utilityProcess.fork(workerPath, [], { env: { ...process.env, UV_THREADPOOL_SIZE: '16' } })` 启动。
   - 主进程新增 `IDownloadEngine` 接口与 `UtilityDownloadEngineProxy`：主进程 `ipc.ts`、`view-manager.ts`、`index.ts` 全部面向 `IDownloadEngine` 编程，与现有 `DownloadManager` 保持完全同构的签名（`list(): DownloadTaskSnapshot[]` 与 `updateSettings()` 维持同步，Proxy 侧通过初始化同步 + RPC 回执 + telemetry 广播维护本地任务快照缓存，保证 `isAllowedLocalPath()` 等同步调用零改动）。
   - **崩溃自愈**：若 `utilityProcess` 意外退出（非 `shutdown()`），Proxy 自动将进行中 RPC 失败通知调用方，并按退避策略重启 worker（重启后 `DownloadManager` 从 `downloads.json` 自动恢复任务状态为 `paused`，不丢任务）。
   - **测试兼容**：单元测试继续直接实例化内存态 `DownloadManager`（零进程启动开销）；新增专用 `utility-engine-proxy.test.ts` 与 `test:desktop` 端到端覆盖真实 `utilityProcess` 通信路径。

2. **多节点 / 多镜像调度（`EndpointPool`）**：
   - 扩展 `EnqueueDownloadInput` 与 `DownloadTaskSnapshot` 支持可选 `mirrorUrls?: string[]`（向下兼容单 `url`）。
   - 对每个候选 URL 的 hostname，通过 `dns.promises.resolve4` / `resolve6`（带 60s TTL 缓存，失败回退系统 `dns.lookup`）解析出全部边缘 IP。
   - 维护 `(url, ip)` 级健康表：记录每节点的 EWMA 吞吐、在途连接数、最近 429/403/错误冷却时间（cooldown）；新开分片流时采用 **“避开冷却节点 + 最少在途/最高吞吐加权”** 选路，彻底打破 `dns.lookup` 锁死单一限速边缘 IP 的瓶颈。
   - 对于发生 302 跳转到动态边缘节点（如网盘主入口 → CDN 边缘节点）的场景：保留原始入口 URL，慢流回收或节点进入冷却时自动切回原始入口重新获取新边缘节点，并将多个不同重定向目标纳入任务级动态镜像池。
   - TLS SNI 正确性：当通过自定义 `lookup` 绑定具体 IP 建立 HTTPS 连接时，保持 `servername = url.hostname` 与原始 `Host` 头，确保证书校验与虚拟主机路由完全合法。

3. **AIMD 自适应并发与风控分级（`AdaptiveConcurrencyController`）**：
   - 新增配置项 `adaptiveConcurrency: boolean`（默认 `true`，可在设置页开关；关闭时退回用户指定固定线程数 `defaultThreads`）。
   - **平滑起跑（Staggered Ramp-Up）**：不再 0ms 瞬发 64 条 TCP/TLS 握手；任务启动时按初始安全窗口（`min(maxThreads, 12)`，若配置更小则取配置值）分批错峰建连（批大小 4，间隔 25ms），避免触发网关/CDN 瞬时连接洪峰拦截。
   - **加性增（Additive Increase）**：每 2 秒采样总吞吐（总速未触达全局限速且存在可偷段/待下载数据时）：
     - 若总速较上次加并发后边际提升 ≥ 8%（或当前并发 < 16 且未遇风控），目标并发 `+4`（上限 `task.threads`，最高 64）并触发 `ensureWorkers()` 动态拉起新 worker；
     - 若连续 2 个周期边际增益 < 5%，判定已触达带宽或源站上限，进入稳态（hold）不再盲目加连接。
   - **乘性减（Multiplicative Decrease）与 403/429 风控分级**：
     - `429` / `503` 或短时间窗口内多流并发 `ECONNRESET`：触发并发减半 `max(2, floor(target * 0.6))`，锁定升档冷却期 15 秒（可解析 `Retry-After` 头覆盖冷却时长），并把当前触发风控的节点标为冷却。
     - **403 精准区分**：若任务当前存在 ≥ 1 条健康活跃传输流（近 3 秒有字节推进）且仅新流/部分流返回 `403`，判定为**并发限流型 403**（走降并发 + 退避重试，记录 `throttleCount`）；若无任何健康活跃流、或连续 3 次重试/单流探针均返回 `403` / `410`，才判定 `LINK_EXPIRED` 并标记 `expired`。

4. **Windows / Node 热路径磁盘与连接底层优化**：
   - **独立线程池**：`utilityProcess` 启动时设置 `UV_THREADPOOL_SIZE = '16'`（默认仅 4），消除高并发 `writev` + DNS + `stat` 相互阻塞。
   - **大文件 `.part` 预分配（Preallocation）**：在已知 `totalBytes > 0` 且为新建 `.part` 文件时，使用 `fh.truncate(totalBytes)` 预先确立文件长度（仅当 `totalBytes >= 4 MiB` 且不超合理阈值，失败降级继续写入），大幅降低 NTFS 下 64 线程乱序偏移写入的元数据锁争抢与磁盘碎片。
   - **写聚合与内存水位调优**：单流写聚合保持 1–2 MiB（按并发动态调整），总缓冲硬顶提升至 `128 MiB`（单流 2–8 MiB），在 125–500 MB/s 写入时保持低背压暂停率与平滑 GC。
   - **TLS Session 复用**：在 `probe.ts` 的 `HttpsAgent` 启用 `maxCachedSessions: 128`，配合 Keep-Alive 池让 32–64 条 HTTPS 连接复用到同一边缘节点时省去重复完整 TLS 握手开销。

5. **千兆诊断可观测性与设置体验**：
   - `DownloadTaskSnapshot` 增加轻量可选观测字段：`activeTargetThreads?: number`（当前自适应目标并发）、`throttleCount?: number`（本次触发风控降档次数）、`endpointCount?: number`（活跃/发现的边缘节点数）。
   - `download.jsonl` 的 `sample` 事件补充 `targetThreads`、`endpoints`、`throttleCount`、`writeP95Ms`（磁盘单次 `writev` P95 耗时，单位 ms），不记录任何 URL/IP 明文（隐私合规，兼容现有脱敏断言）。
   - 设置页（`SettingsView.tsx`）新增“智能自适应并发（千兆优化）”开关（默认开启），并保留用户可手动调上限线程（1–64）与全局限速；下载中心展开详情展示当前并发水位、节点数与风控降档次数。

---

## 3. 模块边界与文件清单

| 模块 / 文件 | 职责 | 变动类型 |
|---|---|---|
| `desktop/src/shared/types.ts` | 扩展 `EnqueueDownloadInput.mirrorUrls`、`DownloadTaskSnapshot` 观测字段、`AppConfig.adaptiveConcurrency` | 修改 |
| `desktop/src/main/download/engine-interface.ts` | 定义 `IDownloadEngine` 抽象接口与 RPC 协议类型 | 新增 |
| `desktop/src/main/download/endpoint-pool.ts` | 多镜像 URL + 多 IP DNS 解析缓存、节点健康打分与冷却选路 | 新增 |
| `desktop/src/main/download/adaptive-concurrency.ts` | AIMD 自适应并发控制器（爬坡、稳态、429/并发403 乘性减与冷却） | 新增 |
| `desktop/src/main/download/probe.ts` | 接入自定义 IP `lookup` + TLS SNI + `maxCachedSessions: 128` + `Retry-After` 解析 | 修改 |
| `desktop/src/main/download/task-runner.ts` | 集成 `EndpointPool`、`AdaptiveConcurrencyController`、动态增减 worker、大文件 `.part` 预分配、403 风控分级、写延迟 P95 采样 | 修改 |
| `desktop/src/main/download/download-log.ts` | `sample` 与 `retry` 事件记录 `targetThreads`、`endpoints`、`throttleCount`、`writeP95Ms`（保持脱敏） | 修改 |
| `desktop/src/main/download/download-manager.ts` | 支持 `adaptiveConcurrency`、`mirrorUrls` 透传，并实现 `IDownloadEngine` 契约 | 修改 |
| `desktop/src/main/download/worker-entry.ts` | Electron `utilityProcess` 入口，承载 `DownloadManager` 与 `MessagePort` RPC 服务 | 新增 |
| `desktop/src/main/download/utility-engine-proxy.ts` | 主进程侧 `IDownloadEngine` 代理，管理 `utilityProcess` 生命周期、RPC 请求关联、telemetry 转发与崩溃重启 | 新增 |
| `desktop/src/main/store/config-store.ts` | 持久化并规范化 `adaptiveConcurrency`（默认 `true`） | 修改 |
| `desktop/src/main/index.ts` & `src/main/ipc.ts` & `src/main/pan/view-manager.ts` | 面向 `IDownloadEngine` 接线，生产主进程默认走 `UtilityDownloadEngineProxy` | 修改 |
| `desktop/electron.vite.config.ts` & `desktop/tests/desktop/electron.vite.config.ts` | 增加 `download-worker` 构建入口，确保生产包与离线桌面验收均产出 worker 文件 | 修改 |
| `desktop/src/renderer/components/SettingsView.tsx` & `DownloadCenter.tsx` | 设置页新增自适应并发开关；任务详情展示并发水位/节点数/风控次数 | 修改 |
| `desktop/scripts/bench-gigabit.mjs` | 本地可复跑千兆多场景压测脚本（单连接限速、多 IP 节点、429/403 注入、主进程隔离帧率/事件循环延迟） | 新增 |

---

## 4. 风险与回滚边界

- **Windows 打包路径**：`utilityProcess.fork` 在 `electron-vite dev`、`out/main`、`asar` 打包模式下路径解析需统一基于 `join(__dirname, 'download-worker.js')`（Electron 原生支持从 `app.asar` 内 `utilityProcess.fork`）。
- **测试隔离**：`tests/desktop/session.ts` 同样需要把 `download-worker` 打进临时 `outDir/main/`，并在 `test:desktop` 中跑通真实 `utilityProcess` 生命周期。
- **零侵入回退**：通过 `IDownloadEngine` 边界，若在极端受限环境启动 `utilityProcess` 失败，可记录告警并安全回退至进程内 `DownloadManager`，保证下载功能永不不可用。
