# LinkSwift Desktop 设计规格文档

- **日期**：2026-12-17（修订版 r2：已吸收独立架构审查全部修复项）
- **项目**：LinkSwift Desktop（位于本仓库 `desktop/` 子目录，AGPL-3.0-or-later）
- **状态**：已确认 2A 浮岛温润白瓷动效视觉方案，规格与计划对齐后即可按任务开工

---

## 1. 产品目标与范围

将纯前端油猴脚本 `（改）网盘直链下载助手.user.js`（v1.1.4，支持 9 大网盘）升级为**双击即开、高性能、高颜值**的 Windows 桌面应用，同时满足：

1. **9 大网盘全覆盖 + 零侵入复用**：直接运行仓库根目录的 `（改）网盘直链下载助手.user.js`，不破坏现有油猴脚本逻辑，未来可无缝合并或更新脚本本体。
   - 9 大网盘：百度网盘（含 `pan.baidu.com`/`yun.baidu.com`/`openapi.baidu.com` OAuth）、夸克网盘（`pan.quark.cn`）、阿里云盘（`www.aliyundrive.com`/`www.alipan.com`）、123 云盘（`*.123pan.com`/`*.123pan.cn`/`*.123684.com`/`*.123865.com`/`*.123952.com`/`*.123912.com`）、迅雷云盘（`pan.xunlei.com`）、移动云盘（`yun.139.com`/`caiyun.139.com`）、天翼云盘（`cloud.189.cn/web/*`）、UC 网盘（`drive.uc.cn`）、光鸭云盘（`www.guangyapan.com`）。
2. **原生高性能内置下载引擎**：Electron 主进程（Electron 34 内置 Node 20.x 运行时）使用 Node 原生 HTTP/HTTPS 流 + 分片 Range 并发引擎（每任务 1–16 线程自适应分片 + Work Stealing、断点续传、单句柄随机写 `fs.promises.FileHandle`、速度平滑采样与令牌桶限速、字节大小校验、异常指数退避重试、退出前优雅暂停与 JSON 持久化恢复；SHA-256 端到端校验留作可选后续扩展）。
3. **外部下载器生态全保留**：支持一键推送至 **Aria2 JSON-RPC**、**IDM**（本地 `IDMan.exe` CLI，注意 CLI 无法传递 UA/Referer/Cookie，需特殊请求头的网盘优先用内置引擎或 Aria2/ABDM）、**BitComet**（完整对齐原脚本 WebUI 表单字段与 `bc://`）、**AB Download Manager (ABDM)**（完整对齐原脚本 `/ping` 与 `/start-headless-download` 协议），并支持一键复制直链与 `curl` / `aria2c` 命令；内置连接测试与多服务配置管理。
4. **2A 浮岛温润白瓷美学 + 克制动效**：完整还原经用户确认的 `2A` 视觉体系（悬浮白瓷画布 + 温润米灰开放侧栏 + 弹簧滑块胶囊 + `Ctrl+K` 分享链接命令面板 + 实时下载引擎脉冲与分片可视化，设计令牌见 §5.1），并支持平滑切换暗黑模式（同步 `nativeTheme.themeSource` 联动原脚本 `SwalLigt`/`SwalDark`）及 `prefers-reduced-motion` 降级。
5. **发布形态**：基于 `electron-builder` 输出 Windows 便携版（portable `.exe`）与 NSIS 安装包，双击即用，离线内置所有脚本依赖（`jquery@3.6.0`、`sweetalert2@11.4.8` 及亮/暗 CSS、`js-md5@0.7.3`），彻底摆脱外网 `unpkg.com` 依赖。
6. **Git 与根目录边界约束**：根目录原脚本与 `package.json` 保持只读；仅对根目录 `.gitignore` 与 `eslint.config.mjs` 做最小忽略配置（忽略 `desktop/` 产物）；仅推送到用户个人 fork `origin`，绝不合入上游、绝不提 PR；未经用户明确指令不执行 `git push`。

---

## 2. 系统架构

