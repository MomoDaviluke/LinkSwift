# LinkSwift Desktop 实现计划（r2）

> **面向 AI 代理的工作者：** 必需子技能：使用 `subagent-driven-development` 逐任务实现此计划。每个任务完成后必须运行对应测试验证，并启动一个不带此前上下文的全新纯净子代理做独立 review，全部问题清零后再提交本地 commit。严禁 `git push` 或向任何上游提 PR。步骤使用复选框（`- [ ]`）语法跟踪进度。

**目标：** 在 `LinkSwift/desktop/` 下构建双击即开的 Windows 桌面应用 LinkSwift Desktop：零侵入复用根目录 `（改）网盘直链下载助手.user.js` 覆盖全部 9 大网盘，内置高性能 1–16 线程断点续传下载引擎，完整对齐 Aria2/IDM/BitComet/ABDM 外部推送与命令导出，并以 2A 浮岛温润白瓷（+ 暗黑模式切换）和克制弹簧动效呈现。

**架构：** Electron 34（内置 Node 20.x，`electron-vite` + TypeScript）主进程管理 `titleBarStyle: 'hidden'` 主窗口、9 大网盘持久化 `WebContentsView` 池、一次性 nonce 认领的离线 `GM_*` 兼容层与跨窗口 KV 同步、Node `http/https` 代理 `GM_xmlhttpRequest`、原生多线程流式落盘下载引擎及外部下载器推送器；React 18 + TypeScript 渲染进程实现 2A 浮岛白瓷框架、弹簧侧栏滑块、`Ctrl+K` 分享链接命令面板、16 线程实时分片下载中心与设置页。

**技术栈：** Electron 34 (Node 20.x), electron-vite 3, Vite 6, React 18, TypeScript 5.7, `@types/node@^20.17.0`, Vitest 3, electron-builder 25, Node 原生 `http`/`https`/`zlib`/`fs/promises`/`crypto`。

---

## 全局工作约束与文件边界

