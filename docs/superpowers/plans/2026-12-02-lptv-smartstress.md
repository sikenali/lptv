# 智慧屏压力测试扩展 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把智慧屏压力测试从「只测换台」扩展为覆盖启动、主界面点击、换台、播放质量(UI管线流畅性)、整体流畅性，量化各操作卡顿并纳入一键压力测试。

**Architecture:** 扩展 `smart-perf.html` 增加阶段序列(boot→clicks→playback→switch)，经 `?suite=full` 开启(默认 suite=switch 保持现有换台行为不回归)；`driver.js` 新增 `smart-run` 子命令驱动页面并汇总各阶段按阈值 PASS/FAIL；`stress_perf.sh` 用 smart-run 替换 smart-switch。

**Tech Stack:** Node + chrome-remote-interface + headless chrome；页面为纯 HTML/JS(真实 web/inject.js + stub 媒体)。

**Spec:** docs/superpowers/specs/2026-12-02-lptv-smartstress-design.md

## Global Constraints

- 不改产品代码；不给产品引入依赖。全部改动在 gitignored 的 `scripts/perf/`(本地专用，不推送)。
- 智慧屏本机= `smart-perf.html`(真实 `web/inject.js` + stub 媒体)；无 xpra/容器跑不了真机模式。
- 阈值沿用现有：换台 p95<8000ms/max<10000ms、长任务均值≤4/轮、掉帧<5%、fpsP5≥20；新操作阈值首跑校准(×1.5 裕量)。
- 页面侧用 `performance.now()` 记窗口(与 `__perf` 时间戳一致)；驱动侧真实墙钟仅用于启动/连接。
- 不破坏现有 `smart-switch` 行为与指标(默认 suite=switch 走原换台路径)。

## Review Focus

- **boot 未就绪即点**：页面在 `lptv-root` 未渲染时不应开始 clicks(需先 waitFor root+可交互)；否则点击 no-op 误判。由 Task 1 的 boot 等待步骤钉住。
- **点击后无状态变更**：某元素点击后状态机不迁移(如已选中同名项)→ 该点击应计失败而非假 PASS；由 Task 1 clicks 的 ok 判定钉住。
- **播放期与换台区分**：播放质量=进入 playing 后帧间隔稳定，不得与换台时延混淆；由 Task 1 playback 窗口独立记录钉住。
- **suite=switch 不回归**：不带 suite(或 suite=switch)时页面只跑换台、trace 结构不含新阶段；由 Task 1 的 smart-switch 复核钉住。
- **慢换台分类**：smart-run 的换台段应沿用现有 slow-switch 自动诊断(>8s 抓流时间线)；由 Task 2 复用现有 classifySlowSwitch 钉住。

---

### Task 1: `smart-perf.html` 增加 boot / clicks / playback 阶段(suite=full)

**Files:**
- Modify: `scripts/perf/smart-perf.html`

**Interfaces:**
- Consumes: 现有 `trace.switches`(换台,不动)、`window.__perf`(longtask+rAF)。
- Produces: `trace.boot = {ms}`；`trace.clicks = [{el, ok, wait, long, drop, stateAfter}]`；`trace.playback = {frames:[{t,d}], long:[{t,d}], wait}`；`trace.suite='full'|'switch'`。经 `?suite=full` 开启新阶段，默认(或 `?suite=switch`)仅换台。

- [ ] **Step 1: 加 `suite` 解析与 boot 计时**

页面顶部 `t0` 已存在。解析 `suite = /[?&]suite=(full|switch)/`，默认 `switch`。boot 阶段：在现有「等待 root + `.lv-card[data-pid]`」之后记录 `trace.boot = { ms: Math.round(performance.now() - t0) }`(用 performance.now 而非 Date.now 保持与 __perf 一致)。

- [ ] **Step 2: 加 clicks 阶段(仅 suite=full)**

在 switch 循环之前插入。固定元素序列(每轮取一个)：频道卡 `.lv-card[data-pid]`(点后等 `data-state` switching→playing)、面板开/关 `#lv-b-ch`(等 leftPanel / 等离开 leftPanel)、主题切换 `.lv-theme-toggle`(等 `data-theme` 属性变更或 class 变更，实现者确定具体判定)。每轮：记录 `tClick=performance.now()`，click(el)，`waitFor` 期望状态(超时 15s)，`tDone`，算 `wait/long/drop`(复用现有窗口统计)，`ok = 状态符合`；若 el 不存在或点击后 3s 无任何状态/class 变更→`ok=false`。记录 `{el, ok, wait, long, drop, stateAfter}`。点击数 = `min(rounds, 元素数×2)`(避免过长)。失败不提前结束整页(继续后续阶段)，仅该轮 ok=false。