```
┌─────────────────────────────────────────────────────────────────────────┐
│                Electron Main Process (Electron 34 / Node 20)            │
│                                                                         │
│  ┌──────────────────┐  ┌───────────────────────┐  ┌──────────────────┐  │
│  │ Window & Shell   │  │ WebContentsView Pool  │  │ Download Engine  │  │
│  │ - titleBarHidden │  │ - 9 网盘持久 Session   │  │ - 1-16 线程分片   │  │
│  │ - Bounds/Visible │  │ - 按需懒加载/LRU(4)    │  │ - 断点续传(.part) │  │
│  │ - Tray & Theme   │  │ - GM_* IPC + 跨窗广播  │  │ - 串行JSON持久化  │  │
│  └────────┬─────────┘  └──────────┬────────────┘  └────────┬─────────┘  │
│           │                       │                        │            │
│  ┌────────┴───────────────────────┴────────────────────────┴─────────┐  │
│  │  External Pusher (Aria2 / IDM / BitComet / ABDM) & Config Store   │  │
│  └───────────────────────────────────────────────────────────────────┘  │
└───────────────────────────────┬───────────────────────────────┬─────────┘
                                │ shell-preload.cjs             │ pan-preload.cjs
                                ▼                               ▼
┌──────────────────────────────────────────┐  ┌───────────────────────────┐
│  Renderer Shell (React 18 + Vite + TS)   │  │ Embedded Pan View (x9)    │
│  - 2A 浮岛白瓷框架 / 自定义标题栏          │  │ - 持久化 Cookie 登录态     │
│  - 230px 侧栏 + 弹簧滑块 + 引擎脉冲卡片   │  │ - 一次性 nonce 认领 GM 桥  │
│  - 顶部栏 (面包屑 / 工具 / Toast 集成区)   │  │ - IIFE 隔离离线依赖+原脚本 │
│  - 下载中心 (分片可视化 + 速率折线)        │  │ - Desktop Bridge 接管下载  │
│  - 分享链接命令面板 (Ctrl+K 跨视图捕获)    │  │   与解析直链同步           │
│  - 设置页 (路径/并发/外部推送/主题)        │  │ - OAuth 弹窗共享 Session   │
└──────────────────────────────────────────┘  └───────────────────────────┘
```

### 2.1 `BrowserWindow` + `WebContentsView` 设计与防坑边界

- 全部网盘视图与匹配的 OAuth 子窗口强制启用：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，预加载脚本以 CJS（`.cjs`）输出。
- 共享 `partition: "persist:linkswift-pan"` 持久化登录态，统一设置现代 Chrome Windows User-Agent（剔除 `Electron/` 标识）。
- 坐标同步：渲染进程 `ResizeObserver` 上报的客户区坐标必须经过 `Math.round()` 且宽高 `>= 0` 再调用 `view.setBounds()`。
- **零遮挡策略**：切换到「下载中心」「设置」，或打开 `Ctrl+K` 命令面板、脚本菜单下拉时，立刻调用 `setVisible(false)` 隐藏原生 `WebContentsView`；**Toast 轻提示渲染在 TopBar 区域内（`height <= 52px`）或左侧栏顶部**，确保在网盘视图可见时绝不被原生视图遮挡。
- **焦点与快捷键**：由于焦点落入 `WebContentsView` 时壳层 React 收不到 `keydown`，主进程在每个 `WebContentsView` 上监听 `before-input-event`，捕获 `Ctrl+K` 并主动转发给主渲染进程唤起命令面板。
- **原生下载兜底**：监听 `persist:linkswift-pan` session 的 `will-download` 事件（覆盖原脚本 `case "normal"` 的隐藏 `<iframe>` 触发场景），自动路由至内置 `DownloadManager` 或直接保存至 `config.downloadDir`。
- **LRU 回收**：最多常驻 4 个网盘 `WebContentsView`，超限时先 `removeChildView(view)` 再 `view.webContents.close({ waitForBeforeUnload: false })` 彻底释放内存（Cookie 保留在持久化 session 中）。

### 2.2 `GM_*` 完整兼容层与安全边界

完整覆盖原脚本第 18–97 行声明的全部 10 项 `@grant`、3 项 `@require`、2 项 `@resource`：

