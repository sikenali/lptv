'use strict';

// 启动/等待页动效回归（智慧屏反馈）：
// - 系统开启 prefers-reduced-motion 时, 三色加载环必须继续旋转 (只停呼吸光晕),
//   否则等待页看起来像卡死;
// - LPTV LOADING 文案必须是循环变色, 不能是静止灰字;
// - 启动中心 logo 不能垫白底 (浅色猫会融成一块白方块, 远看像 logo 不可见)。
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const WEB = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(WEB, f), 'utf8');

function reducedMotionBlock(src) {
  const i = src.indexOf('prefers-reduced-motion');
  assert.notEqual(i, -1, '应包含 prefers-reduced-motion 规则');
  return src.slice(i, i + 260);
}

test('splash: 减少动态效果时三色环仍旋转, 只停呼吸光晕', () => {
  const src = read('splash.js');
  const block = reducedMotionBlock(src);
  assert.match(block, /lptv-wave-halo\{animation:none\}/);
  assert.doesNotMatch(block, /lptv-wave-spin\{animation:none\}/);
  assert.match(src, /animation:lxTipHue 3\.6s linear infinite/);
});

test('splash: 首页首帧就绪事件可立即淡出（不等轮询被官方页阻塞）', () => {
  const splash = read('splash.js');
  const inject = read('inject.js');
  assert.match(splash, /addEventListener\('lptv:home-ready'/);
  assert.match(splash, /fadeSplash\('home-ready',\s*true\)/);
  assert.match(inject, /dispatchEvent\(new CustomEvent\(["']lptv:home-ready["']\)\)/);
});

test('splash: 中心 logo 不垫白底, 并放大到 64px', () => {
  const src = read('splash.js');
  const line = src.match(/\.lptv-wave-ring \.num img\{[^']*/)[0];
  assert.match(line, /width:64px/);
  assert.doesNotMatch(line, /background:#fff/);
});

test('inject bootmask: 减少动态效果时三色环仍旋转', () => {
  const src = read('inject.js');
  const block = reducedMotionBlock(src);
  assert.match(block, /lptv-bmask-halo\{animation:none\}/);
  assert.doesNotMatch(block, /lptv-bmask-spin.*animation:none/);
  assert.match(src, /animation:lptvbmaskhue 3\.6s linear infinite/);
});

test('catlink-wrap: 恢复 LPTV LOADING 遮罩（同款加载环，无重连层）', () => {
  const src = read('catlink-wrap.html');
  assert.match(src, /id="lptv-wait"/);
  assert.match(src, /LPTV LOADING \.\.\./);
  assert.match(src, /#lptv-wait \.spin\{[^}]*animation:lptvRing 1\.6s linear infinite/);
  assert.match(src, /#lptv-wait \.tip\{[^}]*animation:lptvTipHue 3\.6s linear infinite/);
  assert.doesNotMatch(src, /id="lptv-reconnect"/);
  assert.match(src, /<iframe id="lptv-xpra"/);
  // 减少动态效果时三色环仍旋转，只停呼吸光晕
  const block = reducedMotionBlock(src);
  assert.match(block, /#lptv-wait \.halo\{animation:none\}/);
  assert.doesNotMatch(block, /\.spin\{animation:none\}/);
});
