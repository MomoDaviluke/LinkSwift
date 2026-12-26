# LinkSwift Android 原生端架构规划与分阶段执行计划

> 日期：2026-12-26  
> 状态：Phase 1（MVP）、Phase 2（全 10 盘 + 蓝奏分享直解 + Android CI）与 Phase 3（文件夹递归下载 + 双端无密配置互通 + 应用内更新检查 + Release R8/签名构建）均已落地完成  
> 范围：仅新增/修改 `android/**`、`.github/workflows/android-ci.yml` 与本计划文档；桌面端 `desktop/**`、桌面 CI 与仓库根旧文件保持不变

## 1. 目标与边界

LinkSwift Android 端的目标是把桌面端已经验证过的「网盘浏览 + 多线程分片下载 + 断点续传 + 过期直链热刷新」能力迁移到一台随身设备上，同时保留移动端特有的分享入口、凭据隔离和后台下载体验。Phase 1 不追求网盘数量全覆盖，而是先跑通一条完整、可验证、可安装的原生闭环：

1. 用户通过一次性登录 WebView 或系统分享 / 剪贴板拿到链接与凭据；
2. 应用按 `panId` 严格隔离 Cookie / Token；
3. 夸克、百度、WebDAV、HTTP(S) 直链四个驱动提供目录浏览和直链解析；
4. 原生分片引擎在 JVM 上通过 `MockWebServer` 真实协议测试；
5. Android 前台服务、MediaStore 导出和 Compose 界面提供可安装的 Debug APK。

### 硬性边界

- **安全边界**：日志、异常、测试输出中不出现 Cookie、Token、WebDAV 密码原文；Cookie 与密码落盘前使用 `SecretCodec` 加密；无密配置导出彻底剥离凭据与敏感 query 参数。
- **协议边界**：所有网盘行为以桌面端现有驱动为协议基线，不新增任何未经验证的私有接口。百度端严格不复刻、不开启也不预留任何非会员限速绕过逻辑（冻结项 `2026-12-23-baidu-speed-bypass-next-plan.md` 不进入 Android 路线图）。
- **验证边界**：JVM 单元测试 / `MockWebServer` 只能证明协议解析、加密落盘、分片调度与状态机正确；WebView 真实登录、锁屏保活、MediaStore 导出、真机网盘下载必须由真机验收单独确认。
- **变更边界**：仅改动 `android/**` 与本文件；不修改桌面端与根目录文件，不执行任何 `git commit` / `push` / 建分支操作。

## 2. 技术选型：为什么是 Kotlin + Jetpack Compose 纯原生

| 方案 | 优势 | 对 LinkSwift 的关键短板 | 结论 |
| --- | --- | --- | --- |
| **Kotlin + Jetpack Compose 纯原生** | 直接使用 `OkHttp` / `FileChannel` / `ForegroundService` / `MediaStore` / `WebView`；JVM 单元测试与 Android 构建链路清晰；APK 体积和性能可控；无跨端桥接层 | 需要自己维护 Android 平台适配与 UI | **采用** |
| React Native | 可复用桌面端 TypeScript 类型与逻辑 | 分片下载、随机写、`WakeLock`、`ForegroundService` 仍需原生模块；JS 桥与后台任务生命周期复杂；凭据隔离需要额外原生层 | 不采用 |
| Flutter | UI 一致性好、性能稳定 | 同样需要 Platform Channel 实现下载引擎、Cookie 分区与导出；Dart 侧无法直接复用桌面 TypeScript，且会引入第二套协议实现 | 不采用 |
| Capacitor / WebView 套壳 | 上手最快、可直接复用 Web 逻辑 | 后台长下载、文件系统随机写、前台服务与系统分享体验受限；用户离开页面后不可靠 | 不采用 |
| Rust 跨平台核心 + 原生壳 | 极限性能、内存安全 | 构建链、Android NDK、调试与团队当前 TypeScript/Kotlin 栈成本高；Phase 1 的瓶颈在协议与调度而非单线程算力 | Phase 1 不采用 |

