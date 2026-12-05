# LPTV 高保真 UI 还原实施计划（Calicat 设计稿 → inject.js）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按 Calicat 设计稿（file_id `2080555577832132608`，11 个节点）把 LPTV 的首页、频道列表、节目单、播放控件、切台页、设置面板样式高保真还原，功能逻辑保持不变。

**Architecture:** 沿用单文件 `web/inject.js`（vanilla JS + 内联 CSS token 体系），按屏逐任务修改 markup/CSS/渲染函数；视图状态机与功能函数（`switchChannel`/`epgBooks`/`favs`/`tabSwitch`/`applyHomeFocus`）不动。

**Tech Stack:** 原生 JS/HTML/CSS，无框架；验证用 `scripts/test_all.sh`（node:test + 无头 Chrome 断言）与 `web/test/*.html` 断言页。

**Spec:** `docs/superpowers/specs/2026-12-05-lptv-ui-restore-design.md`

## Global Constraints

- 只改 `web/inject.js`（+ 必要时 `web/test/*.html` 断言）；不动 `lpk/`、`catlink-wrap.html`、`electron/`、`android/`
- 功能逻辑不变：焦点导航、`switchChannel`/`stepChannel`、`cfg.epgBooks` 预约、`cfg.favs` 收藏、主题切换、bridge 行为
- 手机端行为不变：`IS_MOBILE`（`window.__LPTV_ENV.mobile===true`）下无音量按钮、系统媒体音量；新增控件默认仅 TV 端显示（`#lptv-root.mobile` 下隐藏）
- 所有样式数值（颜色/圆角/字号/间距/玻璃参数）必须来自该屏 `get_design_data` 数据，禁止凭印象写
- 深/浅双主题都要还原；浅色变体由现有 `data-theme=light` token 派生
- 每个任务完成时：`bash scripts/test_all.sh` 全 PASS；`__lptvSelfTest()` 无 fails；单屏独立 commit
- 现有元素 ID/类名尽量保留（`lv-card[data-pid]`、`lv-left-item`、`lv-set-row`、`lptv-s-autoplay` 等），避免破坏焦点导航与设置绑定
- 首页分组：CGTN 并入央视（`channelGroups()` 现有逻辑即如此），tab 为 央视/卫视/收藏（收藏 = `cfg.favs`）

## Review Focus

1. 分页首页的遥控/键盘焦点导航：焦点能落到当前页卡片、翻页按钮可达、切 tab 后焦点不丢
2. 手机端（`IS_MOBILE`）对重做视图的降级：分页卡片行在手机宽度下不溢出，设置右侧面板在手机上可用
3. 浅色主题完整性：重做表面无残留深色硬编码颜色（`data-theme=light` 下检查）
4. 空/边界态：收藏空态、节目单无节目日、台标缺失不破版
5. 切主题/切 tab 残留：`__lptvSelfTest()` 全绿（指示条、临时类无残留）

---

### Task 1: 首页结构重做（标签栏 + 分页卡片行 + 收藏空态）

**Files:**
- Modify: `web/inject.js`（`renderHome` ~4737-4930；首页 CSS ~1296-1404、1980-2067；焦点导航 `applyHomeFocus`/`moveHomeFocus` ~2665-2730）
- Test: `web/test/desktop-mode.html`（新增首页结构断言）

**Interfaces:**
- Consumes: `channelGroups()`（央视含 CGTN/卫视）、`cfg.favs`、`tabSwitch(container, opts)`、`applyHomeFocus(pid)`/`moveHomeFocus(dir)`/`playHomeFocused()`
- Produces: `#lv-home-tabs`（`.lv-home-tab[data-group=央视|卫视|收藏]`）、`#lv-home-cards`（每页 5 张 `.lv-card[data-pid]`）、`#lv-home-prev`/`#lv-home-next`、`#lv-home-pages`（`.lv-home-page-dot.on`）、`#lv-home-empty`（收藏空态）、`lptv.homeGroup`、`lptv.homePage`

- [ ] **Step 1: 拉取设计数据**：`get_design_data(file_id=2080555577832132608, selected_layer_id=8b01-8)`，记录标签栏/卡片行/页码指示/按钮的 fills、圆角、字号、间距

