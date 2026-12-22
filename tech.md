# LPTV 技术路线与原理（重构梳理）

> 日期：2026-12-22 · 基线：`main` 分支当前实现  
> 范围：交付链路、播放与传输原理、注入式 UI、模式判定、启动/容错、演进与取舍。  
> 说明：`docs/tv.md` 是 2026-11-23 的分析稿；其中“CDE 原生投射默认、x264 软编、视频钳 1280×720”等结论已被后续提交更新，本文以当前代码与 `lpk/content/*` 为准。

---

## 0. 先对齐两个概念（重要）

你提到的“之前的 SPA+CDE 流畅”与“现在智慧屏的 HTML5 浏览器模式”，在代码里其实是两条不同的播放链路，不能混为一谈：

| 说法 | 代码/链路 | 本质 | 流畅度来源 |
|---|---|---|---|
| **SPA 网页播放器** | `web/index.html` + `bridge.js` + `inject.js`，把央视频 TV 页放进**同源 iframe** | 浏览器/WebView **本地直接解码 YSP 的 H.264-over-MSE**，不经过 xpra | 没有“解码→渲染→捕获→再编码→再解码”的二次链路，链路最短，理论上最流畅 |
| **CDE 远程桌面** | catlink 原生客户端 + xpra 把**容器内 Electron 窗口**投射到桌面 | 远程桌面客户端做解码 + 桌面合成/缩放，容器侧还要捕获/编码 | 取决于编码画布大小、编码器（VAAPI/x264）、客户端实现；原生客户端比 HTML5 canvas 重 |
| **当前智慧屏“HTML5 浏览器模式”** | `lpk/ui` → `/web/catlink-wrap.html` → 内嵌 iframe `/catlink/`（xpra HTML5 客户端）→ 容器内 Electron 窗口 | 浏览器只负责**解码 xpra 传输的 H.264 画面并画到 canvas**；真正解码 YSP 的是容器里的 Electron | 轻量 HTML5 客户端 + 小画布/1:1 + 当前 VAAPI 硬编/25fps/IDR 加固；但**仍然多了一层 xpra 捕获与再编码** |

**结论：**
- 如果“之前的 SPA+CDE”指的是**纯 SPA 本地解码**，那它确实链路最短、体感最流畅；但它依赖 **Service Worker 代理央视频跨域接口**，在部分智慧屏浏览器/缓存环境下会返回 `10012 请求异常`，所以当前入口最终回退到了 **xpra HTML5 包装页**（见第 6 节演进）。
- 现在的“智慧屏 HTML5 浏览器模式”不是纯 SPA，而是 **“HTML5 包装页 + xpra HTML5 客户端 + 容器 Electron 播放器”**；它的目标是 **兼容性/稳定性优先**，通过一系列加固把流畅度拉到可用水平，但性能上限仍不如纯本地解码。
- **当前默认主链路（LPK）**：智慧屏与 CDE 都从 `/web/catlink-wrap.html` 进入，走 `/catlink/` → 容器 xpra → 容器 Electron（官方页 + `inject.js`）。Android 仍走纯 SPA（`bridge.js` + iframe）。纯 Web `/web/` 保留用于 Android/调试/回退。

---

## 1. 设计总原则

LPTV 的定位不是“重写一个电视播放器”，而是：

> **薄壳 + 复用官方播放页 + 注入增强 UI；播放永远由官方页面完成。**

围绕这句话，代码遵循五条原则：

1. **不重写解码/协议**
   - 央视频 TV 页是纯 **H.264-over-MSE**（无 EME/DRM）。Electron 官方构建带 H.264 专有编解码器，浏览器/WebView 本身也能解。
   - LPTTV 不自己做 HLS/CMG 解密/解码，只**复用官方 `video` 元素**与官方播放器；`inject.js` 负责把官方视频铺满视口、注入 UI、切台与看门狗。
2. **一套前端，多壳适配**
   - `web/inject.js` 是唯一 UI 前端（单文件 vanilla JS，无框架）。
   - Electron 的 `preload.js` 通过 `contextBridge` 暴露 `window.lptv`（Promise 契约）；网页/Android 用 `web/bridge.js` 实现**同一套 `window.lptv` 契约**；Android 的 `inject.js` 与 `web/inject.js` 保持字节一致（构建时同步）。
   - 壳只提供“环境 + 桥 + 窗口/存储/资源”，UI 逻辑不在各端重复实现。