**选定版本（与本机缓存和 SDK 对齐）**

- JDK 21（Temurin 21.0.12.1），Gradle Wrapper 9.3.1
- Android Gradle Plugin 9.1.1，Kotlin 2.4.20，Compose Compiler Plugin 2.4.20（关闭 AGP 内置 Kotlin，采用显式 KGP）
- `minSdk = 26`，`compileSdk = 36`，`targetSdk = 35`，Build Tools 36.0.0
- Jetpack Compose BOM `2026.06.01`、Material 3、Activity Compose `1.13.0`、Lifecycle `2.10.0`（与 `compileSdk = 36` 对齐，避免依赖要求 compileSdk 37）
- OkHttp `4.12.0`（含 `MockWebServer` 契约测试）、Kotlin Coroutines `1.11.0`、kotlinx.serialization `1.11.0`

## 3. 五模块分层架构

```text
┌─────────────────────────────────────────────────────────────┐
│ :app                                                        │
│ MainActivity / Compose UI / PanAuthActivity / Share Intent │
│ LinkSwiftApplication + AppContainer + SettingsRepository   │
└───────────────┬─────────────┬───────────────┬───────────────┘
                │             │               │
       ┌────────▼───────┐ ┌───▼──────────┐ ┌──▼──────────────┐
       │ :core-driver   │ │ :core-download│ │ :core-auth      │
       │ Direct/WebDAV  │ │ ChunkedEngine │ │ SecretCodec     │
       │ Quark / Baidu  │ │ Adaptive      │ │ CookieStore     │
       │ Registry       │ │ RateLimiter   │ │ PanCookieJar    │
       │ LinkRefresher  │ │ DownloadMgr   │ │ Mount/AuthStore │
       │                │ │ FGS/MediaStore│ │ PortableCodec   │
       └────────┬───────┘ └───┬───────────┘ └──┬──────────────┘
                │             │                │
                └─────────────┼────────────────┘
                              ▼
                    ┌─────────────────────┐
                    │ :core-model         │ 纯 Kotlin/JVM
                    │ PanId / DriveEntry  │ 零 Android SDK
                    │ PanDriver / Parser  │ 依赖
                    │ Task/Settings/Errors│
                    └─────────────────────┘
```

### 依赖流向（单向，无环）

- `:core-model`：纯 Kotlin JVM；不依赖 Android SDK，甚至不依赖 OkHttp；承载 `PanId`、`PanDriver` 契约、任务/设置模型（含 Phase 3 的 `DownloadTask.relativeSubdir`）、`SemVer`、`ShareLinkParser`、URL/日志脱敏工具。
- `:core-auth` → `:core-model`：Android Library；`SecretCipher` / `SecretCodec`、`IsolatedCookieStore`、`PanCookieJar`、`DriverAuthStore`、`WebDavMountStore`、`PortableSettingsCodec`（Phase 3 升级为与桌面端 `portable-backup.ts` 同 Schema 的双向无密配置编解码）。核心编解码与存储逻辑不依赖 Android API，可在 JVM 单测中直接验证。
- `:core-download` → `:core-model`：Android Library；纯 JVM 可跑的核心引擎（`AdaptiveConcurrencyController`、`TokenBucketRateLimiter`、`ChunkedDownloadEngine`）与 Android 适配层（`DownloadExportManager`、`DownloadForegroundService`、`DownloadManager`）分离；Phase 3 支持按 `relativeSubdir` 导出到 `Download/LinkSwift/<sanitizedSubdir>`。
- `:core-driver` → `:core-model` / `:core-auth` / `:core-download`：Android Library；`DriverRegistry`、`DriverLinkRefresher`、`FolderDownloadPlanner`、`AppUpdateChecker` 以及全部 10 盘 + WebDAV + Direct 驱动。所有驱动接受注入的 `baseUrl` 与 `OkHttpClient`，便于 `MockWebServer` 契约测试。
- `:app` → 全部四个模块：唯一 Android Application 壳，负责依赖组装、Compose UI、WebView 一次性登录、系统分享、剪贴板、Phase 3 的文件夹递归下载编排/进度 UI、应用内更新检查与双端配置互通反馈。

