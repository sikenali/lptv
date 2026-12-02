# LPTV 手机侧横屏锁 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让懒猫微服手机客户端（非 APK）在播放时尽量自动锁横屏，且不影响智慧屏/CDE/APK。

**Architecture:** 横屏锁必须跑在手机侧文档 `web/catlink-wrap.html`（远端 Electron 的 `screen` 是虚拟屏）。启动时先尝试 `screen.orientation.lock('landscape')`；首次用户触摸（含远端 iframe 内）先 `requestFullscreen()` 再锁。失败保留现有竖屏提示。

**Tech Stack:** 原生 JS（页面内联脚本）+ Node `vm` 无头单测。

**Spec:** `docs/superpowers/specs/2026-11-26-lptv-lazycat-mobile-design.md`

## Global Constraints

- 只对移动 UA 生效：`/Android|iOS|iPhone|iPad|iPod|Mobile/` 且不含 `LazyCatTvOsClient|Lazycat_ContentView`。
- 智慧屏/CDE 的全屏策略与行为不得变化。
- 锁失败不得报错/阻塞启动；远端 `inject.js` 的竖屏提示继续兜底。
- 手势监听必须覆盖远端 iframe 文档（用户触摸发生在 iframe 内，不冒泡到外层）。

## Review Focus

- 手机 UA 同时带智慧屏标记 → 仍按智慧屏处理（不锁横屏）。
- iframe 内首次触摸 → 外层 document 收不到 pointerdown，需绑定到 iframe 文档。
- 全屏请求在 reveal 前触发 → 可能重置刚建立的 xpra 会话；手势锁必须等 `revealed`。
- 桌面 UA 不应新增任何 fullscreen/lock 调用。

---

### Task 1: 手机侧横屏锁

**Files:**
- Modify: `web/catlink-wrap.html`（内联脚本，`bindIframeGesture` 附近）
- Modify: `web/test/catlink-wrap.test.js`（mock `screen`/`window`，更新移动端用例）

**Interfaces:**
- Produces: `isMobileWrapUA()`, `lockLandscape()`, `mobileLandscapeGesture()`, `initMobileLandscape()`（均在包装页 IIFE 内，不对外暴露）。

- [ ] **Step 1: 更新测试为期望失败**

在 `runWrapper` 的 mock 中加入 `screen.orientation.lock()` 记录与 `window`；移动端用例改为期望 `requestFullscreen` + `lock('landscape')`，CDE/智慧屏用例保持原期望。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test web/test/catlink-wrap.test.js`
Expected: 移动端用例失败（无 lock/fullscreen）。

- [ ] **Step 3: 实现横屏锁**

在 `web/catlink-wrap.html` IIFE 内新增上述 4 个函数；`initMobileLandscape()` 在启动时调用一次；`bindIframeGesture()` 额外把 `mobileLandscapeGesture` 绑到 iframe 文档；手势在 `revealed` 前不动作。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test web/test/catlink-wrap.test.js`
Expected: 全部 PASS，且 CDE/智慧屏断言不变。

- [ ] **Step 5: 回归**

Run: `bash scripts/test_all.sh`
Expected: PASS=16 FAIL=0（移动端全流程、智慧屏/CDE 均不变）。

- [ ] **Step 6: Commit**

```bash
git add web/catlink-wrap.html web/test/catlink-wrap.test.js
git commit -m "fix(lptv): 手机侧包装页锁横屏"
```