3. **模式必须显式判定，不靠尺寸猜**
   - 网页/iframe 模型：`window.__lptlvBridge === true`（加载了 `bridge.js`）。
   - Electron 容器/远程：`window.__LPTV_ENV`（由 preload 同步暴露）中的 `smart / mobile / desktop / softwareGpu`，来源是 **xpra 客户端元数据**（UA/platform/screen/ui-driver）。
   - `isTv()` 组合这两个信号；`styleOfficial()`、切台分支、光标、性能降级、窗口几何都基于它，避免“CDE 被当智慧屏/反过来”的历史 bug。
4. **UI 覆盖层与官方 DOM 解耦**
   - 官方 DOM/视频保留；`#lptv-root` 是固定 1920×1080 设计画布的透明覆盖层，按视口等比缩放；视图状态由 `#lptv-root[data-state]`（home/playing/leftPanel/rightPanel/switching）控制；`#lptv-fullbg` 负责全视口首页背景。
   - 面板/节目单/设置/主题/焦点/遥控按键全部在覆盖层实现；只有切台时去操作官方按钮/官方 `video`。
5. **稳定性优先 + 渐进降级**
   - 容器/远程默认 `lite/perf`（关毛玻璃/缩动效/软解限制）以保帧率；`softwareGpu`/`container`/`isTv()` 触发降级。
   - 任何“永远 loading / 永远切换中 / 永远重连”都用**看门狗 + 硬超时 + 兜底露出**解决，而不是无限等待。

---

## 2. 当前交付路径与运行模式

| 运行模式 | 入口/壳 | 播放来源 | 解码位置 | UI 宿主 | 桥 | 现状 |
|---|---|---|---|---|---|---|
| **本地桌面 Electron** | AppImage / exe / dmg | 官方 YSP 页面（BrowserWindow 直接加载） | 本地 Chromium H.264 MSE | 页面内 `inject.js`（preload document-start + dom-ready 注入） | Electron `contextBridge` IPC（`window.lptv`） | 现役；无 xpra，性能最好 |
| **懒猫 LPK 远程（智慧屏 / CDE）** | `lpk/ui` 跳 `/web/catlink-wrap.html`；iframe `/catlink/` → `cde:7890` | 容器内 Electron 加载官方 YSP | 容器 Electron MSE **+ xpra HTML5 客户端 WebCodecs 再解码** | 容器内 `inject.js` + 外层包装页（LOADING/光圈） | Electron IPC；包装页通过 `set_play_state` 写窗口标题零宽标记同步播放态 | **当前默认**；统一 HTML5 包装页 |
| **CDE 原生投射（历史/兼容）** | catlink 原生客户端直连 xpra | 同上 | 原生客户端解码 + 桌面合成/缩放 | 同上 | 同上 | 代码仍支持（`xpra-client-info` 判 `desktop`，窗口几何/模式分支保留） |
| **Android APK** | Capacitor WebView → `web/index.html` | 同源 iframe 加载 YSP 官方 TV 页 | Android WebView 硬件解码 | `web/index.html` 内 `inject.js` + `#lptv-root` 覆盖层 | `bridge.js`（`play_channel` 设 iframe src、localStorage/资源/截图桩） | 现役 |
| **纯 Web `/web/`（浏览器 SPA）** | 浏览器直接打开 `web/index.html` | 同源 iframe（需 `/tv/ /js/ /css/` 反代 + `/rim/yspapi` 代理 + `/sw.js` Service Worker） | 浏览器本地解码 | 同上 | `bridge.js` | 保留：Android 镜像源、调试/回退；**智慧屏默认已回退到 xpra 包装页**（原因见 §6） |

> 注意：`lpk/ui/src/main.js` 当前对非 `?setting` 的所有客户端统一 `location.replace('/web/catlink-wrap.html')`。也就是说“智慧屏 HTML5 浏览器模式”在当前代码里 = **catlink-wrap 包装页里的 xpra HTML5 客户端**，不是 `/web/` 纯 SPA。

---

## 3. 当前 LPK 主链路（智慧屏 / CDE HTML5 包装页）

### 3.1 链路图