- [ ] **Step 3: 加 playback 阶段(仅 suite=full)**

在 clicks 之后：确保处于 playing(若不在,先点一个卡切换到 playing)。清空 `__perf.frames`，等 playing 稳定后记录窗口 `tPlayStart=performance.now()`，持续约 3s(或到 `performance.now()-tPlayStart>3000`)，期间 rAF 继续在 `__perf.frames` 记帧间隔；结束时 `trace.playback = { frames: __perf.frames 在该窗口的切片, long: __perf.long 在该窗口的切片, wait: 窗口ms }`。不触发换台，纯测播放期帧率稳定。

- [ ] **Step 4: suite=switch 回归复核**

Run: `node scripts/perf/driver.js smart-switch --rounds 3`
Expected: 输出 `smart-switch` 汇总含换台耗时/长任务/掉帧，退出码 0/1；`trace.suite==='switch'` 且 `trace.clicks/playback` 不存在(页面按 suite 开关)——与现有行为一致。

- [ ] **Step 5: suite=full 冒烟(直接 CDP 检查)**

Run(内联脚本,因 smart-run 是 Task 2 才有):
```bash
cd /home/jingle/opc/lptv && node -e "
const {spawn}=require('child_process');const d=require('./scripts/perf/driver.js');
(async()=>{const port=await d.getFreePort();const ch=spawn('google-chrome',['--headless=new','--no-sandbox','--disable-gpu','--user-data-dir=/tmp/lptv-smoke-'+port,'--remote-debugging-port='+port,'file://'+process.cwd()+'/scripts/perf/smart-perf.html?suite=full&rounds=2'],{stdio:'ignore',detached:true});
const cl=await d.connectPage(port,30000);const done=await d.waitForEval(cl,'!!(document.body&&document.body.dataset&&document.body.dataset.pass)',120000,500);
const t=JSON.parse(await d.evalJS(cl,'document.body.dataset.test')||'{}');
console.log('suite='+t.suite+' boot.ms='+(t.boot&&t.boot.ms)+' clicks='+(t.clicks&&t.clicks.length)+' playbackFrames='+(t.playback&&t.playback.frames&&t.playback.frames.length)+' pass='+document&&document.body.dataset.pass);
try{process.kill(-ch.pid,'SIGKILL');}catch(e){};process.exit(done?0:1);})().catch(e=>{console.error(e.message);process.exit(1);});"
```
Expected: `suite=full`, `boot.ms>0`, `clicks>0`, `playbackFrames>0`，退出码 0。

- [ ] **Step 6: Commit(空操作)**

```bash
git add scripts/perf/smart-perf.html
git commit -m "test(perf): 智慧屏增加启动/主界面点击/播放质量阶段"
```
(scripts/perf gitignored → 空操作,与既有任务一致)

---

### Task 2: `driver.js` 新增 `smart-run` 子命令(驱动 suite=full + 汇总 + 阈值)

**Files:**
- Modify: `scripts/perf/driver.js`

**Interfaces:**
- Consumes: Task 1 的 `trace.boot/clicks/playback/switches`；现有 `stats/p50/p95/max`、`switchStats`、`classifySlowSwitch/printStreamTimeline`、`connectPage/evalJS/waitForEval/getFreePort/normRounds`。
- Produces: `runSmartRun(opts) -> {pass, lines}`；`parseArgs` 支持 `smart-run`；`module.exports` 导出 `runSmartRun`。

- [ ] **Step 1: 实现 `runSmartRun(opts)`**

