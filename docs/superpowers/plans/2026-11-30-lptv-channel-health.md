# LPTV 当前频道健康监测 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 当前频道在央视频官方侧栏下架或官方 `data-pid` 变更时，在播放页覆盖 PM5544 测试卡，且不破坏切台/控制条/频道面板。

**Architecture:** 在 `web/inject.js` 增加一个只读的当前频道健康检查：以官方侧栏为权威源，发现下架/地址变更时显示 `#lptv-testcard`（PM5544 图片 + 文案）；地址变更时更新频道 pid 并重渲染列表；测试卡放在播放视图最前、`pointer-events:none`，不拦截控制条；健康检查期间跳过黑帧/卡死看门狗，切台时清除测试卡。Electron 的 `get_asset_image` 白名单加入 `PM5544.png`。

**Tech Stack:** Electron main/preload (Node/CommonJS), vanilla JS/CSS injected into YSP page, headless Chrome assertions.

**Spec:** `docs/superpowers/specs/2026-11-30-lptv-channel-health-design.md`

## Global Constraints

- 只对当前频道生效；频道列表不标记其它失效频道。
- 只在 `uiState === "playing"` 且官方侧栏 ≥30 项时判定，避免启动期误报。
- 不比对完整播放 URL（CDN/token 每会话变化）。
- 测试卡不设高 z-index，DOM 顺序在控制条/顶栏/遮罩之前；`pointer-events:none`。
- 下架/地址变更期间跳过黑帧/卡死看门狗，避免自动重切。
- 地址变更更新频道 pid 时保留 `logoPid`（原台标 pid），并重渲染首页/左侧列表。
- `PM5544.png` 通过 `get_asset_image('PM5544.png','assets')` 加载；Electron 白名单必须包含它。

## Review Focus

- 官方侧栏尚未渲染（<30 项）时把当前频道误判为下架 → 必须跳过。
- 同名频道（CGTN 多语言）匹配到错误 `data-pid` → 用现有 `findOfficialButtons` 精确/包含匹配，不额外造匹配逻辑。
- 地址变更后频道身份丢失（名称/台标/EPG 找不到）→ 更新 pid 并保留 logoPid、重渲染列表。
- 测试卡盖住控制条/面板/切台 → 测试卡不设高 z-index、pointer-events:none，切台清除。
- 下架/变更触发黑帧/卡死看门狗反复重切 → `lptv.channelDown` 时跳过。

---

### Task 1: 频道健康测试页与套件入口

**Files:**
- Create: `web/test/channel-health.html`
- Modify: `scripts/test_all.sh`

**Interfaces:**
- Consumes: `window.__lptv` from `web/inject.js`; existing `switchChannel`; new `lptv.checkChannelHealth()` from Task 3.
- Produces: test page writing `document.body.dataset.pass = '1'` on success and `data-test` JSON trace; suite entry.

- [ ] **Step 1: Write the failing test page**

Create `web/test/channel-health.html` with:
- 30+ `.tv-main-con-r-list-left > div` items; current channel item text `CCTV-1 综合`, `data-pid="600001859"`; a second channel `CCTV-2 财经`, `data-pid="600001800"`.
- `window.__LPTV_ENV = { smart:false, container:true, mobile:false }`.
- `window.lptv` stub: `get_channels` returns the two channels, `get_ui_state` returns `{ok:true,lastPid:'600001859',fit:'cover'}`, `get_asset_image` returns `{ok:true,src:'data:image/png;base64,iVBORw0KGgo='}` for any assets call.
- A test video stub with `readyState=4`, `videoWidth=1280`, `currentSrc` containing the pid; sidebar item click updates the stub pid and dispatches `loadedmetadata`/`loadeddata`/`playing`.
- After boot, poll until `window.__lptv` exists, call `window.__lptv.switchChannel('600001859')`, poll until `window.__lptv`'s root `data-state` is `playing`.
- Assertions, in order:
  1. `#lptv-view-playing #lptv-testcard` exists and is `#lptv-view-playing`'s first element child.
  2. Healthy: test card not `.on`.
  3. Remove the `CCTV-1` sidebar item; call `window.__lptv.checkChannelHealth()`; test card `.on` and message contains `下架`.
  4. Restore the item; call check; test card not `.on`.
  5. Change the item's `data-pid` to `600009999`; call check; test card `.on`, message contains `变更`, channel pid/currentPid are `600009999`.
  6. With test card on: dispatch `mousemove` on `#lptv-root`; assert `#lptv-view-playing .lv-play-controls` computed `display` is `flex`; assert test card `pointer-events` is `none`.
  7. Call `window.__lptv.switchChannel('600001800')`; poll until root `data-state` is `playing`; assert test card not `.on`.
