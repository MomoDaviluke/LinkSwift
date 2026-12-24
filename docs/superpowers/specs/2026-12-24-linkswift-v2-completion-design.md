# LinkSwift Desktop v2.0 体验补全与发布收口设计规格

- **日期**：2026-12-24
- **工作分支**：`dev`（本地提交或保持工作树整洁，严禁未经用户确认执行 `git push`）
- **定位**：基于已完成全 10 盘原生 `PanDriver` 的 `2a83310` 基线，补齐三大高价值 P2 能力并完成 v2.0 工程与发布收口。

---

## 1. 目标与非目标

### 目标
1. **全盘 403/410 自动续链**：将直链过期自动刷新从百度扩展到全部 9 个云盘原生驱动（百度、夸克、UC、阿里、123、天翼、移动、迅雷、光鸭），大文件下载中直链失效时主进程自动重新取链并无缝续传。
2. **专注 / 游戏模式一键限速**：在顶栏、系统托盘和设置页提供一键开关与可配置限速上限（默认 `2 MiB/s`），开启时即时套用专注限速而不破坏用户原本的常规 `speedLimitBps`，关闭时精准恢复原常规限速。
3. **无密配置与台账导入导出**：一键导出/导入版本化 JSON 备份包（涵盖常规配置、自定义站点、外部下载器非敏感配置、WebDAV 挂载元数据、跨盘资源台账），**严格零敏感凭据落盘/透出**，导入时完整保留本机既有密文密码与有效下载目录，方便便携版换机无痛迁移。
4. **工程与发布收口**：更新 2026-12-24 交接文档反映全 10 盘原生 v2.0 真实基线，清理 `desktop/release/` 历史临时调试目录与旧 1.0.0 产物，重打并校验最新 Windows 免安装便携版同步至用户桌面。

### 非目标
- 不修改根目录 `（改）网盘直链下载助手.user.js` 与根目录 `package.json`。
- 不新增任何运行时 npm 依赖。
- 不开发其余 9 盘的原生分享页逆向解析（保留现有剪贴板自动填码 + 网页兼容兜底）。
- 不涉及百度非会员服务端限速绕过。

---

## 2. 全局硬约束

1. **根目录保护**：所有代码改动严格位于 `desktop/` 与 `docs/superpowers/`；严禁改动根目录 `.user.js` 或根 `package.json`。
2. **零凭据泄露**：
   - 自动续链切换新 URL 时，若目标驱动返回 `replaceHeaders: true`，必须完整替换任务请求头，严禁把旧 URL 的 `Cookie` / `Authorization` 继承到未授权 CDN 主机；
   - 导入导出 JSON 文件中**绝不能包含** Aria2 `secret`、BitComet `password`、ABDM `apiKey`、WebDAV `password`/`encryptedPassword`、`driver-auth.json`、`gm-store.json` 或任何带凭据/敏感参数的 URL。
3. **沙箱与校验**：所有新增 IPC 走 `handleMain`（`assertMainSender`）并做完整入参/体积（备份导入 `<= 4 MiB`）校验；`shared/` 与 `renderer/` 零 `node:*` 引用。
4. **测试与审查门禁**：全量 `typecheck`、`test`、`build`、`test:desktop` 退出码 `0`，且必须通过独立纯净子代理全分支代码审查。

---

## 3. 方案设计与权衡（Approaches）

1. **全盘自动续链**：
   - 方案 A（采纳）：保持既有 `BaiduLinkRefreshProvider` 处理百度（兼容脚本/网页任务与失效 token 清理），新增通用 `DriverLinkRefreshProvider` 适配器，基于 `DriverRegistry` 与标准 `sourceRef: { panId, fileId, scope: 'drive' }` 一次性覆盖其余 8 个云盘驱动（夸克、UC、阿里、123、天翼、移动、迅雷、光鸭），并扩展 `sanitizeDownloadSourceRef` 按网盘校验 `fileId`。
   - 方案 B（否决）：为 8 个盘各自编写独立的 `LinkRefreshProvider`，代码重复且易在错误处理和 header 隔离上出现漂移。
2. **专注 / 游戏模式限速**：
   - 方案 A（采纳）：在 `AppConfig` 增加 `focusModeEnabled: boolean`（默认 `false`）和 `focusModeSpeedLimitBps: number`（默认 `2 * 1024 * 1024`），主进程通过纯函数 `resolveEffectiveSpeedLimitBps(config)` 统一计算生效限速传给 `downloadManager`；开启时保留原始 `speedLimitBps` 不被覆盖，关闭即恢复。在 `TopBar`、托盘菜单、`SettingsView` 共享同一套 `config:update` 通道并双向同步。
   - 方案 B（否决）：直接覆盖 `speedLimitBps` 或通过轮询 Win32 全屏窗口进程实现，前者会丢用户原限速，后者需引入原生 addon 或高开销 PowerShell 轮询。
3. **无密配置与台账导入导出**：
   - 方案 A（采纳）：独立纯模块 `desktop/src/main/store/portable-backup.ts` 负责构建脱敏备份载荷（`schemaVersion: 1`）与解析/合并导入数据；主进程通过 Electron 原生保存/打开文件对话框读写文件，严禁渲染层直接接触文件系统路径或读取本地敏感字段；导入时合并 WebDAV 挂载（同名同源同根目录跳过或更新非密字段，**绝不覆盖已有加密密码**）、合并外部下载器时按 `id` 保留本机既有密钥、若导入的 `downloadDir` 在本机不存在则保留当前机 `downloadDir`。
   - 方案 B（否决）：直接打包复制 `userData/*.json`，会泄露明文/本机绑定 DPAPI 密文并在跨机时失效。