| 原脚本契约 | 桌面端实现与安全策略 |
|---|---|
| `@require` jquery@3.6.0, sweetalert2@11.4.8, js-md5@0.7.3 | 放入 `desktop/devDependencies`，经 `sync-vendor.mjs` 复制至 `resources/vendor/` 随 `extraResources` 离线打包；注入时包在单层 IIFE 中，**局部遮蔽 `define`/`module`/`exports`** 防百度 AMD 冲突，调用 `jQuery.noConflict(true)` 隔离宿主 `$`，还原临时全局 `Swal`/`md5` |
| `@resource` `SwalLigt` / `SwalDark` | 离线嵌入资源字典，`GM_getResourceText(name)` 同步返回；随 `nativeTheme.themeSource` 联动亮/暗主题 |
| `unsafeWindow` | 主世界 IIFE 内直接映射为真实 `window` |
| `GM_getValue` / `GM_setValue` / `GM_deleteValue` | 启动瞬间 `sendSync` 拉取完整 KV 快照到内存 Map（同步 O(1) 读）；写入即时更新内存并异步串行落盘；**主进程在每次写入/删除后向所有活跃 pan 视图与匹配子窗口广播 `gm:changed`**，保证百度 OAuth 授权页写入 `baidu_access_token` 后主网盘页轮询立刻感知 |
| `window.close` | 对 `GM_openInTab` 打开的匹配域子窗口，通过桥接提供 `closeSelf()` 并在子窗口内覆写 `window.close`（主进程仅允许关闭其自身创建的子窗口，禁止关闭主窗口） |
| `GM_xmlhttpRequest` | 主进程使用 Node `http/https` 实现：手动跟随重定向（每跳按目标 URL 读 `session.cookies.get` 并在 `anonymous !== true` 时写回 `Set-Cookie`）、支持 `gzip`/`deflate`/`br` 自动解压、透传自定义与空字符串 Header 及数组头；主世界 shim 在跨 IPC 前把 `URLSearchParams` 与 `number` 规范化为字符串避免 `DataCloneError`；完整支持 `onloadstart`、`onreadystatechange`（`readyState === 2` 含 `abort()` 静默中断不触发 `onerror`/`onload`）、`onprogress`、`onload`、`onerror`、`ontimeout`；`responseHeaders` 返回原始 `"Key: val\r\n..."` 字符串；`finalUrl` 保留 `#hash`；`json`/`text` 同时回填 `response` 与 `responseText`；返回句柄 `abort` 为自有属性 |
| `GM_setClipboard` | IPC 调用 Electron `clipboard.writeText` |
| `GM_openInTab` | 匹配脚本 `@match` 的 URL（如 `openapi.baidu.com/oauth`）打开共享 `persist:linkswift-pan` session、挂 `pan-preload` 与脚本注入的可控子窗口；非 `@match` 外部页面（如 `d.youxiaohou.com`/`ariang.mayswind.net`）走 `shell.openExternal`（仅放行 `http:`/`https:`） |
| `GM_registerMenuCommand` | 按 `panId` 注册到主进程菜单表，整页导航 `dom-ready` 时清空旧项避免累积，支持主进程经 `onTriggerMenu(id)` 反向回调页面函数 |
| `GM_info` | 注入 `{ script: { name, version, author, icon }, scriptHandler: "LinkSwift Desktop", version: "1.0.0" }` |

**安全加固（防页面越权调用）**：
- `pan-preload.cjs` 不把原始高危接口永久暴露给 `window`；仅通过 `contextBridge.exposeInMainWorld('__LINKSWIFT_BRIDGE_BOOTSTRAP__', { claim(nonce) })` 暴露一次性认领函数。主进程在每次注入前生成随机 `nonce` 同步给该 `webContents` 对应的 preload，并把 `nonce` 嵌进 `executeJavaScript` IIFE；认领成功后立即失效，后续或错误 `nonce` 调用直接拒绝。
- 所有 `ipcMain` 通道严格校验 `event.sender`：`app:*`/`external:*`/`download:*`/`pan:*` 仅接受主窗口 `mainWindow.webContents`；`gm:*` 仅接受已注册 pan 视图或匹配子窗口，且校验 `matchesScriptPattern(event.senderFrame.url)` 与 `http:`/`https:` 协议白名单。
- 注入时机：监听 `dom-ready`（先清空旧 `menuCommands`）**并同时监听 `did-navigate-in-page`**（适配网盘 SPA 登录跳转至 `/disk/*`、`/drive*`、`/web/*`，原脚本第 123 行自带防重入守卫）。注入脚本组装时剥离原脚本 `// ==UserScript== ... // ==/UserScript==` 头部注释。

