<div align="center">

<img src="desktop/resources/icon.png" alt="LinkSwift Logo" width="88" height="88" />

# LinkSwift Desktop & Android

**在 Windows 与 Android 上管理 10 个网盘和 WebDAV 下载，随时暂停、继续，查看每个任务的速度和进度。**

[**下载 LinkSwift-Desktop-2.0.0-portable.exe**](https://github.com/MomoDaviluke/LinkSwift/releases/latest/download/LinkSwift-Desktop-2.0.0-portable.exe) · [更新记录](https://github.com/MomoDaviluke/LinkSwift/releases/latest) · [SHA-256 校验文件](https://github.com/MomoDaviluke/LinkSwift/releases/latest/download/SHA256SUMS.txt)

Windows 10 / 11 x64（桌面免安装）　·　Android 8.0+ / API 26+　·　个人维护分支

</div>

![LinkSwift 下载中心，展示传输速度、文件进度和任务操作](docs/images/download-center.png)

*图中为离线测试任务，速度和文件名均为示例。*

## 开始使用

1. 从本仓库的 [发布页](https://github.com/MomoDaviluke/LinkSwift/releases/latest) 下载 `LinkSwift-Desktop-2.0.0-portable.exe`，双击启动。更新时先从系统托盘退出旧版，替换程序即可。
2. 选择网盘并登录，或按 `Ctrl + K` 粘贴分享链接或 HTTP 直链。使用 WebDAV 时，可以连接 NAS 或 OpenList（AList）。
3. 在下载中心查看任务。点击文件名展开详情，可查看实际连接数、目标并发、估算的单连接均速和重试次数。

当前便携版为 **2.0.0 修订版 4**，未做代码签名。可在下载目录用 PowerShell 执行 `Get-FileHash .\LinkSwift-Desktop-2.0.0-portable.exe -Algorithm SHA256`，与发布页的校验文件比对。

## 本次更新

| 操作 | 结果 |
| --- | --- |
| 暂停后继续 | 源站支持分段请求且文件未变时，从已有进度续传。 |
| 关闭网页“增强下载”弹窗 | 桌面端自动接管的任务会暂停。到「下载中心 → 已暂停」点「继续」即可。 |
| 删除未完成任务 | 确认后停止下载，清理临时文件。只想稍后继续时请点「暂停」。 |
| 移除已完成任务 | 默认保留本地文件。要连同文件删除，需展开详情并单独确认。 |
| 查看已完成任务 | 显示全程均速和总耗时，含排队、暂停和重试。 |

- **自适应并发**　速度稳定后定期试加连接，收益不足时回退。遇到请求过多、连接重置等情况会降低并发。
- **夸克与 UC**　隔离网盘登录状态，修复过早结束授权的问题。夸克链接中的 `sp` 参数只作为限速提示。
- **断点与续链**　支持 HTTP Range 分片、多镜像及动态分配。支持自动续链的原生任务遇到 403 或 410 时会尝试获取新链接。
- **专注模式**　可从顶栏、托盘或设置页限制下载带宽。关闭后恢复原有限速。
- **配置迁移**　支持导出配置和资源台账。密码、登录凭据及本机下载路径不随备份迁移。
- **原生文件夹递归下载（Desktop · 新增）**　目录列表的文件夹行新增「下载文件夹」按钮，可递归展开整个文件夹并按相对子目录映射到本地下载目录批量入队；默认安全上限为 8 层目录、500 个文件、单目录 50 页，具备防目录循环、路径段消毒、展开进度提示与中途取消。文件夹内文件同样透传网盘来源引用，支持 403/410 自动续链。
- **应用内版本更新检查（Desktop · 新增）**　设置页「关于 LinkSwift Desktop」内置「检查更新」，从 GitHub Releases 获取最新版本并与当前版本进行 SemVer 比较，展示更新说明摘要与发布页入口；结果内存缓存 10 分钟并支持强制刷新，仅允许白名单 GitHub HTTPS 链接，不携带任何令牌，也不会静默下载或覆盖当前程序。
- **双端无密配置互通（Desktop ↔ Android）**　桌面端导出的无密配置 JSON（`schemaVersion` / `exportedAt` / `appVersion` / `config` / `webdavMounts` / `ledger`）可被 Android 端直接识别并导入；Android 端在兼容字段之外附加 `androidSettings` 扩展段，导入桌面备份时保留本机已加密的 WebDAV 密码与 Android 专属设置，导出内容绝不含 Cookie、Token、WebDAV 密码或 URL 内嵌凭据。

> 本仓库是 [hmjz100/LinkSwift](https://github.com/hmjz100/LinkSwift) 的个人维护分支。请仅下载有权访问的文件。实际速度受源站、账号权益、网络和磁盘影响，客户端不绕过服务端限速。

## 网盘原生能力矩阵

| 网盘 / 协议 | 原生驱动 | 认证方式 | 原生浏览与搜索 | 高速直链下载 | 403/410 自动续链 | 网页兼容兜底 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **百度网盘** | `baidu-driver` | OAuth 一次授权 | 支持 | 支持 | 支持 | 支持 |
| **夸克网盘** | `quark-driver` | 一次登录 Cookie | 支持 | 支持 | 支持 | 支持 |
| **UC 网盘** | `uc-driver` | 一次登录 Cookie | 支持 | 支持 | 支持 | 支持 |
| **阿里云盘** | `aliyun-driver` | 加密凭据 Token | 支持 | 支持 | 支持 | 支持 |
| **123 云盘** | `pan123-driver` | 加密凭据 Token | 支持 | 支持 | 支持 | 支持 |
| **天翼云盘** | `tcloud-driver` | Cookie + 签名换 Token | 支持 | 支持 | 支持 | 支持 |
| **移动云盘** | `mcloud-driver` | Cookie + 签名鉴权 | 支持 | 支持 | 支持 | 支持 |
| **迅雷云盘** | `xunlei-driver` | 加密凭据 + 多镜像 | 支持 | 支持 | 支持 | 支持 |
| **光鸭云盘** | `guangya-driver` | 加密凭据 Token | 支持 | 支持 | 支持 | 支持 |
| **蓝奏云** | `lanzou-driver` | 免登录分享解析 | 分享单文件/目录解析 | 支持 | — | 支持 |
| **WebDAV / AList / NAS** | `webdav-driver` | Basic Auth（`safeStorage`） | 支持（最多 16 挂载） | 支持 | — | — |

## LinkSwift Android 原生版（Kotlin + Jetpack Compose）

LinkSwift Android 原生版是独立的纯原生应用（`android/`，`minSdk = 26`、`targetSdk = 35`、`compileSdk = 36`、`versionName = "2.0.0"`），使用 Kotlin + Jetpack Compose Material 3 实现，与桌面端共享相同的协议基线与安全边界，不使用 WebView 套壳或跨端桥接框架。

### 五模块架构

| 模块 | 职责 |
| --- | --- |
| `:core-model` | 纯 Kotlin/JVM 零 Android 依赖：`PanId`（10 大网盘 + WebDAV + 直链）、`PanDriver` 契约、`DownloadTask` / `AppSettings`、`SemVer`、`ShareLinkParser`、`SensitiveData` 脱敏工具 |
| `:core-auth` | Android Keystore `AES-256-GCM` 凭据加密（`SecretCipher` / `SecretCodec` / `AndroidKeystoreCipher`）、每盘独立分区 Cookie 隔离（`IsolatedCookieStore` / `PanCookieJar`）、`DriverAuthStore`、`WebDavMountStore`（最多 16 挂载）、双端无密配置编解码 `PortableSettingsCodec` |
| `:core-download` | `ChunkedDownloadEngine` 多线程分片断点续传、`AdaptiveConcurrencyController` 自适应并发、`TokenBucketRateLimiter` 全局限速/专注限速、`DownloadForegroundService(dataSync)` 前台服务、`DownloadExportManager` 导出（API 29+ `MediaStore.Downloads`，API 26–28 公共下载目录），支持 `Download/LinkSwift/<相对子目录>` 导出与旧任务兼容 |
| `:core-driver` | `DriverRegistry`、`DriverLinkRefresher`（9 个目录型云盘 403/410 自动续链）、全 10 盘 + `WebDavDriver` + `DirectLinkDriver`、原生文件夹递归展开器 `FolderDownloadPlanner`、应用内更新检查 `AppUpdateChecker` |
| `:app` | MainActivity + PanAuthActivity + Compose UI + `MainViewModel` + `StateFlow` + 手动依赖容器 `AppContainer`；一次性 WebView 登录（抓取 Cookie 后立即清空全局会话）、系统分享 `ACTION_SEND`、前台剪贴板检测、下载中心、设置/更新/双端配置反馈界面 |

### 已落地能力

- **全 10 大网盘 + WebDAV + HTTP(S) 直链 + 蓝奏云原生分享直解**：百度、夸克、UC、阿里云盘、123 云盘、天翼云盘、移动云盘、迅雷云盘、光鸭云盘、蓝奏云共 10 个云盘全部原生驱动接入；安卓端蓝奏云仅支持免登录单文件分享链接直解，桌面端另支持分享目录解析（支持提取码与多域名），WebDAV 支持 Basic Auth 与多挂载点（最多 16 个），HTTP(S) 直链直接校验入队。
- **凭据与隐私安全**：Cookie / Token / WebDAV 密码落盘前经 `SecretCodec` 加密（Android Keystore AES-256-GCM，不可用时按 scope 去重告警）；每个网盘使用独立 Cookie 分区与独立 `OkHttpClient`；日志、异常、无密配置与导出文件均统一脱敏，不打印或携带 Cookie、Token、密码原文及 URL 内嵌凭据。
- **多线程分片下载与系统集成**：Range 分片并发、断点续传（`.part` + 原子 `.meta.json`）、慢分片拆半窃取、403/410 自动续链、429/连接重置退避、自适应并发与全局限速/专注限速、仅 Wi-Fi 下载；下载活跃时由 Android 14/15 `ForegroundService(dataSync)` 配合按需 `WakeLock` / `WifiLock` 保活，完成后经 `MediaStore` 原子导出到公共下载目录。
- **原生文件夹递归下载**：`FolderDownloadPlanner` 对任意可浏览驱动（9 个目录型云盘 + WebDAV）执行 BFS 递归遍历：完整游标翻页、已访问目录防环、每页协作取消、路径逐段消毒（过滤 `..`/绝对路径/非法字符）、安全上限（8 层目录 / 500 文件 / 单目录 50 页）与进度回调；`FolderDownloadPlan` 结果按 `relativeSubdir`（如 `Course/Week1`）批量入队并透传 `sourceRef(fileId)` 支持自动续链，导出时自动创建 `Download/LinkSwift/Course/Week1` 子目录。目录浏览页文件夹行提供「下载文件夹」按钮、扫描进度条与取消按钮，空目录/截断/跳过目录如实提示。
- **系统分享与剪贴板**：注册 `ACTION_SEND`（`text/plain`）接收微信/贴吧/论坛分享文案，解析网盘链接、提取码与直链；应用回到前台时按设置检测剪贴板并去重提示，蓝奏云分享文案可直接解析入队。
- **手机 ↔ 桌面无密配置双向互通**：导出桌面端可识别的标准无密 JSON（`schemaVersion` / `exportedAt` / `appVersion` / `config` / `webdavMounts` / `ledger`）并保留 `androidSettings` 扩展段；导入自动识别桌面备份、旧版 Android（`settings`）与新版 Android（`androidSettings` + `config`）三种结构，映射并发/线程、限速、专注限速、主题、自适应并发等设置；WebDAV 挂载按地址和根目录匹配，用户名相同才合并并保留本机密码，账号冲突时跳过并计数，URL 清洗剥离内嵌凭据与敏感查询参数；纯桌面备份不会覆盖 Android 专属的 `wifiOnly` 等本机设置。
- **应用内版本更新检查**：`SemVer` 严格解析版本并按 SemVer 2.0.0 比较；`AppUpdateChecker` 仅访问 `https://api.github.com/repos/MomoDaviluke/LinkSwift/releases/latest`，不发送任何 GitHub Token，`html_url` 与 `.apk` 资产链接强制 GitHub HTTPS 主机白名单；结果分为 `UpToDate` / `UpdateAvailable` / `NoReleaseYet` / `Failed`（错误文案固定脱敏），内存缓存 10 分钟并支持强制刷新；设置页展示当前版本、检查更新、新版本说明摘要、「打开 Release 页面」与（通过白名单复验后）「下载新版 APK」多线程入队。
- **Android CI 与本地构建**：`.github/workflows/android-ci.yml` 在 `ubuntu-latest` + JDK 21 下执行全模块单测、`:app:lintDebug` 与 `:app:assembleDebug`（最小 `contents: read` 权限，不触碰桌面 CI）；Release 签名通过环境变量或本机 `android/local.properties` 安全注入（密钥文件不入库），未配置时产出 `app-release-unsigned.apk`。

### Android 构建与验证命令

> 环境要求：JDK 21、Android SDK（`compileSdk = 36` / Build Tools 36.0.0）；以下命令在 `android/` 目录执行。

```powershell
# 配置 JDK 21（按本机安装路径调整）
$env:JAVA_HOME='C:\Users\Administrator\AppData\Local\Android\jdk-21\jdk-21.0.12.1+1'
$env:Path="$env:JAVA_HOME\bin;$env:Path"

# 全模块单元测试（含 MockWebServer 协议契约）
.\gradlew.bat testDebugUnitTest test --console=plain

# Android Lint（0 Error 门禁）
.\gradlew.bat :app:lintDebug --console=plain

# 构建 Debug APK 与 Release APK（未配置签名时为 unsigned）
.\gradlew.bat :app:assembleDebug --console=plain
.\gradlew.bat :app:assembleRelease --console=plain
```

构建产物位于 `android/app/build/outputs/apk/debug/app-debug.apk` 与 `android/app/build/outputs/apk/release/app-release-unsigned.apk`。

> **验证边界**：Android 端 5 个模块共 255 条 JVM 单元测试（协议解析、加密落盘、分片/续链状态机、文件夹展开、更新检查与 UI 状态流转）、`:app:lintDebug`（0 Error）以及 Debug / Release R8 构建已全部通过；WebView 真实网盘登录、锁屏/切后台前台服务保活、真实账号下的网盘下载与文件夹递归展开、MediaStore 在 Android 10–15 的导出以及 GitHub Release APK 下载安装仍需真机实网持续验收。本项目严格对齐桌面端协议基线，**不涉及任何百度网盘非会员限速绕过逻辑**。桌面端 60 个测试文件 783 条 Vitest 用例与 Electron 离线验收同样已通过，真实账号与真机/真网表现以实际环境为准。

---

## 桌面端架构概览

```mermaid
flowchart LR
  subgraph Renderer["Renderer Process (React 18 + Vite 6, Sandboxed)"]
    UI["HubView / NativeDriveView / DownloadCenter / SettingsView"]
  end

  subgraph Main["Main Process (Electron 34)"]
    IPC["Sandboxed IPC (handleMain + Redaction)"]
    REG["DriverRegistry (10 Cloud PanDrivers + WebDAV)"]
    AUTH["AuthWindowManager (One-Shot Isolated Login)"]
    STORES["Encrypted Stores (safeStorage) & Portable Backup"]
    REFRESH["LinkRefreshCoordinator (9-Pan Auto 403/410 Renewal)"]
    COMPAT["PanViewManager (Hibernating Compat-Web Fallback)"]
  end

  subgraph Worker["utilityProcess (Isolated Node Worker)"]
    ENGINE["DownloadManager + TaskRunner (Adaptive 64-Thread / Work Stealing / Rate Limiter)"]
  end

  UI <-->|"shell-preload.cjs"| IPC
  IPC --> REG
  IPC --> AUTH
  IPC --> STORES
  IPC --> COMPAT
  IPC <--> ENGINE
  REFRESH --> REG
  REFRESH --> ENGINE
```

---

## 安全与隐私设计

- **下载任务加密**　Windows 通过 Electron `safeStorage` 保护任务密钥，使用 AES-256-GCM 加密保存下载地址和鉴权头，支持重启续传。系统密钥不可用时，新任务只保存脱敏信息，已有密文保留。旧版已移除的凭据需要重新提供。
- **严格隔离与校验**：渲染层与共享层零 `node:*` 引用，所有 IPC 强制校验发送者与入参；网盘驱动按服务商策略校验直链，手动下载允许 HTTP(S)，拒绝 URL 内嵌凭据；WebDAV 零依赖 XML 解析器防 XXE 与路径穿越。
- **备份导入防护**：单句柄有界读取（上限 `4 MiB`），绝不导入外部可执行文件路径（`idm.exePath`），拦截 UNC/设备/相对路径防止 SMB 凭据探测。

---

## 快速开始（开发与构建）

> 环境要求：Node.js `>= 20`，Windows 10/11 x64（桌面打包）

```bash
# 1. 进入桌面端目录并安装依赖
cd desktop
npm ci

# 2. 启动本地开发模式
npm run dev

# 3. 运行类型检查、全量单元测试与真实 Electron 离线验收
npm run typecheck
npm test  # pretest 自动同步 vendor 资源
npm run build
npm run test:desktop

# 4. 打包 Windows 免安装便携版与安装版（产物位于 desktop/release/）
npm run pack:win
```

### 目录结构

```text
LinkSwift/
├── desktop/                     # LinkSwift Desktop v2.0 桌面端源码
│   ├── src/main/                # Electron 主进程、10 盘原生驱动、加密存储、下载引擎
│   ├── src/preload/             # 沙箱 Preload 桥接（shell-preload / pan-preload）
│   ├── src/renderer/            # React 18 原生工作台界面（2A 温润白瓷 / 曜石暗黑）
│   ├── src/shared/              # 跨进程共享类型、网盘元数据与加速策略
│   └── tests/                   # 60 个测试文件（783 条 Vitest 用例）+ Electron 离线验收
├── android/                     # LinkSwift Android 原生版（Kotlin + Jetpack Compose，5 模块）
│   ├── app/                     # Compose UI、MainActivity、MainViewModel、AppContainer、一次性登录 WebView
│   ├── core-model/              # 纯 Kotlin 模型 / PanId / PanDriver / SemVer / 脱敏工具
│   ├── core-auth/               # Keystore AES-GCM 凭据、Cookie 隔离、WebDAV 挂载、无密配置编解码
│   ├── core-download/           # 分片引擎、自适应并发、限速、前台服务、MediaStore 导出
│   └── core-driver/             # 全 10 盘 + WebDAV + 直链驱动、文件夹展开与应用内更新检查
├── .github/workflows/           # 独立 Android CI（单测 / lint / Debug 构建）
├── docs/superpowers/            # 设计规格、实施计划与阶段交接文档
└── （改）网盘直链下载助手.user.js  # 原版浏览器用户脚本（同时作为兼容模式内置脚本源）
```

---

## 浏览器用户脚本与上游致谢

本仓库同时保留了原版用户脚本 [（改）网盘直链下载助手.user.js](./（改）网盘直链下载助手.user.js)，供 Tampermonkey / ScriptCat 浏览器环境使用。

感谢以下开源项目与作者的卓越工作：
- 上游仓库：[hmjz100/LinkSwift](https://github.com/hmjz100/LinkSwift)
- 原版脚本：[syhyz1990/baiduyun](https://github.com/syhyz1990/baiduyun)（作者：油小猴）

---

## 开源许可

本项目遵循 **GNU Affero General Public License v3.0 or later ([AGPL-3.0](./LICENSE))** 开源协议。本项目完全免费开源，请勿用于商业倒卖。
