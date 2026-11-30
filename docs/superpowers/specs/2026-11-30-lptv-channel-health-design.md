# LPTV 当前频道健康监测（下架/地址变更 → PM5544 测试卡）— 设计

日期：2026-11-30
状态：已批准（用户确认只对当前频道生效，且不影响切台/控制条/面板）

## 意图

央视频官方频道可能下架，或同名频道的官方 `data-pid`（播放地址标识）变更。用户不希望此时只看到黑屏，而是在播放器上盖一张 PM5544 测试卡，明确表示“该频道当前无信号/地址已变”。

## 目标

- 播放中监测**当前频道**在央视频官方侧栏（`.tv-main-con-r-list-left`）中的存在性与 `data-pid`。
- 当前频道从官方侧栏消失 → 判定“下架”，在播放页盖 PM5544。
- 同名频道仍在但官方 `data-pid` 与本地记录不一致 → 判定“地址变更”，盖 PM5544，并把本地频道 pid 更新为官方新 pid（保留频道身份/后续切台可用）。
- 频道恢复（侧栏重新出现、pid 一致）或用户切台后，测试卡自动收起。
- 测试卡不拦截交互：控制条、频道/节目单面板、切台照常可用。

## 非目标

- 不标记频道列表中的其他频道（只对当前频道）。
- 不比对完整播放 URL（CDN/token 每会话变化，会误报）。
- 不新增网络探测请求；以官方侧栏为权威数据源。
- 不改版权提示（版权受限台仍走现有提示卡片）。

## 反目标

- 测试卡出现时挡住控制条/面板/切台。
- 下架/地址变更触发黑帧/卡死看门狗反复重切，形成切台循环。
- 地址变更后丢失频道身份（名称/台标/EPG 全找不到）。

## 约束

- 只在 `uiState === "playing"` 且官方侧栏已渲染（≥30 项，与 `harvestOfficial` 一致）时判定，避免启动期误报。
- 测试卡图片经 `get_asset_image('PM5544.png','assets')` 加载（Electron 需加入白名单；网页/APK 走同源 fetch）。
- 测试卡放在 `#lptv-view-playing` 内、DOM 顺序在控制条/顶栏/遮罩之前，不设高 z-index；依靠后续兄弟节点自然盖在上面，保证控制条仍可见可点。
- 测试卡 `pointer-events:none`，点击穿透到播放页；不新增全屏拦截层。
- 地址变更时更新频道 pid 后，重新渲染首页/左侧频道列表，保持卡片/列表 data-pid 与频道身份一致；台标优先保留原 pid 的缓存（新增 `logoPid`）。

## 方案

### 方案 A（已选）：官方侧栏健康判定

播放中每 10s + 切台完成 + 播放地址更新后检查当前频道：

- `findOfficialButtons(currentPid)` 为空 → 下架。
- 有候选但候选 `data-pid` 与频道 pid 不同 → 地址变更。
- 下架：显示测试卡，消息“频道已下架”；保持到侧栏恢复或用户切台。
- 地址变更：显示测试卡，消息“频道地址已变更”；更新频道 pid/currentPid/lastPid，重渲染列表；测试卡至少展示 6s，视频健康则收起，视频不健康则保留（提示用户重新选台）。
- 下架/变更期间跳过黑帧/卡死看门狗，避免自动重切。

### 方案 B：比对播放 URL

`get_live_info` 的 playurl 含 CDN/token，每会话变化；归一化后仍可能因 CDN 轮换误报。只作为辅助，不作为主判定。

### 方案 C：定时探测频道

定时点官方侧栏/请求播放地址，能发现变化但打扰播放、增加请求；不如 A 轻。

选 A：不额外请求、与现有侧栏收割/切台逻辑同源、误报最低。

## 实现要点

- `web/inject.js`
  - 新增 `#lptv-testcard`（PM5544 图片 + 状态文案），放在播放视图最前；CSS 不设 z-index，`pointer-events:none`。
  - 新增 `checkChannelHealth()` / `setChannelDown()`；暴露 `lptv.checkChannelHealth` 供测试与诊断。
  - `switchChannel` 开始时清除测试卡状态；`enterPlaying` 后延迟检查一次；每 10s 周期检查。
  - 黑帧/卡死看门狗在 `lptv.channelDown` 时跳过。
  - 地址变更更新 pid 时保留 `logoPid`，并 `renderHome()` / 左侧列表重渲染（若打开）。
- `electron/main.js`
  - `get_asset_image` 白名单加入 `PM5544.png`。
- 测试
  - `web/test/channel-health.html`：模拟官方侧栏，验证下架/地址变更显示测试卡、恢复/切台收起、控制条仍可用、切台不受影响。
  - 加入 `scripts/test_all.sh`。

## 验证

1. 单测/静态：`node --check web/inject.js`、`node --check electron/main.js`。
2. 无头浏览器 `channel-health.html` 断言 PASS。
3. `scripts/test_all.sh` 全量回归 PASS（含 CDE/智慧屏/移动端/切台压力）。
4. 真机：播放中把某频道从官方侧栏移除 → 测试卡出现；恢复 → 收起；改 `data-pid` → 测试卡出现且频道可继续切台；控制条/频道/节目单正常。

## 留给实现者

- 测试卡文案/位置的具体样式（桌面/移动端）。
- 地址变更后测试卡展示时长（建议 6s）与“视频健康”判定阈值（readyState/videoWidth/darkCount）。
- 台标 `logoPid` 的兼容细节（旧 pid 无缓存时的回退）。
