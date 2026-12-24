# LinkSwift Desktop 网盘加速（pan-light 风格）交接文档

- 日期：2026-12-22
- 分支：`dev`
- 基线：`cc6155b`（工作树进入本任务前已有大量未提交改动，全部保留）
- 计划：[2026-12-22-linkswift-pan-acceleration.md](../plans/2026-12-22-linkswift-pan-acceleration.md)
- 本轮未 commit、未 push；未修改根 userscript、根 `package.json` 或桌面端 `package.json`。

## 1. 目标与定位

用户希望 LinkSwift 像 pan-light 一样直接加速下载各大网盘文件，覆盖百度、夸克、阿里云盘、UC、123、迅雷、移动云盘、天翼、光雅、蓝奏。

本轮实现的是**客户端侧加速**：用网盘页面已经拿到的下载直链，为不同网盘补齐正确的并发目标与请求画像，再交给现有 64 线程上限的 Range 分段引擎；百度“我的网盘”文件直链过期（403/410 → `expired`）时，主进程用官方 `filemetas` 接口自动换新直链，并原子更新任务、复用原 `.part` 续传。

这不是破解会员或绕过服务端账号限速：多连接只对“按连接限速”的链路有效，账号级限速、风控、高峰期拥塞仍可能限制实际速度。未内置共享 SVIP 账号，也未实现 pan-light 的远程 `link-md5` 中继。

## 2. 本轮改动清单

### 新增产品代码

| 文件 | 职责 |
|---|---|
| `desktop/src/shared/pan-acceleration.ts` | 10 个网盘的加速画像（目标线程、UA、Referer、Accept-Language、额外头）；`applyPanAcceleration`、`applyPanHeaderDefaults`；`DownloadSourceRef` 清洗；`canAutoRefreshBaiduTask`。 |
| `desktop/src/main/pan/baidu-link.ts` | `BaiduLinkResolver` 调 `xpan/multimedia?method=filemetas&dlink=1`，固定中文错误映射；`BaiduLinkRefreshProvider`；`invalidateStaleBaiduToken`。 |
| `desktop/src/main/pan/link-refresh.ts` | 通用 `LinkRefreshProvider` 接口与 `LinkRefreshCoordinator`：单飞、退避、预算、`expectedStatus` 条件更新、`controlEpoch` 外部控制识别、事件。 |
| `desktop/src/main/pan/pan-task-events.ts` | 主进程刷新事件路由：owner 登记/补发、终态后释放、取消 tombstone；预算只淘汰非终态进度事件。 |
| `desktop/src/preload/link-refresh-buffer.ts` | preload 早到事件缓冲：先缓存后订阅可重放；终态独立保留，不参与普通 FIFO 淘汰。 |

### 修改产品代码

| 文件 | 改动 |
|---|---|
| `desktop/src/shared/types.ts` | 新增 `DownloadSourceRef`；任务/入队输入增加可选 `sourceRef`；更新 URL 输入增加 `expectedStatus?`；快照增加 `controlEpoch?`。 |
| `desktop/src/main/download/download-manager.ts` | 入队集中应用网盘画像；`sourceRef` 清洗、克隆、持久化恢复；`updateUrlAndResume` 锁内二次校验 `expectedStatus`；`resume`/`retry`/`pause` 递增 `controlEpoch`，持久化兼容缺失字段。 |
| `desktop/src/main/pan/view-manager.ts` | 浏览器接管下载的请求头改走共享画像 helper；页面 Referer 优先；UA 使用共享画像专用值，无画像时回退 `cleanUserAgent`；通过 helper 补齐 UC `Sec-Ch-Ua`、缺失的阿里默认 Referer 与 Lanzou `Accept-Language`。 |
| `desktop/src/main/pan/script-injector.ts` | 仅对百度页面从 `SL.temp` 只读提取 `fs_id` 与 `drive/share` 范围，经桥透传 `sourceRef`；可恢复任务进入 `expired` 时保持 Promise pending，收到 `exhausted/aborted` 才终止；完成/取消清理 progress 与 refresh 订阅。 |
| `desktop/src/preload/pan-preload.ts` | 模块加载即监听刷新事件，`PanRuntimeBridge.onLinkRefresh` 重放并订阅。 |
| `desktop/src/main/ipc.ts` | 两个 enqueue 入口透传清洗后的 `sourceRef`；接入 `PanTaskEventRouter`；`notifyLinkRefresh`；可自动刷新的百度 `expired` 保留 owner，其余终态释放。 |
| `desktop/src/main/index.ts` | 用 Electron `net.fetch` 装配解析器/provider/coordinator；telemetry 顺序：powerSaveBlocker → 刷新协调器 → IPC 广播；9019 条件删除后广播 GM 变更；耗尽时通用 toast；退出前 `stop()`。 |