```
┘ 智慧屏浏览器 / CDE 浏览器上下文 ─────────────────────────────┐
│  LPK 首页 `/`（lpk/ui） ──► /web/catlink-wrap.html（外层包装页）  │
│      │                                                           │
│      ├─ LPTV LOADING 遮罩（遮住 xpra 连接/空白，首帧后淡出）      │
│      ├─ 自动点 Connect、隐藏 xpra 自带 chrome/标题栏              │
│      ├─ 统一光圈指针（外层注入 iframe 文档：隐藏原生光标+自绘圆环） │
│      └─ iframe src = /catlink/?…（xpra HTML5 客户端页面）            │
│            │                                                       │
│            ▼                                                       │
│      xpra HTML5 客户端：WebCodecs(OffscreenDecodeWorker/VideoDecoder) │
│      解码 xpra H.264 → 画到 canvas（浏览器只做“解码+绘制”）          │
└───────────────────────────┬──────────────────────────────────────┘
                            │ WebSocket / xpra 流（damage 逐帧 H.264，25fps）
                            ▼
┘ 懒猫容器（cde 容器） ──────────────────────────────────────────────┐
│  xpra server（seamless，Xdummy 虚拟屏；sharing=yes、exit-with-client=no） │
│      ▲ 捕获 Electron 窗口像素                                         │
│      │ 编码：优先 gstreamer VAAPI `vah264lpenc`；无 VAAPI 回退 x264/vpx │
│      │      damage 模式（非 stream）；quality=85、refresh-rate=25       │
│      │      关键帧 IDR 标注（扫 Annex-B NAL type 5）+ High profile 补丁  │
│  Electron LPTTV（AppImage，`launch_chrome.sh` 幂等拉起）                 │
│      ├─ 加载央视频官方 TV 页（H.264-over-MSE，本地 Chromium 解码）       │
│      ├─ preload：document-start 建 splash；暴露 env/资源/频道/桥          │
│      ├─ inject.js：UI 覆盖层、主题、切台、看门狗、几何铺满                 │
│      └─ 窗口几何 = xpra 客户端画布（containerWinRect；CDE 默认铺满画布）  │
└────────────────────────────────────────────────────────────────────────┘
```

### 3.2 包装页 `web/catlink-wrap.html` 的职责（极简版）

它不是“第二个播放器”，只是**远程窗口的加载壳**：

- **连接**：`iframe` 指向 `/catlink/?floating_menu=false&keyboard=false&clipboard=false&vrefresh=25&offscreen=true&sharing=true`，每 700ms 幂等点一次 xpra `Connect`。
- **隐藏**：注入 CSS 去掉 xpra 自带菜单/标题栏/通知/键盘/预览；把 `window` 的 `decorations/topoffset/leftoffset` 归零，避免标题栏隐藏后点击偏移 30px。
- **加载遮罩**：`LPTV LOADING`（太空背景 + 三色旋转环 + 中心图标 + 变色文案）。判定顺序：
  1. 最短展示 500ms（防闪）；
  2. 握手路径：xpra 客户端对象 `connected` + 首次有效 `do_process_draw`（窗口面积 ≥4096）→ 等 120ms 露出；
  3. 像素兜底：对最大远程窗口 canvas 做 24×24 采样，连续 2 次 `spread≥6 && bright≥0.01` 露出（阈值放低，深色首页也能判有内容）；
  4. 超时兜底：`connected` 无 canvas 1.5s、无窗口 25s、总超时 12s、**硬上限 6s**（保证永不一直 loading）。
- **播放态同步**：容器 `inject.js` 进入 playing 时经 IPC 让主进程把窗口标题写成 `LPTV\u200b`（零宽字符）；包装页从 xpra 客户端 `id_to_window[].title` 或 `.windowtitle` 读这个标记，决定光圈是否“播放态空闲 1.5s 隐藏”。
- **统一光圈指针**：在 iframe 文档里注入透明 1×1 光标 + 隐藏 `#shadow_pointer`，再由包装页绘制 30px 中心热点圆环；移动/点击/按键/滚轮立即唤醒，播放态空闲隐藏，首页/面板常显。
- **自动全屏**：智慧屏 UA（`LazyCatTvOsClient|Lazycat_ContentView`）或移动端 UA 首次手势/load 时 `requestFullscreen`；CDE/桌面保持普通客户端窗口。
- **容错**：所有注入都是幂等 + 1s 周期重试；`load` 后重置首帧计数但不“盖回等待层”（不恢复旧重连逻辑）。

---

## 4. 播放链路与流畅度原理

### 4.1 三条解码路径