1. **根目录保护**：禁止修改 `LinkSwift/（改）网盘直链下载助手.user.js` 与 `LinkSwift/package.json`；根目录仅允许维护 `.gitignore` 与 `eslint.config.mjs` 的 `desktop/**` 忽略规则；全部桌面端代码与依赖隔离在 `LinkSwift/desktop/`。
2. **仅本地提交**：每完成一个任务并在干净子代理独立审查通过后，仅在本地执行 `git commit`；绝不执行 `git push`。
3. **离线化与打包去重**：脚本依赖（`jquery@3.6.0`、`sweetalert2@11.4.8`、`@sweetalert2/theme-dark@5.0.26`、`js-md5@0.7.3`）放入 `desktop/devDependencies`（避免同时打入 `app.asar` 与 `extraResources` 造成重复），由 `npm run sync-vendor`（并串联进 `dev`/`build`）复制到 `desktop/resources/vendor/`。
4. **Electron 34 安全与 CJS Preload 契约**：
   - `desktop/package.json` **不设置 `"type": "module"`**，入口为 `"main": "./out/main/index.js"`；`electron.vite.config.ts` 中 `preload` 输出为 `.cjs`（确保 `sandbox: true` 下正常加载）。
   - 主窗口、全部 `WebContentsView` 及匹配子窗口均启用 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`。
   - 所有 `ipcMain` 处理器严格校验 `event.sender` 与入参类型/协议白名单（仅 `http:`/`https:`）。

---

## 任务总览（6 个独立可验收垂直模块）

| 序号 | 模块 | 产物路径 | 验证方式 |
|---|---|---|---|
| **Task 1** | 工程脚手架、离线 Vendor 同步与共享领域模型 | `desktop/package.json`, `desktop/electron.vite.config.ts`, `desktop/scripts/sync-vendor.mjs`, `desktop/src/shared/*` | `npm install` + `sync-vendor` + `vitest` (`pans.test.ts`, `format.test.ts`) + `typecheck` |
| **Task 2** | 原子串行 JSON 持久化层（ConfigStore / GMStore）与真实协议外部推送器 | `desktop/src/main/store/*`, `desktop/src/main/external/*` | `vitest` (`atomic-json.test.ts`, `config-store.test.ts`, `gm-store.test.ts`, `external-pushers.test.ts`) |
| **Task 3** | 原生高性能多线程分片下载引擎（探测/分片/窃取/限速/续传/队列） | `desktop/src/main/download/*` | `vitest` (`chunk-scheduler.test.ts`, `rate-limiter.test.ts`, `task-runner.test.ts`, `download-manager.test.ts`) |
| **Task 4** | Electron 主进程壳层、`WebContentsView` 池、`GM_*` 兼容层（含 `gm-xhr`、nonce 认领、跨窗同步、`window.close`）、脚本注入与 IPC | `desktop/src/main/pan/*`, `desktop/src/main/ipc.ts`, `desktop/src/main/index.ts`, `desktop/src/preload/*` | `vitest` (`script-injector.test.ts`, `gm-xhr.test.ts`) + `typecheck` |
| **Task 5** | 2A 浮岛温润白瓷（+ 暗黑切换）React 渲染层与动效精修 | `desktop/src/renderer/*` | `typecheck` + `npm run build` |
| **Task 6** | 打包配置、端到端实测验证与阶段交接文档 | `desktop/electron-builder.yml`, 图标, 打包产物, `docs/superpowers/handoffs/` | 全量 `vitest` + `typecheck` + `build` + `pack:dir` + 根目录 `eslint` 基线验证 + 纯净审查 + 交接文档 |

---

### 任务 1：工程脚手架、离线 Vendor 同步与共享领域模型

**文件：**
- 创建：`desktop/package.json`
- 创建：`desktop/tsconfig.json`、`desktop/tsconfig.node.json`、`desktop/tsconfig.web.json`
- 创建：`desktop/electron.vite.config.ts`
- 创建：`desktop/vitest.config.ts`
- 创建：`desktop/scripts/sync-vendor.mjs`
- 创建：`desktop/src/shared/types.ts`
- 创建：`desktop/src/shared/pans.ts`
- 创建：`desktop/src/shared/format.ts`
- 测试：`desktop/tests/shared/pans.test.ts`
- 测试：`desktop/tests/shared/format.test.ts`

- [ ] **步骤 1：创建 `desktop/package.json`、TS 配置、`electron.vite.config.ts`、`vitest.config.ts`**

`desktop/package.json` 关键字段：
- `"name": "linkswift-desktop"`, `"version": "1.0.0"`, `"private": true`, `"main": "./out/main/index.js"`（不设 `"type": "module"`）
- `"dependencies": {}`（主进程仅使用 Node 20 内置模块与编译打包代码，无需运行时外部包）
- `"devDependencies"`：
  - `"electron": "^34.0.0"`, `"electron-vite": "^3.0.0"`, `"electron-builder": "^25.1.8"`
  - `"vite": "^6.0.0"`, `"@vitejs/plugin-react": "^4.3.4"`, `"react": "^18.3.1"`, `"react-dom": "^18.3.1"`
  - `"@types/react": "^18.3.18"`, `"@types/react-dom": "^18.3.5"`, `"@types/node": "^20.17.0"`, `"typescript": "^5.7.2"`, `"vitest": "^3.0.0"`, `"lucide-react": "^0.468.0"`
  - 精确锁定离线脚本 vendor 版本：`"jquery": "3.6.0"`, `"sweetalert2": "11.4.8"`, `"@sweetalert2/theme-dark": "5.0.26"`, `"js-md5": "0.7.3"`
- `"scripts"`：
  - `"sync-vendor": "node scripts/sync-vendor.mjs"`
  - `"dev": "node scripts/sync-vendor.mjs && electron-vite dev"`
  - `"build": "node scripts/sync-vendor.mjs && electron-vite build"`
  - `"typecheck": "tsc --noEmit -p tsconfig.node.json && tsc --noEmit -p tsconfig.web.json"`
  - `"test": "vitest run"`
  - `"pack:dir": "npm run build && electron-builder --win --dir"`
  - `"pack:win": "npm run build && electron-builder --win portable nsis"`
- `electron.vite.config.ts`：
  - `main`: `entry: 'src/main/index.ts'`
  - `preload`: 两个入口 `{ 'shell-preload': 'src/preload/shell-preload.ts', 'pan-preload': 'src/preload/pan-preload.ts' }`，显式 `build.rollupOptions.output.format = 'cjs'`、`entryFileNames: '[name].cjs'`（保证 `sandbox: true` 正确加载）
  - `renderer`: React 插件 + `root: 'src/renderer'`

- [ ] **步骤 2：编写 `desktop/scripts/sync-vendor.mjs`**

复制以下 6 个文件至 `desktop/resources/vendor/` 并验证每个文件存在且字节数 > 0：
1. `node_modules/jquery/dist/jquery.min.js` → `jquery.min.js`
2. `node_modules/sweetalert2/dist/sweetalert2.min.js` → `sweetalert2.min.js`
3. `node_modules/sweetalert2/dist/sweetalert2.min.css` → `sweetalert2.min.css`
4. `node_modules/@sweetalert2/theme-dark/dark.min.css` → `sweetalert2-dark.min.css`
5. `node_modules/js-md5/build/md5.min.js` → `md5.min.js`
6. `../（改）网盘直链下载助手.user.js` → `linkswift.user.js`

- [ ] **步骤 3：编写共享类型契约 `desktop/src/shared/types.ts`**

包含以下全部导出（后续任务严格一致）：
- `PanId`: `'baidu' | 'quark' | 'aliyun' | 'pan123' | 'xunlei' | 'mcloud' | 'tcloud' | 'uc' | 'guangya'`
- `PanMeta`, `DetectedLink` (`{ kind: 'pan'; panId: PanId; url: string; extractCode?: string } | { kind: 'direct'; url: string }`)
- `DownloadStatus` (`'queued' | 'probing' | 'downloading' | 'paused' | 'merging' | 'completed' | 'error' | 'expired' | 'canceled'`)
- `SegmentProgress`, `DownloadTaskSnapshot`, `EnqueueDownloadInput`, `UpdateTaskUrlInput` (`{ id: string; url: string; headers?: Record<string, string> }`), `DownloadTelemetryPayload`
- `Aria2ServerConfig`, `BitCometConfig`, `AbdmConfig`, `IdmConfig`, `ThemeMode`, `AppConfig`
- `PanViewState`, `ToastMessage` (`{ id: string; level: 'info' | 'success' | 'error'; text: string; actionLabel?: string; actionRoute?: 'downloads' | 'settings' }`)
- `ExternalPushTarget`, `ExternalPushRequest`, `ExternalPushResult`, `ExternalTestResult`
- `DesktopApi`（渲染进程 `window.linkswift` 的完整强类型契约，覆盖 `app.*`, `pan.*`, `download.*`, `external.*` 与 `onTelemetry`/`onPanStateChanged`/`onToast`/`onOpenCommandPalette`）

- [ ] **步骤 4：编写失败测试 `desktop/tests/shared/pans.test.ts` 与 `desktop/tests/shared/format.test.ts`**

测试覆盖：
- `PANS` 包含全部 9 大网盘且每个网盘的 `homeUrl` 准确（如天翼 `https://cloud.189.cn/web/main/`、百度 `https://pan.baidu.com/disk/main` 等）；
- `detectShareLink(rawInput)` 全量覆盖 9 大网盘所有域名变体：
  - 百度 `pan.baidu.com/s/...`、`yun.baidu.com/s/...`（含中文提取码提取：`提取码: ab12` / `密码：ab12` / `?pwd=ab12`）
  - 夸克 `pan.quark.cn/s/...`
  - 阿里 `www.aliyundrive.com/s/...`、`www.alipan.com/s/...`
  - 123 云盘全部 6 个域：`*.123pan.com`、`*.123pan.cn`、`*.123684.com`、`*.123865.com`、`*.123952.com`、`*.123912.com`（含 `/s/` 与 `/123pan/` 路径）
  - 迅雷 `pan.xunlei.com/s/...`
  - 移动 `yun.139.com/...`、`caiyun.139.com/...`
  - 天翼 `cloud.189.cn/t/...`、`cloud.189.cn/web/share?...`
  - UC `drive.uc.cn/s/...`
  - 光鸭 `www.guangyapan.com/...`
  - 通用 HTTP/HTTPS 直链返回 `{ kind: 'direct', url }`；非法协议（`javascript:`, `file:`）或乱码返回 `null`。
- `format.ts`（**纯函数，禁止 import 任何 `node:*` 模块，确保浏览器构建安全**）：
  - `sanitizeFilename`：清洗 `<>:"/\|?*`、控制字符、路径穿越 `../../etc/passwd`、Windows 保留设备名 `CON`/`NUL`/`PRN`/`COM1`、末尾点号与空格、空名 fallback；
  - `resolveUniqueName(filename, existsFn)`：纯函数版本，冲突时生成 `foo (1).mp4`、`foo (2).mp4`，无扩展名文件生成 `README (1)`；
  - `formatBytes`、`formatSpeed`、`formatEta` 边界值测试。

- [ ] **步骤 5：实现 `desktop/src/shared/pans.ts` 与 `desktop/src/shared/format.ts`**

- [ ] **步骤 6：运行安装、Vendor 同步、测试与类型检查**

运行：`npm install`、`npm run sync-vendor`、`npm run test`、`npm run typecheck`（在 `desktop/` 目录）
预期：全部测试 PASS，6 个离线 vendor 文件验证通过，零 TS 报错。

- [ ] **步骤 7：纯净子代理独立审查 Task 1，通过后本地 commit**

---

### 任务 2：原子串行 JSON 持久化层与真实协议外部下载器推送器

**文件：**
- 创建：`desktop/src/main/store/atomic-json.ts`
- 创建：`desktop/src/main/store/config-store.ts`
- 创建：`desktop/src/main/store/gm-store.ts`
- 创建：`desktop/src/main/external/aria2.ts`
- 创建：`desktop/src/main/external/abdm.ts`
- 创建：`desktop/src/main/external/bitcomet.ts`
- 创建：`desktop/src/main/external/idm.ts`
- 创建：`desktop/src/main/external/command-gen.ts`
- 创建：`desktop/src/main/external/index.ts`
- 测试：`desktop/tests/main/atomic-json.test.ts`
- 测试：`desktop/tests/main/config-store.test.ts`
- 测试：`desktop/tests/main/gm-store.test.ts`
- 测试：`desktop/tests/main/external-pushers.test.ts`

- [ ] **步骤 1：编写失败测试 `atomic-json.test.ts`、`config-store.test.ts`、`gm-store.test.ts`**

覆盖：
- `AtomicJsonWriter`：并发发起 25 次连续写（模拟 `initDefaultConfig()` 单 tick 连续 20 次 `GM_setValue`），保证串行不竞争、临时文件名唯一（`${filePath}.${pid}.${seq}.tmp`）、Windows `EPERM`/`EBUSY` 短退避重试、最终文件内容等于最后一次写入值、`flush()` 等待落盘完成、不留残留 `.tmp` 文件。
- `ConfigStore`：默认值生成、`update()` 深度合并并钳制数值边界（`defaultThreads` 1–16、`maxConcurrentTasks` 1–5、`speedLimitBps >= 0`）、损坏 JSON 文件回退默认值。
- `GMStore`：内存同步 `get`/`set`/`delete`/`getAll`、`flush()` 后新实例恢复完整数据、安全处理不可序列化/循环引用报错不污染内存。

- [ ] **步骤 2：实现 `atomic-json.ts`、`config-store.ts`、`gm-store.ts`**

- [ ] **步骤 3：编写失败测试 `external-pushers.test.ts`**

启动本地真实 Node `http.createServer` 模拟服务端，逐一验证真实协议：
- **Aria2**：`aria2.addUri`（有/无 `secret` 时 `params[0]` 是否带 `token:<secret>`，正确映射 `header`、`out`、`dir`）、`aria2.getVersion` 返回版本号。
- **ABDM**：严格对齐原脚本第 1545–1553 与 5652–5666 行：
  - `testAbdmConnection`：`POST /ping`，期望响应文本 `"pong"`；
  - `pushToAbdm`：`POST /start-headless-download`，body 为 `{ downloadSource: { name, description: "LinkSwift", link, headers, downloadPage? }, name, startDownload: true, folder? }`，带 `X-Api-Key`，期望响应文本 `"OK"`。
- **BitComet**：严格对齐原脚本第 5603–5626 行：
  - `pushToBitComet`：`POST` `application/x-www-form-urlencoded`，字段含 `url`、`save_path`、`file_name`、`connection=200`、`referrer`、`user_agent`、`cookie`，头含 `Authorization: Basic ...`、`Origin`、`Referer`；响应包含 `"Add task failed!"` 时返回 `ok: false`；
  - `buildBitCometLink` 生成合法 `bc://http/...` 地址。
- **IDM**：`buildIdmArgs` 校验返回 `['/d', url, '/p', dir, '/f', filename, '/n', '/a']` 参数数组（通过 `execFile` 执行，无 shell 注入）；`testIdmConfig` 校验路径存在性。
- **命令导出**：`generateCurlCommand`、`generateAria2cCommand` 校验含空格/引号/中文文件名及多 Header 时的安全转义。

- [ ] **步骤 4：实现全部外部推送器模块**

- [ ] **步骤 5：运行测试与类型检查**

运行：`npm run test`、`npm run typecheck`
预期：全部测试 PASS，零 TS 报错。

- [ ] **步骤 6：纯净子代理独立审查 Task 2，通过后本地 commit**

---

### 任务 3：原生高性能多线程分片下载引擎

**文件：**
- 创建：`desktop/src/main/download/probe.ts`
- 创建：`desktop/src/main/download/chunk-scheduler.ts`
- 创建：`desktop/src/main/download/rate-limiter.ts`
- 创建：`desktop/src/main/download/task-runner.ts`
- 创建：`desktop/src/main/download/download-manager.ts`
- 测试：`desktop/tests/main/chunk-scheduler.test.ts`
- 测试：`desktop/tests/main/rate-limiter.test.ts`
- 测试：`desktop/tests/main/task-runner.test.ts`
- 测试：`desktop/tests/main/download-manager.test.ts`

- [ ] **步骤 1：编写 `chunk-scheduler.test.ts` 与 `rate-limiter.test.ts` 失败测试**

覆盖：
- `planSegments(totalBytes, threads, minChunkBytes)`：
  - 明确公式：`actualThreads = Math.max(1, Math.min(threads, Math.floor(totalBytes / minChunkBytes)))`；
  - 覆盖 `totalBytes === 0`、小文件单片、多片连续无重叠、自定义较小 `minChunkBytes`；
  - `stealSegment(segments, minSplitRemaining)`：切分活跃长尾分片后总字节守恒且原分片 `end` 紧接新分片 `start`。
- `TokenBucketRateLimiter`：不限速直通、限速节流、`AbortSignal` 立即中断不悬挂 Timer。

- [ ] **步骤 2：实现 `probe.ts`、`chunk-scheduler.ts`、`rate-limiter.ts`**

`probe.ts` 显式处理：
- 重定向（最多 8 跳，仅允许 `http:`/`https:`，记录 `finalUrl`）；
- `206` 且有 `Content-Range: bytes 0-0/<total>` → `totalBytes = total, supportsRange = true`；
- `206` 但无 `Content-Range` → 绝不误读 `Content-Length: 1`，降级为单流未知大小；
- `416` → 自动回退发起不带 `Range` 的探测，准确识别 0 字节文件（`Content-Length: 0`）或不支持 Range 的资源；
- `200` → 读取 `Content-Length`（若缺失则 `totalBytes = 0, supportsRange = false`）；
- `Content-Disposition`（含 RFC 5987 `filename*=UTF-8''`）解析文件名。

- [ ] **步骤 3：编写 `task-runner.test.ts` 与 `download-manager.test.ts` 失败测试**

使用真实本地 Node `http.createServer`（确定性测试数据 + SHA-256 校验）覆盖全部场景：
1. **8 线程分片完整下载**（4MB 数据，显式传入 `minChunkBytes: 256 * 1024` 确保切出 8 分片）：SHA-256 100% 一致，`.lswift-<id>.part` 与 `.meta.json` 已清理。
2. **Work Stealing 加速**（4MB 数据，`minChunkBytes: 256 * 1024`, `minSplitRemaining: 256 * 1024`，故意延迟第 0 片响应）：确认触发窃取产生 `segments.length > 4` 且最终 SHA-256 100% 一致。
3. **暂停与断点续传**：中途 `pause()` 后验证 `.part` 与 `.meta.json` 保留；再次 `start()` 验证后续请求 `Range` 起始字节 > 0（跳过已下区间），最终 SHA-256 一致。
4. **非 Range 单流降级 & 0 字节文件 & 未知 Content-Length 分块流**：全部正确落盘无崩溃。
5. **503 重试恢复 & 403 过期标记**：首次 503 自动退避重试成功；返回 403 立即标记 `expired` 并保留 `.part`/`.meta.json`。
6. **同名并发任务不互相覆盖**：同时启动两个同名 `video.mp4` 任务，分别安全落盘为 `video.mp4` 和 `video (1).mp4` 且内容无串写。
7. **`DownloadManager` 并发排队、重启恢复、`updateUrlAndResume`**：`maxConcurrentTasks = 2` 提交 4 任务有序完成；重新加载持久化 `tasks.json` 后原 `downloading` 变 `paused`；过期任务调用 `updateUrlAndResume(id, newUrl, newHeaders)` 保留已下载字节续传成功。

- [ ] **步骤 4：实现 `task-runner.ts` 与 `download-manager.ts`**

严格落实审查要求的全部并发安全点：
- 临时文件路径按 `taskId` 命名；fresh 用 `'w+'`，续传用 `'r+'`；
- Worker 在 `await fh.write(...)` **之前** 截断并同步推进 `segment.downloaded`（失败回滚）；
- `inFlightWrites` Set 追踪全部在途写入，退出/暂停/完成时先 `await Promise.allSettled(inFlightWrites)` → `await fh.datasync()` → `await fh.close()` → 再 `rename`；
- `DownloadManager` 集成 `AtomicJsonWriter` 持久化任务队列，支持 `pauseAll()` 供 `before-quit` 优雅等待。

- [ ] **步骤 5：运行测试与类型检查**

运行：`npm run test`、`npm run typecheck`
预期：全部下载引擎测试 PASS，无未关闭句柄。

- [ ] **步骤 6：纯净子代理独立审查 Task 3，通过后本地 commit**

---

### 任务 4：Electron 主进程壳层、`WebContentsView` 池、`GM_*` 兼容层、脚本注入与 IPC

**文件：**
- 创建：`desktop/src/main/pan/gm-xhr.ts`
- 创建：`desktop/src/main/pan/script-injector.ts`
- 创建：`desktop/src/main/pan/view-manager.ts`
- 创建：`desktop/src/main/ipc.ts`
- 创建：`desktop/src/main/index.ts`
- 创建：`desktop/src/preload/shell-preload.ts`
- 创建：`desktop/src/preload/pan-preload.ts`
- 测试：`desktop/tests/main/script-injector.test.ts`
- 测试：`desktop/tests/main/gm-xhr.test.ts`

- [ ] **步骤 1：编写 `script-injector.test.ts` 与 `gm-xhr.test.ts` 失败测试**

- `script-injector.test.ts`：
  - `matchesScriptPattern(url)` 全量测试原脚本第 24–63 行全部 `@match` 规则（9 大网盘 + 6 个 123 域名 + `openapi.baidu.com` + `caiyun.139.com` + `alipan.com`），无关域返回 `false`；
  - `buildInjectionBundle(vendorDir, options)`：验证剥离 `==UserScript==` 头部后产物不含任何 `unpkg.com` 外链、包含 IIFE 的 `define`/`module`/`exports` 遮蔽与 `jQuery.noConflict(true)`、包含一次性 `claim(nonce)` 桥接调用、包含 `SL.base.download` 接管包装且按 `0..100` 汇报 `progress` 并 resolve `{ status: 200, statusText: 'OK', readyState: 4, response: null, finalUrl }`。
- `gm-xhr.test.ts`（用真实本地 Node `http.createServer`）：
  - 测试 GET/POST、自定义 `User-Agent`/`Referer`/`Origin` 及空字符串头、数组头；
  - 测试 302 重定向保留 `#hash` 于 `finalUrl`，每跳调用 `cookieProvider.getCookies(url)` 并把 `Set-Cookie` 回写 `cookieProvider.setCookie(url, cookie)`；
  - 测试 `gzip` 自动解压；
  - 测试 `responseHeaders` 返回原始 `"Key: val\r\n..."` 字符串；
  - 测试 `readyState === 2` 回调内触发 `abort()` 静默中断（不触发 `onload` 也不触发 `onerror`）；
  - 测试 `responseType: 'json'` 与 `'text'` 同时回填 `response` 与 `responseText`。

- [ ] **步骤 2：实现 `gm-xhr.ts` 与 `script-injector.ts`**

- `gm-xhr.ts`：纯 Node `http/https` + `zlib` 实现，接受依赖注入的 `CookieBridge`（主进程接入 `session.fromPartition('persist:linkswift-pan').cookies`，单测可直接注入内存 CookieJar），仅允许 `http:`/`https:`。
- `script-injector.ts`：
  - 剥离原脚本 `// ==UserScript== ... // ==/UserScript==` 头部；
  - 生成单层 IIFE：调用 `window.__LINKSWIFT_BRIDGE_BOOTSTRAP__.claim(nonce)` 获取受保护桥接对象；遮蔽 `define`/`module`/`exports`；加载离线 `jquery`/`sweetalert2`/`md5` 后恢复宿主全局；注入完整 `GM_*`（含 `GM_info`、`GM_getValue`/`GM_setValue`/`GM_deleteValue` + `onStoreChanged` 实时同步、`GM_getResourceText`、`GM_setClipboard`、`GM_openInTab`、`GM_registerMenuCommand` + `onTriggerMenu`、`GM_xmlhttpRequest`（先规范化 `URLSearchParams`/`number` 为字符串，`abort` 为自有属性）、以及子窗口专属 `window.close` 覆写）；运行原版脚本；挂载 `desktop-bridge` 接管 `SL.base.download`（挂 `SL.temp.request[extra.index]`、按 `0..100` 回调 `onProgress`、resolve `response: null`、支持运行时开关 `autoInterceptScriptDownload`）。

- [ ] **步骤 3：实现 `pan-preload.ts` 与 `shell-preload.ts`**

- `pan-preload.ts`（输出 `.cjs`，`sandbox: true`）：
  - 监听主进程注入前发来的 `gm:set-nonce`（或经 `ipcRenderer.sendSync('gm:register-nonce')` 领取一次）；
  - 通过 `contextBridge.exposeInMainWorld('__LINKSWIFT_BRIDGE_BOOTSTRAP__', { claim(nonce) })` 一次性返回完整桥接方法：`getStoreSnapshotSync`、`setValue`、`deleteValue`、`onStoreChanged`、`setClipboard`、`openInTab`、`closeSelf`、`registerMenu`、`onTriggerMenu`、`xhrSend`、`xhrAbort`、`onXhrEvent`、`enqueueDownload`、`cancelDownload`、`onTaskProgress`、`getAutoInterceptSync`、`onAutoInterceptChanged`。
- `shell-preload.ts`（输出 `.cjs`，`sandbox: true`）：
  - 暴露强类型 `window.linkswift`（严格实现 `DesktopApi`）。

- [ ] **步骤 4：实现 `view-manager.ts`、`ipc.ts`、`index.ts`**

- `view-manager.ts`：
  - `WebContentsView` 与 OAuth 弹窗统一 `contextIsolation: true, nodeIntegration: false, sandbox: true, partition: 'persist:linkswift-pan'`；
  - 监听 `dom-ready`（清空旧 `menuCommands` 再按 `@match` 注入）和 `did-navigate-in-page`（适配 SPA 跳转）；
  - 监听 `before-input-event` 捕获 `Ctrl+K` 转发主渲染进程打开命令面板；
  - 监听 `persist:linkswift-pan` 的 `will-download` 接管原生下载；
  - `setBounds` 执行 `Math.round()` 且宽高 `>= 0`；
  - LRU 上限 4 个活跃视图，淘汰时 `removeChildView` + `webContents.close({ waitForBeforeUnload: false })`；
  - `GM_openInTab` 匹配域开可控子窗口（挂 `pan-preload` + 脚本注入 + 允许 `closeSelf`），非匹配域 `shell.openExternal`（限定 `http:`/`https:`）；
  - 登录态 Cookie 探测刷新侧栏绿点。
- `ipc.ts`：
  - `event.sender` 严格分权校验（主壳通道仅允许 `mainWindow.webContents`；`gm:*` 仅允许已注册 pan/popup `webContents` + `matchesScriptPattern(event.senderFrame.url)`）；
  - 补齐 `download:update-url`、`app:copy-text`、`app:open-external`、`external:test`（覆盖 Aria2/ABDM/BitComet/IDM）；
  - `gm:set` / `gm:delete` 更新后立即向所有已注册 pan 视图与匹配子窗口广播 `gm:changed`；
  - `app:update-config` 同步 `nativeTheme.themeSource = config.theme` 与 `autoInterceptScriptDownload` 广播。
- `index.ts`：
  - 单实例锁；
  - `BrowserWindow` 使用 `titleBarStyle: 'hidden'`（保留 Win11 原生圆角与 Snap Layouts），`width: 1240, height: 780, minWidth: 960, minHeight: 620`；
  - 托盘图标与菜单；
  - `before-quit` 采用 `isQuitting` + `event.preventDefault()` → `await Promise.allSettled([downloadManager.pauseAll(), gmStore.flush(), configStore.flush()])` → `app.exit(0)`。

- [ ] **步骤 5：运行测试与类型检查**

运行：`npm run test`、`npm run typecheck`
预期：全部测试 PASS，零 TS 报错。

- [ ] **步骤 6：纯净子代理独立审查 Task 4，通过后本地 commit**

---

### 任务 5：2A 浮岛温润白瓷（+ 暗黑切换）React 渲染层与动效精修

**文件：**
- 创建：`desktop/src/renderer/index.html`
- 创建：`desktop/src/renderer/main.tsx`
- 创建：`desktop/src/renderer/styles/tokens.css`
- 创建：`desktop/src/renderer/styles/app.css`
- 创建：`desktop/src/renderer/store/useAppStore.ts`
- 创建：`desktop/src/renderer/components/Sidebar.tsx`
- 创建：`desktop/src/renderer/components/TopBar.tsx`
- 创建：`desktop/src/renderer/components/PanViewport.tsx`
- 创建：`desktop/src/renderer/components/DownloadCenter.tsx`
- 创建：`desktop/src/renderer/components/CommandPalette.tsx`
- 创建：`desktop/src/renderer/components/SettingsView.tsx`
- 创建：`desktop/src/renderer/components/Toast.tsx`
- 创建：`desktop/src/renderer/App.tsx`

- [ ] **步骤 1：编写 `tokens.css` 与 `app.css`**

严格落实 Spec §5.1 令牌与动效：
- 2A 温润白瓷（`#f3f1ec` 外壳 + `#ffffff` 悬浮画布 `border-radius: 14px` + `#2f5cf5` 靛蓝）与曜石暗黑 `[data-theme="dark"]` 双主题；
- 弹簧曲线 `--ease-spring` / `--ease-snappy` / `--ease-bounce`；
- 侧栏白瓷浮雕滑块 `.nav-slider`（`translateY` 追踪，非网盘视图淡出）；
- 下载进度条流光 `@keyframes shimmer` + 16 线程分片色块呼吸 `@keyframes seg-pulse`；
- 顶部栏内嵌弹性 Toast（`<= 36px` 高，绝不越界进 `WebContentsView` 区域）；
- `@media (prefers-reduced-motion: reduce)` 完整降级。

- [ ] **步骤 2：编写 `useAppStore.ts` 与全部 7 个组件 + `App.tsx`**

关键联动保证：
- 订阅主进程 `onOpenCommandPalette`（接收 `WebContentsView` 转发的 `Ctrl+K`）以及壳层自身 `window.keydown` 的 `Ctrl+K`/`Escape`；
- 只要 `viewMode !== 'pan'` 或 `commandPaletteOpen` 或 `scriptMenuOpen`，立刻调用 `window.linkswift.pan.setVisible(false)`，回到纯网盘视图时立即恢复 `setVisible(true)` 并同步坐标；
- `DownloadCenter` 支持筛选、新建直链任务、实时 16 线程分片可视化条、暂停/继续/重试、**过期直链“更新直链续传”内联输入**、打开文件夹、4 大外部下载器推送、复制 `curl`/`aria2c` 命令、删除/清空已完成；
- `CommandPalette` 调用 `detectShareLink` 识别 9 大网盘分享链接（有提取码自动调用 `app.copyText` 复制并提示，回车跳转网盘打开）或直链（一键内置引擎下载或推送外部下载器）；
- `SettingsView` 包含默认目录选择、线程/并发/限速、自动接管脚本开关、4 大外部下载器配置与一键连通测试（带 IDM CLI 提示）、主题切换（实时更新 `data-theme` 与主进程 `nativeTheme`）、离线脚本版本与 AGPL-3.0 声明。

- [ ] **步骤 3：运行类型检查与完整生产构建**

运行：`npm run typecheck`、`npm run build`
预期：零 TS 报错，`desktop/out/main/index.js`、`desktop/out/preload/shell-preload.cjs`、`desktop/out/preload/pan-preload.cjs`、`desktop/out/renderer/index.html` 全部生成。

- [ ] **步骤 4：纯净子代理独立审查 Task 5，通过后本地 commit**

---

### 任务 6：打包配置、端到端实测验证与阶段交接文档

**文件：**
- 创建：`desktop/resources/icon.svg`、`desktop/resources/icon.png`（256x256 PNG，由原脚本内嵌 SVG 生成）
- 创建：`desktop/electron-builder.yml`
- 创建：`LinkSwift/docs/superpowers/handoffs/2026-12-17-linkswift-desktop-v1-handoff.md`

- [ ] **步骤 1：生成高质量应用图标并配置 `desktop/electron-builder.yml`**

- `appId: com.linkswift.desktop`, `productName: LinkSwift Desktop`
- `files: ["out/**/*", "package.json"]`
- `extraResources: [{ from: "resources/vendor", to: "vendor" }]`
- `win: { icon: "resources/icon.png", target: ["portable", "nsis"] }`
- `asar: true`

- [ ] **步骤 2：全量自动化验证与 Windows 打包实测**

运行：
```powershell
cd desktop
npm run sync-vendor
npm run test
npm run typecheck
npm run build
npm run pack:dir
```
并回到根目录验证：
```powershell
git diff -- "（改）网盘直链下载助手.user.js" package.json
npx eslint .
```
预期：
- 所有 Vitest 用例 100% PASS；
- `typecheck`、`build` 零报错；
- `desktop/release/win-unpacked/LinkSwift Desktop.exe` 成功生成且 `desktop/release/win-unpacked/resources/vendor/` 6 个文件完整；
- 根目录原脚本与 `package.json` `git diff` 为空，根目录 `npx eslint .` 保持原基线（不扫描 `desktop/`）。

- [ ] **步骤 3：纯净子代理最终全量审查，通过后本地 commit**

- [ ] **步骤 4：编写阶段交接文档并同步长期记忆**

写入 `LinkSwift/docs/superpowers/handoffs/2026-12-17-linkswift-desktop-v1-handoff.md`，同步关键项目决策与进度到记忆。
