'use strict';

// xpra info 客户端信息解析与模式分类。
// 懒猫移动客户端在服务端看来是 xpra HTML5 客户端；必须靠客户端 UA/platform
// 区分移动端与智慧屏/CDE，不能靠渲染层媒体查询（服务端看到的是虚拟鼠标）。
//
// xpra info 的输出是“扁平化的字典路径”。单客户端时键是 client.*：
//   client.screen.0.size=(1280, 720)
//   client.session-type-full=...
//   client.platform=...
// 多客户端（同一 xpra 会话共享给多个客户端，例如 CDE 桌面 + 手机/智慧屏同时连）
// 时键会变成 client.<n>.*，并带 client.<n>.ui-driver=True 标记当前 UI 驱动：
//   client.0.screen.0.size=(1920, 1080)
//   client.1.screen.0.size=(1280, 720)
//   client.1.ui-driver=True
// 旧解析只匹配 client.screen.0.size / client.platform，多客户端时全部落空 →
// getXpraClient() 返回 null → 模式判定成 ''，智慧屏/CDE 都会按“未连接兜底几何”
// 走，启动窗口尺寸/模式会错。这里统一按“可选客户端编号 + 可选屏幕编号”解析，
// 并优先选 ui-driver（当前真正在操作的客户端），避免多端共享时判错模式。

const SMART_MARKERS = /LazyCatTvOsClient|Lazycat_ContentView/i;
const DESKTOP_MARKERS = /LazyCatClientDesktop|lzc-client-desktop/i;
const MOBILE_MARKERS = /Android|iOS|iPhone|iPad|iPod|Mobile/i;
const BROWSER_UA_MARKERS = /Mozilla|AppleWebKit|Chrome|Safari|Gecko/i;

function sizeFromValue(value) {
  // xpra 打印 tuple 的形式是 "(1280, 720)"，允许任意空白和尾随空白。
  const m = String(value || '').match(/\(\s*(\d+)\s*,\s*(\d+)\s*\)/);
  if (!m) return { w: 0, h: 0 };
  return { w: parseInt(m[1], 10) || 0, h: parseInt(m[2], 10) || 0 };
}

function clientSlot(map, n) {
  const key = n === undefined || n === null || n === '' ? '0' : String(n);
  let c = map.get(key);
  if (!c) {
    c = { slot: key, display: '', w: 0, h: 0, ua: '', platform: '',
          uiDriver: false, hasScreen: false, hasScreenSize: false,
          hasDesktopSize: false };
    map.set(key, c);
  }
  return c;
}

function parseXpraClientInfo(stdout) {
  const text = String(stdout || '');
  const out = { display: '', w: 0, h: 0, ua: '', platform: '' };
  const clients = new Map();

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line[0] === '#') continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!key.startsWith('client.')) continue;

    let m = key.match(/^client(?:\.(\d+))?\.screen(?:\.(\d+))?\.display$/i);
    if (m) {
      const c = clientSlot(clients, m[1]);
      c.display = value;
      c.hasScreen = true;
      continue;
    }
    m = key.match(/^client(?:\.(\d+))?\.screen(?:\.(\d+))?\.size$/i);
    if (m) {
      const c = clientSlot(clients, m[1]);
      const s = sizeFromValue(value);
      if (s.w > 0 && s.h > 0) {
        c.w = s.w;
        c.h = s.h;
        c.hasScreen = true;
        c.hasScreenSize = true;
      }
      continue;
    }
    // display 模块也会上报 desktop_size（客户端画布尺寸）。screen 信息缺失
    // （部分 xpra 版本/客户端 caps 只带 desktop_size）时用它兜底。
    // 注意：desktop_size 可能和 screen size 不同（实测 CDE 客户端 screen
    // 1265x825、desktop_size 1707x825）。screen size 才是用户实际可见画布，
    // 已有 screen size 时绝不能被 desktop_size 覆盖，否则窗口按 1707x825
    // 建出、客户端钳回 1265x825 → 尺寸振荡 → stream 管线反复重建。
    m = key.match(/^client(?:\.(\d+))?\.desktop_size$/i);
    if (m) {
      const c = clientSlot(clients, m[1]);
      const s = sizeFromValue(value);
      if (s.w > 0 && s.h > 0 && !c.hasScreenSize) {
        c.w = s.w;
        c.h = s.h;
        c.hasDesktopSize = true;
      }
      continue;
    }
    m = key.match(/^client(?:\.(\d+))?\.session[-_.]?type[-_.]?full$/i);
    if (m) {
      clientSlot(clients, m[1]).ua = value;
      continue;
    }
    m = key.match(/^client(?:\.(\d+))?\.session[-_.]?type$/i);
    if (m) {
      const c = clientSlot(clients, m[1]);
      // 简版 session-type 只是 "html5"/"python"，没有 full 版本时才用它。
      if (!c.ua) c.ua = value;
      continue;
    }
    m = key.match(/^client(?:\.(\d+))?\.platform(?:[-_]?name)?$/i);
    if (m) {
      const c = clientSlot(clients, m[1]);
      if (!c.platform) c.platform = value;
      continue;
    }
    m = key.match(/^client(?:\.(\d+))?\.ui[-_]?driver$/i);
    if (m) {
      const c = clientSlot(clients, m[1]);
      c.uiDriver = /^(true|1|yes)$/i.test(value);
      continue;
    }
  }

  const list = Array.from(clients.values());
  const hasSize = (c) => c.w > 0 && c.h > 0;
  const browser = (c) => BROWSER_UA_MARKERS.test(String(c.ua || ''));
  // 多客户端共享会话（sharing=yes）时，ui-driver会随任一端的鼠标/键盘输入
  // 在客户端之间切换；若直接以 ui-driver 作为几何来源，智慧屏（1280x720）
  // 与 CDE 桌面（如 1707x825）同时在线时窗口会随输入反复 resize/跳动。
  // 因此存在手机客户端时优先选手机（触发 mobile 布局）；否则沿用带智慧屏
  // UA 标记的客户端优先策略，最后再按 ui-driver / 浏览器 / 尺寸兜底。
  const sized = list.filter(hasSize);
  // 手机端（mobile）优先级高于智慧屏：同一 xpra 会话里手机与智慧屏/桌面
  // 同时在线时，必须把手机端识别为 mobile 才能触发手机播放器布局；仅当
  // 不存在手机客户端时才沿用原「智慧屏优先于 CDE 桌面」的几何策略，
  // 因此智慧屏 + CDE 的既有行为不变。
  const mobileSized = sized.filter((c) => classifyClient(c).mobile);
  const smartSized = sized.filter((c) => classifyClient(c).smart);
  const best = mobileSized.find((c) => c.uiDriver)
    || mobileSized[0]
    || smartSized.find((c) => c.uiDriver)
    || smartSized[0]
    || list.find((c) => c.uiDriver && hasSize(c))
    || list.find((c) => c.uiDriver)
    || list.find((c) => browser(c) && hasSize(c))
    || list.find(hasSize)
    || list.find((c) => browser(c))
    || list[0];

  if (best) {
    out.display = String(best.display || '').trim();
    out.w = best.w || 0;
    out.h = best.h || 0;
    out.ua = String(best.ua || '').trim();
    out.platform = String(best.platform || '').trim();
    out.uiDriver = !!best.uiDriver;
    out.slot = best.slot;
  }
  return out;
}

