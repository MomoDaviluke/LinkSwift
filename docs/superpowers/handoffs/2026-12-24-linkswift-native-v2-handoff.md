# LinkSwift Desktop v2.0 — 原生统一文件台与 `PanDriver` 插件架构交接文档

- **日期**：2026-12-24
- **分支**：`dev`（仅本地工作树改动，未执行 `git commit` / `git push`，完整保留此前未提交工作）
- **规格文档**：[2026-12-24-linkswift-native-v2-design.md](../specs/2026-12-24-linkswift-native-v2-design.md)
- **实施计划**：[2026-12-24-linkswift-native-v2.md](../plans/2026-12-24-linkswift-native-v2.md)

---

## 1. 本轮架构重构总览

将 LinkSwift Desktop 从“侧边栏 + 网盘浏览器套壳”升级为**原生统一文件管理器 + 可扩展 `PanDriver` 插件架构 + 一次性按需登录窗 + 兼容网页按需兜底**：

1. **标准 `PanDriver` 插件架构与注册中心**
   - `desktop/src/main/drivers/{types,registry}.ts` 定义标准插件接口（`getAuthStatus`、`listDir`、`getDownloadLink`、`resolveShare?`、`logout?`），社区新增网盘或扩展解析器仅需新增单文件驱动并注册。
   - 首批 4 套原生驱动全面上线（日常浏览与下载 **0 `WebContentsView`**，彻底告别广告与油猴过时弹窗）：
     - **百度网盘 (`baidu-driver.ts`)**：官方 `xpan` 列表/搜索接口 + 复用 `BaiduLinkResolver` 与 `sourceRef` 自动续链；
     - **夸克网盘 (`quark-driver.ts`)**：PC API 目录/搜索/取链，严格限制下载直链白名单域与 `Cookie` 外发范围（仅 `.quark.cn` / `.uc.cn`）；
     - **蓝奏云 (`lanzou-driver.ts`)**：封装既有 `LanzouResolver`，原生解析单文件/多文件目录/加密分享，支持一键多选批量直进千兆引擎；
     - **通用 WebDAV / OpenList(AList) / NAS (`webdav-driver.ts` + `webdav-xml.ts` + `webdav-path.ts` + `webdav-store.ts`)**：零依赖 RFC 4918 `PROPFIND` XML 解析器（防 XXE、线性时间注释剥离、4 MiB 流式读取硬上限、跨源重定向零泄露、支持含 `%` 字面文件名与防多层编码穿越），最多支持 16 个自定义挂载点。

2. **一次性按需登录窗（`auth-window.ts`）**
   - 单飞防重开、沙箱隔离；百度 OAuth 仅接受 `https:` `baidu.com` 回调提取 token 写入 `GMStore` 后立即销毁窗口；夸克等 Cookie 盘监听 auth cookie 落地并 500ms 复核后自动关窗；过期“重新授权”支持 `force: true` 先清旧 Cookie 再拉起登录窗。

3. **端到端凭据与安全隔离**
   - WebDAV 密码在主进程经 Electron `safeStorage` 加密存储，编辑挂载修改服务器源时强制重输密码防跨源泄露；
   - `ipc.ts` 出口脱敏 `DownloadTaskSnapshot` 的敏感请求头（`Authorization`/`Cookie` 等）及敏感 URL 参数（`access_token` 等）；
   - `DownloadManager` 落盘 `downloads.json` 与 `TaskRunner` 落盘 `.meta.json` 同步脱敏敏感头和 URL 凭据（活跃内存任务不受影响）；
   - `gm:claim-nonce`、`gm:snapshot`、`gm:set-value`、`gm:delete-value` 与 `broadcastGmChange` 全面将 `baidu_access_token` 严格隔离在 `'baidu'` 视图范围内。

4. **统一原生文件浏览器 UI（`NativeDriveView` + `WebDavMountModal`）**
   - 2A 温润白瓷 / 曜石暗黑统一界面：支持面包屑导航、上级/刷新、盘内搜索、排序、多选批量高速下载、分页加载、未登录一键授权卡片，以及蓝奏云原生分享解析；
   - `Sidebar` 新增「WebDAV / AList」挂载区与「原生/兼容」标记；`TopBar` 支持原生网盘一键切换「网页兼容」与「切回原生」；`HubView` 与 `SettingsView` 完整接入 WebDAV 挂载管理；打开 `WebDavMountModal` 时自动隐藏兼容 `WebContentsView` 防遮挡。

---

## 2. 实测验证与独立审查证据

| 阶段 / 检查项 | 结果 | 证据 |
|---|---|---|
| Task 1–4 逐任务独立审查 | 全部 **PASS** | 经独立纯净子代理审查，修复路径编码、流式上限、白名单主机、凭据出口脱敏等全部问题后复审 PASS |
| Task 5 + 全分支交叉边界终审（主模型） | **PASS**（修复后复审通过） | 修复登录态锁死、夸克过期重授权循环、`downloads.json`/`.meta.json`/IPC 凭据落盘与透出脱敏、夸克搜索面包屑及 `baidu_access_token` 跨盘写入隔离 |
| `npm run typecheck` | **PASS (exit 0)** | `tsconfig.node.json` & `tsconfig.web.json` 零报错 |
| `npm test` | **PASS (exit 0)** | **45 test files, 566/566 tests passed**（较 v1.1 的 492 新增 74 条原生驱动与安全回归单测） |
| `npm run build` | **PASS (exit 0)** | `out/preload/*.cjs` 零相对 `require`，`shared/` 与 `renderer/` 零 `node:*` 引用 |
| `npm run test:desktop`（真实 Electron 离线验收） | **PASS (exit 0)** | 完整通过冷启动聚合台 (`liveViewCount === 0`)、暂停、重启续传、410 换链、404 重试、SHA-256 与千任务布局验收 |
| Windows 免安装便携版打包 | **PASS (exit 0)** | `desktop/release/LinkSwift-Desktop-1.0.0-portable.exe`（`75,657,062 B`，SHA-256：`7C2A3DB909788F4F8553FE2DC727D65A0ADDD2F5A78AF62D849CDB1C87C74742`） |

---

## 3. 已知边界与后续扩展建议

- 本轮**未执行 `git commit` / `git push`**，根目录 `package.json` 与 `（改）网盘直链下载助手.user.js` 未修改。
- 其余 7 个网盘（阿里云盘、123、迅雷、移动、天翼、UC、光鸭）当前运行在 `compat-web` 兼容模式且遵循休眠机制；后续可按 `PanDriver` 接口逐个原生化而无需改前端壳层。
- 百度/夸克/WebDAV 真实外网接口需用户在登录自己账号后实机验证列表、搜索与下载体感；若遇到人机校验或接口变动，顶栏可随时一键切入「网页兼容」模式兜底。