1. **Electron 本地/容器内解码**：官方页面 H.264-over-MSE → Chromium 解码 → 画到官方 `video`。容器里因为 `Xdummy` 拿不到真实 GL，`video_decode` 常是 `disabled_software`（720p 软解）；`main.js` 仍尽量打开 `VaapiVideoDecoder`/`VaapiIgnoreDriverChechecks`，硬件可用时自动加速，不可用回退软解。
2. **xpra 远程链路**：Electron 渲染 → Xdummy 合成 → xpra 捕获 → 编码 H.264 → WebSocket → 浏览器 HTML5 客户端 **WebCodecs 解码** → canvas → HDMI/显示器。
3. **纯 Web/Android SPA 链路**：浏览器/WebView 直接把 YSP 官方页放 iframe → **本机直接解码 MSE**（Android WebView 硬解）。没有 xpra 捕获/再编码/网络解码环节；但 Web 版依赖 SW 代理接口，Android 则走原生桥/网络策略。

### 4.2 当前 xpra 侧的关键加固（为什么现在能“流畅”）

- **编码器**：`lpk/content/90_lzc.conf` 默认 `video-encoders = gstreamer`；`run.sh` 探测 VA-API `VAProfileH264(High|Main)…EncSlice`：
  - 可用：保留 `vah264lpenc`（低功耗 VAAPI，实测吞吐 ~83.6M px/s、`batch.delay` ~18ms）；禁用会崩的 `vaapih264enc` 与报语法错的 `vah264enc`。
  - 不可用：临时改 `video-encoders = x264,vpx` 兜底，避免落到 PNG/RGB 整窗编码。
- **编码模式**：`XPRA_STREAM_MODE=none` → **damage 逐帧编码**，不再用 stream 连续流（stream 在客户端画布/窗口尺寸变化时反复 stop/start 管线，profile/keyframe 重协商失败会导致客户端不再 ack、`client-latency` 飙到 10s+、包装页永远 loading）。
- **参数**：`quality=85`（不是 100，避免客户端解码/带宽过重）、`refresh-rate=25`（对齐直播源 ~25fps，避免 30fps 重复帧）、`bandwidth-limit=500Mbps`、`sharing=yes`、`exit-with-children=no/exit-with-client=no`（xpra 常驻，避免断连 502/重连风暴）。
- **H.264/WebCodecs 兼容**：
  - xpra gstreamer 编码器补丁：扫描 Annex-B 码流里的 **IDR slice NAL(type 5)** 并标注 `type="IDR"`（同时覆盖 `encoder.py` damage 与 `capture.py` stream 两条路径；VAAPI 的 `DELTA_UNIT` 标志不可靠，必须扫码流）。
  - HTML5 客户端解码 profile 补丁：把 xpra-html5 的 H.264 解码器从 Baseline 改到 **High 4.0**，匹配 `vah264lpenc` 输出，否则解码器 configure 失败/黑屏。
  - `XPRA_FULL_INFO=2` 保留完整客户端 UA/platform，模式判定不丢字段。
- **客户端侧**：HTML5 客户端（xpra-html5）用浏览器 **WebCodecs VideoDecoder**（`OffscreenDecodeWorker.js`/`VideoDecoder.js`）解码并 canvas 绘制，比原生远程桌面客户端少了桌面合成/缩放/窗口管理链路；智慧屏典型画布 1280×720 与官方 720p 源 **1:1**，不放大。
- **窗口/画布几何**（`electron/main.js` `containerWinRect()`）：
  - 智慧屏/移动端：无论屏幕多大都按**客户端画布全屏**（HDMI 接电视导致虚拟屏变大也不会变窗口化）。
  - CDE 桌面：默认也**铺满客户端画布**（避免底部/右侧残留黑边/桌面）；只有用户显式 F11 退出全屏（`fsUserExit`）才回固定 1280×720 可拖动窗口。
  - 客户端画布优先于 X 虚拟屏/Electron 缓存：`xpra info` 的 `client.*.screen.*.size` → 回退 workArea/xdpyinfo/xrandr/Electron/env；多客户端共享时优先带智慧屏 UA 标记的客户端，避免 CDE 的 1920×1080 覆盖智慧屏 1280×720 导致窗口跳动（`electron/xpra-client-info.js`）。
  - 代价：CDE 铺满大画布时编码像素数上升（如 1920×1080 ≈ 2.07M px/帧）；VAAPI 硬编可承受，若机器无 VAAPI 回退 x264 软编，大画布下仍可能 `batch.delay` 升高——这是当前“铺满 vs 流畅”的已知取舍，见 §8。