## 4. Android 专属适配方案

### 4.1 一次性 WebView 抓 Cookie + 按 `panId` 隔离 `OkHttp CookieJar`

- `PanAuthActivity` 进入时先清空 `CookieManager` 全局 Cookie 与 `WebStorage`，再加载目标网盘登录页；支持桌面 / 移动 UA 一键切换。
- `onPageFinished` 检测关键登录态 Cookie（夸克 `__puus`，百度 `BDUSS` / `STOKEN`），或用户手动点击「完成并导入凭据」后，读取目标域 Cookie，写入该 `panId` 专属的 `IsolatedCookieStore`。
- 导入完成后立即清空 WebView 全局 Cookie 与 WebStorage，防止下一个网盘登录时串号或残留会话。
- `PanCookieJar(panId, store)` 实现 OkHttp `CookieJar`；每个网盘使用独立 client 与独立分区；`PanCookieJar.loadForRequest` 只返回当前 `panId` 且域名/路径/时效匹配的 Cookie。
- 落盘 JSON 的整个分区负载由 `SecretCodec` 加密（Android Keystore AES-GCM 256 或测试注入的确定性 Cipher），磁盘上不出现 Cookie 明文值。

### 4.2 `ForegroundService(dataSync)` + `WakeLock` / `WifiLock`

- Manifest 声明 `FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_DATA_SYNC`、`POST_NOTIFICATIONS`、`INTERNET`、`ACCESS_NETWORK_STATE`、`WAKE_LOCK` 等权限；服务声明 `android:foregroundServiceType="dataSync"`。
- 下载活跃时 `DownloadForegroundService` 以前台服务运行，展示常驻进度通知（总速度、活跃任务数、暂停 / 继续 / 取消 Action）。
- 仅在任务活跃期间持有非引用计数的 `PartialWakeLock` 与 `WifiLock`；全部空闲、收到停止指令或 `onDestroy` 时立即释放，避免耗电与泄漏。
- Android 12+ 后台启动前台服务受限：所有启动均由用户主动入队 / 恢复或应用前台状态触发，并捕获异常降级为普通排队，不使进程崩溃。

### 4.3 `getExternalFilesDir` 随机写 + `MediaStore` 原子导出

- 下载中写入 `getExternalFilesDir("staging")` 下的 `.part` 文件，分片通过 `FileChannel` 按精确偏移随机写；同目录 `.meta.json` 以「临时文件 + 原子替换」持久化分片偏移。
- API 29+ 通过 `MediaStore.Downloads` 写入 `Download/LinkSwift`，使用 `IS_PENDING=1 → 写入 → IS_PENDING=0` 实现对外原子可见；
- API 26–28 写入公共 `Environment.DIRECTORY_DOWNLOADS/LinkSwift`，先写同目录临时文件再 rename 替换。
- 导出成功后删除 `.part` / `.meta.json`；失败时清理半成品，保留可重试状态。

### 4.4 `ACTION_SEND` 系统分享 + 前台剪贴板双入口

- `MainActivity` 注册 `ACTION_SEND` + `text/plain`，收到微信 / 贴吧 / 论坛分享文案后交给纯函数 `ShareLinkParser` 识别网盘类型、规范化 URL、提取提取码或识别直链。
- 识别结果以确认 Sheet 展示：直链可直接多线程入队；网盘链接展示提取码一键复制与登录引导。
- 应用回到前台时读取剪贴板，仅在开启剪贴板检测且文本变化、包含可识别链接时提示；同一文本去重，关闭后不重复打扰。

## 5. Phase 1（MVP，已完成落地）范围

### 脚手架

- 多模块 Gradle Wrapper 9.3.1 工程，`gradlew.bat` 开箱即用；
- `android/.gitignore` 覆盖 `.gradle/`、`**/build/`、`local.properties`、`.idea/`、`*.iml`、`*.jks`、`*.keystore` 与 `.kotlin/`。

