# LinkSwift 跨端开发交接计划（2026-12-26）

- **交接时间**：2026-12-26 03:26 (+08:00)
- **目标仓库**：`LinkSwift`（本地 `dev` 工作区 `C:/Users/Administrator/Desktop/link/LinkSwift`，远端仅 `origin = https://github.com/MomoDaviluke/LinkSwift.git`，无 `upstream`）
- **当前 HEAD**：`e706c6154b6cecc7cde305e90807a9ed9dddef4d`（短 hash `e706c61`，与 `origin/dev` 同步 `0/0`）

---

## 一、本轮已完成基线（已验收通过）

### 1. Desktop Batch 1（已提交并仅推送个人库 + 桌面便携版交付）
- **提交**：`e706c61` — `fix(desktop): 收口 Vitest 并发稳定与凭据安全加密，对齐 UC 并发并补充 CI`（19 files, `+1802 / -131`）
- **核心落地**：
  - `desktop/vitest.config.ts`：`pool: 'forks'` + `singleFork: true` 彻底消除 Windows 默认 `npm test` 的 `ERR_IPC_CHANNEL_CLOSED`；
  - `desktop/scripts/bench-gigabit.mjs`：按场景前置算 SHA-256 + 诊断字段（未降低 300/120 MiB/s 与 P99<15ms 门槛）；
  - `desktop/src/main/store/`：统一 `secret-codec.ts`（`safeStorage` 加密 + 按 scope 去重脱敏告警），覆盖 `baidu_access_token`、对象型 `quark_social_token`、camelCase 与 `setting_*_rpc` 键、`aria2[].secret` / `bitcomet.password` / `abdm.apiKey`，支持旧明文与历史 `plain:` 自动升级 `enc:`，锁定态保护不可解密密文（按 Aria2 `id + endpoint` 建键）；
  - UC 默认自适应并发上限对齐夸克至 `48`（未臆测 UC 线上 `sp=` 字段）；
  - 新建 `.github/workflows/desktop-ci.yml`（`windows-latest` + Node 20，PR-only `cancel-in-progress`）。
- **验证证据**：二轮独立盲审 `APPROVE`；`typecheck` exit 0、`npm test` 3/3 exit 0（57 文件 / 729 例）、`test:desktop` exit 0、`bench-gigabit` 2/2 ALL PASS（A `383.96/387.57`、B `152.71/152.66`、C `55.63/55.91`、P99 `11.38/11.23 ms`）、`npm run build` exit 0。
- **桌面交付产物**：
  - `LinkSwift-Desktop-2.0.0-portable.exe`（`75,680,569 B` / `72.17 MiB`，SHA-256 `15979377DBB3B3334D493C6065422C73064CFA305B96D6581379E9FED293A308`，与 `desktop/release/` 逐字节一致）；
  - 桌面另留有 2026-12-25 旧版 `LinkSwift.exe`（未擅自覆盖/删除，待确认是否替换）。

### 2. Android Phase 1 MVP（已在工作区落地并获二轮独立盲审 `APPROVE`，尚未 commit/push）
- **选定架构**：**Kotlin + Jetpack Compose 纯原生 5 模块**（位于 `android/`，规划文档 `docs/superpowers/plans/2026-12-26-linkswift-android-plan.md`）
  - `:core-model`（纯 JVM）：`PanId`（10 盘 + WebDAV + Direct）、`PanDriver` 契约、错误码、`ShareLinkParser`；
  - `:core-auth`：Android Keystore AES-256-GCM（双重检查锁）、`IsolatedCookieStore`（按 `panId` 分区加密 V2 + 锁定密文保留）、`PanCookieJar`、`DriverAuthStore`、`WebDavMountStore`、`PortableSettingsCodec`；
  - `:core-download`：自适应并发、令牌桶限速 + 专注模式、`FileChannel` 分片写 + Work Stealing + `.meta.json` 原子断点续传 + 403/410 自动续链（`refreshEpoch` 去重）+ SHA-256 校验；Android 14/15 `DownloadForegroundService(dataSync)`（含 Android 15 `onTimeout` 与 `ACTION_STOP` 契约）+ `DownloadExportManager`（`staging` 随机写 + `MediaStore.Downloads` 原子导出到 `Download/LinkSwift`）；
  - `:core-driver`：`DriverRegistry`、`DriverLinkRefresher`、4 个 Phase 1 驱动（`DirectLinkDriver`、`WebDavDriver` 防 XXE/路径穿越、`QuarkDriver` 对齐 `__puus`/`sp=`、`BaiduDriver` 对齐 `access_token`）；
  - `:app`（Compose Material 3）：网盘台、下载中心、设置页、夸克一次性认证 WebView（等齐全部必需 Cookie 后自动导入并清空全局 `CookieManager`/`WebStorage`）、百度 `access_token` 授权弹窗、系统分享 `ACTION_SEND` + 前台剪贴板去重 Sheet、`network_security_config.xml`（23 个云盘域名强制 HTTPS）。
