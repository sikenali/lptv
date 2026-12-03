# 智慧屏压力测试 — 覆盖所有功能 UI 界面 实施计划

日期：2026-12-03
Spec：`docs/superpowers/specs/2026-12-03-lptv-smartstress-allui-design.md`
状态：待实施

## 目标

把 `smart-perf.html` 的 `runClicks` 从固定 6 动作扩展为**覆盖全部可达功能 UI 的动作表**，并用 `#lv-b-home`（playing 控制栏回 home）实现**回 home 循环**，多轮累积样本。`driver.js` 的 clicks 段同步处理 `n/a`（stub 受限）与 `precondition`（不计失败）。不改产品代码，脚本全在 gitignored `scripts/perf/`。

## 关键实现决策（已复核 inject.js）

- **state 判定**：`state()` = `#lptv-root[data-state]`（smart-perf.html 已有 helper）。
- **可达可点击动作**（fire / wait 判定，行号为 inject.js）：
  | 动作 | fire | wait |
  |------|------|------|
  | theme | `.lv-theme-toggle` | `data-theme` 翻转（已有） |
  | settings-open | `.lv-settings-btn` | `#lptv-settings.open`（已有） |
  | set-autoplay | `#lptv-s-autoplay` | `checked` 翻转（change 委托 4510-4514） |
  | set-clickfs | `#lptv-s-clickfs` | `checked` 翻转（4516-4517） |
  | settings-close | ESC | 无 `.open`（已有） |
  | home-expand | `#lv-home-toggle` | `.lv-group.expanded` 翻转（4842/4782） |
  | card | 非当前 `.lv-card` | `state==='playing'`（已有） |
  | panel-open | `#lv-b-ch` | `state==='leftPanel'`（已有） |
  | panel-close | `#lv-b-ch` | `state==='playing'`（已有） |
  | right-panel | `#lv-b-epg` | `state==='rightPanel'`（4909） |
  | right-close | `#lv-b-epg` | `state==='playing'`（4909） |
  | vol-hint | `#lv-b-vol` | `#lv-vol-hint` display==='flex'（4911/4169） |
  | mute | `#lv-b-vol` 后 `#lv-vol-ico` | `video.muted` 翻转（4219/4236-4239 同步） |
  | home-return | `#lv-b-home` | `state==='home'`（4908/2656） |
- **n/a（stub 受限，不计失败）**：`fullscreen`（`#lptv-b-full` DOM 无生成 + headless 手势拒）、`quality`（`#lv-play-quality` 只读无按钮）、`home-last`（`.lv-home-last` 无 click 绑定）。每动作 `na:true`，`waitMs` 短（1000-1500ms），超时标 `reason:'n/a'` 而非 `timeout`。
- **翻转判定**：`home-expand`/`set-autoplay`/`set-clickfs`/`mute` 用 `before` 记翻转前值，`wait` 判翻转（避免「已是目标态」误判）。
- **`fireEl` 不依赖可见性**（dispatchEvent 冒泡即触发监听）→ panel/right 关闭、提示内 `#lv-vol-ico` 在隐藏控制栏下也可 fire。
- **单轮动作序列**（state 从 home 出发、以 home 结束）：
  `theme → settings-open → set-autoplay → set-clickfs → settings-close → home-expand → card(→playing) → panel-open → panel-close → right-panel → right-close → vol-hint → mute → home-return(→home)`，末尾追加 3 个 n/a 探测（fullscreen/quality/home-last）。
- **轮次分离**：clicks 用 `clicksRounds`（URL 参数，默认 `min(rounds,10)`），switch 沿用 `rounds`。避免相乘过长。
- **switch 段 guard**：现有 switch 从 `#lv-b-ch`（playing）开始；clicks 轮末回到 home → switch 前若 `state()!=='playing'` 先 `card` 进入 playing（复用 pickCard/waitFor）。

## 任务

### Task 1：smart-perf.html — runClicks 重构为动作表 + clicksRounds 循环

**文件**：`scripts/perf/smart-perf.html`

**改动**：
1. 新增 helper `settingsOpen()`（已有）、`expandedNow()`、`muteNow()`、`volHintShown()`。
   - `expandedNow()`: `var g=document.querySelector('.lv-group'); return !!(g && g.classList.contains('expanded'));`
   - `muteNow()`: `var v=window.__lptv && window.__lptv.video; return v ? !!v.muted : !!(window.__lptv && window.__lptv.cfg && window.__lptv.cfg.muted);`
   - `volHintShown()`: `var vh=document.getElementById('lv-vol-hint'); return !!(vh && vh.style.display==='flex');`