### 2.3 Desktop Bridge 精确契约（零侵入接管）

不改动根目录 `（改）网盘直链下载助手.user.js`，在注入包尾部挂载轻量 `desktop-bridge`：
1. 捕获 `window.SL`（原脚本第 9300 行同步写入 `{ temp, base }`）。
2. 包装 `SL.base.download(url, headers, extra)`：
   - 当配置 `autoInterceptScriptDownload === true` 时，通过认领后的 bridge 调用 `enqueueDownload({ url, filename: extra.name, size: extra.size, headers, panId })` 交由主进程多线程引擎接管；
   - 将 `{ abort: () => bridge.cancelDownload(taskId) }` 写入 `SL.temp.request[extra.index]`，保证点击停止或关闭弹窗时同步取消主进程任务；
   - 订阅该任务进度，按原脚本精确格式回调 `extra.onProgress({ progress /* 0..100 */, loaded, total, speed, speedText, etaText })`；
   - 任务完成时 resolve `{ status: 200, statusText: 'OK', readyState: 4, response: null, finalUrl: url }`，使原脚本第 5033 行 `base.blobDownload(res.response, name)` 安全跳过浏览器重复弹窗并渲染完成状态；
   - 若用户关闭自动接管，透明回退执行原版 `SL.base.download`。
3. 关于外部下载器配置：桌面端 `ConfigStore` 独立管理桌面设置页的外部下载器配置（供下载中心与 `Ctrl+K` 推送使用）；原脚本内弹窗的外部配置仍由 `GMStore` 独立保存，互不覆盖。

---

## 3. 原生高性能多线程下载引擎设计

模块路径：`desktop/src/main/download/`

### 3.1 探测与边界处理（`probe.ts`）

- 发起带自定义 `headers` 的 `GET` 请求 + `Range: bytes=0-0`，最多跟随 8 次 `301/302/303/307/308` 重定向，读完响应头立即销毁连接。
- 大小判定：
  - `206` 响应优先解析 `Content-Range: bytes 0-0/<total>`；若 `206` 缺失 `Content-Range`，绝不误把 `Content-Length: 1` 当总大小（视为未知大小并降级单流）；
  - `416` 响应表示文件可能为 0 字节或不接受 Range，发起一次不带 `Range` 的探测区分 0 字节文件与非 Range 服务器；
  - `200` 响应读取 `Content-Length`（若缺省则 `totalBytes = 0, supportsRange = false`，走单流顺序落盘）。
- 文件名提取优先级：显式传入 `filename` > `Content-Disposition`（支持 RFC 5987 `filename*=UTF-8''...` 与 `filename="..."`）> `finalUrl` pathname > 兜底 `download-<timestamp>`，统一经 `sanitizeFilename` 清洗。

### 3.2 分片调度、Work Stealing 与写盘并发安全

1. **分片公式（`planSegments(totalBytes, threads, minChunkBytes)`）**：
   - 若 `totalBytes <= 0` 或 `threads <= 1` 或 `!supportsRange`：返回单分片（支持单流未知大小）；
   - 否则计算 `actualThreads = Math.max(1, Math.min(threads, Math.floor(totalBytes / minChunkBytes)))`（默认 `minChunkBytes = 2 * 1024 * 1024`，可通过参数覆盖便于单测）；
   - 均匀切分，严格保证 `seg[i].end + 1 === seg[i + 1].start` 且最后一片 `end === totalBytes - 1`。
2. **Work Stealing 竞态保护**：
   - 当无 `pending` 分片且某 `active` 分片剩余未下载字节 `>= minSplitRemaining`（默认 `2MB`，可配）时，切分其后半段生成新分片；
   - **关键不变量**：每个 Worker 在 `await fh.write(...)` **之前** 必须同步计算 `remaining = segment.end + 1 - writeOffset`、截取 `toWrite = chunk.subarray(0, remaining)` 并**先同步推进** `segment.downloaded += toWrite.length`（写入异常时回滚），彻底消除 `await` 让出事件循环期间被窃取导致的重叠写入。当 `writeOffset >= segment.end + 1` 时立即 `req.destroy()` 结束该分片。