### `:core-model`

- `PanId`（12 个网盘 / 通道 + 显示名 + 移动端保守默认并发 + 最大 64 自适应上限 + 登录信息）；
- `DriverErrorCode` / `DriverError`、`DriveCapabilities`、`DriveEntry`、`DriveListPage`、`DownloadLinkResult`、`PanDriver`；
- `DownloadTaskStatus`、`DownloadTask`、`DownloadTelemetry`、`AppSettings`、`WebDavMountConfig`；
- `ShareLinkParser` 多盘分享文案 / 直链 / 提取码解析；
- 脱敏工具 `SensitiveData`（URL 敏感参数、Header、诊断文本）。

### `:core-auth`

- `SecretCipher`、`SecretCodec`（`enc:` / `plain:` 信封）、`AndroidKeystoreCipher`（AES/GCM/NoPadding 256-bit，随机 12 字节 IV，不可用时按 scope 去重脱敏告警）；
- `IsolatedCookieStore`、`PanCookieJar`、`importRawCookieHeader`、`clearPan`；
- `DriverAuthStore`（按 `panId` 加密存取 OAuth / Refresh Token / JSON 扩展凭据）；
- `WebDavMountStore`（最多 16 个挂载点，密码加密落盘）；
- `PortableSettingsCodec`（无密导出、导入规划并保留本机已有加密密码）。

### `:core-download`

- `AdaptiveConcurrencyController`：完整移植桌面端 `adaptive-concurrency.ts` 状态机（初始并发、吞吐采样爬升、403 / 429 / reset 退避、稳态冷却定时重探、上下界）；
- `TokenBucketRateLimiter`：全局限速 + 专注模式即时生效；
- `ChunkedDownloadEngine`：`HEAD` / `Range: bytes=0-0` 探测、多协程 Range 分片、慢分片拆半窃取、`FileChannel` 随机写、原子 `.meta.json`、暂停 / 新实例重启精准偏移续传、403 / 410 `LinkRefreshProvider` 自动续链（限次数）、429 / 连接重置退避、单流降级、可选 SHA-256、去敏诊断日志；
- `DownloadExportManager`：staging 随机写与 API 29+ MediaStore / API 26–28 公共下载目录原子导出；
- `DownloadForegroundService`：`dataSync` 前台服务、进度通知、暂停 / 继续 / 取消 Action、`WakeLock` / `WifiLock` 生命周期；
- `DownloadManager`：队列原子 JSON 持久化、`StateFlow` 快照、仅 Wi-Fi 判断、限速联动与导出衔接。

### `:core-driver`

- `DriverRegistry`、`DriverLinkRefresher`；
- `DirectLinkDriver`：HTTP(S) 直链校验与文件名提取；
- `WebDavDriver`：`PROPFIND Depth: 1`、轻量 XML 解析、Basic Auth、路径转义与防穿越、同源重定向限制、目录列举与下载链接；
- `QuarkDriver`：对齐桌面端端点、UA / Referer / Origin、Cookie 注入、`__puus` 校验、分页目录、直链解析、403 / 410 续链与 `sp=` 单流限速提示；
- `BaiduDriver`：对齐桌面端 Token 校验、目录列举、`filemetas` 直链解析、Token 失效回调与 403 / 410 续链；不涉及任何限速绕过；
- 所有云盘驱动被要求下载文件夹时统一返回 `DriverError(UNSUPPORTED, ...)`。

### `:app`

- 单 `MainActivity` + Compose Material 3 + `ViewModel` + `StateFlow` + `LinkSwiftApplication` 手动依赖容器；
- 网盘台、下载中心、设置三大 Tab；
- 一次性登录 WebView（`PanAuthActivity`）与全局 Cookie 清理；
- 系统分享接收、确认 Sheet、前台剪贴板检测；
- 默认并发、专注限速、仅 Wi-Fi、电池优化白名单跳转、WebDAV 挂载点管理、无密配置导出 / 导入、去敏诊断日志、分盘凭据清除。