- **渲染流畅度防“假卡顿”**：
  - `app.commandLine` 关闭 `renderer-backgrounding` / `background-timer-throttling`，`webPreferences.backgroundThrottling=false`：避免 xpra/浮窗下被误判“遮挡/后台”而降 ~1fps 或暂停视频。
  - `inject.js` 在远程/软合成/容器/TV 环境走 `lite/perf`：关毛玻璃/缩动效、视频软解时限制分辨率、避免主线程被大采样拖死。

### 4.3 与纯 SPA / CDE 原生对比（体感差异根源）

| 维度 | 纯 SPA（iframe 本地解码） | 当前 xpra HTML5 包装页 | CDE 原生投射（兼容路径） |
|---|---|---|---|
| 播放解码位置 | 客户端浏览器/WebView 本地 MSE | 容器 Electron MSE **+ 浏览器 WebCodecs 再解码** | 容器 Electron MSE **+ 原生客户端解码** |
| 额外链路 | 无（除同源反代接口） | 捕获→编码→WebSocket→解码→canvas | 捕获→编码→网络→解码+桌面合成/缩放 |
| 延迟/CPU | 最低；容器只做静态/反代（~<3% CPU 量级） | 中；容器有编码开销，浏览器轻量 | 较高；客户端重，且大画布编码压力大 |
| 典型问题 | SW 代理央视频接口在部分电视浏览器/缓存下 `10012 请求异常` | 编码器/profile/关键帧/多客户端几何/loading 兜底（均已加固） | 大窗口/软编卡顿、客户端合成缩放、窗口几何/光标误判 |
| 当前选择 | Android 现役；Web `/web/` 保留/回退 | **LPK 智慧屏+CDE 当前默认**（稳定兼容优先） | 代码仍支持，作为历史/兼容模式 |

> 因此“之前 SPA+CDE 流畅、现在智慧屏 HTML5 浏览器模式”不是同一层级的对比：
> - **纯 SPA 本地解码** = 性能上限最高，但可用性受 SW/接口代理影响；
> - **当前 HTML5 包装页** = 在“稳定加载官方页 + 兼容电视浏览器”前提下，把 xpra 链路优化到可用流畅；
> - 若要把智慧屏重新推到纯 SPA，必须先解决 SW 代理接口（尤其 `auth/get_live_info`）在目标电视浏览器/缓存下的失败问题，否则会退回“页面露出央视频站点并提示请求数据错误”的旧问题。

---

## 5. 注入层与交互原理（`web/inject.js`）

### 5.1 启动与首帧

- **preload document-start**：Electron 在官方页任何脚本/首帧前同步建 `#lptv-splash`（隔离世界共享 DOM），避免裸页闪现；`lptv:claim-splash` 保证只对首次 http(s) 导航展示一次（reload/导航后重新授予，避免 reload 裸闪）。
- **splash 淡出**：`lptv:home-ready` 事件（inject 首页首帧渲染完成）→ quick 模式同步加 `.lptv-out`；否则等两帧 rAF；再等 950ms 清理。启动超 8s 文案切换“正在加载频道”避免误判卡死；`prefers-reduced-motion` 下只停呼吸光晕、三色环仍转（否则像卡死）。
- **inject 注入时机**：`dom-ready`/`did-finish-load` 注入（比整页资源完成早数秒）；inject 自带 `DOMContentLoaded` 等待 + `acquireOfficial()` 轮询官方 `video` + re-root 保活，防止官方 SPA 后续重渲染把覆盖层/视频样式冲掉。
- **覆盖层结构**：`#lptv-root`（z 2147483002） + `#lptv-fullbg`（z 2147483001，仅首页显示、播放/切台隐藏让视频露出） + `#lptv-iframe`（纯 Web 模型）。设计画布固定 1920×1080，JS 按视口缩放（`--fs-scale`/zoom/transform）。

### 5.2 官方视频复用与健康自愈

- `styleOfficial()` 强制官方 `video`：`position:fixed; inset:0; object-fit` 按 `cfg.fit`（默认 `cover` 铺满无黑边；`fill` 拉伸；历史 `contain` 已迁移到 `cover`），z-index 与覆盖层错开；`pointer-events`/光标统一。
- **黑帧看门狗**：定期采样视频画面；全黑/无画面/冻结（`readyState` 掉、`currentTime` 不走、`videoWidth=0`）→ 重切当前台/补 `play()`；版权提示命中时暂停重切避免死循环。
- **切台状态机**：`switchChannel(pid)`：
  - 网页/iframe（`__lptvBridge`）走 `window.lptv.play_channel(pid)` 设 iframe src（避免跨域找不到官方按钮；Electron 下不能走该 IPC 否则递归死循环，故明确用 `__lptvBridge` 判定）；
  - Electron 走 `findOfficialButtons(pid)`（优先 `data-pid`/`pid` 精确匹配，避免 CGTN 同名点错）→ 点击官方侧栏 → 观察 `playUrl` 变化/loading/新 `readyState`；首次点击落空 2.2s 内无换流证据则补点一次；
  - 记录切台前 `playUrl/_loadedPid`，避免快速 A→B→C→B 时误把旧流当新流提前收尾；`switchTimeout`/看门台/`forceReady` 兜底，绝不让切换页挂死。