- **本机工具链**：
  - `JAVA_HOME = C:\Users\Administrator\AppData\Local\Android\jdk-21\jdk-21.0.12.1+1`（需放 `PATH` 前端）
  - `ANDROID_HOME = C:\Users\Administrator\AppData\Local\Android\Sdk`（`compileSdk = 36`、`targetSdk = 35`、`minSdk = 26`、Gradle 9.x Wrapper）
- **质量把关与实测证据**：
  - 第一轮盲审拦下 1 P0（`DownloadManager` `cancelRequested.remove(id) != null` 恒真导致暂停删进度变取消）+ 5 P1 + 6 P2，全部返工修复后二轮独立复审 **`APPROVE`**；
  - `.\gradlew.bat testDebugUnitTest test`：**5 模块、20 测试套件、96/96 全过**（`core-model 14 / core-auth 20 / core-download 29 / core-driver 18 / app 15`，`--rerun-tasks` 与独立复审双跑 `exit 0`）；
  - `.\gradlew.bat :app:lintDebug`：`exit 0`（0 Error / 9 低风险 Warning / 1 Hint）；
  - `.\gradlew.bat :app:assembleDebug`：`exit 0`，产物 `android/app/build/outputs/apk/debug/app-debug.apk`（`13,483,008 B` / `12.86 MiB`）；
  - `git status -uall --short`：97 个未跟踪文件全部在 `android/**` 与规划文档，`desktop/**`、`.github/**` 与根目录零改动，未 commit/push。

---

## 二、待实机/真机验证边界（离线测试无法替代）

### Android 真机冒烟清单
1. 安装 `app-debug.apk` 到真机（`adb install` 或复制到桌面传手机）；
2. **夸克**：WebView 登录 → 自动检测 `__puus` 导入隔离分区并清全局 Cookie → 目录浏览 → 大文件多线程下载 → 检查 `sp=` 限速诊断提示；
3. **百度**：点击网盘台/分享页「百度授权」弹窗录入 `access_token` → 目录浏览 → 文件下载；
4. **下载引擎 & 前台服务**：下载中点「暂停」与通知栏「暂停/继续」确认不断流、不丢进度；锁屏持续下载确认 Android 14/15 `dataSync` 前台服务正常保活；完成后确认文件正确导出到公共 `Download/LinkSwift`；
5. **分享与剪贴板**：从微信/浏览器点「分享 → LinkSwift」与切回前台剪贴板检测；
6. **WebDAV**：挂载测试服务器，校验目录列举、下载与重启后加密密码恢复。

### Desktop 真机收口清单
1. 双击新版 `LinkSwift-Desktop-2.0.0-portable.exe` 实机启动，确认旧 `config.json`/`gm-store.json` 凭据自动加密迁移无丢数据；
2. 真实网盘账号（夸克/UC/百度等）登录、重启保活、并发与 `sp=` 提示核查；
3. 在 GitHub 个人库查看 `desktop-ci.yml` 远端首次运行状态；
4. 决定是否将桌面旧版 `LinkSwift.exe` 替换为新版。

---

## 三、明早建议推进顺序（按优先级）

1. **Step 1（立即收口 Android Phase 1）**：将 `app-debug.apk` 放到桌面 / 真机安装冒烟；确认没问题后将 `android/**` + 规划与交接文档提交到 `dev` 并**仅推送至 `origin`（`MomoDaviluke/LinkSwift`）**。
2. **Step 2（Android Phase 2 — 全盘齐备 + CI）**：
   - 迁移剩余 8 个网盘驱动（UC、阿里、123、天翼、移动、迅雷、光鸭、蓝奏云）到 `:core-driver`；
   - 补齐蓝奏云及高频网盘原生分享页解析；
   - 新建 `.github/workflows/android-ci.yml`（跑全量单测 + `lintDebug` + `assembleDebug`）；
   - 顺带补上二轮复审记录的 2 个非阻断小优化（`DownloadManager.pause` 极窄启动窗口兜底、`SettingsRepository.persistScope` 在 `AppContainer.shutdown()` 关闭）。
3. **Step 3（Android Phase 3 / Desktop Batch 2 — 深度能力与双端互通）**：
   - 双端补齐原生文件夹递归下载；
   - 手机 ↔ 桌面无密 JSON 配置互通导入导出；
   - 应用内更新检查 + Android Release 签名配置。

---

## 四、不可违反的协作与工程红线
- **远端红线**：只推个人库 `origin`（`MomoDaviluke/LinkSwift`），严禁向任何上游仓库推送；
- **根目录红线**：根目录旧油猴脚本、根 `package.json`、`eslint.config.mjs` 保持只读，未经明确许可不改；
- **冻结项红线**：严禁实施 `docs/superpowers/plans/2026-12-23-baidu-speed-bypass-next-plan.md` 中的百度非会员限速绕过实验；
- **协作分工**：`sora` 只做详细计划、拆分、把关与汇报，具体代码由本地桌面 `dsh`（`DeepSeek V4.1 Flash 1214`，`--effort high`）执行，支持清晰模块隔离下多开并行 `dsh`，每批交付前必须过独立盲审复核；未经哥哥同意不擅自更换模型。
