# 智慧屏压力测试 — 覆盖所有功能 UI 界面 设计

日期：2026-12-03
状态：待用户批准

## 意图

把智慧屏压力测试的「主界面点击」阶段从固定 6 动作扩展为**覆盖所有功能 UI 界面**（控制栏、右面板、分组、设置内开关、快捷键、home 展开/上次观看、音量/静音/全屏/画质、回 home），并用 `#lv-b-home` 回 home 实现**循环累积**，全量跑时各动作样本充足。

## 目标 / 非目标 / 反目标

**目标：**
1. 每个功能 UI 动作量化**点击响应时延** + 窗口内长任务/掉帧。
2. 用 `#lv-b-home`（playing 控制栏回 home）实现回 home 循环——主界面/控制栏/面板/设置动作多轮累积（突破原固定序列「无回 home 路径」限制）。
3. 全量跑（rounds 循环）时各动作样本充足，纳入 `smart-run` 的 clicks 段判定。

**非目标：**
- 不改产品代码（`web/inject.js` 等）；不给产品加依赖。
- 真实媒体效果（分辨率/码率/解码）——stub 媒体测不了。
- 智慧屏真机模式（xpra）本机跑不了。

**反目标：**
- 不回归现有 suite=switch（默认只换台）与 suite=full 已有动作（theme/settings/card/panel 开关）判定。
- 不破坏既有 boot/playback/switch 段指标。

## 约束

- 智慧屏本机 = `smart-perf.html`（真实 `web/inject.js` + stub 媒体），headless chrome 无 vsync。
- **stub 环境限制**：全屏（`requestFullscreen` 需用户手势，headless 可能被拒）、真实音量滑杆（stub 无真实音频）可能不可精确判定——这些动作如实测「点击响应时延 + 尽力判定」，若 stub 下无可达状态则标记 `skip`/`n/a`（不计失败，注明 stub 限制），不误判 PASS/FAIL。
- 页面侧 `performance.now()` 记窗口；`scripts/perf/` gitignored 本地专用。

## 方案（用户已选 A）

- **方案 A（选定）— 动作表 + `#lv-b-home` 回 home 循环**：`runClicks` 重构为动作表（每动作 `fire/wait/pre/name`），覆盖全部 UI；每轮从 home 出发测一组，`#lv-b-home` 回 home 循环，rounds 控制轮数。最全面、样本充足。
- 方案 B（弃）— 动作表单轮全测：每动作 1 次样本不足。
- 方案 C（弃）— 按 UI 组拆分场景页：过度复杂。

## 动作清单（fire / 判定 wait）— 已按实际 inject.js 复核修正

**可达的可点击动作（stub 下状态可判定）：**

| 动作 | fire | wait（判定） | 复核 |
|------|------|--------------|------|
| theme | `.lv-theme-toggle` | `data-theme` 变化 | 已有 |
| settings-open | `.lv-settings-btn` | `#lptv-settings.open` | 已有 |
| settings-close | ESC | 无 `.open` | 已有 |
| card | 非当前 `.lv-card` | `state==='playing'` | 已有 |
| panel-open | `#lv-b-ch` | `state==='leftPanel'` | 已有 |
| panel-close | `#lv-b-ch` | 非 `leftPanel` | 已有 |
| home-return | `#lv-b-home` → `goHome()` | `state==='home'` | `setView('home')`（inject 2646/2656/4908） |
| right-panel | `#lv-b-epg` | `state==='rightPanel'` | `toggleRightPanel`（4909） |
| vol-hint | `#lv-b-vol` | `#lv-vol-hint` display flex | `updateVolHint(true)`→`showVolHint`（4911/4169） |
| mute | `#lv-b-vol` → `#lv-vol-ico` | `video.muted` 翻转 | `toggleMute`（4219/4236） |
| left-group | `.lv-left-tab` | `.on` 移到不同 group | `tabSwitch`（5009） |
| right-tab | `.lv-right-tab` | `.on` 移到不同 off | `tabSwitch`（5174） |
| home-expand | `#lv-home-toggle` | `.lv-group.expanded` 出现 | `view._expandedAll`→`renderHome`（4842/4782） |
| set-autoplay | `#lptv-s-autoplay` | `checked` 翻转 | settings `change` 委托（4510-4514） |
| set-clickfs | `#lptv-s-clickfs` | `checked` 翻转 | settings `change` 委托（4516-4517） |

**stub 受限 / 无 UI 可点击（记响应时延，状态判定 `n/a`，不计失败、注明 stub 限制）：**

| 动作 | 原因 | 处理 |
|------|------|------|
| fullscreen | `#lptv-b-full` DOM 无生成（仅 getElementById，无 HTML）；F11 走 `fullToggle`，headless `requestFullscreen` 需手势被拒，`fullscreenchange` 不触发 | n/a（若实测可达则纳入） |
| quality | `#lv-play-quality` 只读标签、DOM 无生成、无交互按钮 | n/a |
| home-last | `.lv-home-last` 无 click 绑定（只读显示） | n/a |
| left-group-hint | `.lv-group-head/.lv-group-hint` 无 click（分组容器不可点，`expand` 由 `#lv-home-toggle` 全局控制） | n/a |

**遥控/键盘路径（可选，独立段或并入既有）：** `m`→`toggleMute`（4485）、`AudioVolumeMute`→`toggleMute`（4483）、音量 `←/→`（`cfg.volume`，stub 无可达音量值→尽力）。`ChannelUp/Down` 换台已由 switch 段覆盖，**不重复加入 clicks**。

**判定原则**：`ok = !!done && fired`；`pre` 不满足 → `precondition`（不计失败，记录）；stub 无可达状态 → `n/a`（不计失败，注明 stub 限制）。点击响应时延 + 窗口 long/drop 始终记录。

## 轮次结构（按 state 流转复核）

- **clicks 每轮完整动作集**（从 home 出发、以 home 结束）：`theme → settings-open → set-autoplay → set-clickfs → settings-close → home-expand → card(→playing) → panel-open → panel-close → right-panel → right-close → vol-hint → mute → home-return(→home)`。每轮每动作 1 样本，`clicks-rounds` 轮 → 各动作 `clicks-rounds` 样本。
- **clicks 轮数与 switch 轮数分离**：clicks 用 `clicks-rounds`（默认 `min(rounds,10)`，样本充足且时长可控），switch 沿用 `rounds`。避免 `rounds` 直接相乘导致全量跑过长。
- **switch 段前 guard**：若 state ≠ playing（clicks 轮末回到 home），先 `card` 进入 playing 再走现有换台逻辑（现有 switch 从 playing 开始）。
- **clicks 判定在 driver 侧**：`ok!==false` 的动作并入时延/long/drop 统计；`n/a`/`precondition` 不计失败、如实显示。

## 留待实现者（builder 细化）

- 每个新动作的**精确 selector 与可达判定**已在表内复核（行号对应 inject.js 实测）。
- `precondition`/`n/a` 在 driver 侧计入方式：`n/a` 不进 okClicks（不计失败、不进时延统计），仅显示。
- 阈值：沿用现有（响应时延 p95<8s/max<10s、长任务均值≤4/轮、掉帧<5%、fpsP5≥20）；新增动作首跑实测校准（×1.5 裕量）。
