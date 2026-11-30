# 频道/节目单侧边栏点击显示 + 切换台外圈平滑旋转 — 设计

日期：2026-11-30
文件：`web/inject.js`

## 意图 / 为什么

用户对现有交互与动画的两点不满：

1. 频道（左侧栏）和节目单（右侧栏）目前靠“鼠标靠近屏幕左右边缘”即 hover 展开，
   且开合带滑入/滑出/淡入淡出动画。用户希望改成**点击按钮显示侧边栏**、且**完全无动画**
   （点击直接出现）。
2. 切换台加载页中心圆环外的**颜色色条（弧线）旋转时“卡卡的”**，希望更丝滑。

## 目标 / 非目标

- 目标：去掉屏幕边缘 hover 展开与自动收起；频道/节目单改为按钮/快捷键点击切换（toggle），
  开合无动画、瞬间出现。切换台弧线旋转更平滑。
- 非目标：不改首页/播放视图之间的转场动画；不改切换台信息卡、进度条等其他动画。

## 约束 / 原因

- 智慧屏（xpra 软件合成）下直接对 SVG `<circle>` 做 CSS 旋转不会走 GPU 合成，每帧重栅格化
  导致卡顿；同一层此前已因 backdrop-filter 卡顿而禁用毛玻璃（`web/inject.js` ~1684-1687）。
- 侧边栏 hover 行为集中在 `renderPlaying` 的 `mousemove` 边缘检测、`slidePanelIn` /
  `closeOverlay` 的 transition、`viewFade`、CSS `lvFadeIn`/`lvFadeOut`、`bindPanelAutoHide`。

## 方案（用户选定）

### 侧边栏点击显示、无动画

- 删除 `renderPlaying` 中 `mousemove` 的屏幕边缘 hover 展开（保留控制栏随鼠标移动显示）。
- `openLeftPanel`/`openRightPanel`/`closeOverlay` 改为**瞬间切换视图状态**，不再滑入滑出。
- `viewFade` 对 `leftPanel`/`rightPanel` 直接返回，面板视图不做淡入。
- 移除面板的 CSS `lvFadeIn`/`lvFadeOut` 动画与 `prefers-reduced-motion` 覆盖。
- 移除 `bindPanelAutoHide`（鼠标移出自动收起）及其调用点。
- 播放视图频道/节目单按钮改为 `toggleLeftPanel`/`toggleRightPanel`（再点同一按钮可关闭）。

### 切换台弧线旋转更丝滑

- 把旋转从 SVG `<circle class="lv-sw-arc">` 移到包它的 HTML 层 `.lv-sw-spin`：
  `position:absolute;inset:-2px;width/height:264px;transform-origin:center;will-change:transform;
  animation:lvswring 1.2s linear infinite`。
- SVG 内只保留静态 `transform:rotate(-90deg)` 让弧线从顶部起画；弧线本身不再旋转。
- 更新移动端媒体查询与 `prefers-reduced-motion` 对应的选择器。

## 留给实现者的决定

- 无：方案已由用户确认（点击再关闭 = 是；移除自动收起 = 是）。
