# LinkSwift 桌面版内置下载引擎吞吐优化交接

2026-12-18 · Windows 本地开发 · 分支 `dev` · 基线 `8a5d373` + 工作区未提交改动

## 背景与定位

用户反馈桌面端内置多线程引擎挂着下载速度极低（< 10 MB/s），远低于千兆带宽。通过只读代码审计与可控回环/写延迟/慢流基准，排除了“本机协议栈或 NVMe 磁盘慢”的假设，定位到 7 个引擎结构性瓶颈：

1. **逐块 stop-and-wait 写盘流水线**：`task-runner.ts` 原先在每次 `data` 事件都 `res.pause()` → 写盘 → 限速 → `res.resume()`，平均每写仅 ~61 KiB；在 3ms 写延迟下吞吐暴跌至 40.5 MiB/s。
2. **连接复用失效**：`probe.ts` 无持久化 Keep-Alive Agent，且正常分片到达 `requestedEnd` 时直接 `destroyHttpStream` 发 TCP RST，反复触发 TCP/TLS 握手与慢启动。
3. **慢流拖尾与空转退出**：`workerLoop` 找不到 pending 段且 `stealSegment` 返回 null 时直接退出；慢连接拖尾时其余 worker 已离场，实测 1 条 256 KiB/s 慢连接即可把 12 线程总速拖到 10.2 MiB/s。
4. **线程上限偏低（16）**：面对单连接限速 2–3 MiB/s 的网盘 CDN，16 线程存在硬天花板。
5. **非规范 CDN 误降级单流**：部分 CDN 对 `Range: bytes=0-0` 返回 `200 OK` 但仍声明 `Accept-Ranges: bytes`，旧逻辑直接降级单流。
6. **后台挂机系统节流**：Electron 主进程下载期间未启用 `powerSaveBlocker`。
7. **不可恢复磁盘错误盲目重试**：`ENOSPC` / `EROFS` 等本地磁盘错误会走完整重试退避。

## 本轮改动清单

| 文件 | 改动摘要 |
|---|---|
| `desktop/src/shared/format.ts` | 新增 `MAX_DOWNLOAD_THREADS = 64` 统一常量 |
| `desktop/src/main/download/probe.ts` | 持久化 HTTP/HTTPS Keep-Alive Agent（`maxSockets: 128`、`maxFreeSockets: 64`、`highWaterMark: 512 KiB`、`setNoDelay(true)`）及 `destroyDownloadAgents()`；206 小探针排空复用连接；对 `200 + Accept-Ranges: bytes` 增加 `bytes=1-1` 二次验证（校验 `bytes 1-...` 与总长一致，且透传所有中止原因） |
| `desktop/src/main/download/chunk-scheduler.ts` | 线程上限对齐 64；`DEFAULT_MIN_SPLIT_REMAINING` 降至 512 KiB；`stealSegment` 改为 ETA/速度感知选靶，对显著慢段（< 中位速度 35%）仅保留 25% |
| `desktop/src/main/download/task-runner.ts` | 写聚合 + `writeFullBuffers`（`fh.writev` 分批上限 128、过滤空块、partial writev 推进）；高/低水位异步背压取代逐块 pause/resume；共享 500ms watchdog（统计 EWMA、暂停期不衰减且不误超时、慢流回收上限 3 次并回落原始 URL）；`splitPendingSegmentsBeforeLaunch` 消除高线程冷启动过切与 RST 风暴；`workerLoop` `waitForWork` 保活；正常段尾 Keep-Alive 宽限复用；每流 `streamAbortController` + 末块限速入队 + 暂停/写错即时中断；`applyResumeState` 密集重排分片索引；`ENOSPC`/`EROFS` 等快速失败 |
| `desktop/src/main/download/download-manager.ts` | 线程上限使用 `MAX_DOWNLOAD_THREADS`；`shutdown()` 调用 `destroyDownloadAgents()` |
| `desktop/src/main/store/config-store.ts` | `defaultThreads` clamp 上限改为 `MAX_DOWNLOAD_THREADS`（64） |
| `desktop/src/main/index.ts` | 引入 Electron `powerSaveBlocker('prevent-app-suspension')`，随活跃任务数启停并在退出时释放 |
| `desktop/src/renderer/components/DownloadCenter.tsx` / `SettingsView.tsx` | 线程上限同步至 64（`MAX_DOWNLOAD_THREADS`），更新推荐区间提示（8–32，单连接限速网盘可调高） |
| `desktop/tests/main/{chunk-scheduler,config-store,download-manager,task-runner}.test.ts` | 对齐 64 线程 / 512 KiB 新边界，新增 12 项覆盖回归测试（速度感知偷段、Keep-Alive 复用、慢流回收、冷启动防过切、512B 异步小块、`writeFullBuffers` partial writev、`bytes=1-1` 验证与中止透传、限速防误超时与快速暂停），`afterEach` 清理全局 Agent |