### 测试与文档

新增测试（均位于 `desktop/tests/main/`）：`pan-acceleration.test.ts`、`baidu-link.test.ts`、`link-refresh.test.ts`、`link-refresh-buffer.test.ts`、`pan-task-events.test.ts`、`script-injector-refresh.test.ts`、`pan-acceleration.integration.test.ts`。
修改既有测试：`desktop/tests/main/download-manager.test.ts`（旧日志断言适配新的百度画像线程）；在 `desktop/tests/main/view-manager-helpers.test.ts` 追加 UC `Sec-Ch-Ua` 与显式页面 Referer 覆盖默认值的断言（该文件是任务开始前已有的未跟踪文件）。
新增计划文档：`docs/superpowers/plans/2026-12-22-linkswift-pan-acceleration.md`（含实现期评审补充 §10）。

工作树中其余已修改文件（如下载引擎优化、renderer、config-store 等）在本任务开始前已存在，不应归因于本轮，也不要重置。

## 3. 网盘画像

| 网盘 | 目标线程 | 缺失时补齐 |
|---|---:|---|
| baidu | 32 | `User-Agent: pan.baidu.com` |
| quark | 32 | QuarkPC UA |
| aliyun | 32 | `Referer: https://www.alipan.com/` |
| uc | 32 | uc-cloud-drive UA + `Sec-Ch-Ua` |
| guangya | 24 | Android Chrome UA |
| pan123 / xunlei / mcloud / tcloud | 24 | 无额外头 |
| lanzou | 16 | `Accept-Language` |

显式任务 `threads` 永远优先；未显式指定时取 `min(64, max(manager.defaultThreads, 画像线程))`。请求头大小写不敏感地“仅补缺失或空白项”，不修改入参。在入队与共享 helper 路径，调用方非空显式头优先于画像默认值；浏览器接管是独立入口，它会优先使用画像专用 UA 而非 `cleanUserAgent`（无画像时才回退），但合法页面 Referer 仍覆盖阿里默认 Referer。画像线程是自适应并发的上限，真实并发仍从较低值爬升并在 403/429 时回退。除已有 session Cookie 合并逻辑外，本轮不新增 Cookie/Authorization 采集。

## 4. 自动刷新关键不变量

1. **触发范围**：仅 `panId==='baidu'`、`sourceRef.panId==='baidu'`、`scope==='drive'`、数字 `fileId` 的“我的网盘”任务可等待自动刷新；分享页提取 `scope:'share'` 但不自动刷新（其 sign/timestamp/bdstoken 等链更复杂），`expired` 仍立即提示。
2. **预算**：只有真实下载字节 `downloadedBytes` 增长才把无进展尝试计数清零；无进展时累计最多 3 次 resolver 调用。手动 retry/resume/pause 通过 `controlEpoch` 使旧自动化失效，但**不**重置预算；同一任务成功后立即再过期继续消耗预算直到耗尽。`exhausted` 后不会因重复过期 telemetry 再触发。
3. **单飞与退避**：resolver await 时 `inFlight=true`；等待退避时 `waiting=true`、`inFlight=false`；RPC await 时 `updating=true`。可重试失败按 2s、4s 递增，不并发发起第二个刷新。
4. **原子更新**：更新走 `updateUrlAndResume({ expectedStatus:'expired' })`，worker 任务锁内校验；取消、删除、完成后返回 null 不复活。`controlEpoch` 区分外部人工控制与协调器自身更新造成的状态迁移。刷新导致的 queued 不重置预算。
5. **RPC 结果不确定**：RPC reject 后若最新观察已是 queued/probing/downloading/merging，视为 worker 可能已提交，不重试、不误报失败；只有最新状态仍为 expired 才进入失败退避。RPC await 中早到的 expired 先存 pending；随后 active 快照会清除旧 pending，避免陈旧过期重复刷新。
6. **页面结算**：可恢复任务 `expired` 不立即 reject；`exhausted/aborted` 通过带缓冲的事件通道到达后以通用中文错误终止；普通 `error` 快照由页面原逻辑结算。主进程与 preload 都保证早到终态不会被普通进度事件的容量淘汰丢掉。

## 5. 百度请求与凭据安全

