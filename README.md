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

1. **Linux 本地 AppImage / deb**：`LPTV-linux-x86_64-*.AppImage`（Electron 单包，约 120MB）在任意 x86_64 Linux 桌面直接运行；同时提供 `LPTV-linux-amd64-*.deb` 安装包。
2. **懒猫远程应用（catlink / LPK）**：把 AppImage 装入 LPK（`cloud.lazycat.catlink.lptv-*.lpk`），以独立 app id `rlptv` 运行，用户在浏览器里看 / 控。
3. **Windows exe**：`LPTV-*-portable.exe`（Electron portable 单文件，双击即用、免安装；每次启动会自解压到临时目录）与 `LPTV-*-setup.exe`（NSIS 安装版，安装后从本地目录启动，启动更快）。
4. **macOS dmg**：`LPTV-mac-{arm64,x64}-*.dmg`（Electron 单包），Apple Silicon 与 Intel 双架构各一份，拖入 Applications 即可。
5. **Android APK**：`LPTV-all-*-release.apk`（Capacitor WebView，约 5MB），安装在安卓设备 / 电视上观看。

### 为什么是 Electron

YSP 是纯 H.264-over-MSE 直播流（无 EME/DRM）。Electron 官方构建带 H.264 专有编解码器（`ffmpeg_branding=Chrome`），`BrowserWindow` 直接能播，无需外部引擎，且窗口控制走 BrowserWindow 原生 API，不再手写 CDP。

### 核心模块

| 模块 | 说明 |
|------|------|
| `electron/main.js` | 主进程：BrowserWindow + `ipcMain.handle('lptv:*')` 桥 + 窗口控制 + 注入 |
| `electron/preload.js` | `contextBridge` 暴露 `window.lptv`（31 个方法，全返回 Promise） |
| `electron/channels.json` | 59 频道表（央视 21 / CGTN 6 / 卫视 32） |
| `web/inject.js` | 前端 UI 注入层（顶栏 / 控制栏 / 频道面板 / EPG / 设置 / 手势 / 浮窗 / 悬浮窗） |
| `web/splash.js` | 首次打开的启动动画（字标横幅 + 彩色进度条） |
| `android/build.sh` | 打包：复制前端资源 → `cap sync android` → `apply_tv.sh` → gradle assembleRelease → 签名 APK |
| `android/apply_tv.sh` | 幂等固化 Android TV 模式（横屏 / banner / leanback / 懒猫微视名 / 图标） |
| `web/bridge.js` | Android 桥接层：读取 bundles/channels.json + logos/，注入 window.lptv API |
| `web/index.html` | Android 桥接页：iframe 加载 YSP + #lptv-root 覆盖层 |
| `lpk/`（本地，不入 git） | 懒猫 LPK 打包工具（拷贝自 lzc-cde/lpk：rim go 源码 / drop.c / ui / rchrome 配置），本地构建 `cloud.lazycat.catlink.lptv-*.lpk` |
| `release.sh` | 混合发布：本地构建 AppImage+deb+LPK，CI 构建 exe(portable+setup)/dmg/apk，`gh release` 合并推送 |
| `scripts/set_version.js` | 跨平台同步版本号到 `electron/package.json` / `android/android/app/build.gradle` / `lpk/rchrome/package.yml` |

### 构建

```bash
# 安装依赖
npm install

# 构建 Linux AppImage + deb
cd electron && npm run dist
# 产物: electron/dist/LPTV-linux-x86_64-<version>.AppImage + .deb

# 构建 Windows portable + 安装版 exe（原生 Windows）
cd electron && npx electron-builder --win portable nsis
# 产物: electron/dist/LPTV-<version>-portable.exe + LPTV-<version>-setup.exe

# 构建 macOS dmg（arm64 + x64，原生 macOS）
cd electron && npx electron-builder --mac --x64 --arm64
# 产物: electron/dist/LPTV-mac-{arm64,x64}-<version>.dmg

# 构建懒猫微服 LPK（需先构建 AppImage；lzc-cli 读 lpk/rchrome/package.yml 版本）
bash lpk/rchrome/build.sh
# 产物: lpk/rchrome/cloud.lazycat.catlink.lptv-<version>.lpk

# 一键发布（AppImage+deb+LPK 本地构建 + CI exe/dmg/apk + gh release 合并推送）
bash release.sh
# 产物: electron/dist/LPTV-linux-x86_64-<version>.AppImage + .deb + lpk/rchrome/cloud.lazycat.catlink.lptv-<version>.lpk

# Android APK（Capacitor + gradle）
cd android && bash build.sh
```

> **直接运行 Linux AppImage** 建议用 `bash run-appimage.sh`（或自行设置
> `APPIMAGE_EXTRACT_AND_RUN=1`）：AppImage 默认经 FUSE 按需解压运行时文件，实测
> 启动到出窗约 6.3s；解包到磁盘后约 3.3s。懒猫容器/LPK 路径（`launch_chrome.sh`）
> 本就解包到磁盘并预热，不受此影响。

### 测试

```bash
# 一键全量模拟测试：Node 单测 + 无头 Chrome 功能/性能断言
bash scripts/test_all.sh
```

覆盖：CDE 窗口铺满/单视频层、CDE 主题/设置/频道/EPG/音量/静音/全屏/数字键/版权提示/首页回切、
桌面/智慧屏/移动端 UI、20 次换台压力、卡死/无画面恢复、模式分类、窗口几何、catlink-wrap 全屏策略。

### Android TV

横屏 TV 模式（`screenOrientation=landscape` + `leanback`/`touchscreen` + TV banner），iframe 加载 YSP 官方播放器（`bridge.play_channel`），WebView 硬解，v1 + v2 签名。

### 远程（catlink / LPK）

独立 app id `rlptv`，任务栏按 LPTV 图标；rim 会话层新增 `rlptv` 支持：`/rlptv/*` 安装/更新路由、`appName=lptv`。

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

- 首页/启动等待页统一太空背景中的中国空间站素材来自 Wikimedia Commons
  [Chinese Tiangong Space Station](https://commons.wikimedia.org/wiki/File:Chinese_Tiangong_Space_Station.jpg)
  （作者 Shujianyang，CC BY-SA 4.0）；本项目对其做了裁剪、缩放与星空/地球辉光合成，
  衍生图 `web/home-sky.webp` 同样以 CC BY-SA 4.0 提供。

### 商标声明

**懒猫微视™** 为未注册商标，**懒猫微服™** 为企业注册商标，两者之间没有关联关系。本开源项目仅用于个人学习与交流，非懒猫微服官方发布的电视应用。

## License

[MIT](./LICENSE)

<p align="center">Powered by LightOS · Made for LCMD</p>