spawn headless chrome(`smart-perf.html?suite=full&rounds=N`，`--user-data-dir` 唯一、detached)→ `connectPage(30000)` → `waitForEval(!!dataset.pass, 200000, 500)` → 读 `trace`。汇总：
  - `boot`：`stats([boot.ms])` 单点，打印 `boot ms`。
  - `clicks`：`stats(okClicks.map(wait))` + 窗口 long/drop/fpsP5(用 `__perf` 全窗口或 clicks 窗口汇总)——打印 p50/p95/max + long 均值/轮 + drop + fpsP5；`failed = clicks.length - okClicks.length`。
  - `playback`：`stats(frames.map(d))` → p50/p95 + drop 占比 + fpsP5 + long 计数。
  - `switch`：复用 `switchStats({switches, long, frames}, t)`。
  - 阈值判定(env `LPTV_*` 可覆盖)：boot `p95<8000/max<12000`；clicks `p95<8000/max<10000/long≤4/轮/drop<5%/fpsP5≥20`；playback `fpsP5≥20/drop<5%/long≤4/轮`；switch 沿用现有。整体 pass = 各阶段 pass 且 clicks/switch 失败=0。
- 清理子进程(与 runSmartSwitch 相同的 cleanup)，退出码 0/1。

- [ ] **Step 2: 注册 CLI + 导出**

`main()` 加 `else if (mode === 'smart-run') out = await runSmartRun({rounds, chrome: args.chrome})`；`module.exports` 加 `runSmartRun`。

- [ ] **Step 3: 验证(短轮次)**

Run: `node scripts/perf/driver.js smart-run --rounds 3`
Expected: 输出含 `smart-run` 汇总(boot/clicks/playback/switch 各段指标)，退出码 0/1；无 JS 异常、无残留 chrome。

- [ ] **Step 4: 慢换台诊断保留**

确认 smart-run 的换台段对 >8s 轮沿用 `classifySlowSwitch`(打印 `>>> 慢换台 ... 网络流停滞/解码停滞`)。

- [ ] **Step 5: Commit(空操作)**

```bash
git add scripts/perf/driver.js
git commit -m "test(perf): driver 新增 smart-run 全阶段压力测试"
```

---

### Task 3: `stress_perf.sh` 用 smart-run 替换 smart-switch

**Files:**
- Modify: `scripts/perf/stress_perf.sh`

**Interfaces:**
- Consumes: Task 2 的 `smart-run`。
- Produces: `bash scripts/perf/stress_perf.sh [--build] [--rounds N]` 一键跑 启动/换台/smart-run。

- [ ] **Step 1: 替换**

把 `run "smart-switch ..." node "$HERE/driver.js" smart-switch ...` 改为 `run "smart-screen ..." node "$HERE/driver.js" smart-run ...`；`--help` 文本同步(智慧屏 全阶段)。

- [ ] **Step 2: 验证**

Run: `bash scripts/perf/stress_perf.sh --rounds 2`
Expected: 三模式(启动/换台/智慧屏全阶段)全跑，`RESULT PASS=<n> FAIL=<m>`，退出码 0/1；无残留进程。

- [ ] **Step 3: Commit(空操作)**

```bash
git add scripts/perf/stress_perf.sh
git commit -m "test(perf): 一键压力测试纳入智慧屏全阶段"
```

---

### Task 4: 阈值首跑校准 + 端到端验证

**Files:**
- Modify: `scripts/perf/driver.js`(仅当实测显著偏离默认阈值时调 smart-run 阈值)
- Modify: `docs/superpowers/specs/2026-12-02-lptv-smartstress-design.md`(更新实测阈值)

**Interfaces:**
- Consumes: Task 1-3 产物。

- [ ] **Step 1: 全量跑**

Run: `bash scripts/perf/stress_perf.sh --rounds 15`
Expected: 三模式汇总，含 boot/clicks/playback/switch 各段 p50/p95/max + long + drop + fpsP5；`RESULT` 行。

- [ ] **Step 2: 校准**

把实测 boot/clicks/playback 的 p95、max、long 均值、drop、fpsP5 与默认阈值对比；若过紧/过松，按「p95<实测p95×1.5、max<实测max×1.5、长任务均值≤4/轮、掉帧<5%、fpsP5≥20」校准 driver 阈值，并在设计文档更新实测阈值。

- [ ] **Step 3: 复核 + 提交**

```bash
bash scripts/perf/stress_perf.sh --rounds 5   # 复核可跑,RESULT 全 PASS 或如实记录
git add docs/superpowers/specs/2026-12-02-lptv-smartstress-design.md
git commit -m "test(perf): 校准智慧屏全阶段阈值"
```
(design doc 跟踪提交;scripts gitignored 空操作)

---
