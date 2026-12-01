# LPTV 启动/换台机制优化 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 让智慧屏与 CDE 的启动等待、换台等待都变成“单一、可解释、可退出”的状态机，不再出现启动白屏/黑屏、换台卡死或淡出后黑屏。

**Architecture:** 启动层把品牌 splash 作为唯一等待视觉，兜底不再提前露出官方页/裸黑幕；换台层降低轮询对主线程/DOM 的压力，把“无帧超时”从“强行淡出到黑屏”改为“保留切换页并明确提示”，并给用户返回键退出换台。

**Tech Stack:** 原生 JS（Electron renderer / 远程页注入）、CSS transform。

**Spec:** 用户现场反馈 + `~/.local/share/lptv/lptv.console.log`（CDE 换台 2–11.5s，主线程 tick 间隔 500–1200ms）。

## Global Constraints

- 智慧屏与 CDE 共用同一套 `/catlink/` + 容器 Electron 路径，任何改动必须两端一致生效。
- 不改变官方换台路径（点官方侧栏/pushState），只改等待、判定与视觉。
- 不引入新依赖。

## Review Focus

- 官方换台慢/无帧时，用户仍能看到明确的等待态，并能按返回键退出。
- 官方已选中同项（不换流）时不能卡住。
- 启动页在频道接口慢时不能露出央视频原页或裸黑幕。
- 快速换台（<700ms）不闪屏。
- 换台期间重复按键不重置计时器。

---

### Task 1: 启动等待视觉统一

**Files:**
- Modify: `web/splash.js`
- Modify: `web/inject.js`（bootmask 部分）

**Interfaces:**
- Consumes: `window.__LPTV_ICON_SRC`（preload 暴露的 data URI）
- Produces: 无新接口

- [ ] **Step 1: splash quick 兜底从 6s 延到 12s**

`web/splash.js` 中 `fadeNow = homeReady || el >= 6000;` 改为 `el >= 12000`，注释说明避免过早露 bootmask/官方页。

- [ ] **Step 2: bootmask 改成品牌等待视觉**

`web/inject.js` 的 `bootmask()` 用 icon + 渐变横线 + “LPTV正在路上...” 替换单一 spinner；保留 id 与 z-index，`removeBootmask()` 不变。

- [ ] **Step 3: 语法检查**

Run: `node --check web/splash.js && node --check web/inject.js`
Expected: 无输出、exit 0。

### Task 2: 换台轮询降载

**Files:**
- Modify: `web/inject.js`（切换页 CSS、`renderSwitching`）

**Interfaces:**
- Produces: 切换进度改用 `transform:scaleX()`，不改变任何外部接口。

- [ ] **Step 1: 进度条改合成层变换**

CSS `.lv-sw-fill` 去掉 `width` 过渡，改 `width:100%;transform-origin:left;transform:scaleX(.08);transition:transform .4s linear`；HTML 初始 inline style 同步。

- [ ] **Step 2: 降低轮询频率与 DOM 写入**

`renderSwitching` 轮询 180ms → 240ms；进度/百分比 DOM 最多每 450ms 更新一次；`numEl.classList.toggle` 仅在状态变化时写。

- [ ] **Step 3: 语法检查**

Run: `node --check web/inject.js`
Expected: exit 0。

### Task 3: 换台可退出 + 无帧不露黑屏

**Files:**
- Modify: `web/inject.js`（`SW_*` 常量、`renderSwitching` 看门狗、`closeOverlay`、新增 `abortSwitching`）

**Interfaces:**
- Produces: `abortSwitching()` 内部函数；`closeOverlay()` 在 switching 态调用它。

- [ ] **Step 1: 看门狗分层**

定义 `SW_SOFT_MAX_MS=18000`、`SW_HARD_MAX_MS=30000`。18s 后无帧 → 切换页提示“信号加载中”；30s 后无帧 → 提示“频道暂时无法播放 · 按返回键换台”，仍保留切换页；有帧则 `forceReady` 收尾。单轮 12s 重试只在“无帧且无重试过”时点一次官方按钮。

- [ ] **Step 2: 返回键退出**

`closeOverlay()` 首部增加 switching 分支调用 `abortSwitching()`：清定时器、恢复 `currentPid/lastPid` 到切台前、旧流有帧则回播放态，否则回首页。

- [ ] **Step 3: 回归测试**

Run: `bash scripts/test_all.sh`
Expected: 所有既有用例 PASS（尤其 smart-stress、stalled-test）。