function classifyClient(info) {
  const c = info || {};
  const ua = String(c.ua || '');
  const platform = String(c.platform || '');
  const display = String(c.display || '');
  const w = Number(c.w) || 0;
  const h = Number(c.h) || 0;

  if (SMART_MARKERS.test(ua) || SMART_MARKERS.test(platform)) {
    return { mobile: false, smart: true };
  }
  if (DESKTOP_MARKERS.test(ua) || DESKTOP_MARKERS.test(platform)) {
    return { mobile: false, smart: false };
  }

  // 只把“看起来像浏览器 UA”的值当作身份。xpra info 的简版
  // client.session-type 可能只是 "html5"/"python"，不能当成 UA 用来判桌面，
  // 否则会把 UA 键缺失的智慧屏误判成 CDE。
  const uaIsUA = BROWSER_UA_MARKERS.test(ua);
  const hasPlatform = !!platform;

  let mobile = false;
  if (hasPlatform) mobile = MOBILE_MARKERS.test(platform);
  if (!mobile && uaIsUA) mobile = MOBILE_MARKERS.test(ua);
  if (mobile) return { mobile: true, smart: false };

  // 有真实桌面 UA（且没有智慧屏/移动端标记）→ 桌面客户端（CDE/原生远程桌面）。
  // 此前还会按 display=Chromium / 画布 ≤1280x720 兜底成智慧屏，导致小窗口 CDE
  // 被误判成全屏 + 白色圆圈光标。智慧屏 UA 带 LazyCatTvOsClient/
  // Lazycat_ContentView 标记（上方已优先命中），不受影响。
  if (uaIsUA) return { mobile: false, smart: false };

  // 没有任何可用 UA 身份时才用尺寸兜底；小 CDE 窗口有误判风险，
  // 故只作最后兜底（真实客户端都会上报 UA/platform）。
  if (!hasPlatform) {
    mobile = w > 0 && w < 1100;
    if (mobile) return { mobile: true, smart: false };
  }
  // 只按画布尺寸判智慧屏。此前还按 display=Chromium 兜底成智慧屏，但 CDE 桌面
  // 原生客户端同样上报 display=Chromium（短 session-type 无浏览器 UA），大画布
  // 1920x1080 被误判成智慧屏 → isTv()=true → 白色圆圈光标 + 全屏（用户反馈
  // "CDE 窗口也显示白色圆圈"）。display 无法区分 CDE/智慧屏（都可能是 Chromium
  // HTML5 客户端），只有画布尺寸可靠：智慧屏 1280x720，CDE 桌面 1920x1080。
  const smart = w > 0 && h > 0 && w <= 1280 && h <= 720;
  return { mobile: false, smart };
}

function isChromiumClient(info) {
  return /^Chromium/i.test(String((info && info.display) || ''));
}

module.exports = { parseXpraClientInfo, classifyClient, isChromiumClient };
