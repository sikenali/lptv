'use strict';

// catlink-wrap.html 全屏策略回归：
// - 智慧屏 UA（LazyCatTvOsClient/Lazycat_ContentView）→ 自动/手势全屏；
// - CDE/桌面 UA → 保持普通客户端窗口，不调用 requestFullscreen（不再需要按 Esc 缩小）。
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
  const w = {
    classList: { add() {}, remove() {} },
    style: {},
    parentNode: null,
  };
  const doc = {
    getElementById(id) {
      if (id === 'lptv-xpra') return f;
      if (id === 'lptv-wait') return w;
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
    // 手机侧横屏锁：记录 lock('landscape') 调用。桌面/智慧屏不应调用。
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
  // 全屏手势只在 reveal 后生效; 测试里没有真实画布, 手动标记已露出再模拟点击。
  if (typeof doc.__lptvWrapReveal === 'function') doc.__lptvWrapReveal();
  // 模拟用户在页面内首次点击：fsGesture / mobileLandscapeGesture 会调用全屏。
  (handlers.pointerdown || []).forEach((fn) => fn({ type: 'pointerdown' }));
  return { calls, locks };
}

test('等待页使用中国空间站背景（与 splash 一致, 不再画天际线）', () => {
  assert.match(HTML, /background-image:url\("home-sky\.webp"\)/);
  assert.doesNotMatch(HTML, /skylineSvg/);
  // 尺寸与 splash 一致: 交接给远端 splash 时无尺寸跳变。
  assert.match(HTML, /#lptv-wait \.ring\{width:180px;height:180px/);
});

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

test('智慧屏 LazyCatTvOsClient UA 进入全屏', () => {
  const { calls, locks } = runWrapper('Mozilla/5.0 LazyCatTvOsClient/1.0 AppleWebKit/537.36');
  assert.deepEqual(calls, ['requestFullscreen']);
  assert.deepEqual(locks, [], '智慧屏不锁手机方向');
});

test('智慧屏 Lazycat_ContentView UA 进入全屏', () => {
  const { calls, locks } = runWrapper('Mozilla/5.0 Lazycat_ContentView/1.0 AppleWebKit/537.36');
  assert.deepEqual(calls, ['requestFullscreen']);
  assert.deepEqual(locks, []);
});

test('移动端 Android UA 启动先锁横屏，首次手势进全屏再锁', () => {
  const { calls, locks } = runWrapper(
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36'
  );
  // 启动时无手势先试一次 lock；首次点击进全屏（iframe/外层手势）。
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

// ---- 键盘投递回归 ----
// 智慧屏遥控的数字/上下键换台依赖按键真正到达 iframe 内的 xpra HTML5 客户端。
// 焦点在外层包装页时按键不会进入 iframe → 必须由包装页转发, 否则"按数字/上下键
// 不能换台"。这里驱动外层 keydown, 断言事件被转发进 iframe 文档并聚焦。
function runKeyHarness() {
  const handlers = {};
  const fdoc = {
    events: [],
    dispatchEvent(ev) { this.events.push(ev); },
    getElementById() { return null; },
    body: { focus() { fdoc.bodyFocused = true; } },
    createEvent() {
      const ev = { type: '' };
      ev.initKeyboardEvent = (type) => { ev.type = type; };
      return ev;
    },
  };
  const f = {
    addEventListener() {},
    contentDocument: fdoc,
    contentWindow: null,
    src: '',
    focus() { f.focused = true; },
  };
  const w = { classList: { add() {}, remove() {} }, style: {}, parentNode: null };
  const doc = {
    activeElement: null,
    getElementById(id) {
      if (id === 'lptv-xpra') return f;
      if (id === 'lptv-wait') return w;
      return null;
    },
    addEventListener(type, fn) {
      (handlers[type] = handlers[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      handlers[type] = (handlers[type] || []).filter((x) => x !== fn);
    },
    documentElement: {
      requestFullscreen() { return Promise.resolve(); },
      webkitRequestFullscreen() { return Promise.resolve(); },
    },
    fullscreenElement: null,
  };
  const ctx = {
    document: doc,
    navigator: { userAgent: 'Mozilla/5.0 LazyCatTvOsClient/1.0' },
    screen: { orientation: { lock() { return Promise.resolve(); } } },
    window: { addEventListener() {}, removeEventListener() {} },
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout(fn) { return 1; },
    clearTimeout() {},
    console: { log() {} },
    Date,
    Promise,
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx, { filename: 'catlink-wrap.html' });
  return { handlers, fdoc, f };
}

test('外层按键转发进 iframe (智慧屏数字/上下键换台)', () => {
  const { handlers, fdoc, f } = runKeyHarness();
  let prevented = false;
  const ev = {
    type: 'keydown', key: '7', code: 'Digit7', keyCode: 55, which: 55,
    ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, repeat: false,
    location: 0, preventDefault() { prevented = true; },
  };
  const fns = handlers.keydown || [];
  assert.ok(fns.length, '外层应注册 keydown 转发');
  fns.forEach((fn) => fn(ev));
  assert.equal(fdoc.events.length, 1, '按键应被转发进 iframe 文档');
  assert.equal(fdoc.events[0].type, 'keydown');
  assert.equal(fdoc.events[0].keyCode, 55, 'keyCode 必须保留 (xpra 用它算键码)');
  assert.ok(f.focused, '转发后应聚焦 iframe, 后续按键走原生投递');
  assert.ok(prevented, '外层不应重复处理该按键');
});

test('#pasteboard 保持可聚焦 (display:none 会丢失键盘焦点)', () => {
  // xpra 用 pasteboard 承接键盘焦点; display:none 的元素无法 focus()。
  assert.match(HTML, /#pasteboard\{position:fixed!important;left:-10px!important/);
  assert.doesNotMatch(HTML, /#session_connected,#pasteboard,#clipboard/);
});

// ---- 冷启动重试回归 ----
// 首次打开时容器 cde/xpra 未就绪 → /catlink/ 反向代理 502；客户端已加载时不得
// 盲目 f.src=f.src（会 abort 正在建立的连接, 拖慢启动）。这里驱动 setTimeout
// 回调里的 retryConnect, 校验:
//   - 客户端页面已加载(#screen 或 #main_action_button 存在) → 不重载;
//   - 客户端没加载出来(502/错误页, 无这两个元素) → 重载。
function runRetryHarness(contentDoc) {
  const timers = [];
  const f = {
    addEventListener() {},
    contentDocument: contentDoc,
    contentWindow: null,
    src: '/catlink/?floating_menu=false&keyboard=false',
    _srcSet: 0,
  };
  Object.defineProperty(f, 'src', {
    get() { return this._src; },
    // 只统计"重载"(f.src=f.src, 值不变); 启动时全屏前置后的首次设置不算重载。
    set(v) { if (v === this._src) this._srcSet++; this._src = v; },
  });
  const w = { classList: { add() {}, remove() {} }, style: {}, parentNode: null };
  const doc = {
    getElementById(id) {
      if (id === 'lptv-xpra') return f;
      if (id === 'lptv-wait') return w;
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
    documentElement: {
      requestFullscreen() { return Promise.resolve(); },
      webkitRequestFullscreen() { return Promise.resolve(); },
    },
    fullscreenElement: null,
  };
  const ctx = {
    document: doc,
    navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/132.0.0.0 Safari/537.36' },
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout() {},
    console: { log() {} },
    Date,
    Promise,
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx, { filename: 'catlink-wrap.html' });
  // 执行所有非兜底 setTimeout 回调(即各 retryConnect); 最后一个是 40s 兜底 reveal。
  timers.slice(0, -1).forEach((fn) => fn());
  return { srcSet: f._srcSet, initial: f._src };
}

test('客户端已加载(#screen) → 冷启动重试不重载客户端', () => {
  // index.html: 有 #screen, 无 #main_action_button
  const alive = { getElementById: (id) => (id === 'screen' ? {} : null) };
  const r = runRetryHarness(alive);
  assert.equal(r.srcSet, 0, '客户端活着时不得 f.src=f.src 打断连接');
});

test('客户端停在连接表单(#main_action_button) → 不重载', () => {
  const form = { getElementById: (id) => (id === 'main_action_button' ? {} : null) };
  const r = runRetryHarness(form);
  assert.equal(r.srcSet, 0, '连接表单由 autoConnect 处理, 重载只会中断重连');
});

test('客户端没加载(502/错误页, 无 #screen 无按钮) → 重载重试', () => {
  const dead = { getElementById: () => null };
  const r = runRetryHarness(dead);
  assert.equal(r.srcSet, 6, '6 个退避重试都应在 502 时重载');
});

test('智慧屏指针：用透明光标图隐藏原生指针（兼容不识别 cursor:none 的浏览器）', () => {
  // 部分电视浏览器/WebView 把 cursor:none 回落成默认白圈 → 原生白圈与自绘圆环
  // 叠加成两颗指针，且白圈热点在顶部，用户对着白圈中心点会"点不中"。
  // 透明 1x1 PNG 光标在支持光标图的浏览器上一定生效，图片失效时回落 none。
  assert.match(HTML, /var HIDE_CURSOR='url\("data:image\/png;base64,[^"]+"\) 0 0, none'/);
  assert.match(HTML, /html,html \*\{cursor:'\+HIDE_CURSOR\+'!important\}/);
  assert.doesNotMatch(HTML, /html,html \*\{cursor:none!important\}/);
});

test('智慧屏指针：圆环中心=点击热点，并有中心点标记', () => {
  // 圆环必须用 translate(-50%,-50%) 把视觉中心对齐指针坐标（点击热点），
  // 中心点让用户明确看到精确落点，避免对着圆环边缘点导致"点不中"。
  assert.match(HTML, /ring\.style\.transform='translate3d\('\+x\+'px,'\+y\+'px,0\) translate\(-50%,-50%\)'/);
  assert.match(HTML, /#lptv-tv-ring::after\{content:"";position:absolute;left:50%;top:50%/);
  assert.match(HTML, /#lptv-wrap-ring::after\{content:"";position:absolute;left:50%;top:50%/);
});

test('启动时序: 先请求全屏, 再设 iframe src (避免 reveal 后改视口重置会话)', () => {
  // iframe 不写死 src; 由 startXpra 在全屏尝试后设置。
  assert.doesNotMatch(HTML, /<iframe id="lptv-xpra" src=/);
  assert.match(HTML, /function startXpra\(\)[\s\S]*?f\.src=XPRA_URL/);
  assert.match(HTML, /p\.then\(startXpra, startXpra\)/);
  assert.match(HTML, /setTimeout\(startXpra, 0\)/);
});

test('xpra 客户端参数裁剪: 关掉剪贴板/打印/文件传输/远端日志, 对齐 vrefresh', () => {
  assert.match(HTML, /clipboard=false/);
  assert.match(HTML, /printing=false/);
  assert.match(HTML, /file_transfer=false/);
  assert.match(HTML, /remote_logging=false/);
  assert.match(HTML, /vrefresh=30/);
  assert.match(HTML, /offscreen=true/);
});

test('hideXpraUI 选择器必须有声明块 (不再靠 #pasteboard 顺带隐藏)', () => {
  assert.match(HTML, /\.form-signin,.bg-image,#alert-disconnect,#alert_disconnect,#menu,.menu'\+[\s\S]*?\{display:none!important\}/);
  assert.match(HTML, /#pasteboard\{position:fixed!important;left:-10px!important/);
});

test('启动握手: 挂接 do_process_draw 替代每 200ms 像素采样', () => {
  assert.match(HTML, /c\.do_process_draw=function\(packet,start\)/);
  assert.match(HTML, /_firstDrawAt=Date.now\(\)/);
  assert.match(HTML, /if\(c && c\.connected && _firstDrawAt\)/);
  assert.match(HTML, /getXpraClient/);
});

test('输入/音频前置: reveal 后聚焦 pasteboard 并 resume AudioContext', () => {
  assert.match(HTML, /function unlockAudio\(\)/);
  assert.match(HTML, /ac\.state==='suspended' && ac\.resume/);
  assert.match(HTML, /setTimeout\(function\(\)\{ focusXpra\(\); unlockAudio\(\); \}, 0\)/);
});

test('诊断: ?diag=1 输出启动阶段计时', () => {
  assert.match(HTML, /\[LPTV-wrap-diag\]/);
  assert.match(HTML, /diag\('xpra-src'\)/);
  assert.match(HTML, /diag\('first-draw'/);
  assert.match(HTML, /diag\('reveal'\)/);
});
