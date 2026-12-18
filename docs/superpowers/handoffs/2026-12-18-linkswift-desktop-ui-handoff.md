# LinkSwift 桌面版下载中心交接

2026-12-18 · Windows 本地调试 · 分支 dev · 基线 8a5d373 加当前工作区未提交改动

## 先看这里

用户已确认保留标准与紧凑两种模式，首次默认标准，允许切换并记住选择。正式下载中心已接入。后续继续本地开发，不推送、不发布。保留未跟踪文件以及之前的下载日志、夸克诊断、脚本和进度推送改动。不要直接重置工作区。当前成果没有独立提交，单独检出基线会丢失这些功能。

工作目录为 C:\Users\Administrator\Desktop\link\LinkSwift\desktop。父级才是 Git 仓库根目录。[优化方案](../plans/2026-12-18-linkswift-desktop-optimization.md) 的第 8 节是上一批记录。正式界面进度以本文为准。已有 release/local-quark 和 release/local-debug 中的便携版均早于本次正式界面改造。本轮完成 npm run build 到 out，没有重新制作安装包或便携版。

## 当前实现

| 功能 | 入口和约定 |
|---|---|
| 首页与偏好 | src/renderer/store/useAppStore.ts 首次和重启进入下载中心，选择网盘才加载。src/shared/types.ts、src/main/store/config-store.ts 管理 downloadDensity，值为 standard 或 compact。缺失或非法初值回退标准，修改主题或线程设置不会覆盖密度 |
| 下载列表 | src/renderer/components/DownloadCenter.tsx、src/renderer/styles/downloads.css。支持文件名和来源搜索、单独筛选暂停任务、固定列头、按宽度收起侧栏。点文件名或箭头展开详情，包含分片、入口、响应流、采样传输数、重试、路径及任务编号。外部推送、复制命令、删除和定位入口在详情里 |
| 动效与性能 | 密度滑块、详情展开、悬停反馈和进度条使用短过渡。关闭常驻脉冲与扫光。减少动态效果时禁用列表过渡。TaskRow 使用 memo，收起时不渲染分片，离屏行用 content-visibility。SpeedTrend.tsx 从全局采样绘制总速趋势。周期消息只传活跃任务，状态变化保留全量同步 |
| 本地诊断 | src/main/download/download-log.ts、task-runner.ts、download-manager.ts、src/main/ipc.ts、src/preload/shell-preload.ts。下载中心底部打开日志目录，默认 %APPDATA%\linkswift-desktop\logs。download.jsonl 和 download.previous.jsonl 每份 2 MiB。诊断样本约两秒一次，配置线程上限不等于响应流数 |
| 夸克与会话 | src/main/pan/link-diagnostics.ts、login-monitor.ts、script-injector.ts。脚本源在仓库根目录的（改）网盘直链下载助手.user.js，构建同步至 resources/vendor。不要只改同步副本。已区分前置校验、个人盘和分享页的错误，真实登录故障仍未定因 |

## 本轮快速验证

在 desktop 目录执行。离线桌面测试使用隔离目录、模拟任务、回环 HTTP 和正式 React 页面，不访问真实网盘。命令可依次复跑。

~~~powershell
Set-Location 'C:\Users\Administrator\Desktop\link\LinkSwift\desktop'
git status --short --branch
npm run typecheck
npm test
npm run test:desktop
npm run build
git diff --check
~~~

- 类型检查通过。最终默认 npm test 为 16 个测试文件、244 项全部通过。首次有 6 项渲染测试缺少新参数 speedHistory，已修正 tests/renderer/downloadFeedback.test.ts 模拟输入，原有错误恢复断言保留。
- npm run test:desktop 通过。tests/desktop/controls.ts 验证标准默认、切换紧凑、重启保留、切回标准、搜索、展开详情和下载操作。暂停重启、410 换链、404 重试、日志留存、三个文件的 SHA-256 校验通过。
- tests/desktop/session.ts 的普通隐藏窗口曾在帧采样时停滞。切换测试窗口为离屏渲染后通过，正式应用窗口未切换。测试覆盖深色主题、减少动态效果下进度条过渡关闭、无横向溢出和无无限动画。已通过 npm run build 和 git diff --check，后者只覆盖已跟踪改动。

| 正式窗口内容区 | 标准首屏完整任务 | 紧凑首屏完整任务 |
|---|---:|---:|
| 960 × 620 | 5 | 7 |
| 1240 × 780 | 8 | 11 |
| 1440 × 900 | 10 | 13 |

性能快测在 1440 × 900 紧凑模式下使用 1,000 条模拟任务，每 250 毫秒推送 3 项活跃任务。10 次交替搜索及清除，输入到两次动画帧回调的 P95 为 121 毫秒。100 次每帧滚动 80 像素，帧间隔 P95 为 17 毫秒。单次离屏抽样，非真实前台长期性能结论。性能数字只打印，测试没有把阈值作为失败条件。查看 Production 输出，Preview 是先前的独立原型。

## 下次开发顺序

1. 从当前工作区运行 npm run dev 检查真实窗口。优先看 100%、125%、150% 缩放下的长文件名、深色明暗对比、键盘焦点、详情底部菜单、原生网盘页面遮挡及返回下载中心。重启记住密度已做，恢复上次所在页面尚未做。若要便携版，在构建通过后用下方本地命令生成到独立目录，保留旧包。
2. 在前台重复测三轮，每轮 60 秒，记录 CPU、内存、筛选和滚动 P95。方案目标为筛选不超过 150 毫秒，滚动帧间隔不超过 33 毫秒。若超标，优先分析筛选后 1,000 行重新挂载及周期更新时的列表遍历。当前尚未做完整虚拟列表、批量选择或详情重试时间线。
3. 用正常登录的夸克账号验证个人盘和分享页。若取链仍提示登录，查 resolve 事件的 operation、page、phase、result、http、code、mode，成功入队后根据同一 operation 查 queued，再按任务 id 看下载。未验证前不改授权流程，不采集账号、Cookie、令牌或完整直链。
4. 百度实际低速仍待真实任务验证。对照全局限速、分片支持、活跃流、重试和本地写入，不用离线吞吐或界面帧率代替真实网速。其余网盘逐个记录验收结果。

~~~powershell
.\node_modules\.bin\electron-builder.cmd --win portable --publish never --config.directories.output=release/local-ui
~~~