- `filemetas` 请求固定 `User-Agent: pan.baidu.com`、`fsids=[fileId]`、`method=filemetas`、`dlink=1`、`access_token=<GM 中的 baidu_access_token>`。
- 单个超时覆盖 fetch 与响应体解析：超时先以可重试 `NETWORK` 拒绝并 abort，最外层 finally 清 timer；即使 `response.json()` 永不返回也不会让 provider/页面永久悬挂。
- 错误映射：9019 → `TOKEN_EXPIRED`、112 → `PAGE_EXPIRED`、9013 → `ACCOUNT_RESTRICTED`、-9 → `FILE_NOT_FOUND`（均不重试）；网络/超时、非 2xx、未知上游 errno 与部分畸形响应为可重试；错误文案固定，不回显上游 body、URL、token。
- dlink 只接受 HTTPS、无 userinfo、主机为 `baidu.com`/`baidupcs.com` 或其子域；否则 `INVALID_RESPONSE`，校验发生在追加或沿用 token 前。
- 9019 仅当 GM 当前 token 严格等于本次使用的 token 才删除，并广播 `gm:changed`；若用户已更新 token 绝不误删。
- **持久化事实**：刷新后的 dlink 带 `access_token`，它作为任务 URL 沿用既有持久化行为，会进入 `downloads.json` 与分片 `.meta`；未新增 token 字段、日志或事件通道。不要宣称 token 只驻留内存。日志/事件/toast/错误不输出 token、URL、文件名。

## 6. 验证证据（主线程可写终端 `pty-2` 实跑）

最终代码（含 reviewer-1 修复后）验证时间：2026-12-22 23:44（Asia/Shanghai）。

| 验证 | 结果 |
|---|---|
| `npm test` | 通过：**29 个测试文件 / 400 个用例**，`TEST_EXIT=0`，约 9.6s。 |
| `npm run typecheck` | 通过：`TYPECHECK_EXIT=0`（node + web 两个 tsconfig）。 |
| `npm run build` | 通过：`BUILD_EXIT=0`（sync-vendor、main/preload、renderer 1591 modules）。 |
| 定向 `baidu-link/link-refresh-buffer/pan-task-events` | 通过：3 文件 / 33 用例。 |
| 定向 `link-refresh.test.ts` | 通过：22 用例（含新增 stop 后晚到结果与事件脱敏断言）。 |
| 真实集成 `pan-acceleration.integration.test.ts` | 4/4 通过（包含在全量 400 中；单独运行时约 0.8s）。 |
| 运行期新增行为相关用例 | 400 总数相较早期 390 增加 10：resolver 超时+主机约束 2、buffer 终态保留 2、router 终态保留 2、stop/事件脱敏 4。 |

真实 proxy/worker 集成测试使用 `UtilityDownloadEngineProxy` + `MessageChannel`/`attachWorkerPort` + 真实 `DownloadManager/TaskRunner` + 本地 HTTP 服务，覆盖：

- 4 MiB 文件下载部分字节后旧链接失效（在途响应断开、后续请求 410）→ 刷新 → 新链接 Range 从已有偏移续传 → 最终 SHA-256 与原始数据一致，落盘 `.part` 被复用。
- provider 挂起时用户取消 → 晚到新链接不复活任务，不产生误导性 refreshed。
- 新链接仍无进展过期 → 刷新恰好 3 次、一次 `exhausted`，之后不再调用。
- 9019 响应挂起期间 token 已更新 → 旧 token 回调不清除新 token、不广播删除、最终 `exhausted/TOKEN_EXPIRED` 且不再重试。

### 运行环境观察（如实记录）

- `ops_bash` 在低完整性上下文运行，无法创建 Vitest 临时目录；改用主线程打开的 PowerShell 终端完成全部写盘命令。
- 在适配旧线程断言后的一次全量运行中，Vitest/tinypool 曾报一次 `Unhandled Rejection: Channel closed`（`ERR_IPC_CHANNEL_CLOSED`），未列具体失败用例；单独重跑 `download-manager.test.ts` 12/12 通过，随后连续两次全量 29 文件/390 用例通过，最终修复后全量 29 文件/400 用例通过。未改动 Vitest/tinypool 配置，根因未复现；若 CI 再遇同类报错，先区分 runner IPC 偶发问题与测试资源清理，不要当作业务断言失败或直接宣称通过。

## 7. 独立评审记录

