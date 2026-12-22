'use strict';

// catlink-wrap.html 回归：
// - 智慧屏/移动端全屏策略；
// - CDE/桌面保持普通窗口；
// - 恢复 LPTV LOADING 遮罩遮挡 xpra 连接/空白界面，首帧后淡出；不恢复重连层；
// - 统一光圈指针（播放态空闲隐藏，事件唤醒）；
// - xpra 客户端参数裁剪。
// 用 vm + 最小 DOM stub 执行页面内联脚本，避免依赖 xpra 服务端。

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'catlink-wrap.html'), 'utf8');
const SRC = HTML.match(/<script>([\s\S]*)<\/script>/)[1];

function runWrapper(ua) {
  const calls = [];
  const locks = [];
  const handlers = {};
  const f = {
    addEventListener() {},
    contentDocument: null,
    contentWindow: null,
    src: '',
  };
  const doc = {
    getElementById(id) {
      if (id === 'lptv-xpra') return f;
      return null;
    },
    addEventListener(type, fn) {
      (handlers[type] = handlers[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      handlers[type] = (handlers[type] || []).filter((x) => x !== fn);
    },
    documentElement: {
      requestFullscreen() { calls.push('requestFullscreen'); return Promise.resolve(); },
      webkitRequestFullscreen() { calls.push('webkitRequestFullscreen'); return Promise.resolve(); },
    },
    fullscreenElement: null,
  };
  const ctx = {
    document: doc,
    navigator: { userAgent: ua },
    screen: { orientation: { lock(o) { locks.push(o); return Promise.resolve(); } } },
    window: { addEventListener() {}, removeEventListener() {} },
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    console: { log() {} },
    Date,
    Promise,
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx, { filename: 'catlink-wrap.html' });
  // 模拟用户在页面内首次点击：全屏手势兜底。
  (handlers.pointerdown || []).forEach((fn) => fn({ type: 'pointerdown' }));
  return { calls, locks };
}

test('CDE/桌面 UA 不自动全屏（保持普通客户端窗口）', () => {
  const { calls, locks } = runWrapper(
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36'
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(locks, []);
});

test('LazyCatClientDesktop UA 不自动全屏', () => {
  const { calls, locks } = runWrapper(
    'Mozilla/5.0 LazyCatClientDesktop/1.0 AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36'
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(locks, []);
});

test('智慧屏 LazyCatTvOsClient UA 首次手势进入全屏', () => {
  const { calls, locks } = runWrapper('Mozilla/5.0 LazyCatTvOsClient/1.0 AppleWebKit/537.36');
  assert.deepEqual(calls, ['requestFullscreen']);
  assert.deepEqual(locks, [], '智慧屏不锁手机方向');
});

test('智慧屏 Lazycat_ContentView UA 首次手势进入全屏', () => {
  const { calls, locks } = runWrapper('Mozilla/5.0 Lazycat_ContentView/1.0 AppleWebKit/537.36');
  assert.deepEqual(calls, ['requestFullscreen']);
  assert.deepEqual(locks, []);
});

test('移动端 Android UA 启动先锁横屏，首次手势进全屏', () => {
  const { calls, locks } = runWrapper(
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36'
  );
  assert.deepEqual(calls, ['requestFullscreen']);
  assert.ok(locks.length >= 1, '启动时应尝试锁横屏');
  assert.ok(locks.every((x) => x === 'landscape'), '只锁 landscape');
});

test('移动端 iOS UA 也锁横屏', () => {
  const { locks } = runWrapper(
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148'
  );
  assert.ok(locks.length >= 1);
  assert.ok(locks.every((x) => x === 'landscape'));
});

test('xpra 客户端参数裁剪: 关掉剪贴板/打印/文件传输/远端日志, 对齐 vrefresh', () => {
  assert.match(HTML, /clipboard=false/);
  assert.match(HTML, /printing=false/);
  assert.match(HTML, /file_transfer=false/);
  assert.match(HTML, /remote_logging=false/);
  assert.match(HTML, /vrefresh=25/);
  assert.match(HTML, /offscreen=true/);
});

test('LPTV LOADING 遮罩遮挡 xpra，首帧淡出；不恢复重连层', () => {
  assert.match(HTML, /<iframe id="lptv-xpra"/);
  assert.match(HTML, /id="lptv-wait"/);
  assert.match(HTML, /id="lptv-wait-bg"/);
  assert.match(HTML, /LPTV LOADING \.\.\./);
  assert.match(HTML, /function hideWait\(/);
  assert.doesNotMatch(HTML, /id="lptv-reconnect"/);
  assert.doesNotMatch(HTML, /screenWindows/);
  assert.doesNotMatch(HTML, /function showReconnect/);
  assert.doesNotMatch(HTML, /function showWait/);
});

test('统一光圈指针: 再次缩小并修正焦点, 播放态空闲隐藏/事件唤醒', () => {
  assert.match(HTML, /var RING_SIZE = 22/);
  assert.match(HTML, /var FOCUS_Y_OFFSET = 0/);
  assert.match(HTML, /width:3px;height:3px;margin:-1\.5px 0 0 -1\.5px/);
  assert.match(HTML, /__lptvGeomAligned/);
  assert.match(HTML, /w\.div\.style\.left = w\.x/);
  assert.match(HTML, /lptv-ring-hidden/);
  assert.match(HTML, /RING_IDLE_MS = 1500/);
  assert.match(HTML, /function wakeRing\(/);
  assert.match(HTML, /pointermove/);
  assert.match(HTML, /touchstart/);
  assert.match(HTML, /keydown/);
});

test('自动连接 + 隐藏 xpra chrome + pasteboard 可聚焦', () => {
  assert.match(HTML, /function autoConnect\(\)/);
  assert.match(HTML, /main_action_button/);
  assert.match(HTML, /function hideChrome\(\)/);
  assert.match(HTML, /\.windowhead/);
  assert.match(HTML, /#pasteboard\{position:fixed!important;left:-10px!important/);
});

test('iframe 全屏铺满视口', () => {
  assert.match(HTML, /#lptv-xpra\{position:fixed;inset:0;width:100%;height:100%/);
});
