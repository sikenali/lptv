const assert = require('node:assert/strict');
const test = require('node:test');
const { parseXpraClientInfo, classifyClient, isChromiumClient } = require('./xpra-client-info');

function info(stdout) { return parseXpraClientInfo(stdout); }

test('Android mobile UA with small canvas is mobile, not smart', () => {
  const c = info([
    'client.session-type-full=Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36',
    'client.platform=Android',
    'client.screen.0.display=Chromium',
    'client.screen.0.size=(800, 360)',
  ].join('\n'));
  assert.equal(c.w, 800);
  assert.equal(c.h, 360);
  assert.equal(c.platform, 'Android');
  assert.match(c.ua, /Android/);
  assert.deepEqual(classifyClient(c), { mobile: true, smart: false });
});

test('iOS platform alone marks mobile', () => {
  const c = info([
    'client.platform=iOS',
    'client.screen.0.size=(390, 844)',
  ].join('\n'));
  assert.deepEqual(classifyClient(c), { mobile: true, smart: false });
});

test('Smart screen UA stays smart, never mobile', () => {
  const c = info([
    'client.session-type-full=Mozilla/5.0 LazyCatTvOsClient/1.0',
    'client.screen.0.display=Chromium',
    'client.screen.0.size=(1280, 720)',
  ].join('\n'));
  assert.deepEqual(classifyClient(c), { mobile: false, smart: true });
});

test('Desktop UA and 1920 canvas is neither mobile nor smart', () => {
  const c = info([
    'client.session-type-full=Mozilla/5.0 LazyCatClientDesktop/1.0',
    'client.screen.0.display=Chromium',
    'client.screen.0.size=(1920, 1080)',
  ].join('\n'));
  assert.deepEqual(classifyClient(c), { mobile: false, smart: false });
});

test('UA key with dots is parsed too', () => {
  const c = info([
    'client.session-type.full=Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148',
    'client.screen.0.size=(390, 844)',
  ].join('\n'));
  assert.match(c.ua, /iPhone/);
  assert.equal(classifyClient(c).mobile, true);
});

test('Missing UA/platform falls back to small canvas only', () => {
  const small = info('client.screen.0.size=(800, 360)');
  assert.deepEqual(classifyClient(small), { mobile: true, smart: false });
  const big = info('client.screen.0.size=(1920, 1080)');
  assert.deepEqual(classifyClient(big), { mobile: false, smart: false });
  const smartSize = info('client.screen.0.size=(1280, 720)');
  assert.deepEqual(classifyClient(smartSize), { mobile: false, smart: true });
});

test('Chromium detection is independent of mobile classification', () => {
  const c = info('client.screen.0.display=Chromium\nclient.screen.0.size=(800, 360)');
  assert.equal(isChromiumClient(c), true);
});

test('Trailing whitespace after size parens still parses', () => {
  const c = info('client.screen.0.size=(800, 360)  \n');
  assert.equal(c.w, 800);
  assert.equal(c.h, 360);
  assert.deepEqual(classifyClient(c), { mobile: true, smart: false });
});

test('UA carrying both mobile and smart markers is smart (never mobile)', () => {
  // 移动 UA 同时带智慧屏标记 → 智慧屏优先，避免智慧屏失去 TV 布局/白色圆圈光标。
  const c = info([
    'client.session-type-full=Mozilla/5.0 (Linux; Android 14) LazyCatTvOsClient/1.0 Mobile Safari/537.36',
    'client.platform=Android',
    'client.screen.0.size=(1280, 720)',
  ].join('\n'));
  assert.deepEqual(classifyClient(c), { mobile: false, smart: true });
});

test('Smart marker on platform alone is smart', () => {
  const c = info([
    'client.platform=LazyCatTvOsClient',
    'client.screen.0.size=(1280, 720)',
  ].join('\n'));
  assert.deepEqual(classifyClient(c), { mobile: false, smart: true });
});

test('Chromium canvas with desktop identity is desktop, never smart by size', () => {
  // CDE 原生客户端同样上报 display=Chromium；小窗口画布 ≤1280x720 时不得再按
  // 尺寸兜底成智慧屏（否则 CDE 被全屏 + 白色圆圈光标）。
  const c = info([
    'client.session-type-full=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140',
    'client.screen.0.display=Chromium',
    'client.screen.0.size=(1280, 720)',
  ].join('\n'));
  assert.deepEqual(classifyClient(c), { mobile: false, smart: false });
});