3. **落盘、同名冲突与 Windows 文件锁**：
   - 临时文件按 `taskId` 隔离命名：`<saveDir>/.lswift-<taskId>.part` 与 `<saveDir>/.lswift-<taskId>.meta.json`，彻底避免两个同名文件并发下载互相覆盖 `.part`！
   - Fresh 下载用 `'w+'` 打开，断点续传用 `'r+'` 打开（禁止续传截断）；
   - `pause` / `cancel` / 完成时必须 `await Promise.allSettled(inFlightWrites)` 等全部在途 `fh.write` 结束，再 `await fh.datasync()` 和 `await fh.close()`，**关闭句柄之后**再 `rename` 为最终路径（自动避让已有文件生成 `name (1).ext`）。
4. **重试、过期续传与退出落盘**：
   - 网络错误 / 429 / 5xx 指数退避重试（默认最多 6 次）；`403` / `410` 立即转入 `expired` 状态保留 `.part`/`.meta.json`，支持通过 `download:update-url` 更新新直链与请求头后无缝断点续传。
   - 应用退出：`before-quit` 中设置 `isQuitting` 标志 + `event.preventDefault()`，等待 `downloadManager.pauseAll()`、`gmStore.flush()`、`configStore.flush()` 全部落盘后再 `app.exit(0)`。
5. **原子串行 JSON 持久化（公共工具）**：
   - `ConfigStore`、`GMStore`、`DownloadManager` 统一复用单文件串行写队列（Promise 链）+ dirty 合并 + 唯一临时文件（`${path}.${process.pid}.${++seq}.tmp`）+ Windows 瞬态 `EPERM`/`EBUSY` 退避重试 `rename`。

---

## 4. 外部下载器推送模块设计

模块路径：`desktop/src/main/external/`

严格对齐原脚本真实协议：
1. **Aria2 JSON-RPC**：`aria2.addUri`（`secret` 非空时 `token:<secret>` 置于 `params[0]`；透传 `header`、`out`、`dir`）与 `aria2.getVersion` 连通测试。
2. **ABDM**：对齐原脚本 `POST ${rpcUrl}/start-headless-download`（body：`{ downloadSource: { name, description: "LinkSwift", link, headers, downloadPage? }, name, startDownload: true, folder? }`，头 `X-Api-Key`，响应文本 `"OK"`）及 `POST ${rpcUrl}/ping`（响应文本 `"pong"`）。
3. **BitComet**：对齐原脚本 `POST ${rpcUrl}` 表单字段 `url`、`save_path`、`file_name`、`connection=200`、`referrer`、`user_agent`、`cookie`，带 Basic Auth、`Origin`、`Referer`，检查 `"Add task failed!"`；同时提供 `bc://` 链接生成；`external:test` 检查配置的 RPC 地址可达性（或校验 URL 格式）。
4. **IDM**：通过 `execFile(exePath, ['/d', url, '/p', dir, '/f', filename, '/n', '/a'])`（严禁 shell 拼接防命令注入），`external:test` 校验 `exePath` 文件存在性；界面中提示 IDM CLI 不支持自定义 UA/Cookie。
5. **命令导出**：生成安全转义后的 `curl` 与 `aria2c` 命令。

---

## 5. 视觉与交互规范（2A 浮岛温润白瓷 · 动效精修版）

### 5.1 核心 Design Tokens（权威来源，子代理直接按此实现）