- On failure, set `data-test` to a JSON trace; on success set `data-pass="1"`.

- [ ] **Step 2: Add suite entry**

In `scripts/test_all.sh`, after the mobile tests, add:

```bash
run_browser "当前频道下架/地址变更测试卡" channel-health.html 1280,720 30000
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `google-chrome --headless=new --disable-gpu --no-sandbox --window-size=1280,720 --virtual-time-budget=30000 --dump-dom "file://$(pwd)/web/test/channel-health.html" | grep -o 'data-pass="[^"]*"'`
Expected: FAIL (no `data-pass="1"`; `lptv.checkChannelHealth` undefined / test card absent).

- [ ] **Step 4: Commit**

```bash
git add web/test/channel-health.html scripts/test_all.sh
git commit -m "test(lptv): 当前频道下架/地址变更测试卡断言"
```

---

### Task 2: 测试卡 UI 与资源白名单

**Files:**
- Modify: `web/inject.js` (CSS block, `playView` HTML, asset preload)
- Modify: `electron/main.js` (`get_asset_image` allowed list)

**Interfaces:**
- Produces: DOM `#lptv-testcard` with `#lptv-testcard-img` and `#lptv-testcard-msg`; CSS classes `.lv-testcard`, `.on`; `lptv.testcardSrc` data URI cache.

- [ ] **Step 1: Add test card CSS**

Add near the signal notice CSS:

```css
#lptv-view-playing .lv-testcard{position:absolute;inset:0;display:none;
  align-items:center;justify-content:center;background:#000;pointer-events:none}
#lptv-view-playing .lv-testcard.on{display:flex}
#lptv-view-playing .lv-testcard img{width:100%;height:100%;object-fit:contain;display:block}
#lptv-view-playing .lv-testcard .lv-testcard-msg{position:absolute;left:50%;
  bottom:140px;transform:translateX(-50%);padding:8px 18px;border-radius:18px;
  background:rgba(0,0,0,.55);color:#fff;font-size:16px;white-space:nowrap}
#lptv-root.mobile #lptv-view-playing .lv-testcard .lv-testcard-msg{bottom:72px;
  font-size:13px;padding:6px 14px;border-radius:14px}
```

- [ ] **Step 2: Add test card DOM as first child of the playing view**

In the `playView` creation, prepend:

```html
<div id="lptv-testcard" class="lv-testcard">
  <img id="lptv-testcard-img" alt="PM5544">
  <div class="lv-testcard-msg" id="lptv-testcard-msg"></div>
</div>
```

- [ ] **Step 3: Preload PM5544 asset**

Add `lptv.testcardSrc = ''` to the state. On boot, call `get_asset_image('PM5544.png','assets')`; on `{ok,src}`, set `lptv.testcardSrc = src` and set `#lptv-testcard-img.src` to it.

- [ ] **Step 4: Allow PM5544.png in Electron**

In `electron/main.js` `get_asset_image`, add `'PM5544.png'` to the allowed assets list.

- [ ] **Step 5: Verify static syntax**

Run: `node --check web/inject.js && node --check electron/main.js`
Expected: no syntax errors.

- [ ] **Step 6: Commit**

```bash
git add web/inject.js electron/main.js
git commit -m "feat(lptv): PM5544 测试卡 UI 与资源白名单"
```

---

### Task 3: 当前频道健康检测与集成

**Files:**
- Modify: `web/inject.js` (channel logic, watchdogs, switch, enterPlaying)

**Interfaces:**
- Consumes: `findOfficialButtons(pid)`, `normChName`, `renderHome`, `renderLeftPanel`, `setView`, `switchChannel`.
- Produces:
  - `lptv.channelDown: '' | 'delisted' | 'changed'`
  - `lptv.checkChannelHealth(): void`
  - `lptv.setChannelDown(state, message): void` (internal, exposed for tests)
  - `lptv.channelDownUntil: number`

- [ ] **Step 1: Implement `setChannelDown`**