> 严守隔离约束：未改动仓库根目录 `package.json`，也未改动根目录 `（改）网盘直链下载助手.user.js`（其既有 diff 为历史遗留）。

## 基准对比（本地 Mock + NVMe）

| 场景 | 优化前 | 优化后 | 变化 |
|---|---:|---:|---|
| 256 MiB NVMe（64 KiB 块，12t / 16t / 32t） | 376.5 / 408.9 / 不支持 | **422.4 / 505.8 / 512.3 MiB/s** | 吞吐提升，支持最高 64 线程 |
| 注入 3ms 写盘延迟（12t） | 40.5 MiB/s（avgWrite 61.1 KiB） | **328.2 MiB/s**（avgWrite 910.2 KiB） | **8.1×**，写系统调用减少 ~15× |
| 慢连接拖尾（64 MiB，12t，1×256 KiB/s + 11×16 MiB/s） | 10.2 MiB/s（6.29s） | **38.4 MiB/s**（1.66s） | **3.8×** |
| 单连接限速 3 MiB/s（96 MiB，12t → 32t → 48t） | 上限 16t（~48 MiB/s） | **35.7 → 93.3 → 132.5 MiB/s** | 突破 16 线程上限，可逼近/超过千兆 |

## 验证与独立评审

- `npm run typecheck`：通过（0 errors）。
- `npm test`：连续多轮及评审复跑均通过（**16 个测试文件 / 256 项用例全部通过**）。
- `npm run build`：`sync-vendor` + `electron-vite build` 生产构建通过。
- `git diff --check`：通过（无尾随空格/冲突标记）。
- 独立纯净子代理评审共 4 轮：
  - v1（FAIL）→ 修复冷启动 0ms 过切与 RST 风暴、背压/限速暂停看门狗误判、`writeFullBuffers` 空块与 `IOV_MAX` 分批、不可恢复磁盘错误快败、`probe` 二次探测 abort。
  - v2（PASS，附 2 重要项）→ 修复低限速下异常/断线阻塞 `rateLimitChain`、暂停态到达 `requestedEnd` 的 Keep-Alive 误杀、`applyResumeState` 索引重排、`bytes=1-1` 起始偏移校验。
  - v3（FAIL，挖出 2 阻塞 + 3 重要）→ 延迟移除 `onAbort` 消除不可中断窗口、补回 `reachedEnd` 末块限速扣减、`probe` 透传非 `AbortError` 取消原因、补齐 `streamSingleOnce` `res.on('error')` `!endedNormally` 保护、修正 512B 测试失真并补 `writeFullBuffers` 单测及 `afterEach` 清理 Agent。
  - **v4（PASS，0 阻塞项、0 重要问题）**。

## 下一步（真实网盘验收）

1. 启动桌面端（`npm run dev` 或重新构建便携版），用真实网盘（百度/夸克等）跑一次大文件下载，并打开 `%APPDATA%\linkswift-desktop\logs\download.jsonl` 观察：
   - `supportsRange` 是否为 `true`（验证 CDN Range 探测）；
   - `liveStreams` / `peakStreams` 与每流速度分布（验证单连接限速上限与慢流回收）；
   - 调整线程数（如 16 → 32 → 48）确认是否触达 CDN 403/429 风控阈值。
2. 若真机验证确认某家网盘对高并发连接数触发 403/429，可基于实测日志再补充“按网盘自适应并发上限 / 429 自动降线程”。
3. 当前全部改动均留在本地工作区，未 commit、未 push；待用户验收确认后再决定提交策略。
