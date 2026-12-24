# LinkSwift Desktop v1.1 — 聚合工作台、低占用视图休眠与零摩擦秒下设计规格

- **日期**：2026-12-23
- **工作分支**：`dev`（仅本地，未经用户指令不执行 `git push`）
- **目标版本**：LinkSwift Desktop v1.1（增量演进，完整保留 v1.0 与千兆引擎/网盘加速底座）

---

## 1. 背景与产品定位

用户在多网盘日常场景下的核心痛点是：**网盘数量多、入口割裂、官方客户端臃肿占内存、下载文件散乱、复制分享链接后操作链路繁琐**。

v1.1 将 LinkSwift Desktop 从“10 个独立网盘网页标签 + 下载中心”升级为一个**干净、克制、低占用、人机直觉优先的桌面聚合工作台**：
1. **强聚合、去杂乱**：首屏提供轻量本地「聚合台（Hub）」，侧边栏支持置顶/排序/隐藏不常用网盘，并提供本地「跨盘资源台账」与按网盘自动分类归档。
2. **低占用、不卡顿**：启动不自动拉起重型网盘 SPA；后台网盘视图支持节流静音、闲置超时自动休眠释放、最小化到托盘深度休眠，以及一键释放内存；恢复时保留 URL 与持久化登录态。
3. **复制链接秒下省心**：克制型全局剪贴板监听识别 10 大网盘分享口令（含提取码）与 HTTP(S) 直链，直链/蓝奏一键直达千兆引擎，商业网盘分享链一键跳转并尝试自动填入提取码；托盘补齐实时速率、快捷动作与系统完成通知。
4. **开源可扩展性**：保留清晰的模块化接口（可扩展网盘/自定义站点注册、可插拔链接解析与刷新提供器、统一资源台账），不对社区二次开发与生态扩展设死锁；本仓默认实现严格保持合规、克制、无广告弹窗、无无关常驻后台。

---

## 2. 硬约束（Global Constraints）

1. **目录隔离**：所有代码与测试严格限定在 `desktop/`；绝不修改根目录 `（改）网盘直链下载助手.user.js` 与根目录 `package.json`；不重置工作树中既有的未提交改动。
2. **安全沙箱**：所有新 IPC 通道必须经过 `assertMainSender` 校验、参数清洗与白名单校验；自定义站点与剪贴板 URL 仅允许 `http:` / `https:`，禁止 `javascript:` / `file:` / `data:` / UNC 路径注入；渲染层不引入 `node:*` 依赖。
3. **无侵入与低打扰**：剪贴板识别绝不强制抢占窗口焦点，浮条默认 12 秒无操作自动收起，并支持一键关闭或静音；下载按网盘归档默认关闭（显式开启后生效），保证现有自动化测试与用户习惯零破坏。
4. **界面克制**：沿用 2A 温润白瓷 / 曜石暗黑双主题与现有 design tokens，不增加重型第三方 UI 依赖，保持流畅帧率与 `prefers-reduced-motion` 兼容。
5. **合规边界**：不内置破解限速、伪造会员或共享账号池逻辑；保留 `LinkRefreshProvider`、自定义站点与链接识别器的清晰接口供社区按需扩展。

---

## 3. 核心架构与模块设计

### 3.1 配置扩展与跨盘资源台账（`shared/` + `main/store/`）
- **`AppConfig` 新增字段**（全部向后兼容、带严格 `normalizeConfig` 归一化）：
  - `startupView: 'hub' | 'downloads' | 'last-pan'`（默认 `'hub'`）
  - `panOrder: PanId[]`（默认 `PANS` 顺序，归一化时去重并补齐缺失 `PanId`）
  - `hiddenPans: PanId[]`（默认 `[]`，仅保留有效 `PanId` 且去重）
  - `customSites: CustomSiteEntry[]`（最多 12 项，`id`/`name`/`url`/`accentColor?`，仅允许 `http:`/`https:`）
  - `viewIdleTimeoutMinutes: number`（默认 `5`，范围 `0..60`，`0` 表示关闭自动休眠）
  - `hibernateOnTray: boolean`（默认 `true`）
  - `archiveByPan: boolean`（默认 `false`）
  - `clipboardWatch: boolean`（默认 `true`）
  - `notifyOnComplete: boolean`（默认 `true`）
- **归档路径解析（`shared/archive-path.ts`）**：
  - `resolveArchiveSaveDir(baseDir, panId, archiveByPan)`：关闭时原样返回 `baseDir`；开启时拼接安全单段子目录（对应网盘短名或 `直链下载`），绝不产生路径穿越。