### Phase 1 验证门禁

1. `.\gradlew.bat testDebugUnitTest test`：所有模块单测通过（含 MockWebServer 契约与集成测试）；
2. `.\gradlew.bat :app:assembleDebug`：产出可安装 Debug APK；
3. `.\gradlew.bat :app:lintDebug`：0 Error；
4. `git status -uall --short`：仅出现 `android/**` 与本计划文档，无构建产物与越界修改。

**JVM / MockWebServer 已验证**：解析器、加密落盘、分区 Cookie、无密导出、自适应并发、令牌桶、分片续传、续链、四个驱动协议。

**仍需安卓真机验证**：WebView 真实网盘登录与 Cookie 抓取、锁屏 / 切后台前台服务保活与 WakeLock/WifiLock 行为、MediaStore 在 Android 10–15 的导出路径与权限、真实账号下的夸克 / 百度 / WebDAV 下载速度与限速提示、系统分享与剪贴板实际交互。

## 6. Phase 2（全盘齐备，已完成落地）

### 已落地能力

- **全部 10 个云盘原生驱动接线**：`:core-driver` 新增并对齐桌面基线的 `UcDriver`、`AliyunDriver`、`Pan123Driver`、`LanzouDriver`、`TCloudDriver`、`MCloudDriver`、`XunleiDriver`、`GuangyaDriver`，与既有 `QuarkDriver`、`BaiduDriver` 一起由 `AppContainer` 统一注册到 `DriverRegistry`（同时保留 Direct 与多挂载 WebDAV）；
- **认证分区与加密存储**：
  - Cookie 分区型：夸克、UC、天翼、移动各自绑定 `IsolatedCookieStore` 独立 `PanId` 分区；天翼 SSO 缓存 token 与刷新写回同样落 `DriverAuthStore` 加密桶；
  - 凭据加密型：百度、阿里、123、迅雷、光鸭的结构化 Credentials JSON 经 `DriverAuthStore`（AES-256-GCM `SecretCodec`）加密存取，`PanCredentialStore` 以互斥串行化写盘并统一在 `Dispatchers.IO` 执行，不可解密密文跨分区写回时原样保留；
  - 免登录分享型：蓝奏云 `LanzouDriver` 单独暴露 `resolveShareLink`，`LanzouShareFlow` 将直链、请求头与推荐线程数直接入队；
- **续链覆盖**：`DriverLinkRefresher.AUTO_REFRESHABLE_PANS` 覆盖全部 9 个目录型云盘（夸克、百度、UC、阿里、123、天翼、移动、迅雷、光鸭）的 `DRIVE` 域 403/410 自动续链；
- **Auth UI 补齐**：`PanAuthSpecs` 新增 UC / 天翼 / 移动一次性 WebView 登录规格（进入清空全局 Cookie/WebStorage，等齐必需 Cookie 自动导入隔离分区后立即清空全局会话）；`BaiduTokenDialog.kt` 泛化为 `PanTokenDialog`，支持 5 个 Token 盘（百度 `access_token`、阿里 `access_token` + 可选 `refresh_token`、123 `authorToken` + 可选 `LoginUuid`、迅雷 `access_token` + 可选 `refresh_token`/`client_id`/`device_id`、光鸭 `access_token` + 可选 `captcha_token`）；
- **网络与并发对齐**：`network_security_config.xml` 将全部 10 盘 API / 登录 / 认证 / CDN 域名强制 HTTPS；`PanId.UC.defaultThreads` 同步桌面端 48 并发上限；
- **网盘台、分享与设置打通**：移除全部「Phase 2 即将支持」占位；9 个目录型网盘按 Cookie / Token 分支登录并浏览下载；蓝奏云提供网盘台直解弹窗与系统分享 / 剪贴板 Sheet 提取码预填 + 失败重试；`SettingsTab` 凭据管理覆盖全部 9 个需认证网盘并调用对应驱动 `logout()` 清理加密存储后立即刷新状态；
- **Android CI**：新增独立 `.github/workflows/android-ci.yml`（最小 `contents: read` 权限、按 ref 并发取消 PR 旧运行、`ubuntu-latest` + JDK 21 Temurin + Gradle 缓存，依次执行全模块单测、`:app:lintDebug` 与 `:app:assembleDebug`，不触碰桌面 CI）；
- **测试补齐**：`PanAuthCookieCaptureTest` 覆盖 UC / 天翼 / 移动规格与必需 Cookie 隔离导入；`:app` 新增 `PanCredentialStoreTest`（Token 校验 / 序列化 / 加密落盘 / 写盘保序 / 不可解密密文保护）与 `LanzouShareFlowTest`（蓝奏直解入队与错误传播）。