- 计划多轮独立只读评审，前几轮 FAIL 的预算、controlEpoch、RPC 不确定结果、早到 expired/active 覆盖、preload/ipc 事件丢失等均已修复；`plan-reviewer-7` 最终 `VERDICT: PASS`（源码/测试断言审查）。
- 新启动 `impl-reviewer-1` 审查实现，结论 `VERDICT: FAIL`：
  - HIGH：resolver 超时未覆盖响应体。
  - MEDIUM：有界缓冲会淘汰早到终态；dlink 可把 token 追加到任意 HTTP(S) 主机。
  - LOW：缺 stop 后与事件脱敏断言。
- 针对上述 findings 已完成修复并新增回归测试；全新无历史只读 `impl-reviewer-2` 复审结论：**`VERDICT: PASS`**，未发现 HIGH/MEDIUM 阻断，确认整段响应超时、终态保留、dlink 白名单、stop/脱敏与协调器回归均成立。仅有 LOW 级文档精度提示：计划 §10 原先把 `maxTotal` 也写成覆盖 1、2，实际 preload 压力用例为 `maxTotal=1`、主进程为 `maxPending=1/2`；已把计划表述改为与实际测试一致，不影响实现结论。

## 8. 未验证项与已知边界

- **未做真实登录态端到端冒烟**：本机自动化用受控本地服务与 mock token，不使用用户真实百度 Cookie/token；需要用户在桌面端登录自己的网盘后，用自有 >50MB 文件验证真实直链、并发爬升、403/429 风控表现与速度。不能把测试通过表述成“已实测绕过百度限速”或给出保证加速倍数。
- 各网盘接口/UA/风控会变化，画像数值是保守起点，需要真实网络 A/B 再调参。
- 自动续链首版只覆盖百度“我的网盘”任务；夸克/UC/阿里云盘/123 等只有画像头与并发目标，没有原生直链解析器/自动刷新；分享页只透传 scope，不自动刷新。
- 不包含共享 SVIP/远程代下/VIP 通道，不保证突破账号级限速。
- 百度 `access_token` 会随刷新后的任务 URL 既有落盘路径保存；这是已知隐私边界。
- 发现的一过性 `ERR_IPC_CHANNEL_CLOSED` 根因未复现，不隐瞒也不夸大。

## 9. 接手/后续必做

1. 实现评审已经通过并归档（见 §7）。后续若修改代码或计划，仍需启动全新无历史只读 reviewer，PASS 后才能更新验收状态。
2. 本文档的后续任何文字修订同样需要新的一次独立只读复审，不能沿用旧版本的 PASS。
3. 真实登录态手动验收并记录结果；首次建议普通百度账号下载自有 100–500MB 文件，观察任务线程/进度/速度、403/429 与续传；可用过期链接或等待直链失效验证自动刷新，但不要用共享账号。
4. 本轮临时日志与 `LinkSwift/.tmp-terminal` 已清理；若继续调试产生了新日志，应在收尾时删除（均被忽略，不在 git status），保留源码与既有未提交改动。
5. 长跑后按真实遥测调参；若某网盘 UA 变化，需同步更新共享画像。百度另有独立常量 `BAIDU_DOWNLOAD_UA`（`desktop/src/main/pan/baidu-link.ts`），解析请求和刷新后的下载头都使用它，必须与 `desktop/src/shared/pan-acceleration.ts` 中的共享画像同步修改，或后续统一引用共享常量；随后用真实下载复验。不要回退入队/共享 helper 路径的调用方显式头优先原则。

## 10. 复盘 lessons

- “有界缓存”不能对可结束等待的终态和可丢的进度噪声一视同仁；终态需要保留槽，取消后还需短命 tombstone 阻止迟到事件复活队列。
- 超时必须包住业务级整个 Promise（含 body 解析），不能只依赖 fetch 响应头返回或声称 abort 一定能打断第三方实现；用显式 race 收口。
- 上游返回的下载 URL 是不可信输入，携带凭据前必须校验协议、主机白名单与 userinfo。
- 自动重试的预算不能把自身更新造成的 queued 或人工控制误判成真实进展；基于字节进展与显式控制 epoch 比启发式状态更可靠。
- 真实 worker 集成测试里，内存 provider 可能快于轮询间隔；应从有序 telemetry 验证瞬态 expired，而不是轮询一个已经过去的状态。取消后协调器会直接丢状态，集成测试应只断言核心“不复活”，不要强制不存在的 errorCode。
- 旧测试的并发数字断言要与新的策略意图对齐，并避免固定受调度影响的峰值并发；应断言策略保证的目标与实际完整性/哈希。
- 本机工具对含 token 字面量的展示会脱敏，不能把显示占位符误当源码 bug；测试可运行时拼接或使用中性 fixture 字符串。
