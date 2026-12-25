<div align="center">

<img src="desktop/resources/icon.png" alt="LinkSwift Desktop Logo" width="88" height="88" />

# LinkSwift Desktop

**在 Windows 上管理 10 个网盘和 WebDAV 下载，随时暂停、继续，查看每个任务的速度和进度。**

[**下载 LinkSwift.exe**](https://github.com/MomoDaviluke/LinkSwift/releases/latest/download/LinkSwift.exe) · [更新记录](https://github.com/MomoDaviluke/LinkSwift/releases/latest) · [SHA-256 校验文件](https://github.com/MomoDaviluke/LinkSwift/releases/latest/download/SHA256SUMS.txt)

Windows 10 / 11 x64　·　免安装　·　个人维护分支

</div>

![LinkSwift 下载中心，展示传输速度、文件进度和任务操作](docs/images/download-center.png)

*图中为离线测试任务，速度和文件名均为示例。*

## 开始使用

1. 从本仓库的 [发布页](https://github.com/MomoDaviluke/LinkSwift/releases/latest) 下载 `LinkSwift.exe`，双击启动。更新时先从系统托盘退出旧版，替换程序即可。
2. 选择网盘并登录，或按 `Ctrl + K` 粘贴分享链接或 HTTP 直链。使用 WebDAV 时，可以连接 NAS 或 OpenList（AList）。
3. 在下载中心查看任务。点击文件名展开详情，可查看实际连接数、目标并发、估算的单连接均速和重试次数。

当前便携版为 **2.0.0 修订版 2**，未做代码签名。可在下载目录用 PowerShell 执行 `Get-FileHash .\LinkSwift.exe -Algorithm SHA256`，与发布页的校验文件比对。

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

---

## 架构概览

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

- **主进程加密存储**：所有网盘 Token 与 WebDAV 密码通过 Electron `safeStorage` 在主进程加密落盘，绝不回传渲染层、错误弹窗、诊断日志、`downloads.json`、`.meta.json` 或备份文件。
- **严格隔离与校验**：渲染层与共享层零 `node:*` 引用，所有 IPC 强制校验发送者与入参；下载直链校验 HTTPS 白名单主机，拒绝嵌入凭据与私网/回环地址；WebDAV 零依赖 XML 解析器防 XXE 与路径穿越。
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
npm test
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
│   └── tests/                   # 56 个测试文件（699 条 Vitest 用例）+ Electron 离线验收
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