- [ ] **Step 2: 写失败断言**（`web/test/desktop-mode.html` 启动后）：
```js
var tabs = document.querySelectorAll('#lv-home-tabs .lv-home-tab');
var cards = document.querySelectorAll('#lv-home-cards .lv-card[data-pid]');
var dots = document.querySelectorAll('#lv-home-pages .lv-home-page-dot');
assert(tabs.length === 3, 'home tabs=3');
assert(cards.length <= 5, 'home page cards<=5');
assert(dots.length >= 1, 'home page dots>=1');
// Review Focus 1: 焦点导航在当前页可达、翻页按钮可聚焦
document.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowRight'}));
assert(document.querySelector('#lv-home-cards .lv-card.focus'), 'focus card');
// Review Focus 4: 收藏空态提示存在（cfg.favs 为空）
assert(document.querySelector('#lv-home-empty'), 'favorites empty hint');
// Review Focus 2: 手机宽度下卡片行不横向溢出
assert(document.querySelector('#lv-home-cards').scrollWidth <= document.querySelector('#lv-home-cards').clientWidth + 2, 'mobile no overflow');
```
- [ ] **Step 3: 跑测试确认失败**：`bash scripts/test_all.sh`（desktop-mode 断言 FAIL）

- [ ] **Step 4: 实现**：`renderHome()` 重写为 tab 栏 + 单组单页卡片 + 页码指示 + 上一组/下一组按钮；tab 用 `tabSwitch` 复用（`tabSel:'.lv-home-tab', attr:'data-group'`）；收藏 tab 源 `cfg.favs`（空态 `#lv-home-empty` 文案"暂无收藏 · 长按 OK 收藏频道"）；焦点导航作用域改为当前页卡片，末卡向右 → 聚焦 `#lv-home-next`（OK 翻页），首卡向左 → `#lv-home-prev`；保留 `.lv-card[data-pid]` 类名

- [ ] **Step 5: 跑测试确认通过** + `__lptvSelfTest()` 无 fails

- [ ] **Step 6: 视觉核对**：`google-chrome --headless=new --screenshot=/tmp/opencode/home.png --window-size=1920,1080 file://$PWD/web/test/desktop-mode.html` 对照 `8b01-8`/`a011-8`/`7511-8`

- [ ] **Step 7: Commit**：`git add web/inject.js web/test/desktop-mode.html && git commit -m "feat(home): 首页按设计稿重做标签栏+分页卡片行+收藏空态"`

### Task 2: 首页天际线背景 + 浅色主题（5a1-a）

**Files:**
- Modify: `web/inject.js`（`.lv-home-bg` ~1296；`loadHomeBg` ~889-897；浅色 token ~2011-2022、4587 起）
- Test: `web/test/desktop-mode.html`（背景/主题断言）

**Interfaces:**
- Consumes: Task 1 的 `#lv-home-tabs`/`#lv-home-cards`；`data-theme` 切换逻辑；`_themeIcon`
- Produces: `#lptv-view-home .lv-home-bg` 内联 SVG（深色 #0a1726 系 / 浅色变体"世界高楼天际线-浅色"）

- [ ] **Step 1: 拉取数据**：`5a1-a` 的天际线矢量 + 浅色 token（顶部栏/标签/卡片 fills）
- [ ] **Step 2: 写失败断言**：`assert(document.querySelector('.lv-home-bg svg'), 'skyline svg');` + 切 `data-theme=light` 后 `assert(getComputedStyle(document.querySelector('.lv-home-tabs')).color !== 'rgb(255,255,255)', 'light tokens')`
- [ ] **Step 3: 跑测试确认失败**
- [ ] **Step 4: 实现**：`.lv-home-bg` 换成内联 SVG 天际线（色块路径按设计数据；浅色变体走 `[data-theme=light]`）；停用 `home-bg.jpg` 网络加载（保留 `loadHomeBg` 兼容其它视图引用或安全删除调用）；浅色 token 按设计数值调整
- [ ] **Step 5: 跑测试确认通过** + 视觉核对 `5a1-a` 截图
- [ ] **Step 6: Commit**：`git commit -m "feat(home): 天际线矢量背景+浅色主题token还原"`

### Task 3: 左侧频道列表样式还原（ce32-8）

**Files:**
- Modify: `web/inject.js`（`.lv-left-*` CSS ~1569-1609、2067 起；`renderLeftList` ~4930-4983、`renderLeftPanel` ~4983-5063）
- Test: `web/test/desktop-mode.html`

**Interfaces:**
- Consumes: `renderLeftPanel()`、`openLeftPanel()`、`tabSwitch`（左面板 tab）
- Produces: 保持 `#lv-left-tabs`/`#lv-left-list`/`.lv-left-item`/`.lv-left-tab[data-group]` ID 与类名不变；行结构 = 台标 + 频道文字 + 当前节目 + 当前标记（设计稿行样式）