### 仍需真机验收（Phase 2 边界）

- WebView 真实登录 UC / 天翼 / 移动页面并抓取 Cookie、Token 盘真实令牌续期与刷新写回；
- 蓝奏云真实分享页（多域名、有密码、失效、限流）解析与系统分享 / 剪贴板真机交互；
- 前台服务真机锁屏压测：Doze、厂商省电策略、网络切换、断网重连与通知权限拒绝场景；
- JVM 单测与 `MockWebServer` 仅验证协议解析、加密落盘、状态机与构建门禁，不能替代真实账号与真机端到端验证。

## 7. Phase 3（深度体验与桌面互通，已完成落地）

### 7.1 核心库交付

- **原生文件夹递归展开（`:core-driver`）**：新增 `FolderDownloadPlanner`（`FolderPlanOptions(maxDepth = 8, maxFiles = 500, maxPagesPerDir = 50)`），对任意 `PanDriver`（9 个目录型云盘 + `WebDavDriver`）执行 BFS 递归遍历：完整游标翻页、`visitedDirKeys` 防环、每页 `ensureActive()` 协作取消、`relativeSubdir` 以根文件夹名开头（如 `Course/Week1`）且逐段消毒过滤 `../`、绝对路径与非法字符；返回 `FolderDownloadPlan(rootName, items, totalBytes, skippedDirectories, skippedDirectoryPaths, directoriesScanned, truncatedByLimit, truncationReason)` 并支持 `onProgress(dirsScanned, filesFound)`；不可浏览驱动统一抛出 `DriverError(UNSUPPORTED, retryable = false)`。
- **相对子目录导出（`:core-model` / `:core-download`）**：`DownloadTask` 与 `EnqueueDownloadRequest` 追加默认 `null` 的 `relativeSubdir`（100% 兼容旧 JSON 与既有调用）；`DownloadFileNames.sanitizeRelativeSubdir` 逐段过滤空段/`.`/`..`/非法字符并限制 8 段 × 80 字符；`DownloadExportManager` 在 API 29+ 将 `MediaStore.Downloads.RELATIVE_PATH` 设为 `Download/LinkSwift/<sanitizedSubdir>`，API 26–28 在 `LinkSwift` 下创建同名子目录并做 canonical 越界校验，为空时保持 `Download/LinkSwift`；`DownloadExporter.export(taskId, rawFileName, relativeSubdir)` 提供默认兼容重载，`DownloadManager` 入队/载入/导出全链路透传与重新消毒。
- **双端无密配置双向互通（`:core-auth`）**：`PortableSettingsCodec` 对照 `desktop/src/main/store/portable-backup.ts` 的真实 Schema（`schemaVersion: 1` / `exportedAt` / `appVersion` / `config` / `webdavMounts` / `ledger`）重写：导出同时写入桌面可解析的 `config`（默认线程、并发上限、全局限速、专注模式与专注限速、主题、自适应并发、剪贴板检测、完成提醒）与 `webdavMounts`，并保留 Android 扩展段 `androidSettings`（含 `wifiOnly`）；导入自动识别桌面备份、新版 Android（`androidSettings` + `config`）与旧版 Android（`settings`）三种 JSON，WebDAV 地址经 `SensitiveData.scrubUrl` + `WebDavPath` 规范化剥离内嵌凭据与敏感查询参数，`planWebDavImport` 对同源同根挂载设置 `keepExistingPassword = true` 保留本机已加密密码；导出严禁出现 Cookie / Token / WebDAV 密码 / URL 凭据或相关字段名。
- **应用内更新检查（`:core-model` / `:core-driver`）**：`SemVer` 严格解析 `v2.0.0` / `2.1.0-beta.1` / `1.0.0-phase2-debug` 等版本并实现 SemVer 2.0.0 优先级比较；`AppUpdateChecker` 仅访问 `https://api.github.com/repos/MomoDaviluke/LinkSwift/releases/latest`，不携带任何 GitHub Token，结果分为 `UpToDate` / `UpdateAvailable` / `NoReleaseYet` / `Failed`，对 `html_url` 与 `.apk` 资产链接做精确 GitHub 主机白名单校验，失败文案固定脱敏并带内存缓存（默认 10 分钟，支持 `forceRefresh` 与 `clearCache()`）。
- **Release R8 / 签名配置（`:app`）**：`build.gradle.kts` 仅在环境变量或本机 `local.properties` 提供完整 keystore/alias/密码四项时注入 release 签名，否则产出 `app-release-unsigned.apk`（约 1.80 MiB）；release 开启 `isMinifyEnabled` + `isShrinkResources`，`proguard-rules.pro` 仅保留 kotlinx.serialization 生成代码、manifest 组件、Parcelable `CREATOR` 与 Android Keystore 边界，不含全包 keep 规则。