test('Short session-type CDE native client is desktop, never smart by display', () => {
  // CDE 原生客户端只报短 session-type(python/html5，无浏览器 UA)，且同样上报
  // display=Chromium、大画布 1920x1080。此前按 display=Chromium 兜底成智慧屏，
  // 导致 CDE 被误判 isTv()=true → 白色圆圈光标 + 全屏。display 无法区分 CDE/
  // 智慧屏，只有画布尺寸可靠：只按尺寸判 smart。
  for (const shortType of ['python', 'html5']) {
    const c = info([
      'client.session-type=' + shortType,
      'client.screen.0.display=Chromium',
      'client.screen.0.size=(1920, 1080)',
    ].join('\n'));
    assert.deepEqual(classifyClient(c), { mobile: false, smart: false }, shortType);
  }
});

test('Large Chromium canvas with short session-type is desktop, not smart', () => {
  // 大画布 + display=Chromium + 无浏览器 UA：不得再按 display=Chromium 兜底成
  // 智慧屏（CDE 桌面原生客户端 1920x1080 的误判回归）。
  const c = info([
    'client.session-type=html5',
    'client.screen.0.display=Chromium',
    'client.screen.0.size=(2560, 1440)',
  ].join('\n'));
  assert.deepEqual(classifyClient(c), { mobile: false, smart: false });
});

test('Unknown identity UA is desktop even on a small canvas', () => {
  const c = info([
    'client.session-type-full=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132',
    'client.screen.0.display=Chromium',
    'client.screen.0.size=(1024, 600)',
  ].join('\n'));
  assert.deepEqual(classifyClient(c), { mobile: false, smart: false });
});

test('Short session-type token is not treated as desktop UA', () => {
  // xpra info 简版 client.session-type=html5 被解析成 ua 时，不能据此判桌面；
  // 智慧屏（Chromium/1280x720）必须仍按尺寸兜底判 smart。
  const c = info([
    'client.session-type=html5',
    'client.screen.0.display=Chromium',
    'client.screen.0.size=(1280, 720)',
  ].join('\n'));
  assert.equal(c.ua, 'html5');
  assert.deepEqual(classifyClient(c), { mobile: false, smart: true });
});

test('session_type_full underscore key is parsed too', () => {
  const c = info([
    'client.session_type_full=Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Mobile/15E148',
    'client.screen.0.size=(390, 844)',
  ].join('\n'));
  assert.match(c.ua, /iPhone/);
  assert.equal(classifyClient(c).mobile, true);
});

test('multi-client info selects the ui-driver client, not the first one', () => {
  // 同一 xpra 会话被 CDE 桌面 + 智慧屏共享时，xpra 输出 client.<n>.*；
  // 旧解析只认 client.screen.0.size → 全部落空。必须按 ui-driver 选当前客户端。
  const c = info([
    'client.0.screen.0.display=Chromium',
    'client.0.screen.0.size=(1920, 1080)',
    'client.0.session-type-full=Mozilla/5.0 LazyCatClientDesktop/1.0',
    'client.0.platform=Linux',
    'client.1.screen.0.display=Chromium',
    'client.1.screen.0.size=(1280, 720)',
    'client.1.session-type-full=Mozilla/5.0 LazyCatTvOsClient/1.0',
    'client.1.platform=Linux',
    'client.1.ui-driver=True',
  ].join('\n'));
  assert.equal(c.w, 1280);
  assert.equal(c.h, 720);
  assert.equal(c.uiDriver, true);
  assert.match(c.ua, /LazyCatTvOsClient/);
  assert.deepEqual(classifyClient(c), { mobile: false, smart: true });
});