- [ ] **Step 1: 拉取数据**：`ce32-8`（面板宽度/圆角/行高/玻璃参数/选中态）
- [ ] **Step 2: 写失败断言**：左面板打开后 `assert(document.querySelector('.lv-left-item .lv-left-prog'), 'left row prog')` + tab 数 = 2（央视/卫视）
- [ ] **Step 3: 跑测试确认失败**
- [ ] **Step 4: 实现**：按设计数值重写 `.lv-left-*` CSS 与行 markup（台标尺寸、文字层级、当前节目行、选中态玻璃），tab 生成沿用 `channelGroups()`（央视含 CGTN/卫视）
- [ ] **Step 5: 跑测试确认通过** + 截图核对 `ce32-8`
- [ ] **Step 6: Commit**：`git commit -m "feat(left): 频道列表按设计稿还原样式"`

### Task 4: 右侧节目单样式还原（d542-8）

**Files:**
- Modify: `web/inject.js`（`.lv-right-*` CSS ~1610-1710、2067 起；`renderRightList` ~5063-5132、`renderRightPanel` ~5132-5200）
- Test: `web/test/desktop-mode.html`

**Interfaces:**
- Consumes: `cfg.epgBooks`（`pid|ymd|s0`）、日期 tab 现有生成逻辑、`tabSwitch`
- Produces: 保持 `#lv-right-tabs`/`#lv-right-list`/`.lv-right-item` 不变；行结构 = 节目名 + 状态标签（已结束/正在播出+进度标记/可预约+预约按钮/已预约按钮）

- [ ] **Step 1: 拉取数据**：`d542-8`（日期 tab/节目行/按钮三态/进度条参数）
- [ ] **Step 2: 写失败断言**：打开右面板后 `assert(document.querySelector('.lv-right-item .lv-epg-btn'), 'epg book btn')` + 已预约态存在（预置 `cfg.epgBooks` 后）`assert(document.querySelector('.lv-epg-btn.booked'), 'epg booked state')` + Review Focus 4：无节目日 `assert(document.querySelector('#lv-right-list .lv-right-empty'), 'epg empty day')`
- [ ] **Step 3: 跑测试确认失败**
- [ ] **Step 4: 实现**：按设计数值重写右面板 CSS 与节目行 markup；三态按钮与 `epgBooks` 现有逻辑对接（可预约→预约按钮；已预约→已预约按钮；已结束→禁用标签；正在播出→进度标记）；日期 tab 沿用现有生成逻辑仅换样式；无节目日显示 `#lv-right-empty` 空态
- [ ] **Step 5: 跑测试确认通过** + 截图核对 `d542-8`
- [ ] **Step 6: Commit**：`git commit -m "feat(epg): 节目单按设计稿还原样式与预约三态"`

### Task 5: 底部播放控件还原（cb42-8，含音量图标方案）

**Files:**
- Modify: `web/inject.js`（playView markup ~3562-3587；`.lv-play-controls`/`.lv-glass-bar`/`.lv-vol-hint` CSS ~1500-1560、1867-1950；`updateVolHint` ~4157-4250）
- Test: `web/test/desktop-mode.html` + `web/test/mobile-mode.html`

**Interfaces:**
- Consumes: `#lv-b-ch`/`#lv-b-home`/`#lv-b-epg`/`#lv-b-vol` 绑定（`renderPlaying` ~4920）、`updateVolHint`/`bindVolHintDrag`、`updatePlayingInfo`（已查询 `#lv-play-name`/`#lv-play-logo`，需补 markup）
- Produces: 左段频道信息块（`#lv-play-logo`/`#lv-play-name`/直播标记）、中段导航三钮、右段音量图标（`#lv-b-vol`，仅 TV 显示）；点击音量图标浮出设计款 `#lv-vol-hint`

- [ ] **Step 1: 拉取数据**：`cb42-8`（控制条三段布局/进度行/音量控件/按钮圆角与玻璃参数）
- [ ] **Step 2: 写失败断言**：
```js
// TV: 音量图标存在且点击浮出
assert(document.querySelector('#lv-b-vol'), 'tv vol icon');
document.querySelector('#lv-b-vol').click();
assert(getComputedStyle(document.querySelector('#lv-vol-hint')).display === 'flex', 'vol popup');
// mobile: 无音量按钮
assert(getComputedStyle(document.querySelector('#lv-b-vol')).display === 'none', 'mobile no vol btn');
```
- [ ] **Step 3: 跑测试确认失败**
- [ ] **Step 4: 实现**：按设计重写控制条 markup/CSS（补 `#lv-play-logo`/`#lv-play-name` 频道信息块）；音量**逻辑不变**（TV=video 元素音量，mobile=系统媒体音量）；`#lptv-root.mobile` 下隐藏 `#lv-b-vol`；音量浮出组件按设计样式重做（轨道/填充/数值/静音图标）
- [ ] **Step 5: 跑测试确认通过** + 截图核对 `cb42-8`
- [ ] **Step 6: Commit**：`git commit -m "feat(play): 底部控件按设计稿还原+TV音量图标浮出"`

