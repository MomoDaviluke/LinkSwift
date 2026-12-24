# LinkSwift Desktop v2.0 — 全 10 盘原生统一文件台与体验补全交接文档

- **日期**：2026-12-24
- **分支**：`dev`（基线提交 `2a83310` + 本轮 v2.0 体验补全未提交增量；根目录 `（改）网盘直链下载助手.user.js` 原有改动保持未动，未执行 `git push`）
- **规格文档**：
  - [2026-12-24-linkswift-native-v2-design.md](../specs/2026-12-24-linkswift-native-v2-design.md)
  - [2026-12-24-linkswift-v2-completion-design.md](../specs/2026-12-24-linkswift-v2-completion-design.md)
- **实施计划**：
  - [2026-12-24-linkswift-native-v2.md](../plans/2026-12-24-linkswift-native-v2.md)
  - [2026-12-24-linkswift-v2-completion.md](../plans/2026-12-24-linkswift-v2-completion.md)

---

## 1. 完整架构与功能总览

LinkSwift Desktop v2.0 已完成全 10 大网盘原生 `PanDriver` 覆盖与核心体验补全：

1. **全 10 盘 + WebDAV 原生 `PanDriver` 插件架构（`desktop/src/main/drivers/`）**
   - 全部 10 大网盘（**百度、夸克、UC、阿里、123、天翼、移动、迅雷、光鸭、蓝奏云**）及通用 **WebDAV / OpenList(AList) / NAS**（最多 16 个挂载点）均已接入 `DriverRegistry`，日常浏览与下载 **0 `WebContentsView`**，顶栏保留一键「网页兼容」兜底与「切回原生」。
   - 凭据经主进程 `DriverAuthStore` / `WebDavMountStore`（Electron `safeStorage`）加密存储，绝不透出给渲染层、日志、台账、`downloads.json` 或 `.meta.json`。
   - 一次性按需登录窗（`auth-window.ts`）单飞隔离，捕获 OAuth Token / Cookie / 凭据后自动销毁窗口。

2. **全盘 403/410 自动续链（`driver-link-refresh.ts` + `link-refresh.ts` + `pan-acceleration.ts`）**
   - `BaiduLinkRefreshProvider` + 通用 `DriverLinkRefreshProvider` 覆盖全部 9 个目录型云盘原生驱动（百度、夸克、UC、阿里、123、天翼、移动、迅雷、光鸭）。
   - `sanitizeDownloadSourceRef` 按网盘校验 `fileId`（百度保持严格 `/^\d{1,24}$/`）。
   - 续链时启用 `replaceHeaders: true` 完整替换请求头防止 `Cookie`/`Authorization` 跨 CDN 泄露；新链不含镜像时显式传入 `mirrorUrls: []` 清除旧过期镜像；拒绝带嵌入凭据或控制字符的刷新 URL 并上限 16 个镜像。

3. **专注 / 游戏模式一键限速（`config-store.ts` + `TopBar.tsx` + `SettingsView.tsx` + 托盘）**
   - 新增 `focusModeEnabled`（默认 `false`）与 `focusModeSpeedLimitBps`（默认 `2 MiB/s`，范围 `64 KiB/s`–`1024 MiB/s`）。
   - 主进程通过 `resolveEffectiveSpeedLimitBps(config)` 计算实际生效限速，开启时绝不覆盖用户原常规 `speedLimitBps`，关闭即精准恢复。
   - 顶栏按钮、系统托盘菜单与设置页双向实时同步（`app:config-changed`）。

4. **无密配置与台账导入导出（`portable-backup.ts` + `ipc.ts` + `SettingsView.tsx`）**
   - 导出版本化 JSON（`schemaVersion: 1`），严格剥离 Aria2 `secret`、BitComet `password`、ABDM `apiKey`、WebDAV 密码、`idm.exePath`、`localPath` 及所有 URL 嵌入凭据与敏感查询/Hash 参数。
   - 导入通过单句柄 `open()` 有界分块读取（上限 `4 MiB` 防 TOCTOU），绝不导入 `idm.exePath`，拒绝 UNC/设备/相对路径防 Windows SMB NTLM 泄露；仅对同源同端点保留本机既有外部下载器密钥，WebDAV 合并严格保留本机加密密码；非校验错误仅返回固定安全提示。

---

## 2. 实测验证与独立审查证据（2026-12-24 17:03 实测）

| 检查项 | 结果 | 证据 |
|---|---|---|
| 独立纯净子代理全分支审查 | **VERDICT: PASS** | 初审发现 6 项（2 高危 / 2 中危 / 2 低危）并全部修复补测，复审 **PASS** |
| `npm run typecheck` | **PASS (exit 0)** | `tsconfig.node.json` & `tsconfig.web.json` 零报错 |
| `npm test` | **PASS (exit 0)** | **55 test files, 653/653 tests passed** |
| `npm run build` | **PASS (exit 0)** | 主进程、preload 与渲染层构建通过 |
| `npm run test:desktop`（真实 Electron 离线验收） | **PASS (exit 0)** | 完整通过冷启动聚合台、暂停、重启精确偏移续传、410 换链、404 重试、SHA-256 与千任务虚拟滚动验收（`scrollP95: 17ms`） |
| Windows 免安装便携版打包 | **PASS (exit 0)** | 已清理 `desktop/release/` 历史调试残留，产出 [LinkSwift-Desktop-2.0.0-portable.exe](../../../desktop/release/LinkSwift-Desktop-2.0.0-portable.exe)（`75,677,375 B`，SHA-256：`C3553BEEBD77934536B504B4B425299AB1F8330665F88F77CA4B46B0A8C45556`） |

---

## 3. 已知边界与待办

- **桌面旧进程占用提示**：打包完成时检测到桌面副本 `C:\Users\Administrator\Desktop\LinkSwift-Desktop-2.0.0-portable.exe` 正在运行而被文件锁占用，未强杀进程；关闭正在运行的旧便携版后，从 `desktop/release/LinkSwift-Desktop-2.0.0-portable.exe` 覆盖替换即可。
- **真实外网实机冒烟**：10 个网盘的真实外网登录回调、风控验证码与直链域名变化需用户实机登录账号验证；若遇风控或接口变更，顶栏可一键切入「网页兼容」模式兜底。
- **根目录 `.user.js` 与远端推送**：根目录 `（改）网盘直链下载助手.user.js` 既有本地改动保持未动；本地 `dev` 分支改动尚未执行 `git commit` / `git push`。