test('multi-client info prefers smart screen even when desktop is ui-driver', () => {
  // sharing=yes 时 ui-driver 随 PC 端输入切换；若按 ui-driver 选几何，
  // 智慧屏 1280x720 会被 PC 1707x825 覆盖 → 窗口随输入反复跳动。
  // 带智慧屏 UA 标记的客户端应始终优先。
  const c = info([
    'client.0.screen.0.display=Chromium 140',
    'client.0.screen.0.size=(1280, 720)',
    'client.0.session-type-full=Mozilla/5.0 (X11; Linux) LazyCatTvOsClient/1.0',
    'client.0.ui-driver=False',
    'client.1.screen.0.display=Chromium 159',
    'client.1.screen.0.size=(1707, 825)',
    'client.1.session-type-full=Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/159',
    'client.1.ui-driver=True',
  ].join('\n'));
  assert.equal(c.w, 1280);
  assert.equal(c.h, 720);
  assert.equal(c.slot, '0');
  assert.deepEqual(classifyClient(c), { mobile: false, smart: true });
});

test('multi-client info without ui-driver still parses client.0 screen', () => {
  const c = info([
    'client.0.screen.0.display=Chromium',
    'client.0.screen.0.size=(1706, 890)',
    'client.0.session-type-full=Mozilla/5.0 (X11; Linux) Chrome/140',
    'client.0.platform=Linux',
  ].join('\n'));
  assert.equal(c.w, 1706);
  assert.equal(c.h, 890);
  assert.match(c.platform, /Linux/);
  assert.deepEqual(classifyClient(c), { mobile: false, smart: false });
});

test('desktop_size is used when screen size is missing', () => {
  const c = info([
    'client.desktop_size=(1280, 720)',
    'client.session-type-full=Mozilla/5.0 LazyCatTvOsClient/1.0',
  ].join('\n'));
  assert.equal(c.w, 1280);
  assert.equal(c.h, 720);
  assert.deepEqual(classifyClient(c), { mobile: false, smart: true });
});

test('multi-client platform key with client index is parsed', () => {
  const c = info([
    'client.1.platform=Android',
    'client.1.screen.0.size=(800, 360)',
    'client.1.ui-driver=1',
  ].join('\n'));
  assert.equal(c.platform, 'Android');
  assert.deepEqual(classifyClient(c), { mobile: true, smart: false });
});

test('screen size wins over desktop_size (CDE canvas vs X virtual screen)', () => {
  // 实测 CDE：client.screen.0.size=(1265, 825) 是客户端可见画布，
  // client.desktop_size=(1707, 825) 是 X 虚拟屏/桌面尺寸。窗口几何必须用
  // screen size，否则会按 1707x825 建窗、客户端钳回 1265x825 → 振荡。
  const c = info([
    'client.desktop_size=(1707, 825)',
    'client.screen.0.display=Google Chrome 158',
    'client.screen.0.size=(1265, 825)',
    'client.session-type-full=Mozilla/5.0 (X11; Linux) Chrome/158',
    'client.platform=Linux',
  ].join('\n'));
  assert.equal(c.w, 1265);
  assert.equal(c.h, 825);
  assert.deepEqual(classifyClient(c), { mobile: false, smart: false });
});

test('multi-client info prefers mobile client when phone and smart screen coexist', () => {
  // sharing=yes 下智慧屏/手机可能同时在线；手机端需要 mobile 模式（直达播放），
  // 不能因为会话里还有智慧屏就把手机端一直判成 smart。
  const c = info([
    'client.0.screen.0.display=Chromium 140',
    'client.0.screen.0.size=(1280, 720)',
    'client.0.session-type-full=Mozilla/5.0 (X11; Linux) LazyCatTvOsClient/1.0',
    'client.0.platform=Linux',
    'client.0.ui-driver=False',
    'client.1.screen.0.display=Chromium 120',
    'client.1.screen.0.size=(800, 360)',
    'client.1.session-type-full=Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36',
    'client.1.platform=Android',
    'client.1.ui-driver=True',
  ].join('\n'));
  assert.equal(c.slot, '1');
  assert.equal(c.w, 800);
  assert.equal(c.h, 360);
  assert.deepEqual(classifyClient(c), { mobile: true, smart: false });
});

test('desktop_size is still used when screen size is absent', () => {
  const c = info([
    'client.desktop_size=(1707, 825)',
    'client.session-type-full=Mozilla/5.0 (X11; Linux) Chrome/158',
    'client.platform=Linux',
  ].join('\n'));
  assert.equal(c.w, 1707);
  assert.equal(c.h, 825);
});