- **跨盘资源台账（`main/store/resource-ledger.ts`）**：
  - 基于 `AtomicJsonWriter` 持久化到 `userData/resource-ledger.json`。
  - 记录打开过的分享链/提取码与下载任务元数据（`id, title, url, panId?, extractCode?, localPath?, sizeBytes?, status?, pinned, tags, createdAt, updatedAt`）。
  - 按规范化 URL 去重更新，未置顶记录上限 500 条（FIFO 淘汰最旧未置顶项，永不误删已置顶收藏）。

### 3.2 低占用视图生命周期（`main/pan/view-manager.ts`）
- 创建 `WebContentsView` 时启用 `backgroundThrottling: true`。
- 每个受管视图记录 `lastActiveAt`、`lastUrl`、`mounted` 状态；脱离显示时自动 `setAudioMuted(true)`，重新挂回时恢复。
- **闲置自动休眠**：每 30 秒检查一次非活跃视图，超过 `viewIdleTimeoutMinutes` 且无活跃子窗口/未在执行下载脚本时自动销毁 `WebContentsView`，同时将 `lastUrl` 保存在内存状态中（Cookie 位于 `persist:linkswift-pan`），下次切换时自动恢复该 URL。
- **托盘深度休眠与手动释放**：提供 `hibernateInactive()` 与 `hibernateAll({ keepActive })`，最小化到托盘且 `hibernateOnTray === true` 时回收网盘视图；提供 `getRuntimeStats()` 返回 `{ liveViewCount, maxCachedViews, livePanIds }`。
- **自定义站点支持**：允许在统一视图池中打开用户配置的 `customSites`（或复用受限安全窗口策略），同样受 `MAX_CACHED_VIEWS` 与休眠策略约束。

### 3.3 剪贴板智能监听、自动填码与托盘通知（`main/` + `renderer/`）
- **`ClipboardWatcher`（`main/clipboard-watcher.ts`）**：
  - 900ms 轻量轮询（仅启用时运行）；忽略空白、超长（>2048 字符）及本应用自身刚通过 `app:copyText` 写入的文本；按内容去重，相同文本不重复弹出。
  - 复用 `detectShareOrDirectLink`（并支持外部注入扩展 matcher）。
  - 检测到链接后通过 `clipboard:link-detected` 推送至渲染层轻量浮条 `ClipboardBar`，绝不强制前置窗口。
- **自动填提取码**：`openShare(panId, url, extractCode?)` 在页面加载完成后尝试温和填充常见提取码输入框（不破坏页面、失败静默降级为已复制提取码+提示）。
- **托盘与系统通知**：
  - 托盘 Tooltip 节流（>= 1s）展示实时总速与活跃数；
  - 托盘菜单补充：`下载剪贴板链接`、`全部暂停 / 全部继续`、`释放闲置网盘内存`、`剪贴板监听开关`；
  - 下载进入 `completed` 或 `expired` 时，在 `notifyOnComplete === true` 且窗口未聚焦下载页时发送系统原生通知。

### 3.4 聚合工作台与精简侧边栏（`renderer/`）
- **`HubView`（聚合台）**：默认轻量启动页（零 WebView 冷启动），包含万能粘贴/搜索框、常用网盘卡片矩阵（登录态/休眠态指示）、跨盘资源台账（收藏/网盘筛选/关键词检索/一键重开或打开目录）、自定义站点入口与轻量内存状态条（一键释放闲置内存）。
- **`Sidebar` 精简重构**：顶部增加「聚合台」入口；仅展开显示用户未隐藏的网盘（按 `panOrder` 排序），隐藏网盘收入可折叠的「更多网盘」区域，底部支持自定义站点入口与一键进入管理。
- **`SettingsView` 扩展**：新增「聚合与低占用」分区，集中管理启动页、网盘排序/显隐、自定义站点、闲置休眠时长、托盘休眠、自动归档、剪贴板监听与完成通知。

---

## 4. 验收标准

1. `npm run typecheck`、`npm test`、`npm run build` 全部退出码 0，无新增 TS/构建告警，既有 405 条单元测试零回归。
2. 新增覆盖核心不变量的自动化单测（配置归一化、归档路径安全、台账去重与置顶保护、视图闲置/托盘休眠与 URL 保留、剪贴板去重/自复制屏蔽、IPC 安全校验）。
3. 真实 Electron 启动冒烟：默认进入 `HubView` 时活跃 `WebContentsView` 为 0，无 console 报错，优雅退出码 0。
4. 每个任务完成后均经独立纯净子代理审查 PASS；最终全量合并审查 PASS 后更新交接文档并打包便携 EXE 验证。