```js
function setChannelDown(state, message) {
  state = state || '';
  lptv.channelDown = state;
  var card = document.getElementById('lptv-testcard');
  var msg = document.getElementById('lptv-testcard-msg');
  if (card) card.classList.toggle('on', !!state);
  if (msg) msg.textContent = state ? (message || '') : '';
  if (state !== 'changed') lptv.channelDownUntil = 0;
}
```

- [ ] **Step 2: Implement `checkChannelHealth`**

```js
function checkChannelHealth() {
  if (uiState !== 'playing') return;
  var cont = document.querySelector('.tv-main-con-r-list-left');
  if (!cont) return;
  var n = Array.prototype.slice.call(cont.children)
    .filter(function (e) { return e.tagName === 'DIV'; }).length;
  if (n < 30) return;   // 侧栏未渲染完整: 不判定
  var pid = lptv.currentPid;
  var ch = (lptv.channels || []).find(function (c) { return c.pid === pid; });
  if (!ch) ch = (lptv.channels || []).find(function (c) { return c.pid === lptv._pidBefore; });
  if (!ch) return;
  var cands = findOfficialButtons(ch.pid);
  if (!cands.length) {
    if (lptv.channelDown !== 'delisted') setChannelDown('delisted', ch.name + ' 已下架');
    return;
  }
  var officialPid = cands[0].getAttribute('data-pid') || '';
  if (officialPid && officialPid !== ch.pid) {
    var oldPid = ch.pid;
    ch.logoPid = ch.logoPid || oldPid;
    ch.pid = officialPid;
    lptv.currentPid = officialPid;
    if (cfg.lastPid === oldPid) { cfg.lastPid = officialPid; saveCfg(); pyStatePush({ lastPid: officialPid }); }
    renderHome();
    if (lptv.ui && lptv.ui.left && lptv.ui.left.classList.contains('open')) renderLeftPanel();
    setChannelDown('changed', ch.name + ' 地址已变更');
    lptv.channelDownUntil = Date.now() + 6000;
    return;
  }
  if (lptv.channelDown === 'delisted') { setChannelDown(''); return; }
  if (lptv.channelDown === 'changed') {
    var v = lptv.video;
    var healthy = v && !v.paused && v.readyState >= 2 && v.videoWidth > 0 && lptv.darkCount === 0;
    if (Date.now() >= (lptv.channelDownUntil || 0) && healthy) setChannelDown('');
  }
}
```

- [ ] **Step 3: Expose and schedule checks**

Add `lptv.checkChannelHealth = checkChannelHealth;` near the other API assignments. Add `setInterval(checkChannelHealth, 10000);` near the other watchdogs. In `enterPlaying`, after `setView("playing")`, add `setTimeout(checkChannelHealth, 800);`.

- [ ] **Step 4: Clear on switch and skip watchdogs**

In `switchChannel`, after `setSignalNotice(false)`, add `setChannelDown('');`. In the black-frame watchdog and stall watchdog, add `if (lptv.channelDown) { ... return; }` next to the `signalBlocked` early return (reset counters).

- [ ] **Step 5: Preserve logo pid**

In `getLogoDataUri` and `preloadLogos`, use `c.logoPid || c.pid` for the logo asset lookup. In `renderHome`/`renderLeftList`, use `lptv.logoCache[c.logoPid || c.pid]` for the logo source.

- [ ] **Step 6: Run the channel-health test**

Run: `google-chrome --headless=new --disable-gpu --no-sandbox --window-size=1280,720 --virtual-time-budget=30000 --dump-dom "file://$(pwd)/web/test/channel-health.html" | grep -o 'data-pass="[^"]*"'`
Expected: `data-pass="1"`.

- [ ] **Step 7: Commit**

```bash
git add web/inject.js
git commit -m "feat(lptv): 当前频道下架/地址变更测试卡监测"
```

---

### Task 4: 全量回归与收尾

**Files:** none.

- [ ] **Step 1: Run full suite**

Run: `bash scripts/test_all.sh`
Expected: `PASS=14 FAIL=0` (13 existing + channel-health).

- [ ] **Step 2: Static checks**

Run: `node --check web/inject.js && node --check electron/main.js && bash -n scripts/test_all.sh`
Expected: no errors.

- [ ] **Step 3: Commit any doc/test notes**

```bash
git add docs/superpowers/specs/2026-11-30-lptv-channel-health-design.md docs/superpowers/plans/2026-11-30-lptv-channel-health.md
git commit -m "docs(lptv): 当前频道健康监测设计/计划"
```
