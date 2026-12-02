# LPTV 流畅度压力测试 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 本机构建 AppImage+LPK，并写本地 QA 脚本用 CDP 量化真 AppImage（CDE）与智慧屏模拟页的启动/换台卡顿（长任务、掉帧、耗时分布），按阈值给出 PASS/FAIL。

**Architecture:** 一个 Node 驱动（`scripts/perf/driver.js`）通过 chrome-remote-interface（CDP）连真 AppImage（`--remote-debugging-port`）测 CDE 模式启动×N、换台×N；连 headless Chrome 实时加载 `scripts/perf/smart-perf.html`（真实 `inject.js` + stub 媒体）测智慧屏换台×N。全程实时（不用 `--virtual-time-budget`）。bash 入口 `stress_perf.sh` 编排构建与三种测法并汇总。全部位于已 gitignore 的 `scripts/perf/`，本地专用，不改产品代码。

**Tech Stack:** Node ≥18、chrome-remote-interface（纯 JS）、bash、google-chrome headless、electron-builder（AppImage）、lzc-cli/go/pnpm（LPK）。

**Spec:** `docs/superpowers/specs/2026-12-02-lptv-perf-stress-design.md`

## Global Constraints

- 不修改产品代码（`electron/`、`web/inject.js`、`electron/package.json` 不动）；不给产品引入依赖。
- 测试依赖只装在 `scripts/perf/`，`scripts/` 已在 .gitignore，**不 git add scripts/**。
- 全程实时测量，**禁止** `--virtual-time-budget`（会加速时间、失真）。
- AppImage 启动参数：`--no-sandbox --remote-debugging-port=<port>`；环境 `APPIMAGE_EXTRACT_AND_RUN=1`。
- 阈值默认值（可从 `--threshold`/env 覆盖）：启动 p95<8s、max<12s；换台 p95<5s、max<10s；长任务 >200ms 计数==0；掉帧占比<5%、min fps≥24。
- Node ≥18（run.sh 同款要求）；无 DISPLAY 或找不到 AppImage 时清晰报错退出，不挂死。

## Review Focus

1. 无 DISPLAY / AppImage 不存在 / AppImage 崩溃（CDP 拿不到 page target）→ 驱动应报错退出而非挂死（超时 + 诊断）。
2. 端口被占 → 自动换空闲端口或清晰报错。
3. 无网络到 YSP → 换台到不了 playing：驱动按每次超时记录并汇总，不整体挂死；PASS/FAIL 反映超时次数。
4. 切换的频道 pid 拿不到（channels 为空）→ 明确报错，不空转。
5. 每次测后清理：杀 AppImage/Chrome 子进程，不留僵尸占单实例锁。

---

### Task 1: 脚手架 `scripts/perf/` + 安装 chrome-remote-interface

**Files:**
- Create: `scripts/perf/package.json`

**Interfaces:**
- Produces: `scripts/perf/node_modules/chrome-remote-interface`（后续任务 `require('chrome-remote-interface')`）。

- [ ] **Step 1: 创建 `scripts/perf/package.json`**

```json
{
  "name": "lptv-perf",
  "private": true,
  "version": "0.1.0",
  "dependencies": { "chrome-remote-interface": "^0.32.0" }
}
```

- [ ] **Step 2: 安装依赖**

Run: `cd scripts/perf && npm install`
Expected: 生成 `node_modules/`，无报错。

- [ ] **Step 3: 验证可引入**

Run: `cd scripts/perf && node -e "console.log(typeof require('chrome-remote-interface'))"`
Expected: 打印 `function`（CDP 导出为函数）。

- [ ] **Step 4: Commit（不 add scripts/，仅确认忽略）**

Run: `git status --short scripts/`
Expected: `scripts/` 不出现（已被 .gitignore 忽略），无提交脚本内容。

---

### Task 2: `scripts/perf/smart-perf.html` — 智慧屏实时性能页

**Files:**
- Create: `scripts/perf/smart-perf.html`

**Interfaces:**
- Consumes: `../../web/inject.js`（真实前端注入层，路径相对本页）。
- Produces: 页面运行完在 `document.body.dataset.pass='1'|'0'`、`dataset.test=JSON.stringify(trace)`。trace 形如 `{switches:[{i,pid,wait,long,drop}], maxWait, rounds}`。供 Task 5 轮询读取。

- [ ] **Step 1: 创建页面，复用 smart-stress 的 stub 骨架**

从 `web/test/smart-stress.html` 复制 stub 骨架（`__LPTV_CHANNELS`、stub video readyState/videoWidth/paused、官方频道面板 `.tv-main-con-r-list-left > div[data-pid]`、`window.__lptv` 的 `currentPid/video/epg.cache`），脚本 src 改为 `../../web/inject.js`。支持 `?rounds=N`。

- [ ] **Step 2: 加入实时性能采集（真实时间，无虚拟时钟）**

在页面注入（`inject.js` 加载后、循环前）：

```js
window.__perf = { long: [], frames: [], last: 0, switches: [] };
new PerformanceObserver(function (es) {
  es.getEntries().forEach(function (e) { window.__perf.long.push({ t: Math.round(e.startTime), d: Math.round(e.duration) }); });
}).observe({ entryTypes: ['longtask'] });
(function tick(ts) {
  if (window.__perf.last) window.__perf.frames.push(Math.round(ts - window.__perf.last));
  window.__perf.last = ts; requestAnimationFrame(tick);
})(performance.now());
```

循环 N 次：点击频道面板项（真实用户路径）→ 记 `tClick=performance.now()` → 轮询 `state()==='playing' && currentPid===pid`（stub 媒体即触发，真实墙钟）→ 记 `tPlay`。每次 push `{i,pid,wait:Math.round(tPlay-tClick)}`；窗口内 `long` 过滤 `t in [tClick,tPlay]` 计 `long`；窗口内 `frames` 间隔 `>66` 计 `drop`。全部 `dataset.pass/dataset.test` 落盘。

- [ ] **Step 3: 验证页面可跑完（用 CDP 起无头 chrome 轮询 dataset）**

Run（临时内联 node，用 Task 1 的 chrome-remote-interface）：

```bash
cd scripts/perf
google-chrome --headless=new --no-sandbox --remote-debugging-port=9341 \
  "file://$PWD/smart-perf.html?rounds=3" & sleep 2
node -e "
const CDP=require('chrome-remote-interface');
(async()=>{const c=await CDP({port:9341});await c.Runtime.enable();
 for(let i=0;i<30;i++){const r=await c.Runtime.evaluate({expression:\"document.body.dataset.pass||''\",returnByValue:true});
  if(r.result.value){console.log('pass=',r.result.value);process.exit(r.result.value==='1'?0:1);}
  await new Promise(x=>setTimeout(x,500));}
 console.log('timeout');process.exit(1);})()"
```

Expected: `pass= 1`，且读 `dataset.test` 含 `switches` 数组（3 项，各有 `wait`）。随后 `pkill -f "smart-perf.html"`。

- [ ] **Step 4: Commit**

```bash
git add scripts/perf/smart-perf.html
git commit -m "test(perf): 智慧屏实时性能页 (长任务/掉帧/换台耗时)"
```

---

### Task 3: `scripts/perf/driver.js` 核心 — CDP 助手 + 统计 + 阈值

**Files:**
- Create: `scripts/perf/driver.js`

**Interfaces:**
- Produces（供 Task 4/5/6 使用）：
  - `launchApp(appPath, port) -> child`：spawn AppImage（env `APPIMAGE_EXTRACT_AND_RUN=1`，args `--no-sandbox --remote-debugging-port=<port>`），返回子进程。
  - `connectPage(port, timeoutMs=20000) -> client`：轮询 `CDP.List({port})` 直到出现 `type==='page'`，`CDP({port,target})` 连接，`Runtime.enable`、`Page.enable`，返回 client。
  - `evalJS(client, expr) -> value`：`Runtime.evaluate({expression:expr,returnByValue:true})` 取 `.result.value`。
  - `waitForEval(client, expr, timeoutMs, intervalMs=300) -> bool`：轮询 `evalJS` 直到真值或超时。
  - `injectPerfProbes(client)`：注入 `window.__perf`（longtask + rAF，同 Task 2）。
  - `readPerf(client) -> {long,frames,switches}`：读 `window.__perf`。
  - `p50/p95/max(arr) -> number`、`stats(arr) -> {p50,p95,max,mean}`（纯函数，可单测）。
  - `switchStats(perf, thresholds) -> {pass, reportLines[]}`：按阈值判定长任务/掉帧/耗时。
  - `THRESHOLDS`：默认阈值对象（见 Global Constraints）。
  - `summary(mode, stats, thresholds) -> {pass, lines}`：打印汇总，`pass` 决定退出码。

- [ ] **Step 1: 先写统计纯函数的最小断言（内联 node，无需 CDP）**

Run:

```bash
cd scripts/perf && node -e "
const d=require('./driver.js');
const a=[1,2,3,4,5,6,7,8,9,10];
console.log('p50',d.p50(a),'p95',d.p95(a),'max',d.max(a));
if(d.p50(a)!==5.5||d.p95(a)!==9.55||d.max(a)!==10)process.exit(1);"
```

Expected: 打印 `p50 5.5 p95 9.55 max 10`，退出码 0。

- [ ] **Step 2: 实现上述函数**（`launchApp/connectPage/evalJS/waitForEval/injectPerfProbes/readPerf/p50/p95/max/stats/switchStats/THRESHOLDS/summary`），统计用排序后插值：`p = arr[(n-1)*q]` 线性插值（p50/p95），`max=Math.max`。CDP 调用一律 `await` 且包 try/catch，失败返回 null/抛可读错误。

- [ ] **Step 3: 验证统计断言通过**（重跑 Step 1 命令，Expected 同）。

- [ ] **Step 4: Commit**

```bash
git add scripts/perf/driver.js
git commit -m "test(perf): driver 核心 CDP 助手/统计/阈值"
```

---

### Task 4: driver 真 AppImage 测法（启动 ×N + 换台 ×N，CDE 模式）

**Files:**
- Modify: `scripts/perf/driver.js`

**Interfaces:**
- Consumes: Task 3 全部助手。
- Produces: CLI 子命令 `appimage-startup`、`appimage-switch`（Task 6 编排调用）。

- [ ] **Step 1: 实现 `appimage-startup --app <path> --rounds N [--port P]`**

对每轮：`t0=Date.now()` → `launchApp` → `connectPage`（20s 超时，失败记该轮 fail）→ `evalJS("!!window.__lptv")` 就绪 → `t1=Date.now()` 记 `{i,ms:t1-t0}` → 杀子进程（`child.kill` + `pkill -x lptv` 兜底）→ sleep 1s。汇总 `stats(ms)` 按阈值判 PASS/FAIL，打印 `startup p50/p95/max + slow>8s 计数`。

- [ ] **Step 2: 实现 `appimage-switch --app <path> --rounds N [--port P]`**

启动一次 AppImage → `connectPage` → `waitForEval("!!(window.__lptv && window.__lptv.channels && window.__lptv.channels.length)")`（拿频道 pid 表）→ `injectPerfProbes` → 等待初始进入播放态 `waitForEval("document.getElementById('lptv-root').getAttribute('data-state')==='playing'", 30s)`。循环 N 次（**注意：真机无 `state()`/`q()` 测试助手，一律用原生选择器**）：

```js
// 打开频道面板 → 等 leftPanel → 点频道项 → 等 playing
document.querySelector('#lv-b-ch').click();
waitForEval("document.getElementById('lptv-root').getAttribute('data-state')==='leftPanel'", 5s);
document.querySelector('.lv-left-item[data-pid="'+pid+'"]').click();
// 主条件=currentPid 切到目标；视频态为 best-effort（同源 iframe 可读、跨域不可读则跳过）
waitForEval("window.__lptv.currentPid===pid && (function(){var v=window.__lptv.video; return !v||(v.readyState>=2&&v.videoWidth>0&&!v.paused);})()", 15s);
```

每轮 push `{i,pid,wait,long,drop}`（按 `[tClick,tPlay]` 过滤 `__perf.long/frames`）。结束后 `readPerf` 汇总：`stats(wait)`、长任务 `>200ms` 计数、掉帧占比、min fps。按阈值 PASS/FAIL。

- [ ] **Step 3: 验证（真机短轮次）**

Run: `node scripts/perf/driver.js appimage-startup --app "$(ls -t electron/dist/LPTV-linux-*.AppImage|head -1)" --rounds 2`
Expected: 输出 `startup` 汇总含 `p50/p95/max`，退出码 0 或 1（按阈值）。

Run: `node scripts/perf/driver.js appimage-switch --app "<同上>" --rounds 3`
Expected: 输出 `switch` 汇总含 `wait p50/p95/max + long>200ms 计数 + drop 占比 + minFps`，退出码 0/1。若 YSP 不可达，每轮 wait 超时计 fail 但不挂死（Review Focus 3）。

- [ ] **Step 4: Commit**

```bash
git add scripts/perf/driver.js
git commit -m "test(perf): 真 AppImage CDE 启动/换台压力测法"
```

---

### Task 5: driver 智慧屏测法（headless chrome + smart-perf.html，换台 ×N）

**Files:**
- Modify: `scripts/perf/driver.js`

**Interfaces:**
- Consumes: Task 2 页面、Task 3 助手。
- Produces: CLI 子命令 `smart-switch --rounds N [--chrome <path>]`（Task 6 编排调用）。

- [ ] **Step 1: 实现 `smart-switch --rounds N [--chrome C]`**

spawn `google-chrome --headless=new --no-sandbox --remote-debugging-port=<port> "file://<repo>/scripts/perf/smart-perf.html?rounds=N"`（**不加** `--virtual-time-budget`）→ `connectPage` → `waitForEval("!!document.body.dataset.pass", 120s)` → `evalJS("JSON.parse(document.body.dataset.test)")` → 汇总 `switches` 的 `wait` 统计 + `long`/`drop` 汇总，按阈值 PASS/FAIL。清理子进程。

- [ ] **Step 2: 验证（短轮次）**

Run: `node scripts/perf/driver.js smart-switch --rounds 3`
Expected: 输出 `smart switch` 汇总含 `wait p50/p95/max + long>200ms 计数 + drop 占比 + minFps`，退出码 0/1。

- [ ] **Step 3: Commit**

```bash
git add scripts/perf/driver.js
git commit -m "test(perf): 智慧屏模拟页换台压力测法"
```

---

### Task 6: `scripts/perf/stress_perf.sh` — 编排入口 + 汇总

**Files:**
- Create: `scripts/perf/stress_perf.sh`

**Interfaces:**
- Consumes: Task 4 的 `appimage-startup`/`appimage-switch`、Task 5 的 `smart-switch`、Task 7 构建。
- Produces: `bash scripts/perf/stress_perf.sh [--build] [--rounds N] [--app <path>]` 一键跑完并汇总，退出码 = 全部通过 ? 0 : 1。

- [ ] **Step 1: 实现入口**

`--build` 调 Task 7 构建；`--app` 默认取最新 `electron/dist/LPTV-linux-*.AppImage`；无 AppImage 且未 `--build` → 报错提示先构建。依次跑 `appimage-startup`、`appimage-switch`、`smart-switch`（rounds 可覆盖），把各模式结果汇总为 `RESULT PASS=<n> FAIL=<m>`，`[ $FAIL -eq 0 ]` 退出码。

- [ ] **Step 2: 验证帮助/前置**

Run: `bash scripts/perf/stress_perf.sh --help`
Expected: 打印用法，退出 0。

Run: `cd /tmp && bash /home/jingle/opc/lptv/scripts/perf/stress_perf.sh`（无 AppImage 场景，用 env 覆盖 app 路径）
Expected: 无 AppImage 时给出「先构建/指定 --app」的清晰错误，非零退出（不挂死）。

- [ ] **Step 3: Commit**

```bash
git add scripts/perf/stress_perf.sh
git commit -m "test(perf): 一键流畅度压力测试入口"
```

---

### Task 7: 构建 AppImage + LPK（本机）

**Files:**
- 产物：`electron/dist/LPTV-linux-*.AppImage`、`lpk/rchrome/cloud.lazycat.catlink.lptv-*.lpk`

**Interfaces:**
- Consumes: `scripts/perf/stress_perf.sh --build` 触发。
- Produces: 供 Task 4 使用的 AppImage 路径。

- [ ] **Step 1: 构建 AppImage**

Run: `cd electron && npm install --silent && npm run dist`
Expected: `electron/dist/LPTV-linux-*.AppImage` 生成（时间戳为当前）。

- [ ] **Step 2: 构建 LPK（需先有 AppImage）**

Run: `cd lpk/rchrome && CHROME_APPIMAGE="<绝对路径 AppImage>" lzc-cli project build -f lzc-build.yml`
Expected: `lpk/rchrome/cloud.lazycat.catlink.lptv-*.lpk` 生成（时间戳为当前）。

- [ ] **Step 3: 验证产物**

Run: `ls -lt electron/dist/LPTV-linux-*.AppImage lpk/rchrome/cloud.lazycat.catlink.lptv-*.lpk | head`
Expected: 两个产物都在、大小为非零、时间戳为本次构建。

---

### Task 8: 全量运行 + 阈值校准

**Files:**
- Modify: `scripts/perf/driver.js`（仅当实测显著偏离默认阈值时调 `THRESHOLDS`）

**Interfaces:**
- Consumes: 全部任务产物。

- [ ] **Step 1: 跑全量**

Run: `bash scripts/perf/stress_perf.sh --rounds 50`
Expected: 输出三模式汇总（启动/换台/智慧屏），各含 p50/p95/max + 长任务 + 掉帧；`RESULT` 行。

- [ ] **Step 2: 校准阈值**

把实测的启动/换台 p95、max、长任务 >200ms 计数、掉帧占比、min fps 与默认阈值对比；若实测分布使默认阈值明显过紧/过松，按「p95 < 实测p95×1.5、max < 实测max×1.5、长任务>200ms==0、掉帧<5%、minFps≥24」校准 `THRESHOLDS`，并在设计文档更新实际阈值。

- [ ] **Step 3: 复核 + 提交**

```bash
bash scripts/perf/stress_perf.sh --rounds 5   # 复核可跑
git add scripts/perf/driver.js docs/superpowers/specs/2026-12-02-lptv-perf-stress-design.md
git commit -m "test(perf): 校准流畅度阈值"
```