```css
:root, [data-theme="light"] {
  --font-sans: "Segoe UI Variable Display", "Segoe UI Variable Text", "SF Pro Display", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif;
  --font-mono: "Cascadia Code", "SF Mono", "JetBrains Mono", Consolas, monospace;
  --ease-spring: cubic-bezier(0.22, 1, 0.36, 1);
  --ease-snappy: cubic-bezier(0.16, 1, 0.3, 1);
  --ease-bounce: cubic-bezier(0.34, 1.56, 0.64, 1);

  --shell-bg: #f3f1ec;
  --canvas-bg: #ffffff;
  --canvas-subtle: #faf9f6;
  --nav-hover: rgba(28, 25, 23, 0.045);
  --hairline: rgba(28, 25, 23, 0.065);
  --hairline-strong: rgba(28, 25, 23, 0.125);
  --ink: #1c1917;
  --ink-2: #68635c;
  --ink-3: #9e9890;
  --accent: #2f5cf5;
  --accent-soft: rgba(47, 92, 245, 0.09);
  --accent-ink: #244de0;
  --ok: #15803d;
  --ok-dot: #22c55e;
  --ok-soft: rgba(34, 197, 94, 0.13);
  --warn: #d97706;
  --warn-soft: rgba(217, 119, 6, 0.12);
  --danger: #dc2626;
  --danger-soft: rgba(220, 38, 38, 0.1);
}

[data-theme="dark"] {
  --shell-bg: #141416;
  --canvas-bg: #1b1c1f;
  --canvas-subtle: #222327;
  --nav-hover: rgba(255, 255, 255, 0.06);
  --hairline: rgba(255, 255, 255, 0.08);
  --hairline-strong: rgba(255, 255, 255, 0.15);
  --ink: #f3f2ef;
  --ink-2: #a5a29c;
  --ink-3: #716e68;
  --accent: #5b82ff;
  --accent-soft: rgba(91, 130, 255, 0.15);
  --accent-ink: #82a0ff;
  --ok: #4ade80;
  --ok-dot: #22c55e;
  --ok-soft: rgba(34, 197, 94, 0.16);
  --warn: #fbbf24;
  --warn-soft: rgba(251, 191, 36, 0.15);
  --danger: #f87171;
  --danger-soft: rgba(248, 113, 113, 0.14);
}
```

### 5.2 窗口结构与关键动效

- **Windows 11 原生圆角无边框窗口**：`titleBarStyle: 'hidden'` + 自定义拖拽区 `-webkit-app-region: drag` + 右上角极简最小化/最大化/关闭按钮（保留 Win11 原生圆角与 Snap Layouts）。
- **左侧 230px 开放侧栏（`--shell-bg`）**：品牌区（Logo 悬浮弹性微旋）、快捷粘贴框（`Ctrl+K`）、9 大网盘导航 + 登录态绿点 + 白瓷弹簧滑块 `#navSlider`、左下角「下载引擎脉冲卡片」（活跃呼吸绿点 + 实时速度 + SVG mini sparkline）、底部设置与主题切换按钮。
- **右侧悬浮白瓷主画布（`border-radius: 14px`、`--canvas-bg`）**：
  - **顶部栏（52px）**：网盘模式导航/刷新/脚本菜单/清缓存，或下载中心/设置标题；**内嵌弹性 Toast 胶囊槽（不溢出 52px 高度，绝不被 `WebContentsView` 遮挡）**；
  - **网盘模式**：`WebContentsView` 宿主容器 + 加载骨架过渡；
  - **下载中心**：分类筛选、新建直链任务、任务卡片（流光进度条 shimmer + 16 线程分片状态色块呼吸 + 过期直链“更新链接续传”弹窗 + 外部推送与命令复制）；
  - **设置页**：下载路径、线程/并发/限速、自动接管开关、4 大外部下载器配置与一键测试、主题切换、离线脚本版本信息；
  - **全局 `Ctrl+K` 分享链接命令面板**：自动识别 9 大网盘分享链接（带提取码自动复制并跳转对应网盘打开）或 HTTP/HTTPS 直链（一键入队或推送外部下载器）。

---

## 6. 质量保证与验收标准

1. **Vitest 自动化测试**：覆盖 `pans`（全 9 网盘全域名变体）、`format`、`atomic-json`、`config-store`、`gm-store`、`external-pushers`（真实本地 HTTP Mock 验证 Aria2/ABDM/BitComet/IDM/命令生成）、`chunk-scheduler`、`rate-limiter`、`task-runner`（真实本地 HTTP Range 服务端验证分片/窃取/续传/单流降级/0字节/416/503重试/403过期）、`download-manager`（队列/重启恢复/更新过期直链续传）、`script-injector`、`gm-xhr`。
2. **类型检查 & 构建**：`npm run typecheck`（`tsc --noEmit`）零报错、`npm run build`（`electron-vite build`）成功产出。
3. **打包与根目录基线验收**：`electron-builder --win --dir` 生成 `LinkSwift Desktop.exe` 且 `resources/vendor/` 6 个离线文件完整；根目录 `（改）网盘直链下载助手.user.js` `git diff` 为空，根目录 `npx eslint .` 维持原基线（不扫描 `desktop/`）。
4. **独立审查门控**：每任务完成后经全新纯净子代理独立审查通过再本地 commit；全量完成后产出交接文档并同步记忆。