### 7.2 `:app` Stage 2 UI 接线

- **`AppContainer`**：实例化 `folderDownloadPlanner`（共享 `FolderDownloadPlanner` 单例）与 `appUpdateChecker = AppUpdateChecker(currentVersion = appVersionName)`；`appVersionName` 通过 `PackageManager` 安全读取已安装 `versionName`（失败回退 `2.0.0`），不依赖 `BuildConfig`。
- **`MainViewModel`**：新增 `FolderPlanUiState` 状态流（`Idle` / `Scanning(folderId, folderName, dirsScanned, filesFound)` / `Completed(FolderDownloadSummary)` / `Failed`）、`downloadFolder(driverId, folder)`（防重复提交、`cancelFolderDownloadPlan()` 取消、`Dispatchers.IO` 展开、逐文件透传 `relativeSubdir` 与 `sourceRef(fileId)` 支持 403/410 自动续链，空目录提示「该文件夹内没有可下载文件」，摘要如实展示入队文件数/总大小/截断与跳过目录提示）；新增 `UpdateCheckUiState` 状态流、`checkForUpdate(forceRefresh = false)`（`Dispatchers.IO`，不阻塞主线程）与 `enqueueUpdateApk(apkUrl, tagName)`（再次校验 GitHub 白名单后以 `PanId.DIRECT` 多线程入队并切到下载中心）；导入无密配置时输出来源（桌面端 Desktop / Android 备份）、变更设置项、WebDAV 更新/新增/跳过数量并说明本机加密密码已自动保留。
- **`DrivesTab`**：目录浏览的文件夹行可点击进入子目录，同时右侧提供「下载文件夹」按钮；扫描期间顶部展示「已扫描目录数 · 发现文件数」轻量进度条与「取消」按钮，按钮禁用防重复点击，完成/失败摘要以可关闭卡片展示。
- **`SettingsTab`**：无密配置卡片升级为「双端无密配置互通（兼容 LinkSwift Desktop JSON）」，明确只迁移安全配置、绝不含 Cookie/Token/密码；新增「关于与版本更新」卡片，展示当前版本（`2.0.0`）、检查更新按钮，并按结果渲染 `UpToDate` 已是最新、`NoReleaseYet` 友好提示、`UpdateAvailable` 版本号/说明摘要/Release 页面外链按钮/「下载新版 APK」一键入队按钮、`Failed` 脱敏错误与重试按钮。
- **`LinkSwiftRoot`**：收集 `folderPlanState` / `updateCheckState` 并下发；打开 Release 页面前用应用侧白名单再次校验 `releasePageUrl` 后通过 `ACTION_VIEW` 交给浏览器。

