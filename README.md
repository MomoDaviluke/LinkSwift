<div align="center">

<img src="desktop/resources/icon.png" alt="LinkSwift Desktop Logo" width="88" height="88" />

# LinkSwift Desktop

**原生统一 10 大网盘 + WebDAV/AList 高速桌面下载工作台**

[![Latest Release](https://img.shields.io/github/v/release/MomoDaviluke/LinkSwift?label=Download&logo=github&style=for-the-badge&color=16a34a)](https://github.com/MomoDaviluke/LinkSwift/releases/latest)
[![Stars](https://img.shields.io/github/stars/MomoDaviluke/LinkSwift?label=Stars&logo=github&style=for-the-badge&color=f59e0b)](https://github.com/MomoDaviluke/LinkSwift/stargazers)
[![Forks](https://img.shields.io/github/forks/MomoDaviluke/LinkSwift?label=Forks&logo=github&style=for-the-badge&color=64748b)](https://github.com/MomoDaviluke/LinkSwift/network/members)
[![License](https://img.shields.io/github/license/MomoDaviluke/LinkSwift?label=License&style=for-the-badge&color=2563eb)](./LICENSE)
<br/>
![Electron](https://img.shields.io/badge/Electron-34-47848F?style=for-the-badge&logo=electron&logoColor=white)
![React](https://img.shields.io/badge/React-18-149ECA?style=for-the-badge&logo=react&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/Vitest-653%20Passed-16a34a?style=for-the-badge&logo=vitest&logoColor=white)
![Platform](https://img.shields.io/badge/Windows-x64%20Portable-0ea5e9?style=for-the-badge&logo=windows&logoColor=white)

> 基于开源项目 [hmjz100/LinkSwift](https://github.com/hmjz100/LinkSwift) 深度二次开发的原生桌面端分支，完整保留原版用户脚本并构建了独立的高性能 **LinkSwift Desktop v2.0** 桌面客户端。

</div>

---

> [!IMPORTANT]
> **合规与技术中立声明**
> 本项目仅通过各网盘服务商的公开/官方接口获取文件下载地址，**不承诺也不实现任何服务端非会员限速绕过或破解**。实际下载速度取决于各网盘服务商策略、账号权益与用户网络环境；内置引擎专注于高吞吐本地并发承载、稳态续传、防断流与低资源占用体验。

---

## 下载使用（Windows 免安装便携版）

前往 [GitHub Releases](https://github.com/MomoDaviluke/LinkSwift/releases/latest) 直接下载最新免安装程序，双击即可运行（无需安装浏览器插件）：

- **Windows x64 便携版**：[`LinkSwift-Desktop-2.0.0-portable.exe`](https://github.com/MomoDaviluke/LinkSwift/releases/latest/download/LinkSwift-Desktop-2.0.0-portable.exe)
- **校验文件**：[`SHA256SUMS.txt`](https://github.com/MomoDaviluke/LinkSwift/releases/latest/download/SHA256SUMS.txt)

---

## 核心特性

- **全 10 盘 + WebDAV / AList 原生文件台（0 `WebContentsView`）**
  - 统一 `PanDriver` 插件架构覆盖 **百度、夸克、UC、阿里、123、天翼、移动、迅雷、光鸭、蓝奏云** 全部 10 大网盘，以及通用 **WebDAV / OpenList(AList) / NAS**（最多 16 个挂载点）。
  - 告别浏览器壳子与页面广告弹窗；顶栏保留一键「网页兼容」逃生开关，遇到验证码或特殊网页操作随时切换，并支持闲置/托盘自动休眠释放内存。
- **独立 `utilityProcess` 千兆级多线程下载引擎**
  - 独立子进程隔离下载 I/O，支持 HTTP Range 分片并发（自适应并发最高 64 线程）、动态 Work Stealing、多镜像聚合、断点续传、SHA-256 完整性校验与按网盘自动分类归档。
- **全盘 403/410 自动续链**
  - 通过 `LinkRefreshCoordinator` + `BaiduLinkRefreshProvider` + 通用 `DriverLinkRefreshProvider` 覆盖全部 9 个目录型云盘；直链过期自动重新取链并无缝续传，同时严格替换请求头与清理过期镜像，防止 `Cookie`/`Authorization` 跨 CDN 泄露。
- **专注 / 游戏模式一键限速**
  - 顶栏、系统托盘与设置页三端实时同步；一键切换专注限速（默认 `2 MiB/s`，支持预设与自定义）避免下载抢占游戏延迟或会议带宽，关闭后精准恢复原有常规限速。
- **无密配置与跨盘台账迁移**
  - 支持将常规配置、自定义站点、WebDAV 挂载列表与跨盘资源台账导出为版本化 JSON 备份，**严格剥离所有密码、Token、Aria2 Secret、Cookie 与本机路径**；导入时有界读取（`<= 4 MiB`），完整保留本机加密密码与有效下载目录，便携版换机无痛迁移。
- **零摩擦聚合工作台 & 外部下载器推送**
  - 轻量「聚合工作台」零网页冷启动、克制型全局剪贴板链接识别、分享页提取码自动填充、跨盘资源台账管理，支持一键推送至 **Aria2 / BitComet / AB Download Manager / IDM**，提供 2A 温润白瓷 / 曜石暗黑双主题。

---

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
npm install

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
│   └── tests/                   # 55 个测试文件（653 条 Vitest 单测）+ Electron 离线验收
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