---

## 4. 关键模块与接口

### 4.1 全盘自动续链
- `desktop/src/shared/pan-acceleration.ts`：
  - `sanitizeDownloadSourceRef(raw, expectedPanId?)`：按 `panId` 应用各自严格 `fileId` 校验规则（`baidu` 保持 `/^\d{1,24}$/`，`pan123` `/^\d{1,32}$/`，`tcloud` `/^-?\d{1,32}$/`，`quark`/`uc`/`aliyun`/`xunlei`/`guangya`/`lanzou` `/^[A-Za-z0-9_-]{1,64}$/`，`mcloud` 复用禁止控制字符与斜杠/`..` 规则 `<=128` 字符）。
  - `canAutoRefreshDriverTask(task)`：校验 `scope === 'drive'` 且 `task.panId === task.sourceRef.panId` 且 `fileId` 通过对应网盘校验。
- 8 个驱动（`quark`/`uc`/`aliyun`/`pan123`/`tcloud`/`mcloud`/`xunlei`/`guangya`）的 `getDownloadLink(entry)` 统一在返回值附加 `sourceRef: { panId, fileId: entry.id, scope: 'drive' }`。
- `desktop/src/main/pan/link-refresh.ts`：
  - `RefreshedLink` 新增可选 `mirrorUrls?: string[]` 与 `replaceHeaders?: boolean`；`runUpdate` 透传 `mirrorUrls`，当 `replaceHeaders === true` 时以刷新后的 headers 替换旧 headers，防止敏感凭据跨 CDN 泄漏。
- 新建 `desktop/src/main/drivers/driver-link-refresh.ts`：
  - `DriverLinkRefreshProvider implements LinkRefreshProvider`：针对指定 `panId` 调用 `driverRegistry.get(panId).getDownloadLink(...)`，返回 `{ url, headers, mirrorUrls, replaceHeaders: true }`；透传 `DriverError.code` 与 `retryable`，确保 `AUTH_REQUIRED`/`NOT_FOUND` 立即中止不盲目重试。
- `desktop/src/main/index.ts`：将 `baiduProvider` + 8 个 `DriverLinkRefreshProvider` 一并注册进 `LinkRefreshCoordinator`。

### 4.2 专注 / 游戏模式一键限速
- `desktop/src/shared/types.ts` & `desktop/src/main/store/config-store.ts`：
  - 新增 `focusModeEnabled: boolean`（默认 `false`）与 `focusModeSpeedLimitBps: number`（默认 `2 * 1024 * 1024`，范围 `64 KiB/s` 至 `1024 MiB/s`）。
  - 导出纯函数 `resolveEffectiveSpeedLimitBps(config): number`：`focusModeEnabled ? focusModeSpeedLimitBps : speedLimitBps`。
- `desktop/src/main/index.ts` & `desktop/src/main/ipc.ts`：
  - 启动初始化及 `app:update-config` 时均传入 `resolveEffectiveSpeedLimitBps(config)`；
  - 系统托盘新增勾选菜单项「专注/游戏模式（限速 X MiB/s）」，点击直接切换并向渲染层广播 `app:config-changed`；
  - 修复/补全 `app:config-changed` 广播（当托盘或导入改动配置时渲染层实时更新）。
- UI：`TopBar` 右侧新增紧凑「专注限速」切换按钮（开启时高亮并展示当前限速），`SettingsView` 下载引擎卡片新增专注模式开关及预设/自定义 MiB/s 限速配置。

### 4.3 无密配置与台账导入导出
- 新建 `desktop/src/main/store/portable-backup.ts`：
  - `BACKUP_SCHEMA_VERSION = 1`、`MAX_BACKUP_BYTES = 4 * 1024 * 1024`；
  - `buildPortableBackup({ appVersion, config, webdavMounts, ledgerItems })`：输出严格脱敏的 `PortableBackupPayload`（剥离 Aria2 `secret`、BitComet `password`、ABDM `apiKey`、WebDAV 密码，清洗台账 URL 中的敏感查询参数）；
  - `parsePortableBackup(rawText)`：严格校验 JSON 结构、版本号与字段边界；
  - `mergeImportedConfig(current, imported, dirExists)`：保留本机既有外部下载器密钥（按 Aria2 `id` 或相同 `rpcUrl` 匹配）、若导入 `downloadDir` 在本机不存在则保留 `current.downloadDir`。
- IPC & Preload & UI：
  - `DesktopApi.app.exportBackup(): Promise<BackupExportResult>`
  - `DesktopApi.app.importBackup(): Promise<BackupImportResult>`
  - `SettingsView` 新增「数据备份与迁移（无密导出 / 导入）」卡片，清晰提示不含任何密码和登录凭据，导入完成后自动刷新配置、WebDAV 挂载和资源台账。

---

## 5. 验收标准

1. `npm run typecheck`、`npm test`、`npm run build`、`npm run test:desktop` 全部退出码 `0`。
2. 新增自动化单测覆盖：全 9 盘 `sourceRef` 校验与 `DriverLinkRefreshProvider`（含非重试错误处理、镜像透传、header 严格替换不泄露 Cookie）、`focusMode` 生效限速计算与配置规范化、无密备份构建/脱敏审计/导入合并/超大畸形包拒绝。
3. 独立纯净子代理审查全部改动并 **PASS**。
4. 更新交接文档、清理 `desktop/release/` 旧调试目录、产出最新 `LinkSwift-Desktop-2.0.0-portable.exe` 并同步桌面核对 SHA-256。
