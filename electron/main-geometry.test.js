'use strict';

// Electron 主进程窗口几何回归：CDE 桌面窗口模式必须是固定 1280×720、16:9、
// 居中并钳在屏内（用户已拍板：固定尺寸、不可缩放、可拖动；全屏由 F11 切）。
// 智慧屏/移动端仍按整屏。用 vm 抽取几何函数，避免启动 Electron 进程。

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');

const MAIN = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const START = MAIN.indexOf('function containerWinRect');
// 包含 setPos/applyFullCover/applyRect（容器内铺满不得走 setFullScreen 的回归）。
const END = MAIN.indexOf('// CDE 桌面两态窗口锁');
assert.ok(START >= 0 && END > START, 'geometry block found');
const BLOCK = MAIN.slice(START, END);

// 画布尺寸来源：CDE 桌面必须优先 xpra 客户端画布（用户实际可见区域），而不是
// X 虚拟屏。否则窗口按更大的坐标系居中/铺满，客户端只显示左上角 → 偏移/裁切，
// 且 3s 几何断言与客户端钳制互相拉扯 → 尺寸振荡/反复 loading。
const S_START = MAIN.indexOf('function queryActualScreenSize');
const S_END = MAIN.indexOf('function displayBounds');
assert.ok(S_START >= 0 && S_END > S_START, 'screen size block found');
const SIZE_BLOCK = MAIN.slice(S_START, S_END);