### 7.3 Phase 3 验证与交付摘要

- **核心库单测**：`SemVerTest` 16/16、`AppUpdateCheckerTest` 26/26、`FolderDownloadPlannerTest` 9/9、`DownloadFileNamesTest` 6/6、`DownloadManagerTest` 9/9、`PortableSettingsCodecTest` 6/6（覆盖真实桌面端 JSON 导入并保留本机加密密码、Android 导出满足桌面 Schema 且无密钥字面量、旧版 Android JSON 兼容）。
- **`:app` 新增单测**：`FolderDownloadFlowTest` 覆盖多层嵌套入队、空目录提示、截断与跳过目录提示、逐文件 `relativeSubdir`/`sourceRef` 透传、部分/全部解析失败计数、非云盘不附 `sourceRef` 与不可浏览驱动报错；`UpdateCheckFlowTest` 覆盖 `Idle → checking → result` 状态流转、四种 `AppUpdateCheckResult` 渲染、异常脱敏降级、取消重置、Release 说明摘要截断、APK/Release 页 URL 白名单与 APK 文件名消毒；`PortableConfigFeedbackTest` 覆盖桌面/Android 来源反馈、设置变更清单与加密密码保留说明；`AppVersionTest` 逻辑覆盖 `-debug` 后缀展示剥离与回退。
- **全量门禁**：在 `android/` 配置 JDK 21 后依次真实执行 `gradlew.bat testDebugUnitTest test --rerun-tasks --console=plain`、`:app:lintDebug`、`:app:assembleDebug`、`:app:assembleRelease`；全 5 模块共 248 个单测全部通过（`:core-model` 31、`:core-auth` 24、`:core-download` 37、`:core-driver` 109、`:app` 47），`lintDebug` 0 Error / 10 Warning / 1 Hint（均为既有告警项），产出 `app-debug.apk`（约 12.95 MiB）与 `app-release-unsigned.apk`（约 1.80 MiB）。
- **仍需真机验收（Phase 3 边界）**：真实网盘文件夹递归展开与批量入队下的限流/续链体验、GitHub Releases 真实发布与新版本 APK 下载安装、桌面端 ↔ Android 端真实备份文件互导、Release 签名构建在 CI/本机的安全密钥注入流程。

### 7.4 后续体验增强（Phase 4 候选）

- 下载完成通知细化、归档管理、任务排序与资源账本；
- 二维码生成 / 扫描导入配置与桌面端共享协议回归样例；
- 桌面端与 Android 端同步下载记录/断点续传的更多互通能力。

## 8. 关键风险与应对

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| 网盘接口或 Cookie 名称变化 | 驱动认证 / 列表失败 | 驱动全部接受注入 `baseUrl` / client，以桌面端为基线并保留 `MockWebServer` 契约测试快速回归 |
| WebView 全局 Cookie 残留 | 多盘串号、凭据泄露 | 进入即清理、导入后立即清理全局 Cookie 与 WebStorage；`PanCookieJar` 按 `panId` 只读本分区 |
| Android 后台限制 | 长下载被系统冻结 | `ForegroundService(dataSync)` + 常驻通知 + 按需 WakeLock/WifiLock，并提供电池优化白名单引导 |
| 续传元数据损坏 | 重复下载或文件损坏 | `.meta.json` 临时文件 + 原子替换；校验总大小 / ETag，不匹配则自动重新开始；完成前可选 SHA-256 |
| 日志泄露凭据 | 安全风险 | 诊断日志写入前统一经过 `SensitiveData` 脱敏；异常消息固定文案，不拼接 URL / Header / Token |
| 大文件导出失败 | 已完成下载丢失 | 保留 staging `.part` 与 `.meta.json`，导出失败可重试；导出成功后再清理 |