- **频道健康**：`checkChannelHealth` 对频道下架/地址变更做探测，显示测试卡/提示，期间跳过黑帧/冻结重切。

### 5. 3 主题、布局、遥控与光标

- **主题令牌**：`#lptv-root[data-theme=light]` 切换整套 token（玻璃/文本/卡片/面板/控件）；`applyThemeCore()` 只切属性/图标/持久化不重建首页（避免打断过渡/丢滚动）；主题切换用 `#lptv-theme-wipe`/edge 动画 + `.lptv-theme-anim` 降级，动画结束清理残留（自检 `__lptvSelfTest` 查残留）。
- **首页/面板/设置**：标签栏（央视/卫视/收藏）、分页卡片（10/页，2×5）、EPG 预约/收藏、右侧面板三 tab（播放/快捷键/关于）；焦点导航（`applyHomeFocus/moveHomeFocus`）与遥控键（方向/OK/数字/音量/返回/设置）在覆盖层统一处理；移动端单独精简（无首页入口、竖屏引导、无音量按钮等）。
- **统一光圈指针**（当前实现）：智慧屏/CDE 不再区分光标类型——整页（含官方 DOM/iframe/video）统一注入中心热点白圈；`set_play_state` 通过窗口标题零宽标记同步播放态，播放态空闲 1.5s 隐藏，首页/面板常显（避免“播放区看不到鼠标/两颗指针/点击偏下”）。
- **窗口/远程特性**：无边框 + 顶部拖拽手柄（原生 `-webkit-app-region:drag` 或 JS `begin_window_drag` 实时跟随）；窗口标题/任务栏图标通过 `_NET_WM_ICON` 直写 + xpra `windowicon.py` 补丁；`_MOTIF_WM_HINTS.decorations=0` 去标题栏；CDE 无 WM 下最小化/最大化/浮窗/全屏用 `setBounds` 模拟；`begin_window_drag` 规避 xpra HTML5 `move_drag` 坐标漂移。

### 5.4 桥契约与数据

