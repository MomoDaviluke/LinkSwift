# LinkSwift Desktop v1.1 — 聚合工作台与低占用架构交接文档

- **日期**：2026-12-23
- **分支**：`dev`（仅本地工作树改动，未执行 `git commit` / `git push`，完整保留此前未提交工作）
- **规格文档**：[2026-12-23-linkswift-aggregation-hub-v1.1-design.md](../specs/2026-12-23-linkswift-aggregation-hub-v1.1-design.md)
- **实施计划**：[2026-12-23-linkswift-aggregation-hub-v1.1.md](../plans/2026-12-23-linkswift-aggregation-hub-v1.1.md)

---

## 1. 本轮核心升级内容

围绕“**解决网盘多和杂乱、软件干净低占用不卡顿、复制链接秒下省心、保留开源扩展空间**”完成了 5 个功能阶段 + 1 轮全分支交叉边界终审与修复：

1. **轻量聚合工作台（`HubView`）与精简可自定义侧边栏**
   - 默认冷启动进入轻量本地「聚合工作台」（`startupView: 'hub'`），实测冷启动活跃 `WebContentsView` 为 **0**，不再一启动就拉起重型网盘网页。
   - `HubView` 提供顶部万能粘贴/检索框（实时识别 10 盘分享链+提取码及 HTTP(S) 直链，蓝奏/直链支持一键直下，纯文本直接检索跨盘台账）、常用网盘聚合卡片（登录态/活跃态标记）、自定义站点卡片（AList/WebDAV/NAS）、跨盘资源台账（全部/收藏/网盘筛选/复制提取码/打开原链/打开本地文件或目录）以及轻量内存状态条。
   - `Sidebar` 支持按用户配置 `panOrder` / `hiddenPans` 仅显示常用盘、将不常用盘折叠进「更多网盘」（进入隐藏盘时自动展开），并同步修正动态滑块 `.nav-slider`。
   - `SettingsView` 新增「聚合与低占用」分区，集中管理启动页、网盘显隐与排序、自定义站点（最多 12 个，`http:`/`https:` 校验且禁含凭据）、闲置休眠时长、托盘休眠、剪贴板监听、按盘自动归档与完成通知。

2. **低占用视图生命周期（`PanViewManager`）**
   - 强制启用 `backgroundThrottling: true`，离屏/隐藏视图自动静音（`setAudioMuted`）。
   - 支持闲置超时自动休眠（默认 5 分钟，`0..60` 可调，30s `.unref()` 周期巡检）、最小化到托盘自动深度休眠（`hibernateOnTray: true`）以及一键释放闲置内存；休眠期间保护活跃子窗口并保留各盘 `lastUrl` 与持久化登录 Cookie，从托盘恢复（`show`/`restore`）、关闭浮层（`setVisible(true)`）或点击刷新时无缝唤醒原页面，下载任务在独立 `utilityProcess` 中持续运行不受影响。

3. **克制型剪贴板监听、自动填提取码与托盘/系统通知闭环**
   - 新增 `ClipboardWatcher`（900ms 轻量轮询、启动/开启时播种防旧剪贴板误触发、自复制回环抑制、2048 字符上限、同内容去重、可扩展 `LinkMatcher` 钩子）。
   - 双形态防遮挡 `ClipboardBar`（非网盘页右下角 12 秒自动消失浮条，网盘页采用位于 `PanViewport` 上方的 Flexbox 内联条，通过 `ResizeObserver` 自动压缩原生 `WebContentsView` 边界，绝不遮挡或闪烁）。
   - 新增 `share-autofill.ts`：分享页加载完成后温和尝试填入提取码（严格限定 `shareUrlPatterns` 域名并屏蔽登录密码/手机/短信验证码输入框，失败静默降级为已复制）。
   - 托盘增强：节流显示实时总速与活跃数、快捷识别剪贴板链接、全部暂停/继续、释放闲置网盘内存、剪贴板监听开关（通过 `app:config-changed` 与设置页双向同步）及下载完成/过期原生系统通知。

