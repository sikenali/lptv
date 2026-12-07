/* LPTV — PC 模式注入层 (纯原生 JS, 无框架, 可移植)
 *
 * 架构 (方案C-v2, 官方画面复用):
 *   官方 yangshipin TV 播放器自带 CMG 解密 (其解码必然正确)。
 *   我们不再自建 Hls/解密, 而是:
 *     - 复用官方 video 元素: 强制铺满视口 (position:fixed; z 2147483001)
 *       (已实测: 修改 video 元素几何 不触发 CMG 黑帧检测; 注意: ".tv-home-list"
 *        等页面 UI 元素仍必须保持零改动)
 *     - 自建 UI 覆盖层 #lptv-root (z 2147483002, 透明) 承载 OSD/频道面板/设置/黑帧看门狗
 *   多端移植: 本文件即全部前端。壳层只需 加载官方页 + 注入本文件
 *     + (可选) lptv.setChannels()/lptv.boot()
 */

(function () {
  if (window.__lptv) return;

  var LS_KEY = "lptv.cfg.v3";
  var DEFAULT_CFG = {
    volume: 1,
    muted: false,
    maxQuality: true,        // 默认强制官方播放器最高画质
    fit: "cover",            // contain: 完整画面(黑边) | cover: 铺满(裁剪) | fill: 拉伸铺满(变形不裁切)
                             // 默认 cover：智慧屏/桌面全屏均铺满无黑边（用户可在设置改回"完整画面"）
    blackRecovery: true,     // 黑帧自动恢复 (恒开, 不再提供开关)
    autoHide: 3500,
    resumeLast: true,        // 启动恢复最后播放频道
    autoPlayOnLaunch: false, // 启动自动播放上次频道
    clickFullscreen: false,  // 点击频道默认全屏播放
    epgBooks: {},            // 节目预约: key = pid|ymd|s0
    favs: []                 // 收藏频道 pid 列表 (按收藏时间排序)
  };

  var lptv = window.__lptv = {
    playUrl: "",
    currentPid: "",
    channels: [],
    logoCache: {},           // pid -> data URI (懒加载, 首次渲染时按需获取)
    testcardSrc: "",         // PM5544 测试卡 data URI (频道下架/地址变更时覆盖)
    channelDown: "",         // '' | 'delisted' | 'changed' (仅当前频道)
    channelDownUntil: 0,     // 'changed' 提示的最短展示截止时间
    video: null,             // 官方 video 元素 (我们复用的画面源)
    currentHls: null,        // 官方 Hls 实例 (画质控制用)
    darkCount: 0,
    digits: "",
    devHidden: false,
    _lastLoad: 0,
    _loadedPid: "",
    _autoplayPending: false,
    epg: { cache: {} },
    _dbg: [],
    ui: {}
  };

  var cfg = loadCfg();
  lptv.cfg = cfg;   // 调试/测试可读配置 (含 epgBooks/favs)
  if (!cfg.epgBooks || typeof cfg.epgBooks !== "object") cfg.epgBooks = {};
  // 清理过期预约: 只保留昨天及之后 (日期面板范围 -1..3)。否则很久以前的预约键会
  // 一直留在配置里, 统计/铃铛口径容易被历史数据污染。
  (function prunePastBooks() {
    var minYmd = epgYmdOf(-1);
    var changed = false;
    for (var k in cfg.epgBooks) {
      if (!cfg.epgBooks.hasOwnProperty(k)) continue;
      var parts = String(k).split("|");
      if (parts.length !== 3 || !/^\d{8}$/.test(parts[1]) || parts[1] < minYmd) {
        delete cfg.epgBooks[k]; changed = true;
      }
    }
    if (changed) saveCfg();
  })();
  // 迁移: 旧版自动播放策略兜底会把 muted=true 写进配置, 导致之后每次启动/切台
  // 都默认静音 (智慧屏反馈)。升级到本版本时清除一次; 用户若确实要静音再按 M。
  if ((cfg._v || 0) < 4) {
    cfg._v = 4;
    if (cfg.muted) cfg.muted = false;
    saveCfg();
  }

  /* 启动黑幕: 兜底在壳层 show() 之前页面已渲染时, 也不闪出官方页;
     官方画面开始播放后自动淡出 */
  try { if (document.body) bootmask(); } catch (e) {}
  // 深色底衬尽早建: 启动黑幕/启动动画淡出时官方页可能仍是白色加载背景,
  // 底衬(z 2147483000)盖住 → 淡出直接露深色而非白闪。APK(iframe 模型)跳过
  // (早期 iframe 未解析, 用 __lptvBridge 判 APK), 否则会盖住 iframe 视频。
  try { if (!window.__lptvBridge && document.documentElement) ensureCover(); } catch (e) {}

  function loadCfg() {
    var c;
    try {
      c = Object.assign({}, DEFAULT_CFG, JSON.parse(localStorage.getItem(LS_KEY) || "{}"));
    } catch (e) { c = Object.assign({}, DEFAULT_CFG); }
    // 智慧屏默认铺满（无黑边）：旧的 contain 只是历史默认值，非用户显式选择，
    // 迁移到 cover（尊重 fill/cover 显式选择）。桌面保持用户原设置。
    if (isTv() && c.fit === "contain") c.fit = "cover";
    return c;
  }
  function saveCfg() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(cfg)); } catch (e) {}
  }


  /* ---- Python 侧持久化状态 (pywebview 默认 private_mode, localStorage 不跨启动) ---- */
  function pyApi() {
    return window.lptv ? window.lptv : null;
  }
  var _statePushT = null, _statePending = null;
  function pyStatePush(patch) {
    _statePending = Object.assign(_statePending || {}, patch);
    clearTimeout(_statePushT);
    _statePushT = setTimeout(function () {
      var p = _statePending; _statePending = null;
      var api = pyApi();
      if (api && api.set_ui_state) {
        try { api.set_ui_state(JSON.stringify(p)); } catch (e) {}
      }
    }, 800);  // 节流
  }

  function bootmask() {
    if (!document.documentElement) return;
    if (document.getElementById("lptv-bootmask")) return;
    var icon = window.__LPTV_ICON_SRC || "";
    var st = el("style", { id: "lptv-bootmask-style" });
    // 与 splash.js 同一套品牌等待视觉(首页天际线背景 + 三色旋转加载环), 避免
    // "品牌 splash → 纯黑转圈 → 首页"的视觉断层; splash 兜底淡出或 reload 无 splash 时都无缝。
    st.textContent =
      "#lptv-bootmask{position:fixed;inset:0;background:rgba(6,13,22,1);z-index:2147483003;" +
      "display:flex;align-items:center;justify-content:center;flex-direction:column;gap:18px}\n" +
      "#lptv-bootmask .lptv-bmask-bg{position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:0}\n" +
      "#lptv-bootmask .lptv-bmask-bg svg{position:absolute;left:0;bottom:0;width:100%;height:100%;display:block}\n" +
      "#lptv-bootmask .lptv-bmask-bg::after{content:\"\";position:absolute;inset:0;" +
      "background:rgba(6,10,18,.45)}\n" +
      "#lptv-bootmask .sky-back{fill:#1a3c60}\n" +
      "#lptv-bootmask .sky-mid{fill:#0a1726}\n" +
      "#lptv-bootmask .sky-front{fill:#234a70}\n" +
      "#lptv-bootmask .lptv-bmask-ring{width:180px;height:180px;position:relative;z-index:1}\n" +
      "#lptv-bootmask .lptv-bmask-halo{position:absolute;left:50%;top:50%;width:180px;height:180px;" +
      "transform:translate(-50%,-50%);border-radius:50%;background:rgba(56,189,248,.05);" +
      "border:1px solid rgba(255,255,255,.06);animation:lptvbmaskbreath 3.2s ease-in-out infinite}\n" +
      "#lptv-bootmask .lptv-bmask-spin{position:absolute;inset:0;width:180px;height:180px;" +
      "transform-origin:center;will-change:transform;animation:lptvbmaskring 1.6s linear infinite}\n" +
      "#lptv-bootmask .lptv-bmask-ring svg{display:block;width:100%;height:100%;transform:rotate(-90deg)}\n" +
      "#lptv-bootmask .lptv-bmask-ring .num{position:absolute;inset:0;display:flex;" +
      "align-items:center;justify-content:center}\n" +
      "#lptv-bootmask .lptv-bmask-ring .num img{width:44px;height:44px;object-fit:contain;" +
      "border-radius:22px;filter:drop-shadow(0 6px 22px rgba(0,0,0,.6))}\n" +
      "#lptv-bootmask .lptv-bmask-tip{position:relative;z-index:1;font-size:15px;font-family:sans-serif;" +
      "color:rgba(255,255,255,.55);letter-spacing:.5px}\n" +
      "@media (max-width:900px){#lptv-bootmask .lptv-bmask-ring{width:90px;height:90px}" +
      "#lptv-bootmask .lptv-bmask-halo{width:78px;height:78px}" +
      "#lptv-bootmask .lptv-bmask-spin{width:90px;height:90px}" +
      "#lptv-bootmask .lptv-bmask-ring .num img{width:52px;height:52px}}\n" +
      "@keyframes lptvbmaskring{to{transform:rotate(360deg)}}\n" +
      "@keyframes lptvbmaskbreath{0%,100%{transform:translate(-50%,-50%) scale(1);opacity:.7}" +
      "50%{transform:translate(-50%,-50%) scale(1.05);opacity:1}}\n" +
      "@media (prefers-reduced-motion:reduce){#lptv-bootmask .lptv-bmask-spin," +
      "#lptv-bootmask .lptv-bmask-halo{animation:none}}";
    (document.head || document.documentElement).appendChild(st);
    var m = el("div", { id: "lptv-bootmask" });
    var bg = el("div", { class: "lptv-bmask-bg", html: _skylineSvg() });
    m.appendChild(bg);
    var ring = el("div", { class: "lptv-bmask-ring", html:
      '<div class="lptv-bmask-halo"></div><div class="lptv-bmask-spin"><svg viewBox="0 0 560 560" fill="none">' +
      '<circle cx="280" cy="280" r="250" stroke="rgba(255,255,255,.12)" stroke-width="12"/>' +
      '<circle cx="280" cy="280" r="250" stroke="#38bdf8" stroke-width="12" stroke-linecap="round" stroke-dasharray="240 1330"/>' +
      '<circle cx="280" cy="280" r="250" stroke="#a78bfa" stroke-width="12" stroke-linecap="round" stroke-dasharray="170 1330" stroke-dashoffset="-320"/>' +
      '<circle cx="280" cy="280" r="250" stroke="#22d3ee" stroke-width="12" stroke-linecap="round" stroke-dasharray="120 1330" stroke-dashoffset="-560"/>' +
      '</svg></div><div class="num"></div>' });
    var num = ring.querySelector(".num");
    if (icon) num.appendChild(el("img", { src: icon, alt: "LPTV" }));
    m.appendChild(ring);
    m.appendChild(el("div", { class: "lptv-bmask-tip", text: "LPTV LOADING ..." }));
    // 8s 后文案切换: 与 splash.js 一致, 长时间启动时让等待有进展感。
    setTimeout(function () {
      try {
        var t = document.querySelector("#lptv-bootmask .lptv-bmask-tip");
        if (t) t.textContent = "正在加载频道，请稍候...";
      } catch (e) {}
    }, 8000);
    (document.body || document.documentElement).appendChild(m);
    // 独立兜底: boot() 后续任何一步抛异常、或根本没跑到末尾的
    // setTimeout(removeBootmask), 黑幕也不能永久停留在"LPTV LOADING ..."。
    // (此前 boot 抛错 → 15s 兜底计时器永远不建 → 用户看到永久卡启动动画)
    setTimeout(removeBootmask, 20000);
  }
  function removeBootmask() {
    var m = document.getElementById("lptv-bootmask");
    var st = document.getElementById("lptv-bootmask-style");
    if (m) {
      try { m.style.transition = "opacity .6s"; m.style.opacity = "0"; } catch (e) {}
      setTimeout(function () { if (m.parentNode) m.parentNode.removeChild(m); }, 700);
    }
    if (st) setTimeout(function () { if (st.parentNode) st.parentNode.removeChild(st); }, 800);
  }

  /* ================= Hook: 拦截 get_live_info → playUrl ================= */

  var OrigOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var u = String(url || "");
    if (u.indexOf("get_live_info") >= 0) {
      this.addEventListener("load", function () {
        try {
          var d = JSON.parse(this.responseText).data;
          if (d && d.iretcode === 0 && d.playurl) onPlayUrl(d.playurl);
        } catch (e) {}
      });
    }
    // 节目单: 官方切台时按真实 pid 抓 capi EPG (protobuf), 我们顺势缓存
    // 注意: 必须从 URL 提取真实 ymd 传入 epgStore, 否则官方浏览未来日期时
    // 会把未来节目单写进"今天"键, 导致点回今天仍显示未来节目 (已修复的历史 bug)
    if (u.indexOf("/api/yspepg/program/") >= 0) {
      this.addEventListener("load", function () {
        try {
          if (this.responseType !== "arraybuffer") return;
          var m2 = String(this.responseURL || url).match(/program\/(\d+)\/(\d{8})/);
          if (m2) {
            var progs = parseEpg(this.response);
            if (progs.length) epgStore(m2[1], progs, m2[2]);
          }
        } catch (e) {}
      });
    }
    return OrigOpen.apply(this, arguments);
  };

  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function () {
      var url = arguments[0] && String(arguments[0]);
      var p = origFetch.apply(this, arguments);
      if (url && url.indexOf("get_live_info") >= 0) {
        p.then(function (r) {
          return r.clone().json().then(function (d) {
            var dd = d && d.data;
            if (dd && dd.iretcode === 0 && dd.playurl) onPlayUrl(dd.playurl);
          }).catch(function () {});
        });
      }
      return p;
    };
  }

  function pidFromUrl(u) {
    var m = String(u).match(/[?&]pid=(\d+)/);
    return m ? m[1] : "";
  }

  function onPlayUrl(url) {
    var pid = pidFromUrl(url);
    // 入口=首页且未开自动播放时，官方 TV 首页也会自动起播默认频道(实测 CCTV-1)。
    // 此时不要把它记成"当前频道"(否则首页出现"正在播放"焦点)，也不更新 lastPid；
    // 用户点卡片后 switchChannel 会清掉该标记并正常起播。
    if (lptv._suppressAutoplay && uiState === "home") {
      dbg("startup pu suppressed pid=" + pid);
      return;
    }
    if (pid) {
      // 防过期响应: 切台后短时间内, 旧频道的 straggler 响应不得回写状态
      // (启动时官方页的旧请求/切台重试的迟到响应会把 lastPid 污染回上一个台)
      if (lptv._pidBefore && pid === lptv._pidBefore &&
          Date.now() - (lptv._switchAt || 0) < 6000) {
        dbg("stale pu ignored: " + pid);
        return;
      }
      // 收割的频道先用合成 pid(x...)占位, 收到官网真实 pid 后替换, 保持身份稳定
      if (lptv.currentPid && String(lptv.currentPid).charAt(0) === "x") {
        var ch = lptv.channels.find(function (c) { return c.pid === lptv.currentPid; });
        if (ch) ch.pid = pid;
      }
      lptv.currentPid = pid;
    }
    // 记忆最后播放频道 (含启动首台)
    if (pid && /^\d+$/.test(String(pid))) {
      cfg.lastPid = pid;
      saveCfg();
      pyStatePush({ lastPid: pid });  // 跨启动持久化
    }
    markActive();
    if (url === lptv.playUrl) return;
    lptv.playUrl = url;
    lptv._loadedPid = pid || lptv._loadedPid;
    dbg("pu:" + url.slice(0, 30));
    // 换流地址已确认变化 → 交给切台状态机按“视频真正可播”收尾。
    // 不能在这里直接 enterPlaying：playurl 到位只代表拿到地址，画面还要等
    // loadeddata；直接跳播放界面会截断注水动画，露出未就绪的黑屏。
    if (uiState === "switching") finishSwitching();
  }

  function dbg(s) {
    lptv._dbg.push(((new Date()).getTime() % 100000) + " " + s);
    if (lptv._dbg.length > 30) lptv._dbg.shift();
  }

  /* ================= 官方视频元素 (画面源) ================= */

  function acquireOfficial() {
    var list = document.querySelectorAll("video");
    var cand = null;
    var old = (_sw && _sw.oldVideo) || null;
    // 优先认"真正有画面"的视频元素（videoWidth>0），再取内在分辨率最大的：
    // 官方页可能同时存在隐藏的预载/预览 video，也有 videoWidth；若按布局尺寸选，
    // 可能选中隐藏元素，把隐藏画面铺满全屏，而真正在播的 video 仍留在官方布局里
    // → 两层画面叠在一起（用户反馈"类似双层的显示"）。布局可见性只作为兜底/同分
    // 时的辅助，不能让一个没有画面的预览元素压过有画面的主流。
    var bestFrame = null, bestVis = null, first = null;
    for (var i = 0; i < list.length; i++) {
      var v = list[i];
      // 切台期间优先认新元素: 官方换台可能新建 <video>，旧元素还留着上一路画面；
      // 若继续认旧元素，会把旧画面当成新台已就绪 (或永远等不到新元素的 loadeddata)。
      if (uiState === "switching" && old && v === old && list.length > 1) continue;
      if (!first) first = v;
      var vis = (v.offsetWidth > 0 && v.offsetHeight > 0) || v.style.display !== 'none';
      if (v.videoWidth > 0) {
        if (!bestFrame || v.videoWidth > bestFrame.videoWidth ||
            (v.videoWidth === bestFrame.videoWidth && vis)) bestFrame = v;
      }
      if (vis && (!bestVis || v.videoWidth > bestVis.videoWidth)) bestVis = v;
    }
    cand = bestFrame || bestVis || first;
    if (!cand) return;
    // 只让当前画面源可见: 官方换台/预载可能同时存在多个 <video>，未被我们铺满的
    // 其它元素仍按官方布局渲染，会形成第二层画面。隐藏它们（不影响解码/播放），
    // 切台时旧元素被隐藏也由切换遮罩盖住，无黑屏风险。
    var hiddenInactive = 0;
    for (var j = 0; j < list.length; j++) {
      var vv = list[j];
      var wantVis = (vv === cand) ? "visible" : "hidden";
      try {
        if (vv.style.getPropertyValue("visibility") !== wantVis ||
            vv.style.getPropertyPriority("visibility") !== "important") {
          vv.style.setProperty("visibility", wantVis, "important");
          if (wantVis === "hidden") hiddenInactive++;
        }
        if (!vv.style.getPropertyValue("pointer-events")) {
          vv.style.setProperty("pointer-events", "none", "important");
        }
      } catch (e) {}
    }
    if (hiddenInactive) {
      console.log("[LPTV-video] hide " + hiddenInactive + " inactive video(s), active index=" +
        Array.prototype.indexOf.call(list, cand) + " total=" + list.length);
    }
    if (cand !== lptv.video) {
      dbg("ov=" + (cand === lptv.video ? "same" : "acquire"));
      lptv.video = cand;
      // 入口不自动播放: 官方首页可能已经在播默认频道，认到元素后立即暂停。
      if (lptv._suppressAutoplay && uiState === "home" && !cand.paused) {
        try { cand.pause(); } catch (e) {}
        lptv._autoplayPending = false;
      }
      // 官方换台会替换 <video> 元素 → 事件必须跟着元素重新绑定。
      // 此前只在首次 acquire 时绑定 (_ovBound)，换台新建元素后收不到
      // loadeddata/playing，切换态永远等不到进入播放态 (桌面点频道卡在注水动画)。
      bindVideoEvents();
      styleOfficial();
    }
  }

  var _lastStyledVideo = null;
  var _lastStyleKey = null;
  function styleOfficial() {
    var v = lptv.video;
    if (!v) return;
    // 视频按渲染器视口(100vw/100vh)铺满——即用户实际可见区域, 保证视频以原生比例清晰显示。
    // 此前用 main 进程 getBounds()(__lptvWinW/H) 铺满, 但 xpra 下窗口边界可能大于视口
    // (viewport 未同步), 导致视频被放大裁剪 → 画面变糊 (用户反馈"不如以前清晰")。
    // 故回归视口尺寸; 同时把窗口/视口几何落盘(geo log)以便核对两者是否一致。
    // 视频始终铺满当前窗口/视口（智慧屏=整屏；CDE 窗口=窗口尺寸含最大化）。
    // 不再按视口尺寸钳到 1280x720（会误伤视口>1280x720 的智慧屏 → 显示不全）。
    // CDE 最大化铺满会增大 xpra 编码量（1920x1080 vs 1280x720），若回顿挫后续在
    // 帧率/quality 侧平衡。
    var vw = window.innerWidth || 1280, vh = window.innerHeight || 720;
    var vW = vw, vH = vh, vL = 0, vT = 0;
    var key = vW + "x" + vH + "@" + vL + "," + vT + "|" + cfg.fit;
    // 值未变化不重写: 保活每 3s 调 styleOfficial, 若无条件 setProperty 即使值相同
    // 也触发 style 失效 → 重排/重绘 → xpra 捕获差异重编码 → 周期性卡顿。仅在
    // video 元素变化(官方换台替换 <video>)或尺寸/fit 变化时重写。
    if (v === _lastStyledVideo && key === _lastStyleKey) return;
    _lastStyledVideo = v;
    _lastStyleKey = key;
    v.style.setProperty("position", "fixed", "important");
    v.style.setProperty("left", vL + "px", "important");
    v.style.setProperty("top", vT + "px", "important");
    v.style.setProperty("right", "auto", "important");
    v.style.setProperty("bottom", "auto", "important");
    v.style.setProperty("width", vW + "px", "important");
    v.style.setProperty("height", vH + "px", "important");
    // 官方播放器可能对 video 本身施加 transform（缩放/位移/镜像）做自适应；这会
    // 让我们的铺满样式变成"偏移的第二层画面"。强制归零，只保留宽高/object-fit。
    v.style.setProperty("transform", "none", "important");
    v.style.setProperty("z-index", "2147483001", "important");
    v.style.setProperty("object-fit", cfg.fit === "cover" ? "cover" : (cfg.fit === "fill" ? "fill" : "contain"), "important");
    v.style.setProperty("background", "#000", "important");
    v.style.setProperty("max-width", "none", "important");
    v.style.setProperty("max-height", "none", "important");
    v.style.setProperty("margin", "0", "important");
    // 去毛边: 视频无圆角/描边/阴影, 紧贴窗口边缘不留缝隙
    v.style.setProperty("border-radius", "0", "important");
    v.style.setProperty("border", "none", "important");
    v.style.setProperty("outline", "none", "important");
    v.style.setProperty("box-shadow", "none", "important");
    // ---- 画面几何诊断（每次换视频元素打一次，区分"cover没生效/样式错元素/区域非16:9"）----
    try {
      var vw = window.innerWidth, vh = window.innerHeight;
      var iw = v.videoWidth, ih = v.videoHeight;
      var bw = v.clientWidth, bh = v.clientHeight;
      var oFit = v.style.getPropertyValue("object-fit") || (getComputedStyle(v).objectFit || "");
      console.log("[LPTV-geo] vw=" + vw + " vh=" + vh
        + " intrinsic=" + iw + "x" + ih + " box=" + bw + "x" + bh
        + " fit=" + cfg.fit + " applied=" + oFit
        + " viewAspect=" + (vh ? (vw / vh).toFixed(3) : "-")
        + " vidAspect=" + (ih ? (iw / ih).toFixed(3) : "-"));
    } catch (e) {}
  }

  function bindVideoEvents() {
    var v = lptv.video;
    if (!v || v.__lptvBound) return;
    v.__lptvBound = true;
    v.addEventListener("loadeddata", function () {
      if (v !== lptv.video) return;   // 旧元素迟到的事件不得推进切台
      if (_streamLoadT) hideStreamLoading();   // 早交接后帧已到, 收起加载提示
      else if (_streamLoadDelayT) clearStreamLoadDelay();
      // 切换就绪 -> 播放态 (设计稿状态2/3)。只有确认事件来自新流才收切换页,
      // 避免旧流 loadeddata/playing 迟到把切换动画提前撤掉 (露黑屏)。
      if (uiState === "switching" && swStreamIsNew(_sw && _sw.pid)) {
        if (_sw) _sw.forceReady = true;
        finishSwitching();
      }
      updateQualityBadge();
    });
    // 视频内在分辨率变化(官方换流/换台)时刷新画质标签
    v.addEventListener("resize", function () { updateQualityBadge(); });
    v.addEventListener("waiting", function () { dbg("vwaiting t=" + Math.floor(v.currentTime)); markSwStreamEvent(); });
    v.addEventListener("stalled", function () { dbg("vstalled"); markSwStreamEvent(); });
    // 官方换流证据(不依赖 src/element 身份): MSE 复用同一 <video>/同一 blob URL 时,
    // src 不变、readyState 也可能不掉, 只看 src 会误判"没换流"→ 切换页挂到看门狗。
    // 播放器真正换流/重置缓冲时会发这些事件, 记下来作为"新流已开始"的证据。
    v.addEventListener("seeking", function () { markSwStreamEvent(); });
    v.addEventListener("emptied", function () { markSwStreamEvent(); });
    v.addEventListener("loadedmetadata", function () { markSwStreamEvent(); });
    // 官方播放器切台时会重置音量为默认(50%) -> 强制回到用户设置的音量。
    // 自动播放策略/官方播放器也可能把元素静音: 用户未静音时必须恢复出声
    // (智慧屏上官方播放器常以 muted 起播, 只同步 volume 不够)。
    v.addEventListener("volumechange", function () {
      if (lptv._volLock || !cfg) return;
      // 移动端用手机系统媒体音量：不做元素音量锁定，固定 1.0/不静音。
      if (IS_MOBILE) return;
      if (!audioMuted() && v.muted) {
        lptv._volLock = true;
        v.muted = false;
        setTimeout(function () { lptv._volLock = false; }, 50);
        dbg("unmute-enforce");
        return;
      }
      if (audioMuted()) return;
      var want = cfg.volume != null ? cfg.volume : 1;
      if (Math.abs(v.volume - want) > 0.02) {
        lptv._volLock = true;
        v.volume = want;
        setTimeout(function () { lptv._volLock = false; }, 50);
        dbg("volock " + Math.round(v.volume * 100) + "->" + Math.round(want * 100));
      }
    });
    v.addEventListener("playing", function () {
      lptv._resumes = 0;
      if (v !== lptv.video) return;
      if (_streamLoadT) hideStreamLoading();   // 早交接后新流已起播, 收起加载提示
      else if (_streamLoadDelayT) clearStreamLoadDelay();
      // 入口不自动播放: 官方首页自动起播默认频道 → 立刻暂停，保持首页无焦点。
      if (lptv._suppressAutoplay && uiState === "home") {
        lptv._autoplayPending = false;
        try { v.pause(); } catch (e) {}
        return;
      }
      // 黑幕淡出前确保深色底衬在场: 首启时官方页可能仍是白色加载背景,
      // 黑幕(0.6s 淡出)若直接露白底 → 白闪。底衬盖住白底, 淡出露深色。
      ensureCover();
      // 首页未就绪前不要撤黑幕: 官方页可能已经自动播放, 此时撤掉会露出央视频原页。
      // 首页渲染完成后由 initChannels 统一撤黑幕。
      if (lptv._homeReady) removeBootmask();  // 官方画面已开始 -> 淡出启动黑幕
      dbg("vplaying t=" + Math.floor(v.currentTime));
      if (IS_MOBILE) {
        // 手机系统音量接管：元素固定满音量/不静音，不写 cfg。
        if (v.muted) { try { v.muted = false; } catch (e) {} }
        if (v.volume !== 1) v.volume = 1;
      } else if (!audioMuted()) {
        if (v.muted) { try { v.muted = false; } catch (e) {} }
        var wantVol = cfg.volume != null ? cfg.volume : 1;
        if (v.volume !== wantVol) v.volume = wantVol;
      }
      // 仅从切换态进播放态; 不从 home 强制切走 (入口=首页, 点卡片才播),
      // 避免外壳自动播放的 playing 事件把用户从首页拽进播放界面。
      if (uiState === "switching" && swStreamIsNew(_sw && _sw.pid)) {
        if (_sw) _sw.forceReady = true;
        finishSwitching();
      }
      // 软解环境延迟锁最高画质: 首帧已起播, 稍后切到最高档(不影响换台首帧速度)
      if (cfg.maxQuality && lptv._maxQInst) {
        var mq = lptv._maxQInst;
        lptv._maxQInst = null;
        clearTimeout(lptv._maxQT);
        lptv._maxQT = setTimeout(function () { applyMaxQuality(mq); }, 800);
      }
    });
    v.addEventListener("pause", function () { dbg("vpause t=" + Math.floor(v.currentTime)); handleExternalPause(); });
    v.addEventListener("error", function () {
      if (v !== lptv.video) return;
      dbg("verror " + (v.error && v.error.code));
      if (uiState === "switching") { if (_sw) _sw.forceReady = true; finishSwitching(); }
    });
  }

  var _resumeT = null;
  function handleExternalPause() {
    var v = lptv.video;
    if (!lptv._autoplayPending || !v) return;
    if (!(v.readyState >= 2 && v.videoWidth)) return;
    if (lptv._resumes > 12) return;
    clearTimeout(_resumeT);
    _resumeT = setTimeout(function () {
      if (lptv._autoplayPending && v.paused && v.readyState >= 2 && v.videoWidth) {
        lptv._resumes = (lptv._resumes || 0) + 1;
        dbg("vresume #" + lptv._resumes);
        tryPlay();
      }
    }, 400);
  }

  function audioMuted() {
    // 用户主动静音 或 首页静音模式 (回首页继续播放但静音, 点频道进入播放时解除)
    return !!(cfg.muted || lptv._homeMuted);
  }

  function tryPlay() {
    var v = lptv.video;
    if (!v) return;
    if (IS_MOBILE) {
      // 手机系统音量接管：元素固定满音量/不静音，不写 cfg。
      v.volume = 1;
      v.muted = false;
    } else {
      v.volume = cfg.volume;
      v.muted = audioMuted();
    }
    var p = v.play();
    if (p && p.catch) {
      p.catch(function () {
        dbg("tryPlay reject (policy)");
        // 自动播放策略拒绝有声播放: 先静音起播, 起播后恢复用户设置的声音。
        // 不能把 muted 写进 cfg —— 否则一次策略拒绝会让之后每次启动/切台都
        // 默认静音 (智慧屏反馈的"打开/切台默认静音"根因)。
        lptv._volLock = true;
        v.muted = true;
        var p2 = v.play();
        if (p2 && p2.then) {
          p2.then(function () {
            lptv._volLock = false;
            if (IS_MOBILE || !audioMuted()) { try { v.muted = false; } catch (e) {} }
            if (IS_MOBILE) { try { v.volume = 1; } catch (e) {} }
          }).catch(function () { lptv._volLock = false; dbg("tryPlay2 reject"); });
        } else if (p2 && p2.catch) {
          p2.catch(function () { lptv._volLock = false; dbg("tryPlay2 reject"); });
        } else {
          lptv._volLock = false;
        }
      });
    } else {
      dbg("tryPlay ok");
    }
  }

  /* ================= 画质: 复用官方 Hls 实例, 默认强制最高 ================= */

  function installHlsHooks() {
    if (!window.Hls || window.Hls.__lptvBoosted) return;
    window.Hls.__lptvBoosted = true;
    var origLoad = window.Hls.prototype.loadSource;
    window.Hls.prototype.loadSource = function (url) {
      lptv.currentHls = this;
      dbg("hls: source " + String(url).slice(0, 30));
      // 增大直播缓冲以吸收源/网络抖动，消除"2s 停顿"。
      // 实测(lptv.video.log)：直播流每 ~2min 一次 `waiting`→`playing`(0.5~6s) + 掉帧
      // 60~73 帧 —— 这是 HLS 直播缓冲过小(默认 liveSyncDurationCount=3≈6s)，源一有
      // 瞬时抖动(网络/CDN 波动)缓冲就下溢 → 停顿。加大缓冲让播放器持有更多数据，
      // 抖动被缓冲吸收而不打断播放。代价：延迟增加几秒~十几秒(直播可接受)，换来平滑。
      try {
        var c = this.config || {};
        c.maxBufferLength = Math.max(c.maxBufferLength || 0, 60);
        c.liveSyncDurationCount = Math.max(c.liveSyncDurationCount || 0, 8);
        if (typeof c.liveMaxLatencyDurationCount === 'number' && isFinite(c.liveMaxLatencyDurationCount) && c.liveMaxLatencyDurationCount < 30) {
          c.liveMaxLatencyDurationCount = 30;
        }
      } catch (e) {}
      // 软件解码/软合成环境: 不在 loadSource 立刻锁最高码率档, 让 ABR 先用较低
      // 码率把首帧/首段解出来(换台更快); 画面真正起播后再锁最高档。硬件解码环境
      // (Windows 客户端等)保持原来的立即锁最高档。
      if (cfg.maxQuality) {
        var softQ = (window.__LPTV_SOFTWARE_GPU === true) ||
          (window.__LPTV_ENV && window.__LPTV_ENV.softwareGpu === true) ||
          IS_CONTAINER_ENV === true || isTv();
        if (softQ) lptv._maxQInst = this;
        else applyMaxQuality(this);
      }
      return origLoad.apply(this, arguments);
    };
  }

  function applyMaxQuality(inst) {
    if (!inst || !cfg.maxQuality) return;
    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      var done = false;
      try {
        var lv = inst.levels;
        if (lv && lv.length) {
          var mx = 0;
          for (var i = 1; i < lv.length; i++) {
            if (lv[i].bitrate > lv[mx].bitrate) mx = i;
          }
          try { if (inst.currentLevel !== mx) inst.currentLevel = mx; } catch (e) {}
          done = tries >= 4;  // 多敲几次, 防页面 ABR/选择后回落
        } else if (tries >= 15) {
          done = true;
        }
      } catch (e) { done = tries >= 15; }
      if (done) clearInterval(timer);
    }, 500);
  }

  function setQuality() {
    var inst = lptv.currentHls;
    if (!inst) return;
    if (cfg.maxQuality) applyMaxQuality(inst);
    else {
      try {
        if (inst.currentLevel > -1) inst.currentLevel = -1;
        inst.autoLevelEnabled = true;
        inst.loadLevel = -1;
      } catch (e) {}
    }
  }

  /* 低频保活: 官方元素被替换/样式复位时重铺; 窗口 resize 后官方可能改回样式;
   异常暂停时恢复 */
  setInterval(function () {
    // 提前注入(dom-ready)时官方 SPA 可能尚未挂载/后续重渲染, 若 #lptv-root 被
    // 清出文档则重新挂到 body, 保证覆盖层不因提前注入而丢失。
    // 提前注入时 root 可能挂在 <html> 上(此时还没有 <body>); 只认整棵文档树,
    // 不因 body 后出现就把 root 搬一次(搬家会闪一帧)。
    if (lptv.ui && lptv.ui.root && !document.documentElement.contains(lptv.ui.root)) {
      try { (document.body || document.documentElement).appendChild(lptv.ui.root); } catch (e) {}
    }
    ensureCover();
    acquireOfficial();
    styleOfficial();
    var v = lptv.video;
    if (!v) return;
    if (v.paused && lptv._autoplayPending && v.readyState >= 2 && v.videoWidth &&
        (lptv._resumes || 0) < 12) {
      dbg("wkr " + Math.floor(v.currentTime));
      tryPlay();
    }
  }, 3000);

  /* ================= 黑帧看门狗 ================= */

  var wcanvas = document.createElement("canvas");
  wcanvas.width = 48; wcanvas.height = 27;
  // GPU 后备画布 + getImageData 回读(上次流畅路径)。不用 willReadFrequently:
  // 盒子弱核/软件合成下 CPU 画布每次 drawImage(video) 要读视频帧, 更吃 CPU → 卡顿。
  var wctx = wcanvas.getContext("2d");

  setInterval(function () {
    var v = lptv.video;
    // 切台加载期间画面还没稳定: 不参与黑帧判定, 否则新流起播前的黑帧会触发
    // recoverBlack() → 又切一次台 → 切换页被重置, 表现为"卡在切换圆圈"。
    if (uiState === "switching") { lptv.darkCount = 0; return; }
    // 频道下架/地址变更测试卡期间不判黑帧: 旧地址死流本就是黑的, 让测试卡
    // 保持, 不要触发 recoverBlack 反复重切 (会打断用户切台)。
    if (lptv.channelDown) { lptv.darkCount = 0; return; }
    if (!v || v.paused || v.readyState < 2 || !v.videoWidth) return;
    try {
      wctx.drawImage(v, 0, 0, 48, 27);
      var d = wctx.getImageData(0, 0, 48, 27).data;
      var sum = 0, n = d.length / 4;
      for (var i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
      var avg = sum / (n * 3);
      if (avg < 12) {
        lptv.darkCount++;
        if (lptv.darkCount >= 3) recoverBlack();  // 恒开 (设置中不再提供开关)
      } else {
        lptv.darkCount = 0;
      }
    } catch (e) {}
  }, 8000);

  function recoverBlack() {
    lptv.darkCount = 0;
    // 版权受限台本身就是黑屏: 重切同一台没有意义, 只保留提示卡片 (用户可手动换台)。
    if (lptv.signalBlocked) return;
    // 频道下架/地址变更测试卡期间同理: 不自动重切, 让用户自己选台。
    if (lptv.channelDown) return;
    var v = lptv.video;
    if (v) {
      if (v.paused) { var p = v.play(); if (p && p.catch) p.catch(function(){}); }
    }
    switchChannel(lptv.currentPid);
  }

  /* ================= 版权限制提示 =================
     央视频部分频道 (体育赛事等) 会因版权只显示黑屏 + 一句"应版权方要求, 暂停提供
     信号"。官方提示层常被全屏 video 盖住, 用户只看到纯黑屏。这里读取官方页文本,
     命中提示语时在顶层 UI 显示说明卡片, 并暂停黑帧/卡死看门狗的重切, 避免反复
     切同一个受限台。 */
  function _textHasCopyright(body) {
    if (!body) return false;
    var txt = "";
    var w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, null, false);
    var n;
    while ((n = w.nextNode())) {
      var v = n.nodeValue;
      if (!v) continue;
      // 只收可能相关的文本节点, 避免整页大文本拼接开销
      if (v.indexOf("版权") < 0 && v.indexOf("信号") < 0 && v.indexOf("精彩") < 0) continue;
      var p = n.parentNode, skip = false, hidden = false;
      while (p && p !== body) {
        if (p.id === "lptv-root") { skip = true; break; }
        if (p.nodeType === 1) {
          var st = window.getComputedStyle(p);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") { hidden = true; break; }
        }
        p = p.parentNode;
      }
      if (!skip && !hidden) txt += v;
    }
    txt = txt.replace(/\s+/g, "");
    // 官方文案有"暂停提供信号"和"暂停提供直播信号"两种, 用"暂停提供"兜住。
    return txt.indexOf("暂停提供") >= 0 || txt.indexOf("应版权方要求") >= 0 ||
           txt.indexOf("观看其他精彩节目") >= 0;
  }
  function hasCopyrightNotice() {
    try { if (_textHasCopyright(document.body)) return true; } catch (e) {}
    // 网页播放器同源 iframe (智慧屏 SW 接管时) 也能读到; 跨域时静默跳过,
    // 此时官方提示层本身可见, 不需要顶层提示。
    try {
      var f = document.getElementById("lptv-iframe");
      var d = f && f.contentDocument;
      if (d && d.body && _textHasCopyright(d.body)) return true;
    } catch (e) {}
    return false;
  }
  function setSignalNotice(on) {
    on = !!on;
    if (lptv.signalBlocked === on) return;
    lptv.signalBlocked = on;
    var n = lptv.ui && lptv.ui.notice;
    if (n) n.classList.toggle("on", on);
    if (on) lptv.darkCount = 0;
  }
  function checkSignalBlock() {
    var n = lptv.ui && lptv.ui.notice;
    if (!n) return;
    // 只在播放态显示: 首页/切换页/频道面板/节目单期间收起, 避免提示卡片挡住面板
    // (移动端面板较窄, 居中卡片会压到面板上); 面板关掉回播放态后再重新判定。
    var blocked = uiState === "playing" && hasCopyrightNotice();
    if (blocked !== !!lptv.signalBlocked) setSignalNotice(blocked);
  }
  setInterval(checkSignalBlock, 2500);

  /* ================= 当前频道健康监测 (下架/地址变更) =================
     只对当前播放频道生效：以央视频官方侧栏为权威源，侧栏里找不到当前频道 =
     下架；同名频道 data-pid 与本地记录不一致 = 地址变更。两种情况都在播放页
     盖 PM5544 测试卡，而不是让用户看黑屏。
     - 不比对完整播放 URL（CDN/token 每会话变化，会误报）。
     - 侧栏 <30 项视为未渲染完整，跳过判定，避免启动期误报。
     - 测试卡期间跳过黑帧/卡死看门狗，避免自动重切干扰用户切台。 */
  function setChannelDown(state, message) {
    state = state || '';
    lptv.channelDown = state;
    var card = document.getElementById("lptv-testcard");
    var msg = document.getElementById("lptv-testcard-msg");
    if (card) card.classList.toggle("on", !!state);
    if (msg) msg.textContent = state ? (message || "") : "";
    if (state !== "changed") lptv.channelDownUntil = 0;
  }
  function checkChannelHealth() {
    // 只在播放态判定；切台/首页/面板期间侧栏或当前频道正在变化，不判定
    if (uiState !== "playing") return;
    var cont = document.querySelector(".tv-main-con-r-list-left");
    if (!cont) return;
    var n = Array.prototype.slice.call(cont.children)
      .filter(function (e) { return e.tagName === "DIV"; }).length;
    if (n < 30) return;   // 官方侧栏未渲染完整: 不判定
    var pid = lptv.currentPid;
    var ch = (lptv.channels || []).find(function (c) { return c.pid === pid; });
    if (!ch) ch = (lptv.channels || []).find(function (c) { return c.pid === lptv._switchChannelPid; });
    if (!ch) ch = (lptv.channels || []).find(function (c) { return c.pid === lptv._pidBefore; });
    if (!ch) return;
    var cands = findOfficialButtons(ch.pid);
    if (!cands.length) {
      if (lptv.channelDown !== "delisted") setChannelDown("delisted", ch.name + " 已下架");
      return;
    }
    var officialPid = cands[0].getAttribute("data-pid") || "";
    if (officialPid && officialPid !== ch.pid) {
      // 地址变更: 更新频道 pid/currentPid/lastPid, 保留旧台标 pid 并别名缓存,
      // 重渲染首页卡片，保证频道身份/后续切台仍可用。
      var oldPid = ch.pid;
      ch.logoPid = ch.logoPid || oldPid;
      ch.pid = officialPid;
      lptv.currentPid = officialPid;
      if (cfg.lastPid === oldPid) {
        cfg.lastPid = officialPid;
        saveCfg();
        pyStatePush({ lastPid: officialPid });
      }
      if (lptv.logoCache[oldPid]) lptv.logoCache[officialPid] = lptv.logoCache[oldPid];
      renderHome();
      setChLabel();
      getLogoDataUri(officialPid);
      setChannelDown("changed", ch.name + " 地址已变更");
      lptv.channelDownUntil = Date.now() + 6000;
      return;
    }
    if (lptv.channelDown === "delisted") { setChannelDown(""); return; }
    // 换台超时无帧时挂的测试卡: 画面后来真正出帧/在播, 自动收起, 恢复正常播放。
    if (lptv.channelDown === "unavailable") {
      var uv = lptv.video;
      if (uv && !uv.paused && uv.readyState >= 2 && uv.videoWidth > 0) setChannelDown("");
      return;
    }
    if (lptv.channelDown === "changed") {
      // 地址变更提示至少展示 6s；视频健康（在播、有帧、非黑屏）后才收起，
      // 旧地址死流则保留测试卡，提示用户重新选台。
      var v = lptv.video;
      var healthy = v && !v.paused && v.readyState >= 2 && v.videoWidth > 0 && lptv.darkCount === 0;
      if (Date.now() >= (lptv.channelDownUntil || 0) && healthy) setChannelDown("");
    }
  }
  setInterval(checkChannelHealth, 10000);
  lptv.checkChannelHealth = checkChannelHealth;
  lptv.setChannelDown = setChannelDown;

  /* ================= 卡死看门狗 (直播流冻结) =================
     黑帧看门狗只抓"全黑", 抓不到"冻结在最后一帧"的卡死(画面不是黑的, 只是不动)。
     这里用 currentTime 是否推进判定: 正在播放(未暂停/有画面)但 currentTime 连续多轮
     不推进 → 判定卡死 → 重切当前台(重新取流); 30s 内再次卡死 → 整页重载兜底(彻底恢复)。
     智慧屏/CDE 均走 /catlink/ xpra(容器 Electron 播放), 本看门狗运行在容器内, 两端都生效。 */
  var _stallCt = -1, _stallN = 0, _stallLastRecover = 0;
  var _nrN = 0, _nrLast = 0;   // 播放态"无画面"恢复 (切台看门狗强行收尾后 rs 仍 <2)
  setInterval(function () {
    var v = lptv.video;
    // 切台等待期 currentTime 本就可能长时间不动(缓冲/等首帧), 不能算卡死:
    // 否则重切当前台 → openSwitching 重置切换页 → 反复循环, 看起来永远卡在切换动画。
    if (uiState === "switching") { _stallN = 0; _stallCt = -1; _nrN = 0; return; }
    // 早交接后的"正在加载画面"提示期间: 还没出帧是预期状态, 由提示自己的超时兜底,
    // 不能让无画面看门狗在这里重切(会重新进切换页 → 反复循环 = 卡死)。
    if (_streamLoadT) { _stallN = 0; _stallCt = -1; _nrN = 0; return; }
    // 版权受限台黑屏/无画面是正常状态, 不触发重切/重载 (否则会反复整页重载)。
    if (lptv.signalBlocked) { _stallN = 0; _stallCt = -1; _nrN = 0; return; }
    // 频道下架/地址变更测试卡期间: 旧地址死流不再自动重切, 保持测试卡。
    if (lptv.channelDown) { _stallN = 0; _stallCt = -1; _nrN = 0; return; }
    if (!v || v.paused) { _stallN = 0; _stallCt = -1; _nrN = 0; return; }
    // 播放态但视频始终没拿到元数据/首帧 (rs<2 或 无内在分辨率): 切台看门狗收尾后
    // 直接是黑屏, 且下面 rs<2 分支原本被跳过 → 永久黑屏。这里补一个"无画面"恢复:
    // 持续 ~9s 无画面 → 重切当前台; 30s 内二次失败 → 整页重载兜底 (彻底恢复)。
    if (v.readyState < 2 || !v.videoWidth) {
      _stallN = 0; _stallCt = -1;
      if (uiState !== "playing" || !lptv.currentPid) { _nrN = 0; return; }
      _nrN++;
      if (_nrN >= 3) {
        _nrN = 0;
        var nowNr = Date.now();
        if (_nrLast && nowNr - _nrLast < 30000) {
          dbg("nr-reload");
          try { location.reload(); } catch (e) {}
        } else {
          _nrLast = nowNr;
          dbg("nr-recover rs=" + v.readyState);
          switchChannel(lptv.currentPid);
        }
      }
      return;
    }
    _nrN = 0;
    var ct = v.currentTime;
    if (_stallCt >= 0 && Math.abs(ct - _stallCt) < 0.5) {
      _stallN++;
      if (_stallN >= 3) {          // 约 9s currentTime 不推进 → 卡死
        _stallN = 0;
        var now = Date.now();
        if (_stallLastRecover && now - _stallLastRecover < 30000) {
          dbg("stall-reload");
          try { location.reload(); } catch (e) {}   // 重切无效 → 整页重载兜底
        } else {
          _stallLastRecover = now;
          dbg("stall-recover ct=" + Math.floor(ct));
          switchChannel(lptv.currentPid);           // 先重切当前台(重新取流)
        }
      }
    } else {
      _stallN = 0;
    }
    _stallCt = ct;
  }, 3000);

  /* ================= 频道逻辑 ================= */

  function officialNameOf(pid) {
    var ch = lptv.channels.find(function (c) { return c.pid === pid; });
    return ch ? ch.official : "";
  }
  function chNameOf(pid) {
    var ch = lptv.channels.find(function (c) { return c.pid === pid; });
    return ch ? ch.name : (pid ? "频道 " + pid : "");
  }
  /* 关于面板图片(icon.png 猫+电视图标 / lptv.png 品牌 logo): 启动即异步预加载并
     缓存 data URI 到 lptv.aboutCache。LPK 下 get_asset_image 走桥往返 + 大图
     base64 较慢, 提前拉取后打开「关于」页即取缓存, 不再现拉现等。幂等: 缓存命中跳过 */
  /* 首页背景: 注入层跑在官方远程页里, 相对路径 url('home-bg.jpg') 会按站点解析
     成 https://www.yangshipin.cn/tv/home-bg.jpg → 404, 首页一直是纯黑底。
     统一经壳层取本地资源 (Electron 返回 data URI, 网页版/APK 同源 fetch 转
     data URI), 再挂到 CSS 变量 --home-bg 上。 */
  function loadHomeBg() {
    if (lptv._homeBgLoading) return;
    var api = window.lptv;
    if (!api || !api.get_asset_image) { lptv._homeBgLoading = false; return; }
    lptv._homeBgLoading = true;
    api.get_asset_image("home-bg.jpg", "assets").then(function (r) {
      if (r && r.ok && r.src) {
        lptv.homeBg = r.src;
        var root = lptv.ui && lptv.ui.root;
        if (root) root.style.setProperty("--home-bg", "url('" + r.src + "')");
      }
    }).catch(function () {});
  }

  /* PM5544 测试卡: 注入层在央视频远程页里，相对路径会解析到 yangshipin.cn，
     必须经壳层 get_asset_image 取本地资源转 data URI。加载失败不影响覆盖：
     测试卡仍是黑底+文案，不会露出官方页/黑屏。 */
  function loadTestcard() {
    if (lptv.testcardSrc) return;
    var api = window.lptv;
    if (!api || !api.get_asset_image) return;
    api.get_asset_image("PM5544.png", "assets").then(function (r) {
      if (r && r.ok && r.src) {
        lptv.testcardSrc = r.src;
        var img = document.getElementById("lptv-testcard-img");
        if (img) img.src = r.src;
      }
    }).catch(function () {});
  }

  /* 懒加载频道台标: pid -> logos/{pid}.webp 的 data URI, 缓存到 lptv.logoCache。
     地址变更时频道 pid 会换成官方新 pid，但本地台标仍按旧 pid 命名；用 logoPid
     作为台标来源，并把旧台标别名到新 pid，避免地址变更后频道卡片/播放页丢台标。 */
  function getLogoDataUri(pid) {
    var ch = (lptv.channels || []).find(function (c) { return c.pid === pid; });
    var logoPid = (ch && ch.logoPid) ? ch.logoPid : pid;
    if (lptv.logoCache[pid]) return lptv.logoCache[pid];
    if (logoPid && lptv.logoCache[logoPid]) {
      lptv.logoCache[pid] = lptv.logoCache[logoPid];
      return lptv.logoCache[pid];
    }
    if (!logoPid || !/^\d+$/.test(logoPid)) return '';
    var api = window.lptv;
    if (!api || !api.get_asset_image) return '';
    api.get_asset_image(logoPid + '.webp', 'logos').then(function (r) {
      if (r && r.ok && r.src) {
        lptv.logoCache[logoPid] = r.src;
        lptv.logoCache[pid] = r.src;
        // 台标异步到位后即时回填新设计 DOM: 首次渲染时缓存为空, 卡片/行内没有 img 节点,
        // 所以这里必须“创建”img 而不是只改已有 img 的 src。
        document.querySelectorAll('.lv-card[data-pid="' + pid + '"] .lv-card-logo,' +
          '.lv-left-item[data-pid="' + pid + '"] .lv-left-logo').forEach(function (box) {
          box.innerHTML = '<img src="' + r.src + '" alt="">';
        });
        var swLogo = document.querySelector('#lptv-view-switching #lv-sw-logo');
        if (swLogo) swLogo.innerHTML = '<img src="' + r.src + '" alt="">';
        var playLogo = document.querySelector('#lptv-view-playing #lv-play-logo');
        if (playLogo && lptv.currentPid === pid) playLogo.innerHTML = '<img src="' + r.src + '" alt="">';
      }
    }).catch(function () {});
    return '';
  }

  function findOfficialButtons(pid) {
    var ch = lptv.channels.find(function (c) { return c.pid === pid; });
    if (!ch) return [];
    // 频道显示名优先(更具体: "CGTN 法语" → CGTN法语)，再用官方短名("CCTV6")。
    // 这样同名频道(CGTN 系多个)不会因为短名相同而点错/点到当前台。
    var names = [];
    var nm = normChName(ch.name), of = normChName(ch.official);
    if (nm) names.push(nm);
    if (of && of !== nm) names.push(of);
    if (!names.length) return [];
    var items = document.querySelectorAll(".tv-main-con-r-list-left > div");
    var out = [];
    for (var n = 0; n < names.length; n++) {
      var want = names[n], exact = [], sub = [];
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        var txt = normChName(it.textContent || "");
        if (!txt) continue;
        var sel = false;
        try { sel = it.classList.contains("tvSelect"); } catch (e) {}
        if (txt === want) exact.push({ el: it, sel: sel });
        else if (txt.indexOf(want) >= 0) sub.push({ el: it, sel: sel });
      }
      if (exact.length) { out = exact; break; }
      if (sub.length) { out = sub; break; }
    }
    // 已选中(tvSelect)的排后面: 同名频道时优先点"另一个"，否则点到当前正在播的
    // 那台 → 官方不换流，表现为"点了没反应/卡死"。
    out.sort(function (a, b) { return (a.sel ? 1 : 0) - (b.sel ? 1 : 0); });
    return out.map(function (x) { return x.el; });
  }
  function findOfficialButton(pid) {
    var a = findOfficialButtons(pid);
    return a.length ? a[0] : null;
  }

  /* 频道名归一化: 去空白/全角括号, 统一大写, 便于点击官方按钮时可靠匹配
     (官网侧栏文字与我们的 official 全/半角、空格常不一致) */
  function normChName(s) {
    return String(s || "")
      .replace(/\s+/g, "")
      .replace(/\uFF08/g, "(").replace(/\uFF09/g, ")")
      .toUpperCase();
  }

  function switchChannel(pid) {
    if (!pid) return;
    // 切换进行中重复触发同一目标台（点击/事件冒泡/重复绑定）: 不要重置 _sw.t0、
    // 动画和看门狗。否则慢流时每次重复调用都会把 12s 计时重新开始，切换页
    // 反复重开，用户感知为“切换卡住”。
    if (uiState === "switching" && _sw && !_sw.done && String(_sw.pid) === String(pid)) return;
    // 换台先收起上一台的版权提示; 新台稳定后由 checkSignalBlock 重新判定。
    setSignalNotice(false);
    // 换台也收起上一台的测试卡; 记录本次目标频道 pid，供健康检查在官方播放
    // 地址 pid 变化（currentPid 被 playurl 回写）时仍能找到频道对象。
    setChannelDown("");
    lptv._switchChannelPid = pid;
    // 用户主动点频道 → 解除"入口不自动播放"抑制，正常切台/记忆 lastPid。
    lptv._suppressAutoplay = false;
    lptv._homeMuted = false;   // 从首页点频道进入播放: 解除首页静音, 恢复声音
    // 记录频道在频道表中的序号: 官方播放页可能回写不同的 pid, 步进换台时用它兜底,
    // 避免 findIndex 失败后从第一个频道开始 (27 后下一台错误跳回 1 的根因)。
    var _si = (lptv.channels || []).findIndex(function (c) { return c.pid === pid; });
    if (_si >= 0) lptv._stepIdx = _si;
    // 已在当前频道且视频已有画面内容: 不重载。即使官方停在 paused (整页重载后
    // 官方页已载入目标台但未起播) 也直接补播/回播放态 —— 否则会再走一次
    // openSwitching, 而官方已选中同名项不换流 → 没有 loadeddata → 卡在切换页,
    // 8s 整页重载兜底又触发 → 重载循环 (移动端冷启动"卡死"根因之一)。
    // 版权提示的"重试"会置 _forceSwitch, 跳过这个快速路径, 真正重走一次官方切台。
    if (!lptv._forceSwitch && pid === lptv.currentPid && lptv.video &&
        lptv.video.readyState >= 2 && lptv.video.videoWidth > 0) {
      lptv._autoplayPending = true;
      if (lptv.video.paused) tryPlay();
      enterPlaying(pid);
      return;
    }
    lptv._forceSwitch = false;
    if (pid !== lptv.currentPid) {           // 记录切台, 供 onPlayUrl 过期响应防护
      lptv._pidBefore = lptv.currentPid;
      lptv._switchAt = Date.now();
    }
    lptv.currentPid = pid;
    if (/^\d+$/.test(String(pid))) {  // 记忆最后播放频道 (真实 pid)
      cfg.lastPid = pid;
      saveCfg();
      pyStatePush({ lastPid: pid });  // 跨启动持久化
    }
    markActive();
    // 设计稿状态6: 切换台加载中
    openSwitching(pid);
    // 智慧屏/CDE 模式分离：切换机制按"是否 iframe 播放器"分支。
    // __lptvBridge（/web/ 播放器, Android + 智慧屏若跑 /web/）：视频在跨域 iframe 内，
    // 无法 findOfficialButton，走 bridge 的 play_channel 设 iframe.src 加载官方播放器。
    // 智慧屏实际跑的是 Electron 前端（同桌面 DOM，无 __lptvBridge）→ 不能走 play_channel
    // （会经 IPC 递归回 window.__lptv.switchChannel → 死循环），必须走下方 findOfficialButtons。
    // 因此这里用 __lptvBridge（iframe 播放器）判定，不用 isTv()。
    if (window.__lptvBridge && window.lptv && typeof window.lptv.play_channel === 'function') {
      window.lptv.play_channel(pid);
      // iframe 模型: 视频/官方 playurl 都在跨域 iframe 内, 父页收不到
      // loadeddata/playurl 信号 → 切换态只能等看门狗 (旧版 12s, 新版 20s)。
      // 旧版 play_channel 后立即收起遮罩; 新版至少展示完最短动画就进播放界面,
      // 由 iframe 自己显示官方加载页 (与旧版一致)。
      setTimeout(function () {
        if (!_sw || _sw.done || _sw.pid !== pid) return;
        _sw.forceReady = true;
        finishSwitching();
      }, SW_MIN_MS + 50);
      return;
    }
    var cands = findOfficialButtons(pid);
    console.log("[LPTV-switch] pid=" + pid + " name=" + chNameOf(pid)
      + " official=" + officialNameOf(pid) + " cands=" + cands.length + " href=" + location.href);
    var pick = cands.length ? cands[0] : null;
    var wasSelected = false;
    try { wasSelected = !!(pick && pick.classList && pick.classList.contains("tvSelect")); } catch (e) {}
    if (pick) {
      // 先让切换遮罩完成一帧绘制, 再点官方换台。官方 handler 会同步占满主线程
      // 1-2s; 若紧接着点, 用户会先看到首页/上一台冻结一两秒, 然后才突然切到切换页
      // (感知为"点了没反应/卡顿")。延后 1-2 帧让遮罩先出帧, 冻结期间用户至少看到
      // 明确的切换反馈。隐藏窗口/后台 rAF 可能被节流, 用 120ms 定时器兜底。
      var _officialClicked = false;
      var doOfficialClick = function () {
        if (_officialClicked) return;
        _officialClicked = true;
        if (uiState !== "switching" || !_sw || _sw.done ||
            String(_sw.pid) !== String(pid)) return;   // 期间又切了别的台: 别点旧目标
        try { pick.click(); } catch (e) {}
      };
      try {
        requestAnimationFrame(function () {
          requestAnimationFrame(function () { setTimeout(doOfficialClick, 0); });
        });
      } catch (e) {}
      setTimeout(doOfficialClick, 120);
    } else if (officialNameOf(pid) !== "") {
      // 官方侧栏可能尚未渲染 (冷启动/移动端立即切台): 先等侧栏出现再点, 而不是
      // 立刻 pushState 空路由 (官方 SPA 不响应 → 流不启动 → 8s 整页重载循环)。
      var sideTries = 0;
      (function waitSidebar() {
        if (uiState !== "switching" || !_sw || _sw.done || _sw.pid !== pid) return;
        var c2 = findOfficialButtons(pid);
        if (c2.length) {
          console.log("[LPTV-switch] late-candidate pid=" + pid + " wait=" + sideTries);
          try { c2[0].click(); } catch (e) {}
          return;
        }
        if (sideTries++ < 8) { setTimeout(waitSidebar, 300); return; }
        // 兜底：优先走官方 SPA 路由（pushState + popstate），避免整页重载。
        // 整页重载央视频要 30s+，期间只看到启动动画，表现为“换台卡死”。
        try {
          history.pushState({}, "", "/tv/home?pid=" + pid);
          window.dispatchEvent(new PopStateEvent("popstate"));
        } catch (e) {
          location.href = "/tv/home?pid=" + pid;
        }
      })();
    } else {
      // 无候选且无官方路由: 回播放态 (不卡在加载)
      enterPlaying(pid);
      return;
    }
    // 换台状态采样（诊断用）：官方换流后 loadeddata/playing 是否触发
    var swT0 = Date.now();
    var swTimer = setInterval(function () {
      var el = Date.now() - swT0;
      var v = lptv.video;
      console.log("[LPTV-switchstate] pid=" + pid + " el=" + el
        + " v=" + (v ? v.readyState + "," + Math.floor(v.currentTime) + "," + (v.paused ? "paused" : "play") : "null")
        + " playUrl=" + String(lptv.playUrl || "").slice(-24));
      if (el >= 6000) clearInterval(swTimer);
    }, 2000);
    // 点到"官方已选中"的同名项: 官方不会换流, 但画面其实就是目标台。
    // 不再 1.2s 强行收尾 —— 此时 rs 可能还在 0/1, 收尾会露黑屏。openSwitching 已
    // 标记 sameStream, swState 会在画面真正出帧(rs>=2/videoWidth)后正常收尾;
    // 极端无帧由看门狗兜底。
    if (wasSelected) {
      if (_sw) _sw.sameStream = true;
    }
  }

  /* 方向键/PageUp/Down 连续换台节流: 长按系统自动 repeat 时每帧都触发,
   * 而每次切台官方要做完整 auth+取流 (~数百 ms), 不加间隔会堆爆加载队列,
   * 表现为"多按几下就卡住加载不出来"。设 600ms 下限, 快速浏览依旧跟手。 */
  var _chKeyLast = 0, _chKeyPending = false, _chKeyTimer = null;
  function chanKey(delta) {
    var now = Date.now();
    if (now - _chKeyLast < 560) {
      _chKeyPending = true;   // 记下最后一个方向, 冷却后执行一次
      clearTimeout(_chKeyTimer);
      _chKeyTimer = setTimeout(function () { _chKeyPending = false; chanKey(delta); }, 560 - (now - _chKeyLast));
      return;
    }
    _chKeyLast = now;
    stepChannel(delta);
  }

  function stepChannel(delta) {
    if (!lptv.channels.length) return;
    var len = lptv.channels.length;
    var idx = lptv.channels.findIndex(function (c) { return c.pid === lptv.currentPid; });
    // 官方播放页可能把 currentPid 回写成频道表之外的 pid (如 CGTN 复用通用 pid),
    // 此时 findIndex=-1; 用切台时记录的序号兜底, 否则会错误地从第 1 台重新开始。
    if (idx < 0 && typeof lptv._stepIdx === "number" && lptv._stepIdx >= 0 && lptv._stepIdx < len) {
      idx = lptv._stepIdx;
    }
    var next = idx < 0 ? 0 : (idx + delta + len) % len;
    lptv._stepIdx = next;
    switchChannel(lptv.channels[next].pid);
  }


  function markActive() {
    // 新设计: 频道高亮由 setChLabel (首页卡片/播放信息) 统一刷新
    setChLabel();
  }

  /* ================= UI ================= */

  // 智慧屏圆圈光标: 中心热点。智慧屏浏览器原生 cursor:default 的白圈热点在圆圈
  // 顶部(非圆心), 导致"必须把圆圈往下移才点得中"(点击偏下) —— 自绘中心热点圆圈
  // 让点击点=圆圈视觉中心, 任意位置点中组件。CDE/桌面不设此类, 保持系统鼠标。
  // (1478b30 曾改回 cursor:default 以贴合窗口外圆圈, 但默认光标热点偏移不可调。)
  var TV_CURSOR = 'url("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAwUlEQVR42u2XQRKDMAhFA+Oh8QTh1rhx0VpBIFHTmfytAg/E+C1l6mVBIoaMaxxNtkQLi0hVuwEIg0CPwicgqxcEosU/kv9IuY+zAGQUZms3TuJUCPQs2qEbNhaQlSlReNNlVya4NccxMA3ggUBHIk4CcI+xUeNBdzkFvKl7dzyWlzUBhgfo8RY8d4JlcuFdXbTCP/YtWCxTISJVRGrQ6Xx5CMs/WI+AFaNhHc9kuCf+S0c0hCeMuuI1sCtj/BdMTW1poasj/L1HEwAAAABJRU5ErkJggg==") 16 16, default';

  var CSS = `
  /* 全局: 页面不出现滚动条。固定 1920x1080 设计画布经 transform 缩放, 布局盒仍 1920 宽,
     会撑出视口滚动条 → html/body 兜底(!important 压过官方页 CSS); 再隐藏根内所有
     webkit 滚动条 (双保险)。 */
  html, body{overflow:hidden!important}
  #lptv-root ::-webkit-scrollbar{width:0;height:0;display:none}
  #lptv-root{--glass:rgba(18,20,28,.80);--glass-2:rgba(24,27,38,.96);
    /* 液态玻璃材质令牌: 1 结构层(频道/节目单/设置) / 2 交互层(卡片/标签/行/按钮) / 3 胶囊层
       数值直接取自 Calicat 设计稿 2080555577832132608：半透明实色 + 发丝描边 + 投影，
       不使用 backdrop-filter 磨砂（设计稿的玻璃是"透色玻璃"而非"磨砂玻璃"）。 */
    --glass-1-fill:linear-gradient(160deg,rgba(30,34,46,.72),rgba(12,15,24,.86));
    --glass-1-stroke:rgba(255,255,255,.14);
    --glass-1-hi:rgba(255,255,255,.22);
    --glass-1-hi-soft:rgba(255,255,255,.10);
    --glass-1-shadow:0 18px 48px rgba(0,0,0,.45);
    --glass-2-fill:linear-gradient(180deg,rgba(255,255,255,.14),rgba(255,255,255,.07));
    --glass-2-fill-weak:linear-gradient(180deg,rgba(255,255,255,.08),rgba(255,255,255,.04));
    --glass-2-hover-fill:linear-gradient(180deg,rgba(255,255,255,.20),rgba(255,255,255,.10));
    --glass-2-active-fill:linear-gradient(180deg,rgba(255,255,255,.24),rgba(255,255,255,.12));
    --glass-2-stroke:rgba(255,255,255,.18);
    --glass-2-stroke-weak:rgba(255,255,255,.10);
    --glass-2-hi:rgba(255,255,255,.26);
    --glass-3-fill:rgba(0,0,0,.35);
    --glass-3-stroke:rgba(255,255,255,.20);
    --glass-sel-stroke:rgba(255,255,255,.40);
    --tab-ind-fill:var(--accent);
    --grain:url("data:image/svg+xml;base64,PHN2ZyB4bWxucz0naHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmcnIHdpZHRoPSc5NicgaGVpZ2h0PSc5Nic+PGZpbHRlciBpZD0nbic+PGZlVHVyYnVsZW5jZSB0eXBlPSdmcmFjdGFsTm9pc2UnIGJhc2VGcmVxdWVuY3k9Jy44NScgbnVtT2N0YXZlcz0nMicgc3RpdGNoVGlsZXM9J3N0aXRjaCcvPjxmZUNvbG9yTWF0cml4IHZhbHVlcz0nMCAwIDAgMCAxICAwIDAgMCAwIDEgIDAgMCAwIDAgMSAgMCAwIDAgLjMwIDAnLz48L2ZpbHRlcj48cmVjdCB3aWR0aD0nMTAwJScgaGVpZ2h0PScxMDAlJyBmaWx0ZXI9J3VybCgjbiknLz48L3N2Zz4=");
    --sheen:linear-gradient(115deg,transparent 30%,rgba(255,255,255,.10) 45%,transparent 60%);
    --line:rgba(255,255,255,.09);
    --tx:#eef1f8;--tx2:#a5b1ca;--tx3:#8499c0;--tx-weak:#6b7c9e;
    --acc:#3d9bff;--acc2:#4fd1c5;--red:#ff4d4d;--ok:#35c46b;
    /* 设计稿令牌（Calicat 2080555577832132608） */
    --bg:#05070e; --panel:var(--glass-1-fill); --card:var(--glass-2-fill);
    --card-active:var(--glass-2-active-fill); --accent:#4d7cfe; --accent2:#6aa8ff;
    --live:#ff5a5a; --logo:#ffffff;
    position:fixed;left:0;top:0;z-index:2147483002;background:transparent;
    width:1920px;height:1080px;transform-origin:top left;
    font-family:Inter,"Noto Sans CJK SC","Noto Sans SC","Source Han Sans SC","WenQuanYi Micro Hei",-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
    -webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility;
    color:var(--tx);font-size:calc(13.0px * var(--fs-scale));line-height:1.6;
    overflow:hidden;user-select:none}
  /* 深色主题: 液态玻璃 = 渐变透色底 + 发丝描边 + 顶边高光 + 投影。硬件合成
     保留静态 backdrop blur(设计稿质感); 软件合成(.perf, xpra/盒子)关掉 blur,
     只保留静态渐变/高光/描边, 不影响换台/播放性能。 */
  #lptv-root.perf *{
    backdrop-filter:none!important;-webkit-backdrop-filter:none!important}
  #lptv-root.dev-hidden{display:none}
  /* 智慧屏光标统一为"浏览器默认光标" (远端兜底, 权威处理在 web/catlink-wrap.html 的
     installTvCursor —— xpra 客户端文档内 cursor:default 直接复用浏览器默认圆圈):
     智慧屏浏览器的默认光标就是白色圆圈(遥控指针); xpra 客户端只对每个窗口 div
     设 CSS 光标, 本应用窗口一出现 DOM 光标(默认箭头/cursor:pointer 手型), 远端
     X11 光标就变成鼠标指针并同步给客户端 → 界面内变指针。这里对整页显式用
     TV_CURSOR(中心热点白圈), 让窗口内点击点=圆圈视觉中心 —— 浏览器原生
     cursor:default 的白圈热点在圆圈顶部, 会"点击偏下"; 中心热点使任意位置点中组件。
     CDE/桌面模式不加此类, 保持原鼠标指针。仅作不经过 catlink-wrap 时的兜底。
     必须放在下面空闲隐藏规则之前, 让 lptv-cursor-hidden 的 cursor:none 仍能生效。 */
  html.lptv-tv-cursor, html.lptv-tv-cursor *{
    cursor:${TV_CURSOR}!important}
  /* 智慧屏 Electron：xpra 客户端层已注入圆环覆盖层（唯一指针），远端文档必须
     cursor:none，否则远端 PNG 光标会与客户端圆环叠加成两颗指针。CDE/桌面不加。 */
  html.lptv-tv-ring, html.lptv-tv-ring *{cursor:none!important}
  /* 鼠标/遥控指针空闲隐藏: 1.5s 不操作后整页 cursor:none (包括官方视频层/按钮),
     移动/按下立即恢复。xpra 会把远程 X 光标同步给客户端, 因此 CDE/智慧屏都生效。 */
  html.lptv-cursor-hidden, html.lptv-cursor-hidden *{cursor:none!important}
  /* 覆盖官方页对子元素的字体直写规则 (官方 CSS 常给 div 设 font-family, 会盖掉
     #lptv-root 的继承) → 统一回落到本机 Noto CJK, 避免落到不存在的苹方/雅黑
     再被系统随意替换, 文字发虚。 */
  #lptv-root,#lptv-root *{font-family:Inter,"Noto Sans CJK SC","Noto Sans SC","Source Han Sans SC","WenQuanYi Micro Hei",-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}

  /* ---- 无边框窗口拖动 (本地桌面有真实 WM) ----
   * 用户记忆"小手可拖动顶部组件": 拖动手柄 = 各视图【顶部组件】, 悬停出现小手
   * 光标 (cursor:grab, 见对应元素基础样式), 按住即移动窗口。首页=标题栏 + 顶栏
   * (顶栏按钮 no-drag 保持可点击), 播放=顶部渐变压暗条 .lv-play-mask-top (重写后
   * 播放视图无可见顶栏, 顶部组件即画面顶部渐变区), 面板/切台=各自头部。
   * 内容/交互区 no-drag 保持可点击可滚动。
   * 容器/xpra(无 WM) 不加 .lptv-native-drag，仍走 JS move_win 实时跟随拖动(见 bindEvents)。 */
  #lptv-root.lptv-native-drag #lptv-view-home .lv-home-titlebar,
  #lptv-root.lptv-native-drag #lptv-view-home .lv-home-top,
  #lptv-root.lptv-native-drag #lptv-view-playing .lv-play-mask-top,
  #lptv-root.lptv-native-drag #lptv-view-left .lv-left-head,
  #lptv-root.lptv-native-drag #lptv-view-right .lv-right-head,
  #lptv-root.lptv-native-drag #lptv-view-switching .lv-sw-below{-webkit-app-region:drag;app-region:drag}
  #lptv-root.lptv-native-drag #lptv-view-home .lv-home-content,
  #lptv-root.lptv-native-drag #lptv-view-home .lv-home-foot,
  #lptv-root.lptv-native-drag #lptv-view-playing .lv-play-controls,
  #lptv-root.lptv-native-drag #lptv-view-playing .lv-play-mask-bottom,
  #lptv-root.lptv-native-drag #lptv-view-playing .lv-vol-hint,
  #lptv-root.lptv-native-drag #lptv-view-left .lv-left-scene,
  #lptv-root.lptv-native-drag #lptv-view-left .lv-left-panel,
  #lptv-root.lptv-native-drag #lptv-view-right .lv-right-scene,
  #lptv-root.lptv-native-drag #lptv-view-right .lv-right-panel,
  #lptv-root.lptv-native-drag #lptv-view-switching .lv-sw-card{-webkit-app-region:no-drag;app-region:no-drag}
  /* 首页顶栏: 整条顶栏都是拖动手柄 (悬停 grab / 按住 grabbing), 只有可交互的
     标签按钮与 主题/设置按钮 no-drag (保持可点击)。时间胶囊不做 no-drag: 它
     hover 时才显示, 隐藏时若占 no-drag 会在右上形成隐形死区导致"焦点不准"
     —— 因此胶囊区域保持可拖动。 */
  #lptv-root.lptv-native-drag #lptv-view-home .lv-home-tab,
  #lptv-root.lptv-native-drag #lptv-view-home .lv-theme-toggle,
  #lptv-root.lptv-native-drag #lptv-view-home .lv-settings-btn{-webkit-app-region:no-drag;app-region:no-drag}

  /* ---- 顶边不可见拖拽条 (所有视图统一) ----
   * 各视图可见顶栏已有 drag 区; 这条全透明带把拖拽扩展到窗口最顶边, 播放全屏
   * (控制栏隐藏)等任何状态都能抓住顶边拖窗口。40px 小于各视图顶边最小留白
   * (左右面板 44px / home·切换 48px), 不遮任何按钮。z-index:50: 盖住各视图
   * (inset:0, z auto)、低于 #lptv-settings(60), 弹窗打开仍可点。
   * 容器/xpra 路径的 mousedown 委托在 bindEvents 里追加 .lv-drag-strip。
   * 光标: 这条带子盖在首页标题栏上方 40px, 必须自带 grab/grabbing, 否则该段
   * 悬停回落到 auto(默认箭头), 只有标题栏下方 16px 显示小手 → "hover 偏下"。 */
  #lptv-root .lv-drag-strip{position:absolute;top:0;left:0;right:0;height:40px;
    z-index:50;background:transparent;cursor:grab}
  #lptv-root .lv-drag-strip:active{cursor:grabbing}
  #lptv-root.lptv-native-drag .lv-drag-strip{-webkit-app-region:drag;app-region:drag}
  /* 触摸/APK 端无窗口拖动(且无 hover 顶栏), 直接隐藏带子 */
  #lptv-root.touch .lv-drag-strip{display:none}

  /* ============ 设计稿 6 态视图 (Calicat 2080555577832132608) ============ */
  #lptv-root [data-view]{display:none}
  #lptv-root[data-state=home] [data-view=home]{display:flex}
  #lptv-root[data-state=playing] [data-view=playing]{display:flex}
  #lptv-root[data-state=leftPanel] [data-view=left]{display:flex}
  #lptv-root[data-state=rightPanel] [data-view=right]{display:flex}
  #lptv-root[data-state=switching] [data-view=switching]{display:flex}

  /* 首页天际线背景: 直接使用 Calicat 截图 7eb-a/30e-a 的透明建筑剪影
     (lossless webp, 1920x1080), 不再用矩形近似拼天际线。 */
  #lptv-root{--home-sky-dark:url("data:image/webp;base64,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");
    --home-sky-light:url("data:image/webp;base64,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")}

  /* 频道首页 (状态1) — 设计稿 11b: 液态玻璃卡片 + 圆角 */
  #lptv-view-home{position:absolute;inset:0;flex-direction:column;background:var(--bg)}
  #lptv-view-home .lv-home-bg{position:absolute;inset:0;
    /* 首页背景 (设计稿 8b01-8): 纯色底 + Calicat 天际线截图 (7eb-a), 内容层遮罩 */
    background-color:rgba(6,13,22,1);
    background-image:var(--home-sky-dark);
    background-size:100% 100%;
    background-position:center bottom;
    background-repeat:no-repeat;
    filter:none;overflow:hidden}
  /* 背景渐变遮罩 (设计稿 bb01-8): 压暗天际线, 让玻璃卡片有可透色底色 */
  #lptv-view-home .lv-home-bg::after{content:"";position:absolute;inset:0;pointer-events:none;
    background:rgba(6,10,18,.45)}
  #lptv-view-home .lv-home-content{position:relative;flex:1;display:flex;flex-direction:column;
    padding:0 100px 56px;overflow:hidden}
  /* 标题栏 (顶栏上方空白) = 窗口拖动手柄: 悬停出现小手光标, :active 变握拳。
     高度 56px 与原顶部留白一致, 左右负边距铺满窗口宽度, 侧边留白也可拖。 */
  #lptv-view-home .lv-home-titlebar{height:56px;flex-shrink:0;cursor:grab;
    margin:0 -100px}
  #lptv-view-home .lv-home-titlebar:active{cursor:grabbing}
  /* 顶栏: 整条也是窗口拖动手柄 (悬停 grab / 按住 grabbing), 让"可拖动"从空白带
     一直延续到顶栏, 不再出现 hover 箭头、按住才变手的割裂感。按钮自带 pointer,
     标签/主题/设置照常可点击。 */
  #lptv-view-home .lv-home-top{position:relative;display:flex;align-items:center;
    justify-content:space-between;height:56px;flex-shrink:0;cursor:grab}
  #lptv-view-home .lv-home-top:active{cursor:grabbing}
  /* 品牌标识: 36px 猫+电视图标 + 右侧 LPTV (并排, 字母放大) */
  #lptv-view-home .lv-brand{display:flex;flex-direction:row;align-items:center;gap:8px}
  #lptv-view-home .lv-brand-icon{width:56px;height:56px;border-radius:16px;overflow:hidden;display:flex;align-items:center;
    justify-content:center;background:transparent;color:#fff}
  #lptv-view-home .lv-brand-icon img{width:100%;height:100%;object-fit:contain;display:block}
  #lptv-view-home .lv-brand-icon svg{width:17px;height:17px}
  /* 字标: 裁掉 lptv.png 的透明留白, 只显示字标本体, 视觉高度与左侧时钟(48px)一致。
     透明留白比例: 左 273/2752, 上 218/928, 本体 2261x511/2752x928。 */
  #lptv-view-home .lv-brand-mark{position:relative;display:block;width:185px;height:42px;
    overflow:hidden;flex-shrink:0}
  #lptv-view-home .lv-brand-img{position:absolute;left:-22.4px;top:-17.9px;height:76px;
    width:auto;display:block;filter:brightness(0) invert(1)}
  #lptv-view-home .lv-brand-sub{color:var(--tx2);font-size:17px;font-weight:500;
    letter-spacing:.2px;margin-top:2px;line-height:1.35}
  #lptv-view-home .lv-home-topright{display:flex;align-items:center;gap:8px}
  #lptv-view-home .lv-topctrl{display:flex;align-items:center;gap:8px}
  /* 主题/设置: 与 央视/卫视/收藏 一致的文字胶囊组件 (用户要求图标改文字),
     深色主题半透明白底浅色文字, 浅色主题白 92% 底 + 深色文字 + 发丝边。 */
  #lptv-view-home .lv-theme-toggle,
  #lptv-view-home .lv-settings-btn{height:43px;padding:0 26px;border-radius:9999px;
    box-sizing:border-box;border:none;background:rgba(255,255,255,.1);
    color:#fff;font-size:16px;font-weight:500;line-height:1.31;
    display:inline-flex;align-items:center;justify-content:center;
    cursor:pointer;transition:background .2s ease,color .2s ease,transform .2s ease}
  #lptv-view-home .lv-theme-toggle:hover,
  #lptv-view-home .lv-settings-btn:hover{background:rgba(255,255,255,.16);transform:scale(1.04)}
  /* 主题/设置按钮: 只显示图标, 不再有悬停文字标签 */
  #lptv-view-home .lv-hbtn-wrap{position:relative;display:flex;align-items:center;justify-content:center}
  /* 时间/日期: 居中显示在卡片区上方 (CCTV3 卡片正上方, 屏幕水平居中) */
  #lptv-view-home .lv-home-clock{display:flex;justify-content:center;align-items:center;
    flex-shrink:0;margin-top:60px}
  #lptv-view-home .lv-time-area{display:flex;flex-direction:column;align-items:center;
    gap:4px;line-height:1.2;color:var(--tx);text-shadow:none;text-align:center;
    backdrop-filter:none;-webkit-backdrop-filter:none}
  #lptv-view-home .lv-time-row{display:flex;align-items:flex-end;gap:6px}
  #lptv-view-home .lv-time-area .lv-clock-time{font-size:48px;font-weight:300;letter-spacing:.5px;line-height:1}
  #lptv-view-home .lv-time-area .lv-clock-ampm{font-size:16px;font-weight:400;line-height:1.25;
    color:#fff;margin-bottom:2px}
  #lptv-view-home .lv-time-area .lv-clock-date{font-size:15px;font-weight:400;line-height:1.31;color:#fff}
  /* 顶栏按钮: 设计稿为平涂半透色 (不做磨砂) */
  #lptv-view-home .lv-theme-toggle,
  #lptv-view-home .lv-settings-btn{backdrop-filter:none;-webkit-backdrop-filter:none}
  /* 居中卡片区: 2 排 × 5 = 10 张/页; 翻页钮与页码指示同一行放在卡片下方 */
  #lptv-view-home .lv-home-center{flex:1;display:flex;flex-direction:column;align-items:center;
    justify-content:center;gap:18px;margin-top:0;min-height:0}
  /* 标签栏移入顶栏, 绝对居中 (与左侧时间/右侧主题·设置·logo 同一排) */
  #lptv-view-home .lv-home-tabs{position:absolute;left:50%;top:50%;
    transform:translate(-50%,-50%);display:flex;align-items:center;gap:12px}
  #lptv-view-home .lv-home-tabs .lv-tab-ind{display:none}   /* 选中态为白色胶囊, 无滑动指示条 */
  #lptv-view-home .lv-home-tab{padding:11px 26px;border-radius:9999px;border:none;cursor:pointer;
    background:rgba(255,255,255,.1);color:#fff;font-size:16px;font-weight:500;
    line-height:1.31;transition:background .18s ease,color .18s ease}
  #lptv-view-home .lv-home-tab:hover{background:rgba(255,255,255,.16)}
  #lptv-view-home .lv-home-tab.on{background:rgb(255,255,255);color:rgb(15,23,42);font-weight:700}
  /* 遥控/键盘焦点落在标签上 (蓝色描边) */
  #lptv-view-home .lv-home-tab.focus{outline:2px solid var(--accent2);
    box-shadow:0 0 0 3px rgba(77,124,254,.40)}
  /* 翻页钮 + 页码指示同一行, 位于卡片下方 */
  #lptv-view-home .lv-home-pager{display:flex;align-items:center;justify-content:center;gap:22px}
  #lptv-view-home .lv-home-prev,
  #lptv-view-home .lv-home-next{width:44px;height:44px;border-radius:9999px;border:none;cursor:pointer;
    background:rgba(255,255,255,.1);color:rgba(255,255,255,.85);display:flex;align-items:center;
    justify-content:center;flex-shrink:0;transition:background .16s ease,color .16s ease}
  #lptv-view-home .lv-home-prev:hover,
  #lptv-view-home .lv-home-next:hover{background:rgba(255,255,255,.2)}
  #lptv-view-home .lv-home-prev[disabled],
  #lptv-view-home .lv-home-next[disabled]{opacity:.35;cursor:default}
  #lptv-view-home .lv-home-prev.focus,
  #lptv-view-home .lv-home-next.focus{outline:2px solid var(--accent2);
    box-shadow:0 0 0 3px rgba(77,124,254,.40)}
  /* 卡片两排 × 5 = 10 张/页; 固定行宽让每排 5 张, 不足一排时居中 */
  #lptv-view-home .lv-home-cards{display:flex;flex-wrap:wrap;align-items:stretch;
    justify-content:center;align-content:center;gap:22px;width:1590px;max-width:100%}
  /* 频道卡片 (设计稿 cd01-8): 平涂深色 rgba(17,24,39,.92) + 1px 内描边
     rgba(148,163,184,.25) (卡片背景效果) */
  #lptv-view-home .lv-card{width:300px;height:190px;box-sizing:border-box;padding:22.67px;border-radius:20px;
    background:rgba(17,24,39,.92);border:1px solid rgba(148,163,184,.25);
    box-shadow:0 10px 30px rgba(0,0,0,.28);
    cursor:pointer;display:flex;flex-direction:column;justify-content:space-between;
    position:relative;transition:background .16s,transform .16s,box-shadow .16s}
  #lptv-view-home .lv-card:hover{background:rgba(17,24,39,.98);transform:translateY(-2px);
    box-shadow:0 16px 40px rgba(0,0,0,.4)}
  /* 正在播放卡片: 设计稿选中卡 = 白色卡片 + 深色文字 */
  #lptv-view-home .lv-card.cur{background:rgb(255,255,255);border-color:transparent;
    box-shadow:0 16px 40px rgba(0,0,0,.4)}
  /* 键盘/遥控焦点 (仅移动焦点, 不播放): 蓝色描边 + 外发光, 与"正在播放"白卡区分 */
  #lptv-view-home .lv-card.focus{background:rgba(77,124,254,.24);border:2px solid var(--accent2);
    box-shadow:0 0 0 3px rgba(77,124,254,.40),0 16px 40px rgba(0,0,0,.45);
    transform:translateY(-2px)}
  #lptv-view-home .lv-card-top{display:flex;align-items:flex-start;justify-content:space-between;height:96px}
  #lptv-view-home .lv-card-topright{display:flex;align-items:center;gap:8px}
  #lptv-view-home .lv-card-fav{display:flex;align-items:center;justify-content:center;border:none;
    background:none;padding:0;cursor:pointer;line-height:1;transition:transform .15s}
  #lptv-view-home .lv-card-fav:hover{transform:scale(1.15)}
  /* 台标位: 再放大到 96x96 且无底板; 深色卡片上给台标加白色描边光晕,
     让深色/黑色台标也能清晰显示 (白色选中卡不加)。 */
  /* 台标: 保留透明底 (无白块), 深色下用白色外发光轮廓勾亮台标本体 (用户选方案1) */
  #lptv-view-home .lv-card-logo{width:96px;height:96px;border-radius:14px;background:none;
    display:flex;align-items:center;justify-content:center;overflow:visible;flex-shrink:0}
  #lptv-view-home .lv-card-logo img{width:100%;height:100%;object-fit:contain}
  #lptv-view-home .lv-card:not(.cur) .lv-card-logo img{
    /* 白色外发光轮廓 (多层 drop-shadow), 深色台标更清晰, 且不产生白色底块 */
    filter:drop-shadow(0 0 1px rgba(255,255,255,.98)) drop-shadow(0 0 2px rgba(255,255,255,.9))
      drop-shadow(0 0 4px rgba(255,255,255,.6))}
  #lptv-view-home .lv-live-badge{display:flex;align-items:center;gap:5px;font-size:12px;font-weight:600;
    color:rgb(239,68,68);line-height:1.25}
  /* 设计稿: 只有当前频道卡显示"直播中"文字, 其余卡仅红点 */
  #lptv-view-home .lv-card:not(.cur) .lv-live-text{display:none}
  #lptv-view-home .lv-live-dot{width:6px;height:6px;border-radius:50%;background:rgb(239,68,68)}
  #lptv-view-home .lv-card-bottom{display:flex;align-items:flex-end;justify-content:space-between;gap:8px}
  #lptv-view-home .lv-card-meta{min-width:0}
  #lptv-view-home .lv-card-name{font-size:19px;font-weight:700;line-height:1.26;overflow:hidden;
    text-overflow:ellipsis;white-space:nowrap}
  #lptv-view-home .lv-card-prog{font-size:13px;font-weight:400;line-height:1.38;color:rgba(203,213,225,1);
    overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:5px}
  #lptv-view-home .lv-card-num{font-family:Inter,sans-serif;font-size:18px;font-weight:700;line-height:1.2;
    color:#fff;flex-shrink:0}
  #lptv-view-home .lv-card.cur .lv-card-name{color:rgb(15,23,42)}
  #lptv-view-home .lv-card.cur .lv-card-prog{color:rgb(100,116,139)}
  #lptv-view-home .lv-card.cur .lv-card-num{color:rgb(51,65,85)}
  /* 选中+焦点: 保持设计稿白色选中卡, 焦点用蓝色描边环表达 (不覆盖选中样式) */
  #lptv-view-home .lv-card.focus.cur{background:rgb(255,255,255);border:2px solid var(--accent2);
    box-shadow:0 0 0 3px rgba(77,124,254,.40),0 16px 40px rgba(0,0,0,.45)}
  #lptv-view-home .lv-card.focus.cur .lv-card-name{color:rgb(15,23,42)}
  #lptv-view-home .lv-card.focus.cur .lv-card-prog{color:rgb(100,116,139)}
  #lptv-view-home .lv-card.focus.cur .lv-card-num{color:rgb(51,65,85)}
  /* 未选中卡的焦点: 蓝色半透明底 (遥控焦点可见) */
  #lptv-view-home .lv-card.focus .lv-card-name{color:var(--tx)}
  #lptv-view-home .lv-card.focus .lv-card-prog{color:rgba(203,213,225,1)}
  #lptv-view-home .lv-card.focus .lv-card-num{color:#fff}
  /* 页码指示: 激活 22x5 白色胶囊, 其余 5x5 灰点 (设计稿) */
  #lptv-view-home .lv-home-pages{display:flex;align-items:center;gap:8px}
  #lptv-view-home .lv-home-page-dot{width:5px;height:5px;border-radius:9999px;
    background:rgba(148,163,184,.6)}
  #lptv-view-home .lv-home-page-dot.on{width:22px;background:rgb(255,255,255)}
  /* 收藏空态 (设计稿: 无收藏时提示长按 OK) */
  #lptv-view-home .lv-home-empty{display:flex;align-items:center;justify-content:center;
    width:100%;height:190px;font-size:15px;font-weight:400;color:var(--tx2)}
  /* 底部提示: 单行居中 (设计稿 13px rgba(148,163,184,1)) */
  #lptv-view-home .lv-home-foot{display:flex;flex-direction:column;align-items:center;
    justify-content:center;gap:6px;flex-shrink:0;padding-top:18px}
  #lptv-view-home .lv-home-tips{display:flex;align-items:center;gap:8px;font-size:13px;
    font-weight:400;color:rgba(148,163,184,1);line-height:1.38}
  #lptv-view-home .lv-home-last{font-size:13px;font-weight:400;color:rgba(148,163,184,.85);line-height:1.38}
  /* 底部操作提示 (设计稿: 纯文字单行) */
  #lptv-view-home .lv-home-foot{flex-shrink:0;display:flex;flex-direction:column;align-items:center;
    justify-content:center;gap:6px;padding-top:28px}
  #lptv-view-home .lv-home-tips{display:flex;align-items:center;gap:8px;font-size:13px;
    font-weight:400;color:rgba(148,163,184,1);line-height:1.38}
  #lptv-view-home .lv-home-tips .tip{display:flex;align-items:center;gap:8px}
  #lptv-view-home .lv-home-tips .sep{width:1px;height:16px;background:var(--glass-2-active-fill)}
  #lptv-view-home .lv-home-tips svg{opacity:.7}
  #lptv-view-home .lv-home-last{font-size:13px;font-weight:400;color:rgba(148,163,184,.85);line-height:1.38}
  #lptv-root.perf .lv-home-tips{backdrop-filter:none;-webkit-backdrop-filter:none}

  /* 播放界面 (状态2/3) — 设计稿 d9c-1: 液态玻璃信息层 + 玻璃控制栏 */
  #lptv-view-playing{position:absolute;inset:0;flex-direction:column;overflow:hidden;background:transparent}
  /* 播放画面顶部渐变区 = 窗口拖动手柄 (重写后无可见顶栏, 顶部组件即此渐变条):
     悬停出现小手光标, 按住拖动窗口。pointer-events:auto 让小手/拖动生效;
     事件仍冒泡到根, 悬停呼出控制栏/双击全屏不受影响。 */
  #lptv-view-playing .lv-play-mask-top{position:absolute;left:0;right:0;top:0;height:280px;
    background:linear-gradient(180deg,rgba(5,7,14,.85),rgba(5,7,14,0));
    pointer-events:auto;cursor:grab}
  #lptv-view-playing .lv-play-mask-top:active{cursor:grabbing}
  #lptv-view-playing .lv-play-mask-bottom{position:absolute;left:0;right:0;bottom:0;height:300px;
    background:linear-gradient(0deg,rgba(5,7,14,.78),transparent);pointer-events:none}
  /* 早交接后的加载胶囊: 轻量、无毛玻璃, 只占画面底部一条; 帧到即隐藏。 */
  #lptv-view-playing .lv-stream-loading{position:absolute;left:50%;bottom:120px;
    transform:translateX(-50%);display:none;align-items:center;gap:10px;height:42px;
    padding:0 18px;border-radius:21px;background:rgba(0,0,0,.6);
    border:1px solid var(--glass-2-stroke);color:var(--tx);font-size:14px;line-height:1;
    pointer-events:none;z-index:4}
  #lptv-view-playing .lv-stream-loading.on{display:flex}
  #lptv-view-playing .lv-stream-loading .lv-stream-spin{width:16px;height:16px;
    border-radius:50%;border:2px solid rgba(255,255,255,.22);border-top-color:#6AA8FF;
    animation:lvstreamspin .9s linear infinite}
  @keyframes lvstreamspin{to{transform:rotate(360deg)}}
  @media (prefers-reduced-motion: reduce){
    #lptv-view-playing .lv-stream-loading .lv-stream-spin{animation:none}
  }
  #lptv-view-playing .lv-play-top{position:absolute;left:64px;right:64px;top:48px;height:68px;
    display:flex;align-items:flex-start;justify-content:space-between}
  #lptv-view-playing .lv-play-top-time{justify-content:flex-end}
  #lptv-view-playing .lv-play-top .lv-play-status{opacity:0;visibility:hidden;transition:opacity .18s}
  #lptv-root.show-controls[data-state=playing] #lptv-view-playing .lv-play-top .lv-play-status{
    opacity:1;visibility:visible}
  #lptv-root.show-controls[data-state=playing] #lptv-view-playing .lv-play-top{display:flex}
  #lptv-view-playing .lv-play-ch{display:flex;align-items:center;gap:18px}
  #lptv-view-playing .lv-play-logo{width:68px;height:68px;border-radius:22px;background:var(--logo);
    display:flex;align-items:center;justify-content:center;overflow:hidden;
    box-shadow:0 10px 26px rgba(0,0,0,.35)}
  #lptv-view-playing .lv-play-logo img{width:52px;height:52px;object-fit:contain}
  #lptv-view-playing .lv-play-name-row{display:flex;align-items:center;gap:10px}
  #lptv-view-playing .lv-play-name{font-size:26px;font-weight:700;line-height:1.23}
  #lptv-view-playing .lv-live-badge{height:26px;padding:0 12.67px;border-radius:13px;
    background:rgba(255,90,90,.3);border:1px solid rgba(255,90,90,.5);color:#fff;
    display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:500}
  #lptv-view-playing .lv-live-dot{width:6px;height:6px;border-radius:50%;background:#ff5a5a}
  #lptv-view-playing .lv-quality-badge{height:26px;padding:0 12.67px;border-radius:13px;
    background:var(--glass-2-fill);border:1px solid var(--glass-2-stroke);color:#fff;
    display:inline-flex;align-items:center;font-size:12px;font-weight:600;
    font-family:Inter,sans-serif;letter-spacing:.083px}
  #lptv-view-playing .lv-play-sub{margin-top:8px;font-size:16px;line-height:1.5;
    color:var(--tx2)}
  #lptv-view-playing .lv-play-status{display:flex;flex-direction:column;align-items:flex-end;gap:10px}
  #lptv-view-playing .lv-time-hint{height:42px;padding:0 16.67px;border-radius:21px;gap:10px;
    background:rgba(0,0,0,.25);border:1px solid var(--glass-2-stroke);
    display:flex;align-items:center;font-size:20px;font-weight:600;
    backdrop-filter:blur(18px) saturate(180%);-webkit-backdrop-filter:blur(18px) saturate(180%);
    box-shadow:inset 0 1px 0 rgba(255,255,255,.18)}
  #lptv-view-playing .lv-time-hint #lv-time-hint{font-family:Inter,sans-serif;font-size:20px;
    font-weight:600;line-height:1.2}
  #lptv-view-playing .lv-time-date{font-size:14px;font-weight:400;color:var(--tx3)}
  /* 音量组件: 点击音量图标后浮出 (设计稿 cb42-8 音量组: 横向轨道+数值+静音图标),
     音量逻辑不变 (TV=video 元素音量; mobile=系统媒体音量, 组件隐藏)。 */
  #lptv-view-playing .lv-vol-hint{position:absolute;bottom:240px;right:64px;z-index:3;
    padding:10px 16px;border-radius:9999px;
    /* 设计稿音量提示: 黑 0.25 透色玻璃 + 白色 0.2 发丝边 */
    background:rgba(0,0,0,.35);border:1px solid var(--glass-2-stroke);
    display:none;flex-direction:row;align-items:center;gap:12px;
    font-size:12px;font-weight:600;color:var(--tx);
    backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%)}
  #lptv-view-playing .lv-vol-hint .lv-vol-ico{display:flex;align-items:center;
    justify-content:center;width:36px;height:36px;border-radius:18px;
    color:var(--tx);cursor:pointer;transition:background .14s}
  #lptv-view-playing .lv-vol-hint .lv-vol-ico:hover{background:rgba(255,255,255,.14)}
  #lptv-view-playing .lv-vol-hint .lv-vol-track{position:relative;width:160px;height:6px;
    border-radius:3px;background:var(--glass-2-active-fill);overflow:hidden;
    cursor:pointer;touch-action:none}
  #lptv-view-playing .lv-vol-hint .lv-vol-fill{position:absolute;left:0;top:0;bottom:0;
    width:0;border-radius:3px;background:#4d7cfe;transition:width .15s ease;
    pointer-events:none}
  #lptv-view-playing .lv-vol-hint .lv-vol-val{font-family:Inter,sans-serif;font-size:14px;
    font-weight:600;color:var(--tx);min-width:34px;text-align:right;line-height:1.2}
  /* 播放控制栏左段: 频道信息块 (设计稿 台标+频道文字+直播标记); 手机端隐藏只留按钮 */
  #lptv-view-playing .lv-play-chinfo{display:flex;align-items:center;gap:12px;margin-left:16px;min-width:0}
  #lptv-view-playing .lv-play-chlogo{width:44px;height:44px;border-radius:12px;background:var(--logo);
    display:flex;align-items:center;justify-content:center;overflow:hidden;flex-shrink:0}
  #lptv-view-playing .lv-play-chlogo img{width:100%;height:100%;object-fit:contain}
  #lptv-view-playing .lv-play-chmeta{min-width:0}
  #lptv-view-playing .lv-play-chname{font-size:17px;font-weight:600;color:var(--tx);
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:260px;line-height:1.25}
  #lptv-view-playing .lv-play-live{display:flex;align-items:center;gap:5px;font-size:12px;
    font-weight:600;color:rgb(239,68,68);margin-top:2px}
  #lptv-view-playing .lv-play-live .lv-live-dot{width:6px;height:6px;border-radius:50%;
    background:rgb(239,68,68)}
  #lptv-root.mobile #lptv-view-playing .lv-play-chinfo{display:none}

  /* 播放控制栏 (状态3): 默认隐藏, root.show-controls 时显示 */
  #lptv-view-playing .lv-play-controls{position:absolute;left:64px;right:64px;bottom:52px;
    display:none;flex-direction:column;gap:16px;background:rgba(17,24,39,.96);
    border-radius:24px;padding:26.67px;box-shadow:0 20px 60px rgba(0,0,0,.5)}
  #lptv-root.show-controls[data-state=playing] #lptv-view-playing .lv-play-controls{display:flex}
  #lptv-view-playing .lv-progress-row{display:flex;align-items:center;gap:16px}
  #lptv-view-playing .lv-prog-time{font-size:13px;font-weight:500;color:#fff;
    font-family:Inter,sans-serif;flex:0 0 auto;line-height:1.31}
  #lptv-view-playing .lv-prog-time#lv-prog-end{color:rgb(148,163,184)}
  #lptv-view-playing .lv-prog-track{flex:1;height:5px;border-radius:9999px;
    background:rgba(255,255,255,.25);position:relative;cursor:pointer}
  #lptv-view-playing .lv-prog-fill{position:absolute;left:0;top:0;height:100%;border-radius:9999px;
    background:rgb(56,189,248)}
  #lptv-view-playing .lv-prog-dot{position:absolute;top:50%;width:14px;height:14px;border-radius:50%;
    background:#fff;transform:translate(-50%,-50%);box-shadow:0 0 8px rgba(255,255,255,.5)}
  /* 控件三段行 (设计稿 cb42-8): 左=频道信息, 中=频道/主页/节目单, 右=音量 */
  #lptv-view-playing .lv-controls-row{display:flex;align-items:center;justify-content:space-between;
    gap:16px}
  #lptv-view-playing .lv-bar-col{display:flex;align-items:center}
  #lptv-view-playing .lv-bar-col.left{flex:1;min-width:0}
  #lptv-view-playing .lv-bar-col.center{flex:0 0 auto;justify-content:center;gap:16px}
  #lptv-view-playing .lv-bar-col.right{flex:1;justify-content:flex-end}
  #lptv-view-playing .lv-nav-item{display:flex;flex-direction:column;align-items:center;gap:5px;width:84px}
  #lptv-view-playing .lv-nav-btn{width:84px;height:44px;padding:0;border-radius:9999px;border:none;
    cursor:pointer;background:rgba(255,255,255,.12);color:#fff;
    display:flex;align-items:center;justify-content:center;transition:background .16s}
  #lptv-view-playing .lv-nav-btn:hover{background:rgba(255,255,255,.2)}
  /* 频道按钮默认不再显示选中/焦点态 (与主页/节目单一致, 不默认高亮) */
  #lptv-view-playing .lv-nav-ch .lv-nav-btn.on{background:#fff;color:rgb(15,23,42)}
  #lptv-view-playing .lv-nav-label{font-size:12px;font-weight:500;color:rgb(203,213,225);line-height:1.25}
  #lptv-view-playing .lv-nav-btn .ico{display:flex;align-items:center}
  #lptv-view-playing .lv-nav-btn .ico svg{width:21px;height:21px}
  #lptv-view-playing .lv-bar-vol.muted{color:#ff8a8a}
  #lptv-view-playing .lv-nav-btn *,
  #lptv-view-home .lv-theme-toggle *,
  #lptv-view-home .lv-settings-btn *{cursor:pointer}
  /* 左段频道信息 (设计稿: 台标44/圆角12 + 名称17/700 + LIVE红标 + 节目13) */
  #lptv-view-playing .lv-play-chinfo{display:flex;align-items:center;gap:14px;min-width:0}
  #lptv-view-playing .lv-play-chlogo{width:44px;height:44px;border-radius:12px;background:var(--logo);
    display:flex;align-items:center;justify-content:center;overflow:hidden;flex-shrink:0}
  #lptv-view-playing .lv-play-chlogo img{width:100%;height:100%;object-fit:contain}
  #lptv-view-playing .lv-play-chmeta{min-width:0}
  #lptv-view-playing .lv-play-chname-row{display:flex;align-items:center;gap:8px}
  #lptv-view-playing .lv-play-chname{font-size:17px;font-weight:700;color:#fff;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:300px;line-height:1.29}
  #lptv-view-playing .lv-live-badge{display:inline-flex;align-items:center;gap:5px;padding:3px 8px;
    border-radius:9999px;background:rgb(239,68,68);color:#fff;font-size:10px;font-weight:700;
    line-height:1.3}
  #lptv-view-playing .lv-live-dot{width:6px;height:6px;border-radius:50%;background:#fff}
  #lptv-view-playing .lv-play-chprog{font-size:13px;font-weight:400;color:rgb(203,213,225);
    margin-top:3px;line-height:1.38;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:340px}
  /* 旧玻璃条/胶囊按钮规则保留兼容 (新结构已不使用) */


  /* 左侧频道面板 (状态4) — 设计稿 dcc-1: 液态玻璃面板 + 圆角控件 */
  #lptv-view-left{position:absolute;inset:0;background:rgba(6,10,18,.5)}
  #lptv-view-left .lv-left-panel{position:absolute;left:0;top:0;bottom:0;width:440px;box-sizing:border-box;
    background:rgba(17,24,39,.96);border:none;border-right:1px solid rgba(148,163,184,.25);
    box-shadow:24px 0 60px rgba(0,0,0,.5);
    display:flex;flex-direction:column;padding:28px 28.67px 28px 28px;gap:16px}
  #lptv-view-left .lv-left-head{display:flex;align-items:center;justify-content:space-between;
    flex-shrink:0}
  #lptv-view-left .lv-left-title{display:flex;align-items:center;gap:8px;font-size:20px;font-weight:700}
  #lptv-view-left .lv-left-title svg{width:19px;height:19px;opacity:.9}
  #lptv-view-left .lv-left-count{font-size:12px;font-weight:400;color:rgb(148,163,184)}
  #lptv-view-left .lv-left-tabs{display:flex;gap:8px;flex-shrink:0}
  #lptv-view-left .lv-left-tab{flex:1;padding:9px 0;border-radius:9999px;
    border:1px solid rgba(255,255,255,.2);
    background:rgba(255,255,255,.1);color:rgb(226,232,240);font-size:14px;font-weight:500;
    cursor:pointer;text-align:center;transition:background .14s,color .14s}
  /* 选中态与设置面板标签一致: 主题蓝底白字 + 蓝色柔光 (不再用白底深字) */
  #lptv-view-left .lv-left-tab.on{background:var(--accent);border-color:transparent;color:#fff;font-weight:700;
    box-shadow:0 6px 18px rgba(77,124,254,.35)}
  #lptv-view-left .lv-left-list{flex:1;overflow-y:auto;padding:0;display:flex;
    flex-direction:column;gap:6px;scrollbar-width:none;-ms-overflow-style:none}
  #lptv-view-left .lv-left-list::-webkit-scrollbar{width:0;height:0}
  #lptv-view-left .lv-left-item{height:66px;flex-shrink:0;display:flex;align-items:center;gap:10px;
    border-radius:12px;background:transparent;border:none;padding:0 10px;cursor:pointer;
    transition:background .14s}
  #lptv-view-left .lv-left-item:hover{background:rgba(255,255,255,.06)}
  #lptv-view-left .lv-left-item.cur{background:#fff}
  /* 频道列表收藏按钮: 台标左侧的爱心, 未收藏=空心灰, 已收藏=红色实心 */
  #lptv-view-left .lv-left-fav{width:26px;height:26px;flex-shrink:0;padding:0;border:none;
    border-radius:13px;background:transparent;color:rgb(148,163,184);cursor:pointer;
    display:flex;align-items:center;justify-content:center;transition:background .14s,color .14s}
  #lptv-view-left .lv-left-fav:hover{background:rgba(255,255,255,.14)}
  #lptv-view-left .lv-left-fav.on{color:#ff5a5a}
  #lptv-view-left .lv-left-fav.on svg{fill:#ff5a5a;stroke:#ff5a5a}
  #lptv-view-left .lv-left-fav svg{width:18px;height:18px;display:block}
  #lptv-view-left .lv-left-item.cur .lv-left-fav{color:rgb(100,116,139)}
  #lptv-view-left .lv-left-item.cur .lv-left-fav.on{color:#ff5a5a}
  #lptv-view-left .lv-left-logo{width:34px;height:34px;border-radius:9px;background:var(--logo);
    flex-shrink:0;display:flex;align-items:center;justify-content:center;overflow:hidden}
  #lptv-view-left .lv-left-logo img{width:100%;height:100%;object-fit:contain}
  #lptv-view-left .lv-left-meta{width:118px;flex-shrink:0;display:flex;flex-direction:column;gap:2px}
  #lptv-view-left .lv-left-name{font-size:14px;font-weight:500;color:#fff;overflow:hidden;
    text-overflow:ellipsis;white-space:nowrap}
  #lptv-view-left .lv-left-sub{font-size:11px;font-weight:400;color:rgb(148,163,184);overflow:hidden;
    text-overflow:ellipsis;white-space:nowrap}
  #lptv-view-left .lv-left-prog{flex:1;min-width:0;font-size:12px;font-weight:400;color:rgb(203,213,225);
    overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  #lptv-view-left .lv-left-chev{display:flex;align-items:center;line-height:1;
    color:rgb(148,163,184);flex-shrink:0}
  #lptv-view-left .lv-left-chev svg{width:19px;height:19px}
  #lptv-view-left .lv-left-item.cur .lv-left-name{color:rgb(15,23,42);font-weight:700}
  #lptv-view-left .lv-left-item.cur .lv-left-sub{color:rgb(2,132,199);font-weight:600}
  #lptv-view-left .lv-left-item.cur .lv-left-prog{color:rgb(51,65,85);font-weight:600}
  #lptv-view-left .lv-left-item.cur .lv-left-chev{color:rgb(15,23,42)}
  #lptv-view-left .lv-left-item.cur .lv-left-chev svg{width:17px;height:17px}
  #lptv-view-left .lv-left-foot{flex-shrink:0;display:flex;align-items:center;
    justify-content:space-between;font-size:12px;color:rgb(148,163,184)}

  /* 右侧节目单面板 (状态5) — 设计稿 d542-8: 透色平涂面板 */
  #lptv-view-right{position:absolute;inset:0;background:rgba(6,10,18,.5)}
  #lptv-view-right .lv-right-panel{position:absolute;right:0;top:0;bottom:0;width:520px;box-sizing:border-box;
    background:rgba(17,24,39,.96);border:none;border-left:1px solid rgba(148,163,184,.25);
    box-shadow:-24px 0 60px rgba(0,0,0,.5);
    display:flex;flex-direction:column;padding:28px 28px 28px 28.67px;gap:16px}
  #lptv-view-right .lv-right-head{display:flex;align-items:center;justify-content:space-between;
    flex-shrink:0}
  #lptv-view-right .lv-right-title{display:flex;align-items:center;gap:8px;font-size:20px;font-weight:700}
  #lptv-view-right .lv-right-title svg{width:19px;height:19px;opacity:.9}
  #lptv-view-right .lv-right-ch{font-size:12px;font-weight:400;color:rgb(148,163,184)}
  #lptv-view-right .lv-right-tabs{display:flex;gap:8px;flex-shrink:0}
  #lptv-view-right .lv-right-tab{flex:1;padding:7.67px 0.67px;border-radius:12px;
    border:1px solid rgba(255,255,255,.2);
    display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1px;
    background:rgba(255,255,255,.1);color:rgb(226,232,240);cursor:pointer;
    transition:background .14s,color .14s}
  #lptv-view-right .lv-right-tab .dt{font-size:13px;font-weight:500;line-height:1.38}
  #lptv-view-right .lv-right-tab .dw{font-size:10px;font-weight:400;line-height:1.3;color:rgb(148,163,184)}
  #lptv-view-right .lv-right-tab.on{background:var(--accent);border-color:transparent;
    padding:7px 0;color:#fff;box-shadow:0 6px 18px rgba(77,124,254,.35)}
  #lptv-view-right .lv-right-tab.on .dt{font-weight:700}
  #lptv-view-right .lv-right-tab.on .dw{font-weight:600;color:rgba(255,255,255,.78)}
  /* 日期卡片正下方悬挂的小铃铛: 该日有预约才显示; 无预约不显示 */
  #lptv-view-right .lv-right-tab{position:relative}
  #lptv-view-right .lv-right-tab .lv-tab-bell{position:absolute;left:50%;bottom:-13px;
    transform:translateX(-50%);display:none;z-index:3;pointer-events:none;
    width:12px;height:12px;color:rgb(56,189,248);line-height:0}
  #lptv-view-right .lv-right-tab .lv-tab-bell svg{display:block;width:12px;height:12px}
  #lptv-view-right .lv-right-list{flex:1;overflow-y:auto;padding:0;display:flex;
    flex-direction:column;gap:6px;scrollbar-width:none;-ms-overflow-style:none}
  #lptv-view-right .lv-right-list::-webkit-scrollbar{width:0;height:0}
  #lptv-view-right .lv-right-item{height:58px;flex-shrink:0;display:flex;align-items:center;gap:10px;
    border-radius:12px;background:transparent;border:none;padding:0 12px;cursor:pointer;
    transition:background .14s}
  #lptv-view-right .lv-right-item:hover{background:rgba(255,255,255,.06)}
  #lptv-view-right .lv-right-item.now{background:rgb(255,255,255)}
  #lptv-view-right .lv-right-item.now .lv-right-time{color:rgb(2,132,199);font-weight:700}
  #lptv-view-right .lv-right-item.now .lv-right-pt{color:rgb(15,23,42);font-weight:700}
  #lptv-view-right .lv-right-nowbar{display:flex;align-items:center;flex-shrink:0}
  #lptv-view-right .lv-right-nowbar .track{width:44px;height:4px;border-radius:9999px;
    background:rgb(203,213,225);position:relative;overflow:hidden}
  #lptv-view-right .lv-right-nowbar .fill{position:absolute;left:0;top:0;height:100%;
    border-radius:9999px;background:rgb(2,132,199)}
  #lptv-view-right .lv-right-item.focus{box-shadow:inset 0 0 0 2px rgba(56,189,248,.55)}
  #lptv-view-right .lv-right-time{width:46px;flex-shrink:0;font-family:Inter,sans-serif;
    font-size:12px;font-weight:500;color:rgb(148,163,184)}
  #lptv-view-right .lv-right-meta{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
  #lptv-view-right .lv-right-pt{font-size:14px;font-weight:400;color:rgb(148,163,184);
    overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  #lptv-view-right .lv-right-prog{display:flex;align-items:center;gap:8px}
  #lptv-view-right .lv-right-prog .track{width:220px;height:4px;border-radius:2px;
    background:var(--glass-2-active-fill);position:relative;flex-shrink:0}
  #lptv-view-right .lv-right-prog .fill{position:absolute;left:0;top:0;height:100%;
    border-radius:2px;background:var(--accent2)}
  #lptv-view-right .lv-right-prog .pct{font-size:12px;color:var(--tx3)}
  #lptv-view-right .lv-right-status{flex-shrink:0;font-size:13px;color:var(--tx-weak)}
  #lptv-view-right .lv-right-badge{flex-shrink:0;height:28px;padding:0 12px;border-radius:14px;
    display:inline-flex;align-items:center;gap:6px;background:rgba(77,124,254,.3);
    border:1px solid rgba(77,124,254,.6);color:#fff;font-size:13px;font-weight:600}
  #lptv-view-right .lv-right-badge .dot{width:6px;height:6px;border-radius:3px;background:var(--accent2)}
  #lptv-view-right .lv-right-book{flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;gap:5px;
    padding:4.67px 10.67px;border-radius:9999px;background:transparent;
    border:1px solid rgb(56,189,248);
    color:rgb(56,189,248);font-size:11px;font-weight:600;cursor:pointer;line-height:1}
  #lptv-view-right .lv-right-book .ic{display:inline-flex;align-items:center;line-height:1;font-size:13px}
  #lptv-view-right .lv-right-book .ic svg{display:block;vertical-align:middle;
    /* 铃铛图标字形在 SVG 框内偏下: 上移 0.4px 使其光学中心与"预约"文字中心重合 */
    transform:translateY(-0.4px)}
  #lptv-view-right .lv-right-book:hover{background:rgba(56,189,248,.12)}
  #lptv-view-right .lv-right-book.on{color:rgb(226,232,240);font-weight:500;
    border-color:rgba(255,255,255,.25)}
  #lptv-view-right .lv-right-book.on:hover{background:rgba(255,255,255,.08)}
  #lptv-view-right .lv-right-empty{display:flex;align-items:center;justify-content:center;
    padding:40px 0;font-size:14px;font-weight:400;color:var(--tx3)}
  #lptv-view-right .lv-right-foot{height:24px;flex-shrink:0;margin-top:18px;display:flex;
    align-items:center;justify-content:space-between;font-size:13px;color:var(--tx3)}
  #lptv-view-right .lv-right-foot .warn{color:var(--tx3)}

  /* 面板背后的液态玻璃胶囊 (设计稿右侧/左侧画面区信息层) */
  #lptv-root .lv-glass-capsule{position:relative;height:56px;display:flex;align-items:center;gap:12px;padding:0 18px;
    border-radius:28px;background:var(--glass-3-fill);border:1px solid var(--glass-3-stroke);
    color:var(--tx);font-size:15px;
    backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%);
    box-shadow:inset 0 1px 0 var(--glass-1-hi-soft)}
  #lptv-root .lv-hint-capsule{position:relative;height:44px;display:flex;align-items:center;gap:8px;padding:0 18px;
    border-radius:22px;background:var(--glass-3-fill);border:1px solid var(--glass-3-stroke);
    color:var(--tx2);font-size:14px;
    backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%)}
  #lptv-root .lv-hint-capsule svg{opacity:.7}
  /* 面板画面区 (点击收起): 铺满整屏, 面板叠在其上 (DOM 在后, 天然更高)。
     铺满而非只占"面板右侧余量" —— 否则面板与视频区之间留有 180~260px 死区,
     点击既不收起面板也不选中任何内容, 用户以为"点击不显示"失效。
     点击面板外部任意处 (含顶部/底部/左右) 都收起面板, 符合"点击显示、点击隐藏"。 */
  #lptv-view-left .lv-left-scene{position:absolute;inset:0;
    padding:48px 56px;display:flex;flex-direction:column;justify-content:flex-end;
    pointer-events:auto;cursor:pointer}
  #lptv-view-right .lv-right-scene{position:absolute;inset:0;
    padding:48px 56px;display:flex;flex-direction:column;justify-content:flex-end;
    pointer-events:auto;cursor:pointer}
  /* 面板/播放控制栏不再做 --lv-panel-dx 平移补偿 (已移除): 该补偿按单一环境实测
     偏移 (1425*(1-s)) 校准, 在 CDE/容器窗口尺寸下过补偿, 导致频道/节目单面板与
     播放控制栏水平错位 (实测非 perf 下布局本就正确, 平移是错位唯一来源)。
     恢复自然定位 (transform:none), 与面板滑入滑出动画(在子元素上)不冲突。 */
  /* 频道/节目单面板滑入滑出: 频道从左侧滑入(向右), 节目单从右侧滑入(向左)。
     过渡用 iOS 式抽屉曲线 cubic-bezier(.32,.72,0,1) (animate 技能推荐), 比原
     .16,1,.3,1 生硬快起更柔和顺滑; 时长加长到 ~360ms 让滑入更舒缓; 容器淡入淡出
     改 ease-out (不用 ease-in, 避免开头迟钝)。
     滑出(关闭)用缓动曲线 cubic-bezier(.42,0,.58,1)(ease-in-out) + 与淡出同长 .32s:
     原用 .4,0,.2,1 快中段, 在软件合成(低帧率)下中段单帧位移过大(实测 .32s 曲线
     单帧最大位移 367px, ease-in-out 仅 202px), 且宽节目单(780px)比频道(620px)更
     明显 → 视觉上"先显示又瞬移/回弹"而非平滑滑出; ease-in-out 峰值速度更低, 低
     帧率下每帧位移更均匀, 滑出全程可见。淡出 .32s 与滑出同长避免面板先淡尽再滑动。 */
  /* 频道/节目单侧边栏: 用户要求点击显示、无动画。打开/关闭由 JS 直接切 data-state
     (openLeftPanel/openRightPanel/closeOverlay), 面板瞬间出现/消失, 不做任何滑入滑出
     或淡入淡出 —— 这里不给面板视图写动画, 避免残留 keyframe/transition 造成"先显示
     又瞬移"或压住内联样式。 */
  #lptv-root[data-state=leftPanel] #lptv-view-left,
  #lptv-root[data-state=rightPanel] #lptv-view-right{animation:none}
  #lptv-root .lv-scene-top{display:flex;align-items:flex-start;justify-content:space-between}
  #lptv-root .lv-scene-bottom{display:flex;align-items:center;gap:18px}
  /* 频道面板打开时, 返回/OK 提示在右侧画面区的最右边 (设计稿 dcc-1);
     节目单面板打开时保持左侧 (设计稿 53d) */
  #lptv-view-left .lv-scene-bottom{justify-content:flex-end}
  #lptv-root .lv-cap-logo{width:34px;height:34px;border-radius:11px;background:var(--logo);flex-shrink:0;
    display:flex;align-items:center;justify-content:center;overflow:hidden}
  #lptv-root .lv-cap-logo img{width:26px;height:26px;object-fit:contain}
  #lptv-root .lv-clock-capsule{height:42px;border-radius:21px;gap:10px;padding:0 16px}
  #lptv-root .lv-clock-time{font-size:20px;font-weight:600}
  #lptv-root .lv-clock-date{font-size:14px;color:var(--tx3)}
  #lptv-root .lv-scene-ch{display:flex;align-items:center;gap:16px}
  #lptv-root .lv-scene-logo{width:60px;height:60px;border-radius:19px;background:var(--logo);
    display:flex;align-items:center;justify-content:center;overflow:hidden;
    box-shadow:0 10px 26px rgba(0,0,0,.35)}
  #lptv-root .lv-scene-logo img{width:44px;height:44px;object-fit:contain}
  #lptv-root .lv-scene-info{display:flex;flex-direction:column;gap:6px}
  #lptv-root .lv-scene-name-row{display:flex;align-items:center;gap:10px}
  #lptv-root .lv-scene-name{font-size:24px;font-weight:700}
  #lptv-root .lv-scene-live{height:24px;padding:0 10px;border-radius:12px;
    background:rgba(255,90,90,.3);border:1px solid rgba(255,90,90,.5);color:#fff;
    font-size:12px;font-weight:600;display:inline-flex;align-items:center;gap:6px}
  #lptv-root .lv-scene-live .lv-live-dot{width:6px;height:6px;border-radius:50%;
    background:var(--live);display:inline-block}
  #lptv-root .lv-scene-sub{font-size:15px;color:var(--tx2)}

  /* 容器(软件合成)下关闭毛玻璃, 保留半透明玻璃底色 */
  #lptv-root.perf .lv-left-panel,#lptv-root.perf .lv-right-panel,
  #lptv-root.perf .lv-glass-capsule,#lptv-root.perf .lv-hint-capsule,
  #lptv-root.perf .lv-home-last,
  #lptv-root.perf .lv-vol-hint,#lptv-root.perf .lv-time-hint{
    backdrop-filter:none;-webkit-backdrop-filter:none}
  #lptv-root.perf .lv-glass-bar{backdrop-filter:none;-webkit-backdrop-filter:none}
  #lptv-root.perf .lv-card::after,#lptv-root.perf .lv-left-item::after,#lptv-root.perf .lv-right-item::after,#lptv-root.perf .lv-set-row::after{transition:none}
  /* 软件合成下切台信息卡也按设计稿用透色玻璃 (不再换成深色实底) */
  #lptv-root.perf .lv-sw-card{
    backdrop-filter:none;-webkit-backdrop-filter:none;
    background:var(--glass-2-fill)}

  /* 数字键频道输入 OSD: 遥控/键盘按数字时, 右上角显示正在输入的数字,
     输入完成(900ms/3 位)后自动隐藏并切台。 */
  #lptv-digit-osd{position:absolute;top:48px;right:64px;z-index:2147483100;display:none;
    align-items:center;justify-content:center;min-width:96px;height:72px;padding:0 20px;
    border-radius:18px;background:var(--glass-3-fill);border:1px solid var(--glass-3-stroke);
    color:var(--tx);font-family:Inter,sans-serif;font-size:38px;font-weight:800;
    letter-spacing:.06em;box-shadow:0 14px 40px rgba(0,0,0,.45)}
  #lptv-digit-osd.on{display:flex}
  #lptv-root.mobile #lptv-digit-osd{top:24px;right:24px;height:52px;font-size:26px}

  /* 切换台加载中 (状态6) — 全屏遮罩盖住上一频道 (不可见), 遮罩上显示
     中心光环/圆环/品牌图标 + 圆环下方信息卡。切台完成
     (画面真正就绪) 后整层随切换态一起淡出 → 遮罩/光环/图标/卡片
     全部消失, 直接进播放界面 (与重构前逻辑一致)。 */
  #lptv-view-switching{position:absolute;inset:0;background:transparent;pointer-events:none}
  /* 不透明暗色遮罩: 上一频道完全不可见 (不用抓帧, 也省掉 canvas+JPEG 编码) */
  #lptv-view-switching .lv-sw-dim{position:absolute;inset:0;background:#05070e}
  #lptv-root[data-state=switching] [data-view=playing]{display:flex}
  /* 切换态: 播放视图只保留视频作背景, 隐藏其装饰层/控制栏/顶栏 */
  #lptv-root[data-state=switching] #lptv-view-playing .lv-play-mask-top,
  #lptv-root[data-state=switching] #lptv-view-playing .lv-play-mask-bottom,
  #lptv-root[data-state=switching] #lptv-view-playing .lv-play-top,
  #lptv-root[data-state=switching] #lptv-view-playing .lv-play-controls{display:none}
  /* 切台页只保留最内圈: 220 圆 + 图标 + 弧; 外层 620/420 两圈已去掉。 */
  #lptv-view-switching .lv-sw-halo3{position:absolute;left:50%;top:50%;
    width:320px;height:320px;transform:translate(-50%,-50%);border-radius:50%;
    background:rgba(56,189,248,.05);border:1px solid rgba(255,255,255,.06);
    animation:lvswbreath 3.2s ease-in-out infinite}
  @keyframes lvswbreath{0%,100%{transform:translate(-50%,-50%) scale(1);opacity:.7}
    50%{transform:translate(-50%,-50%) scale(1.05);opacity:1}}
  /* 圆+图标+信息卡作为一组垂直居中, 不再让卡片单独贴屏幕底部。 */
  #lptv-view-switching .lv-sw-stack{position:absolute;left:50%;top:50%;
    transform:translate(-50%,-50%);display:flex;flex-direction:column;align-items:center;
    gap:16px;pointer-events:none;animation:lvswin-stack .38s ease-out both}
  @keyframes lvswin-stack{from{opacity:0;transform:translate(-50%,calc(-50% + 8px))}
    to{opacity:1;transform:translate(-50%,-50%)}}
  @keyframes lvswin{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
  #lptv-view-switching .lv-sw-card{animation:lvswin .38s ease-out both;animation-delay:.05s}
  /* 信息卡随圆环一起作为 .lv-sw-stack 的成员垂直居中, 不再用 top:calc(50%+330px)。 */
  #lptv-view-switching .lv-sw-below{position:relative;left:auto;right:auto;top:auto;
    display:flex;justify-content:center;pointer-events:auto}
  #lptv-view-switching .lv-sw-card{width:460px;border-radius:28px;padding:20.67px 22.67px;
    /* 设计稿切换信息卡: 白色 0.1 透色玻璃 + 0.25 发丝边 + 50px/20px 投影 */
    background:var(--glass-2-fill);
    border:1px solid var(--glass-2-stroke);display:flex;flex-direction:column;
    box-shadow:0 20px 50px rgba(0,0,0,.5),inset 0 1px 0 var(--glass-2-hi)}
  /* 切台信息卡盖在不透明 .lv-sw-dim 之上: backdrop-filter 只采样到不透明深色 →
     视觉零贡献, 却是软件渲染(智慧屏 xpra)下每帧全区域重采样 → 转圈卡顿的元凶。
     直接关闭该卡毛玻璃 (视觉不变), 消除切台动画卡顿。用 !important 压过浅色主题规则。 */
  #lptv-view-switching .lv-sw-card{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}
  #lptv-view-switching .lv-sw-card-main{display:flex;align-items:center;gap:14px}
  #lptv-view-switching .lv-sw-logo{width:48px;height:48px;border-radius:15px;background:var(--logo);
    flex-shrink:0;display:flex;align-items:center;justify-content:center;overflow:hidden;
    box-shadow:0 10px 26px rgba(0,0,0,.35)}
  #lptv-view-switching .lv-sw-logo img{width:38px;height:38px;object-fit:contain}
  #lptv-view-switching .lv-sw-name{font-size:19px;font-weight:700;line-height:1.26}
  #lptv-view-switching .lv-sw-name-row{display:flex;align-items:center;justify-content:space-between;gap:10px}
  #lptv-view-switching .lv-sw-status{height:24px;padding:0 10.67px;border-radius:12px;
    background:rgba(77,124,254,.3);border:1px solid rgba(77,124,254,.6);color:#fff;
    display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600}
  /* 频道号胶囊位于原"切换中"位置 (标题行右侧), 内容为频道数字并放大 */
  #lptv-view-switching .lv-sw-num-pill{height:28px;padding:0 12px;border-radius:14px;
    font-family:Inter,sans-serif;font-size:18px;font-weight:800;line-height:1;
    letter-spacing:.02em;gap:0}
  /* 百分比显示在进度条上方 (右对齐), 去掉底部信息行以降低卡片高度 */
  #lptv-view-switching .lv-sw-pct-row{display:flex;justify-content:flex-end;margin-top:12px;
    font-size:13px;line-height:1.2}
  #lptv-view-switching .lv-sw-pct-row .pct{font-family:Inter,sans-serif;font-weight:600;
    color:var(--tx2)}
  #lptv-view-switching .lv-sw-dot{width:6px;height:6px;border-radius:50%;background:#6AA8FF;
    animation:lvswdot 1s ease-in-out infinite}
  @keyframes lvswdot{0%,100%{opacity:.3}50%{opacity:1}}
  #lptv-view-switching .lv-sw-from-row{display:flex;align-items:center;gap:8px;margin-top:6px;
    font-size:13px;line-height:1.38}
  #lptv-view-switching .lv-sw-from{color:var(--tx3)}
  #lptv-view-switching .lv-sw-arrow{color:var(--tx3);display:flex;align-items:center}
  #lptv-view-switching .lv-sw-to{color:var(--tx)}
  #lptv-view-switching .lv-sw-track{margin-top:4px;height:5px;border-radius:3px;
    background:var(--glass-2-active-fill);overflow:hidden}
  #lptv-view-switching .lv-sw-fill{height:100%;width:100%;border-radius:3px;background:#4d7cfe;
    transform-origin:left center;transform:scaleX(.08);transition:transform .4s linear;
    will-change:transform}
  #lptv-view-switching .lv-sw-info{margin-top:10px;display:flex;align-items:center;
    justify-content:space-between;font-size:12px;line-height:1.33}
  #lptv-view-switching .lv-sw-info .hint{color:var(--tx3)}
  #lptv-view-switching .lv-sw-info .pct{font-family:Inter,sans-serif;font-weight:600;
    color:var(--tx2)}
  #lptv-view-switching .lv-sw-center{position:relative;left:auto;top:auto;transform:none;
    display:flex;flex-direction:column;align-items:center;gap:0;animation:none}
  #lptv-view-switching .lv-sw-ring{width:320px;height:320px;position:relative}
  /* 转动的不是 SVG 圆而是包它的 HTML 层 (.lv-sw-spin): HTML 层变换在软件合成
     (智慧屏 xpra) 下也会被合成到独立图层, 旋转平滑; 直接转 SVG 圆会每帧重栅格化
     导致"卡卡"。SVG 内只保留静态 -90° 让弧线从顶部起画, 弧线自身不再旋转。 */
  #lptv-view-switching .lv-sw-spin{position:absolute;inset:0;width:320px;height:320px;
    transform-origin:center;will-change:transform;animation:lvswring 1.6s linear infinite}
  #lptv-view-switching .lv-sw-ring svg{display:block;width:100%;height:100%;
    transform:rotate(-90deg)}
  @keyframes lvswring{to{transform:rotate(360deg)}}
  #lptv-view-switching .lv-sw-ring .num{position:absolute;inset:0;display:flex;align-items:center;
    justify-content:center}
  #lptv-view-switching .lv-sw-ring .num img{width:72px;height:72px;object-fit:contain;border-radius:22px;
    filter:drop-shadow(0 6px 22px rgba(0,0,0,.6))}
  /* 右上角频道信息块 (设计稿 be42-8: 频道数字行 + 名称行+台标) */
  #lptv-view-switching .lv-sw-info{position:absolute;top:56px;right:80px;display:flex;
    flex-direction:column;align-items:flex-end;gap:8px;z-index:2}
  #lptv-view-switching .lv-sw-num-row{display:flex;align-items:flex-end;gap:12px}
  /* 右上角频道数字 (设计稿 be42-8): 仅大号数字, "央视频道"标签已去掉 (用户要求) */
  #lptv-view-switching .lv-sw-num-big{font-family:Inter,sans-serif;font-size:104px;font-weight:700;
    color:#fff;letter-spacing:.01em;line-height:1}

  #lptv-view-switching .lv-sw-info-name-row{display:flex;align-items:center;gap:10px}
  #lptv-view-switching .lv-sw-info-logo{width:32px;height:32px;border-radius:9px;background:var(--logo);
    display:flex;align-items:center;justify-content:center;overflow:hidden;flex-shrink:0}
  #lptv-view-switching .lv-sw-info-logo img{width:100%;height:100%;object-fit:contain}
  #lptv-view-switching .lv-sw-info-name{font-size:28px;font-weight:700;color:#fff;
    max-width:520px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.21}
  #lptv-view-switching .lv-sw-info-prog{font-size:14px;font-weight:400;color:rgb(148,163,184);
    max-width:520px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.36}
  /* 中部加载文字 + 底部提示 (设计稿 be42-8) */
  #lptv-view-switching .lv-sw-loading{display:flex;flex-direction:column;align-items:center;gap:8px;
    margin-top:10px}
  #lptv-view-switching .lv-sw-loading-t{font-size:26px;font-weight:700;color:#fff;line-height:1.2}
  #lptv-root.mobile #lptv-view-switching .lv-sw-info{top:16px;right:16px;gap:6px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-num-big{font-size:26px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-info-name{font-size:13px;max-width:180px}
  @media (prefers-reduced-motion: reduce){
    #lptv-view-switching .lv-sw-dot{animation:none;opacity:1}
    #lptv-view-switching .lv-sw-stack{animation:none}
    /* 切台加载环保留旋转/呼吸动画 (加载指示必须可见) */
    #lptv-view-switching .lv-sw-card{animation:none}
    #lptv-settings,#lptv-settings .lv-set-card-wrap{transition:none}
    #lptv-settings.open .lv-set-card-wrap{transform:none}
  }

  /* ============ 移动客户端 (懒猫微服移动端，非 APK) ============
     根节点铺满 WebView 视口，不使用 1920 画布缩放；只覆盖移动端会用的视图。
     全部限定 #lptv-root.mobile，CDE/智慧屏不受影响。 */
  #lptv-root.mobile{width:100vw;height:100vh;left:0;top:0;transform:none}
  #lptv-root.mobile #lptv-view-home{display:none!important}
  /* 顶部时间 */
  #lptv-root.mobile #lptv-view-playing .lv-play-top{left:16px;right:16px;top:12px;height:40px}
  #lptv-root.mobile #lptv-view-playing .lv-time-hint{height:34px;padding:0 12px;border-radius:17px}
  #lptv-root.mobile #lptv-view-playing .lv-time-hint #lv-time-hint{font-size:15px}
  #lptv-root.mobile #lptv-view-playing .lv-time-date{font-size:11px}
  #lptv-root.mobile #lptv-view-playing .lv-play-mask-top{height:90px}
  #lptv-root.mobile #lptv-view-playing .lv-play-mask-bottom{height:110px}
  /* 控制栏: 底部安全区, 只保留 频道/节目单 (主页/音量隐藏) */
  #lptv-root.mobile #lptv-view-playing .lv-play-controls{left:12px;right:12px;bottom:12px;gap:8px;
    padding:14px;border-radius:16px}
  #lptv-root.mobile #lptv-view-playing .lv-progress-row{gap:10px}
  #lptv-root.mobile #lptv-view-playing .lv-prog-time{font-size:12px}
  #lptv-root.mobile #lptv-view-playing .lv-bar-col{width:auto;flex:1}
  #lptv-root.mobile #lptv-view-playing .lv-bar-col.center{display:flex;gap:10px}
  #lptv-root.mobile #lptv-view-playing .lv-bar-col.right{justify-content:flex-end}
  #lptv-root.mobile #lptv-view-playing .lv-nav-item{width:auto}
  #lptv-root.mobile #lptv-view-playing .lv-nav-btn{width:72px;height:44px;padding:0;border-radius:9999px}
  #lptv-root.mobile #lptv-view-playing .lv-nav-btn .ico svg{width:20px;height:20px}
  #lptv-root.mobile #lptv-view-playing .lv-nav-home,
  #lptv-root.mobile #lptv-view-playing .lv-nav-vol{display:none}
  #lptv-root.mobile #lptv-view-playing .lv-vol-hint{display:none!important}
  /* 设置面板: 手机宽度下铺满 (640px 固定宽会在窄屏被裁掉左侧) */
  #lptv-root.mobile #lptv-settings .lv-set-card-wrap{width:620px;max-width:100%;padding:28px;box-sizing:border-box}
  /* 控制条只保留 频道/节目单：音量走手机系统媒体音量（无按钮），首页视图隐藏。 */
  #lptv-root.mobile #lptv-view-playing .lv-bar-home,
  #lptv-root.mobile #lptv-view-playing .lv-bar-vol{display:none}
  /* 面板: 单侧侧栏，另一侧视频保持清晰（取消整层暗色遮罩） */
  #lptv-root.mobile #lptv-view-left,
  #lptv-root.mobile #lptv-view-right{background:transparent}
  /* 浅色主题的 #lptv-view-left/right 背景规则与上面同级且靠后，会盖住 transparent →
     面板打开时视频侧被 rgba(236,242,250,.55) 洗白。加移动端专属更高优先级覆盖。 */
  #lptv-root.mobile[data-theme=light] #lptv-view-left,
  #lptv-root.mobile[data-theme=light] #lptv-view-right{background:transparent}
  #lptv-root.mobile #lptv-view-left .lv-left-panel{width:55vw;padding:16px 14px 14px;box-sizing:border-box}
  #lptv-root.mobile #lptv-view-right .lv-right-panel{width:60vw;padding:16px 14px 14px;box-sizing:border-box}
  /* 画面区保留为关闭面板的点击区，只隐藏信息胶囊 */
  #lptv-root.mobile #lptv-view-left .lv-left-scene{left:55vw;padding:0}
  #lptv-root.mobile #lptv-view-right .lv-right-scene{width:40vw;padding:0}
  #lptv-root.mobile #lptv-view-left .lv-left-scene .lv-scene-bottom,
  #lptv-root.mobile #lptv-view-right .lv-right-scene .lv-scene-bottom{display:none}
  /* 面板内控件放大到触控尺寸 */
  #lptv-root.mobile #lptv-view-left .lv-left-head,
  #lptv-root.mobile #lptv-view-right .lv-right-head{height:32px}
  #lptv-root.mobile #lptv-view-left .lv-left-title,
  #lptv-root.mobile #lptv-view-right .lv-right-title{font-size:18px;gap:8px}
  #lptv-root.mobile #lptv-view-left .lv-left-bar,
  #lptv-root.mobile #lptv-view-right .lv-right-bar{width:4px;height:18px}
  #lptv-root.mobile #lptv-view-left .lv-left-tabs{margin-top:12px;height:44px;gap:8px}
  #lptv-root.mobile #lptv-view-left .lv-left-tab{height:44px;font-size:14px;border-radius:22px}
  #lptv-root.mobile #lptv-view-left .lv-left-list{padding-top:12px;gap:6px}
  #lptv-root.mobile #lptv-view-left .lv-left-item{height:52px;border-radius:14px;padding:0 10px;gap:8px}
  #lptv-root.mobile #lptv-view-left .lv-left-fav{width:24px;height:24px;border-radius:12px}
  #lptv-root.mobile #lptv-view-left .lv-left-fav svg{width:17px;height:17px}
  #lptv-root.mobile #lptv-view-left .lv-left-num{width:20px;font-size:12px}
  #lptv-root.mobile #lptv-view-left .lv-left-logo{width:30px;height:30px;border-radius:8px}
  #lptv-root.mobile #lptv-view-left .lv-left-logo img{width:22px;height:22px}
  #lptv-root.mobile #lptv-view-left .lv-left-name{font-size:14px}
  #lptv-root.mobile #lptv-view-left .lv-left-playing{font-size:11px}
  #lptv-root.mobile #lptv-view-left .lv-left-prog{font-size:11px;max-width:100px}
  #lptv-root.mobile #lptv-view-left .lv-left-foot{height:16px;margin-top:8px;font-size:11px}
  #lptv-root.mobile #lptv-view-right .lv-right-ch{font-size:11px}
  #lptv-root.mobile #lptv-view-right .lv-right-tabs{margin-top:12px;height:44px;gap:6px}
  #lptv-root.mobile #lptv-view-right .lv-right-tab{height:44px;border-radius:12px}
  #lptv-root.mobile #lptv-view-right .lv-right-tab .dt{font-size:12px}
  #lptv-root.mobile #lptv-view-right .lv-right-tab .dw{font-size:15px}
  #lptv-root.mobile #lptv-view-right .lv-right-list{padding-top:12px;gap:6px}
  #lptv-root.mobile #lptv-view-right .lv-right-item{height:54px;border-radius:14px;padding:0 10px;gap:8px}
  #lptv-root.mobile #lptv-view-right .lv-right-item.now{height:60px;border-radius:16px}
  #lptv-root.mobile #lptv-view-right .lv-right-time{width:34px;font-size:12px}
  #lptv-root.mobile #lptv-view-right .lv-right-pt{font-size:13px}
  #lptv-root.mobile #lptv-view-right .lv-right-prog .track{width:120px}
  #lptv-root.mobile #lptv-view-right .lv-right-prog .pct{font-size:10px}
  #lptv-root.mobile #lptv-view-right .lv-right-status{font-size:11px}
  #lptv-root.mobile #lptv-view-right .lv-right-badge{height:22px;padding:0 8px;font-size:11px;border-radius:11px}
  #lptv-root.mobile #lptv-view-right .lv-right-book{height:44px;padding:0 14px;border-radius:22px;font-size:13px}
  #lptv-root.mobile #lptv-view-right .lv-right-foot{height:16px;margin-top:8px;font-size:10px}
  /* 切台页按手机尺寸重排（动画/结构不变） */
  #lptv-root.mobile #lptv-view-switching .lv-sw-ring{width:120px;height:120px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-spin{inset:0;width:120px;height:120px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-ring svg{width:100%;height:100%}
  #lptv-root.mobile #lptv-view-switching .lv-sw-halo3{width:104px;height:104px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-ring .num img{width:52px;height:52px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-stack{gap:16px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-card{width:300px;padding:12px 14px;border-radius:16px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-card-main{gap:10px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-logo{width:34px;height:34px;border-radius:10px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-logo img{width:26px;height:26px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-name{font-size:14px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-status{height:20px;padding:0 8px;font-size:10px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-num-pill{height:22px;padding:0 8px;
    border-radius:11px;font-size:14px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-pct-row{font-size:11px;margin-top:8px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-from-row{font-size:11px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-track{margin-top:10px;height:4px}
  #lptv-root.mobile #lptv-view-switching .lv-sw-info{margin-top:6px;font-size:10px}

  /* ============ 浅色主题 (data-theme=light) — 白色主题的液态玻璃 ============
     材质分层 (避免"浅色玻璃叠浅色玻璃"导致层次与可读性一起塌掉):
       · 结构层 (频道/节目单/设置侧栏) = 冷灰玻璃 (略深、强模糊), 作为更重的材料;
       · 交互层 (卡片/行/按钮/胶囊) = 亮白玻璃芯片 (更亮、高光顶边、发丝边、弥散投影)。
     背景保留图像/色彩供玻璃折射 —— 不再用近实白把背景洗掉, 否则白玻璃在白底上不可见。
     由首页右上角太阳/月亮按钮切换。 */
  #lptv-root[data-theme=light]{--bg:#eef1f6;
    --glass-1-fill:linear-gradient(180deg,rgba(245,248,254,.88),rgba(233,239,249,.78));
    --glass-1-stroke:rgba(255,255,255,.60);
    --glass-1-hi:rgba(255,255,255,.85);
    --glass-1-hi-soft:rgba(255,255,255,.85);
    --glass-1-shadow:0 18px 48px rgba(24,40,70,.24);
    --glass-2-fill:linear-gradient(180deg,rgba(255,255,255,.82),rgba(255,255,255,.60));
    --glass-2-fill-weak:linear-gradient(180deg,rgba(255,255,255,.72),rgba(255,255,255,.52));
    --glass-2-hover-fill:linear-gradient(180deg,rgba(255,255,255,.94),rgba(255,255,255,.74));
    --glass-2-active-fill:linear-gradient(180deg,rgba(255,255,255,.98),rgba(255,255,255,.82));
    --glass-2-stroke:rgba(255,255,255,.74);
    --glass-2-stroke-weak:rgba(255,255,255,.66);
    --glass-2-hi:rgba(255,255,255,.92);
    --glass-3-fill:rgba(255,255,255,.70);
    --glass-3-stroke:rgba(255,255,255,.78);
    --glass-sel-stroke:rgba(20,35,60,.18);
    --tab-ind-fill:var(--accent);
    --sheen:linear-gradient(115deg,transparent 30%,rgba(255,255,255,.55) 45%,transparent 60%);
    --line:rgba(20,35,60,.08);
    --tx:#1a2233;--tx2:#3a4763;--tx3:#5a6b8c;--tx-weak:#8a94ab;
    --panel:var(--glass-1-fill);--card:var(--glass-2-fill);--card-active:var(--glass-2-active-fill);
    --logo:#f4f6fb}

  /* ---------- 首页 ---------- */
  /* 背景保留约 30% 图像: 玻璃卡片才有可折射的底色; 白洗过度会让所有白玻璃消失 */
  /* 浅色主题 (设计稿 5a1-a): 平涂白卡片 + 深色选中标签 + 浅色天际线,
     不再使用玻璃渐变 (设计稿为实色 fill, 没有 blur/高光层) */
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-bg{
    background-color:rgb(233,241,250);
    background-image:var(--home-sky-light);
    filter:none}
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-bg::after{background:none}
  /* 内容层 fill rgba(250,252,255,.55) 压在天际线上 (设计稿 5a1-a 内容层) */
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-content{
    background:rgba(250,252,255,.55);text-shadow:none}
  #lptv-root[data-theme=light] #lptv-view-home .lv-brand-img{filter:none}
  #lptv-root[data-theme=light] #lptv-view-home .lv-brand-sub{color:rgb(71,85,105)}
  /* 顶栏控件: 与浅色标签胶囊一致 (白 92% 底 + 深色图标 + 发丝边) */
  #lptv-root[data-theme=light] #lptv-view-home .lv-theme-toggle,
  #lptv-root[data-theme=light] #lptv-view-home .lv-settings-btn{
    background:rgba(255,255,255,.92);
    border:1px solid rgba(15,23,42,.1);
    color:rgb(15,23,42);
    box-shadow:none;
    backdrop-filter:none;-webkit-backdrop-filter:none}
  #lptv-root[data-theme=light] #lptv-view-home .lv-theme-toggle:hover,
  #lptv-root[data-theme=light] #lptv-view-home .lv-settings-btn:hover{
    background:#fff;
    box-shadow:none;
    color:rgb(15,23,42);transform:scale(1.04)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-time-area{color:rgb(15,23,42)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-clock-time{color:rgb(15,23,42)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-clock-ampm{color:rgb(100,116,139)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-clock-date{color:rgb(71,85,105)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-last{
    background:none;border:none;box-shadow:none;
    color:#5a6b8c;text-shadow:none;
    backdrop-filter:none;-webkit-backdrop-filter:none}
  /* 卡片: 设计稿 5a1-a 为平涂白卡 (未选中 94% 白 + 深色发丝边,
     选中 100% 白 + 2px 天蓝描边), 无玻璃模糊 */
  #lptv-root[data-theme=light] #lptv-view-home .lv-card{
    background:rgba(255,255,255,.94);
    border:1px solid rgba(15,23,42,.08);
    box-shadow:0 12px 28px rgba(15,23,42,.08);
    backdrop-filter:none;-webkit-backdrop-filter:none}
  #lptv-root[data-theme=light] #lptv-view-home .lv-card:hover{
    background:#fff;
    box-shadow:0 16px 34px rgba(15,23,42,.12)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-card.cur{
    background:rgb(255,255,255);border:2px solid rgb(14,165,233);padding:24px;
    box-shadow:0 16px 36px rgba(15,23,42,.14)}
  /* 浅色主题焦点卡片: 同等级特异性单独声明, 放在 .cur 之后,
     保证焦点框(蓝描边+外发光)在浅色下也始终可见 */
  #lptv-root[data-theme=light] #lptv-view-home .lv-card.focus{
    background:rgb(255,255,255);
    border:2px solid #4d7cfe;
    box-shadow:0 0 0 4px rgba(77,124,254,.22),0 16px 36px rgba(15,23,42,.14);
    transform:translateY(-2px)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-card-num{color:rgb(51,65,85)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-card.cur .lv-card-num{color:rgb(51,65,85)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-card-name{color:rgb(15,23,42)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-card-sub{color:rgb(100,116,139)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-card-prog{color:rgb(100,116,139)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-card-logo{background:none}
  #lptv-root[data-theme=light] #lptv-view-home .lv-card-logo img{filter:none}
  #lptv-root[data-theme=light] #lptv-view-home .lv-live-badge{background:none;
    border:none;color:rgb(220,38,38)}
  /* 底部提示: 设计稿为纯文字单行, 浅色下不再用胶囊底板 */
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-tips{
    background:none;border:none;box-shadow:none;color:rgb(100,116,139);text-shadow:none;
    backdrop-filter:none;-webkit-backdrop-filter:none}
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-tips .sep{background:rgba(20,35,60,.12)}
  /* 首页新结构 (标签栏/分页/空态): 数值按 5a1-a */
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-tab{
    background:rgba(255,255,255,.92);color:rgb(51,65,85);
    border:1px solid rgba(15,23,42,.1);padding:11.67px 28.67px}
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-tab:hover{background:#fff}
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-tab.on{
    background:rgb(15,23,42);color:#fff;border:none;padding:11px 28px}
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-prev,
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-next{
    background:rgba(255,255,255,.95);
    border:1px solid rgba(15,23,42,.1);color:rgb(15,23,42);
    box-shadow:none}
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-prev:hover,
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-next:hover{
    background:#fff;color:rgb(15,23,42)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-page-dot{background:rgba(15,23,42,.25)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-page-dot.on{background:rgb(15,23,42)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-home-empty{color:rgb(100,116,139)}
  #lptv-root[data-theme=light] #lptv-view-home .lv-card.cur .lv-card-prog{color:rgb(100,116,139)}

  /* ---------- 频道/节目单面板 (结构层) ---------- */
  #lptv-root[data-theme=light] #lptv-view-left,
  #lptv-root[data-theme=light] #lptv-view-right{background:rgba(236,242,250,.55)}
  /* 冷灰玻璃侧栏: 比芯片更重 (更深的底色 + 更强模糊), 芯片叠在其上才有层次 */
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-panel{
    background:rgba(245,248,254,.97);border:none;border-right:1px solid rgba(15,23,42,.12);
    box-shadow:24px 0 70px rgba(24,40,70,.20)}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-panel{
    background:rgba(245,248,254,.97);border:none;border-left:1px solid rgba(15,23,42,.12);
    box-shadow:-24px 0 70px rgba(24,40,70,.20)}
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-title,
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-title{color:#1a2233}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-ch{color:#5a6b8c}
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-tab,
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-tab{
    /* 与首页标签一致的浅色胶囊: 白底深色字, 不再用深色半透明底 */
    background:rgba(255,255,255,.92);
    border:1px solid rgba(15,23,42,.10);
    box-shadow:none;color:rgb(51,65,85);
    backdrop-filter:none;-webkit-backdrop-filter:none}
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-tab:hover,
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-tab:hover{
    background:#fff;color:rgb(51,65,85)}
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-tab:not(.on):hover,
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-tab:not(.on):hover{
    background:#fff;color:rgb(51,65,85)}
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-tab.on,
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-tab.on{
    background:var(--accent);border-color:transparent;color:#fff;
    box-shadow:0 6px 18px rgba(77,124,254,.35)}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-tab.on .dw{
    color:rgba(255,255,255,.78)}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-tab .lv-tab-bell{
    color:rgb(2,132,199)}
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-item,
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-item{
    background:transparent;border:none;box-shadow:none;
    backdrop-filter:none;-webkit-backdrop-filter:none}
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-item:hover,
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-item:hover{
    background:rgba(15,23,42,.05)}
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-item.cur{
    background:#fff;border:none;box-shadow:none}
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-num{color:#8a94ab}
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-item.cur .lv-left-num{color:#4d7cfe}
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-logo{background:#f4f6fb}
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-name{color:#1a2233}
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-playing{color:#4d7cfe}
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-prog{color:#8a94ab}
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-foot{color:#8a94ab}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-item.now{
    background:#fff;border:none;box-shadow:none}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-item.focus{
    box-shadow:inset 0 0 0 2px rgba(77,124,254,.55)}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-time{color:#8a94ab}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-item.now .lv-right-time{color:#4d7cfe}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-pt{color:#5a6b8c}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-item.now .lv-right-pt{color:#1a2233}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-prog .track{background:rgba(20,35,60,.12)}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-prog .pct{color:#8a94ab}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-status{color:#8a94ab}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-badge{background:rgba(77,124,254,.14);
    border-color:rgba(77,124,254,.45);color:#3157d8}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-book{
    background:transparent;border:1px solid rgb(56,189,248);color:rgb(2,132,199);
    box-shadow:none}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-book.on{
    background:transparent;border-color:rgba(15,23,42,.25);color:#1a2233}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-foot{color:#8a94ab}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-foot .warn{color:#8a94ab}
  /* 面板画面区的胶囊/场景文字 (浅色画面区上不能再沿用白色文字) */
  #lptv-root[data-theme=light] .lv-hint-capsule,
  #lptv-root[data-theme=light] .lv-glass-capsule{
    background:linear-gradient(180deg,rgba(255,255,255,.84),rgba(248,251,255,.60));
    border:1px solid rgba(255,255,255,.78);
    box-shadow:inset 0 1px 0 rgba(255,255,255,.94),0 0 0 1px rgba(24,40,70,.05),
      0 4px 14px rgba(30,45,80,.08);
    color:#3a4763;
    backdrop-filter:blur(14px) saturate(180%);-webkit-backdrop-filter:blur(14px) saturate(180%)}
  #lptv-root[data-theme=light] .lv-glass-capsule{color:#1a2233}
  #lptv-root[data-theme=light] .lv-scene-sub{color:#5a6b8c}
  #lptv-root[data-theme=light] .lv-scene-live{background:rgba(255,90,90,.16);
    border-color:rgba(255,90,90,.36);color:#c93a3a}
  #lptv-root[data-theme=light] .lv-clock-date{color:#5a6b8c}
  #lptv-root[data-theme=light] .lv-scene-logo{box-shadow:0 8px 20px rgba(30,45,80,.16)}

  /* ---------- 播放界面 ---------- */
  #lptv-root[data-theme=light] #lptv-view-playing .lv-play-mask-top{
    background:linear-gradient(180deg,rgba(240,244,250,.78),rgba(240,244,250,.24) 55%,transparent)}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-play-mask-bottom{
    background:linear-gradient(0deg,rgba(238,242,249,.72),transparent)}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-play-name{color:#1a2233}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-play-sub{color:#3a4763}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-live-badge{background:rgba(255,90,90,.16);
    border-color:rgba(255,90,90,.36);color:#c93a3a}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-time-hint,
  #lptv-root[data-theme=light] #lptv-view-playing .lv-vol-hint{
    background:linear-gradient(180deg,rgba(255,255,255,.86),rgba(248,251,255,.64));
    border:1px solid rgba(255,255,255,.78);
    box-shadow:inset 0 1px 0 rgba(255,255,255,.94),0 0 0 1px rgba(24,40,70,.05),
      0 4px 14px rgba(30,45,80,.08);
    color:#1a2233;
    backdrop-filter:blur(14px) saturate(180%);-webkit-backdrop-filter:blur(14px) saturate(180%)}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-time-date{color:#5a6b8c}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-vol-hint .lv-vol-ico{color:#3a4763}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-vol-hint .lv-vol-track{background:rgba(20,35,60,.14)}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-quality-badge{
    background:linear-gradient(180deg,rgba(255,255,255,.80),rgba(255,255,255,.58));
    border:1px solid rgba(255,255,255,.72);
    box-shadow:inset 0 1px 0 rgba(255,255,255,.92),0 0 0 1px rgba(24,40,70,.04);
    color:#3a4763}
  /* 控制栏按钮: 白玻璃胶囊 (底条已去掉, 只给按钮本身材质) */
  #lptv-root[data-theme=light] #lptv-view-playing .lv-bar-btn,
  #lptv-root[data-theme=light] #lptv-view-playing .lv-bar-vol,
  #lptv-root[data-theme=light] #lptv-view-playing .lv-bar-home{
    background:linear-gradient(180deg,rgba(255,255,255,.88),rgba(255,255,255,.64));
    border:1px solid rgba(255,255,255,.80);
    box-shadow:inset 0 1px 0 rgba(255,255,255,.96),0 0 0 1px rgba(24,40,70,.05),
      0 2px 8px rgba(30,45,80,.07);
    color:#1a2233}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-bar-btn:hover,
  #lptv-root[data-theme=light] #lptv-view-playing .lv-bar-vol:hover,
  #lptv-root[data-theme=light] #lptv-view-playing .lv-bar-home:hover{
    background:linear-gradient(180deg,rgba(255,255,255,.98),rgba(255,255,255,.78))}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-prog-name{color:#1a2233}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-prog-time{color:#3a4763}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-prog-time .sep{color:#a8b0c4}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-prog-time #lv-prog-end{color:#8a94ab}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-prog-track{background:rgba(20,35,60,.16)}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-play-logo{box-shadow:0 8px 20px rgba(30,45,80,.16)}

  /* 设置弹窗 (首页右上角齿轮 → 播放设置/快捷键/关于) — 右侧滑出侧边栏,
     与播放控制栏/频道·节目单面板同款液态玻璃 (var(--panel) + blur + 左侧描边)。 */
  /* 弹窗默认 display:none (彻底不渲染), 避免关闭态在右侧留下 translateX(100%) 的
     离屏玻璃层 —— xpra 软件合成 + transform:scale() 下会使其附近透明视图 (右侧
     节目单面板) 绘制偏移。打开时先 .show(渲染) 再 .open(滑入), 保留滑入动效。 */
  #lptv-settings{position:absolute;inset:0;z-index:60;display:none;align-items:stretch;justify-content:flex-end;
    background:rgba(6,10,18,.5);
    visibility:hidden;opacity:0;pointer-events:none;
    transition:opacity .32s ease-out,visibility 0s linear .32s}
  #lptv-settings.show{display:flex}
  #lptv-settings.open{visibility:visible;opacity:1;pointer-events:auto;
    transition:opacity .32s ease-out,visibility 0s linear 0s}
  #lptv-settings .lv-set-card-wrap{position:relative;width:620px;height:100%;max-height:none;box-sizing:border-box;
    /* 侧边栏卡片不显示圆角 (用户: 策略/侧边栏 不需要圆角显示) */
    border-radius:0;padding:28px;display:flex;flex-direction:column;gap:16px;
    background:rgba(17,24,39,.96);border-left:1px solid rgba(148,163,184,.25);
    box-shadow:-24px 0 60px rgba(0,0,0,.5);
    transform:translateX(100%);transition:transform .32s cubic-bezier(.4,0,.2,1)}
  #lptv-settings.open .lv-set-card-wrap{transform:translateX(0)}
  /* 设置面板头部 + 选项按钮组 (设计稿 917-a/d74-a/e55-a) */
  #lptv-settings .lv-set-head{flex-shrink:0;display:flex;align-items:center;justify-content:space-between}
  #lptv-settings .lv-set-title{display:flex;align-items:center;gap:8px;font-size:20px;font-weight:700}
  #lptv-settings .lv-set-title svg{width:19px;height:19px}
  #lptv-settings .lv-set-close{width:38px;height:38px;box-sizing:border-box;border-radius:9999px;cursor:pointer;
    background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.2);color:#fff;
    display:flex;align-items:center;justify-content:center;transition:background .16s}
  #lptv-settings .lv-set-close:hover{background:rgba(255,255,255,.2)}
  #lptv-settings .lv-set-opts{display:flex;gap:10px;flex-shrink:0}
  /* 三个标签: 图标/文字放大并保持纯白高对比 (用户要求), 选中态用主题蓝底白字,
     避免白底深字与"文字都白色"冲突。 */
  #lptv-settings .lv-set-opt{flex:1;height:52px;box-sizing:border-box;border-radius:9999px;cursor:pointer;
    border:1px solid rgba(255,255,255,.30);
    background:rgba(255,255,255,.14);color:#fff;
    font-size:17px;font-weight:600;display:flex;align-items:center;justify-content:center;gap:10px;
    transition:background .16s,color .16s}
  #lptv-settings .lv-set-opt .ico{display:flex;align-items:center}
  #lptv-settings .lv-set-opt .ico svg{width:21px;height:21px}
  #lptv-settings .lv-set-opt:hover{background:rgba(255,255,255,.22)}
  #lptv-settings .lv-set-opt.on{background:var(--accent);border-color:transparent;color:#fff;font-weight:700;
    box-shadow:0 6px 18px rgba(77,124,254,.35)}
  #lptv-settings .lv-set-opt.on:hover{background:#5a86ff}
  #lptv-settings .lv-set-opt.focus{outline:2px solid var(--accent2);
    box-shadow:0 0 0 3px rgba(77,124,254,.40)}
  /* 设置弹窗: 选项 tab 切换内容区 (播放设置/快捷键/关于) */
  #lptv-settings .lv-set-body{flex:1;min-height:0;overflow-y:auto;display:flex;
    flex-direction:column;align-items:stretch;padding:0}
  #lptv-settings .lv-set-sec{display:none;width:100%;flex-direction:column;align-items:stretch;gap:12px}
  #lptv-settings .lv-set-sec.on{display:flex}
  /* 选项行 (设计稿: 图标 + 标题/说明 + 开关) */
  #lptv-settings .lv-set-row{width:100%;box-sizing:border-box;
    display:flex;align-items:center;justify-content:space-between;
    gap:18px;padding:20.67px;border-radius:16px;background:rgba(255,255,255,.06);
    border:1px solid rgba(148,163,184,.18);
    font-size:16px;cursor:pointer;transition:background .16s}
  #lptv-settings .lv-kmap{width:100%}
  #lptv-settings .lv-set-row:hover{background:rgba(255,255,255,.09)}
  #lptv-settings .lv-set-row + .lv-set-row{margin-top:0}
  /* 选项图标/文字放大并提亮 (用户要求) */
  #lptv-settings .lv-set-row .lv-set-ico{width:48px;height:48px;border-radius:14px;
    background:rgba(56,189,248,.22);color:rgb(125,211,252);display:flex;align-items:center;
    justify-content:center;flex-shrink:0}
  #lptv-settings .lv-set-row .lv-set-ico svg{width:24px;height:24px}
  #lptv-settings .lv-set-txt{flex:1;min-width:0;display:flex;flex-direction:column;gap:5px;text-align:left}
  #lptv-settings .lv-set-title-t{font-size:18px;font-weight:600;color:#fff;line-height:1.31}
  #lptv-settings .lv-set-desc{font-size:15px;font-weight:400;color:rgb(226,232,240);line-height:1.38}
  #lptv-settings .lv-set-row input[type=checkbox]{appearance:none;-webkit-appearance:none;flex-shrink:0;
    width:52px;height:28px;border-radius:9999px;background:rgba(255,255,255,.2);
    border:none;cursor:pointer;position:relative;z-index:1;margin:0;transition:background .18s}
  #lptv-settings .lv-set-row input[type=checkbox]::after{content:"";position:absolute;top:3px;left:3px;
    width:22px;height:22px;border-radius:50%;background:rgb(203,213,225);box-shadow:0 2px 6px rgba(0,0,0,.35);
    transition:transform .18s,background .18s}
  #lptv-settings .lv-set-row input[type=checkbox]:checked{background:rgb(14,165,233)}
  #lptv-settings .lv-set-row input[type=checkbox]:checked::after{transform:translateX(24px);background:#fff}
  /* 快捷键行 (设计稿 d74-a): 62px / 圆角12 / 白5% 底 / 键帽32px 圆角8 */
  #lptv-settings .lv-krow{display:flex;align-items:center;justify-content:space-between;
    height:66px;box-sizing:border-box;padding:0 16px;border-radius:12px;background:rgba(255,255,255,.05);
    border:none;font-size:17px;font-weight:600;color:#fff}
  #lptv-settings .lv-krow + .lv-krow{margin-top:6px}
  #lptv-settings .lv-krow:last-child{border-bottom:none}
  #lptv-settings .lv-kleft{display:flex;align-items:center;gap:14px;min-width:0}
  #lptv-settings .lv-kico{display:flex;align-items:center;color:rgba(203,213,225,1);flex-shrink:0}
  #lptv-settings .lv-kico svg{width:20px;height:20px}
  #lptv-settings .lv-kkeys{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}
  #lptv-settings kbd{font-family:inherit;font-size:15px;font-weight:700;color:#fff;
    background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.22);border-radius:8px;
    box-sizing:border-box;height:36px;padding:0 14px;line-height:34px;display:inline-block}
  /* 关于页 (设计稿 e55-a): 纵向 gap14 / 品牌图标88 / 版本14-600 /
     主描述22-700 / 副标题14灰 / 版权12 (100,116,139) */
  #lptv-settings #lptv-sec-about{gap:14px;align-items:center}
  #lptv-settings .lv-about-logo{width:96px;height:96px;object-fit:contain;display:block;
    margin:0;border-radius:24px}
  #lptv-settings .lv-about-ver{font-size:16px;font-weight:600;color:rgb(226,232,240);
    margin:0;text-align:center;line-height:1.2}
  #lptv-settings .lv-about-desc{font-size:24px;font-weight:700;color:#fff;line-height:1.2;
    text-align:center}
  #lptv-settings .lv-about-slogan{font-size:21px;font-weight:600;color:rgb(226,232,240);
    margin:0;text-align:center;line-height:1.3}
  #lptv-settings .lv-about-foot{font-size:15px;font-weight:400;color:rgba(255,255,255,.78);
    margin:0;text-align:center;line-height:1.2}

  /* ---------- 设置侧栏 (浅色液态玻璃) ---------- */
  /* 遮罩改为压暗 (dim to focus), 而不是再用一层白把背景提亮 —— 白色侧栏才有边界 */
  #lptv-root[data-theme=light] #lptv-settings{background:rgba(16,26,42,.32)}
  #lptv-root[data-theme=light] #lptv-settings .lv-set-card-wrap{
    background:rgba(245,248,254,.97);
    border-left:1px solid rgba(255,255,255,.60);
    box-shadow:-24px 0 70px rgba(24,40,70,.24)}
  #lptv-root[data-theme=light] #lptv-settings .lv-set-title svg{color:#3a4763}
  #lptv-root[data-theme=light] #lptv-settings .lv-set-close{background:rgba(15,23,42,.08);
    border-color:rgba(15,23,42,.12);color:#3a4763}
  #lptv-root[data-theme=light] #lptv-settings .lv-set-opt{background:rgba(255,255,255,.92);
    border-color:rgba(15,23,42,.12);color:rgb(51,65,85)}
  #lptv-root[data-theme=light] #lptv-settings .lv-set-opt:hover{background:#fff;color:rgb(51,65,85)}
  #lptv-root[data-theme=light] #lptv-settings .lv-set-opt:not(.on):hover{background:#fff;color:rgb(51,65,85)}
  #lptv-root[data-theme=light] #lptv-settings .lv-set-opt.on{background:var(--accent);
    border-color:transparent;color:#fff;box-shadow:0 6px 18px rgba(77,124,254,.30)}
  #lptv-root[data-theme=light] #lptv-settings .lv-set-row{
    background:rgba(15,23,42,.05);border-color:rgba(15,23,42,.08);box-shadow:none}
  #lptv-root[data-theme=light] #lptv-settings .lv-set-row:hover{background:rgba(15,23,42,.09)}
  #lptv-root[data-theme=light] #lptv-settings .lv-set-title-t{color:#1a2233}
  #lptv-root[data-theme=light] #lptv-settings .lv-set-desc{color:#475569}
  #lptv-root[data-theme=light] #lptv-settings .lv-set-row .lv-set-ico{
    background:rgba(56,189,248,.14);color:rgb(3,105,161)}
  #lptv-root[data-theme=light] #lptv-settings .lv-set-row input[type=checkbox]{background:rgba(20,35,60,.14)}
  #lptv-root[data-theme=light] #lptv-settings .lv-set-row input[type=checkbox]:checked{background:rgb(14,165,233)}
  #lptv-root[data-theme=light] #lptv-settings .lv-krow{border-color:rgba(20,35,60,.08);color:#1a2233}
  #lptv-root[data-theme=light] #lptv-settings .lv-kico{color:#5a6b8c}
  #lptv-root[data-theme=light] #lptv-settings kbd{
    background:linear-gradient(180deg,rgba(255,255,255,.86),rgba(255,255,255,.64));
    border:1px solid rgba(255,255,255,.78);color:#1a2233;
    box-shadow:inset 0 1px 0 rgba(255,255,255,.94),0 0 0 1px rgba(24,40,70,.05)}
  #lptv-root[data-theme=light] #lptv-settings .lv-about-ver,
  #lptv-root[data-theme=light] #lptv-settings .lv-about-slogan{color:#475569}
  #lptv-root[data-theme=light] #lptv-settings .lv-about-desc{color:#1a2233}
  #lptv-root[data-theme=light] #lptv-settings .lv-about-foot{color:#64748b}

  /* ---------- 切台页 ---------- */
  /* 原深色遮罩 + 深色玻璃卡在浅色主题下会变成"深底深字"; 改为浅色遮罩 + 白玻璃卡 */
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-dim{
    background:linear-gradient(180deg,#f3f6fb,#e6ecf7)}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-halo3{
    background:rgba(58,92,150,.05);border-color:rgba(58,92,150,.10)}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-card{
    background:linear-gradient(180deg,rgba(255,255,255,.86),rgba(255,255,255,.66));
    border:1px solid rgba(255,255,255,.80);
    box-shadow:inset 0 1px 0 rgba(255,255,255,.95),0 0 0 1px rgba(24,40,70,.05),
      0 20px 50px rgba(30,45,80,.16);
    backdrop-filter:blur(30px) saturate(180%);-webkit-backdrop-filter:blur(30px) saturate(180%)}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-name{color:#1a2233}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-status{
    background:rgba(77,124,254,.14);border-color:rgba(77,124,254,.40);color:#3157d8}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-dot{background:#4d7cfe}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-from{color:#8a94ab}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-arrow{color:#a8b0c4}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-to{color:#3a4763}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-track{background:rgba(20,35,60,.12)}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-fill{background:var(--accent)}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-info .hint{color:#8a94ab}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-info .pct{color:#5a6b8c}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-logo{box-shadow:0 8px 20px rgba(30,45,80,.16)}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-ring .num img{
    filter:drop-shadow(0 6px 18px rgba(30,45,80,.28))}

  /* ---------- 版权限制提示 (官方黑屏时给出说明) ---------- */
  #lptv-root .lv-signal-notice{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);
    z-index:55;display:none;flex-direction:column;align-items:center;text-align:center;
    width:640px;max-width:calc(100vw - 80px);padding:30px 36px 28px;border-radius:26px;
    background:var(--glass-1-fill);border:1px solid var(--glass-1-stroke);
    box-shadow:0 22px 60px rgba(0,0,0,.5),inset 0 1px 0 var(--glass-1-hi-soft);
    backdrop-filter:blur(26px) saturate(160%);-webkit-backdrop-filter:blur(26px) saturate(160%);
    pointer-events:auto}
  #lptv-root .lv-signal-notice.on{display:flex}
  #lptv-root .lv-signal-notice .ico{width:56px;height:56px;border-radius:18px;display:flex;
    align-items:center;justify-content:center;background:rgba(77,124,254,.18);
    border:1px solid rgba(77,124,254,.35);color:#9cc4ff;margin-bottom:16px}
  #lptv-root .lv-signal-notice .ico svg{width:30px;height:30px}
  #lptv-root .lv-signal-notice .ttl{font-size:22px;font-weight:700;line-height:1.4}
  #lptv-root .lv-signal-notice .sub{margin-top:8px;font-size:14px;color:var(--tx2);line-height:1.6}
  #lptv-root .lv-signal-notice .acts{display:flex;gap:12px;margin-top:22px}
  #lptv-root .lv-signal-notice .btn{height:44px;padding:0 24px;border-radius:22px;
    background:var(--glass-2-fill);border:1px solid var(--glass-2-stroke);color:var(--tx);
    font-size:15px;font-weight:600;cursor:pointer;transition:background .14s}
  #lptv-root .lv-signal-notice .btn:hover{background:var(--glass-2-hover-fill)}
  #lptv-root .lv-signal-notice .btn.primary{background:#fff;color:#0b1020;border-color:transparent}
  #lptv-root.mobile .lv-signal-notice{width:min(82vw,520px);padding:20px 22px;border-radius:20px}
  #lptv-root.mobile .lv-signal-notice .ico{width:42px;height:42px;border-radius:12px;margin-bottom:10px}
  #lptv-root.mobile .lv-signal-notice .ico svg{width:22px;height:22px}
  #lptv-root.mobile .lv-signal-notice .ttl{font-size:16px}
  #lptv-root.mobile .lv-signal-notice .sub{font-size:12px;margin-top:6px}
  #lptv-root.mobile .lv-signal-notice .acts{margin-top:14px;gap:8px}
  #lptv-root.mobile .lv-signal-notice .btn{height:38px;padding:0 16px;border-radius:19px;font-size:13px}

  /* ---------- 频道下架/地址变更: PM5544 测试卡 ----------
     放在播放视图最前、不设 z-index: 后续的控制条/顶栏/遮罩是 DOM 顺序更后的
     定位兄弟节点，自然盖在测试卡上面 → 测试卡只盖视频，不挡交互。
     pointer-events:none: 点击穿透到播放视图，切台/控制条/面板照常。 */
  #lptv-view-playing .lv-testcard{position:absolute;inset:0;display:none;
    align-items:center;justify-content:center;background:#000;pointer-events:none}
  #lptv-view-playing .lv-testcard.on{display:flex}
  #lptv-view-playing .lv-testcard img{width:100%;height:100%;object-fit:contain;display:block}
  #lptv-view-playing .lv-testcard .lv-testcard-msg{position:absolute;left:50%;
    bottom:28%;transform:translateX(-50%);padding:8px 18px;border-radius:18px;
    background:rgba(0,0,0,.55);color:#fff;font-size:16px;white-space:nowrap;
    max-width:calc(100vw - 40px);overflow:hidden;text-overflow:ellipsis}
  #lptv-root.mobile #lptv-view-playing .lv-testcard .lv-testcard-msg{bottom:30%;
    font-size:13px;padding:6px 14px;border-radius:14px}

  /* ---------- 标签选中指示条 (频道分组/节目单日期 共用) ----------
     指示条是容器内的绝对定位层, 只动 transform; 标签文字/图标抬到指示条之上,
     因此指示条滑过相邻标签时不会盖住文字。 */
  #lptv-root .lv-left-tabs,
  #lptv-root .lv-right-tabs{position:relative}
  #lptv-root .lv-tab-ind{position:absolute;left:0;top:0;z-index:1;pointer-events:none;
    box-sizing:border-box;
    background:var(--tab-ind-fill);border:1px solid transparent;
    box-shadow:0 6px 18px rgba(77,124,254,.35);
    transform:translateX(0);transition:transform .26s cubic-bezier(.22,.9,.3,1)}
  #lptv-root .lv-left-tab .lt,
  #lptv-root .lv-right-tab .dt,
  #lptv-root .lv-right-tab .dw{position:relative;z-index:2}
  /* 遥控焦点环: 与首页卡片焦点同色, 静态阴影 (不做动画) */
  #lptv-root .lv-left-item.focus,
  #lptv-root .lv-set-row.focus,
  #lptv-root .lv-right-book.focus{border-color:var(--acc2);
    box-shadow:0 0 0 2px rgba(77,124,254,.55),0 12px 30px rgba(0,0,0,.4)}

  /* ---------- 液态玻璃折射边环 ----------
     内阴影伪造透镜边缘 (左上亮 / 右下暗); .perf 下加强, 补偿 blur 缺失。 */
  #lptv-root .lv-card::before,
  #lptv-root .lv-left-panel::before,
  #lptv-root .lv-right-panel::before,
  #lptv-root .lv-set-card-wrap::before,
  #lptv-root .lv-left-item::before,
  #lptv-root .lv-right-item::before,
  #lptv-root .lv-set-row::before,
  #lptv-root .lv-glass-capsule::before,
  #lptv-root .lv-hint-capsule::before{
    content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;
    background-image:var(--grain);background-repeat:repeat;opacity:.5;
    box-shadow:inset 0 1px 0 rgba(255,255,255,.35),inset 0 -1px 0 rgba(0,0,0,.24),
      inset 1px 0 0 rgba(255,255,255,.09),inset -1px 0 0 rgba(0,0,0,.16)}
  #lptv-root[data-theme=light] .lv-card::before,
  #lptv-root[data-theme=light] .lv-left-panel::before,
  #lptv-root[data-theme=light] .lv-right-panel::before,
  #lptv-root[data-theme=light] .lv-set-card-wrap::before,
  #lptv-root[data-theme=light] .lv-left-item::before,
  #lptv-root[data-theme=light] .lv-right-item::before,
  #lptv-root[data-theme=light] .lv-set-row::before,
  #lptv-root[data-theme=light] .lv-glass-capsule::before,
  #lptv-root[data-theme=light] .lv-hint-capsule::before{
    box-shadow:inset 0 1px 0 rgba(255,255,255,.92),inset 0 -1px 0 rgba(30,45,80,.10),
      inset 1px 0 0 rgba(255,255,255,.55),inset -1px 0 0 rgba(30,45,80,.06)}
  #lptv-root.perf .lv-card::before,
  #lptv-root.perf .lv-left-panel::before,
  #lptv-root.perf .lv-right-panel::before,
  #lptv-root.perf .lv-set-card-wrap::before,
  #lptv-root.perf .lv-left-item::before,
  #lptv-root.perf .lv-right-item::before,
  #lptv-root.perf .lv-set-row::before{
    box-shadow:inset 0 1px 0 rgba(255,255,255,.5),inset 0 -1px 0 rgba(0,0,0,.45),
      inset 1px 0 0 rgba(255,255,255,.12),inset -1px 0 0 rgba(0,0,0,.28)}
  #lptv-root.perf[data-theme=light] .lv-card::before,
  #lptv-root.perf[data-theme=light] .lv-left-panel::before,
  #lptv-root.perf[data-theme=light] .lv-right-panel::before,
  #lptv-root.perf[data-theme=light] .lv-set-card-wrap::before,
  #lptv-root.perf[data-theme=light] .lv-left-item::before,
  #lptv-root.perf[data-theme=light] .lv-right-item::before,
  #lptv-root.perf[data-theme=light] .lv-set-row::before{
    box-shadow:inset 0 1px 0 rgba(255,255,255,.98),inset 0 -1px 0 rgba(30,45,80,.14),
      inset 1px 0 0 rgba(255,255,255,.7),inset -1px 0 0 rgba(30,45,80,.08)}

  /* ---------- 液态玻璃斜向光带 ----------
     静态层, 只在 hover/focus 改 opacity (合成器可处理), 不逐帧重绘阴影。 */
  #lptv-view-home .lv-card::after,
  #lptv-view-left .lv-left-item::after,
  #lptv-view-right .lv-right-item::after,
  #lptv-settings .lv-set-row::after,
  #lptv-view-home .lv-theme-toggle::after,
  #lptv-view-home .lv-settings-btn::after,
  #lptv-root .lv-glass-capsule::after,
  #lptv-root .lv-hint-capsule::after{
    content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;
    background:var(--sheen);opacity:0;transition:opacity .18s ease}
  #lptv-root .lv-card:hover::after,
  #lptv-root .lv-left-item:hover::after,
  #lptv-root .lv-right-item:hover::after,
  #lptv-root .lv-set-row:hover::after,
  #lptv-view-home .lv-theme-toggle:hover::after,
  #lptv-view-home .lv-settings-btn:hover::after{opacity:.5}
  #lptv-view-home .lv-theme-toggle,
  #lptv-view-home .lv-settings-btn,
  #lptv-view-right .lv-right-item,
  #lptv-settings .lv-set-row{position:relative}

  /* 主题过渡期: 令牌整体切换会让所有 blur 层重栅格化, 临时关掉 (结束恢复)。
     标签过渡期只冻结光带过渡, 不动 blur —— transform 不会让 backdrop 失效。 */
  #lptv-root.lptv-theme-anim *{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}
  #lptv-root.lptv-theme-anim .lv-card::after,
  #lptv-root.lptv-theme-anim .lv-left-item::after,
  #lptv-root.lptv-theme-anim .lv-right-item::after,
  #lptv-root.lptv-theme-anim .lv-set-row::after,
  #lptv-root.lptv-theme-anim .lv-theme-toggle::after,
  #lptv-root.lptv-theme-anim .lv-settings-btn::after{transition:none!important;opacity:0!important}
  #lptv-root.lptv-tab-anim .lv-card::after,
  #lptv-root.lptv-tab-anim .lv-left-item::after,
  #lptv-root.lptv-tab-anim .lv-right-item::after,
  #lptv-root.lptv-tab-anim .lv-set-row::after{transition:none!important}
  /* 标签过渡在 lite 档缩短 (CDE/智慧屏 / 自降级) */
  #lptv-root.lptv-lite .lv-tab-ind{transition-duration:.18s}

  /* ---------- 主题切换过渡层 (右上 → 左下卷轴/撕开) ----------
     lite (CDE/智慧屏): 纯色层淡入 + 斜向扫描带, 无光晕;
     full (硬件合成): 同结构 + 卷曲阴影/亮边质感。只用 transform/opacity。 */
  #lptv-theme-wipe{position:absolute;inset:0;z-index:5;pointer-events:none;
    opacity:0;will-change:opacity}
  #lptv-theme-edge{position:absolute;top:-25%;bottom:-25%;left:0;width:220px;z-index:6;
    pointer-events:none;opacity:0;will-change:transform;
    transform:translateX(2100px) skewX(-45deg);
    background:linear-gradient(90deg,rgba(0,0,0,.45),rgba(0,0,0,.18) 32%,
      rgba(255,255,255,.65) 50%,rgba(255,255,255,.22) 60%,transparent 72%)}
  #lptv-root.lptv-lite #lptv-theme-edge{
    background:linear-gradient(90deg,transparent 36%,rgba(255,255,255,.45) 50%,transparent 64%)}

  /* 减少透明度偏好: 玻璃改为实底 (仍保留浅色主题的分层) */
  @media (prefers-reduced-transparency: reduce){
    #lptv-root[data-theme=light] #lptv-view-home .lv-card,
    #lptv-root[data-theme=light] #lptv-view-home .lv-theme-toggle,
    #lptv-root[data-theme=light] #lptv-view-home .lv-settings-btn,
    #lptv-root[data-theme=light] #lptv-view-home .lv-time-area,
    #lptv-root[data-theme=light] #lptv-view-home .lv-home-tips,
    #lptv-root[data-theme=light] #lptv-view-left .lv-left-panel,
    #lptv-root[data-theme=light] #lptv-view-right .lv-right-panel,
    #lptv-root[data-theme=light] #lptv-settings .lv-set-card-wrap,
    #lptv-root[data-theme=light] #lptv-view-playing .lv-glass-bar,
    #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-card{
      backdrop-filter:none;-webkit-backdrop-filter:none}
    #lptv-root[data-theme=light] #lptv-view-left .lv-left-panel,
    #lptv-root[data-theme=light] #lptv-view-right .lv-right-panel,
    #lptv-root[data-theme=light] #lptv-settings .lv-set-card-wrap{background:#f4f7fc}
    #lptv-root[data-theme=light] #lptv-view-home .lv-card{background:#fbfcff}
  }

  /* 软件合成(perf)下, 浅色液态玻璃的模糊一并关闭, 保留半透明+高光边+投影 (性能兜底)。
     只作用于浅色主题 (dark 主题不受影响)。注意: 浅色规则多含 2 个 ID (如
     #lptv-root[data-theme=light] #lptv-view-home .lv-card, 特异性 (2,2,0)), 会压过
     普通 perf 规则 (1,3,0); 故此处声明用 !important 保证在 light+perf 下必赢。 */
  #lptv-root.perf[data-theme=light] .lv-card,#lptv-root.perf[data-theme=light] .lv-theme-toggle,#lptv-root.perf[data-theme=light] .lv-settings-btn,
  #lptv-root.perf[data-theme=light] .lv-time-area,#lptv-root.perf[data-theme=light] .lv-left-panel,#lptv-root.perf[data-theme=light] .lv-right-panel,
  #lptv-root.perf[data-theme=light] .lv-left-tab,#lptv-root.perf[data-theme=light] .lv-right-tab,
  #lptv-root.perf[data-theme=light] .lv-left-item,#lptv-root.perf[data-theme=light] .lv-right-item,
  #lptv-root.perf[data-theme=light] .lv-right-book,#lptv-root.perf[data-theme=light] .lv-hint-capsule,#lptv-root.perf[data-theme=light] .lv-glass-capsule,
  #lptv-root.perf[data-theme=light] .lv-home-last,
  #lptv-root.perf[data-theme=light] .lv-time-hint,#lptv-root.perf[data-theme=light] .lv-vol-hint,#lptv-root.perf[data-theme=light] .lv-glass-bar,
  #lptv-root.perf[data-theme=light] .lv-quality-badge,#lptv-root.perf[data-theme=light] .lv-sw-card,
  #lptv-root.perf[data-theme=light] .lv-set-row,#lptv-root.perf[data-theme=light] .lv-set-card-wrap{
    backdrop-filter:none !important;-webkit-backdrop-filter:none !important}

  /* ---------- 统一控件材质 (首页/侧栏 与播放控制栏同款) ----------
     同一液态玻璃填充/描边/内高光/悬停填充/字重, 覆盖首页卡片·胶囊·按钮,
     以及频道/节目单/设置侧栏的标签·列表项·设置行。 */
  #lptv-view-home .lv-card{box-shadow:inset 0 1px 0 rgba(255,255,255,.24),0 10px 30px rgba(0,0,0,.28)}
  #lptv-view-home .lv-card:hover{box-shadow:inset 0 1px 0 rgba(255,255,255,.30),0 16px 40px rgba(0,0,0,.4)}
  #lptv-view-home .lv-card.cur{box-shadow:inset 0 1px 0 rgba(255,255,255,.30),0 16px 40px rgba(0,0,0,.4)}
  #lptv-view-home .lv-card.focus{box-shadow:inset 0 1px 0 rgba(255,255,255,.30),
    0 0 0 3px rgba(77,124,254,.40),0 16px 40px rgba(0,0,0,.45)}
  #lptv-view-home .lv-theme-toggle,#lptv-view-home .lv-settings-btn{
    box-shadow:inset 0 1px 0 rgba(255,255,255,.24)}
  /* 首页底部提示/上次观看是纯文字: 玻璃内高光会浮成一条横线 (用户反馈) */
  #lptv-view-home .lv-home-tips,#lptv-view-home .lv-home-last{box-shadow:none}
  #lptv-view-left .lv-left-tab,#lptv-view-left .lv-left-item,
  #lptv-view-right .lv-right-tab,#lptv-view-right .lv-right-item,
  #lptv-settings .lv-set-row{
    box-shadow:inset 0 1px 0 rgba(255,255,255,.20)}
  #lptv-view-left .lv-left-item:not(.cur):hover,
  #lptv-view-right .lv-right-item:not(.now):hover,
  #lptv-view-left .lv-left-tab:not(.on):hover,
  #lptv-view-right .lv-right-tab:not(.on):hover,
  #lptv-settings .lv-set-row:hover{background:var(--glass-2-active-fill)}
  /* 文字与播放控件统一: 卡片/列表主名 18-20px 600, 说明文字 14px */
  #lptv-view-home .lv-card-name{font-size:19px;font-weight:700}
  #lptv-view-left .lv-left-name{font-size:19px;font-weight:600}
  #lptv-view-right .lv-right-pt{font-size:18px;font-weight:600}
  #lptv-settings .lv-set-row{font-size:18px;font-weight:600}
  #lptv-view-home .lv-home-tips,
  #lptv-view-home .lv-home-last{font-size:13px}

  /* 平涂面板/卡片 (设计稿): 去掉玻璃高光边、颗粒与光带 (不做磨砂), 只保留纯色背景。
     首页卡片同样平涂, 保持之前的纯色深底 —— 用户要求。 */
  #lptv-view-left .lv-left-panel::before,
  #lptv-view-right .lv-right-panel::before,
  #lptv-settings .lv-set-card-wrap::before,
  #lptv-settings .lv-set-row::before,
  #lptv-settings .lv-set-row::after,
  #lptv-view-home .lv-card::before,
  #lptv-view-home .lv-card::after,
  #lptv-view-left .lv-left-item::before,
  #lptv-view-right .lv-right-item::before,
  #lptv-view-left .lv-left-item::after,
  #lptv-view-right .lv-right-item::after{box-shadow:none!important;background:none!important}
  /* 频道/节目单列表与标签: 平涂无内高光; hover 只用纯色微亮 */
  #lptv-view-left .lv-left-tab,#lptv-view-left .lv-left-item,
  #lptv-view-right .lv-right-tab,#lptv-view-right .lv-right-item{box-shadow:none}
  #lptv-view-left .lv-left-item:not(.cur):hover,
  #lptv-view-right .lv-right-item:not(.now):hover,
  #lptv-view-left .lv-left-tab:not(.on):hover,
  #lptv-view-right .lv-right-tab:not(.on):hover{background:rgba(255,255,255,.06)}

  /* 浅色主题: 播放控件栏 (白底深字, 不做磨砂) */
  #lptv-root[data-theme=light] #lptv-view-playing .lv-play-controls{
    background:rgba(245,248,254,.97);box-shadow:0 20px 60px rgba(30,45,80,.18)}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-prog-time{color:#1a2233}
  #lptv-root[data-theme=light] #lptv-view-playing #lv-prog-end{color:#5a6b8c}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-prog-track{background:rgba(15,23,42,.12)}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-nav-btn{background:#0f172a;color:#fff}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-nav-btn:hover{background:#1e293b;color:#fff}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-nav-ch .lv-nav-btn.on{background:#0f172a;color:#fff}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-nav-label{color:#1a2233}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-nav-ch .lv-nav-label{color:#0f172a}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-play-chname{color:#1a2233}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-play-chprog{color:#5a6b8c}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-vol-hint{background:rgba(255,255,255,.94);
    border-color:rgba(15,23,42,.10)}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-vol-hint .lv-vol-track{background:rgba(15,23,42,.12)}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-vol-hint .lv-vol-val{color:#1a2233}
  #lptv-root[data-theme=light] #lptv-view-playing .lv-vol-hint .lv-vol-ico{color:#1a2233}
  /* 浅色主题: 切台加载页 (浅底深字/深图标) */
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-dim{background:#eef3fa}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-num-big{color:#0f172a}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-info-name{color:#0f172a}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-info-prog{color:#5a6b8c}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-loading-t{color:#0f172a}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-halo3{background:rgba(56,189,248,.06);
    border-color:rgba(15,23,42,.06)}
  #lptv-root[data-theme=light] #lptv-view-switching .lv-sw-ring svg circle:not(.lv-sw-arc){
    stroke:rgba(15,23,42,.12)}
  /* ============ 透色玻璃 (设计稿): 面板/控件背景不做磨砂 ============
     设计稿的玻璃是"透色玻璃"而非"磨砂玻璃"; 用户要求各界面去掉磨砂背景。
     统一覆盖所有面板/控件/卡片的 backdrop-filter, 保留半透明底色。 */
  #lptv-view-left .lv-left-panel,
  #lptv-view-left .lv-left-tab,
  #lptv-view-left .lv-left-item,
  #lptv-view-right .lv-right-panel,
  #lptv-view-right .lv-right-tab,
  #lptv-view-right .lv-right-item,
  #lptv-view-right .lv-right-book,
  #lptv-settings,
  #lptv-settings .lv-set-card-wrap,
  #lptv-settings .lv-set-row,
  #lptv-settings .lv-set-opt,
  #lptv-view-playing .lv-glass-bar,
  #lptv-view-playing .lv-bar-btn,
  #lptv-view-playing .lv-vol-hint,
  #lptv-view-playing .lv-time-hint,
  #lptv-view-switching .lv-sw-card,
  #lptv-view-home .lv-card,
  #lptv-view-home .lv-home-tab,
  #lptv-view-home .lv-home-prev,
  #lptv-view-home .lv-home-next,
  #lptv-view-home .lv-home-tips,
  #lptv-view-home .lv-home-last,
  #lptv-view-home .lv-theme-toggle,
  #lptv-view-home .lv-settings-btn,
  #lptv-root .lv-signal-notice{
    backdrop-filter:none!important;-webkit-backdrop-filter:none!important}

  /* 浅色主题选中态: 与设置面板标签一致的主题蓝底白字 (置于末尾+important,
     防止被并发规则覆盖) */
  #lptv-root[data-theme=light] #lptv-view-left .lv-left-tab.on,
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-tab.on{
    background:var(--accent)!important;color:#fff!important;
    border-color:transparent!important;box-shadow:0 6px 18px rgba(77,124,254,.35)!important}
  #lptv-root[data-theme=light] #lptv-view-right .lv-right-tab.on .dw{
    color:rgba(255,255,255,.78)!important}
  /* 滑动指示条 (lv-tab-ind) 与选中标签同色: 否则滑动途中露出另一种底色 */
  #lptv-root[data-theme=light] .lv-tab-ind{
    background:var(--accent)!important;border-color:transparent!important;
    box-shadow:0 6px 18px rgba(77,124,254,.35)!important}

  `;

  function el(tag, attrs) {
    var e = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === "html") e.innerHTML = attrs[k];
      else if (k === "text") e.textContent = attrs[k];
      else e.setAttribute(k, attrs[k]);
    });
    return e;
  }

  /* 运行期更新按钮提示文案: 只写 data-tip, 不写 title (避免原生气泡遮挡) */
  function setTip(b, text) {
    if (!b) return;
    if (text) { b.setAttribute("data-tip", text); b.removeAttribute("title"); }
  }


  // 触摸/APK 检测: 无 hover, 顶栏(窗口按钮)在手机端无意义 → 完全隐藏, 仅底部控制栏。
  // 用 (hover:none) and (pointer:coarse) 判"触摸为主"设备(手机/平板/触控平板模式):
  //   - 桌面(鼠标/触控板, 即使带触屏): hover 存在 → 非触摸 → 顶栏显示。
  //   - APK(Capacitor): __lptvBridge 可靠判 APK; 且 Android 触摸满足 media query。
  // 不要用 navigator.maxTouchPoints>0: 带触屏的 Windows 笔记本会误判为触摸,
  // 顶栏被 display:none 永不显示。
  var IS_TOUCH = !!window.__lptvBridge ||
    (window.matchMedia && window.matchMedia("(hover: none) and (pointer: coarse)").matches);
  // 懒猫微服移动客户端（非 APK）：由主进程从 xpra 客户端 UA/platform 判定后经
  // preload 暴露。不能用 __lptvBridge（APK/旧网页播放器）或媒体查询（服务端看到
  // 的是虚拟鼠标，不是手机触摸）。
  var IS_MOBILE = !!(window.__LPTV_ENV && window.__LPTV_ENV.mobile === true);
  // inject.js 现在由 preload 在 document-start 提前注入；那时主进程 injectUi 前缀
  // 写的 __LPTV_IS_CONTAINER/__LPTV_SOFTWARE_GPU 还没落到页面。preload 已把同样的
  // 环境经 __LPTV_ENV 暴露, 这里做等价回退, 保证原生拖动栏/性能降级判定正确。
  var IS_CONTAINER_ENV = (window.__LPTV_IS_CONTAINER !== undefined)
    ? window.__LPTV_IS_CONTAINER
    : !!(window.__LPTV_ENV && window.__LPTV_ENV.container === true);
  var IS_SOFTWARE_GPU = (window.__LPTV_SOFTWARE_GPU !== undefined)
    ? window.__LPTV_SOFTWARE_GPU
    : !!(window.__LPTV_ENV && window.__LPTV_ENV.softwareGpu === true);

  /* ================= 状态机 + 导航 ================= */
  var uiState = "home";
  var _autoHideTimer = null;

  function setView(state) {
    // 移动端没有首页入口：任何回首页都落到播放态（避免透明根露出官方页）。
    if (IS_MOBILE && state === "home") state = "playing";
    var prev = uiState;
    var root = lptv.ui && lptv.ui.root;
    // 切视图时立即收尾主题过渡, 避免过渡层盖住新视图
    if (root && root.classList.contains("lptv-theme-anim")) finishThemeTransition(true);
    uiState = state;
    if (root) root.setAttribute("data-state", state);
    if (prev !== state) viewFade(state, prev);
    if (state !== "playing") showControls(false);
    // 版权提示只在播放视图显示: 首页/切台/频道面板/节目单期间立即收起, 不挡操作。
    if (state !== "playing") setSignalNotice(false);
  }
  /* 视图柔和转场: 只对新视图做淡入 (+ 轻微缩放), 不延迟 data-state 切换 ——
     延迟切状态会让状态机与按键路由在过渡期读到旧状态。 */
  function viewFade(state, prev) {
    var root = lptv.ui && lptv.ui.root;
    if (!root || _tabReduce()) return;
    if (state === "switching") return; // 切台页自带 stack 动画, 不再叠一层
    // 侧边栏开合已改为点击瞬间出现/消失 (用户要求, 无动画): 面板本身及其目标/来源
    // 视图都不做淡入, 让"打开侧边栏 / 关掉回到内容"都瞬间完成; 首页↔播放转场不受影响。
    if (state === "leftPanel" || state === "rightPanel" ||
        prev === "leftPanel" || prev === "rightPanel") return;
    var name = state === "leftPanel" ? "left" : (state === "rightPanel" ? "right" : state);
    var v = root.querySelector('[data-view="' + name + '"]');
    if (!v) return;
    var perf = root.classList.contains("perf");
    var dur = perf ? 160 : 240;
    v.style.transition = "none";
    v.style.opacity = "0";
    if (!perf) v.style.transform = "scale(.985)";
    void v.offsetWidth;
    v.style.transition = "opacity " + dur + "ms ease" + (perf ? "" : ", transform " + dur + "ms ease");
    v.style.opacity = "1";
    if (!perf) v.style.transform = "scale(1)";
    clearTimeout(v._fadeT);
    v._fadeT = setTimeout(function () {
      v.style.transition = "";
      v.style.transform = "";
      v.style.opacity = "";
    }, dur + 60);
  }
  function showControls(on) {
    var root = lptv.ui && lptv.ui.root;
    if (root) root.classList.toggle("show-controls", !!on);
    if (on) scheduleAutoHide();
  }
  function scheduleAutoHide() {
    if (_autoHideTimer) clearTimeout(_autoHideTimer);
    // 控制栏隐藏时间: 桌面/智慧屏 1.5s（鼠标移动会续期）；移动端给 3s，
    // 手机点一下到点按钮的间隔更短，1.5s 容易在按到按钮前消失。
    var ms = IS_MOBILE ? 3000 : 1500;
    _autoHideTimer = setTimeout(function () { showControls(false); }, ms);
  }
  function goHome() {
    // 播放中回首页: 继续播放, 但进入静音模式 (用户要求); 再次点频道进入播放时
    // 由 switchChannel/enterPlaying 解除首页静音, 恢复声音。
    var hv = lptv.video;
    if (uiState === "playing" && lptv.currentPid && hv && !IS_MOBILE) {
      lptv._homeMuted = true;
      lptv._volLock = true;
      try { hv.muted = true; } catch (e) {}
      setTimeout(function () { lptv._volLock = false; }, 60);
    }
    // 首页分组/页码跟随当前频道 (spec): 切台/深链后回首页时定位到当前频道所在组/页
    if (lptv.currentPid) {
      var gk = null, gidx = -1;
      channelGroups().forEach(function (g) {
        var idx = g.channels.indexOf(lptv.channels.find(function (c) { return c.pid === lptv.currentPid; }));
        if (idx >= 0) { gk = g.key; gidx = idx; }
      });
      if (gk) {
        lptv.homeGroup = gk;
        lptv.homePage = Math.floor(gidx / HOME_PAGE_SIZE);
      }
    }
    setView("home");
    // 重渲染后焦点落在"正在播放"的卡片上(若有), 否则落到首张卡片
    renderHome();
    applyHomeFocus(lptv.currentPid || null);
  }

  /* ---- 首页卡片焦点导航 (键盘/遥控) ----
     首页方向键只移动焦点, 不切台/不播放; OK/Enter/Space 才播放焦点卡片。
     播放页的方向键仍是切台 (见 chanKey), 两者按 uiState 分支。 */
  var HOME_PAGE_SIZE = 10;   // 首页每页 10 张 (2 排 × 5)
  function homeCardsList() {
    var h = lptv.ui && lptv.ui.home;
    return h ? Array.prototype.slice.call(h.querySelectorAll(".lv-card[data-pid]")) : [];
  }
  function applyHomeFocus(pid, noScroll) {
    var cards = homeCardsList();
    if (!cards.length) { lptv.homeFocusPid = null; return null; }
    // 焦点只落在卡片/翻页钮/顶栏标签之一: 落卡片前清掉其它焦点
    Array.prototype.forEach.call(document.querySelectorAll("#lv-home-prev.focus,#lv-home-next.focus"),
      function (b) { b.classList.remove("focus"); });
    Array.prototype.forEach.call(document.querySelectorAll("#lv-home-tabs .lv-home-tab.focus"),
      function (t) { t.classList.remove("focus"); });
    var target = null;
    if (pid) {
      for (var i = 0; i < cards.length; i++) {
        if (cards[i].getAttribute("data-pid") === String(pid)) { target = cards[i]; break; }
      }
    }
    if (!target) target = cards[0];
    cards.forEach(function (c) { c.classList.toggle("focus", c === target); });
    lptv.homeFocusPid = target.getAttribute("data-pid");
    // 首屏焦点落在第一张卡片时无需滚动(scrollIntoView 会强制一次整页布局,
    // 软件合成/弱 CPU 上实测约 100ms+, 拖慢首页首帧)。
    if (!noScroll || target !== cards[0]) {
      try { target.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (e) {}
    }
    return target;
  }
  function homeTabEls() {
    return Array.prototype.slice.call(document.querySelectorAll("#lv-home-tabs .lv-home-tab"));
  }
  function clearHomeFocus() {
    homeCardsList().forEach(function (c) { c.classList.remove("focus"); });
    Array.prototype.forEach.call(document.querySelectorAll("#lv-home-prev.focus,#lv-home-next.focus"),
      function (b) { b.classList.remove("focus"); });
    homeTabEls().forEach(function (t) { t.classList.remove("focus"); });
  }
  /* 焦点进入顶栏标签 (落在当前选中标签上); 左右切组, 下回卡片 */
  function focusHomeTab() {
    var tabs = homeTabEls();
    if (!tabs.length) return false;
    clearHomeFocus();
    var t = tabs.filter(function (x) { return x.classList.contains("on"); })[0] || tabs[0];
    t.classList.add("focus");
    return true;
  }
  /* 焦点进入翻页钮 (卡片下方): 优先下一页, 否则上一页 */
  function focusHomePager() {
    var next = document.querySelector("#lv-home-next");
    var prev = document.querySelector("#lv-home-prev");
    var btn = (next && !next.disabled) ? next : ((prev && !prev.disabled) ? prev : null);
    if (!btn) return false;
    clearHomeFocus();
    btn.classList.add("focus");
    return true;
  }
  function currentHomeFocus() {
    // 顶栏标签/翻页钮焦点优先 (与卡片焦点互斥)
    var t = document.querySelector("#lv-home-tabs .lv-home-tab.focus");
    if (t) return t;
    var b = document.querySelector("#lv-home-prev.focus,#lv-home-next.focus");
    if (b) return b;
    var cards = homeCardsList();
    for (var i = 0; i < cards.length; i++) if (cards[i].classList.contains("focus")) return cards[i];
    return null;
  }
  /* 卡片行边缘: 左/右方向落到上一页/下一页按钮 (不可用时不动) */
  function focusHomePageBtn(dir) {
    var btn = dir === "left" ? document.querySelector("#lv-home-prev")
            : dir === "right" ? document.querySelector("#lv-home-next") : null;
    if (!btn || btn.disabled) return false;
    clearHomeFocus();
    btn.classList.add("focus");
    return true;
  }
  /* 按方向找最近卡片 (基于真实布局几何, 适配分组网格); 只改焦点不播放。 */
  /* 上下键切首页标签 (遥控/键盘可达 卫视/收藏; 页脚提示"上下键 切换标签") */
  function switchHomeTab(delta) {
    var tabs = Array.prototype.slice.call(document.querySelectorAll("#lv-home-tabs .lv-home-tab"));
    if (!tabs.length) return false;
    var ci = -1;
    tabs.forEach(function (t, i) { if (t.classList.contains("on")) ci = i; });
    var ni = (ci + delta + tabs.length) % tabs.length;
    var t = tabs[ni];
    if (!t) return false;
    t.click();   // tabSwitch 容器监听 → onChange 重建当前组
    return true;
  }
  /* 首页翻页 (左右键在卡片边缘/翻页钮使用): 成功返回 true */
  function homeTurnPage(delta) {
    var view = lptv.ui && lptv.ui.home;
    if (!view) return false;
    var groups = { "央视": [], "卫视": [], "收藏": [] };
    channelGroups().forEach(function (g) { if (groups[g.key]) groups[g.key] = g.channels; });
    groups["收藏"] = (cfg.favs || []).map(function (pid) {
      return (lptv.channels || []).find(function (c) { return String(c.pid) === String(pid); });
    }).filter(Boolean);
    var list = groups[lptv.homeGroup] || [];
    var pages = Math.max(1, Math.ceil(list.length / HOME_PAGE_SIZE));
    var np = (lptv.homePage || 0) + delta;
    if (np < 0 || np >= pages) return false;
    lptv.homePage = np;
    lptv.homeFocusPid = null;
    renderHome();
    applyHomeFocus(null);
    return true;
  }
  function moveHomeFocus(dir) {
    var cards = homeCardsList();
    var cur = currentHomeFocus();
    if (!cards.length) { focusHomePageBtn(dir); return; }
    if (!cur) { applyHomeFocus(lptv.currentPid || null); return; }
    // 顶栏标签上: 左右切组, 下回卡片, 上不动
    if (cur.classList && cur.classList.contains("lv-home-tab")) {
      if (dir === "left" || dir === "right") {
        switchHomeTab(dir === "left" ? -1 : 1);
        focusHomeTab();
      } else if (dir === "down") {
        applyHomeFocus(lptv.homeFocusPid || lptv.currentPid || null);
      }
      return;
    }
    if (cur.id === "lv-home-prev" || cur.id === "lv-home-next") {
      // 翻页钮上: 上回卡片; 左/右在可用翻页钮间移动
      if (dir === "up") { applyHomeFocus(lptv.homeFocusPid || null); return; }
      var other = document.querySelector(cur.id === "lv-home-prev" ? "#lv-home-next" : "#lv-home-prev");
      if (other && !other.disabled) {
        cur.classList.remove("focus");
        other.classList.add("focus");
      }
      return;
    }
    // 卡片上: 上/下在两排卡片间移动, 左/右在同排卡片间移动 (按真实布局几何)
    var cr = cur.getBoundingClientRect();
    var ccx = cr.left + cr.width / 2, ccy = cr.top + cr.height / 2;
    var best = null, bestScore = Infinity;
    cards.forEach(function (c) {
      if (c === cur) return;
      var r = c.getBoundingClientRect();
      var dx = (r.left + r.width / 2) - ccx;
      var dy = (r.top + r.height / 2) - ccy;
      var ok = false, dist = 0;
      if (dir === "up") { ok = dy < -2; dist = Math.abs(dy) + Math.abs(dx) * 0.6; }
      else if (dir === "down") { ok = dy > 2; dist = Math.abs(dy) + Math.abs(dx) * 0.6; }
      else if (dir === "left") { ok = dx < -2; dist = Math.abs(dx) + Math.abs(dy) * 0.6; }
      else if (dir === "right") { ok = dx > 2; dist = Math.abs(dx) + Math.abs(dy) * 0.6; }
      if (ok && dist < bestScore) { bestScore = dist; best = c; }
    });
    if (best) { applyHomeFocus(best.getAttribute("data-pid")); return; }
    // 已到边缘: 上→顶栏标签; 下→卡片下方的翻页钮; 左右→翻页/切组
    if (dir === "up") { focusHomeTab(); return; }
    if (dir === "down") { focusHomePager(); return; }
    if (dir === "left" || dir === "right") {
      if (!homeTurnPage(dir === "left" ? -1 : 1)) switchHomeTab(dir === "left" ? -1 : 1);
      return;
    }
    focusHomePageBtn(dir);
  }
  /* 长按 OK 收藏 (设计稿: 长按OK收藏): 短按播放, 长按 >=650ms 切换收藏 */
  var _homePressT = null;
  function homePressStart() {
    if (_homePressT) return;
    _homePressT = setTimeout(function () {
      _homePressT = "done";
      var cur = currentHomeFocus();
      if (cur && cur.classList && cur.classList.contains("lv-card")) {
        toggleFav(cur.getAttribute("data-pid"));
      }
    }, 650);
  }
  function homePressEnd() {
    if (_homePressT === "done") { _homePressT = null; return; }
    if (_homePressT) {
      clearTimeout(_homePressT);
      _homePressT = null;
      playHomeFocused();
    }
  }
  /* 收藏频道: 写入 cfg.favs + 持久化 + 重渲染首页 */
  function _heartIcon() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
      'stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1.1 1.1L12 21l7.7-7.5 1.1-1.1a5.5 5.5 0 0 0 0-7.8z"/></svg>';
  }
  /* 同步频道列表里的爱心状态 (长按收藏/取消收藏后列表可见时立即反映) */
  function syncLeftFav(pid) {
    var v = lptv.ui && lptv.ui.left;
    var listEl = v && v.querySelector("#lv-left-list");
    if (!listEl) return;
    var on = (cfg.favs || []).indexOf(String(pid)) >= 0;
    listEl.querySelectorAll('.lv-left-fav[data-fav-pid="' + pid + '"]').forEach(function (btn) {
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
      btn.setAttribute("aria-label", on ? "取消收藏" : "收藏");
      btn.setAttribute("title", on ? "取消收藏" : "收藏");
    });
  }
  function toggleFav(pid) {
    pid = String(pid || "");
    if (!pid) return;
    if (!Array.isArray(cfg.favs)) cfg.favs = [];
    var i = cfg.favs.indexOf(pid);
    if (i >= 0) cfg.favs.splice(i, 1); else cfg.favs.push(pid);
    saveCfg();
    try { pyStatePush({ favs: cfg.favs }); } catch (e) {}
    renderHome();
    applyHomeFocus(pid);
    syncLeftFav(pid);
  }
  function playHomeFocused() {
    var cur = currentHomeFocus();
    // 顶栏标签: OK 选中当前标签并把焦点移回卡片
    if (cur && cur.classList && cur.classList.contains("lv-home-tab")) {
      cur.click();
      applyHomeFocus(lptv.homeFocusPid || lptv.currentPid || null);
      return;
    }
    // 翻页钮: OK 键翻页
    if (cur && (cur.id === "lv-home-prev" || cur.id === "lv-home-next")) { cur.click(); return; }
    if (!cur) cur = applyHomeFocus(lptv.currentPid || null);
    if (!cur) return;
    lptv._fsOnClick = !!cfg.clickFullscreen;
    switchChannel(cur.getAttribute("data-pid"));
  }
  function enterPlaying(pid) {
    // 进入播放界面前再认一次画面源并隐藏其它 <video>: 官方换台可能留下旧元素,
    // 若保活还没跑到, 旧画面会和新画面同时可见 → 用户看到"两层画面"。
    try { acquireOfficial(); } catch (e) {}
    // 解除首页静音模式: 点频道进入播放恢复声音 (cfg.muted 为用户手动静音, 保留)。
    lptv._homeMuted = false;
    var epv = lptv.video;
    if (epv && !IS_MOBILE) {
      lptv._volLock = true;
      try {
        epv.muted = !!cfg.muted;
        epv.volume = cfg.volume != null ? cfg.volume : 1;
      } catch (e) {}
      setTimeout(function () { lptv._volLock = false; }, 60);
    }
    if (pid) lptv.currentPid = pid;
    // 切台后不自动弹出控制栏: 保持隐藏, 只有鼠标移动(mousemove)才显示, 避免
    // 每次切台都盖住画面。showControls(false) 同时清掉可能残留的自动隐藏计时。
    setView("playing"); showControls(false); updateQualityBadge();
    // 进入播放后检查一次当前频道健康状态（官方侧栏下架/地址变更）。
    // 延迟 800ms 避开切换页刚结束、侧栏/播放地址还在更新的瞬间；只读不切台。
    setTimeout(checkChannelHealth, 800);
    // 点击频道默认全屏: 进入播放后 (且非全屏) 自动全屏一次
    if (lptv._fsOnClick) { lptv._fsOnClick = false; maybeAutoFullscreen(); }
  }
  /* ================= 标签切换 (频道分组 / 节目单日期 / 设置项 共用) =================
     指示条位置用 offset 系一次性测量, 动画只改 transform; 内容切换先淡出再重建,
     切换后恢复滚动位置; 连点用递增 seq 丢弃过期回调, 不叠加动画。 */
  var _tabTimers = [];
  function _tabClear() { _tabTimers.forEach(function (t) { clearTimeout(t); }); _tabTimers = []; }
  function _tabReduce() {
    return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }
  function tabSwitch(container, opts) {
    if (!container) return null;
    opts = opts || {};
    var tabSel = opts.tabSel || ".lv-tab";
    var attr = opts.attr || "data-tab";
    var ind = container.querySelector(".lv-tab-ind");
    if (!ind) { ind = document.createElement("div"); ind.className = "lv-tab-ind"; container.appendChild(ind); }
    var cur = null, seq = 0;
    function tabs() { return Array.prototype.slice.call(container.querySelectorAll(tabSel)); }
    /* 标签点击委托: 三类标签共用; 设置弹窗另有外层处理器 (stopPropagation), 不会重复触发 */
    var onClick = function (e) {
      var t = e.target && e.target.closest ? e.target.closest(tabSel) : null;
      if (t && container.contains(t)) select(t.getAttribute(attr));
    };
    container.addEventListener("click", onClick);
    function place(t, animate) {
      if (!t) return;
      // 必须用 offset 系 (布局像素): 根容器整体 transform:scale 适配屏幕时,
      // getBoundingClientRect 返回的是缩放后的值, 直接拿来设 width/transform 会把
      // 指示条缩小、位移减半。指示条 CSS 已加 box-sizing:border-box, 所以
      // offsetWidth 就是标签的外框宽, 不再叠加 1px 边框顶出标签行右边缘
      // (用户反馈"切标签后右侧没有间距/被遮挡")。
      ind.style.width = t.offsetWidth + "px";
      ind.style.height = t.offsetHeight + "px";
      ind.style.borderRadius = window.getComputedStyle(t).borderRadius;
      ind.style.transition = animate ? "" : "none";
      ind.style.transform = "translateX(" + t.offsetLeft + "px)";
      if (!animate) { void ind.offsetWidth; ind.style.transition = ""; }
    }
    function select(name, instant) {
      name = String(name);
      var t = tabs().filter(function (x) { return x.getAttribute(attr) === name; })[0];
      if (!t || name === cur) return false;
      var first = cur === null;
      cur = name;
      var my = ++seq;
      tabs().forEach(function (x) { x.classList.toggle("on", x === t); });
      var reduce = _tabReduce();
      place(t, !instant && !first && !reduce);
      var root = lptv.ui && lptv.ui.root;
      if (root && !instant && !first && !reduce) {
        root.classList.add("lptv-tab-anim");
        _tabTimers.push(setTimeout(function () { if (my === seq) root.classList.remove("lptv-tab-anim"); }, 420));
      }
      var content = opts.content;
      var scrollEl = opts.scrollEl;
      var st = scrollEl ? scrollEl.scrollTop : 0;
      function apply() {
        if (my !== seq) return;
        if (typeof opts.onChange === "function") opts.onChange(name);
        // onChange 里的列表渲染可能主动把焦点行滚到可见位置(当前频道/正在播出),
        // 此时保留它算出的 scrollTop; 否则按原逻辑恢复切组前的滚动位置。
        if (scrollEl) {
          if (!scrollEl._lptvFocusScrolled) scrollEl.scrollTop = st;
          scrollEl._lptvFocusScrolled = false;
        }
      }
      if (instant || first || reduce || !content || opts.quick) { apply(); return true; }
      content.style.transition = "opacity .11s ease, transform .11s ease";
      content.style.opacity = "0";
      content.style.transform = "translateY(6px)";
      _tabTimers.push(setTimeout(function () {
        if (my !== seq) return;
        apply();
        content.style.transition = "opacity .18s ease, transform .18s ease";
        content.style.opacity = "1";
        content.style.transform = "translateY(0)";
        _tabTimers.push(setTimeout(function () {
          if (my !== seq) return;
          content.style.transition = "";
          content.style.transform = "";
        }, 220));
      }, 110));
      return true;
    }
    return {
      select: select,
      dispose: function () {
        _tabClear();
        container.removeEventListener("click", onClick);
        if (ind && ind.parentNode) ind.parentNode.removeChild(ind);
      }
    };
  }
  /* ================= 遥控焦点导航 (设置 / 频道面板 / 节目单) =================
     ←→ 切标签, ↑↓ 在列表内移动焦点, OK/Enter 激活; 焦点位置按 scope 记忆。 */
  var _nav = null, _navMem = {};
  function _navVisible(el) { return !!el && el.offsetParent !== null; }
  function _navItems() {
    if (!_nav) return [];
    return Array.prototype.slice.call(_nav.scope.querySelectorAll(_nav.itemSel)).filter(_navVisible);
  }
  function _navApply(items, idx) {
    items.forEach(function (x) { x.classList.remove("focus"); });
    if (!items.length) return null;
    idx = Math.max(0, Math.min(items.length - 1, idx));
    var it = items[idx];
    it.classList.add("focus");
    try { it.scrollIntoView({ block: "nearest" }); } catch (e) {}
    _nav.idx = idx;
    _navMem[_nav.key] = idx;
    return it;
  }
  function navEnter(cfg) {
    if (_nav && _nav.key === cfg.key) return _nav;
    if (_nav) Array.prototype.forEach.call(_nav.scope.querySelectorAll(".focus"), function (x) { x.classList.remove("focus"); });
    _nav = cfg; _nav.idx = (_navMem[cfg.key] != null ? _navMem[cfg.key] : -1);
    return _nav;
  }
  function navTab(delta) {
    if (!_nav || !_nav.tabs || !_nav.tabsSw) return;
    var tabs = Array.prototype.slice.call(_nav.tabs.querySelectorAll(_nav.tabSel));
    if (!tabs.length) return;
    var ci = -1;
    tabs.forEach(function (t, i) { if (t.classList.contains("on")) ci = i; });
    var ni = ci < 0 ? 0 : (ci + delta + tabs.length) % tabs.length;
    _nav.tabsSw.select(tabs[ni].getAttribute(_nav.tabAttr));
  }
  function navMove(delta) {
    var items = _navItems();
    if (!items.length) return;
    if (_nav.idx < 0) { _navApply(items, delta < 0 ? items.length - 1 : 0); return; }
    _navApply(items, _nav.idx + delta);
  }
  function navActivate() {
    if (_nav.idx < 0) return; // 进入后未移动过焦点: Enter 不激活任何项
    var items = _navItems();
    if (!items.length) return;
    var it = items[_nav.idx];
    if (!it) return;
    var cb = it.querySelector ? it.querySelector("input[type=checkbox]") : null;
    var book = it.querySelector ? it.querySelector(".lv-right-book") : null;
    (cb || book || it).click();
  }
  function _navIn(k, c, names) {
    for (var i = 0; i < names.length; i++) if (k === names[i] || c === names[i]) return true;
    return false;
  }
  function navKey(e) {
    if (!_nav) return false;
    var k = e.key || "", c = e.code || "";
    if (k === "ArrowLeft") { navTab(-1); return true; }
    if (k === "ArrowRight") { navTab(1); return true; }
    if (k === "ArrowUp" || k === "PageUp") { navMove(-1); return true; }
    if (k === "ArrowDown" || k === "PageDown") { navMove(1); return true; }
    if (k === "Enter" || k === " " || _navIn(k, c, ["Select", "Accept", "OK"])) { navActivate(); return true; }
    if (_navIn(k, c, ["Backspace", "GoBack", "BrowserBack"])) { closeOverlay(); return true; }
    if (k === "Escape") { closeOverlay(); return true; }
    return false;
  }
  function navEnsureSettings() {
    var s = lptv.ui && lptv.ui.settings;
    if (!s) return null;
    if (_nav && _nav.key === "settings") return _nav;
    // 设置弹窗: 选项 tab (播放/快捷键/关于) 左右键切换, 行内上下键导航
    return navEnter({
      key: "settings", scope: s, itemSel: ".lv-set-row",
      tabs: s.querySelector("#lv-set-opts"), tabSel: ".lv-set-opt", tabAttr: "data-tab",
      tabsSw: { select: setSettingsTab }
    });
  }
  function navEnsurePanel() {
    var key = uiState;
    if (key !== "leftPanel" && key !== "rightPanel") return null;
    var v = key === "leftPanel" ? lptv.ui.left : lptv.ui.right;
    if (!v) return null;
    if (_nav && _nav.key === key) return _nav;
    return navEnter({
      key: key, scope: v,
      itemSel: key === "leftPanel" ? ".lv-left-item" : ".lv-right-item",
      tabs: v.querySelector(key === "leftPanel" ? "#lv-left-tabs" : "#lv-right-tabs"),
      tabSel: key === "leftPanel" ? ".lv-left-tab" : ".lv-right-tab",
      tabAttr: key === "leftPanel" ? "data-group" : "data-off",
      tabsSw: v._tabSw
    });
  }

  window.__lptvNav = function () {
    return _nav ? { key: _nav.key, idx: _nav.idx, items: _navItems().length } : null;
  };
  window.__lptvEpgDebug = function () {
    var v = lptv.ui && lptv.ui.right;
    return { day: lptv.epg._day, viewDay: v && v._epgDay };
  };
  /* 自检: 指示条数量/宽度、过渡层与临时类残留 (浏览器控制台 __lptvSelfTest()) */
  window.__lptvSelfTest = function () {
    var fails = [];
    var root = lptv.ui && lptv.ui.root;
    if (!root) return { ok: false, fails: ["root missing"] };
    Array.prototype.forEach.call(root.querySelectorAll(".lv-left-tabs,.lv-right-tabs"), function (c) {
      var n = c.querySelectorAll(".lv-tab-ind").length;
      if (n > 1) fails.push("tab indicators: " + n + " in " + c.className);
      var i = c.querySelector(".lv-tab-ind");
      if (i && c.offsetParent && !i.offsetWidth) fails.push("indicator width 0 in " + c.className);
    });
    if (document.getElementById("lptv-theme-wipe")) fails.push("theme wipe leftover");
    if (root.classList.contains("lptv-theme-anim")) fails.push("theme anim class leftover");
    if (root.classList.contains("lptv-tab-anim") && !_tabTimers.length) fails.push("tab anim class leftover");
    return { ok: !fails.length, fails: fails };
  };

  /* 设置弹窗: 打开/关闭 (首页右上角齿轮); 无标签切换, 三节同时可见 */
  function openSettings() {
    var s = lptv.ui && lptv.ui.settings;
    if (!s) return;
    s.classList.add("show");   // 先渲染 (display:flex), 卡片停在 translateX(100%) 透明
    void s.offsetHeight;       // 强制回流, 让过渡从该状态开始
    s.classList.add("open");   // → 淡入 + 卡片滑入
    var a = s.querySelector("#lptv-s-autoplay");
    if (a) a.checked = !!cfg.autoPlayOnLaunch;
    var c = s.querySelector("#lptv-s-clickfs");
    if (c) c.checked = !!cfg.clickFullscreen;
  }
  /* 设置 tab 切换 (播放/快捷键/关于): 只切内容区显示, 保留行内焦点导航 */
  function setSettingsTab(name) {
    var s = lptv.ui && lptv.ui.settings;
    if (!s) return;
    var ids = { play: "lptv-sec-play", keys: "lptv-sec-keys", about: "lptv-sec-about" };
    var want = ids[name] || "lptv-sec-play";
    s.querySelectorAll(".lv-set-opt").forEach(function (b) {
      b.classList.toggle("on", b.getAttribute("data-tab") === name);
    });
    s.querySelectorAll(".lv-set-sec").forEach(function (sec) {
      sec.classList.toggle("on", sec.id === want);
    });
    if (name === "keys") _renderKeysPane();
    if (name === "about") _renderAboutPane();
  }
  function closeSettings() {
    var s = lptv.ui && lptv.ui.settings;
    if (!s) return;
    s.classList.remove("open"); // → 淡出 + 卡片滑出
    // 滑出结束后彻底 display:none, 移除离屏玻璃层 (见 #lptv-settings CSS 注释;
    // 滑出/淡出 .32s + 缓冲 → 380ms)
    setTimeout(function () {
      if (s && !s.classList.contains("open")) s.classList.remove("show");
    }, 380);
  }
  /* 快捷键面板: 只读列出当前 keydown 实际绑定的键位 (无 录制/截图/浮窗) */
  function _renderKeysPane() {
    var s = lptv.ui && lptv.ui.settings;
    if (!s) return;
    var km = s.querySelector("#lptv-s-kmap");
    if (!km) return;
    var SC = [
      ["切换频道", RI.live, ["↑", "↓", "PgUp", "PgDn"]],
      ["音量调节", RI.vol, ["←", "→"]],
      ["播放 / 暂停", RI.play, ["空格"]],
      ["数字选台", RI.cal, ["0-9"]],
      ["频道面板", RI.live, ["C"]],
      ["节目单面板", RI.cal, ["E"]],
      ["静音", RI.volMuted, ["M"]],
      ["全屏", RI.home, ["F11"]],
      ["返回 / 关闭", RI.info, ["Esc"]]
    ];
    km.innerHTML = SC.map(function (r) {
      return '<div class="lv-krow"><span class="lv-kleft">' +
        '<span class="lv-kico">' + r[1] + '</span><span>' + r[0] + '</span></span>' +
        '<span class="lv-kkeys">' + r[2].map(function (k) {
          return '<kbd>' + k + '</kbd>';
        }).join("") + '</span></div>';
    }).join("");
  }
  /* 关于面板: 图标 + 版本(桥异步) + 描述/标语/脚注 (继承旧设置界面) */
  function _renderAboutPane() {
    var s = lptv.ui && lptv.ui.settings;
    if (!s) return;
    var logo = s.querySelector("#lptv-about-logo-img");
    if (logo) logo.src = (window.__LPTV_ICON_SRC || 'icon.png');
    var a = window.lptv ? window.lptv : null;
    if (a && a.get_version) {
      try {
        a.get_version().then(function (v) {
          var t = s.querySelector("#lptv-about-ver");
          if (t && v) t.textContent = "版本 v" + v;
        }).catch(function () {});
      } catch (e) {}
    }
  }
  /* 打开/关闭面板前清掉上一次残留的内联 animation/transition/transform 与
     未完成的关闭定时器, 防止重开后又被旧的 setView(back) 切走或残留样式
     影响下次显示。面板开合已改为无动画 (点击瞬间出现), 这里确保干净状态。 */
  function resetPanelInline(view) {
    if (!view) return;
    if (view._closeT) { clearTimeout(view._closeT); view._closeT = null; }
    view._closing = false;   // 关闭窗口内重开面板时复位: 否则 _closeT 被清、原超时不再
                             // 触发, _closing 永久 true → 之后 closeOverlay 提前 return, 面板关不掉
    var pv = view.querySelector(".lv-left-panel,.lv-right-panel");
    if (pv) {
      if (pv._inT) { clearTimeout(pv._inT); pv._inT = null; }
      pv.style.animation = ""; pv.style.transition = ""; pv.style.transform = "";
    }
    try { view.style.animationDuration = ""; } catch (e) {}
  }
  /* 面板打开 (唯一入口 openLeftPanel/openRightPanel): 用户要求点击显示、无动画。
     直接 resetPanelInline 清掉上次关闭残留的内联样式, 再切视图让面板瞬间出现。
     关闭同理见 closeOverlay (立即 setView 回去)。 */
  /* 面板打开 (唯一入口): 记录来源视图用于关闭返回。若当前已在某个面板, 说明是
     频道↔节目单互相切换 (C/E 键), 保留最初来源 (home/playing), 关闭时才回到
     打开面板前所在视图, 而不是落到 playing —— 否则首页进来的面板按返回会误回播放。 */
  function _rememberPanelFrom() {
    var s = uiState;
    if (s === "leftPanel" || s === "rightPanel") return;   // 已有来源, 保留
    lptv._panelFrom = s;
  }
  /* 侧边面板空闲自动隐藏: 打开后无任何操作超过 autoHide 自动收起 (用户要求)。
     鼠标移动/点击/按键/滚动都视为操作并续期; 完全空闲到点则收起。 */
  var _panelAutoT = null;
  function _panelAutoHideStart() {
    if (_panelAutoT) clearTimeout(_panelAutoT);
    _panelAutoT = setTimeout(function () {
      _panelAutoT = null;
      if (uiState === "leftPanel" || uiState === "rightPanel") closeOverlay();
    }, cfg.autoHide);
  }
  function _panelAutoHidePoke() {
    if (uiState === "leftPanel" || uiState === "rightPanel") _panelAutoHideStart();
  }
  function openLeftPanel() {
    _rememberPanelFrom();
    resetPanelInline(lptv.ui && lptv.ui.left);
    setView("leftPanel");
    renderLeftPanel();
    _panelAutoHideStart();
  }
  function openRightPanel() {
    _rememberPanelFrom();
    var rv = lptv.ui && lptv.ui.right;
    if (rv) rv._epgFocus = false;   // 每次打开重新定位到"正在播出"行
    resetPanelInline(rv);
    setView("rightPanel");
    renderRightPanel();
    _panelAutoHideStart();
  }
  function toggleLeftPanel() { if (uiState === "leftPanel") closeOverlay(); else openLeftPanel(); }
  function toggleRightPanel() { if (uiState === "rightPanel") closeOverlay(); else openRightPanel(); }

  /* 切台状态机 (状态6 → 状态2/3): 注水动画是等待期的视觉，进度按官方
     <video> 的真实就绪度推进；确认画面可播后才淡出进播放界面。
     这样点击频道 = 注水动画 → 播放界面，不会动画转完仍停在黑屏/切换页。 */
  var _sw = null;
  var SW_MIN_MS = 700;    // 动画最短展示, 防止秒切时一闪而过 (旧版收起遮罩更快)
  var SW_MAX_MS = 12000;  // 看门狗单轮: 超时重试一次
  var SW_SOFT_MAX_MS = 18000; // 18s: 有帧则收尾; 无帧转入"信号加载中"等待态
  var SW_HARD_MAX_MS = 30000; // 30s: 无帧则收尾进播放态并挂测试卡提示换台(不露黑屏)

  // 无缝切换宽限: 官方播放器复用同一 <video>/同一 blob URL 换台时, 长时间播放后
  // MSE 缓冲大, 可能无缝过渡 (readyState 不掉、无 seeking/emptied/waiting 事件) →
  // loadedNew 证据缺失, 旧逻辑只能等 12s 看门狗×2 重试(≈24s)才收, 用户感知"卡死"。
  // playUrl 已切到目标台(urlOk)且画面持续在播(有帧、未暂停)超过该宽限即认定已就绪
  // (无缝切换下画面本就是新台, 无黑屏风险)。非无缝路径由 loadedNew 提前完成, 不受影响。
  var SW_SEAMLESS_GRACE_MS = 1200;

  // 切换页保留到目标频道画面真正出帧才淡出(用户要求: 不要提前交接露黑屏/加载胶囊)。
  // 慢流由看门狗在 18s 提示"信号加载中", 30s 仍无帧则挂测试卡提示换台。

  function openSwitching(pid) {
    if (_sw && _sw.timer) clearInterval(_sw.timer);
    if (_sw && _sw.finishT) clearTimeout(_sw.finishT);
    if (_sw && _sw.fadeT) clearTimeout(_sw.fadeT);
    if (_sw && _sw.attemptT) clearTimeout(_sw.attemptT);
    hideStreamLoading();
    // 切台一开始就降到 lite: 官方换台 handler 会在点击后同步占满主线程 ~1-2s
    // (auth/换流), 卡顿发生后再降级已经晚了。远程/软合成环境启动时通常已是 lite,
    // 此处对未降级环境提前降, 避免第一波卡顿把切换动画和看门狗一起饿死。
    degradePerf("switch start");
    // 首次点频道时启动黑幕/启动动画还在最上层 (z 高于 #lptv-root)，会把切换动画
    // 整个盖住，用户只看到启动图直到新频道出画面。切台是用户主动操作，立即撤掉。
    hideBootOverlays();
    var oldV = lptv.video;
    // 每次切台重新允许在遮罩下起播: 同一 <video> 元素被官方复用时要重置标记,
    // 否则第二次切台不会补 play → readyState 停在 0, 动画挂到看门狗。
    if (oldV) oldV.__lptvSwPlay = false;
    // 目标台在官方侧栏已是选中态(常见于首次点 CCTV-1: 官方首页默认就选中它):
    // 此时 <video> 就是目标流本身, 绝不能为了"降载"把它暂停 —— 否则 urlOk 没到
    // 就不会自动补播, readyState 长期停在 1, 切换页一直等/或提前收尾露黑屏。
    var sameTarget = false;
    try {
      var c0 = findOfficialButtons(pid)[0];
      sameTarget = !!(c0 && c0.classList && c0.classList.contains("tvSelect"));
    } catch (e) {}
    // 降载(智慧屏软解+软编 8 核)：换台瞬间先暂停旧流, 立即释放旧流的解码 +
    // xpra 编码负载, 让新流更快拿到第一帧 (rs>=2) —— 否则换台瞬间新旧两路同时
    // 解码+编码, CPU 峰值拖垮主线程 → readyState 长期停在 0/1 → 切换动画"永远
    // 停住"根因。暂停后由 swState 的 urlOk&&paused 分支自动补播新流, 不误伤。
    if (oldV && !oldV.paused && !sameTarget) {
      try { oldV.pause(); } catch (e) {}
      if (lptv.video === oldV) lptv._autoplayPending = true; // 新流起来后补播
      console.log('[LPTV-switch] pause old stream for load relief (rs=' +
        (oldV.readyState || 0) + ')');
    }
    _sw = { pid: pid, t0: Date.now(), startedAt: Date.now(), oldVideo: oldV, done: false,
            oldSrc: oldV ? String(oldV.currentSrc || oldV.src || "") : "",
            sawLoading: false, sawStreamEvent: false, sameStream: sameTarget,
            forceReady: false, retries: 0, urlOkAt: 0,
            timer: null, finishT: null, fadeT: null, attemptT: null };
    setView("switching");
    renderSwitching(pid);
  }

  /* 撤掉启动黑幕与启动动画遮罩, 让切换台动画可见 */
  function hideBootOverlays() {
    var sp = document.getElementById("lptv-splash");
    if (sp) {
      try { sp.style.transition = "opacity .25s"; sp.style.opacity = "0"; } catch (e) {}
      setTimeout(function () { if (sp.parentNode) sp.parentNode.removeChild(sp); }, 280);
    }
    try { document.documentElement.classList.remove("lptv-splash-lock"); } catch (e) {}
    removeBootmask();
  }

  /* 重试触发官方切台: 看门狗在超时后重新点候选/路由, 给慢流第二次机会。
     冷启动/移动端立即切台时官方侧栏此刻往往已渲染好, 重试能真正点中按钮,
     避免直接整页重载 (重载 30s+ 且会重置整个状态机, 表现为"换台卡死")。 */
  function attemptOfficialSwitch(pid) {
    if (uiState !== "switching" || !_sw || _sw.done || _sw.pid !== pid) return;
    var cands = findOfficialButtons(pid);
    if (cands.length) {
      try { cands[0].click(); } catch (e) {}
    } else if (officialNameOf(pid) !== "") {
      try {
        history.pushState({}, "", "/tv/home?pid=" + pid);
        window.dispatchEvent(new PopStateEvent("popstate"));
      } catch (e) {
        location.href = "/tv/home?pid=" + pid;
      }
    }
  }

  /* 事件是否来自“新流”: loadeddata/playing 迟到时不能直接收切换页 */
  function swStreamIsNew(pid) {
    var v = lptv.video;
    if (!v || !_sw || !pid) return false;
    var want = String(pid);
    if (String(lptv._loadedPid) === want) return true;
    var srcPid = pidFromUrl(String(v.currentSrc || v.src || ""));
    if (srcPid && srcPid === want) return true;
    if (_sw.oldVideo && v !== _sw.oldVideo) return true;
    var srcNow = String(v.currentSrc || v.src || "");
    if (_sw.oldSrc && srcNow && srcNow !== _sw.oldSrc) return true;
    return false;
  }

  /* 切台就绪度 (0-100)。必须确认“已换到目标台且新画面真正可显示”才算就绪：
     仅拿到 playurl 不算完成，旧画面仍在播也不算完成。用户要求切换页的提示
     和中部动画一直保留到下一频道画面出来才消失。 */
  function markSwStreamEvent() {
    if (uiState === "switching" && _sw && !_sw.done) _sw.sawStreamEvent = true;
  }
  function swState(pid) {
    var v = lptv.video;
    if (!v) return { score: 8, ready: false };
    var rs = v.readyState || 0;
    var want = String(pid);
    var urlOk = String(lptv._loadedPid) === want;
    var srcNow = String(v.currentSrc || v.src || "");
    var srcPid = pidFromUrl(srcNow);
    var srcOk = !!srcPid && srcPid === want;
    var elChanged = !!(_sw && _sw.oldVideo && v !== _sw.oldVideo);
    var srcChanged = !!(_sw && _sw.oldSrc && srcNow && srcNow !== _sw.oldSrc);
    var sameStream = !!(_sw && _sw.sameStream);
    // 新流开始加载时 readyState 会掉到 0/1 (或 MSE 重置); 记下来作为“确实在换流”的证据
    if (rs < 2 && _sw) _sw.sawLoading = true;
    var score = [10, 30, 62, 78, 90][Math.min(4, rs)];
    if (urlOk || srcOk || elChanged || srcChanged) score = Math.max(score, 88);
    if (v.videoWidth) score = Math.max(score, 92);
    // 换流证据: 新元素 / 新 src / src 含目标 pid / 见到加载态且 playurl 已是目标台。
    var loadedNew = srcOk || elChanged || srcChanged ||
      !!(_sw && _sw.sawLoading && urlOk) ||
      !!(_sw && _sw.sawStreamEvent && urlOk);
    // 切台期间官方播放器可能停在 paused (等用户手势): 在遮罩下先让它起播/解码,
    // 否则 readyState 一直停在 0 → 切换动画要挂到看门狗才收。
    if ((urlOk || srcOk || elChanged || srcChanged || sameStream) &&
        v.paused && !v.__lptvSwPlay) {
      v.__lptvSwPlay = true;
      tryPlay();
    }
    // 就绪必须拿到新流的第一帧数据 (readyState>=2 且已有内在分辨率) 才收切换页。
    // 此前 playurl 换到目标台 600ms 后即淡出, 动画消失后还要等解码出帧, 中间露一段
    // 黑屏 (用户反馈)。现在动画保留到画面真正可显示再淡出, 宁可多转一会也不露黑屏。
    // 无缝切换兜底: 官方复用同一 <video>/同一 blob URL 换台时, srcOk/elChanged/
    // srcChanged 全 false, 若长时间播放后缓冲大导致无缝过渡(无 rs 跌落/无事件),
    // loadedNew 永远 false → 旧逻辑只靠 12s 看门狗×2 重试收尾, 感知为"换台卡死"。
    // 此时 playUrl 已是目标台(urlOk)且画面一直在播(有帧、未暂停), 过宽限即认定就绪
    // (无缝切换下画面本就是新台, 不会露黑屏)。loadedNew 仍是快路径, 优先完成。
    if (urlOk && _sw && !_sw.urlOkAt) _sw.urlOkAt = Date.now();
    var seamless = !!(_sw && _sw.urlOkAt) && urlOk &&
      (Date.now() - _sw.urlOkAt >= SW_SEAMLESS_GRACE_MS) &&
      rs >= 2 && v.videoWidth > 0 && !v.paused;
    // 就绪必须等新流真的出帧 (rs>=2 且有内在分辨率) 才收切换页, 卡片一直保留到
    // 下一频道画面出来才消失 (用户明确要求: 等切换页消失时直接看到下个频道画面,
    // 不要提前淡出露黑屏/加载胶囊)。"永远不出帧"的极端情况由看门狗 forceReady
    // 兜底 (见 renderSwitching 的 SW_MAX_MS/SW_HARD_MAX_MS), 那时挂测试卡而不是黑屏。
    // 出帧兜底(智慧屏/CDE 差异): 智慧屏下官方可能复用同一 <video>/同一 src 换流,
    // playurl 钩子也可能没命中 → loadedNew/urlOk 证据缺失, 但画面其实已经是新台。
    // 只要视频真的有帧且在播, 过了无缝宽限也认定就绪 —— 否则切换页会一直挂到
    // 看门狗(用户看到"后面已经有画面了但仍卡在切换页")。
    var framesPlaying = rs >= 2 && v.videoWidth > 0 && !v.paused && v.currentTime > 0;
    var framesGrace = !!(_sw) &&
      (Date.now() - (_sw.urlOkAt || _sw.t0 || 0) >= SW_SEAMLESS_GRACE_MS);
    var ready = !!(_sw && _sw.forceReady) ||
      ((rs >= 2 && v.videoWidth > 0) &&
        (loadedNew || seamless || sameStream || (framesPlaying && framesGrace)));
    if (ready) score = 100;
    return { score: score, ready: ready };
  }

  function finishSwitching() {
    if (!_sw || _sw.done) return;
    var st = swState(_sw.pid);
    if (!st.ready) return;   // 轮询/视频事件继续等
    var wait = SW_MIN_MS - (Date.now() - _sw.t0);
    if (wait > 0) {
      clearTimeout(_sw.finishT);
      _sw.finishT = setTimeout(finishSwitching, wait + 20);
      return;
    }
    _sw.done = true;
    if (_sw.timer) { clearInterval(_sw.timer); _sw.timer = null; }
    if (_sw.attemptT) { clearTimeout(_sw.attemptT); _sw.attemptT = null; }
    var swRef = _sw;
    console.log("[LPTV-switchdone] pid=" + _sw.pid + " el=" + (Date.now() - _sw.t0)
      + " rs=" + (lptv.video ? lptv.video.readyState : -1)
      + " urlOk=" + (String(lptv._loadedPid) === String(_sw.pid))
      + " force=" + !!swRef.forceReady
      + " relief=" + (!!(lptv.video && (lptv.video.readyState || 0) < 2)));
    // 注水动画淡出 → 播放界面 (先淡出再切视图, 避免生硬跳变)
    var sw = lptv.ui && lptv.ui.switching;
    if (sw) { sw.style.transition = "opacity .22s ease"; sw.style.opacity = "0"; }
    clearTimeout(swRef.fadeT);
    swRef.fadeT = setTimeout(function () {
      // 淡出期间用户又切了台 (_sw 已换新对象): 不能再 enterPlaying 覆盖新切换页
      if (_sw !== swRef) return;
      if (sw) { sw.style.opacity = ""; sw.style.transition = ""; }
      enterPlaying(lptv.currentPid);
      // 官方播放器有时停在 paused (等用户手势): 画面就绪后补一次 play
      var v = lptv.video;
      if (v && v.paused) { lptv._autoplayPending = true; tryPlay(); }
      // 切换页只在画面真正出帧后才淡出, 所以这里不再需要"加载胶囊"; 仅看门狗
      // forceReady(无帧)时收起残留提示, 由测试卡提示换台。
      hideStreamLoading();
    }, 220);
  }

  /* 早交接后的轻量"正在加载画面"提示。只在播放态显示, 不做全屏动画/毛玻璃,
     主线程再忙也只更新一条文本; 帧一到立即收起。超时仍无帧则挂测试卡提示换台,
     避免用户盯着黑屏无限等。 */
  var _streamLoadT = null, _streamLoadPid = "", _streamLoadDelayT = null;
  function clearStreamLoadDelay() {
    if (_streamLoadDelayT) { clearTimeout(_streamLoadDelayT); _streamLoadDelayT = null; }
  }
  function showStreamLoading(pid) {
    var box = document.getElementById("lptv-stream-loading");
    if (!box) return;
    _streamLoadPid = String(pid || "");
    var txt = document.getElementById("lptv-stream-loading-txt");
    if (txt) txt.textContent = "正在加载 " + chNameOf(pid) + " …";
    box.classList.add("on");
    clearInterval(_streamLoadT);
    var t0 = Date.now();
    _streamLoadT = setInterval(function () {
      var v = lptv.video;
      var frames = !!(v && v.readyState >= 2 && v.videoWidth > 0);
      if (uiState !== "playing" || String(lptv.currentPid) !== _streamLoadPid) {
        hideStreamLoading(); return;
      }
      if (frames) { hideStreamLoading(); return; }
      if (v && v.paused && v.readyState >= 2) { lptv._autoplayPending = true; tryPlay(); }
      if (Date.now() - t0 >= SW_SOFT_MAX_MS) {
        hideStreamLoading();
        setChannelDown("unavailable", "信号加载中，请稍候…");
      }
    }, 500);
  }
  function hideStreamLoading() {
    clearStreamLoadDelay();
    if (_streamLoadT) { clearInterval(_streamLoadT); _streamLoadT = null; }
    _streamLoadPid = "";
    var box = document.getElementById("lptv-stream-loading");
    if (box) box.classList.remove("on");
  }

  /* 设计稿切换台加载 (状态6) */
  function renderSwitching(pid) {
    var v = lptv.ui && lptv.ui.switching;
    if (!v) return;
    if (v._timer) { clearInterval(v._timer); v._timer = null; }
    v.style.transition = ""; v.style.opacity = "";
    var ch = (lptv.channels || []).find(function (c) { return c.pid === pid; });
    var chName = ch ? ch.name : "--";
    var nameEl = v.querySelector("#lv-sw-name");
    if (nameEl) nameEl.textContent = chName;
    // 右上角频道信息 (设计稿 be42-8): 目标频道数字 + 名称 + 台标
    var swNoInfo = ch ? (lptv.channels.indexOf(ch) + 1) : 0;
    var numBigEl = v.querySelector("#lv-sw-num-big");
    if (numBigEl) numBigEl.textContent = swNoInfo ? String(swNoInfo) : "--";
    var infoProgEl = v.querySelector("#lv-sw-info-prog");
    if (infoProgEl) infoProgEl.textContent = nowProgOf(pid) || "";
    var infoNameEl = v.querySelector("#lv-sw-info-name");
    if (infoNameEl) infoNameEl.textContent = chName;
    var infoLogoEl = v.querySelector("#lv-sw-info-logo");
    if (infoLogoEl) {
      var infoLogoSrc = (ch && lptv.logoCache[pid]) ? lptv.logoCache[pid] : '';
      infoLogoEl.innerHTML = infoLogoSrc ? '<img src="' + infoLogoSrc + '" alt="">' : '';
    }
    var logoEl = v.querySelector("#lv-sw-logo");
    if (logoEl) {
      var logoSrc = (ch && lptv.logoCache[pid]) ? lptv.logoCache[pid] : '';
      logoEl.innerHTML = logoSrc ? '<img src="' + logoSrc + '" alt="">' : '';
      // 台标未缓存则触发加载（getLogoDataUri 异步回填会补 #lv-sw-logo）
      if (ch && !logoSrc) getLogoDataUri(pid);
    }
    var fromName = chNameOf(lptv._pidBefore || '');
    var fromEl = v.querySelector("#lv-sw-from");
    if (fromEl) {
      fromEl.textContent = fromName;
      fromEl.style.display = fromName ? "" : "none";
      var arrowEl = v.querySelector(".lv-sw-arrow");
      if (arrowEl) arrowEl.style.display = fromName ? "" : "none";
    }
    var toEl = v.querySelector("#lv-sw-to");
    if (toEl) toEl.textContent = chName;
    var fill = v.querySelector("#lv-sw-fill");
    var pctEl = v.querySelector("#lv-sw-pct");
    var numEl = v.querySelector("#lv-sw-num-pill");
    // 频道号胶囊: 显示目标频道全局序号 (与首页卡片/频道列表编号一致), 大号字
    var swNo = ch ? (lptv.channels.indexOf(ch) + 1) : 0;
    if (numEl) numEl.textContent = swNo ? String(swNo).padStart(2, "0") : "--";
    // 中心图标 = 品牌 logo (icon.png, 无背景), 由 preload 注入的 data URI 提供;
    // 开发态 __LPTV_ICON_SRC 为空则回退相对路径 icon.png。
    var iconImg = v.querySelector("#lv-sw-icon");
    if (iconImg) iconImg.src = (window.__LPTV_ICON_SRC || 'icon.png');
    var fake = 8, shown = 8, lastTick = Date.now(), tickWarned = 0;
    // 进度 DOM 写入节流: 主线程在软解/软编下会被官方换流工作占满(实测 tick 间隔
    // 500-1200ms), 每 tick 改 width/百分比只会加重重排。改为最多 ~450ms 写一次,
    // 进度条用 transform(合成层)过渡, 视觉更顺、主线程负担更小。
    var lastUiAt = 0, shownPct = -1;
    var timer = setInterval(function () {
      if (!_sw || _sw.done || _sw.pid !== pid) { clearInterval(timer); return; }
      // 主线程卡顿检测: 换台软解+软编峰值若饿死渲染主线程, setInterval 实际间隔
      // 会远大于 240ms → 转圈动画停住 + 看门狗也跑不动。记录最大间隔以定位根因。
      var now = Date.now(), gap = now - lastTick; lastTick = now;
      if (gap > 500) {   // 正常 ~240ms, >500ms 即异常卡顿
        tickWarned++;
        console.log("[LPTV-switchtick] pid=" + pid + " gap=" + gap + "ms warn#" + tickWarned
          + " t=" + (now - _sw.t0) + "ms rs=" + (lptv.video ? lptv.video.readyState : -1));
        // 主线程被打满(软件合成+换台解码峰值): 立即降级 lite, 释放毛玻璃重采样,
        // 让转圈/看门狗恢复响应, 避免整屏冻结。
        degradePerf("switch stall gap=" + gap + "ms");
      }
      acquireOfficial();
      var st = swState(pid);
      fake = Math.min(90, fake + Math.random() * 6);   // 等待期缓慢逼近 90%
      var target = Math.max(fake, st.score);
      shown = Math.min(100, Math.max(shown, Math.min(target, shown + 18)));
      var pct = Math.round(shown);
      if (now - lastUiAt >= 450 || pct >= 100) {
        lastUiAt = now;
        if (fill && pct !== shownPct) fill.style.transform = "scaleX(" + (shown / 100) + ")";
        if (pctEl && pct !== shownPct) pctEl.textContent = pct + "%";
        shownPct = pct;
      }
      if (numEl) {
        var wantReady = !!st.ready;
        if (numEl.classList.contains("ready") !== wantReady) numEl.classList.toggle("ready", wantReady);
      }
      if (st.ready) finishSwitching();
      else {
        var ref = _sw;
        var lv = lptv.video;
        var hasFrame = !!(lv && lv.readyState >= 2 && lv.videoWidth > 0);
        var totalMs = Date.now() - (ref.startedAt || ref.t0);
        var hard = totalMs > SW_HARD_MAX_MS;
        var soft = totalMs > SW_SOFT_MAX_MS;
        // 单轮超时重试: 只在"还没拿到帧"时重试一次官方切台。已有帧还点一次会把
        // 正在加载/已就绪的新流重开, 反而拖慢。
        if (!hard && !ref.forceReady && (ref.retries || 0) < 1 && !hasFrame &&
            Date.now() - ref.t0 > SW_MAX_MS) {
          ref.retries = (ref.retries || 0) + 1;
          ref.t0 = Date.now();   // 重新计时, 本轮重试有完整窗口
          console.log("[LPTV-switchretry] pid=" + ref.pid + " retry=" + ref.retries
            + " rs=" + (lv ? lv.readyState : -1)
            + " urlOk=" + (String(lptv._loadedPid) === String(ref.pid)));
          clearTimeout(ref.attemptT);
          ref.attemptT = setTimeout(function () { attemptOfficialSwitch(ref.pid); }, 120);
        } else if (soft || hard) {
          if (hasFrame) {
            // 有帧但缺少 loadedNew 证据: 认定已就绪并收尾(不会露黑屏)。
            ref.forceReady = true;
            finishSwitching();
          } else {
            // 无帧: 18s 内保留切换页提示"信号加载中"; 到硬上限仍无帧则收尾进播放态,
            // 但用 PM5544 测试卡盖住黑画面并提示换台 —— 既不露黑屏, 也不把用户
            // 无限锁在切换页。帧后来到了由 checkChannelHealth 清掉测试卡。
            var hint = hard ? "频道暂时无法播放 · 请换台" : "信号加载中，请稍候…";
            if (hard) {
              setChannelDown("unavailable", hint);
              ref.forceReady = true;
              finishSwitching();
            } else if (ref.hint !== hint) {
              ref.hint = hint;
              var hintEl = v.querySelector("#lv-sw-pct");
              if (hintEl) hintEl.textContent = hint;
            }
          }
        }
      }
    }, 240);
    v._timer = timer;
    if (_sw) _sw.timer = timer;
  }
  /* 退出换台等待: 返回键/Esc 时调用。清掉状态机与所有定时器, 把频道身份/记忆
     恢复到切台前, 再回到能显示画面的视图 —— 慢流/无帧时用户不必被锁在切换页。 */
  function abortSwitching() {
    var sw = _sw;
    if (!sw || sw.done) return;
    sw.done = true;
    if (sw.timer) clearInterval(sw.timer);
    if (sw.finishT) clearTimeout(sw.finishT);
    if (sw.fadeT) clearTimeout(sw.fadeT);
    if (sw.attemptT) clearTimeout(sw.attemptT);
    _sw = null;
    var sv = lptv.ui && lptv.ui.switching;
    if (sv) { sv.style.opacity = ""; sv.style.transition = ""; }
    var prevPid = lptv._pidBefore || "";
    if (prevPid && /^\d+$/.test(String(prevPid))) {
      lptv.currentPid = prevPid;
      lptv._switchChannelPid = prevPid;
      cfg.lastPid = prevPid;
      saveCfg();
      pyStatePush({ lastPid: prevPid });
    }
    lptv._forceSwitch = false;
    // 旧流还在且有帧: 恢复旧视频源继续播放 (官方换台未替换元素时)
    var oldV = sw.oldVideo;
    if (oldV && oldV.parentNode && oldV.readyState >= 2 && oldV.videoWidth > 0) {
      lptv.video = oldV;
      try { oldV.style.setProperty("visibility", "visible", "important"); } catch (e) {}
      styleOfficial();
      if (oldV.paused) { lptv._autoplayPending = true; tryPlay(); }
      enterPlaying(prevPid || lptv.currentPid);
      return;
    }
    // 新流还没出帧: 回首页, 不把黑画面当成播放态
    var v = lptv.video;
    if (v && v.readyState >= 2 && v.videoWidth > 0) {
      if (v.paused) { lptv._autoplayPending = true; tryPlay(); }
      enterPlaying(prevPid || lptv.currentPid);
    } else {
      goHome();
    }
  }
  function closeOverlay() {
    // 设置弹窗开着时按 Esc: 只关弹窗, 不误关左/右面板
    var s = lptv.ui && lptv.ui.settings;
    if (s && s.classList.contains("open")) { closeSettings(); return; }
    // 换台等待中按返回: 退出换台, 回到切台前画面/首页 (慢流时不再只能干等)
    if (uiState === "switching") { abortSwitching(); return; }
    if (uiState === "leftPanel" || uiState === "rightPanel") {
      var v = uiState === "leftPanel" ? lptv.ui.left : lptv.ui.right;
      var back = lptv._panelFrom === "home" ? "home" : "playing";
      if (!v || v._closing) return;
      // 关闭 (用户要求无动画): 立即切走视图, 面板瞬间消失。resetPanelInline 清掉
      // 上次打开残留的内联样式/定时器并复位 _closing, 保证下次点击正常显示。
      v._closing = true;
      if (v._closeT) { clearTimeout(v._closeT); v._closeT = null; }
      resetPanelInline(v);
      setView(back);
      if (back === "playing") showControls(true);
    }
  }

  /* 侧边面板已改为点击显示 (用户要求): 不再做"指针离开面板区域自动收起"。
     面板一直显示到用户主动关闭 (再点同按钮 / Esc / 点画面区)。 */

  /* 设计稿图标 (remixicon v4.0.0 矢量): 直接内联 SVG，避免远程页加载字体/外链失败 */
  var RI = {
    loader: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M18.364 5.63604L16.9497 7.05025C15.683 5.7835 13.933 5 12 5C8.13401 5 5 8.13401 5 12C5 15.866 8.13401 19 12 19C15.866 19 19 15.866 19 12H21C21 16.9706 16.9706 21 12 21C7.02944 21 3 16.9706 3 12C3 7.02944 7.02944 3 12 3C14.4853 3 16.7353 4.00736 18.364 5.63604Z"/></svg>',
    arrow: '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M16.1716 10.9999L10.8076 5.63589L12.2218 4.22168L20 11.9999L12.2218 19.778L10.8076 18.3638L16.1716 12.9999H4V10.9999H16.1716Z"/></svg>',
    play: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M19.376 12.4161L8.77735 19.4818C8.54759 19.635 8.23715 19.5729 8.08397 19.3432C8.02922 19.261 8 19.1645 8 19.0658V4.93433C8 4.65818 8.22386 4.43433 8.5 4.43433C8.59871 4.43433 8.69522 4.46355 8.77735 4.5183L19.376 11.584C19.6057 11.7372 19.6678 12.0477 19.5146 12.2774C19.478 12.3323 19.4309 12.3795 19.376 12.4161Z"/></svg>',
    live: '<svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M16 4C16.5523 4 17 4.44772 17 5V9.2L22.2133 5.55071C22.4395 5.39235 22.7513 5.44737 22.9096 5.6736C22.9684 5.75764 23 5.85774 23 5.96033V18.0397C23 18.3158 22.7761 18.5397 22.5 18.5397C22.3974 18.5397 22.2973 18.5081 22.2133 18.4493L17 14.8V19C17 19.5523 16.5523 20 16 20H2C1.44772 20 1 19.5523 1 19V5C1 4.44772 1.44772 4 2 4H16ZM15 6H3V18H15V6ZM7.4 8.82867C7.47607 8.82867 7.55057 8.85036 7.61475 8.8912L11.9697 11.6625C12.1561 11.7811 12.211 12.0284 12.0924 12.2148C12.061 12.2641 12.0191 12.306 11.9697 12.3375L7.61475 15.1088C7.42837 15.2274 7.18114 15.1725 7.06254 14.9861C7.02169 14.9219 7 14.8474 7 14.7713V9.22867C7 9.00776 7.17909 8.82867 7.4 8.82867ZM21 8.84131L17 11.641V12.359L21 15.1587V8.84131Z"/></svg>',
    home: '<svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M21 20C21 20.5523 20.5523 21 20 21H4C3.44772 21 3 20.5523 3 20V9.48907C3 9.18048 3.14247 8.88917 3.38606 8.69972L11.3861 2.47749C11.7472 2.19663 12.2528 2.19663 12.6139 2.47749L20.6139 8.69972C20.8575 8.88917 21 9.18048 21 9.48907V20ZM11 13V19H13V13H11Z"/></svg>',
    cal: '<svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M7 3V1H9V3H15V1H17V3H21C21.5523 3 22 3.44772 22 4V9H20V5H17V7H15V5H9V7H7V5H4V19H10V21H3C2.44772 21 2 20.5523 2 20V4C2 3.44772 2.44772 3 3 3H7ZM17 12C14.7909 12 13 13.7909 13 16C13 18.2091 14.7909 20 17 20C19.2091 20 21 18.2091 21 16C21 13.7909 19.2091 12 17 12ZM11 16C11 12.6863 13.6863 10 17 10C20.3137 10 23 12.6863 23 16C23 19.3137 20.3137 22 17 22C13.6863 22 11 19.3137 11 16ZM16 13V16.4142L18.2929 18.7071L19.7071 17.2929L18 15.5858V13H16Z"/></svg>',
    vol: '<svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M3 9v6h4l5 5V4L7 9H3z"/><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/><path d="M14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>',
    volMuted: '<svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M3 9v6h4l5 5V4L7 9H3z"/><path d="M22 9l-1.5-1.5L18 10l-2.5-2.5L14 9l2.5 2.5L14 14l1.5 1.5L18 13l2.5 2.5L22 14l-2.5-2.5L22 9z"/></svg>',
    volHint: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M3 9v6h4l5 5V4L7 9H3z"/><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/><path d="M14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>',
    volMutedHint: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M3 9v6h4l5 5V4L7 9H3z"/><path d="M22 9l-1.5-1.5L18 10l-2.5-2.5L14 9l2.5 2.5L14 14l1.5 1.5L18 13l2.5 2.5L22 14l-2.5-2.5L22 9z"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.5"/></svg>'
  };

  /* 网页播放器(iframe 模型, __lptvBridge): 官方页在 #lptv-iframe 内, 顶层
     cursor 规则到不了 iframe 文档, 指针其实由 iframe 文档的光标决定 → 同源时把
     同款默认光标规则 + 空闲隐藏一并注入 iframe 文档。智慧屏(若跑 /web/)生效;
     APK/桌面无鼠标指针, 注入无副作用。跨域读不到时静默跳过。 */
  var TV_CURSOR_RULE = 'html.lptv-tv-cursor,html.lptv-tv-cursor *{cursor:' + TV_CURSOR + '!important}' +
    'html.lptv-cursor-hidden,html.lptv-cursor-hidden *{cursor:none!important}';
  function tvCursorApplyToFrame(f) {
    try {
      var d = f.contentDocument;
      if (!d || !d.documentElement) return;
      if (!d.getElementById("lptv-tv-cursor-style")) {
        var s = d.createElement("style");
        s.id = "lptv-tv-cursor-style";
        s.textContent = TV_CURSOR_RULE;
        (d.head || d.documentElement).appendChild(s);
      }
      try { d.documentElement.classList.add("lptv-tv-cursor"); } catch (e) {}
    } catch (e) {}
  }
  function tvCursorFrameIdle(hidden) {
    try {
      var f = document.getElementById("lptv-iframe");
      if (!f) return;
      var d = f.contentDocument;
      if (!d || !d.documentElement) return;
      if (hidden) d.documentElement.classList.add("lptv-cursor-hidden");
      else d.documentElement.classList.remove("lptv-cursor-hidden");
    } catch (e) {}
  }

  function buildUI() {
    // 智慧屏: 客户端层已注入圆环发光覆盖层（catlink-wrap / xpra 页面补丁），
    // 远端文档用 cursor:none，避免远端光标与客户端圆环叠加成两颗指针。
    // 网页播放器(iframe 模型)/Android 没有客户端圆环，保留 PNG 白圈兜底。
    // CDE/桌面不加，保持系统鼠标指针。
    var _smartElectron = !!(window.__LPTV_ENV && window.__LPTV_ENV.smart === true) && !window.__lptvBridge;
    if (isTv()) {
      try {
        document.documentElement.classList.add(_smartElectron ? "lptv-tv-ring" : "lptv-tv-cursor");
      } catch (e) {}
      try { console.log('[LPTV-inject] isTv()=true → ' + (_smartElectron ? '远端 cursor:none (客户端圆环覆盖层)' : '注入白色圆圈光标 (lptv-tv-cursor)')); } catch (e) {}
      // 网页播放器: 官方页在 iframe 内, 顶层规则到不了 iframe → 同源时注入 iframe。
      var _tfi = document.getElementById("lptv-iframe");
      if (_tfi) {
        _tfi.addEventListener("load", function () { tvCursorApplyToFrame(_tfi); });
        tvCursorApplyToFrame(_tfi);
      }
    } else {
      try { console.log('[LPTV-inject] isTv()=false → 保持系统鼠标指针 (CDE/桌面)'); } catch (e) {}
    }
    var style = el("style", { id: "lptv-style" });
    style.textContent = CSS;
    // 提前注入时 head 可能还没建; 挂到 documentElement 末尾, 文档序上仍在官方
    // 样式之后, 覆盖优先级不受影响。
    (document.head || document.documentElement).appendChild(style);

    var root = el("div", { id: "lptv-root" });
    root.setAttribute("data-state", "home");
    // 移动客户端：响应式布局/行为分支的根标记（仅 #lptv-root.mobile 生效）。
    if (IS_MOBILE) root.classList.add("mobile");
    // 本地桌面(有真实 WM): 顶栏原生 -webkit-app-region:drag (无边框窗口)
    if (IS_CONTAINER_ENV === false) root.classList.add("lptv-native-drag");
    // 不再一上来就强制 perf: 先按 full 档运行(玻璃/动效完整), 启动后采样真实帧时长,
    // 明显卡顿才降级到 lite(perf 关毛玻璃 + motionLite 缩短动效)。见 startupPerfProbe()。
    // 软件合成(__LPTV_SOFTWARE_GPU)只作为"更快判定/更低阈值"的权重, 同样先试 full。
    // APK/触摸: 标记 root
    if (IS_TOUCH) root.classList.add("touch");

    // 设计稿视图: 频道首页 (状态1)
    var homeView = el("div", { id: "lptv-view-home", "data-view": "home" });
    root.appendChild(homeView);
    // 设计稿视图: 播放界面 (状态2/3)
    var playView = el("div", { id: "lptv-view-playing", "data-view": "playing", html:
      // 频道下架/地址变更测试卡: 播放视图最前 → 后续控制条/顶栏/遮罩盖在上面
      '<div id="lptv-testcard" class="lv-testcard">' +
        '<img id="lptv-testcard-img" alt="PM5544">' +
        '<div class="lv-testcard-msg" id="lptv-testcard-msg"></div></div>' +
      // 早交接后的轻量加载提示: 只一条胶囊, 不做全屏动画/毛玻璃 (软合成下也便宜)。
      '<div id="lptv-stream-loading" class="lv-stream-loading">' +
        '<span class="lv-stream-spin"></span>' +
        '<span id="lptv-stream-loading-txt">正在加载画面…</span></div>' +
      '<div class="lv-play-mask-top"></div><div class="lv-play-mask-bottom"></div>' +
      // 播放界面不再显示右上角 hover 时间胶囊（只保留顶部渐变遮罩与控制栏）
      '<div class="lv-vol-hint" id="lv-vol-hint"><span class="lv-vol-ico" id="lv-vol-ico"></span>' +
        '<div class="lv-vol-track"><div class="lv-vol-fill" id="lv-vol-fill"></div></div>' +
        '<span class="lv-vol-val" id="lv-vol-val">100</span></div>' +
      '<div class="lv-play-controls">' +
        '<div class="lv-progress-row">' +
          '<span class="lv-prog-time" id="lv-prog-start">--:--</span>' +
          '<div class="lv-prog-track" id="lv-prog-track"><div class="lv-prog-fill" id="lv-prog-fill" style="width:0%"></div><div class="lv-prog-dot" id="lv-prog-dot" style="left:0%"></div></div>' +
          '<span class="lv-prog-time" id="lv-prog-end">--:--</span></div>' +
        '<div class="lv-controls-row">' +
          '<div class="lv-bar-col left">' +
            '<div class="lv-play-chinfo"><span class="lv-play-chlogo" id="lv-play-logo"></span>' +
              '<div class="lv-play-chmeta"><div class="lv-play-chname-row">' +
                '<span class="lv-play-chname" id="lv-play-name">--</span>' +
                '<span class="lv-live-badge"><i class="lv-live-dot"></i><span class="lv-live-text">LIVE</span></span></div>' +
                '<div class="lv-play-chprog" id="lv-play-prog">--</div></div></div></div>' +
          '<div class="lv-bar-col center">' +
            '<div class="lv-nav-item lv-nav-ch"><button class="lv-nav-btn lv-bar-btn" id="lv-b-ch"><span class="ico">' + RI.live + '</span></button><span class="lv-nav-label">频道</span></div>' +
            '<div class="lv-nav-item lv-nav-home"><button class="lv-nav-btn lv-bar-btn lv-bar-home" id="lv-b-home"><span class="ico">' + RI.home + '</span></button><span class="lv-nav-label">主页</span></div>' +
            '<div class="lv-nav-item lv-nav-epg"><button class="lv-nav-btn lv-bar-btn" id="lv-b-epg"><span class="ico">' + RI.cal + '</span></button><span class="lv-nav-label">节目单</span></div></div>' +
          '<div class="lv-bar-col right">' +
            '<div class="lv-nav-item lv-nav-vol"><button class="lv-nav-btn lv-bar-btn lv-bar-vol" id="lv-b-vol"><span class="ico" id="lv-b-vol-ico">' + RI.vol + '</span></button><span class="lv-nav-label">音量</span></div></div></div></div>' });
    root.appendChild(playView);
    // 设计稿视图: 左侧频道面板 (状态4)
    var leftView = el("div", { id: "lptv-view-left", "data-view": "left", html:
      '<div class="lv-left-scene"></div>' +
      '<div class="lv-left-panel">' +
        '<div class="lv-left-head"><div class="lv-left-title">' + RI.live + '频道列表</div>' +
        '<div class="lv-left-count" id="lv-left-count"></div></div>' +
        '<div class="lv-left-tabs" id="lv-left-tabs"></div>' +
        '<div class="lv-left-list" id="lv-left-list"></div>' +
        '<div class="lv-left-foot"><span id="lv-left-foot-left">上下键选择频道</span>' +
          '<span id="lv-left-foot-right"></span></div></div>' });
    root.appendChild(leftView);
    // 设计稿视图: 右侧节目单面板 (状态5)
    var rightView = el("div", { id: "lptv-view-right", "data-view": "right", html:
      '<div class="lv-right-scene"></div>' +
      '<div class="lv-right-panel">' +
        '<div class="lv-right-head"><div class="lv-right-title">' + RI.cal + '节目单</div>' +
          '<span class="lv-right-ch" id="lv-right-ch"></span></div>' +
        '<div class="lv-right-tabs" id="lv-right-tabs"></div>' +
        '<div class="lv-right-list" id="lv-right-list"></div>' +
        '<div class="lv-right-foot"><span id="lv-right-foot-left"></span></div></div>' });
    root.appendChild(rightView);
    // 设计稿视图: 切换台加载中 (状态6)
    var switchView = el("div", { id: "lptv-view-switching", "data-view": "switching", html:
      '<div class="lv-sw-dim"></div>' +
      // 右上角: 仅目标频道大数字 (用户要求: 去掉"央视频道"标签, 只留数字)
      '<div class="lv-sw-info">' +
        '<div class="lv-sw-num-row" id="lv-sw-num-row">' +
          '<span class="lv-sw-num-big" id="lv-sw-num-big">--</span></div>' +
      '</div>' +
      // 中部加载区: 三段彩色呼吸环 + 中心品牌 logo 文件 + 台标/名称/节目行 + 加载文字
      // (用户要求: 台标+频道名+节目行移到圆圈下方, 仅右上角保留数字)
      '<div class="lv-sw-stack">' +
        '<div class="lv-sw-ring"><div class="lv-sw-halo3"></div><div class="lv-sw-spin"><svg viewBox="0 0 560 560" width="560" height="560" fill="none">' +
          '<circle cx="280" cy="280" r="250" stroke="rgba(255,255,255,.12)" stroke-width="12"/>' +
          '<circle class="lv-sw-arc arc-blue" cx="280" cy="280" r="250" stroke="#38bdf8" stroke-width="12" stroke-linecap="round" stroke-dasharray="240 1330"/>' +
          '<circle class="lv-sw-arc arc-purple" cx="280" cy="280" r="250" stroke="#a78bfa" stroke-width="12" stroke-linecap="round" stroke-dasharray="170 1330" stroke-dashoffset="-320"/>' +
          '<circle class="lv-sw-arc arc-cyan" cx="280" cy="280" r="250" stroke="#22d3ee" stroke-width="12" stroke-linecap="round" stroke-dasharray="120 1330" stroke-dashoffset="-560"/>' +
        '</svg></div><div class="num" id="lv-sw-num"><img id="lv-sw-icon" src="" alt=""></div></div>' +
        '<div class="lv-sw-info-name-row" id="lv-sw-name-row">' +
          '<span class="lv-sw-info-logo" id="lv-sw-info-logo"></span>' +
          '<span class="lv-sw-info-name" id="lv-sw-name">--</span></div>' +
        '<div class="lv-sw-info-prog" id="lv-sw-info-prog"></div>' +
        '<div class="lv-sw-loading"><div class="lv-sw-loading-t">频道切换中…</div></div>' +
      '</div>' });
    root.appendChild(switchView);
    // 数字键输入 OSD (右上角)
    root.appendChild(el("div", { id: "lptv-digit-osd", html: '<span id="lptv-digit-val"></span>' }));
    // 设置弹窗 (首页右上角齿轮): 右侧栏直接纵向排列 3 个 section (播放设置/快捷键/关于),
    // 无标签切换; 每节标题居中, 下方内容居中, 三节同时可见。
    var settingsView = el("div", { id: "lptv-settings", html:
      '<div class="lv-set-card-wrap">' +
        '<div class="lv-set-head"><div class="lv-set-title">' + _gearIcon() + '设置</div>' +
          '<button class="lv-set-close" id="lv-set-close" aria-label="关闭设置">' +
            '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>' +
          '</button></div>' +
        // 选项按钮组 (设计稿 d74-a/e55-a/917-a: 播放/快捷键/关于 三 tab)
        '<div class="lv-set-opts" id="lv-set-opts">' +
          '<button class="lv-set-opt on" data-tab="play"><span class="ico">' + RI.play + '</span><span>播放</span></button>' +
          '<button class="lv-set-opt" data-tab="keys"><span class="ico">' + RI.cal + '</span><span>快捷键</span></button>' +
          '<button class="lv-set-opt" data-tab="about"><span class="ico">' + RI.info + '</span><span>关于</span></button>' +
        '</div>' +
        '<div class="lv-set-body">' +
          '<section class="lv-set-sec on" id="lptv-sec-play">' +
            '<label class="lv-set-row"><span class="lv-set-ico">' + RI.play + '</span>' +
              '<span class="lv-set-txt"><span class="lv-set-title-t">运行程序自动播放</span>' +
                '<span class="lv-set-desc">启动时自动播放上次频道</span></span>' +
              '<input type="checkbox" id="lptv-s-autoplay"></label>' +
            '<label class="lv-set-row"><span class="lv-set-ico">' + RI.home + '</span>' +
              '<span class="lv-set-txt"><span class="lv-set-title-t">点击频道默认全屏播放</span>' +
                '<span class="lv-set-desc">点击频道时自动进入全屏</span></span>' +
              '<input type="checkbox" id="lptv-s-clickfs"></label>' +
          '</section>' +
          '<section class="lv-set-sec" id="lptv-sec-keys">' +
            '<div class="lv-kmap" id="lptv-s-kmap"></div>' +
          '</section>' +
          '<section class="lv-set-sec" id="lptv-sec-about">' +
            '<img class="lv-about-logo" id="lptv-about-logo-img" alt="LPTV">' +
            '<div class="lv-about-ver" id="lptv-about-ver">版本 --</div>' +
            '<div class="lv-about-desc">LPTV是一款专门为懒猫微服打造的远程电视直播客户端。</div>' +
            '<div class="lv-about-slogan">享受懒在沙发上撸着猫看电视</div>' +
            '<div class="lv-about-foot">Powered by LightOS · Made for LCMD</div>' +
          '</section>' +
        '</div>' +
      '</div>' });
    root.appendChild(settingsView);
    // 设置面板: 关闭按钮 + 选项 tab 切换 (三节内容按 tab 显示)
    var setClose = settingsView.querySelector("#lv-set-close");
    if (setClose) setClose.addEventListener("click", function (e) {
      e.stopPropagation();
      closeSettings();
    });
    var setOpts = settingsView.querySelector("#lv-set-opts");
    if (setOpts) setOpts.addEventListener("click", function (e) {
      var t = e.target && e.target.closest ? e.target.closest(".lv-set-opt") : null;
      if (t) setSettingsTab(t.getAttribute("data-tab"));
    });
    // 版权受限提示 (官方黑屏时): 位于各视图之上、设置弹窗之下; 卡片自身可点击,
    // 外层不铺满拦截, 不挡频道/节目单面板操作。
    var noticeView = el("div", { id: "lptv-signal-notice", class: "lv-signal-notice", html:
      '<div class="ico">' + RI.info + '</div>' +
      '<div class="ttl">应版权方要求，本频道暂停提供信号</div>' +
      '<div class="sub">请切换其他频道，观看精彩节目</div>' +
      '<div class="acts">' +
        '<button class="btn primary" id="lv-notice-ch">查看频道</button>' +
        '<button class="btn" id="lv-notice-retry">重试</button>' +
      '</div>' });
    root.appendChild(noticeView);
    // 顶边不可见拖拽条 (所有视图统一): 本地桌面走 -webkit-app-region:drag (见 CSS),
    // 容器/xpra 走 bindEvents 的 mousedown 委托 → move_win 实时跟随 (见 _wdragBegin)。
    // z-index:50 盖住各视图(inset:0, z auto)、低于设置弹窗(60), 弹窗打开仍可点。
    // 40px 小于各视图顶边最小留白(左右面板 44px / home·切换 48px), 不遮任何按钮。
    root.appendChild(el("div", { class: "lv-drag-strip", "aria-hidden": "true" }));
    // <body> 还没解析出来时先挂 <html>: 固定定位 + 高 z-index 一样铺满视口,
    // 官方页随后建 body/SPA 重渲染也不会把它清掉。
    (document.body || document.documentElement).appendChild(root);

    lptv.ui = { root: root,
              home: homeView, playing: playView, left: leftView, right: rightView, switching: switchView,
              settings: settingsView, notice: noticeView };
    // 版权提示按钮: 查看频道 → 打开左侧频道面板; 重试 → 重新切当前台。
    var noticeCh = noticeView.querySelector("#lv-notice-ch");
    if (noticeCh) noticeCh.addEventListener("click", function () { openLeftPanel(); });
    var noticeRetry = noticeView.querySelector("#lv-notice-retry");
    if (noticeRetry) noticeRetry.addEventListener("click", function () {
      setSignalNotice(false);
      lptv._forceSwitch = true;
      switchChannel(lptv.currentPid);
    });
    _renderKeysPane();
    _renderAboutPane();

    acquireOfficial();
    bindEvents();
    renderHome();
    setChLabel();
  }

  /* 运行时收割官方侧栏: 补全官方有而我们没有的频道(4K/8K/教育台等),
     并按官网按钮文字校正 official(如 东南卫视->福建东南卫视), 保证点击可靠。
     VIP/限免台需要会员, 一律不显示 */
  function inferCategory(t) {
    if (/^CGTN/.test(t)) return "CGTN";
    if (/^CCTV/.test(t) || /4K|8K/.test(t)) return "央视";
    if (/教育/.test(t)) return "其他";
    if (/卫视/.test(t)) return "卫视";
    return "地方";
  }

  function isPayChannel(t) {
    return /限免|VIP/.test(t);
  }

  function harvestOfficial() {
    var cont = document.querySelector(".tv-main-con-r-list-left");
    if (!cont) return 0;
    var els = Array.prototype.slice.call(cont.children).filter(function (e) { return e.tagName === "DIV"; });
    if (els.length < 30) return 0;
    // 收集侧栏项: 展示文字 + 归一化 + 真实 data-pid (官方给的是真 pid, 用它可避免合成 pid)
    var items = els.map(function (e) {
      var txt = (e.textContent || "").trim().replace(/\s+/g, " ");
      return { txt: txt, nrm: normChName(e.textContent || ""),
               pid: e.getAttribute("data-pid") || "" };
    }).filter(function (it) { return it.txt && !isPayChannel(it.txt); });
    // 1) 校正已知频道 official 为官网真实按钮文字 (归一化精确优先, 再取最接近的包含项)
    lptv.channels.forEach(function (c) {
      var want = normChName(c.official);
      if (!want) return;
      var exact = null, sub = null;
      items.forEach(function (it) {
        if (it.nrm === want) { if (!exact) exact = it; return; }
        if (it.nrm.indexOf(want) >= 0) {
          if (!sub || Math.abs(it.nrm.length - want.length) < Math.abs(sub.nrm.length - want.length)) sub = it;
        }
      });
      var hit = exact || sub;
      if (hit) c.official = hit.txt;
    });
    // 2) 追加官网有、我们缺的频道 (用侧栏真实 data-pid, 源头消除 "x10000" 合成 pid)
    var seen = {};
    lptv.channels.forEach(function (c) { seen[c.official] = true; seen[normChName(c.official)] = true; });
    var added = 0;
    items.forEach(function (it) {
      if (seen[it.txt] || seen[it.nrm] || !it.pid) return;
      seen[it.txt] = true; seen[it.nrm] = true;
      lptv.channels.push({
        name: it.txt, pid: it.pid, cnlid: "", official: it.txt, category: inferCategory(it.txt)
      });
      added++;
    });
    return added;
  }

  function setChLabel() {
    updateNowProg();
    updatePlayingInfo();
    updateHomeLast();
    // 首页当前频道卡片高亮刷新
    if (lptv.ui && lptv.ui.home) {
      lptv.ui.home.querySelectorAll(".lv-card").forEach(function (card) {
        var cur = card.getAttribute("data-pid") === lptv.currentPid;
        card.classList.toggle("cur", cur);
        // 当前频道的卡片右上角状态: 直播 → 正在播放 (其它频道保持 直播)
        var liveText = card.querySelector(".lv-live-text");
        if (liveText) liveText.textContent = cur ? "正在播放" : "直播";
        // 当前卡片副标题跟随真实节目名 (设计稿: 卡片底部显示正在播节目)
        if (cur) {
          var subEl = card.querySelector(".lv-card-sub");
          var c = lptv.channels.find(function (x) { return x.pid === lptv.currentPid; });
          if (subEl && c) subEl.textContent = nowProgOf(lptv.currentPid) || chSub(c);
        }
      });
    }
  }

  /* 首页底部“上次观看”随切台实时刷新 (不能只在 renderHome 时算一次) */
  function updateHomeLast() {
    var el = document.getElementById("lv-home-last");
    if (!el) return;
    var pid = cfg.lastPid || lptv.currentPid;
    var ch = lptv.channels.find(function (c) { return c.pid === pid; });
    var prog = ch ? nowProgOf(ch.pid) : "";
    el.textContent = ch ? "上次观看：" + ch.name + (prog ? " · " + prog : "") : "上次观看：--";
  }

  /* 控制栏中部: 当前正在播的节目名 (EPG 缓存按当前时间定位) */
  function nowProgOf(pid) {
    var list = (lptv.epg.cache || {})[pid];
    if (!list || !list.length) return "";
    var now = Math.floor(Date.now() / 1000);
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (p.s0 <= now && (!p.e0 || now < p.e0)) return p.name || "";
    }
    return "";
  }
  function updateNowProg() {
    var prog = nowProgOf(lptv.currentPid);
    var name = prog || "正在直播";
    var nameEl = document.getElementById("lv-prog-name");
    if (nameEl) nameEl.textContent = name;
    // 顶部子信息行: 当前节目名(真实 EPG), 未知则留空(设计稿副标题行)
    var subEl = document.getElementById("lv-play-sub");
    if (subEl) subEl.textContent = prog ? ("正在播出：" + prog) : "";
    var startEl = document.getElementById("lv-prog-start");
    var endEl = document.getElementById("lv-prog-end");
    var list = (lptv.epg.cache || {})[lptv.currentPid];
    if (!list || !list.length) {
      if (startEl) startEl.textContent = "--:--";
      if (endEl) endEl.textContent = "--:--";
      return;
    }
    var now = Math.floor(Date.now() / 1000);
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (p.s0 <= now && (!p.e0 || now < p.e0)) {
        if (p.e0 && p.e0 > p.s0) {
          var pct = Math.round((now - p.s0) / (p.e0 - p.s0) * 100);
          updateProgress(pct);
          if (startEl) startEl.textContent = _epgTime(p.s0);
          if (endEl) endEl.textContent = _epgTime(p.e0);
        }
        return;
      }
    }
  }

  /* 顶部画质标签: 按视频实际渲染高度映射 (真实数据)。
     未就绪或 iframe 跨域模型拿不到 videoHeight → 设计默认"高清"(央视频直播基本 1080p/720p)。 */
  function updateQualityBadge() {
    var el = document.getElementById("lv-play-quality");
    if (!el) return;
    var h = (lptv.video && lptv.video.videoHeight) || 0;
    var label;
    if (h >= 2160) label = "4K";
    else if (h >= 1080) label = "超清";
    else if (h >= 700) label = "高清";
    else if (h >= 500) label = "标清";
    else if (h >= 300) label = "流畅";
    else label = "高清";
    if (el.textContent !== label) el.textContent = label;
  }

  // 智慧屏/CDE 模式分离信号：
  //   __lptvBridge===true ⟺ 加载了 bridge.js 的"网页/TV 播放器"（智慧屏 + Android）。
  //   __LPTV_ENV.smart/isTv===true ⟺ main 进程经 xpra 客户端判定为智慧屏（Electron
  //   前端跑在 xpra, 智慧屏=Chromium HTML5/1280x720 客户端）。二者任一即智慧屏(TV)。
  // CDE 桌面/本地桌面：Electron 前端不加载 bridge.js，且 xpra 客户端为桌面(1920x1080+)
  //   → 两信号均 false → 桌面模式。不依赖 __LPTV_ENV/IS_CONTAINER（对智慧屏+桌面都 true）。
  function isTv() {
    if (IS_MOBILE) return false;
    // 主进程运行时模式切换（不 reload）：__LPTV_MODE_OVERRIDE 优先。contextBridge
    // 暴露的 __LPTV_ENV 是只读代理，不能原地改写，故用独立可写全局承载覆盖值。
    var ov = window.__LPTV_MODE_OVERRIDE;
    if (ov && typeof ov.smart === 'boolean') return window.__lptvBridge === true || ov.smart;
    return window.__lptvBridge === true ||
           !!(window.__LPTV_ENV && (window.__LPTV_ENV.smart === true || window.__LPTV_ENV.isTv === true));
  }

  /* ================= 面板 / 设置 ================= */

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }



  /* ================= 节目单 (EPG) ================= */
  /* 数据源: https://capi.yangshipin.cn/api/yspepg/program/{真实pid}/{yyyyMMdd}
     官方切台时 XHR(arraybuffer) 拉取, 我们钩到即缓存; 无钩到时自行 XHR 取。
     protobuf 结构实探:
       顶层 f1=varint(200), f2 重复=len包裹的节目blob, 结尾 f3=len字符串"成功"
       每个 blob: f1(eventId str) f2(节目名 utf8) f3(开始epoch秒) f4(结束epoch秒)
                  f5("HH:MM"开始) f6("HH:MM"结束) f7(时长秒) f9/f10(len1 "1") */

  var EPG_DAY_PAST = 1;     // 过去最多 1 天 (昨天; 对齐右侧面板 5 tab: 昨天+今天+未来3)
  var EPG_DAY_FUTURE = 3;   // 未来最多 3 天 (对齐 renderRightPanel 5 tab: 昨天+今天+未来3)

  function utf8Bytes(bytes, a, n) {
    try {
      if (window.TextDecoder) return new TextDecoder().decode(bytes.subarray(a, a + n));
    } catch (e) {}
    try {
      var s = "";
      for (var i = a; i < a + n; i++) s += String.fromCharCode(bytes[i]);
      return decodeURIComponent(escape(s));
    } catch (e) { return ""; }
  }

  function parseEpg(buf) {
    var programs = [];
    try {
      var bytes = new Uint8Array(buf);
      var i = 0;
      function varint() {
        var v = 0, s = 0, k = 0;
        while (i < bytes.length && k < 5) {
          var b = bytes[i++];
          v += (b & 0x7f) * Math.pow(2, s);
          s += 7;
          k++;
          if (!(b & 0x80)) break;
        }
        return v;
      }
      while (i < bytes.length) {
        var tag = varint();
        if (tag === 0) break;
        var f = tag >>> 3, wt = tag & 7;
        if (wt === 2) {
          var len = varint();
          var p = parseEpgEntry(bytes, i, i + len);
          if (p) programs.push(p);
          i += len;
        } else if (wt === 0) {
          varint(); // 值忽略 (顶层 f1=200)
        } else {
          i += varint();
        }
        if (programs.length > 200) break;
      }
    } catch (e) {}
    return programs;
  }

  function parseEpgEntry(bytes, a, b) {
    var i = a, p = {};
    function varint() {
      var v = 0, s = 0, k = 0;
      while (i < b && k < 5) {
        var x = bytes[i++];
        v += (x & 0x7f) * Math.pow(2, s);
        s += 7;
        k++;
        if (!(x & 0x80)) break;
      }
      return v;
    }
    try {
      while (i < b) {
        var tag = varint();
        if (tag === 0) break;
        var f = tag >>> 3, wt = tag & 7;
        if (wt === 2) {
          var len = varint();
          if (i + len > b) break;
          if (f === 1) p.id = utf8Bytes(bytes, i, len);
          else if (f === 2) p.name = utf8Bytes(bytes, i, len);
          else if (f === 5) p.start = utf8Bytes(bytes, i, len);
          else if (f === 6) p.end = utf8Bytes(bytes, i, len);
          else if (f === 9 || f === 10) p.extra = utf8Bytes(bytes, i, len);
          i += len;
        } else if (wt === 0) {
          var v = varint();
          if (f === 3) p.s0 = v;
          else if (f === 4) p.e0 = v;
          else if (f === 7) p.dur = v;
        } else {
          i += varint();
        }
      }
    } catch (e) {}
    return p.name ? p : null;
  }

  function ymdStr(dt) {
    return dt.getFullYear() +
      String(dt.getMonth() + 1).padStart(2, "0") +
      String(dt.getDate()).padStart(2, "0");
  }
  function epgFetch(pid, ymd, cb) {
    // 合成 pid(x...) 官网无此台, 等 onPlayUrl 自愈成真实 pid 后再取
    if (!/^\d+$/.test(String(pid))) return;
    ymd = ymd || ymdStr(new Date());
    var key = pid + "|" + ymd;
    if ((lptv.epg.cache || {})[key]) { if (cb) cb(true); return; }
    lptv.epg._fetching = lptv.epg._fetching || {};
    if (lptv.epg._fetching[key]) return;
    lptv.epg._fetching[key] = 1;
    var x = new XMLHttpRequest();
    x.open("GET", "https://capi.yangshipin.cn/api/yspepg/program/" + pid + "/" + ymd, true);
    x.responseType = "arraybuffer";
    x.onload = function () {
      var has = false;
      try {
        if (x.status >= 200 && x.status < 300) {
          var progs = parseEpg(x.response);
          if (progs.length) { epgStore(pid, progs, ymd); has = true; }
          // 官方 2xx 但该日无节目: 也缓存空数组, 让 renderRightList 显示"当日暂无节目单"
          // 而非 cache 恒 undefined → 每次渲染都重拉 → "节目单加载中"死循环。
          else { epgStore(pid, [], ymd); }
        }
      } catch (e) {}
      lptv.epg.avail = lptv.epg.avail || {};
      lptv.epg.avail[key] = has;  // 官方无数据/404 -> false
      delete lptv.epg._fetching[key];
      if (cb) cb(has);
    };
    x.onerror = function () {
      delete lptv.epg._fetching[key];
      if (cb) cb(false);
    };
    x.send();
  }

  /* 探明官方可用日期: 从今天向两侧逐日探到首个无数据即停, 只展示官方真正有数据的日期 */

  function epgStore(pid, programs, ymd) {
    try { programs.sort(function (a, b) { return (a.s0 || 0) - (b.s0 || 0); }); } catch (e) {}
    // 回填缺失的 e0: 官方数据部分条目无结束时间, 用下一条的 s0 补上,
    // 否则旧节目会被误判为"正在直播"并错误定位滚动 (EPG 回今天显示凌晨节目的根因)
    for (var k = 0; k < programs.length; k++) {
      if (!programs[k].e0 && programs[k + 1] && programs[k + 1].s0) {
        programs[k].e0 = programs[k + 1].s0;
      }
    }
    ymd = ymd || ymdStr(new Date());
    var key = pid + "|" + ymd;
    // 防污染: 数据 s0 明显不属于该 ymd (>半天偏差) 时, 以 s0 推断真实日期重建键,
    // 避免调用方传错 ymd 把未来节目写进"今天" (历史 bug 的双保险)。
    // 但不能只看首条+12h: 官方对"今天"可能只返回从当前时刻起的剩余节目, 首条
    // 在下午/晚上, +12h 会跨到明天 → 被误改键到明天, 今天的键永远 undefined,
    // renderRightList 就会反复"节目单加载中…"。只要有任何一条节目的 s0 落在
    // 请求的 ymd 内, 就以请求日期为准。
    if (programs.length && programs[0].s0) {
      var mid = programs[0].s0 + 12 * 3600;  // 首条开播+12h 约等于节目单所属日的中点
      var dReal = new Date(mid * 1000);
      var realYmd = ymdStr(dReal);
      if (realYmd !== ymd) {
        var anyOnYmd = false;
        for (var kk = 0; kk < programs.length; kk++) {
          if (programs[kk].s0 && ymdStr(new Date(programs[kk].s0 * 1000)) === ymd) {
            anyOnYmd = true; break;
          }
        }
        if (!anyOnYmd) {
          ymd = realYmd;
          key = pid + "|" + ymd;
        }
      }
    }
    lptv.epg.cache[key] = programs;
    if (ymd === ymdStr(new Date())) {
      lptv.epg.cache[pid] = programs;  // 兼容旧键 (nowProg 等读当天)
      lptv.epg.last = { pid: pid, n: programs.length, t: Date.now() };
      if (lptv.currentPid === pid) updateNowProg();
    }
  }

  function epgYmdOf(off) {
    var d = new Date();
    d.setDate(d.getDate() + (off || 0));
    return ymdStr(d);
  }

  function epgSetDay(off) {
    lptv.epg._day = Math.max(-EPG_DAY_PAST, Math.min(EPG_DAY_FUTURE, off || 0));
    lptv.epg._dayMap = lptv.epg._dayMap || {};
    lptv.epg._dayMap[epgYmdOf(lptv.epg._day)] = lptv.epg._day;
  }





  var idleTimer = null;

  function wake() {
    if (lptv.devHidden) return;
    lptv.ui.root.classList.remove("idle");
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function () {
      lptv.ui.root.classList.add("idle");
    }, cfg.autoHide);
  }

  /* 光标空闲隐藏：仅智慧屏(TV) 1.5s 不操作后隐藏白色圆圈指针，移动/按下恢复。
     CDE/桌面保持"鼠标模式"——系统鼠标指针常显，不随空闲消失（桌面窗口里光标
     突然消失不符合鼠标操作习惯）。xpra 会把远程 X 光标同步给客户端。 */
  var _cursorIdleT = null;
  function wakeCursor() {
    try { document.documentElement.classList.remove("lptv-cursor-hidden"); } catch (e) {}
    clearTimeout(_cursorIdleT);
    if (!isTv()) return;   // CDE/桌面: 鼠标模式，光标常显
    _cursorIdleT = setTimeout(function () {
      try { document.documentElement.classList.add("lptv-cursor-hidden"); } catch (e) {}
      // 网页播放器: 顶层隐藏还要同步到 iframe 文档 (iframe 光标独立)。
      if (window.__lptvBridge) tvCursorFrameIdle(true);
    }, 1500);
    if (window.__lptvBridge) tvCursorFrameIdle(false);
  }



  /* 全屏切换 (双击画面 / F11 / 控制栏全屏按钮共用), 并把按钮图标同步为当前状态 */
  var _isFull = false;   // 全屏状态跟踪 (web 全屏 / bridge fullscreen_toggle)
  function fullToggle() {
    var a = window.lptv ? window.lptv : null;
    if (a && a.fullscreen_toggle) {
      a.fullscreen_toggle().then(function (r) {
        if (!r || !r.ok) return;
        setFullIcon(r.fullscreen);
      });
    } else if (document.documentElement.requestFullscreen) {
      var df = document.documentElement.requestFullscreen();
      if (df && df.catch) df.catch(function () {});
    }
  }
  /* 点击频道默认全屏: 仅在非全屏时进入 (fullToggle 会切换, 已全屏会误退出) */
  function maybeAutoFullscreen() {
    if (_isFull) return;
    fullToggle();
  }
  function setFullIcon(full) {
    full = !!full;
    _isFull = full;
    var b = document.getElementById("lptv-b-full");
    if (b) {
      b.classList.toggle("on", full);
      setTip(b, full ? "退出全屏 (F11/双击)" : "全屏 (F11/双击)");
    }
    var t = document.getElementById("lptv-tb-fs");
    if (t) t.classList.toggle("on", full);
  }
  /* 从主进程同步真实全屏态：启动时主进程可能已进入全屏（智慧屏默认整屏），
     图标若停在"未全屏"会让首次点击/点频道误退出；CDE 窗口模式则为未全屏。 */
  function syncFullState() {
    try {
      if (!window.lptv || !window.lptv.is_fullscreen) return;
      window.lptv.is_fullscreen().then(function (r) {
        if (r && r.ok) setFullIcon(!!r.fullscreen);
      }).catch(function () {});
    } catch (e) {}
  }
  /* 小浮窗切换 (小尺寸并自动置顶); 与置顶按钮状态互通 */

  function togglePlay() {
    var v = lptv.video;
    if (!v) return;
    if (v.paused) { var p = v.play(); if (p && p.catch) p.catch(function(){}); }
    else { v.pause(); lptv._autoplayPending = false; }
    syncPlayBtn();
  }
  var _lastPlayIco = null;
  function syncPlayBtn() {
    var b = document.getElementById("lptv-b-play-ico");
    var fc = document.getElementById("lptv-fc-play-ico");
    var ico = lptv.video && lptv.video.paused
      ? '<path d="M8 5l12 7-12 7z"/>'
      : '<path d="M7 5h4v14H7zM13 5h4v14h-4z"/>';
    // 播放图标只在状态实际切换时更新。此前每 2s 无条件重写 innerHTML, 即使
    // paused 未变也会销毁重建 SVG → 强制重排/重绘 → xpra 捕获到差异重新编码
    // → 播放时每 2s 周期性卡顿 (用户反馈"总觉得2s卡顿下")。
    if (ico === _lastPlayIco) return;
    _lastPlayIco = ico;
    if (b && lptv.video) b.innerHTML = ico;
    if (fc && lptv.video) fc.innerHTML = ico;
  }

  /* 右侧竖向音量组件 (静音图标 + 竖向刻度条): 平时隐藏, 点击音量按钮/调节时浮出。 */
  function updateVolHint(flash) {
    var vh = document.getElementById("lv-vol-hint");
    if (!vh) return;
    var vol = cfg.muted ? 0 : (cfg.volume != null ? cfg.volume : 1);
    var ico = document.getElementById("lv-vol-ico");
    if (ico) ico.innerHTML = cfg.muted ? RI.volMuted : RI.vol;
    var pct = Math.round(vol * 100);
    var fill = document.getElementById("lv-vol-fill");
    if (fill) fill.style.width = pct + "%";
    var val = document.getElementById("lv-vol-val");
    if (val) val.textContent = pct;
    if (flash) showVolHint();
  }
  /* 浮出音量 HUD (静音图标 + 可拖动进度条), 1.2s 后自动隐藏; 拖动期间保持显示 */
  function showVolHint() {
    var vh = document.getElementById("lv-vol-hint");
    if (!vh) return;
    vh.style.display = "flex";
    clearTimeout(vh._hideT);
    var doHide = function () {
      if (vh._dragging) { vh._hideT = setTimeout(doHide, 400); return; }
      vh.style.display = "none";
    };
    vh._hideT = setTimeout(doHide, 1200);
  }
  /* 横向刻度条: 左右拖动/点击调节 (左=0, 右=1); 悬停/拖动期间保持显示。 */
  function bindVolHintDrag() {
    var vh = document.getElementById("lv-vol-hint");
    var track = vh ? vh.querySelector(".lv-vol-track") : null;
    if (!vh || !track || track._bound) return;
    track._bound = true;
    function setFromEvent(e) {
      var r = track.getBoundingClientRect();
      if (r.width <= 0) return;
      var ratio = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
      setVolume(ratio);
    }
    track.addEventListener("pointerdown", function (e) {
      e.preventDefault(); e.stopPropagation();
      vh._dragging = true;
      if (track.setPointerCapture) { try { track.setPointerCapture(e.pointerId); } catch (_) {} }
      setFromEvent(e);
      showVolHint();
    });
    track.addEventListener("pointermove", function (e) {
      if (!vh._dragging) return;
      e.preventDefault(); e.stopPropagation();
      setFromEvent(e);
    });
    function endDrag(e) {
      if (!vh._dragging) return;
      vh._dragging = false;
      if (e && e.stopPropagation) e.stopPropagation();
      showVolHint();
    }
    track.addEventListener("pointerup", endDrag);
    track.addEventListener("pointercancel", endDrag);
    // 悬停组件时暂停自动隐藏, 离开后再按 1.2s 收起; 否则从按钮移到右侧滑块途中会消失。
    vh.addEventListener("mouseenter", function () { clearTimeout(vh._hideT); });
    vh.addEventListener("mouseleave", function () { if (!vh._dragging) showVolHint(); });
    // 静音图标可点击切换静音
    var ico = vh.querySelector("#lv-vol-ico");
    if (ico) {
      ico.style.cursor = "pointer";
      ico.addEventListener("click", function (e) { e.stopPropagation(); toggleMute(); });
    }
  }

  function setVolume(v) {
    // 移动端音量走手机系统媒体音量：控制条无音量按钮，键盘/滚轮音量事件也拦掉
    // （见 keydown/wheel），这里兜底直接忽略，不写 cfg.volume/element 音量，避免
    // 破坏"系统音量接管、元素恒 1.0/不静音"的约定。
    if (IS_MOBILE) return;
    v = clamp(v, 0, 1);
    cfg.volume = v; cfg.muted = false;
    if (lptv.video) { lptv.video.volume = v; lptv.video.muted = false; }
    syncMuteBtn(); saveCfg();
    updateVolHint(true);
  }


  function toggleMute() {
    if (IS_MOBILE) return;
    cfg.muted = !cfg.muted;
    if (lptv.video) lptv.video.muted = cfg.muted;
    if (!cfg.muted && cfg.volume === 0) setVolume(0.6);
    syncMuteBtn(); saveCfg();
    updateVolHint(true);
  }
  function syncMuteBtn() {
    var b = document.getElementById("lv-b-vol");
    if (b) {
      b.classList.toggle("muted", !!cfg.muted);
      setTip(b, cfg.muted ? "取消静音 (M)" : "静音 (M)");
      var ico = document.getElementById("lv-b-vol-ico");
      if (ico) ico.innerHTML = cfg.muted ? RI.volMuted : RI.vol;
    }
  }

  function showDigitOsd(v) {
    var b = document.getElementById("lptv-digit-osd");
    var t = document.getElementById("lptv-digit-val");
    if (b) { if (t) t.textContent = v; b.classList.add("on"); }
  }
  function hideDigitOsd() {
    var b = document.getElementById("lptv-digit-osd");
    if (b) b.classList.remove("on");
  }
  function handleDigit(d) {
    lptv.digits += d;
    showDigitOsd(lptv.digits);
    clearTimeout(lptv._digitT);
    if (lptv.digits.length >= 3) commitDigits();
    else lptv._digitT = setTimeout(commitDigits, 900);
  }
  function commitDigits() {
    var n = parseInt(lptv.digits, 10);
    lptv.digits = "";
    hideDigitOsd();
    if (n >= 1 && n <= lptv.channels.length) switchChannel(lptv.channels[n - 1].pid);
  }

  function devToggle() {
    lptv.devHidden = !lptv.devHidden;
    lptv.ui.root.classList.toggle("dev-hidden", lptv.devHidden);
  }

  /* 移动端列表拖动滚动: xpra 触控经鼠标事件转发，单指拖动不会触发浏览器
     原生滚动。按住拖动改 scrollTop；拖动超过阈值时抑制随后的频道点击。 */
  function bindMobileDragScroll(list) {
    if (!list || list._mobileDrag) return;
    list._mobileDrag = true;
    var dragging = false, moved = false, startY = 0, startTop = 0;
    list.addEventListener("mousedown", function (e) {
      if (e.button !== 0) return;
      dragging = true;
      moved = false;
      startY = e.clientY;
      startTop = list.scrollTop;
    });
    function onMove(e) {
      if (!dragging) return;
      var dy = e.clientY - startY;
      if (Math.abs(dy) > 8) moved = true;
      if (moved) {
        list.scrollTop = startTop - dy;
        if (e.preventDefault) e.preventDefault();
      }
    }
    function onUp(e) {
      if (!dragging) return;
      dragging = false;
      if (moved && e && e.preventDefault) e.preventDefault();
    }
    document.addEventListener("mousemove", onMove, true);
    document.addEventListener("mouseup", onUp, true);
    list.addEventListener("click", function (e) {
      if (moved) {
        e.stopPropagation();
        e.preventDefault();
        moved = false;
      }
    }, true);
  }

  /* ---- 窗口拖动 (容器/xpra 无 WM): 应用侧实时跟随 + 松开释放 ----
   * 此前用 begin_window_drag → send_moveresize.py 发 _NET_WM_MOVERESIZE, 由 xpra
   * 客户端自行 begin_move_drag; 但 xpra HTML5 客户端 move_drag 不跟手 (窗口不随
   * 鼠标实时移动) 且松开不释放, 还有漂移/缩放 bug。改为应用自己跟踪:
   *   按下: 记录起点坐标 (screenX 优先, 与 setBounds 同尺度) 并查询窗口当前 bounds
   *         (win_pos), 进入拖动态 (win_pos 返回前不移动, 防跳到原点)。
   *   移动: 每帧 move_win(winX+dx, winY+dy) → 主进程 setBounds, 窗口 1:1 跟随。
   *   松开/失焦: 退出拖动态并移除监听 (释放)。
   * 监听在 document 捕获阶段, 拖出窗口边界也继续; blur 兜底保证必释放。 */
  var _wdrag = null;
  function _wMouse(e) {
    var mx = (typeof e.screenX === "number" && isFinite(e.screenX)) ? e.screenX : e.clientX;
    var my = (typeof e.screenY === "number" && isFinite(e.screenY)) ? e.screenY : e.clientY;
    return { mx: mx, my: my };
  }
  function _wdragMove(e) {
    if (!_wdrag || !_wdrag.wxSet) return;
    var api = window.lptv;
    if (!api || !api.move_win) return;
    var p = _wMouse(e);
    try { api.move_win(_wdrag.wx + (p.mx - _wdrag.sx), _wdrag.wy + (p.my - _wdrag.sy)); } catch (err) {}
  }
  function _wdragEnd() {
    if (!_wdrag) return;
    _wdrag = null;
    document.removeEventListener("mousemove", _wdragMove, true);
    document.removeEventListener("mouseup", _wdragEnd, true);
    window.removeEventListener("blur", _wdragEnd);
    var api = window.lptv;
    try { if (api && api.drag_trace) api.drag_trace({ ev: "end" }); } catch (err) {}
  }
  function _wdragBegin(e) {
    if (_wdrag) return;
    var api = window.lptv;
    if (!api || !api.move_win || !api.win_pos) return;
    var p = _wMouse(e);
    _wdrag = { sx: p.mx, sy: p.my, wx: 0, wy: 0, wxSet: false };
    document.addEventListener("mousemove", _wdragMove, true);
    document.addEventListener("mouseup", _wdragEnd, true);
    window.addEventListener("blur", _wdragEnd);
    api.win_pos().then(function (pos) {
      if (!_wdrag || !pos || !pos.ok) return;
      _wdrag.wx = pos.x; _wdrag.wy = pos.y; _wdrag.wxSet = true;
      try { api.drag_trace({ ev: "begin", sx: _wdrag.sx, sy: _wdrag.sy, wx: pos.x, wy: pos.y }); } catch (err) {}
    }).catch(function () { if (_wdrag) _wdragEnd(); });
  }

  function bindEvents() {
    var root = lptv.ui.root;
    if (IS_MOBILE) {
      bindMobileDragScroll(root.querySelector("#lv-left-list"));
      bindMobileDragScroll(root.querySelector("#lv-right-list"));
    }

    /* 顶栏/顶部组件拖动窗口 (容器/xpra 无 WM): 本地桌面走原生 -webkit-app-region:drag,
       这里只给非原生环境兜底。事件委托到 root, 首页重渲染后依然有效。
       与原生 drag 区一致: 拖动手柄 = 各视图顶部组件 (首页标题栏+顶栏/播放顶部渐变区/
       面板头部), 内容与交互元素不触发拖动, 可点击可滚动。 */
    root.addEventListener("mousedown", function (e) {
      if (e.button !== 0) return;
      var t = e.target;
      if (!t || !t.closest) return;
      if (!t.closest(".lv-home-titlebar,.lv-home-top,.lv-play-mask-top,.lv-left-head,.lv-right-head," +
        ".lv-sw-below,.lv-drag-strip")) return;
      if (t.closest("button,input,a")) return;
      if (root.classList.contains("lptv-native-drag")) return;
      e.preventDefault();
      _wdragBegin(e);
    });

    /* ---- CDE/桌面: 悬停播放界面显示控制栏 (设计稿状态3) ----
     * 播放视图内已绑 mousemove/mouseleave (renderPlaying), 这里做 root 级兜底,
     * 确保任何悬停都唤醒并保持控制栏 (智慧屏用遥控键呼出, 见 keydown)。 */
    root.addEventListener("mousemove", function (e) {
      wake();
      wakeCursor();
      if (uiState === "playing") showControls(true);
      _panelAutoHidePoke();   // 面板打开时, 鼠标移动续期自动隐藏计时
    });
    /* 面板打开期间点击/按键也续期自动隐藏计时 (捕获阶段, 先于内部 handler) */
    root.addEventListener("click", _panelAutoHidePoke, true);
    document.addEventListener("keydown", _panelAutoHidePoke, true);
    /* 官方视频层/页面也在光标隐藏范围内: 在 document 捕获阶段兜底恢复光标。 */
    document.addEventListener("mousemove", wakeCursor, true);
    document.addEventListener("mousedown", wakeCursor, true);
    document.addEventListener("touchstart", wakeCursor, true);
    wakeCursor();
    /* 音量组件浮出后, 鼠标在移动途中不断续期, 避免从音量按钮移到右侧滑块途中消失。 */
    document.addEventListener("mousemove", function () {
      var vh = document.getElementById("lv-vol-hint");
      if (vh && vh.style.display === "flex") showVolHint();
    }, true);

    /* ---- 双击画面 全屏/窗口 切换 (单击不触发暂停, 空格键播放/暂停) ----
     * 全屏保留能力、无可见按钮 (设计稿); 点按钮/面板/首页卡片不触发全屏。 */
    var lastTap = 0;
    root.addEventListener("click", function (e) {
      var t = e.target;
      if (t && t.closest && t.closest("button,#lptv-view-home,#lptv-view-left,#lptv-view-right,#lptv-view-switching,#lptv-settings,.lv-drag-strip")) return;
      // 移动端：点播放画面（含官方视频层/空白区）呼出控制条；双击全屏逻辑继续。
      if (IS_MOBILE && uiState === "playing") showControls(true);
      var now = Date.now();
      if (now - lastTap < 350) {
        lastTap = 0;
        var a = window.lptv ? window.lptv : null;
        if (a && a.fullscreen_toggle) fullToggle();
        else if (document.documentElement.requestFullscreen) {
          var df = document.documentElement.requestFullscreen();
          if (df && df.catch) df.catch(function () {});
        }
      } else {
        lastTap = now;
      }
    });

    /* ---- 滚轮音量 (面板/节目单内部交给原生滚动) ---- */
    root.addEventListener("wheel", function (e) {
      // 仅播放态劫持滚轮为音量; 首页/面板列表交给原生滚动
      if (uiState !== "playing") return;
      var t = e.target;
      if (t && t.closest && t.closest("#lptv-view-left,#lptv-view-right")) return;
      e.preventDefault();
      setVolume((lptv.video ? lptv.video.volume : cfg.volume) + (e.deltaY < 0 ? 0.05 : -0.05));
    }, { passive: false });


    function isTyping() {
      var ae = document.activeElement;
      return !!ae && /INPUT|TEXTAREA|SELECT/.test(ae.tagName || "");
    }
    /* 遥控器/媒体键 (cde/xpra 转发; Android KEYCODE_* 由显示端客户端转成键盘事件)。
       电视遥控常发的不是 Arrow/Enter/Escape, 而是 MediaPlayPause / AudioVolumeUp /
       ChannelUp / Backspace(返回) 等 X11 keysym。e.key 与 e.code 双通道匹配, 兜住
       XF86Audio* 落到 code、部分客户端给 key 的差异。 */
    function rcIn(k, c, names) {
      for (var i = 0; i < names.length; i++) if (k === names[i] || c === names[i]) return true;
      return false;
    }
    // web 全屏态同步 (bridge 模型经 setFullIcon 回写; 原生 requestFullscreen 走此事件)
    document.addEventListener("fullscreenchange", function () {
      try { setFullIcon(!!document.fullscreenElement); } catch (e) {}
    });
    function isVisibleTypingTarget(t) {
      if (!t || !/INPUT|TEXTAREA|SELECT/.test(t.tagName || "")) return false;
      var type = String(t.type || "").toLowerCase();
      if (type === "checkbox" || type === "radio" || type === "button" ||
          type === "range" || type === "file" || type === "submit") return false;
      try {
        var cs = getComputedStyle(t);
        if (cs.display === "none" || cs.visibility === "hidden") return false;
        if (t.offsetWidth === 0 && t.offsetHeight === 0) return false;
      } catch (e) {}
      return true;
    }
    /* 遥控器/键盘可能给 e.key 为空/非标准值(xpra keysym、旧 keyCode), 数字键用
       e.key/e.code/keyCode 三路兜底, 避免"按了数字没反应"。 */
    function digitOfKey(e, k, c) {
      if (/^[0-9]$/.test(k)) return k;
      var m = /^(?:Digit|Numpad)([0-9])$/.exec(c || "");
      if (m) return m[1];
      var kc = e.keyCode || e.which || 0;
      if (kc >= 48 && kc <= 57) return String(kc - 48);
      if (kc >= 96 && kc <= 105) return String(kc - 96);
      return "";
    }
    function keyHit(e, k, c, names, codes) {
      if (rcIn(k, c, names)) return true;
      var kc = e.keyCode || e.which || 0;
      for (var i = 0; i < (codes || []).length; i++) if (kc === codes[i]) return true;
      return false;
    }
    // 长按 OK 收藏: 松开时短按才播放 (长按已触发收藏)
    window.addEventListener("keyup", function (e) {
      var k = e.key || "", c = e.code || "";
      if (k === "Enter" || k === " " || rcIn(k, c, ["Select", "Accept", "OK"])) {
        if (uiState === "home") {
          try { e.preventDefault(); e.stopPropagation(); } catch (e2) {}
          homePressEnd();
        }
      }
    });
    window.addEventListener("keydown", function (e) {
      // 键盘操作同样算"用户活动": 鼠标空闲隐藏光标后, 按数字键/方向键/OK 等
      // 必须把光标唤醒, 否则用户看不到指针落点(遥控/键盘操作时尤其明显)。
      wakeCursor();
      if (e.ctrlKey && (e.key === "d" || e.key === "D")) { e.preventDefault(); devToggle(); return; }
      // 设置弹窗打开时接管键盘: Esc 关闭, 其余按键不穿透到后台 (不改台/音量/全屏等)
      var _sv = lptv.ui && lptv.ui.settings;
      if (_sv && _sv.classList.contains("open")) {
        navEnsureSettings();
        e.preventDefault(); e.stopPropagation();
        navKey(e);
        return;
      }
      if (lptv.devHidden) return;
      // 面板正在滑出: 关闭动画期间吞掉按键 (尤其 OK/返回), 避免切台/重开打断滑出
      // 动画导致"回弹"。动画结束(_closing=false)后按键恢复正常。
      if (uiState === "leftPanel" || uiState === "rightPanel") {
        var _cv = uiState === "leftPanel" ? (lptv.ui && lptv.ui.left) : (lptv.ui && lptv.ui.right);
        if (_cv && _cv._closing) { e.preventDefault(); e.stopPropagation(); return; }
      }
      // 只有可见的文字输入框才吞键: 官方页可能把焦点留在隐藏 input/checkbox 上,
      // 之前用 tagName 一刀切会让方向键/数字键全部失效(智慧屏"按键没反应"候选根因)。
      if (isVisibleTypingTarget(e.target)) return;
      if (navEnsurePanel() && navKey(e)) { e.preventDefault(); e.stopPropagation(); return; }
      var k = e.key || "";
      var c = e.code || "";
      var d = digitOfKey(e, k, c);
      // 全部消费掉: 阻止官方 SPA 收到 空格/方向键/数字 等触发其内部行为
      if (d) { e.preventDefault(); e.stopPropagation(); handleDigit(d); }
      else if (keyHit(e, k, c, ["ArrowUp", "Up", "KP_Up"], [38])) { e.preventDefault(); e.stopPropagation(); if (uiState === "home") moveHomeFocus("up"); else chanKey(-1); }
      else if (keyHit(e, k, c, ["ArrowDown", "Down", "KP_Down"], [40])) { e.preventDefault(); e.stopPropagation(); if (uiState === "home") moveHomeFocus("down"); else chanKey(1); }
      else if (keyHit(e, k, c, ["PageUp"], [33])) { e.preventDefault(); e.stopPropagation(); if (uiState === "home") moveHomeFocus("up"); else chanKey(-1); }
      else if (keyHit(e, k, c, ["PageDown"], [34])) { e.preventDefault(); e.stopPropagation(); if (uiState === "home") moveHomeFocus("down"); else chanKey(1); }
      else if (keyHit(e, k, c, ["ArrowLeft", "Left", "KP_Left"], [37])) { e.preventDefault(); e.stopPropagation(); if (uiState === "home") moveHomeFocus("left"); else setVolume((lptv.video ? lptv.video.volume : cfg.volume) - 0.05); }
      else if (keyHit(e, k, c, ["ArrowRight", "Right", "KP_Right"], [39])) { e.preventDefault(); e.stopPropagation(); if (uiState === "home") moveHomeFocus("right"); else setVolume((lptv.video ? lptv.video.volume : cfg.volume) + 0.05); }
      else if (k === "Enter") { if (uiState === "home") { e.preventDefault(); e.stopPropagation(); if (!e.repeat) homePressStart(); } }
      else if (rcIn(k, c, ["Select","Accept","OK"])) { if (uiState === "home") { e.preventDefault(); e.stopPropagation(); if (!e.repeat) homePressStart(); } }
      else if (k === " ") { e.preventDefault(); e.stopPropagation(); if (uiState === "home") homePressStart(); else togglePlay(); }
      // 遥控器/媒体键: 播放/暂停、换台、音量、静音、返回
      else if (rcIn(k, c, ["MediaPlayPause","MediaPlay","MediaPause","Play","Pause","AudioPlay","AudioPause","MediaStop"])) { e.preventDefault(); e.stopPropagation(); togglePlay(); }
      else if (rcIn(k, c, ["MediaTrackNext","AudioNext","ChannelUp","MediaChannelUp"])) { e.preventDefault(); e.stopPropagation(); if (uiState === "home") moveHomeFocus("down"); else chanKey(1); }
      else if (rcIn(k, c, ["MediaTrackPrevious","AudioPrev","ChannelDown","MediaChannelDown"])) { e.preventDefault(); e.stopPropagation(); if (uiState === "home") moveHomeFocus("up"); else chanKey(-1); }
      else if (rcIn(k, c, ["VolumeUp","AudioVolumeUp"])) { e.preventDefault(); e.stopPropagation(); setVolume((lptv.video ? lptv.video.volume : cfg.volume) + 0.05); }
      else if (rcIn(k, c, ["VolumeDown","AudioVolumeDown"])) { e.preventDefault(); e.stopPropagation(); setVolume((lptv.video ? lptv.video.volume : cfg.volume) - 0.05); }
      else if (rcIn(k, c, ["AudioVolumeMute","VolumeMute","Mute","AudioMute"])) { e.preventDefault(); e.stopPropagation(); toggleMute(); }
      else if (rcIn(k, c, ["Backspace","GoBack","BrowserBack"])) { e.preventDefault(); e.stopPropagation(); closeOverlay(); }
      else if (k === "m" || k === "M") { if (!e.ctrlKey && !e.altKey) { e.stopPropagation(); toggleMute(); } }
      else if (k === "c" || k === "C") { if (!e.ctrlKey && !e.altKey) { e.stopPropagation(); toggleLeftPanel(); } }
      else if (k === "e" || k === "E") { if (!e.ctrlKey && !e.altKey) { e.stopPropagation(); toggleRightPanel(); } }
      else if (k === "F11") { e.preventDefault(); if (isTyping()) return; fullToggle(); }
      else if (k === "Escape") { closeOverlay(); }
      // 遥控/键盘: 播放态任意键呼出控制栏 + 自动隐藏 (不再只限智慧屏;
      // CDE 桌面用键盘操作时同样需要控制栏/光标被唤醒)。
      if (uiState === "playing") showControls(true);
      wake();
    }, true);

    // 当前节目名随节目边界自动刷新
    setInterval(function () { updateNowProg(); }, 30000);
    setInterval(function () { updatePlayingInfo(); }, 30000);  // 频道名/台标兜底刷新
    setInterval(function () { syncPlayBtn(); }, 2000);

    /* 设置弹窗: 遮罩点击关闭 (齿轮按钮在 renderHome 里绑定, 因每帧重建);
       无标签切换, 三节同时可见, 无需处理标签点击。 */
    var sRoot = lptv.ui && lptv.ui.settings;
    if (sRoot) {
      sRoot.addEventListener("click", function (e) {
        // 点击遮罩 (非卡片区) 关闭 — 关闭按钮已移除, 关闭仅靠遮罩/Esc
        if (e.target === sRoot) { closeSettings(); }
      });
      // 播放设置勾选框: 持久化到 cfg + Python 侧状态
      sRoot.addEventListener("change", function (e) {
        var t = e.target;
        if (!t || !t.id) return;
        if (t.id === "lptv-s-autoplay") {
          cfg.autoPlayOnLaunch = !!t.checked; saveCfg();
          pyStatePush({ autoPlayOnLaunch: cfg.autoPlayOnLaunch });
        } else if (t.id === "lptv-s-clickfs") {
          cfg.clickFullscreen = !!t.checked; saveCfg();
          pyStatePush({ clickFullscreen: cfg.clickFullscreen });
        }
      });
    }
  }


  /* ================= 对外 API (多端壳层) ================= */

  lptv.setChannels = function (channels, opts) {
    lptv.channels = channels.map(function (c) {
      // 保留已由摘要收割校正过的 official (官网按钮文字), 没有才从名称推导
      var official = c.official || c.name.split(" ")[0].replace("CCTV-", "CCTV");
      return Object.assign({}, c, { official: official });
    }).filter(function (c) {
      // VIP/限免/付费台不显示
      return c.category !== "付费" && !isPayChannel(c.official || "") && !isPayChannel(c.name || "");
    });
    if (!opts || !opts.quiet) { renderHome(); setChLabel(); }
    // 台标按需加载: renderHome 只为实际渲染出来的卡片请求台标(默认每组 12 张),
    // 不再启动时一次性 IPC 拉全部 59 张。展开全部/打开频道面板时再补剩余台标,
    // 避免智慧屏弱 CPU 上 59 次 IPC + base64 转换拖慢首页首帧。
  };

  /* 分组顺序 (设计稿: 央视/卫视, 实际含 CGTN/地方/其他) */
  var groupOrder = ["央视", "CGTN", "卫视", "地方", "其他"];

  /* 频道归属分组: 优先用 category 字段, 缺省按名称映射 */
  function groupOf(ch) {
    var c = ch.category;
    if (c && groupOrder.indexOf(c) >= 0) return c;
    var t = ch.name || ch.official || "";
    return inferCategory(t);
  }

  /* 频道按组聚合: 仅保留 央视/卫视; CGTN 融入央视 (排在 CCTV 之后); 丢弃地方/其他 */
  function channelGroups() {
    var byGroup = {};
    (lptv.channels || []).forEach(function (ch) {
      var key = groupOf(ch);
      (byGroup[key] = byGroup[key] || []).push(ch);
    });
    // 央视组 = CCTV(央视) 在前, CGTN 在后, 各自保持原始相对顺序
    var zhongyang = (byGroup["央视"] || []).concat(byGroup["CGTN"] || []);
    var out = [];
    if (zhongyang.length) out.push({ key: "央视", label: "央视", channels: zhongyang });
    if ((byGroup["卫视"] || []).length) out.push({ key: "卫视", label: "卫视", channels: byGroup["卫视"] });
    return out;
  }

  /* 设计稿首页: 频道卡片网格 (状态1) */
  function _homeClock() {
    var d = new Date();
    var h24 = d.getHours();
    var ampm = h24 < 12 ? "AM" : "PM";
    var h12 = h24 % 12; if (h12 === 0) h12 = 12;
    var hh = String(h12).padStart(2, "0");
    var mm = String(d.getMinutes()).padStart(2, "0");
    var wd = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][d.getDay()];
    // 日期 "YYYY年M月D日 周X" (年月日均为变量)
    return '<span class="lv-time-row"><span class="lv-clock-time">' + hh + ':' + mm +
      '</span><span class="lv-clock-ampm">' + ampm + '</span></span>' +
      '<span class="lv-clock-date">' + d.getFullYear() + '年' + (d.getMonth() + 1) + '月' +
      d.getDate() + '日 ' + wd + '</span>';
  }
  /* 品牌 logo 图源: 优先壳层注入的图标 (Electron data URI); 网页版回退
     splash 写入共享 DOM 的 data-icon 或同源相对路径 icon.png。 */
  function _brandIconSrc() {
    try {
      if (window.__LPTV_ICON_SRC) return window.__LPTV_ICON_SRC;
      var holder = document.getElementById("lptv-icon-assets");
      if (holder) {
        var src = holder.getAttribute("data-icon");
        if (src) return src;
      }
    } catch (e) {}
    return "icon.png";
  }
  /* 品牌字标图源: 透明底黑色 LPTV 字标 (web/lptv.png)。深色主题由 CSS
     brightness(0) invert(1) 反白, 浅色主题保持黑色; 图源同 icon 一样经
     preload 转 data URI (注入层在远程页, 相对路径会 404)。 */
  function _brandWordmarkSrc() {
    try {
      if (window.__LPTV_WORDMARK_SRC) return window.__LPTV_WORDMARK_SRC;
    } catch (e) {}
    return "lptv.png";
  }
  /* 主题切换图标: sun=切到浅色, moon=切回深色 */
  function _themeIcon(kind) {
    if (kind === "moon")
      return '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/></svg>';
    return '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>';
  }
  /* 设置弹窗图标 (与旧设置界面同款, 见 a68ccc9^) */
  function _gearIcon() {
    return '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.34 1.87l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.7 1.7 0 00-1.87-.34 1.7 1.7 0 00-1 1.55V21a2 2 0 11-4 0v-.09a1.7 1.7 0 00-1-1.55 1.7 1.7 0 00-1.87.34l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.7 1.7 0 00.34-1.87 1.7 1.7 0 00-1.55-1H3a2 2 0 110-4h.09a1.7 1.7 0 001.55-1 1.7 1.7 0 00-.34-1.87l-.06-.06a2 2 0 112.83-2.83l.06.06a1.7 1.7 0 001.87.34h0a1.7 1.7 0 001-1.55V3a2 2 0 114 0v.09a1.7 1.7 0 001 1.55h0a1.7 1.7 0 001.87-.34l.06-.06a2 2 0 112.83 2.83l-.06.06a1.7 1.7 0 00-.34 1.87v0a1.7 1.7 0 001.55 1H21a2 2 0 110 4h-.09a1.7 1.7 0 00-1.51 1z"/></svg>';
  }
  /* 应用主题令牌: light=true 浅色, false 深色。只切属性/图标/持久化,
     不重建首页 —— 颜色全走令牌, 重建会打断过渡并丢滚动位置。 */
  function applyThemeCore(light) {
    var root = lptv.ui && lptv.ui.root;
    if (!root) return;
    if (light) root.setAttribute("data-theme", "light");
    else root.removeAttribute("data-theme");
    cfg.theme = light ? "light" : "dark";
    saveCfg();
    var btn = document.getElementById("lv-theme-toggle");
    if (btn) btn.innerHTML = light ? _themeIcon("moon") : _themeIcon("sun");
  }
  /* 过渡期帧采样: 连续 3 帧 > 50ms 即永久降级 (cfg.motionLite), 供 CDE/智慧屏自保。 */
  var _mp = { raf: null, last: 0, frames: [], worst: 0, sum: 0, bad: 0 };
  function motionProbeStart() {
    _mp.frames = []; _mp.worst = 0; _mp.sum = 0; _mp.bad = 0; _mp.last = performance.now();
    function tick() {
      var now = performance.now(), dt = now - _mp.last;
      _mp.last = now;
      _mp.frames.push(Math.round(dt));
      if (dt > _mp.worst) _mp.worst = dt;
      _mp.sum += dt;
      if (dt > 50) { _mp.bad++; if (_mp.bad >= 3 && !cfg.motionLite) { cfg.motionLite = true; saveCfg(); } }
      else _mp.bad = 0;
      if (now - _mp.frames.t0 < 1200) _mp.raf = requestAnimationFrame(tick);
    }
    _mp.frames.t0 = _mp.last;
    _mp.raf = requestAnimationFrame(tick);
  }
  function motionProbeStop() {
    if (_mp.raf) cancelAnimationFrame(_mp.raf);
    _mp.raf = null;
    var n = _mp.frames.length || 1;
    window.__lptvPerf = { frames: _mp.frames, worst: Math.round(_mp.worst), avg: Math.round(_mp.sum / n) };
  }
  function degradePerf(reason) {
    var root = lptv.ui && lptv.ui.root;
    if (!root) return;
    if (root.classList.contains("perf") && root.classList.contains("lptv-lite")) return;
    cfg.motionLite = true;   // 仅本次会话降级, 不持久化
    root.classList.add("lptv-lite");
    root.classList.add("perf");
    console.log("[LPTV] perf degrade→lite (" + reason + ")");
  }
  /* 启动性能自适应: 先按 full 档运行(玻璃/动效完整), 采样启动渲染期的真实帧时长;
     只有明显卡顿(软件合成/低帧率)才降级到 lite(perf 关毛玻璃 + motionLite 缩短动效),
     满足"先考虑 full, 不行再切过去"。软件合成(__LPTV_SOFTWARE_GPU)用更短窗口/更低阈值
     更快判定, 但仍先给 full 一个机会。采样只跑启动短窗口, 不常驻, 避免额外开销。 */
  function startupPerfProbe() {
    var root = lptv.ui && lptv.ui.root;
    if (!root) return;
    var soft = (IS_SOFTWARE_GPU === true);
    // 智慧屏/CDE 桌面模式默认 lite（用户要求：这两类模式优先保证流畅度）：
    // 它们都跑在远程投屏链路上（xpra 软编/客户端合成），毛玻璃逐帧重采样会把
    // 主线程打满 → 启动/换台时 UI 与看门狗一起冻结。不再先跑 full 采样窗口。
    var cde = !!(window.__LPTV_ENV && window.__LPTV_ENV.desktop === true);
    var remote = soft || IS_CONTAINER_ENV === true || isTv() || cde;
    if (remote) { degradePerf("remote/software container"); return; }
    var limitMs = soft ? 1400 : 2800;
    var frames = 0, bad = 0, sum = 0, t0 = performance.now(), last = t0;
    function tick() {
      var now = performance.now(), dt = now - last; last = now;
      frames++; sum += dt;
      if (dt > 50) bad++;
      if (now - t0 < limitMs) { requestAnimationFrame(tick); return; }
      var avg = sum / Math.max(1, frames);
      var degrade = (avg > 40) || (bad >= Math.max(6, Math.round(frames * 0.15)));
      if (degrade) degradePerf("slow startup avg=" + Math.round(avg) + "ms bad=" + bad + "/" + frames);
      else console.log("[LPTV] perf keep full avg=" + Math.round(avg) + "ms bad=" + bad + "/" + frames);
    }
    requestAnimationFrame(tick);
  }
  var _themePending = null, _themeFlipT = null, _themeEndT = null;
  /* 立即收尾主题过渡: 应用挂起的目标 (可选), 清定时器与过渡层。 */
  function finishThemeTransition(applyPending) {
    var root = lptv.ui && lptv.ui.root;
    if (!root) return;
    if (_themeFlipT) { clearTimeout(_themeFlipT); _themeFlipT = null; }
    if (_themeEndT) { clearTimeout(_themeEndT); _themeEndT = null; }
    if (applyPending && _themePending !== null) applyThemeCore(_themePending);
    var w = document.getElementById("lptv-theme-wipe");
    if (w && w.parentNode) w.parentNode.removeChild(w);
    var e = document.getElementById("lptv-theme-edge");
    if (e && e.parentNode) e.parentNode.removeChild(e);
    root.classList.remove("lptv-theme-anim");
    _themePending = null;
  }
  /* 主题切换: 卷轴过渡——整屏遮罩淡入, 同时斜向扫描带自右向左掠过, 新界面随之显现
     (整屏是"淡入淡出"而非硬遮罩覆盖, 扫描带是掠过的高光, 读作"界面切换")。
     过渡中再点 → 挂起目标并立即收尾到新目标。lite 档缩短时长; reduced-motion 只做纯淡化。 */
  function themeTransition(light) {
    var root = lptv.ui && lptv.ui.root;
    if (!root) return;
    if (root.classList.contains("lptv-theme-anim")) { _themePending = light; finishThemeTransition(true); return; }
    _themePending = light;
    var reduce = _tabReduce();
    var perf = root.classList.contains("perf") || !!cfg.motionLite;
    var dur = reduce ? 200 : (perf ? 520 : 780);
    root.classList.add("lptv-theme-anim");
    var wipe = document.createElement("div");
    wipe.id = "lptv-theme-wipe";
    wipe.style.background = light ? "#eef1f6" : "#05070e";
    root.appendChild(wipe);
    var edge = null;
    if (!reduce) {
      edge = document.createElement("div");
      edge.id = "lptv-theme-edge";
      root.appendChild(edge);
    }
    void wipe.offsetWidth; // 让起点生效
    motionProbeStart();
    wipe.style.transition = "opacity " + Math.round(dur * 0.55) + "ms linear";
    wipe.style.opacity = "1";
    if (edge) {
      edge.style.opacity = "1";
      edge.style.transition = "transform " + dur + "ms cubic-bezier(.22,.61,.36,1)";
      edge.style.transform = "translateX(-2100px) skewX(-45deg)";
    }
    var flipAt = Math.round(dur * 0.6);
    _themeFlipT = setTimeout(function () {
      _themeFlipT = null;
      applyThemeCore(light);
      wipe.style.transition = "opacity .26s linear";
      wipe.style.opacity = "0";
      if (edge) edge.style.opacity = "0";
    }, flipAt);
    _themeEndT = setTimeout(function () {
      _themeEndT = null;
      motionProbeStop();
      if (wipe.parentNode) wipe.parentNode.removeChild(wipe);
      if (edge && edge.parentNode) edge.parentNode.removeChild(edge);
      root.classList.remove("lptv-theme-anim");
      if (cfg.motionLite) root.classList.add("lptv-lite");
      _themePending = null;
    }, flipAt + 300);
  }
  function toggleTheme() {
    var root = lptv.ui && lptv.ui.root;
    var isLight = !!(root && root.getAttribute("data-theme") === "light");
    // 过渡中按"挂起目标"取反, 而不是按尚未翻转的 DOM 状态
    var cur = _themePending !== null ? _themePending : isLight;
    themeTransition(!cur);
  }
  /* 频道号: 全局序号补零 (01,02...); 副标题: CCTV 取数字后描述, 其他取分组 */
  function chNum(c, gi) { return ('0' + (gi || 1)).slice(-2); }
  function chSub(c) {
    var m = /^CCTV-?[0-9]+\+?\s+(.+)$/i.exec((c && c.name) || '');
    return m ? m[1] : ((c && c.category) || '');
  }

  /* 首页分页翻页图标 (设计稿: 上一组/下一组圆钮) */
  function _pageIcon(dir) {
    return dir < 0
      ? '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>'
      : '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg>';
  }
  /* 首页天际线矢量背景 (设计稿"世界高楼天际线": 深色 #0a1726 建筑剪影;
     计划允许等价简化, 色值必须一致)。浅色变体由主题 CSS 换 fill。 */
  function _skylineSvg() {
    // 分层天际线 (设计稿多色建筑剪影: #1a3c60 远景 / #0a1726 中景 / #234a70 近景)
    var b = [
      [0,640,64,440],[70,760,60,320],[140,540,52,540],[200,120,56,960],[264,470,58,610],[330,720,60,360],
      [396,640,54,440],[460,560,58,520],[520,690,70,390],[598,820,60,260],[664,480,62,600],[734,610,58,470],
      [800,300,60,780],[868,560,56,520],[930,700,66,380],[1004,640,60,440],[1072,430,58,650],
      [1138,760,60,320],[1204,540,62,540],[1274,660,56,420],[1338,480,60,600],[1406,600,58,480],
      [1470,340,62,740],[1540,700,60,380],[1608,560,56,520],[1672,460,60,620],[1740,640,58,440],
      [1806,720,60,360],[1872,620,48,460]
    ];
    var back = [], mid = [], front = [];
    b.forEach(function (r) {
      var y = r[1];
      var cls = y <= 380 ? "sky-back" : (y <= 620 ? "sky-mid" : "sky-front");
      var rect = '<rect class="' + cls + '" x="' + r[0] + '" y="' + y + '" width="' + r[2] + '" height="' + r[3] + '"/>';
      if (cls === "sky-back") back.push(rect);
      else if (cls === "sky-mid") mid.push(rect);
      else front.push(rect);
    });
    // 两根细天线塔 (设计稿里少数超高层)
    back.push('<rect class="sky-back" x="200" y="86" width="6" height="40"/>');
    back.push('<rect class="sky-back" x="800" y="266" width="4" height="40"/>');
    return '<svg class="lv-home-sky" viewBox="0 0 1920 1080" preserveAspectRatio="xMidYMax slice" aria-hidden="true">' +
      back.join("") + mid.join("") + front.join("") + '</svg>';
  }
  function renderHome() {
    var _rht = performance.now();
    var view = lptv.ui && lptv.ui.home;
    if (!view) return;
    var gi = {};  // pid -> 全局序号
    (lptv.channels || []).forEach(function (c, i) { gi[c.pid] = i + 1; });
    // 首页分组 (设计稿标签栏): 央视(含 CGTN)/卫视/收藏(cfg.favs 为空 → 空态)
    var groups = { "央视": [], "卫视": [], "收藏": [] };
    channelGroups().forEach(function (g) { if (groups[g.key]) groups[g.key] = g.channels; });
    groups["收藏"] = (cfg.favs || []).map(function (pid) {
      return (lptv.channels || []).find(function (c) { return String(c.pid) === String(pid); });
    }).filter(Boolean);
    var active = lptv.homeGroup || "央视";
    if (!groups[active]) active = "央视";
    lptv.homeGroup = active;
    // 分页: 每页 10 张卡片 (2 排 × 5)
    var pageSize = HOME_PAGE_SIZE;
    var list = groups[active] || [];
    var pages = Math.max(1, Math.ceil(list.length / pageSize));
    var page = lptv.homePage || 0;
    if (page >= pages) page = pages - 1;
    if (page < 0) page = 0;
    lptv.homePage = page;
    var slice = list.slice(page * pageSize, (page + 1) * pageSize);
    // 首屏焦点直接写进 HTML: 首次插入 DOM 后再 classList.toggle(.focus) 会触发一次
    // 整页样式重算, 在 AppImage/软件合成冷启动下实测可达数秒, 拖慢首页首帧。
    var firstPaint = !lptv._homeFirstPaint;
    var focusPid = lptv.homeFocusPid || lptv.currentPid || "";
    if (firstPaint) {
      var renderedPid = {};
      slice.forEach(function (c) { renderedPid[c.pid] = 1; });
      if (!focusPid || !renderedPid[focusPid]) {
        focusPid = slice[0] ? slice[0].pid : "";
      }
    }
    var html = '<div class="lv-home-bg"></div><div class="lv-home-content">';
    // 标题栏 + 顶栏: 窗口拖动手柄 (小手光标)。用户要求顶栏悬停即出现小手、
    // 按住变握拳; 标签/主题/设置按钮保持可点击 (按钮自带的 pointer + no-drag)。
    html += '<div class="lv-home-titlebar" id="lv-home-titlebar"></div>';
    // 顶栏: 左=品牌 logo, 居中=标签栏(央视/卫视/收藏), 右=主题/设置胶囊。
    // 时间/日期已移到卡片区上方居中 (CCTV3 卡片正上方)。
    html += '<div class="lv-home-top">' +
      '<div class="lv-brand"><div class="lv-brand-icon"><img src="' + _brandIconSrc() + '" alt="LPTV"></div>' +
        '<span class="lv-brand-mark"><img class="lv-brand-img" src="' + _brandWordmarkSrc() + '" alt="LPTV"></span></div>' +
      '<div class="lv-home-tabs" id="lv-home-tabs">' +
        ["央视", "卫视", "收藏"].map(function (g) {
          return '<button class="lv-home-tab' + (g === active ? ' on' : '') +
            '" data-group="' + g + '">' + g + '</button>';
        }).join('') +
      '</div>' +
      '<div class="lv-home-topright">' +
        '<div class="lv-topctrl">' +
          '<div class="lv-hbtn-wrap">' +
            '<button class="lv-theme-toggle" id="lv-theme-toggle">' +
              ((lptv.ui && lptv.ui.root && lptv.ui.root.getAttribute("data-theme") === "light") ? _themeIcon("moon") : _themeIcon("sun")) + '</button></div>' +
          '<div class="lv-hbtn-wrap">' +
            '<button class="lv-settings-btn" id="lv-settings-btn">' + _gearIcon() + '</button></div>' +
        '</div>' +
      '</div></div>';
    // 时间/日期: 居中在卡片区上方 (CCTV3 卡片正上方)
    html += '<div class="lv-home-clock"><div class="lv-time-area" id="lv-home-clock">' +
      _homeClock() + '</div></div>';
    // 居中卡片区: 2 排 × 5 = 10 张/页; 翻页钮与页码指示同一行放在卡片下方
    html += '<div class="lv-home-center">' +
      '<div class="lv-home-cards" id="lv-home-cards">';
    slice.forEach(function (c) {
      var logoSrc = lptv.logoCache[c.pid] || '';
      var cur = c.pid === lptv.currentPid ? ' cur' : '';
      var focus = (firstPaint && String(c.pid) === String(focusPid)) ? ' focus' : '';
      var prog = nowProgOf(c.pid) || '';
      html += '<div class="lv-card' + cur + focus + '" data-pid="' + c.pid + '">' +
        '<div class="lv-card-top"><span class="lv-card-logo">' +
          (logoSrc ? '<img src="' + logoSrc + '" alt="">' : '') + '</span>' +
          '<span class="lv-card-topright">' +
            (active === "收藏"
              ? '<button class="lv-card-fav" data-pid="' + c.pid + '" aria-label="取消收藏">' +
                '<svg viewBox="0 0 24 24" width="16" height="16" fill="rgb(239,68,68)"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>' +
                '</button>' : '') +
          '<span class="lv-live-badge"><i class="lv-live-dot"></i><span class="lv-live-text">直播中</span></span></span></div>' +
        '<div class="lv-card-bottom"><div class="lv-card-meta"><div class="lv-card-name">' + c.name +
          '</div>' + (prog ? '<div class="lv-card-prog">' + prog + '</div>' : '') + '</div>' +
        '<span class="lv-card-num">' + chNum(c, gi[c.pid]) + '</span></div></div>';
    });
    html += '</div>';
    html += '<div class="lv-home-pager">' +
      '<button class="lv-home-prev" id="lv-home-prev"' + (page === 0 ? ' disabled' : '') +
        ' aria-label="上一页">' + _pageIcon(-1) + '</button>';
    if (list.length) {
      html += '<div class="lv-home-pages" id="lv-home-pages">';
      for (var pi = 0; pi < pages; pi++) {
        html += '<span class="lv-home-page-dot' + (pi === page ? ' on' : '') + '"></span>';
      }
      html += '</div>';
    }
    html += '<button class="lv-home-next" id="lv-home-next"' + (page >= pages - 1 ? ' disabled' : '') +
        ' aria-label="下一页">' + _pageIcon(1) + '</button>' +
      '</div>';
    if (!list.length) {
      html += '<div class="lv-home-empty" id="lv-home-empty">' +
        (active === "收藏" ? '暂无收藏 · 长按 OK 收藏频道' : '暂无频道') + '</div>';
    }
    html += '</div>';   // lv-home-center 结束
    // 底部操作提示 (设计稿: 方向键切换频道 · OK 播放 · 上下键切换标签)
    var lastCh = lptv.channels.find(function (c) { return c.pid === (cfg.lastPid || lptv.currentPid); });
    var lastProg = lastCh ? nowProgOf(lastCh.pid) : "";
    html += '<div class="lv-home-foot">' +
      '<div class="lv-home-last" id="lv-home-last">' +
        (lastCh ? '上次观看：' + lastCh.name + (lastProg ? ' · ' + lastProg : '') : '上次观看：--') +
      '</div></div></div>';
    view.innerHTML = html;
    try { console.log('[LPTV-home] html ' + Math.round(performance.now() - _rht) + 'ms'); } catch (e) {}
    view.querySelectorAll(".lv-card").forEach(function (card) {
      // 点卡片 -> 切台 (状态6 加载 -> 就绪状态2/3), 而非直接显示播放界面
      card.addEventListener("click", function () {
        lptv._fsOnClick = !!cfg.clickFullscreen;   // 点击频道默认全屏 (仅非全屏时进入)
        switchChannel(card.getAttribute("data-pid"));
      });
    });
    // 收藏卡片的爱心: 点击取消收藏 (不触发切台)
    view.querySelectorAll(".lv-card-fav").forEach(function (b) {
      b.addEventListener("click", function (e) {
        e.stopPropagation();
        toggleFav(b.getAttribute("data-pid"));
      });
    });
    var prevBtn = view.querySelector("#lv-home-prev"), nextBtn = view.querySelector("#lv-home-next");
    if (prevBtn) prevBtn.addEventListener("click", function () { homeTurnPage(-1); });
    if (nextBtn) nextBtn.addEventListener("click", function () { homeTurnPage(1); });
    // 标签栏: 复用 tabSwitch; 首页用选中胶囊态, 隐藏滑动指示条
    var tabsEl = view.querySelector("#lv-home-tabs");
    if (tabsEl) {
      tabSwitch(tabsEl, {
        tabSel: ".lv-home-tab", attr: "data-group", quick: true,
        onChange: function (name) {
          lptv.homeGroup = name;
          lptv.homePage = 0;
          lptv.homeFocusPid = null;
          renderHome();
          applyHomeFocus(null);
        }
      });
    }
    var themeBtn = view.querySelector("#lv-theme-toggle");
    if (themeBtn) themeBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      toggleTheme();
    });
    // 设置齿轮 (renderHome 每次重建按钮, 需每次重新绑定)
    var setBtn = view.querySelector("#lv-settings-btn");
    if (setBtn) setBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      openSettings();
    });
    // 时钟每 30s 刷新
    if (!view._clockTimer) view._clockTimer = setInterval(function () {
      var c = view.querySelector("#lv-home-clock");
      if (c) c.innerHTML = _homeClock();
    }, 30000);
    // 台标懒加载: 只请求当前实际渲染的卡片(默认每组 12 张); 展开全部后再补其余。
    try { console.log('[LPTV-home] bind ' + Math.round(performance.now() - _rht) + 'ms'); } catch (e) {}
    view.querySelectorAll(".lv-card[data-pid]").forEach(function (card) {
      getLogoDataUri(card.getAttribute("data-pid"));
    });
    try { console.log('[LPTV-home] logos ' + Math.round(performance.now() - _rht) + 'ms'); } catch (e) {}
    // 卡片焦点: 重渲染后保持上次焦点(用户导航/切台不丢); 无焦点时落到当前频道或首张。
    // 首屏焦点已在 HTML 里写好, 不再 toggle(省一次整页样式重算)。
    if (firstPaint) {
      lptv.homeFocusPid = focusPid || null;
      lptv._homeFirstPaint = true;
    } else {
      applyHomeFocus(lptv.homeFocusPid || lptv.currentPid || null);
    }
    try { console.log('[LPTV-home] render ' + Math.round(performance.now() - _rht) + 'ms cards=' +
      view.querySelectorAll('.lv-card').length + ' logos=' + Object.keys(lptv.logoCache).length); } catch (e) {}
  }

  /* 设计稿播放界面 (状态2/3): 更新频道信息 + 绑定控制栏按钮 */
  function updatePlayingInfo() {
    var v = lptv.ui && lptv.ui.playing;
    if (!v) return;
    var ch = lptv.channels.find(function (c) { return c.pid === lptv.currentPid; });
    var nameEl = v.querySelector("#lv-play-name");
    if (nameEl) nameEl.textContent = ch ? ch.name : "--";
    var logoEl = v.querySelector("#lv-play-logo");
    if (logoEl) logoEl.innerHTML = (lptv.logoCache[lptv.currentPid])
      ? '<img src="' + lptv.logoCache[lptv.currentPid] + '" alt="">' : '';
    var progEl = v.querySelector("#lv-play-prog");
    if (progEl) progEl.textContent = nowProgOf(lptv.currentPid) || "";
    // 播放界面右上角时间胶囊已移除，这里不再更新时间/日期（首页时钟保留）。
  }
  function updateProgress(p) {
    var v = lptv.ui && lptv.ui.playing;
    if (!v) return;
    var pct = Math.max(0, Math.min(100, (p || 0)));
    var fill = v.querySelector("#lv-prog-fill"), dot = v.querySelector("#lv-prog-dot");
    if (fill) fill.style.width = pct + "%";
    if (dot) dot.style.left = pct + "%";
  }
  function renderPlaying() {
    var v = lptv.ui && lptv.ui.playing;
    if (!v) return;
    if (!v._bound) {
      v._bound = true;
      var bCh = v.querySelector("#lv-b-ch"), bHome = v.querySelector("#lv-b-home"), bEpg = v.querySelector("#lv-b-epg");
      // 侧边栏改为点击切换 (用户要求): 点按钮打开, 再点同按钮关闭; 也支持 Esc/点画面区。
      if (bCh) bCh.addEventListener("click", toggleLeftPanel);
      if (bHome) bHome.addEventListener("click", goHome);
      if (bEpg) bEpg.addEventListener("click", toggleRightPanel);
      var bVol = v.querySelector("#lv-b-vol");
      if (bVol) bVol.addEventListener("click", function () { updateVolHint(true); });
      bindVolHintDrag();
      // CDE 悬停显示/隐藏控制栏 (智慧屏用遥控键, Task 9 处理)
      // 侧边栏已改为点击按钮/快捷键打开 (用户要求): 去掉"指针靠近屏幕左右边缘
      // 即滑入面板"的 hover 行为, 也不再自动收起; 这里只保留控制栏随鼠标移动显示。
      v.addEventListener("mousemove", function () {
        showControls(true);
      });
      v.addEventListener("mouseleave", function () { showControls(false); });
      // 频道信息每 30s 兜底刷新（播放界面不再有右上角时钟）
      if (!v._clockTimer) v._clockTimer = setInterval(function () {
        if (uiState === "playing") updatePlayingInfo();
      }, 30000);
    }
    updatePlayingInfo();
  }

  /* 设计稿左侧频道面板 (状态4) */
  /* 频道列表渲染 (分组切换/面板打开时调用; 只重建列表, 不重建 tab) */
  function renderLeftList(v, groups, active) {
    var listEl = v.querySelector("#lv-left-list");
    if (!listEl) return;
    var g = groups.find(function (x) { return x.key === active; });
    var html = (g ? g.channels : []).map(function (c) {
      var cur = c.pid === lptv.currentPid;
      var logoSrc = lptv.logoCache[c.pid] || '';
      var idx = lptv.channels.indexOf(c) + 1;
      var fav = (cfg.favs || []).indexOf(String(c.pid)) >= 0;
      return '<div class="lv-left-item' + (cur ? ' cur' : '') + '" data-pid="' + c.pid + '">' +
        '<span class="lv-left-logo">' + (logoSrc ? '<img src="' + logoSrc + '" alt="">' : '') + '</span>' +
        '<div class="lv-left-meta"><div class="lv-left-name">' + c.name + '</div>' +
          '<div class="lv-left-sub">' + (cur ? (idx + ' · 播放中') : String(idx)) + '</div></div>' +
        '<div class="lv-left-prog">' + (nowProgOf(c.pid) || '') + '</div>' +
        '<button class="lv-left-fav' + (fav ? ' on' : '') + '" data-fav-pid="' + c.pid + '" ' +
          'aria-pressed="' + (fav ? 'true' : 'false') + '" aria-label="' + (fav ? '取消收藏' : '收藏') + '" ' +
          'title="' + (fav ? '取消收藏' : '收藏') + '">' + _heartIcon() + '</button>' +
        '<span class="lv-left-chev">' + (cur
          ? '<span class="chev-play"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" ' +
            'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
            '<circle cx="12" cy="12" r="9"/><path d="M10 8l6 4-6 4z" fill="currentColor" stroke="none"/>' +
            '</svg></span>'
          : '<span class="chev-enter">' + RI.play + '</span>') + '</span>' +
        '</div>';
    }).join("");
    listEl.innerHTML = html || '<div style="padding:24px;color:var(--tx3)">暂无频道</div>';
    listEl.querySelectorAll(".lv-left-item").forEach(function (item) {
      item.addEventListener("click", function () {
        switchChannel(item.getAttribute("data-pid"));
      });
    });
    // 收藏爱心: 只切换收藏状态, 不触发整行切台
    listEl.querySelectorAll(".lv-left-fav").forEach(function (btn) {
      btn.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        toggleFav(btn.getAttribute("data-fav-pid"));
      });
    });
    // 焦点/滚动到当前正在播放的频道: 打开频道面板/切组时让当前频道可见, 并把它作为
    // 上下导航的起始焦点 (此前焦点固定从列表第一项开始, 当前频道在可视区外就看不到;
    // "焦点需要显到正在播放的频道上下" 回归)。当前频道不在本组时(.cur 不存在)不覆盖,
    // 由 navMove 按 -1 从第一项开始, 不误跳。
    // 焦点环立即显式落在当前频道上 (不等到第一次按键才出现), 列表居中显示上下相邻台。
    var _curItem = listEl.querySelector(".lv-left-item.cur");
    if (_curItem) {
      listEl.querySelectorAll(".lv-left-item.focus").forEach(function (x) { x.classList.remove("focus"); });
      _curItem.classList.add("focus");
      try { _curItem.scrollIntoView({ block: "center" }); } catch (e) {}
      listEl._lptvFocusScrolled = true;   // 见 tabSwitch.apply: 保留焦点滚动位置
      var _curIdx = Array.prototype.indexOf.call(listEl.querySelectorAll(".lv-left-item"), _curItem);
      if (_curIdx >= 0) {
        _navMem["leftPanel"] = _curIdx;
        // 面板重开时 _nav 可能还是上次的实例, 同步起始索引, 否则上下键从旧位置跳。
        if (_nav && _nav.key === "leftPanel") _nav.idx = _curIdx;
      }
    }
    lptv.channels.forEach(function (c) { getLogoDataUri(c.pid); });
    // 页码指示随滚动位置更新 (设计稿 "N / M 页"; 每页按 12 行计)
    if (!listEl._pageBound) {
      listEl._pageBound = true;
      listEl.addEventListener("scroll", function () { updateLeftPage(v); });
    }
    updateLeftPage(v);
    // 其它频道当前节目: EPG 可能只缓存了当前频道, 按需拉取并就地回填 (不重绘, 保滚动位置)
    var ymd0 = epgYmdOf(0);
    (g ? g.channels : []).forEach(function (c) {
      var key = c.pid + "|" + ymd0;
      if ((lptv.epg.cache || {})[key]) return;
      epgFetch(c.pid, ymd0, function () {
        var el = listEl.querySelector('.lv-left-item[data-pid="' + c.pid + '"] .lv-left-prog');
        if (el) el.textContent = nowProgOf(c.pid) || "";
      });
    });
  }

  function updateLeftPage(v) {
    var listEl = v.querySelector("#lv-left-list");
    var footRight = v.querySelector("#lv-left-foot-right");
    if (!listEl || !footRight) return;
    var n = listEl.querySelectorAll(".lv-left-item").length;
    var pages = Math.max(1, Math.ceil(n / 12));
    // 页码跟随滚动进度: 顶部=1, 滚到底=末页 (设计稿 N / M 页)
    var maxScroll = listEl.scrollHeight - listEl.clientHeight;
    var page = 1;
    if (maxScroll > 0) page = 1 + Math.round(listEl.scrollTop / maxScroll * (pages - 1));
    page = Math.min(pages, Math.max(1, page));
    footRight.textContent = page + " / " + pages + " 页";
  }
  function renderLeftPanel() {
    var v = lptv.ui && lptv.ui.left;
    if (!v) return;
    var groups = channelGroups();
    var tabsEl = v.querySelector("#lv-left-tabs");
    var listEl = v.querySelector("#lv-left-list");
    var footEl = v.querySelector("#lv-left-foot");
    // 打开面板时定位到"正在播放频道"所在分组: 当前台属于卫视时默认仍显示央视组会
    // 看不到当前台(无 .cur/焦点)。只在打开时选择, 用户手动切组后不再强制拉回。
    var curCh = (lptv.channels || []).find(function (c) { return c.pid === lptv.currentPid; });
    var curGroup = curCh ? groupOf(curCh) : null;
    var active = v._activeGroup || (groups[0] && groups[0].key) || "央视";
    if (curGroup && groups.some(function (g) { return g.key === curGroup; })) {
      active = curGroup;
      v._activeGroup = active;
    }
    // 分组切换 tab: 只建一次, 之后由 tabSwitch 移动指示条 (不再整段重建)
    if (tabsEl) {
      var sameSet = v._tabKeys && v._tabKeys.length === groups.length &&
        groups.every(function (g, i) { return v._tabKeys[i] === g.key; });
      if (!v._tabSw || !sameSet) {
        if (v._tabSw) v._tabSw.dispose();
        v._tabKeys = groups.map(function (g) { return g.key; });
        tabsEl.innerHTML = groups.map(function (g) {
          return '<button class="lv-left-tab" data-group="' + g.key + '"><span class="lt">' + g.label + '</span></button>';
        }).join("");
        v._tabSw = tabSwitch(tabsEl, {
          tabSel: ".lv-left-tab", attr: "data-group", content: listEl, scrollEl: listEl,
          onChange: function (name) { v._activeGroup = name; renderLeftList(v, groups, name); }
        });
      }
      var changed = v._tabSw.select(active, !v._tabFirst);
      v._tabFirst = true;
      if (!changed) renderLeftList(v, groups, active);
    } else {
      renderLeftList(v, groups, active);
    }
    // 面板头部/底部统计 (设计稿: 共 N 个频道 / 上下键选择频道 / N 页)
    var countEl = v.querySelector("#lv-left-count");
    if (countEl) countEl.textContent = "共 " + (lptv.channels || []).length + " 个频道";
    var footLeft = v.querySelector("#lv-left-foot-left");
    if (footLeft) footLeft.textContent = "上下键选择频道";
    updateLeftPage(v);
    // 右侧画面区的液态玻璃胶囊: 正在播放 + 时间
    var ch = lptv.channels.find(function (c) { return c.pid === lptv.currentPid; });
    var capLogo = v.querySelector("#lv-left-cap-logo");
    if (capLogo) {
      var ls = lptv.logoCache[lptv.currentPid];
      capLogo.innerHTML = ls ? '<img src="' + ls + '" alt="">' : '';
    }
    var capText = v.querySelector("#lv-left-cap-text");
    if (capText) {
      var prog = nowProgOf(lptv.currentPid);
      capText.textContent = "正在播放：" + (ch ? ch.name : "--") + (prog ? " · " + prog : "");
    }
    var d = new Date();
    var ct = v.querySelector("#lv-left-clock-time");
    if (ct) ct.textContent = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
    var cd = v.querySelector("#lv-left-clock-date");
    if (cd) cd.textContent = "周" + "日一二三四五六".charAt(d.getDay()) + " " +
      (d.getMonth() + 1) + "/" + d.getDate();
    if (!v._bound) {
      v._bound = true;
      var scene = v.querySelector(".lv-left-scene");
      if (scene) scene.addEventListener("click", closeOverlay);
    }
  }

  /* 设计稿右侧节目单面板 (状态5) */
  function _epgTime(s) {
    if (!s) return "--:--";
    var d = new Date(s * 1000);
    return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }
  function _epgWeekday(off) {
    var d = new Date(); d.setDate(d.getDate() + off);
    return "周" + "日一二三四五六".charAt(d.getDay());
  }
  /* 节目列表渲染 (日期切换/面板打开时调用; 只重建列表, 不重建 tab) */
  function renderRightList(v, off) {
    var listEl = v.querySelector("#lv-right-list");
    if (!listEl) return;
    var ymd = epgYmdOf(off);
    var pid = lptv.currentPid;
    var key = pid + "|" + ymd;
    var list = (lptv.epg.cache || {})[key];
    if (!list) {
      listEl.innerHTML = '<div style="padding:24px;color:var(--tx3)">节目单加载中…</div>';
      epgFetch(pid, ymd, function () {
        if (lptv.currentPid !== pid || lptv.epg._day !== off) return; // 过期回调不覆盖当前日期
        renderRightList(v, off);
      });
      return;
    }
    if (!list.length) {
      listEl.innerHTML = '<div class="lv-right-empty" id="lv-right-empty">当日暂无节目单</div>';
      return;
    }
    // 幽灵预约清理: 预约键还在, 但当天节目单已无对应开播时间 (EPG 时间变化/历史残留)
    // 时删除该键, 避免底部统计出现"没点预约却显示 N 个预约"。
    if (ymd === epgYmdOf(0)) {
      var pre0 = pid + "|" + ymd + "|";
      var seen = {};
      for (var si = 0; si < list.length; si++) seen[pre0 + list[si].s0] = 1;
      var pruned = false;
      for (var ki in cfg.epgBooks) {
        if (cfg.epgBooks.hasOwnProperty(ki) && ki.indexOf(pre0) === 0 && !seen[ki]) {
          delete cfg.epgBooks[ki]; pruned = true;
        }
      }
      if (pruned) saveCfg();
    }
    var now = Math.floor(Date.now() / 1000);
    var items = list.map(function (p) {
      var isNow = (p.s0 <= now && (!p.e0 || now < p.e0));
      var isPast = !!(p.e0 && p.e0 < now);
      var pct = 0;
      if (isNow && p.e0 > p.s0) pct = Math.round((now - p.s0) / (p.e0 - p.s0) * 100);
      var bk = pid + "|" + ymd + "|" + p.s0;
      var booked = !!cfg.epgBooks[bk];
      // 设计稿 d542-8: 正在播出=白底深字+小进度标记; 预约/已预约=纯文字按钮(无底色)
      var right = isNow
        ? '<span class="lv-right-nowbar"><span class="track"><i class="fill" style="width:' +
          pct + '%"></i></span></span>'
        : (isPast ? '<span class="lv-right-status">已结束</span>'
          : '<button class="lv-right-book' + (booked ? ' on' : '') + '" data-key="' + bk + '">' +
            '<span class="ic"><svg class="bell" viewBox="0 0 24 24" width="13" height="13" fill="' +
              (booked ? 'currentColor' : 'none') + '" stroke="currentColor" stroke-width="2" ' +
              'stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/>' +
              '<path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg></span>' +
            (booked ? '已预约' : '预约') + '</button>');
      return '<div class="lv-right-item' + (isNow ? ' now' : '') + '">' +
        '<span class="lv-right-time">' + _epgTime(p.s0) + '</span>' +
        '<div class="lv-right-meta"><div class="lv-right-pt">' + p.name + '</div></div>' +
        right + '</div>';
    }).join("");
    listEl.innerHTML = items;
    listEl.querySelectorAll(".lv-right-book").forEach(function (b) {
      b.addEventListener("click", function (e) {
        e.stopPropagation();
        var k = b.getAttribute("data-key");
        if (cfg.epgBooks[k]) delete cfg.epgBooks[k]; else cfg.epgBooks[k] = 1;
        saveCfg();
        renderRightPanel();
      });
    });
    // 默认焦点: 打开节目单/切到"今天"时, 滚动并高亮"正在播出"行 (不打断后续操作;
    // 同一天内的重渲染(预约/数据刷新)保持当前滚动位置)
    var dayChanged = v._epgDay !== off;
    if (off === 0 && (dayChanged || v._epgFocus !== true)) {
      var nowItem = listEl.querySelector(".lv-right-item.now");
      if (nowItem) {
        nowItem.classList.add("focus");
        try { nowItem.scrollIntoView({ block: "center" }); } catch (e) {}
        listEl._lptvFocusScrolled = true;   // 见 tabSwitch.apply: 保留焦点滚动位置
        // 上下导航从"正在播出"行开始: 同步 _navMem, 否则首次按上下会把焦点从
        // 正在播出行跳到列表第一项 (navMove 用 _navMem 起始; 此处只设右面板键)。
        var _nowIdx = Array.prototype.indexOf.call(listEl.querySelectorAll(".lv-right-item"), nowItem);
        if (_nowIdx >= 0) {
          _navMem["rightPanel"] = _nowIdx;
          // 面板重开时 _nav 可能仍是上次实例, 同步起始索引, 否则上下键从旧位置跳。
          if (_nav && _nav.key === "rightPanel") _nav.idx = _nowIdx;
        }
      }
      v._epgFocus = true;
    }
    updateRightFoot(v);
    updateTabBells(v);
    v._epgDay = off;
  }

  /* 底部预约统计: 只统计当前频道当天的预约键 (过期/幽灵键已在上方清理) */
  function updateRightFoot(v) {
    var footLeft = v.querySelector("#lv-right-foot-left");
    if (!footLeft) return;
    var prefix = lptv.currentPid + "|" + epgYmdOf(0) + "|";
    var n = 0;
    for (var k in cfg.epgBooks) {
      if (cfg.epgBooks.hasOwnProperty(k) && k.indexOf(prefix) === 0) n++;
    }
    footLeft.textContent = "今天已预约 " + n + " 个节目，开始前 5 分钟提醒";
  }

  /* 日期卡片下方小铃铛: 该日期 (当前频道) 有预约才显示 */
  function updateTabBells(v) {
    var tabsEl = v.querySelector("#lv-right-tabs");
    if (!tabsEl) return;
    var pid = lptv.currentPid;
    Array.prototype.forEach.call(tabsEl.querySelectorAll(".lv-right-tab"), function (tab) {
      var off = parseInt(tab.getAttribute("data-off"), 10);
      if (isNaN(off)) return;
      var prefix = pid + "|" + epgYmdOf(off) + "|";
      var has = false;
      for (var k in cfg.epgBooks) {
        if (cfg.epgBooks.hasOwnProperty(k) && k.indexOf(prefix) === 0) { has = true; break; }
      }
      var bell = tab.querySelector(".lv-tab-bell");
      if (bell) bell.style.display = has ? "block" : "none";
    });
  }

  function renderRightPanel() {
    var v = lptv.ui && lptv.ui.right;
    if (!v) return;
    if (!v._bound) {
      v._bound = true;
      var scene = v.querySelector(".lv-right-scene");
      if (scene) scene.addEventListener("click", closeOverlay);
    }
    var ch = lptv.channels.find(function (c) { return c.pid === lptv.currentPid; });
    // 标题行副标题 (设计稿: 频道名)
    var chEl = v.querySelector("#lv-right-ch");
    if (chEl) chEl.textContent = ch ? ch.name : "";
    // 左侧画面区信息 (液态玻璃): 台标 + 频道名 + 正在播出
    var sceneLogo = v.querySelector("#lv-right-scene-logo");
    if (sceneLogo) {
      var sls = lptv.logoCache[lptv.currentPid];
      sceneLogo.innerHTML = sls ? '<img src="' + sls + '" alt="">' : '';
    }
    var sceneName = v.querySelector("#lv-right-scene-name");
    if (sceneName) sceneName.textContent = ch ? ch.name : "--";
    var sceneSub = v.querySelector("#lv-right-scene-sub");
    if (sceneSub) sceneSub.textContent = "正在播出：" + (nowProgOf(lptv.currentPid) || "正在直播");

    var tabsEl = v.querySelector("#lv-right-tabs");
    var listEl = v.querySelector("#lv-right-list");
    var off = lptv.epg._day || 0;
    // 日期 tab: 昨天 + 今天 + 未来 3 天 (共 5 天: 周X + MM/DD)。只建一次, 跨天时按日期键重建。
    if (tabsEl) {
      var dayKey = epgYmdOf(0);
      if (!v._tabSw || v._tabDayKey !== dayKey) {
        if (v._tabSw) v._tabSw.dispose();
        v._tabDayKey = dayKey;
        var html = "";
        for (var off2 = -1; off2 <= 3; off2++) {
          var d = new Date(); d.setDate(d.getDate() + off2);
          var label = off2 === -1 ? "昨天" : (off2 === 0 ? "今天" : (off2 === 1 ? "明天" : "周" + "日一二三四五六".charAt(d.getDay())));
          html += '<button class="lv-right-tab" data-off="' + off2 + '">' +
            '<span class="dt">' + label + '</span><span class="dw">' +
            (d.getMonth() + 1) + '/' + d.getDate() + '</span>' +
            '<span class="lv-tab-bell" aria-hidden="true"><svg viewBox="0 0 24 24" ' +
              'fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round">' +
              '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/>' +
              '<path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" fill="none"/></svg></span></button>';
        }
        tabsEl.innerHTML = html;
        v._tabSw = tabSwitch(tabsEl, {
          tabSel: ".lv-right-tab", attr: "data-off", content: listEl, scrollEl: listEl,
          onChange: function (name) { var o = parseInt(name, 10); epgSetDay(o); renderRightList(v, o); }
        });
      }
      var changed = v._tabSw.select(String(off), !v._tabFirst);
      v._tabFirst = true;
      if (!changed) renderRightList(v, off);
    } else {
      renderRightList(v, off);
    }
    // 预约状态变化后立即同步日期卡片铃铛与底部统计
    updateTabBells(v);
    updateRightFoot(v);
  }

  lptv.switchChannel = function (pid) { switchChannel(pid); };
  lptv.abortSwitching = abortSwitching;
  // 客户端掉线再快速重连时，主进程不整页 reload（避免移动端 WebView 频繁重连
  // 形成 reload 风暴），而是调用本方法：页面若已被 client-gone 暂停，按上次频道
  // 恢复播放；仍在播则什么都不做。
  lptv.resumeLastChannel = function () {
    var v = lptv.video;
    if (v && !v.paused && v.readyState >= 2) return;
    var pid = cfg.lastPid || (lptv.channels && lptv.channels[0] && lptv.channels[0].pid);
    if (pid) switchChannel(pid);
  };
  lptv.getPlayUrl = function () {
    if (lptv.playUrl) return lptv.playUrl;
    if (lptv.currentHls && lptv.currentHls.url) return lptv.currentHls.url;
    var src = lptv.video && lptv.video.currentSrc;
    return src && src.indexOf("http") === 0 ? src : "";
  };

  /* ================= 启动 ================= */

  function sameChannelPids(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (String(a[i].pid) !== String(b[i].pid)) return false;
    }
    return true;
  }

  function initChannels(retries) {
    retries = retries || 0;
    // 首页同步预载: preload 已把 channels.json 暴露为 __LPTV_CHANNELS。document-start
    // 时先把首页画出来(不等 IPC), 避免央视频阻塞脚本占住主线程后 get_channels 的
    // Promise 迟迟不回调 → 用户看到启动动画/黑幕多等数秒。
    var seeded = window.__LPTV_CHANNELS ||
      (window.__lptvPreload && window.__lptvPreload.channels) || null;
    if (!retries && seeded && seeded.length) {
      try {
        lptv.setChannels(seeded);
        lptv._homeReady = true;
        lptv._channelsSeeded = true;
        try { document.documentElement.setAttribute("data-lptv-home-ready", "1"); } catch (e) {}
        removeBootmask();
        try { console.log('[LPTV-boot] seeded channels=' + seeded.length); } catch (e) {}
      } catch (e) {}
    }
    if (window.lptv && window.lptv.get_channels) {
      window.lptv.get_channels().then(function (chs) {
        try { console.log('[LPTV-boot] channels=' + (chs ? chs.length : -1)); } catch (e) {}
        // 预载与 IPC 是同一份 channels.json: 已渲染过就不再重建首页(避免闪烁/重复绑定)。
        var same = lptv._channelsSeeded && sameChannelPids(lptv.channels, chs);
        lptv.setChannels(chs, { quiet: same });
        // 首页已渲染: 撤掉启动黑幕, 让 splash 的 quick 判定看到首页卡片后淡出。
        // 这一步是"启动直达首页、不露央视频原页"的关键时序点。
        lptv._homeReady = true;
        try { document.documentElement.setAttribute("data-lptv-home-ready", "1"); } catch (e) {}
        removeBootmask();
        var m = location.href.match(/pid=(\d+)/);
        var urlPid = m ? m[1] : "";
        // 入口=频道首页、默认不自动播放: 没有 urlPid 时不要把首频道设为当前频道,
        // 否则首页会有一张卡片显示"正在播放"(实际并没播)。点卡片才设置 currentPid。
        // 页面本身带 pid(外部深链/网页播放器)时才沿用。
        lptv.currentPid = urlPid || "";
        // 跨启动状态合并 (favs/lastPid/resumeLast 存 Python 侧)
        var api2 = pyApi();
        var resumeFlow = function () {
          // 设计决策 (用户拍板 A): 桌面/智慧屏入口=频道首页, 不自动播放。
          // 移动端是纯播放器：直达上次频道；首次（无 lastPid）用频道表首个 CCTV-1。
          markActive();
          if (IS_MOBILE) {
            var mpid = cfg.lastPid || (chs[0] && chs[0].pid);
            if (mpid) {
              // 移动端冷启动: 官方频道侧栏/播放器可能尚未渲染, 立即 switchChannel
              // 会走 pushState 空路由 (官方 SPA 不响应) → 流不启动 → 整页重载循环
              // ("启动即卡在切换圆圈")。先等侧栏出现 (或画面已在目标台) 再切;
              // 兜底 4s 后仍无侧栏也切 (切台看门狗会重试点按钮)。
              var mobTries = 0;
              (function tryMobileSwitch() {
                var mv = lptv.video;
                var mvReady = mv && mv.readyState >= 2 && mv.videoWidth > 0;
                if (mvReady || findOfficialButtons(mpid).length || mobTries >= 16) {
                  switchChannel(mpid);
                  return;
                }
                mobTries++;
                setTimeout(tryMobileSwitch, 250);
              })();
            }
            return;
          }
          // 播放设置: 运行程序自动播放 → 直接切到上次频道 (switchChannel 有无候选兜底)
          if (cfg.autoPlayOnLaunch) {
            var pid = cfg.lastPid || lptv.currentPid;
            if (pid) switchChannel(pid);
          }
        };
        if (api2 && api2.get_ui_state) {
          api2.get_ui_state().then(function (st) {
            if (st && st.ok) {
              if (typeof st.resumeLast === "boolean") cfg.resumeLast = st.resumeLast;
              if (st.lastPid) cfg.lastPid = st.lastPid;
              // 画面模式跨启动恢复 (contain/cover/fill)
              if (typeof st.fit === "string") {
                // 智慧屏默认铺满：旧的 contain(历史默认) 迁移到 cover
                cfg.fit = (isTv() && st.fit === "contain") ? "cover" : st.fit;
                styleOfficial();
              }
              // 自动全屏: 启动时按设置进入沉浸观看
              if (st.autoFullscreen) {
                setTimeout(function () { fullToggle(); }, 2600);
              }
            }
            resumeFlow();
          }).catch(resumeFlow);
        } else {
          resumeFlow();
        }
        setChLabel();
        dbg("channels=" + chs.length + " cur=" + lptv.currentPid);
        // 收割官方侧栏: 官方频道渲染晚于 SPA, 重试直到稳定拿到全量
        var lastN = -1, stable = 0, tries = 0;
        var h = setInterval(function () {
          tries++;
          var cont = document.querySelector(".tv-main-con-r-list-left");
          var cnt = cont ? cont.children.length : 0;
          var added = harvestOfficial();
          if (added > 0) {
            renderHome(); markActive(); setChLabel();
            dbg("harvest +" + added + " n=" + lptv.channels.length);
          }
          if (cnt >= 30) {
            if (lptv.channels.length === lastN) stable++;
            else stable = 0;
            lastN = lptv.channels.length;
            if (stable >= 2 || tries > 20) {
              clearInterval(h);
              dbg("harvest done n=" + lptv.channels.length);
            }
          } else if (tries > 20) {
            clearInterval(h);
          }
        }, 1500);
      }).catch(function (e) {
        try { console.log('[LPTV-boot] channels error: ' + (e && (e.message || e))); } catch (e2) {}
        setTimeout(function () { initChannels(retries + 1); }, 500);
      });
    } else if (retries < 30) {
      setTimeout(function () { initChannels(retries + 1); }, 400);
    }
  }

  /* 首频道 playUrl 由 currentHls hook 捕获, 不再需要 dance 补抓 */


  /* 按窗口宽度动态调整字体/控件缩放比 (基准 1280px = scale 1, 最大 1.5x) */
  function applyFsScale() {
    var root = lptv.ui && lptv.ui.root;
    if (!root) return;
    if (IS_MOBILE) { root.style.setProperty('--fs-scale', '1'); return; }
    var w = window.innerWidth || document.documentElement.clientWidth || 1280;
    var s = Math.max(0.85, Math.min(1.5, w / 1280));
    root.style.setProperty('--fs-scale', s.toFixed(3));
  }
  window.addEventListener('resize', applyFsScale);

  /* 设计稿 1920x1080 基准 → 视口缩放。
     - 智慧屏/Android（isTv）：等比 min() 铺满/居中，行为与改动前一致。
     - Electron 桌面（CDE/本地桌面）：按视口两轴分别缩放（非等比），画布正好
       覆盖视口 → 零黑边、零裁切；非 16:9 视口会有轻微拉伸变形（用户已选）。
     注: 此前曾按 perf + (1-s) 给面板/控制栏加 --lv-panel-dx 平移补偿, 但该补偿
     只对单一环境实测偏移成立, 在容器/CDE 窗口尺寸下过补偿 → 面板/控制栏水平错位,
     故已移除 (见 CSS 对应注释), 面板/控制栏恢复自然定位。 */
  function applyDesignScale() {
    var root = lptv.ui && lptv.ui.root;
    if (!root) return;
    var vw = window.innerWidth || document.documentElement.clientWidth || 1920;
    var vh = window.innerHeight || document.documentElement.clientHeight || 1080;
    // 移动端：不用 1920 画布缩放，根节点直接铺满视口，布局由 #lptv-root.mobile
    // 的响应式 CSS 控制（zoom=1 保证文字按真实 px 栅格化）。
    if (IS_MOBILE) {
      root.style.zoom = "1";
      root.style.transform = "none";
      root.style.left = "0px";
      root.style.top = "0px";
      return;
    }
    var desktop = !!(window.lptv && !isTv());
    // 用 zoom 做等比缩放: 文字按缩放后尺寸重栅格化 → 不发虚。transform:scale 会把
    // 整个画布当一张图缩放, 文字不重栅格化 → 模糊(软件合成下尤甚, 且非等比还会拉伸)。
    // zoom 双值(非等比)本 Chromium 不支持, 故:
    //  - 智慧屏/Android (等比 min 铺满/居中): 直接 zoom=s。
    //  - Electron 桌面 (用户选的非等比铺满零黑边): zoom=min 做清晰基准, 残余
    //    (sx/z, sy/z) 用 transform 拉伸铺满 (非 16:9 视口的轻微拉伸变形, 用户已选)。
    //    transform-origin:top left → 从 (0,0) 铺满视口。
    if (desktop) {
      var sx = vw / 1920, sy = vh / 1080;
      var z = Math.min(sx, sy);
      root.style.zoom = z.toFixed(4);
      root.style.transform = "scale(" + (sx / z).toFixed(4) + "," + (sy / z).toFixed(4) + ")";
      root.style.left = "0px";
      root.style.top = "0px";
      return;
    }
    var s = Math.min(vw / 1920, vh / 1080);
    root.style.zoom = s.toFixed(4);
    root.style.transform = "none";
    root.style.left = Math.round((vw - 1920 * s) / 2) + "px";
    root.style.top = Math.round((vh - 1080 * s) / 2) + "px";
  }
  window.addEventListener('resize', function () {
    applyDesignScale();
    // 窗口尺寸变化（含进出全屏）→ 同步真实全屏态（主进程 setFullScreen 后才变）
    syncFullState();
  });

  /* 移动端竖屏引导：真·触摸设备（非 __lptvBridge，避免桌面竖窗误判）竖屏时
     先 best-effort 锁横屏（Capacitor/全屏可用；普通浏览器静默失败），不行则
     显示全屏“请横屏观看”覆盖层，避免 1920x1080 设计画布在竖屏缩成小条。 */
  function applyRotatePrompt() {
    // 懒猫移动客户端在服务端 Electron 里媒体查询不可靠（看到的是虚拟鼠标），
    // 所以移动端用 IS_MOBILE 直接触发竖屏提示；其他触摸设备仍走媒体查询。
    var isMobile = IS_MOBILE || (window.matchMedia &&
      window.matchMedia("(hover: none) and (pointer: coarse)").matches);
    var prompt = document.getElementById("lptv-rotate-prompt");
    if (!isMobile) {
      if (prompt) prompt.style.display = "none";
      return;
    }
    var portrait = (window.innerHeight || 0) > (window.innerWidth || 0);
    if (portrait && window.screen && window.screen.orientation &&
        typeof window.screen.orientation.lock === "function") {
      try {
        var p = window.screen.orientation.lock("landscape");
        if (p && p.catch) p.catch(function () {});
      } catch (e) {}
    }
    if (!prompt) {
      prompt = document.createElement("div");
      prompt.id = "lptv-rotate-prompt";
      prompt.style.cssText = "position:fixed;inset:0;z-index:2147483002;background:#04070d;" +
        "color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;" +
        "gap:14px;font-family:system-ui,-apple-system,sans-serif;text-align:center;";
      prompt.innerHTML =
        '<div style="font-size:42px;line-height:1">&#x1F504;</div>' +
        '<div style="font-size:20px;font-weight:600">请横屏观看</div>' +
        '<div style="font-size:14px;opacity:.7">请旋转设备，或点击全屏后自动横屏</div>';
      document.documentElement.appendChild(prompt);
    }
    prompt.style.display = portrait ? "flex" : "none";
  }
  window.addEventListener('orientationchange', applyRotatePrompt);
  window.addEventListener('resize', applyRotatePrompt);

  /* 深色底衬: 铺满视口, z-index 在页面UI之上、视频(2147483001)之下。
     拖动/缩放时盒子软件合成重绘滞后, 视频暴露区未即时重绘 → 露出官方播放器的
     白色信息条(标题+台标)。此底衬让暴露区显示深色而非白块。pointer-events:none
     不影响交互。SPA 重渲染可能移除, 由保活重新挂载。 */
  function ensureCover() {
    // APK(Capacitor iframe)模型: index.html 含 #lptv-iframe, 央视频视频在 iframe 内
    // (z-index 仅 1)。深色底衬 z-index 2147483000 会盖住 iframe → 视频黑屏。
    // 仅 Electron 顶层视频模型(视频 z-index 2147483001 > 底衬)才加底衬。
    if (document.getElementById("lptv-iframe")) return;
    var c = document.getElementById("lptv-cover");
    if (!c) {
      c = document.createElement("div");
      c.id = "lptv-cover";
      c.style.cssText = "position:fixed;inset:0;z-index:2147483000;background:#04070d;pointer-events:none;";
      document.documentElement.appendChild(c);
    }
    return c;
  }

  function bootImpl() {
    var _bt = performance.now();
    function _bm(s) { try { console.log('[LPTV-bootstep] ' + s + ' +' + Math.round(performance.now() - _bt) + 'ms'); } catch (e) {} }
    // 提前注入(document-start)时 <body> 可能还没解析出来: 黑幕/底衬/root 都优先挂
    // <html>, 等 body 出现后也不用搬家。所有 body 访问都加空值守卫。
    _bm('begin');
    bootmask();
    // 页面深色底: 拖动/缩放时新暴露区域若未被视频即时重绘, 显示深色而非白底,
    // 消除"白线/白块"(xpra 软件合成重绘延迟下, 白底在深色视频旁极显眼)。
    // !important: 官方页 CSS 可能设白底, 用 important 压住, 防启动淡出露白闪。
    try {
      document.documentElement.style.setProperty("background", "#04070d", "important");
      if (document.body) document.body.style.setProperty("background", "#04070d", "important");
    } catch (e) {}
    ensureCover();
    // 启动首页 = splash 动画(logo 上下跳动)里加载央视频网站进 iframe, 就绪后露首页。
    // 这样"打开首页时央视频已注入, 点频道即可切换", 而非 iframe 空白、点频道才冷加载。
    // 仅网页播放器 (__lptvBridge) + 非自动播放 (自动播放由 resumeFlow 走 switchChannel
    // 载入上次频道, 不预载首页, 避免两个 iframe 导航竞争)。预载用央视频 TV 首页
    // (无频道, 不自动发声)。
    if (window.__lptvBridge && !cfg.autoPlayOnLaunch) {
      try {
        var _pf = document.getElementById("lptv-iframe");
        if (_pf && !_pf.getAttribute("src")) {
          var _ybase = (window.__LPTV_YSP_BASE !== undefined)
            ? window.__LPTV_YSP_BASE : "https://www.yangshipin.cn";
          _pf.setAttribute("src", _ybase + "/tv/home");
        }
      } catch (e) {}
    }
    applyFsScale();
    installHlsHooks();
    _bm('before buildUI');
    buildUI();
    _bm('after buildUI');
    // 启动性能自适应: 先 full, 采样启动渲染帧时长, 明显卡顿才降级 lite。
    startupPerfProbe();
    // 启动恢复持久化主题 (data-theme=light → 浅色)
    if (cfg.theme === "light" && lptv.ui && lptv.ui.root)
      lptv.ui.root.setAttribute("data-theme", "light");
    if (cfg.motionLite && lptv.ui && lptv.ui.root) lptv.ui.root.classList.add("lptv-lite");
    // 首页时间胶囊默认隐藏, 首次鼠标交互 (root mousemove → wake) 后浮现
    if (lptv.ui && lptv.ui.root) lptv.ui.root.classList.add("idle");
    // 首页背景已改为内联 SVG 天际线 (不依赖 home-bg.jpg 资源); loadHomeBg 保留兼容其它引用
    loadTestcard();
    applyFsScale();
    _bm('before applyDesignScale');
    applyDesignScale();
    _bm('after applyDesignScale');
    // 启动全屏状态同步：主进程可能已在启动时进入全屏（CDE 默认铺满），让控制栏
    // 图标与实际状态一致（否则首次点击/点频道会误退出全屏）。
    syncFullState();
    applyRotatePrompt();
    if (IS_MOBILE) {
      // 移动端没有 Manifest 可强制横屏：网页层 best-effort 锁横屏；失败由
      // applyRotatePrompt 的竖屏提示兜底。
      try {
        if (window.screen && window.screen.orientation &&
            typeof window.screen.orientation.lock === "function") {
          var _op = window.screen.orientation.lock("landscape");
          if (_op && _op.catch) _op.catch(function () {});
        }
      } catch (e) {}
    }
    renderPlaying();
    _bm('after renderPlaying');
    // 入口默认不自动播放: 官方 TV 首页自身会起播默认频道(实测 CCTV-1)。置抑制标记,
    // 在 playing 事件/元素认领/playurl 钩子三处拦截, 保持首页无焦点; 用户点频道后解除。
    // 移动端是纯播放器：不抑制自动播放，由 resumeFlow 直达上次/首个频道。
    lptv._suppressAutoplay = IS_MOBILE ? false : !cfg.autoPlayOnLaunch;
    if (IS_MOBILE) setView("playing"); else goHome();   // 移动端不显示首页
    // 客户端断开(返回电视首页/关闭投射窗口) → 退出播放模式: 暂停、回首页、
    // 清掉当前频道焦点。客户端再次连上后停在干净首页，点频道才播放。
    // (主进程检测到 xpra 客户端消失后派发; 保留 cfg.lastPid 供"上次观看"/自动播放)
    window.addEventListener("lptv:client-gone", function () {
      try {
        if (_sw) {
          if (_sw.timer) clearInterval(_sw.timer);
          if (_sw.finishT) clearTimeout(_sw.finishT);
          if (_sw.fadeT) clearTimeout(_sw.fadeT);
          if (_sw.attemptT) clearTimeout(_sw.attemptT);
          _sw.done = true;
          _sw = null;
        }
        var v = lptv.video;
        if (v) { try { v.pause(); } catch (e) {} }
        lptv._autoplayPending = false;
        lptv._resumes = 0;
        lptv._suppressAutoplay = true;
        lptv.currentPid = "";
        lptv.playUrl = "";
        lptv._loadedPid = "";
        var sw = lptv.ui && lptv.ui.switching;
        if (sw) { sw.style.opacity = ""; sw.style.transition = ""; }
        goHome();
        markActive();
        renderPlaying();
      } catch (e) {}
    });
    updateVolHint();     // 启动同步持久化音量提示
    updateQualityBadge();
    setQuality();
    _bm('before initChannels');
    initChannels();
    // 智慧屏首开兜底（①）：官方播放器首次加载可能显示"网络未连接/解码页"需手动点重试。
    // 检测用户已发起的播放迟迟未就绪（网络/SW 未就绪）时自动重切当前频道一次。
    // 仅智慧屏（isTv）+ 非首页态（用户已点卡片）触发；home 态不自动播放。
    if (isTv()) {
      setTimeout(function () {
        try {
          var v = lptv.video;
          // 仅用户已发起播放 (非 home 态) 且视频迟迟未就绪时重切; home 态不自动播放。
          if (v && !(v.readyState >= 2 && v.videoWidth) && lptv.currentPid &&
              lptv._bootRetried !== true && uiState !== "home") {
            lptv._bootRetried = true;
            dbg("boot retry: " + lptv.currentPid);
            switchChannel(lptv.currentPid);
          }
        } catch (e) {}
      }, 8000);
    }
    // 兜底: 卡在加载(黑屏)时也淡出启动黑幕, 露出 OSD/提示
    ensureCover();  // 淡出前确保深色底衬在场(防白闪)
    setTimeout(removeBootmask, 15000);
    // 主动请求页面焦点, 兜住窗口未获得 X 输入焦点时键盘/遥控按键无效。
    try { window.focus(); } catch (e) {}
    try { console.log('[LPTV-boot] done'); } catch (e) {}
  }

  function boot() {
    // bootImpl 里任何一步抛异常都会中断后续步骤, 此前会让启动黑幕永久停留
    // ("LPTV正在路上"卡死)。这里统一兜住: 记录错误并强制撤黑幕, 至少能露出
    // 官方页/后续重试, 不再无限停在启动动画。
    try {
      console.log('[LPTV-boot] start rs=' + document.readyState +
        ' body=' + !!document.body + ' html=' + !!document.documentElement);
    } catch (e) {}
    try {
      bootImpl();
    } catch (e) {
      try {
        console.log('[LPTV-boot] error: ' + (e && (e.stack || e.message || e)));
      } catch (e2) {}
      try { removeBootmask(); } catch (e3) {}
    }
  }

  // 启动: inject.js 由 preload 在 document-start 提前注入。不能只等 DOMContentLoaded
  // ——央视频 <head> 的阻塞脚本会把 dom-ready 拖到 20~30s。这里 <html> 一出现就建
  // UI(首页频道来自本地 channels.json, 不依赖官方页资源), 启动不再被 CDN 拖住。
  // 用 setTimeout 轮询而不是 rAF: AppImage/桌面窗口在 ready-to-show 前是隐藏的,
  // 隐藏窗口的 rAF 会被节流甚至完全不触发 → boot 永不执行, 表现"卡在 LPTV正在路上"。
  // 定时器在 disable-background-timer-throttling 下仍会跑; 3s 后无论如何都尝试 boot
  // (bootImpl 内所有 DOM 访问都有空值守卫)。
  (function startBoot() {
    var tries = 0;
    function tick() {
      tries++;
      var hasHtml = false;
      try { hasHtml = !!document.documentElement; } catch (e) {}
      if (hasHtml || tries > 100) { setTimeout(boot, 0); return; }
      setTimeout(tick, 30);
    }
    tick();
  })();

  /* 运行时切换客户端模式：主进程检测到智慧屏/CDE 模式变化时调用，避免整页
     reload（reload 会重播启动动画、清空首页状态，表现为"打开后又刷新一次"）。
     只切换模式相关的 UI 策略，不重建 DOM。移动端布局差异大，仍由主进程 reload。 */
  function applyClientMode() {
    try {
      var ov = window.__LPTV_MODE_OVERRIDE;
      var env = window.__LPTV_ENV || {};
      var smart = (ov && typeof ov.smart === 'boolean') ? ov.smart : (env.smart === true);
      var de = document.documentElement;
      var root = lptv.ui && lptv.ui.root;
      var smartElectron = smart && !window.__lptvBridge;
      if (de) {
        if (smartElectron) {
          de.classList.add('lptv-tv-ring');
          de.classList.remove('lptv-tv-cursor');
        } else {
          de.classList.remove('lptv-tv-ring');
          if (window.__lptvBridge) de.classList.add('lptv-tv-cursor');
        }
      }
      // 智慧屏默认 cover；从桌面切到智慧屏时补一次（桌面默认 contain）。
      if (smartElectron && cfg.fit === 'contain') {
        cfg.fit = 'cover';
        saveCfg();
      }
      styleOfficial();
      applyDesignScale();
      if (root) {
        if (IS_CONTAINER_ENV === false) root.classList.add('lptv-native-drag');
        else root.classList.remove('lptv-native-drag');
      }
      console.log('[LPTV-mode] applied smart=' + smart + ' mobile=' + (env.mobile === true) +
        ' fit=' + cfg.fit);
    } catch (e) {}
  }
  lptv.applyClientMode = applyClientMode;
  lptv.boot = boot;
})();