2. `runClicks()` 改签名 `runClicksRound()`（单轮动作集）+ 外层 `clicksRounds` 循环：
   ```js
   async function runClicks() {
     trace.clicks = [];
     for (var r = 0; r < clicksRounds; r++) {
       var base = trace.clicks.length;
       var act = [
         { name:'theme', pre:function(){return state()==='home';}, before:function(){themeBefore=root()?root().getAttribute('data-theme'):'';}, fire:function(){return fireEl(q('.lv-theme-toggle'));}, wait:function(){return root()&&root().getAttribute('data-theme')!==themeBefore;}, waitMs:5000 },
         { name:'settings-open', pre:function(){return state()==='home';}, fire:function(){return fireEl(q('.lv-settings-btn'));}, wait:settingsOpen, waitMs:5000 },
         { name:'set-autoplay', pre:settingsOpen, before:function(){autoBefore=chkChecked('#lptv-s-autoplay');}, fire:function(){return fireEl(q('#lptv-s-autoplay'));}, wait:function(){return chkChecked('#lptv-s-autoplay')!==autoBefore;}, waitMs:3000 },
         { name:'set-clickfs', pre:settingsOpen, before:function(){fsBefore=chkChecked('#lptv-s-clickfs');}, fire:function(){return fireEl(q('#lptv-s-clickfs'));}, wait:function(){return chkChecked('#lptv-s-clickfs')!==fsBefore;}, waitMs:3000 },
         { name:'settings-close', pre:settingsOpen, fire:function(){window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true}));return true;}, wait:function(){return !settingsOpen();}, waitMs:5000 },
         { name:'home-expand', pre:function(){return state()==='home';}, before:function(){expBefore=expandedNow();}, fire:function(){return fireEl(q('#lv-home-toggle'));}, wait:function(){return expandedNow()!==expBefore;}, waitMs:5000 },
         { name:'card', pre:function(){return state()==='home';}, fire:function(){var c=pickCard(); if(c){this._pid=c.getAttribute('data-pid'); return fireEl(c);} return false;}, wait:function(){return state()==='playing';}, waitMs:15000 },
         { name:'panel-open', pre:function(){return state()==='playing';}, fire:function(){return fireEl(q('#lv-b-ch'));}, wait:function(){return state()==='leftPanel';}, waitMs:8000 },
         { name:'panel-close', pre:function(){return state()==='leftPanel';}, fire:function(){return fireEl(q('#lv-b-ch'));}, wait:function(){return state()==='playing';}, waitMs:8000 },
         { name:'right-panel', pre:function(){return state()==='playing';}, fire:function(){return fireEl(q('#lv-b-epg'));}, wait:function(){return state()==='rightPanel';}, waitMs:8000 },
         { name:'right-close', pre:function(){return state()==='rightPanel';}, fire:function(){return fireEl(q('#lv-b-epg'));}, wait:function(){return state()==='playing';}, waitMs:8000 },
         { name:'vol-hint', pre:function(){return state()==='playing';}, fire:function(){return fireEl(q('#lv-b-vol'));}, wait:volHintShown, waitMs:3000 },
         { name:'mute', pre:function(){return state()==='playing';}, before:function(){muteBefore=muteNow();}, fire:function(){fireEl(q('#lv-b-vol')); return fireEl(q('#lv-vol-ico'));}, wait:function(){return muteNow()!==muteBefore;}, waitMs:3000 },
         { name:'home-return', pre:function(){return state()==='playing';}, fire:function(){return fireEl(q('#lv-b-home'));}, wait:function(){return state()==='home';}, waitMs:8000 },
         // n/a stub 受限探测
         { name:'fullscreen', na:true, pre:function(){return state()==='playing';}, fire:function(){window.dispatchEvent(new KeyboardEvent('keydown',{key:'F11',bubbles:true}));return true;}, wait:function(){return false;}, waitMs:1500 },
         { name:'quality', na:true, pre:function(){return state()==='playing';}, fire:function(){return fireEl(q('#lv-play-quality'));}, wait:function(){return false;}, waitMs:1000 },
         { name:'home-last', na:true, pre:function(){return state()==='home';}, fire:function(){return fireEl(q('#lv-home-last'));}, wait:function(){return false;}, waitMs:1000 },
       ];
       for (var i=0;i<act.length;i++){ ...现有执行体，rec.round=r, rec.reason 处理 n/a... }
     }
   }
   ```
3. 读 `clicksRounds` URL 参数（默认 `Math.min(rounds,10)`）：
   ```js
   var clicksRounds = parseInt((location.search.match(/[?&]clicksRounds=(\d+)/)||[])[1]||'',10);
   if (!(clicksRounds>0)) clicksRounds = Math.min(rounds,10);
   ```
   **必须在外层 IIFE 定义**（与 `rounds` 同层、在 `runClicks` 可见处）——执行逻辑在嵌套 `(async function(){})`（248 行），若定义在嵌套层，`runClicks`（外层函数）引用会 `ReferenceError: clicksRounds is not defined`（实测根因）。
4. `rec.reason` 判定扩展（执行体内）：
   ```js
   if (a.na && !done) rec.reason = 'n/a';
   else if (!fired) rec.reason = preOk ? 'no-el' : 'precondition';
   else if (!done) rec.reason = 'timeout';
   if (a.na && done) { /* 意外可达 → 仍算 ok */ }
   ```
   `rec.ok = !!done && fired` 不变；`rec.round=r`；`rec.reason` 在 n/a 时覆盖为 'n/a'。
