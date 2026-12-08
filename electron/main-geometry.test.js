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
const END = MAIN.indexOf('// 把给定区域收敛成居中的 16:9 矩形');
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
    require: () => ({
      execSync: () => {
        if (opts.noX) throw new Error('X query should not run');
        return 'dimensions:    ' + opts.x.w + 'x' + opts.x.h + ' pixels';
      },
    }),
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
    Math,
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(BLOCK, ctx, { filename: 'main-geometry.js' });
  return ctx;
}

const full = { x: 0, y: 0, w: 1920, h: 1200 };
const plain = (o) => JSON.parse(JSON.stringify(o));

test('CDE 桌面：固定 1280×720、16:9、居中（固定尺寸但可拖动）', () => {
  const g = loadGeometry({ bounds: full, client: {}, mode: 'desktop' });
  const r = g.containerWinRect(full);
  assert.equal(r.h, 720);
  assert.equal(r.w, 1280);
  assert.equal(r.x, 320);
  assert.equal(r.y, 240);
});

test('CDE 桌面：小画布（1280x720）固定窗口=整屏，不被缩到 75%', () => {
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

test('客户端未连接 + 大画布：按固定 1280×720 窗口几何兜底', () => {
  const g = loadGeometry({ bounds: full, client: null, mode: '' });
  const r = g.containerWinRect(full);
  assert.equal(r.w, 1280);
  assert.equal(r.h, 720);
});

test('超宽屏：固定 1280×720 居中（不再按 75% 放大编码区域）', () => {
  const b = { x: 0, y: 0, w: 3372, h: 1308 };
  const g = loadGeometry({ bounds: b, client: {}, mode: 'desktop' });
  const r = g.containerWinRect(b);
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

test('窗口位置钳制：越界右下回到屏内', () => {
  const g = loadGeometry({ bounds: full, client: {}, mode: 'desktop' });
  const r = g.clampRectPos({ x: 1500, y: 1000, w: 1000, h: 600 }, full);
  assert.deepEqual(plain(r), { x: 920, y: 600, w: 1000, h: 600 });
});

test('desktopWindowRect 返回钳制后的固定 1280×720 窗口', () => {
  const g = loadGeometry({ bounds: full, client: {}, mode: 'desktop' });
  const r = g.desktopWindowRect(full);
  assert.deepEqual(plain(r), { x: 320, y: 240, w: 1280, h: 720 });
});
