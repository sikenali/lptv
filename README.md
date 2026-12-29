# LPTV（懒猫微视） — 远程电视客户端

<p align="center">
  <strong>加载 YSP 官方电视直播 · 注入增强 UI 层 · 跨平台桌面 / 远程 / 移动应用</strong>
</p>

<p align="center">
  <img src="web/icon.png" width="120" height="120" alt="LPTV Logo">
</p>

<p align="center">
  <img alt="Electron" src="https://img.shields.io/badge/Electron-31-47848F?logo=electron&logoColor=white">
  <img alt="JavaScript" src="https://img.shields.io/badge/JavaScript-ES2020-F7DF1E?logo=javascript&logoColor=white">
  <img alt="Capacitor" src="https://img.shields.io/badge/Capacitor-Android-119EFF?logo=capacitor&logoColor=white">
  <img alt="License" src="https://img.shields.io/badge/License-MIT-yellow">
</p>

## 软件介绍

LPTV（懒猫微视）是一款远程电视直播客户端。壳只做一件事：加载 YSP 官方 TV 直播页并注入增强 UI 层，播放永远由官方页面完成。基于 Electron + Capacitor 构建，覆盖 Linux 桌面、Windows 便携、macOS 桌面、懒猫远程应用（catlink / LPK）与 Android TV 五条交付路径。

**核心功能**

| 功能 | 说明 |
|------|------|
| 频道直播 | 59 频道（央视 21 / CGTN 6 / 卫视 32），官方页 H.264-over-MSE 直解播放 |
| 注入层 UI | 顶栏 / 控制栏 / 频道面板 / EPG / 设置 / 手势 / 浮窗 / 悬浮窗 |
| 录制与截图 | MediaRecorder webm 分块录制、PNG 画面截图落盘 |
| 窗口控制 | 最大化 / 全屏 / 浮窗 / 置顶 / 缩放 / 拖拽，浮窗自适应视频比例 |
| 状态持久化 | lastPid / favs / resumeLast / fit / perfMode 等白名单 JSON 落盘 |
| 视频流畅度 | 关闭渲染 / 定时器 / 电源节流，远程与浮窗下不再假卡顿 |

## 技术实现

### 交付路径

1. **Linux 桌面**：`LPTV-linux-x86_64-*.AppImage`（Electron 单包，约 120MB）在任意 x86_64 Linux 桌面直接运行；同时提供 `LPTV-linux-amd64-*.deb` 安装包。
2. **Windows 便携**：`LPTV-*-portable.exe`（Electron portable 单文件，双击即用、免安装；每次启动会自解压到临时目录）与 `LPTV-*-setup.exe`（NSIS 安装版，安装后从本地目录启动，启动更快）。
3. **macOS 桌面**：`LPTV-mac-{arm64,x64}-*.dmg`（Electron 单包），Apple Silicon 与 Intel 双架构各一份，拖入 Applications 即可。
4. **懒猫远程应用（catlink / LPK）**：把 AppImage 装入 LPK（`cloud.lazycat.catlink.lptv-*.lpk`），以独立 app id `rlptv` 运行，用户在浏览器里看 / 控；经 `catlink-wrap` 包装页接入（见下）。
5. **Android TV**：`LPTV-all-*-release.apk`（Capacitor WebView，约 5MB），安装在安卓设备 / 电视上观看。

### 为什么是 Electron

YSP 是纯 H.264-over-MSE 直播流（无 EME/DRM）。Electron 官方构建带 H.264 专有编解码器（`ffmpeg_branding=Chrome`），`BrowserWindow` 直接能播，无需外部引擎，且窗口控制走 BrowserWindow 原生 API，不再手写 CDP。

### 为什么是 catlink-wrap（CDE / 智慧屏）

CDE / 智慧屏交付路径里，Electron 应用跑在容器内，窗口本身是一个远程 xpra 窗口，浏览器 / 智慧屏端只是一个 xpra HTML5 客户端，没有本地 `BrowserWindow`。`catlink-wrap.html` 是最小职责的远程播放器包装页：入口地址固定为 `/catlink/`（不暴露 `/web/catlink-wrap.html`），内嵌 xpra 客户端 iframe（`/xpra/` 反代），并统一完成三件事：

