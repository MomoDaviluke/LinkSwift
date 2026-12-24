# LinkSwift Desktop v2.0 — 原生统一文件台与 `PanDriver` 插件架构设计规格

- **日期**：2026-12-24
- **工作分支**：`dev`（仅本地工作树，未经用户确认不执行 `git commit` / `git push`）
- **演进方向**：方案 B — 原生统一文件管理器 + `PanDriver` 标准插件架构 + 按需一次性登录窗 + 其余网盘网页兼容模式兜底

---

## 1. 目标与核心体验变化

彻底解决“桌面软件内部套着一层网盘浏览器壳子、界面割裂、广告弹窗杂乱、后台网页吃内存”的核心痛点：

1. **原生软件体验**：对于首批原生驱动覆盖的网盘（**百度网盘、夸克网盘、蓝奏云**）以及通用 **WebDAV / OpenList(AList) / NAS** 挂载，进入后直接呈现 **100% 原生桌面文件浏览器**（统一面包屑路径、排序、搜索、多选批量直进千兆引擎、零广告、零油猴过时弹窗），平时 **0 `WebContentsView`**。
2. **按需一次性登录窗**：仅当用户点击“登录/授权”时弹出独立轻量的认证窗口（共享 `PAN_SESSION_PARTITION` 或写入 `GMStore` token），获取登录态后立即自动销毁窗口，不常驻后台。
3. **开源可扩展的 `PanDriver` 插件架构**：每个网盘是一个独立的 `desktop/src/main/drivers/<id>-driver.ts` 模块，通过 `DriverRegistry` 注册。社区开发者新增网盘或替换实现无需改动核心壳层。
4. **平滑兼容兜底**：其余网盘（阿里云盘、123、迅雷、移动、天翼、UC、光鸭）保留 `compat-web` 兼容视图且遵循 v1.1 闲置/托盘自动休眠；首批原生网盘也在顶栏提供「网页兼容」逃生开关，遇到验证码或特殊网页操作时一键切换，绝不卡死用户。

---

## 2. 全局硬约束（Global Constraints）

1. **根目录只读**：严禁修改根目录 `（改）网盘直链下载助手.user.js` 与根目录 `package.json`；不引入新 npm 运行时依赖。
2. **凭证安全**：
   - WebDAV 密码在主进程使用 Electron `safeStorage`（可用时加密落盘，测试/无钥匙环环境下提供显式接口注入）保存，**绝不以明文返回渲染层、绝不写入日志/Toast/资源台账**。
   - 百度 `access_token` 与夸克 `Cookie` 仅在主进程使用，错误信息固定为人类可读中文文案，绝不回显原始 URL/Token/Cookie/上游响应体。
   - 所有驱动返回的下载直链必须通过严格 `https:`（WebDAV 支持 `http:`/`https:`）校验，禁止嵌入凭据与非白名单主机劫持。
3. **沙箱与路径安全**：所有新 IPC 必须走 `handleMain`（`assertMainSender`）和严格参数校验；`desktop/src/shared/` 与 `desktop/src/renderer/` 零 `node:*` 引用；WebDAV/原生目录路径严格防路径穿越。
4. **向后兼容**：完整保留 v1.1 聚合工作台、64 线程千兆下载引擎、剪贴板监听、跨盘资源台账、492 条既有单测与真实 Electron 离线验收测试。

---

## 3. 模块架构

### 3.1 `PanDriver` 插件接口与注册中心（`desktop/src/main/drivers/`）
- `DriverRegistry` 管理所有已注册驱动，区分：
  - 内置网盘原生驱动：`baidu`、`quark`、`lanzou`
  - 动态用户挂载原生驱动：`webdav:<mountId>`（基于 `WebDavMountStore`）
  - 其余内置网盘：`compat-web` 模式（通过 `PanViewManager` 提供兼容视图）
- 核心方法：
  - `getAuthStatus(): Promise<DriverAuthStatus>`
  - `listDir(options: NativeListDirOptions): Promise<NativeListDirResult>`
  - `getDownloadLink(entry: NativeFileEntry): Promise<ResolvedDownloadLink>`
  - `resolveShare?(url: string, password?: string): Promise<NativeShareResolveResult>`