5. suite=full 主流程：`await runClicks(); await runPlayback();` 不变（runClicks 内部已循环）。
6. **switch 段 guard**（runClicks 之后、switch 循环前）：
   ```js
   if (state() !== 'playing') {
     var c = pickCard();
     if (c) { click(c); await waitFor(function(){return state()==='playing';}, 15000); }
   }
   if (state() !== 'playing') return finish(false, 'no-playing-for-switch');
   ```

**验证**：`node driver.js smart-run --rounds 1 --clicks-rounds 1`（先临时让 driver 传 clicksRounds，见 Task 2；若顺序受限可先直接在 URL 加参数跑）。检查 `trace.clicks` 中无 `timeout`（n/a 除外）、state 流转合法（theme 后 home、card 后 playing、home-return 后 home）。

### Task 2：driver.js — 传 clicks-rounds + clicks 段 n/a/precondition 处理

**文件**：`scripts/perf/driver.js`

**改动**：
1. `runSmartRun(opts)` 读 `const clicksRounds = normRounds(opts.clicksRounds || Math.min(rounds, 10));`
   `pagePath = '...?suite=full&rounds=' + rounds + '&clicksRounds=' + clicksRounds;`
2. `main()` 解析 `args['clicks-rounds']`（parseArgs 保留连字符键），`runSmartRun({ rounds, clicksRounds: parseInt(args['clicks-rounds']||'',10), chrome: args.chrome })`。
3. clicks 段统计：
   ```js
   const clicks = trace.clicks || [];
   const okClicks = clicks.filter(c => c.ok !== false && c.reason !== 'n/a');
   const nA = clicks.filter(c => c.reason === 'n/a').length;
   const preCond = clicks.filter(c => c.reason === 'precondition').length;
   const failedClicks = clicks.length - okClicks.length - nA - preCond;
   ```
   （其余 winFrames/winLong/longPer/drop/fpsP5 沿用 okClicks；阈值不变。）
4. 显示行加 n/a/precondition 说明：
   `' (失败=' + failedClicks + '/' + clicks.length + (nA ? ' n/a=' + nA + '(stub受限)' : '') + (preCond ? ' pre=' + preCond : '') + ')'`
5. usage 行加 `[--clicks-rounds N]`。

**验证**：`node driver.js smart-run --rounds 2 --clicks-rounds 1` 输出 clicks 段含 n/a=3、无 timeout、整体判定正确。

### Task 3：stress_perf.sh — smart-run 传参 + 短轮全 PASS 校准

**文件**：`scripts/perf/stress_perf.sh`

**改动**：smart-run 调用传 `--clicks-rounds`（若设置了 `LPTV_CLICKS_ROUNDS` 或默认 `min(rounds,10)`），或在 CLI 参数透传。

**验证**：
1. `node driver.js smart-run --rounds 3 --clicks-rounds 2` → RESULT PASS，各动作无 timeout、n/a=3 如实。
2. `bash scripts/perf/stress_perf.sh --rounds 3`（smart-run 段）→ PASS。

### Task 4：长轮压力验证 + ledger 记录

**验证**：`node driver.js smart-run --rounds 20 --clicks-rounds 5`（约 2-4 分钟）全 PASS；若某动作首跑超阈值 → 校准（×1.5 裕量）后重跑。

**记录**：`.superpowers/sdd/2026-12-03-lptv-smartstress-allui/progress.md`（或沿用 2026-12-02 ledger，新增「覆盖所有功能 UI」段）：设计/计划哈希、短轮/长轮结果、n/a 清单、校准后阈值。

## 风险 / 边界

- **headless 无手势**：`fullscreen` 的 `requestFullscreen` 被拒 → `fullscreenchange` 不触发 → `n/a`（不计失败）。`fullscreen_toggle` stub 返回 `{ok:true,fullscreen:false}`（smart-perf.html 行 94），但 `_isFull` 不翻转 → 仍 n/a。如实处理即可。
- **`#lv-vol-ico` 在提示内**：`fireEl(q('#lv-b-vol'))` 先显示提示（同步 display:flex），再 `fireEl(q('#lv-vol-ico'))`。若 `#lv-vol-hint` 初始 display 非 none 影响判定——`volHintShown` 只判 `display==='flex'`（showVolHint 显式设置）。
- **home-expand 状态持久**：`view._expandedAll` 跨轮保持 → 用翻转判定（`expandedNow()!==expBefore`），首轮展开、次轮收起均 ok。
- **stub 频道仅 4 个**：card 动作用 `pickCard`（选非当前）→ 循环切 4 台足够。
- **clicks 轮末回 home**：home-return 后 `home-last`/`quality` 探测在 home 做；若 home-return 失败（timeout）→ 后续动作 precondition，如实记录，clicks 判定仍按 okClicks。
