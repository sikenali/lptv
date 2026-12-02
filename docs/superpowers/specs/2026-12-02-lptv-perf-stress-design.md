# LPTV 流畅度压力测试设计

日期：2026-12-02
主题：本地重建 AppImage+LPK，写脚本自动化测 AppImage/CDE/智慧屏的启动、点击、换台卡顿（卡顿/不流畅）。

## 意图与为什么

用户要求：本地重新构建 exe/lpk/appimage，然后写脚本自动化测试 appimage 以及 cde 和智慧屏的启动、点击、换台是否存在卡顿、不流畅。示例：连续打开 50 次、循环切换频道 50 次。

现有 `scripts/` 测试（smoke_appimage / stress_switch / test_all）只断言「进入播放态、有画面」，测不到卡顿。本设计补齐「流畅度」量化：启动耗时、换台耗时、主线程长任务、掉帧。

## 目标 / 非目标 / 反目标

目标：
- 本地构建 AppImage + LPK。
- 写本地 QA 脚本，用 chrome-remote-interface（CDP）量化：
  - 真 AppImage（CDE/桌面模式）：启动 ×50、换台 ×50。
  - 智慧屏（真实 inject.js、stub 媒体）：换台 ×50。
- 输出 p50/p95/max + 长任务 + 掉帧，按阈值给 PASS/FAIL。

非目标：
- 不在本地构建 exe（本机无 wine，exe 由 CI 构建）。
- 不在本机跑智慧屏真机模式（需容器/xpra）——用模拟页测前端真实代码。
- 不改产品代码、不给产品引入依赖。
- 不推送 `scripts/`（已 gitignore）。

反目标：
- 用 `--virtual-time-budget` 加速时间 → 耗时数字失真，禁用（全程实时跑）。
- 把测试依赖混入 electron 应用依赖。
- 只测「到了播放态」而不断言流畅度。

## 约束

- wine 缺失 → exe 只能 CI 构建。
- 无 xpra、非容器 → 智慧屏真机模式跑不了。
- Node v20（无全局 WebSocket）→ CDP 需 chrome-remote-interface（纯 JS 小依赖）。
- YSP 网络可达、DISPLAY=:20 可用 → 真 AppImage 可真实切台加载直播流。
- `scripts/` 已 gitignore → 新脚本与驱动全部放 `scripts/perf/`，本地专用。

## 方案（已选 A）

- A. Node + chrome-remote-interface（**已选**）：一个驱动连真 AppImage（CDE）与 headless Chrome（智慧屏模拟页），采集耗时/长任务/掉帧。实时运行。
- B. Playwright：更省事但依赖重（chromium 约 150MB），弃。
- C. 日志 + xdotool：零依赖但测不到长任务/掉帧，弃。

## 测法细节（如何测「卡顿」）

真 AppImage（CDE）：
- 启动：spawn AppImage（`APPIMAGE_EXTRACT_AND_RUN=1 --no-sandbox --remote-debugging-port`）→ CDP 首帧/load。×50。p50/p95/max + 慢启动计数。
- 换台：CDP 注入 `PerformanceObserver('longtask')` + rAF 帧间隔探针；点击频道面板项（`.lv-left-item[data-pid]`）→ 轮询 `__lptv.currentPid===pid` 且视频就绪（`readyState>=2 && videoWidth>0 && !paused`）。真实墙钟。×50。记录每次耗时、窗口内长任务、掉帧。

智慧屏（模拟页 `smart-perf.html`，加载 `../../web/inject.js` + stub `__LPTV_CHANNELS`/video/频道面板）：
- 同换台指标，stub 媒体 → 测前端 UI 管线（不含网络/解码）。×50。实时（无虚拟时间）。

## 阈值（首跑校准，实测值）

> 实测基线（本机，AppImage 105M，YSP 网络可达）：启动 50 轮 p50=1196ms/p95=2033ms/max=4584ms；换台 15 轮样本 p50≈2.6s/p95≈4.7-5.9s/max≈5.7-6.9s，长任务均值≈2.3/轮、掉帧≈2-3.4%、fpsP5≈24-30；智慧屏 15 轮长任务=0、fpsP5=59。

- 启动耗时：p95 < 8s、max < 12s（冷启动首次含解压+YSP 可达 ~12-14s，热启动 ~1.2-2s；阈值按分布尾部留 ~1.5× 裕量）。
- 换台耗时：p95 < 8s、max < 10s（真实流含网络+解码；实测尾部个别轮可达 5.7-6.9s，p95 按 1.5× 裕量设 8s）。
- 长任务：换台窗口内 >200ms 长任务 **均值 ≤ 4/轮**（实测基线 ≈2.3/轮；绝对计数随轮数增长，用均值门控。这些长任务源自 YSP 视频解码——智慧屏模拟页 `long>200ms=0` 证明 LPTV 自身 UI 管线干净）。
- 掉帧：掉帧占比 < 5%；帧率用 **fpsP5**（1000 / p95(帧间隔)）≥ 20（绝对 minFps 被单个卡顿帧主导，实测可低至 1-2，不适合作硬门；fpsP5 实测基线 24-30）。

阈值全部可配置（环境变量 `LPTV_STARTUPP95`/`LPTV_SWITCHP95`/`LPTV_LONG200PERMAX`/`LPTV_DROPRATIOMAX`/`LPTV_MINFPSMIN` 等 / 参数），首跑输出实测分布供调阈值。

## 结构

- `scripts/perf/stress_perf.sh` — 入口：`bash scripts/perf/stress_perf.sh [--build] [--rounds 50] [--app <AppImage>]`
  - `--build`：`cd electron && npm run dist`（AppImage）；`lpk/rchrome/` 下 `CHROME_APPIMAGE=<appimage> lzc-cli project build -f lzc-build.yml`（LPK，需先 AppImage）。
  - 跑真 AppImage CDE 启动/换台 + 智慧屏模拟页，打印汇总，按阈值退出码。
- `scripts/perf/package.json` + `node_modules/`（chrome-remote-interface，首次 `npm i`）。
- `scripts/perf/driver.js` — CDP 驱动。
- `scripts/perf/smart-perf.html` — 智慧屏实时性能页（加载 `../../web/inject.js`）。

## 留待实现者

- 具体 CDP 等待/轮询细节、探针注入时机。
- 阈值初值待首跑实测校准。