### 3.2 首批原生驱动清单
1. **`baidu-driver.ts`**（百度网盘官方 xpan 接口）：
   - 列表：`GET https://pan.baidu.com/rest/2.0/xpan/file?method=list`
   - 搜索：`GET https://pan.baidu.com/rest/2.0/xpan/file?method=search`
   - 取链：复用既有 `BaiduLinkResolver`，自动附加 `sourceRef: { panId: 'baidu', fileId, scope: 'drive' }` 与 `User-Agent: pan.baidu.com`，无缝衔接 403/410 自动续链。
2. **`quark-driver.ts`**（夸克网盘 PC 接口）：
   - 认证：读取 `PAN_SESSION_PARTITION` 下 `quark.cn` Cookie（`__pus`/`__puus`）。
   - 列表：`GET https://drive-pc.quark.cn/1/clouddrive/file/sort`
   - 搜索：`GET https://drive-pc.quark.cn/1/clouddrive/file/search`
   - 取链：`POST https://drive-pc.quark.cn/1/clouddrive/file/download`，携带 `QuarkPC` UA 与 Cookie，返回白名单 `https:` 直链及下载所需请求头。
3. **`lanzou-driver.ts`**（蓝奏云原生分享解析）：
   - 封装既有 `LanzouResolver`，将单文件/多文件目录/密码分享统一输出为 `NativeFileEntry[]` 列表，原生界面一键多选秒下。
4. **`webdav-driver.ts`**（标准 RFC 4918 WebDAV / OpenList / AList / NAS）：
   - 零外部依赖 XML 解析器解析 `PROPFIND` (`Depth: 1`) 响应。
   - 支持 Basic Auth（密码仅存于主进程 `WebDavMountStore`，下载入队时在主进程注入 `Authorization` 头，绝不暴露给渲染层）。
   - 支持最多 16 个自定义 WebDAV 挂载点，直接出现在侧边栏与聚合工作台中。

### 3.3 一次性按需登录窗（`auth-window.ts`）
- `openAuthWindow(panId)`:
  - `baidu`：打开官方 OAuth 授权页，监听 URL fragment 中的 `access_token`，校验并写入 `GMStore('baidu_access_token')` 后立刻关闭窗口并返回 `{ authenticated: true }`。
  - `quark`：打开 `https://pan.quark.cn/` 登录页，监听 `PAN_SESSION_PARTITION` Cookie 变化，检测到 `__pus`/`__puus` 写入后延迟 600ms 确认并自动关闭窗口。
  - 单飞控制（同一网盘不重复弹多个登录窗），窗口关闭/取消时干净清理全部监听器。

### 3.4 原生统一文件浏览器 UI（`renderer/components/NativeDriveView.tsx`）
- 统一采用 2A 温润白瓷 / 曜石暗黑风格：
  - 顶部工具条：面包屑导航 + 返回上级 + 刷新 + 盘内搜索 + 排序切换（名称/时间/大小）+ 批量下载按钮；
  - 主列表：支持复选框多选、全选、单击进入文件夹、单文件「高速下载」、多选「批量下载 (N)」，以及加载骨架/错误重试/空状态；
  - 未登录状态：原生居中授权卡片（「一键安全登录」触发一次性认证窗 + 「切到网页兼容模式」备选）；
  - 蓝奏云模式：原生分享链接+提取码输入条，解析结果直接渲染在同一套原生文件列表中支持多选秒下；
  - WebDAV 挂载管理：支持新建/编辑/测试连接/删除 WebDAV(AList) 挂载，密码字段只写不回显。
- `TopBar` 在原生网盘视图下展示「原生模式」标识与一键「网页兼容」切换按钮；在兼容视图下展示「切回原生」按钮。

---

## 4. 验收标准

1. `npm run typecheck`、`npm test`、`npm run build`、`npm run test:desktop` 全部退出码 `0`。
2. 新增覆盖 `DriverRegistry`、`WebDavMountStore`（含密码脱敏与安全校验）、`WebDavDriver` XML 解析与防穿越、`LanzouDriver`、`BaiduDriver`、`QuarkDriver`、`AuthWindowManager`、以及前端原生文件台纯逻辑的自动化单测。
3. 打开原生驱动网盘（百度/夸克/蓝奏/WebDAV）时活跃 `WebContentsView` 数量保持为 **0**，切到「网页兼容」模式后正常唤起且仍受休眠机制管理。
4. 逐任务独立审查 + 全分支主模型终审全部 **PASS**，产出最新 Windows 免安装便携版 EXE 与交接文档。
