# LPTV 智慧屏/CDE xpra HTML5 客户端播放链路梳理与加固

日期：2026-12-11
状态：已实现（代码 + 单测/无头回归全 PASS）

## 1. 链路总览

LPTV 在懒猫容器里是 Electron 应用，窗口挂在 xpra 的 Xdummy 虚拟屏上；智慧屏和
CDE 桌面看到的是 xpra 的 **HTML5 客户端**，不是 LPTV 自己的 `/web/` 播放器。
因此播放分成两段：

1. **容器内**：Electron 加载央视频 TV 页，官方播放器用 H.264-over-MSE 解码；
   LPTV 注入层只负责 UI、切台和窗口几何。
2. **容器外**：xpra 捕获 Electron 窗口像素，编码后通过 websocket 发给 HTML5
   客户端；客户端在浏览器里用 WebCodecs（`OffscreenDecodeWorker.js` +
   `VideoDecoder.js`）解码并绘制到 canvas。

关键点：HTML5 客户端的 H.264 解码器在 `configure()` 后**必须**收到
`type="IDR"` 的关键帧。xpra 的 gstreamer 编码器默认不在 `client_info` 里写
`type`，客户端会把首帧当 delta，报
`A key frame is required after configure() or flush()`，表现为主界面进不去、
一直重连/黑屏。

## 2. xpra 服务端两条编码路径（此前只补了一条）

- **damage 逐帧编码**：`xpra/codecs/gstreamer/encoder.py` 的 `Encoder.on_new_sample`。
- **stream 连续流**：`xpra/codecs/gstreamer/capture.py` 的
  `CaptureAndEncode.on_new_sample`。

旧补丁只改了 `encoder.py`。当 xpra 选择 `encoding=stream`（VA-API 硬编可用时）
时走的是 `capture.py`，关键帧标注完全没有生效，首帧仍可能是 delta。本次同时
补两条路径。

关键帧判定改为直接扫描 H.264 Annex B 码流中的 IDR slice NAL（type 5），不再
只依赖 `Gst.BufferFlags.DELTA_UNIT`：VA-API 低功耗编码器（vah264lpenc）的该
标志不可靠，码流扫描才是解码器真正需要的证据。

同时把 `XPRA_STREAM_MODE` 改为按 VA-API 可用性设置：硬编可用才启用
`gstreamer` stream；没有硬编时 xpra 会回退 x264（intra-refresh，不产生 IDR），
保持 damage 逐帧编码更稳。

## 3. xpra info 解析（模式判定的唯一可靠信号）

`xpra info` 输出是扁平化字典路径。单客户端时键为 `client.*`：

```
client.screen.0.display=Chromium
client.screen.0.size=(1280, 720)
client.session-type-full=...
client.platform=...
```

同一 xpra 会话被多个客户端共享时（例如 CDE 桌面 + 智慧屏/手机同时连），键会
变成 `client.<n>.*`，并用 `client.<n>.ui-driver=True` 标记当前 UI 驱动：

```
client.0.screen.0.size=(1920, 1080)
client.1.screen.0.size=(1280, 720)
client.1.ui-driver=True
```

旧解析只匹配 `client.screen.0.size` / `client.platform`，多客户端时全部落空，
`getXpraClient()` 返回 null，模式被判定成 `''`，智慧屏/CDE 都按“未连接兜底
几何”建窗，导致启动尺寸/模式错误。本次解析支持：

- 可选客户端编号 + 可选屏幕编号：`client(\.\d+)?\.screen(\.\d+)?...`
- `session-type-full` / `session_type_full` / `session-type.full`
- `client.<n>.platform` / `platform_name`
- `client.<n>.ui-driver`，并优先选择 ui-driver 客户端
- `client.desktop_size` 作为 screen size 缺失时的画布尺寸兜底

## 4. 应用层切台/首页点击加固

- 官方侧栏项带 `data-pid`/`pid` 时直接按 pid 精确匹配，避免 CGTN 等同名频道
  靠文本匹配点错；没有该属性时才回退名称匹配。
- 冷启动时官方 SPA 可能已渲染侧栏但还没绑定 click：第一次点击落空后，2.2s
  内没有任何换流证据（playUrl 未变、无 loading/stream 事件、旧流仍暂停）才
  补点一次，避免一直等到 12s 看门狗。
- 切台状态机记录切台前的 `playUrl`/`_loadedPid`。快速 A→B→C→B 时，`_loadedPid`
  可能早就是目标 B，不能仅凭它把仍在播的 C 当成新流提前收尾；必须拿到本次
  切台的新 playurl、src/element 变化或 `sameStream` 证据。

## 5. 验证

- `node --test electron/xpra-client-info.test.js`：单客户端、多客户端、ui-driver、
  desktop_size、简版 session-type 等 20 项全 PASS。
- `bash scripts/test_all.sh`：Node 单测 + 无头 Chrome 的 CDE/智慧屏/移动端
  UI、20 次换台压力、卡死恢复、切台轮询异常兜底全 PASS（20/20）。
- `bash -n lpk/content/run.sh`、`node --check web/inject.js` 通过。
- run.sh 的 Python 补丁对 xpra 6.4.4 的 encoder.py/capture.py 副本执行后
  `py_compile` 通过。
