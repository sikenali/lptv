/* ---------------------------------------------------------------------------
 * LPTV 启动动画 —— 首页天际线背景 + 三色旋转加载环/中心图标 (与切台页一致, 全覆盖不露YSP)
 *
 * 由 electron/preload.js 在页面 document-start 同步执行（隔离世界共享 DOM），
 * 直接建 #lptv-splash 遮罩，早于YSP自己的 HTML / JS 解析与首帧绘制。
 * 因此在导航期间屏幕上始终是本动画，不会闪现YSP裸页。
 *
 * 切台走官方 SPA 的 pushState（window.__lptv.switchChannel），不构成新的
 * 文档导航，本脚本不会重复出现。
 *
 * 配置（由 main.js 在本文件之前注入）：
 *   window.__LPTV_SPLASH_CFG = { icon: 'data:image/png;base64,...',  // 窗口/动画图标
 *                                title: 'LPTV' }
 * --------------------------------------------------------------------------- */
(function () {
  'use strict';
  if (window.__lptvSplash) return;
  window.__lptvSplash = true;

  var CFG = window.__LPTV_SPLASH_CFG || {};
  var ICON = CFG.icon || '';
  var TITLE = CFG.title || 'LPTV';
  /* 统一太空背景: Electron 隔离世界由 CFG.space 传入本地 webp 的 data URI;
     web/LPK/Android 在本页运行, 相对路径可直接加载。 */
  var SPACE = CFG.space || 'home-sky.webp';
  var MIN_MS = 1000;   // 最短展示时长：快速淡出，直接进播放器（用户要求直达播放界面）
  var MAX_MS = 22000;  // 兜底：视频迟迟不播也淡出，不能卡死
  // 智慧屏（xpra 网页客户端，窗口默认全屏）：换台时官方换流很慢，22s 兜底太久，
  // 表现为「换台卡死」。只对智慧屏把兜底缩短；桌面 catlink 客户端（窗口模式）不变。
  // 注意：splash 在 document-start 执行，此时 __LPTV_IS_CONTAINER / window.lptv
  // 还没注入，必须延迟到遮罩计时器里再判定。
  var MAX_MS_SMART = 6000;
  function isSmartScreen() {
    // preload 在 document-start 同步暴露 __LPTV_ENV.smart（由主进程 argv 传入），
    // 无需等待 dom-ready 注入，避免竞态导致判定恒 false。
    try {
      if (window.__LPTV_ENV && window.__LPTV_ENV.smart === true) return true;
    } catch (e) {}
    try {
      return window.__LPTV_IS_CONTAINER === true && !!(window.lptv && window.lptv.is_fullscreen);
    } catch (e) {
      return false;
    }
  }

  /* --- 品牌：favicon + 标题 ------------------------------------------------
   * Chrome 用 favicon 生成窗口的 _NET_WM_ICON、用 document.title 生成
   * _NET_WM_NAME / WM_NAME，所以这里改了，窗口列表里的图标和标题才是 LPTV
   * 自己的，而不是YSP的。
   *
   * document.title 在文档起始时就可用；但 head/documentElement 要到解析器
   * 建好之后才存在，favicon link 必须等 DOMContentLoaded 才能挂上去
   * （document-start 时 appendChild 会抛错，被 try 吞掉 → 图标丢失）。
   * --------------------------------------------------------------------- */
  function brandTitle() {
    try { if (document.title !== TITLE) document.title = TITLE; } catch (e) {}
  }
  function brandIcon() {
    if (!ICON) return true;
    try {
      var d = document;
      var host = d.head || d.documentElement;
      if (!host) return false;        // <html> 还没被解析出来，下一帧再来
      var all = d.querySelectorAll('link');
      for (var i = 0; i < all.length; i++) {
        if ((all[i].getAttribute('rel') || '').toLowerCase().indexOf('icon') !== -1) all[i].remove();
      }
      var l = d.createElement('link');
      l.rel = 'icon';
      l.type = 'image/png';
      l.href = ICON;
      host.appendChild(l);
      return true;
    } catch (e) { return false; }
  }
  /* 尽早挂：Chrome 在 --app 窗口建立时取一次 favicon 当窗口图标（_NET_WM_ICON）。
   * document-start 时连 <html> 都还没有，所以用 rAF 轮询，<html> 一出现就挂上，
   * 赶在窗口图标被定格之前。等 DOMContentLoaded 才挂就太晚了。 */
  function pumpIcon() {
    if (!brandIcon()) setTimeout(pumpIcon, 40);
  }
  brandTitle();
  pumpIcon();

  /* --- 动画层 -------------------------------------------------------------- */
  /* 统一太空背景: 与 inject.js 首页/启动黑幕同一张中国空间站图, 不再画天际线。 */

  function build() {
    var st = document.createElement('style');
    st.id = 'lptv-splash-style';
    st.textContent = [
      /* 全覆盖: 锁死 html/body 背景与滚动, 官方页无法从缝隙/滚动边缘漏出 */
      'html.lptv-splash-lock,html.lptv-splash-lock body{background:#060d16!important;',
      '  overflow:hidden!important;height:100%!important}',
      /* 底色/背景先用深蓝渐变兜底: 太空背景 webp 解码完成前不会出现"纯黑一瞬间",
         解码完成后图片覆盖渐变, 视觉上从星空渐变平滑过渡到实际背景。 */
      '#lptv-splash{position:fixed;inset:0;z-index:2147483647;overflow:hidden;',
      '  background:#081426;display:flex;align-items:center;justify-content:center;',
      '  transition:opacity .45s ease}',
      '#lptv-splash.lptv-out{opacity:0;pointer-events:none}',
      /* 统一太空背景 (首页 + LPTV LOADING 共用) */
      '.lptv-splash-bg{position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:0;',
      '  background-color:#081426;',
      '  background-image:linear-gradient(180deg,#050b14 0%,#081527 45%,#0b2036 72%,#0d2b46 100%);',
      '  background-size:cover;background-position:center bottom;background-repeat:no-repeat}',
      '.lptv-splash-bg::after{content:"";position:absolute;inset:0;background:rgba(6,10,18,.28)}',
      '#lptv-splash::before{content:"";position:absolute;inset:-24%;pointer-events:none;',
      '  background:radial-gradient(48% 36% at 50% 46%, rgba(28,86,196,.22), rgba(0,0,0,0) 72%)}',
      /* 主视觉: 与切台页同一套三色旋转加载环 + 中心图标, 不再上下跳动/横线 */
      '.lptv-wave{position:relative;z-index:1;display:flex;flex-direction:column;align-items:center;gap:18px}',
      '.lptv-wave-ring{width:180px;height:180px;position:relative}',
      '.lptv-wave-halo{position:absolute;left:50%;top:50%;width:180px;height:180px;',
      '  transform:translate(-50%,-50%);border-radius:50%;background:rgba(56,189,248,.05);',
      '  border:1px solid rgba(255,255,255,.06);animation:lxBreath 3.2s ease-in-out infinite}',
      '.lptv-wave-spin{position:absolute;inset:0;width:180px;height:180px;',
      '  transform-origin:center;will-change:transform;animation:lxRing 1.6s linear infinite}',
      '.lptv-wave-ring svg{display:block;width:100%;height:100%;transform:rotate(-90deg)}',
      '.lptv-wave-ring .num{position:absolute;inset:0;display:flex;align-items:center;',
      '  justify-content:center}',
      /* 中心 logo: 图标本体是浅色猫, 深色太空底上直接显示对比最高; 不再垫白底
         (白底会把浅色猫身融成一块白方块, 智慧屏远看像"logo 不可见")。 */
      '.lptv-wave-ring .num img{width:80px;height:80px;object-fit:contain;border-radius:20px;',
      '  filter:drop-shadow(0 6px 22px rgba(0,0,0,.6))}',
      '.lptv-ring-label{font-family:sans-serif;font-weight:700;font-size:26px;line-height:1;',
      '  letter-spacing:-0.04em;color:#eaf2ff;user-select:none}',
      /* LOADING 文案做三色循环渐变 (与加载环同配色), 不再是一行静止灰字 */
      '.lptv-wave-tip{margin-top:4px;font-size:15px;font-family:sans-serif;',
      '  letter-spacing:.5px;color:#38bdf8;animation:lxTipHue 3.6s linear infinite}',
      '@keyframes lxTipHue{0%{color:#38bdf8}33%{color:#a78bfa}66%{color:#22d3ee}',
      '  100%{color:#38bdf8}}',
      '@keyframes lxRing{to{transform:rotate(360deg)}}',
      '@keyframes lxBreath{0%,100%{transform:translate(-50%,-50%) scale(1);opacity:.7}',
      '  50%{transform:translate(-50%,-50%) scale(1.05);opacity:1}}',
      /* 小屏/移动端: 与切台页 mobile 尺寸一致 */
      '@media (max-width:900px){',
      '  .lptv-wave-ring{width:90px;height:90px}',
      '  .lptv-wave-halo{width:78px;height:78px}',
      '  .lptv-wave-spin{width:90px;height:90px}',
      '  .lptv-wave-ring .num img{width:56px;height:56px}}',
      /* 系统开启"减少动态效果"时只停装饰性的呼吸光晕; 三色加载环必须继续旋转,
         否则等待页看起来像卡死 (智慧屏浏览器默认可能开启该设置)。 */
      '@media (prefers-reduced-motion:reduce){',
      '  .lptv-wave-halo{animation:none}}',
      ''
    ].join('\n');
    (document.head || document.documentElement).appendChild(st);

    var mask = document.createElement('div');
    mask.id = 'lptv-splash';

    /* 背景: 统一太空背景 */
    var bg = document.createElement('div');
    bg.className = 'lptv-splash-bg';
    /* 图片层叠在深蓝渐变之上: webp 解码前先显示渐变 (不黑屏), 解码后无缝显示背景。 */
    bg.style.backgroundImage = SPACE
      ? 'url("' + SPACE + '"), linear-gradient(180deg,#050b14 0%,#081527 45%,#0b2036 72%,#0d2b46 100%)'
      : 'linear-gradient(180deg,#050b14 0%,#081527 45%,#0b2036 72%,#0d2b46 100%)';
    mask.appendChild(bg);

    /* 主视觉: 三色旋转加载环 + 中心图标 + LPTV LOADING 文案 (与切台页一致)。
       始终播放加载动画覆盖官方页; quick 只决定淡出时机(首页就绪即淡出)。
       无图标时中心回退静态 LPTV 字标。 */
    var wave = document.createElement('div');
    wave.className = 'lptv-wave';
    wave.setAttribute('role', 'img');
    wave.setAttribute('aria-label', TITLE);
    var ring = document.createElement('div');
    ring.className = 'lptv-wave-ring';
    ring.innerHTML =
      '<div class="lptv-wave-halo"></div><div class="lptv-wave-spin"><svg viewBox="0 0 560 560" fill="none">' +
      '<circle cx="280" cy="280" r="250" stroke="rgba(255,255,255,.12)" stroke-width="12"/>' +
      '<circle cx="280" cy="280" r="250" stroke="#38bdf8" stroke-width="12" stroke-linecap="round" stroke-dasharray="240 1330"/>' +
      '<circle cx="280" cy="280" r="250" stroke="#a78bfa" stroke-width="12" stroke-linecap="round" stroke-dasharray="170 1330" stroke-dashoffset="-320"/>' +
      '<circle cx="280" cy="280" r="250" stroke="#22d3ee" stroke-width="12" stroke-linecap="round" stroke-dasharray="120 1330" stroke-dashoffset="-560"/>' +
      '</svg></div><div class="num"></div>';
    var num = ring.querySelector('.num');
    if (ICON) {
      var img = document.createElement('img');
      img.src = ICON;
      img.alt = TITLE;
      img.draggable = false;
      /* 图标加载失败时回退到 LPTV 字标: 否则中心只剩空白, 用户看到"logo 不可见"。 */
      img.onerror = function () {
        try {
          if (!img.parentNode) return;
          var lab = document.createElement('div');
          lab.className = 'lptv-ring-label';
          lab.textContent = 'LPTV';
          lab.setAttribute('aria-label', TITLE);
          img.parentNode.replaceChild(lab, img);
        } catch (e) {}
      };
      num.appendChild(img);
      /* 共享给 inject.js 频道切换动画复用(同一图标+配色):
         写入共享 DOM, 跨隔离世界读该节点即可取到 data URI。 */
      try {
        var holder = document.createElement('div');
        holder.id = 'lptv-icon-assets';
        holder.style.display = 'none';
        holder.setAttribute('data-icon', ICON);
        (document.head || document.documentElement).appendChild(holder);
      } catch (e) {}
    } else {
      var label = document.createElement('div');
      label.className = 'lptv-ring-label';
      label.textContent = 'LPTV';
      label.setAttribute('aria-label', TITLE);
      label.setAttribute('role', 'img');
      num.appendChild(label);
    }
    wave.appendChild(ring);
    var tip = document.createElement('div');
    tip.className = 'lptv-wave-tip';
    tip.textContent = 'LPTV LOADING ...';
    wave.appendChild(tip);
    mask.appendChild(wave);

    /* 锁定页面背景/滚动 (全覆盖), 并挂到 <html> 最稳 */
    var dEl = document.documentElement;
    if (dEl) dEl.classList.add('lptv-splash-lock');
    (dEl || document.body).appendChild(mask);
    return mask;
  }

  var mask = null;
  function onReady() {
    brandTitle();  // 官方页解析完又改过 title，这里再设一次
    // 页面 canvas 默认白会在 documentElement 出现后、splash 覆盖前的间隙画出 →
    // 白闪。先把 html/body 内联设暗（早于 splash 样式表生效），canvas 即暗。
    // !important: 官方页 CSS 可能设白底, 用 important 压住防白闪。
    try {
      if (document.documentElement) document.documentElement.style.setProperty('background', '#060d16', 'important');
      if (document.body) document.body.style.setProperty('background', '#060d16', 'important');
    } catch (e) {}
    if (!mask) { try { mask = build(); } catch (e) {} }
  }
  /* 尽早盖: 官方页首帧绘制恰发生在 DOMContentLoaded, 等它才建遮罩就晚一帧,
   * 会闪出官方页。改为 documentElement 一出现就建 —— 远早于首帧。
   * document-start 时 <html> 可能还没建, 用 rAF 轮询, 一出现立即盖 (同 pumpIcon)。 */
  function pumpSplash() {
    if (document.documentElement) onReady();
    else setTimeout(pumpSplash, 30);
  }
  try {
    if (document.documentElement) onReady();
    else requestAnimationFrame(pumpSplash);
  } catch (e) {}
  /* favicon link / title 需 head 存在 (document-start 可能还没有), 保 DOMContentLoaded */
  document.addEventListener('DOMContentLoaded', function () {
    try { brandIcon(); brandTitle(); if (!mask) onReady(); } catch (e) {}
  }, true);

  /* --- 视频真正开始播放后淡出 -------------------------------------------- */
  function videoReady() {
    var v = document.querySelector('video');
    if (!v || !v.videoWidth) return false;
    return v.readyState >= 2 && v.currentTime > 0 && !v.paused;
  }
  var t0 = Date.now();
  var splashLogged = false;
  var tipUpdated = false;
  var faded = false;
  /* 淡出: 抽成函数, 供轮询与 inject 的"首页首帧就绪"事件共用。
     关键: 首页就绪事件在主世界派发, 隔离世界监听 → 立即同步加 lptv-out class,
     合成层的 opacity 过渡先跑起来; 不再依赖 260ms 轮询 —— 官方页的阻塞脚本
     会把轮询饿死几秒, 之前启动因此停在 splash 4s+。 */
  function fadeSplash(reason, immediate) {
    if (faded || !mask) return;
    faded = true;
    try { console.log('[LPTV-splash] fade t=' + (Date.now() - t0) + 'ms (' + reason + ')'); } catch (e) {}
    var m = mask;
    mask = null;
    var beginFade = function () {
      try { m.classList.add('lptv-out'); } catch (e) {}
    };
    // immediate: 首页首帧就绪事件里同步加 class —— 官方页随后若阻塞主线程，
    // opacity 过渡已在合成层排队，启动不必等阻塞结束后的定时器。
    // 非 immediate: 等首页真正绘出一帧(两个 rAF)再淡出, 并给 xpra 编码/客户端
    // 解码留余量; quick 模式再多等 250ms 让首页内容完成首帧合成。
    var settle = immediate ? 0 : (CFG.quick ? 250 : 0);
    if (immediate) {
      beginFade();
    } else {
      setTimeout(function () {
        try { requestAnimationFrame(function () { requestAnimationFrame(beginFade); }); }
        catch (e) { beginFade(); }
      }, settle);
    }
    setTimeout(function () {
      try { if (m.parentNode) m.parentNode.removeChild(m); } catch (e) {}
      try {
        var dE = document.documentElement;
        if (dE) dE.classList.remove('lptv-splash-lock');
      } catch (e) {}
      try { var s = document.getElementById('lptv-splash-style'); if (s && s.parentNode) s.parentNode.removeChild(s); } catch (e) {}
      try { window.__lptvSplash = false; } catch (e) {}
      window.dispatchEvent(new CustomEvent('lptv:player-ready'));
    }, settle + 950);
  }
  // inject 首页首帧就绪(卡片已渲染且真正绘制) → 立即淡出 (quick 模式直达首页)。
  // window 与 document 双注册: 隔离世界与主世界的 window CustomEvent 不一定互通,
  // 但共享 DOM 的 document 事件更可能到达; 真正可靠的信号是下文的 data-lptv-home-painted
  // 属性轮询(inject 在首页绘制后置位)。事件只是即时加速路径, 二者都幂等。
  try {
    window.addEventListener('lptv:home-ready', function () {
      if (CFG.quick) fadeSplash('home-ready', true);
    });
  } catch (e) {}
  try {
    document.addEventListener('lptv:home-ready', function () {
      if (CFG.quick) fadeSplash('home-ready', true);
    });
  } catch (e) {}
  var timer = setInterval(function () {
    var el = Date.now() - t0;
    // 启动超过 8s 仍未就绪: 文案从"正在路上"切到"正在加载频道", 让等待有进展感,
    // 避免用户把静止的进度条误判成卡死。
    if (!tipUpdated && mask && el >= 8000) {
      tipUpdated = true;
      try {
        var tipEl = mask.querySelector('.lptv-wave-tip');
        if (tipEl) tipEl.textContent = '正在加载频道，请稍候...';
      } catch (e) {}
    }
    if (!splashLogged) {
      splashLogged = true;
      try {
        console.log('[LPTV-splash] tick container=' + String(window.__LPTV_IS_CONTAINER)
          + ' lptv=' + typeof window.lptv + ' smart=' + isSmartScreen());
      } catch (e) {}
    }
    // Android（__lptvBridge, iframe 模型）: 视频在跨域 iframe 内, videoReady() 查不到
    // 父页 <video>, 恒为 false; 走 MIN_MS 后淡出, 避免黑屏挂 22s。
    // quick 模式(启动直达首页): 页面 DOM 就绪(inject.js 已注入并建好首页)后
    // 短暂延迟即淡出, 不再等视频 readyState —— 直接露首页, 不播加载动画。
    var fadeNow;
    var fadeReason = 'auto';
    var fadeImmediate = false;
    if (CFG.quick) {
      // 可靠信号: inject.js 在首页卡片真正绘制(双 rAF)后于共享 DOM 置
      // data-lptv-home-painted=1。跨隔离世界读共享属性可靠(window CustomEvent 不一定)。
      // 该信号 = 首页已画到屏幕 → 立即淡出, 直接露已画好的首页, 不再露 YSP 视频黑帧。
      var painted = document.documentElement.getAttribute('data-lptv-home-painted') === '1';
      var root = document.getElementById('lptv-root');
      var homeReady = !!(root && root.getAttribute('data-state') === 'home' &&
        document.querySelector('#lptv-view-home .lv-card'));
      // 降级兜底: inject 的绘制信号未置位(异常路径), 但首页 DOM 就绪已持续 4s → 淡出,
      // 避免永卡; 12s 为最终兜底。painted 优先走即时淡出。
      if (painted) { fadeNow = true; fadeReason = 'home-ready'; fadeImmediate = true; }
      else if (homeReady && el >= 4000) { fadeNow = true; fadeReason = 'home-ready'; fadeImmediate = true; }
      else fadeNow = el >= 12000;
    } else if (window.__lptvBridge) {
      // 网页播放器 (__lptvBridge, iframe 模型): 视频在 #lptv-iframe 内, videoReady()
      // 查不到父页 <video>, 恒 false。启动首页 = 动画(logo 上下跳动)里加载央视频网站,
      // 等 iframe 把央视频页加载完 (__LPTV_YSP_READY, 由 index.html/bridge 在 iframe
      // load 时置位) 再淡出露首页 —— 此时央视频已注入, 点频道即可直接切换, 而非冷加载。
      // 不再固定 1s 淡出 (否则央视频还没注入, 首页先露、点频道才慢加载)。
      fadeNow = (window.__LPTV_YSP_READY === true && el >= MIN_MS) || el >= 8000;
    } else {
      fadeNow = (videoReady() && el >= MIN_MS) || el >= (isSmartScreen() ? MAX_MS_SMART : MAX_MS);
    }
    if (mask && fadeNow) {
      clearInterval(timer);
      fadeSplash(fadeReason, fadeImmediate);
      return;
    }
    /* 兜底：inject.js 的 15s 黑幕也会自己消失，这里不重复管理 */
  }, 260);

  /* YSP SPA 会把 document.title 改成「YSP - …」，于是远程端的窗口标题栏
   * 显示的是YSP而不是 LPTV。启动后 90s 内每 700ms 拉回 LPTV，之后交还页面。
   * （inject.js 自身不改 title，所以这里不会产生竞争。） */
  var titleTimer = setInterval(function () {
    try {
      brandIcon();  // 站点 JS 可能后加自己的 favicon，周期压回 LPTV 的
      if (document.title !== TITLE) document.title = TITLE;
    } catch (e) {}
    if (Date.now() - t0 > 90000) clearInterval(titleTimer);
  }, 300);
})();