- `window.lptv` 所有方法返回 Promise，覆盖：窗口控制（minimize/maximize/fullscreen/float/pin/resize/win_pos/move_win/begin_window_drag/close）、数据（get_channels/get_version/get_asset_image/get_ui_state/set_ui_state）、录制截图（rec_*/shot_save/*_save_dir*）、自启动、诊断 `diag`、`set_play_state`、`play_channel/copy_m3u8`。
- Electron `preload.js` 逐方法 `ipcRenderer.invoke('lptv:'+name)`；网页 `bridge.js` 用 preload 频道/台标、`localStorage('lptv.cfg.v3')`、同源 fetch 资源转 data URI；Android 桥同样实现该契约（`play_channel` 设 iframe src，`shot_save` 走浏览器下载）。
- 频道/台标/图标/字标/太空背景在 Electron 由 preload 读本地文件转 **data URI**（远程注入页相对路径会 404）；网页/Android 用同源相对路径/fetch。

### 5.5 多实例 / 多客户端隔离

- 懒猫 `application.multi_instance=true` 会为智慧屏/CDE 各起容器实例；Electron 按 **hostname + 非回环 IP + DISPLAY** 生成 `instance-<tag>` userData，避免两个容器都叫 `cde`、显示号都 `:0` → 共用 profile/单实例锁 → “CDE 冲掉智慧屏/只能留一个画面”；IP 变化时从旧 profile 迁移 Local Storage 保主题/音量。
- xpra 会话层：`sharing=yes` 允许多 HTML5 客户端同时连；`exit-with-children=no/exit-with-client=no` 保持 xpra 常驻避免 502/重连风暴；`xpra info` 支持多客户端 `client.<n>.*` 并优先带智慧屏 UA 标记的客户端做几何来源（`ui-driver` 会随鼠标切换，不能直接当几何来源）。

---

## 6. 演进路线（为什么现在是这个形态）

1. **早期（pywebview + 真 Chrome/CDP）**：壳加载 YSP 官方页，注入 UI；CDE 远程投射。
2. **Electron 迁移（当前骨架）**：换成 Electron 官方构建（自带 H.264）+ `preload/contextBridge` 统一桥；解决 AppImage 解包、Xdummy 软件合成、无 WM 窗口控制、任务栏图标、自动播放策略等。
3. **纯 Web 统一尝试（2026-11 设计 / 12-03 Hybrid）**：
   - 目标：智慧屏/CDE 都走 `/web/` SPA，浏览器本地解码绕开 xpra；Hybrid/Pure-Web LPK 曾实现（rim 按 UA 分流、Chromium 按需启动、纯 Web 包 ~18MB）。
   - 结果：入口曾切 `/web/web/`，因路由拼接多一层 `web/` 导致 404 白屏，改回 `/web/`；随后 **智慧屏纯 Web 在部分电视浏览器/缓存下 SW 代理央视频 `auth/get_live_info` 返回 `10012` 请求异常** → 2026-12-08 入口回退到 `/web/catlink-wrap.html`（xpra 链路），CDE 同步统一到该包装页。纯 Web `/web/` 保留 Android/调试/回退。
4. **xpra 链路持续加固（2026-12）**：
   - 关闭 stream 改 damage（避免画布变化反复重启管线/重协商）；
   - VAAPI `vah264lpenc` 替换 x264（去掉 x264 让 xpra 打分选硬编；禁用会崩/报错的旧 VA 插件）；
   - 关键帧 IDR 标注（两条编码路径）+ HTML5 High profile 补丁；
   - 多客户端共享/`ui-driver` 解析/几何优先客户端画布/单实例隔离/任务栏/窗口去装饰；
   - 包装页极简重写（LOADING + 首帧判定 + 6s 硬兜底 + 统一光圈 + 播放态标题标记）；
   - 统一光圈光标、首页背景/主题等 UI 收尾。
5. **当前结论**：**保留 xpra HTML5 包装页作为 LPK 默认**（稳定性/兼容性胜出）；纯 SPA 本地解码作为 Android/未来优化方向（需先修 SW 接口代理）。

---

## 7. 代码地图（按职责）

| 模块/文件 | 职责 |
|---|---|
| `web/inject.js` | 唯一前端：注入 CSS/UI、复用官方 video、切台/看门狗/EPG/收藏/设置/主题/焦点/遥控/移动端适配/诊断自检 |
| `web/splash.js` | Electron preload 执行的启动遮罩动画（document-start、home-ready 立即淡出、文案变色、reduced-motion 保留转环） |
| `web/preload.js` | 网页/Android 预加载频道与台标小图 |
| `web/bridge.js` | 网页/Android `window.lptv` 桥（channels/logos/localStorage/`play_channel`/截图/全屏桩） |
| `web/index.html` | 纯 Web/Android SPA 入口：iframe 官方页 + `#lptv-root` 覆盖层，加载 preload/bridge/splash/inject/diag |
| `web/catlink-wrap.html` | LPK 远程包装页：iframe `/catlink/` xpra HTML5 客户端 + LOADING/首帧判定/去 chrome/统一光圈/播放态同步/全屏 |
| `web/home-sky.webp` 等 | 启动/首页背景、台标/图标/字标等静态资源（preload 转 data URI 或同源加载） |
| `electron/main.js` | Electron 主进程：多实例 profile、窗口创建/几何（containerWinRect/xpra info 模式判定）、IPC 桥、注入时机、窗口控制/浮窗/全屏/拖动/任务栏图标/去装饰/录制截图/崩溃重载/诊断 |
| `electron/preload.js` | `contextBridge` 暴露 `window.lptv` + `__LPTV_ENV`/图标/字标/太空背景/频道，document-start 建 splash/claim |
| `electron/xpra-client-info.js` | 解析 `xpra info`（单/多客户端、screen/desktop_size、session-type/UA/platform/ui-driver）并分类 smart/mobile/desktop/Chromium |
| `electron/*.test.js` | 几何/模式分类单测（vm 抽取避免启动 Electron） |
| `lpk/ui/src/main.js` | LPK 首页入口：非 setting 统一跳 `/web/catlink-wrap.html`；setting 走 Vue 设置页 |
| `lpk/content/90_lzc.conf` `run.sh` `launch_chrome.sh` | 容器运行：xpra 服务/配置（编码器探测、damage、25fps、quality 85、sharing/常驻）、AppImage 幂等启动/解包/显示号探测、xpra 补丁（IDR/profile/Gst enum/图标/去装饰）、诊断采集 |
| `lpk/rchrome/lzc-manifest.yml` | 路由：`/` 静态、`/catlink/→xpra`、`/rim/`、`/tv/ /js/ /css/` 央视频反代（CSP/根路由保留）、`/rim/yspapi` 代理 |
| `android/build.sh` `apply_tv.sh` `web/bridge.js` | Android Capacitor 构建/Android TV 模式固化/iframe 桥 |
| `scripts/test_all.sh` `web/test/*` | Node 单测 + 无头 Chrome 回归：模式/几何/切台压力/断连/主题/启动/包装页/光标/多客户端解析 |

---

## 8. 已知取舍、风险与后续方向

**当前明确取舍**
- LPK 默认走 xpra HTML5 包装页：牺牲“纯本地解码的极致延迟”，换来官方页直接加载（无 SW 接口签名问题）与跨浏览器/缓存兼容；已用 VAAPI/25fps/damage/IDR/profile/几何加固补足流畅度。
- CDE 默认铺满客户端画布（非固定 1280×720）：视觉无黑边/无残留，但大画布编码面积上升；VAAPI 不可用回退 x264 时仍有卡顿风险。可选的平衡：仅在无 VAAPI 时对大画布钳 1280×720，或保留 F11 固定窗口恢复几何。
- 智慧屏/远程默认 `lite/perf` + 软解限制：保帧率优先，牺牲部分毛玻璃/动效/高分辨率细节。
- 统一光圈（自绘中心热点）替代系统/原生光标：跨端一致、解决点击偏下/看不见光标；代价是自绘层依赖包装页/注入 JS 的幂等注入。

**风险点**
- 电视浏览器 SW/缓存差异 → 纯 Web SPA 不可作为默认；若未来启用需先验证 `auth/get_live_info` 与 `/rim/yspapi`、HTTPS/安全上下文。
- VAAPI 硬件/驱动差异（`vaapih264enc` segfault、`vah264enc` 语法错、Xdummy 无真实 GL）：靠 `run.sh` 探测+补丁+回退，但新硬件/新 xpra 版本仍需回归。
- 多客户端共享下 `ui-driver` 随输入切换：几何来源已优先智慧屏 UA，但极少数 UA 缺失/混合客户端场景仍需看 `xpra info` 实测。
- 渲染进程崩溃/无响应：崩溃自动 reload（退避防风暴），无响应仅记录不强制 reload（避免打断软解播放）。

**下一步优先级（建议）**
1. 若要重启“智慧屏纯 Web SPA”：先定位并修复 SW 代理央视频接口在目标电视浏览器的 `10012`，再灰度切入口；保留 xpra 包装页作为自动回退。
2. 优化大画布 xpra：确认目标盒子 VAAPI 全覆盖；无 VAAPI 时启用 CDE 大画布钳制或更低帧率/画质档位自适应。
3. 继续收窄容器 CPU/启动时间：按需启动 Electron/Chromium、缓存 AppImage 解包（`launch_chrome.sh` 已幂等/缓存，可再评估容器冷启动路径）。
4. 回归保障：每次改动跑 `bash scripts/test_all.sh`，并对真实智慧屏/盒子采集 `xpra info`、`batch.delay`、`client-latency`、`damage.fps`、`video_decode`、几何日志（`lptv.fs.log/lptv.geo.log/lptv.console.log`）。

---

## 9. 一句话总结

**LPTV 的核心不是“自己做播放器”，而是“用最小壳复用央视频官方 H.264-over-MSE 播放器，再用一套注入层统一 UI/交互/主题”。**  
本地桌面与 Android 走各自最短解码链路（Electron / WebView 本地解）；LPK 智慧屏/CDE 当前走 **HTML5 包装页 + xpra（damage H.264 + VAAPI/回退 + WebCodecs）** 的远程链路，以稳定性/兼容性优先并通过 25fps/quality85/IDR/profile/多客户端几何/6s 兜底等加固达到可用流畅；纯 SPA 本地解码链路最短、理论最流畅，但因 Service Worker 代理央视频接口在部分电视浏览器失败而回退保留。后续任何“换路线”都必须同时验证 **接口可用性、编码/解码链路、模式几何与真实设备指标**，而不是只看单点调用方式。