4. **跨盘资源台账与按网盘自动归档**
   - 新增 `ResourceLedgerStore`（`userData/resource-ledger.json` 原子写入、规范化 URL 去重合并、500 条未置顶 FIFO 淘汰且永不误删收藏）。
   - 严格脱敏云盘 CDN 鉴权参数（`x-oss-*`、`x-cos-*`、`x-amz-*`、`x-goog-*`、`*_token`、`auth_key`、`q-signature`、`passcode` 等，覆盖 query 与 hash 片段）；已完成网盘下载写入台账时额外清空 query/hash，且前端自动路由到「打开文件」或「打开网盘」，不把 CDN 临时链当作分享页打开。
   - 新增 `shared/archive-path.ts` 与下载引擎 `archiveByPan` 开关（默认 `false` 兼容旧习惯，开启后按网盘名或 `直链下载` 自动归档子目录）以及 `pauseAll`/`resumeAll` 批量控制。

---

## 2. 新增与修改文件总览

- **新增**：
  - `desktop/src/shared/archive-path.ts`
  - `desktop/src/main/store/resource-ledger.ts`
  - `desktop/src/main/pan/share-autofill.ts`
  - `desktop/src/main/clipboard-watcher.ts`
  - `desktop/src/renderer/clipboardActions.ts`
  - `desktop/src/renderer/hubHelpers.ts`
  - `desktop/src/renderer/components/ClipboardBar.tsx`
  - `desktop/src/renderer/components/HubView.tsx`
  - 新增单测：`archive-path.test.ts`、`resource-ledger.test.ts`、`share-autofill.test.ts`、`view-manager-hibernation.test.ts`、`clipboard-watcher.test.ts`、`clipboardActions.test.ts`、`hubHelpers.test.ts`
- **修改**：
  - `desktop/src/shared/types.ts`、`desktop/src/main/store/config-store.ts`
  - `desktop/src/main/download/{engine-interface,download-manager,utility-engine-proxy,worker-entry}.ts`
  - `desktop/src/main/pan/view-manager.ts`、`desktop/src/main/{security-guards,ipc,index}.ts`、`desktop/src/preload/shell-preload.ts`
  - `desktop/src/renderer/store/useAppStore.ts`、`desktop/src/renderer/App.tsx`、`desktop/src/renderer/components/{CommandPalette,Sidebar,TopBar,SettingsView}.tsx`、`desktop/src/renderer/styles/app.css`
  - `desktop/tests/desktop/{controls,session}.ts` 及既有单测回归补充

---

## 3. 实测验证与独立审查记录

| 阶段 / 检查项 | 结果 | 证据 |
|---|---|---|
| Task 1–5 逐任务独立审查 | 全部 **PASS** | 每任务均经独立纯净子代理审查，发现的边界/安全/竞态问题均已修复并复审 PASS |
| 全分支交叉边界终审（主模型） | **PASS**（修复后复审通过） | 捕获并修复托盘/浮层休眠唤醒白屏、已完成网盘 CDN 历史点击拦截、CDN Token 脱敏、托盘开关与设置页同步及 IPC URL 凭据校验 |
| `npm run typecheck` | **PASS (exit 0)** | `tsconfig.node.json` & `tsconfig.web.json` 零报错 |
| `npm test` | **PASS (exit 0)** | **36 test files, 492/492 tests passed**（较基线 405 新增 87 条覆盖 v1.1 核心与安全回归） |
| `npm run build` & Preload 检查 | **PASS (exit 0)** | `out/preload/*.cjs` 零相对 `require`，渲染层与 `shared/` 零 `node:*` 引用 |
| `npm run test:desktop`（真实 Electron 离线验收） | **PASS (exit 0)** | 实测冷启动落入 `.hub-view` 且 `liveViewCount === 0`，切至下载中心后完整通过暂停、重启续传、410 换链、404 重试、SHA-256 校验与千任务虚拟滚动布局验收 |
| Windows 免安装便携版打包 | **PASS (exit 0)** | `desktop/release/LinkSwift-Desktop-1.0.0-portable.exe`（`75,626,619 B`，SHA-256：`86494FF91D15F70C582B1611C6E20E117AE4D538BB78D80B7B782B76B4F01837`） |

---

## 4. 已知边界与待用户决策项

- 本轮**未执行 `git commit` / `git push`**（工作树包含此前多轮未提交改动，留待用户确认合并/提交策略）。
- 根目录 `package.json` 与 `（改）网盘直链下载助手.user.js` 本轮零修改。
- 真实登录态下各商业网盘页面提取码 DOM 结构可能随网盘改版变化；当前自动填码采用非侵入式温和填充，未命中时会自动降级为已复制提取码并提示，不影响正常流程。