function loadScreenSize(opts) {
  const ctx = {
    IS_CONTAINER: opts.container !== false,
    getXpraClient: () => opts.client,
    clientMode: () => opts.mode,
    require: (m) => {
      if (m === 'electron') {
        return {
          screen: {
            getPrimaryDisplay: () => ({ workArea: opts.workArea, bounds: opts.bounds }),
          },
        };
      }
      return {
        execSync: () => {
          if (opts.noX) throw new Error('X query should not run');
          return 'dimensions:    ' + opts.x.w + 'x' + opts.x.h + ' pixels';
        },
      };
    },
    process: { env: {} },
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(SIZE_BLOCK, ctx, { filename: 'main-screen-size.js' });
  return ctx;
}

function loadGeometry(opts) {
  const ctx = {
    displayBounds: () => opts.bounds,
    getXpraClient: () => opts.client,
    clientMode: () => opts.mode,
    st: opts.st || { fsUserExit: false },
    Math,
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(BLOCK, ctx, { filename: 'main-geometry.js' });
  return ctx;
}

const full = { x: 0, y: 0, w: 1920, h: 1200 };
const plain = (o) => JSON.parse(JSON.stringify(o));

test('CDE 桌面：默认铺满客户端画布（零底部/右侧多余）', () => {
  const g = loadGeometry({ bounds: full, client: {}, mode: 'desktop' });
  const r = g.containerWinRect(full);
  assert.deepEqual(plain(r), full);
});

test('CDE 桌面：F11 显式退出全屏后固定 1280×720、16:9、居中', () => {
  const g = loadGeometry({ bounds: full, client: {}, mode: 'desktop', st: { fsUserExit: true } });
  const r = g.containerWinRect(full);
  assert.equal(r.h, 720);
  assert.equal(r.w, 1280);
  assert.equal(r.x, 320);
  assert.equal(r.y, 240);
});

test('CDE 桌面：小画布（1280x720）铺满=整屏，不被缩到 75%', () => {
  const g = loadGeometry({ bounds: { x: 0, y: 0, w: 1280, h: 720 }, client: {}, mode: 'desktop' });
  const r = g.containerWinRect({ x: 0, y: 0, w: 1280, h: 720 });
  assert.deepEqual(plain(r), { x: 0, y: 0, w: 1280, h: 720 });
});

test('智慧屏：无论画布多大都整屏', () => {
  const g = loadGeometry({ bounds: full, client: {}, mode: 'smart' });
  assert.deepEqual(plain(g.containerWinRect(full)), full);
});

test('移动端：整屏', () => {
  const g = loadGeometry({ bounds: full, client: {}, mode: 'mobile' });
  assert.deepEqual(plain(g.containerWinRect(full)), full);
});

test('客户端未连接 + 小画布：按整屏兜底（智慧屏首开行为）', () => {
  const g = loadGeometry({ bounds: { x: 0, y: 0, w: 1280, h: 720 }, client: null, mode: '' });
  assert.deepEqual(plain(g.containerWinRect({ x: 0, y: 0, w: 1280, h: 720 })), { x: 0, y: 0, w: 1280, h: 720 });
});

test('客户端未连接 + 大画布：铺满画布兜底（CDE 首开不露边）', () => {
  const g = loadGeometry({ bounds: full, client: null, mode: '' });
  const r = g.containerWinRect(full);
  assert.deepEqual(plain(r), full);
});

test('超宽屏：默认铺满画布（F11 退出后才回到 1280×720 居中）', () => {
  const b = { x: 0, y: 0, w: 3372, h: 1308 };
  const g = loadGeometry({ bounds: b, client: {}, mode: 'desktop' });
  assert.deepEqual(plain(g.containerWinRect(b)), b);
  const g2 = loadGeometry({ bounds: b, client: {}, mode: 'desktop', st: { fsUserExit: true } });
  const r = g2.containerWinRect(b);
  assert.equal(r.h, 720);
  assert.equal(r.w, 1280);
  assert.equal(r.x, 1046);
  assert.equal(r.y, 294);
});

test('窗口位置钳制：越界左上回到屏内', () => {
  const g = loadGeometry({ bounds: full, client: {}, mode: 'desktop' });
  const r = g.clampRectPos({ x: -100, y: -80, w: 1000, h: 600 }, full);
  assert.deepEqual(plain(r), { x: 0, y: 0, w: 1000, h: 600 });
});

test('CDE 桌面：画布尺寸优先取 xpra 客户端内容区（不是 X 虚拟屏）', () => {
  const g = loadScreenSize({
    client: { w: 1706, h: 840, display: 'Chromium', ua: 'Mozilla/5.0 Chrome' },
    mode: 'desktop',
    noX: true,
  });
  assert.deepEqual(plain(g.queryActualScreenSize()), { w: 1706, h: 840 });
});

test('智慧屏：客户端 screen 陈旧（竖屏 360x760）时以 X 虚拟屏为准', () => {
  const g = loadScreenSize({
    client: { w: 360, h: 760 },
    mode: 'smart',
    x: { w: 1280, h: 720 },
  });
  assert.deepEqual(plain(g.queryActualScreenSize()), { w: 1280, h: 720 });
});

test('智慧屏：客户端画布尺寸合理时优先客户端画布（避免与 X 屏钳制振荡）', () => {
  const g = loadScreenSize({
    client: { w: 1280, h: 720 },
    mode: 'smart',
    x: { w: 1706, h: 890 },
  });
  assert.deepEqual(plain(g.queryActualScreenSize()), { w: 1280, h: 720 });
});

test('容器客户端未注册：用 workArea(客户端画布) 兜底, 不取 X 虚拟屏上限', () => {
  // 真机 fs.log: 客户端未注册时 bounds/xdpyinfo = 8192x4096, workArea = 1280x720。
  // 取 8192x4096 会把窗口撑到虚拟屏上限 → xpra 缩放/黑边/反复 loading。
  const g = loadScreenSize({
    client: null,
    workArea: { x: 0, y: 0, width: 1280, height: 720 },
    bounds: { x: 0, y: 0, width: 8192, height: 4096 },
    x: { w: 8192, h: 4096 },
  });
  assert.deepEqual(plain(g.queryActualScreenSize()), { w: 1280, h: 720 });
});

test('容器内铺满用 setBounds, 不调用 setFullScreen（避免窗口被撑到 8192x4096）', () => {
  const calls = [];
  const win = {
    isDestroyed: () => false,
    isFullScreen: () => false,
    setFullScreen: (v) => calls.push(['setFullScreen', v]),
    setBounds: (b) => calls.push(['setBounds', b]),
    getBounds: () => ({ x: 0, y: 0, width: 1280, height: 720 }),
  };
  const ctx = {
    IS_CONTAINER: true,
    win,
    displayBounds: () => ({ x: 0, y: 0, w: 1280, h: 720 }),
    require: (m) => m === 'electron'
      ? {
          screen: {
            getPrimaryDisplay: () => ({
              workArea: { x: 0, y: 0, width: 1280, height: 720 },
              bounds: { x: 0, y: 0, width: 8192, height: 4096 },
            }),
          },
        }
      : {},
    setTimeout: (fn) => fn(),
    Math,
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(BLOCK, ctx, { filename: 'main-geometry.js' });
  ctx.applyFullCover({ x: 0, y: 0, w: 1280, h: 720 });
  assert.equal(calls.filter((c) => c[0] === 'setFullScreen').length, 0, '容器内不得 setFullScreen');
  assert.equal(calls[0][0], 'setBounds');
  assert.deepEqual(plain(calls[0][1]), { x: 0, y: 0, width: 1280, height: 720 });
});

test('lightos 远程桌面：全屏铺满 bounds 后周期断言不得反复切全屏（尺寸跳动）', () => {
  // 真机 fs.log: bounds=1706x890, workArea=1706x840（面板压掉 50px）。旧实现拿
  // displayBounds()（客户端未注册时=workArea 840）当全屏目标，已全屏窗口实际是
  // 890 → 每 3s 断言都判"未铺满" → setFullScreen(false/true) 来回切，窗口在
  // 840↔890 反复跳动。目标必须用整屏 bounds，且已铺满时必须 no-op。
  const calls = [];
  let fullscreen = false;
  const win = {
    isDestroyed: () => false,
    isFullScreen: () => fullscreen,
    setFullScreen: (v) => { calls.push(['setFullScreen', v]); fullscreen = v; },
    setBounds: (b) => calls.push(['setBounds', b]),
    getBounds: () => ({ x: 0, y: 0, width: 1706, height: fullscreen ? 890 : 840 }),
  };
  const ctx = {
    IS_CONTAINER: true,
    win,
    st: { fs: true },
    displayBounds: () => ({ x: 0, y: 0, w: 1706, h: 840 }),
    require: (m) => m === 'electron'
      ? {
          screen: {
            getPrimaryDisplay: () => ({
              workArea: { x: 0, y: 0, width: 1706, height: 840 },
              bounds: { x: 0, y: 0, width: 1706, height: 890 },
            }),
          },
        }
      : {},
    setTimeout: (fn) => fn(),
    Math,
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(BLOCK, ctx, { filename: 'main-geometry.js' });
  ctx.applyFullCover({ x: 0, y: 0, w: 1706, h: 840 });
  ctx.applyFullCover({ x: 0, y: 0, w: 1706, h: 840 });
  ctx.applyFullCover({ x: 0, y: 0, w: 1706, h: 840 });
  assert.deepEqual(calls, [['setFullScreen', true]]);
});

test('窗口位置钳制：越界右下回到屏内', () => {
  const g = loadGeometry({ bounds: full, client: {}, mode: 'desktop' });
  const r = g.clampRectPos({ x: 1500, y: 1000, w: 1000, h: 600 }, full);
  assert.deepEqual(plain(r), { x: 920, y: 600, w: 1000, h: 600 });
});

test('desktopWindowRect 返回默认铺满的窗口（F11 退出后才钳回固定窗口）', () => {
  const g = loadGeometry({ bounds: full, client: {}, mode: 'desktop' });
  const r = g.desktopWindowRect(full);
  assert.deepEqual(plain(r), full);
  const g2 = loadGeometry({ bounds: full, client: {}, mode: 'desktop', st: { fsUserExit: true } });
  assert.deepEqual(plain(g2.desktopWindowRect(full)), { x: 320, y: 240, w: 1280, h: 720 });
});

test('fixedDesktopRect 保留固定 1280×720 恢复几何', () => {
  const g = loadGeometry({ bounds: full, client: {}, mode: 'desktop' });
  assert.deepEqual(plain(g.fixedDesktopRect(full)), { x: 320, y: 240, w: 1280, h: 720 });
});