- **LPTV LOADING 遮罩**：遮挡 xpra 客户端连接 / 空白界面，直到远端窗口首帧真正绘出再淡出（视觉与远端 splash / 切台页一致）。
- **统一光圈指针**：智慧屏与 CDE 同一实现，圆心 = 点击热点，播放态空闲自动隐藏；首页 / 面板等状态常显。
- **自动 Connect + 隐藏 xpra chrome + 智慧屏尝试全屏**，不做旧版重连层 / 硬重载等复杂逻辑。

### 核心模块

| 模块 | 说明 |
|------|------|
| `electron/main.js` | 主进程：BrowserWindow + `ipcMain.handle('lptv:*')` 桥 + 窗口控制 + 注入 |
| `electron/preload.js` | `contextBridge` 暴露 `window.lptv`（34 个方法，全返回 Promise） |
| `electron/channels.json` | 59 频道表（央视 21 / CGTN 6 / 卫视 32） |
| `web/inject.js` | 前端 UI 注入层（顶栏 / 控制栏 / 频道面板 / EPG / 设置 / 手势 / 浮窗 / 悬浮窗），并负责首页就绪信号 |
| `web/splash.js` | 首次打开的启动动画（日照金山背景 + 三色旋转加载环 / 中心图标） |
| `web/catlink-wrap.html` | CDE / 智慧屏远程播放器包装页（xpra iframe + LOADING 遮罩 + 光圈指针） |
| `web/bridge.js` | Android 桥接层：读取 bundles/channels.json + logos/，注入 window.lptv API |
| `web/index.html` | Android 桥接页：iframe 加载 YSP + #lptv-root 覆盖层 |

> 打包 / 发布（`android/build.sh`、`release.sh`、`lpk/`）为本地工具链，不入 git，见仓库 `release.sh` 与 `.github/workflows/build.yml`。

---

## 软件声明

### 重要声明

1. **仅限个人学习研究**
   本项目仅供网络协议分析、爬虫开发、自动化脚本调试等技术实验使用，严禁投入盈利项目、商业场景以及一切违反当地法律法规的活动。

2. **无官方隶属关系**
   本项目与 CCTV、央视、各地方电视台及任何 IPTV 运营商不存在官方合作、授权或从属关系。所有节目源均来自互联网公开地址，项目不生成、不储存、不编辑任何音视频素材。

3. **知识产权与免责声明**
   各频道内容版权归版权方所有，使用行为需满足当地法律规范。项目不保证服务的持续性、稳定性与适配性，对于使用本项目产生的一切直接、间接损失不承担任何责任。

### 素材来源

- 首页 / 启动等待页背景（`web/home-sky.webp`）来自 Wikimedia Commons
  [梅里雪山 - 核心山峰全景 - 2025-05-10 IMG 3463.jpg](https://commons.wikimedia.org/wiki/File:%E6%A2%85%E9%87%8C%E9%9B%AA%E5%B1%B1_-_%E6%A0%B8%E5%BF%83%E5%B1%B1%E5%B3%B0%E5%85%A8%E6%99%AF_-_2025-05-10_IMG_3463.jpg)
  （作者 瑞丽江的河水，CC BY-SA 4.0）；本项目做了 16:9 裁切（取日照金山晨光金色光斑最盛的峰区）与缩放，
  衍生图同样以 CC BY-SA 4.0 提供。
- LPTV 蓝紫徽标（`web/icon.png`）为项目原创设计，无第三方素材。

### 商标声明

**懒猫微服™** 为企业注册商标，**懒猫微视™** 为未注册商标，两者之间没有关联关系。本开源项目仅用于个人学习与交流，非懒猫微服官方发布的电视应用。

## License

[MIT](./LICENSE)

<p align="center">Powered by LightOS · Made for LCMD</p>