### Task 6: 切台加载页还原（be42-8）

**Files:**
- Modify: `web/inject.js`（switchView markup ~3609-3629；`.lv-sw-*` CSS ~2297-2324；`renderSwitching` ~3296-3360）
- Test: `web/test/desktop-mode.html`

**Interfaces:**
- Consumes: `renderSwitching(pid)`、`openSwitching(pid)`、`chNameOf(pid)`、`getLogoDataUri(pid)`
- Produces: 右上角频道信息块（`#lv-sw-num-row` 频道数字行、`#lv-sw-name-row` 名称行+台标，数据 = 目标频道）、中段三段彩色加载环（蓝/紫/青弧 + 呼吸环 + 中心 LPTV logo + 加载文字）、底部提示

- [ ] **Step 1: 拉取数据**：`be42-8`（环半径/三段弧颜色与角度/右上角信息布局/字号）
- [ ] **Step 2: 写失败断言**：`assert(document.querySelector('#lv-sw-num-row'), 'sw num row');` + 切台触发后 `assert(document.querySelector('#lv-sw-name-row').textContent.indexOf('CCTV')>=0, 'sw target name')`
- [ ] **Step 3: 跑测试确认失败**
- [ ] **Step 4: 实现**：重写切台页 markup/CSS；`renderSwitching(pid)` 填充目标频道数字/名称/台标；三段弧按设计颜色与角度；保留现有切台进度/百分比逻辑
- [ ] **Step 5: 跑测试确认通过** + 截图核对 `be42-8`
- [ ] **Step 6: Commit**：`git commit -m "feat(switch): 切台加载页按设计稿还原"`

### Task 7: 设置面板结构重做（d74-a/e55-a/917-a，右侧面板+三tab）

**Files:**
- Modify: `web/inject.js`（settingsView markup ~3635-3656；`.lv-set-*` CSS ~2266-2297；`openSettings`/`closeSettings` ~2954-2976；`_renderKeysPane` ~2976-3000；`_renderAboutPane` ~3000-3018；`navEnsureSettings` ~2906）
- Test: `web/test/desktop-mode.html`

**Interfaces:**
- Consumes: `#lptv-s-autoplay`/`#lptv-s-clickfs` 绑定（~4513-4517）、`#lptv-s-kmap`、`#lptv-about-*`、`openSettings`/`closeSettings`、`navEnsureSettings`（`.lv-set-row` 选择器）
- Produces: `#lptv-settings` 结构 = 面板头部（标题+关闭按钮 `#lv-set-close`）+ 选项按钮组（`.lv-set-opt[data-tab=play|keys|about]`）+ 内容区（三 section 按 tab 切换显示）；保留全部现有 ID

- [ ] **Step 1: 拉取数据**：`d74-a`/`e55-a`/`917-a`（面板宽度/头部/选项按钮/开关行/键帽样式）
- [ ] **Step 2: 写失败断言**：`assert(document.querySelectorAll('.lv-set-opt').length===3, 'set tabs=3');` + 点击 keys tab 后 `assert(document.querySelector('#lptv-sec-keys').offsetParent!==null, 'keys pane visible')` + 现有开关 `assert(document.querySelector('#lptv-s-autoplay'), 'autoplay kept')`
- [ ] **Step 3: 跑测试确认失败**
- [ ] **Step 4: 实现**：重写设置 markup/CSS 为右侧面板+三 tab；tab 切换用 `tabSwitch`（或等价简单切换）；播放节保留现有两项（自动播放/点击全屏）按设计开关行样式；快捷键/关于内容沿用 `_renderKeysPane`/`_renderAboutPane`；`navEnsureSettings` 的行内导航保持可用
- [ ] **Step 5: 跑测试确认通过** + 截图核对三屏
- [ ] **Step 6: Commit**：`git commit -m "feat(settings): 设置面板按设计稿重做右侧面板+三tab"`

### Task 8: 双端双主题回归与残留清理

**Files:**
- Modify: `web/inject.js`（残留样式/类名修正）
- Test: `web/test/desktop-mode.html`、`web/test/mobile-mode.html`、`web/test/smart-mode.html`

**Interfaces:**
- Consumes: Task 1-7 全部产物
- Produces: 无新增接口；清理残留

- [ ] **Step 1: 全量测试**：`bash scripts/test_all.sh`，记录 FAIL 项
- [ ] **Step 2: 修复 FAIL**：逐项修到 PASS（含 Review Focus 5 项的断言：焦点导航/手机降级/浅色完整性/空态/self-test）
- [ ] **Step 3: 全量复测**：`bash scripts/test_all.sh` 全 PASS + 三尺寸截图核对
- [ ] **Step 4: Commit**：`git commit -m "fix(ui): 双端双主题回归残留清理"`
