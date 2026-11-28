#!/bin/bash
set -ex

: "${CATLINK_APP_ID:?CATLINK_APP_ID is required}"
export VITE_CATLINK_APP_ID="$CATLINK_APP_ID"

APP_APPIMAGE_DIR="./content/appimage"

mkdir -p "${APP_APPIMAGE_DIR}"

# LPTV 固定名来源（rchrome 专属，位于 lpk/appimage-source/lptv.AppImage，在
# content/ 之外 —— 不会被 lzc-cli 打进 LPK）：若存在则作为 CHROME_APPIMAGE
# 缺省值，避免 lzc-cli project release 重跑 build.sh 时因未继承 CHROME_APPIMAGE
# 而 wget 下载 Chrome 覆盖我们的 LPTV（2026-11-25 实测：release 后 content/appimage
# 变成 156M Chrome，LPK 内嵌非 LPTV → 需固定名兜底）。来源放 content/ 外是防止
# 它被一并打进 LPK（实测：source 在 content/appimage 内时 LPK 含两个 105M AppImage
# → 246M）。LPK 内固定名改为 LPTV.AppImage（不再是 Google-Chrome-stable-*），
# rim chrome_install.go 同步读这个 LPTV 名，客户端/包内看到的才是 LPTV。
LPTV_APPIMAGE_FIXED="./appimage-source/lptv.AppImage"
if [ -z "${CHROME_APPIMAGE:-}" ] && [ -f "$LPTV_APPIMAGE_FIXED" ]; then
  CHROME_APPIMAGE="$LPTV_APPIMAGE_FIXED"
  echo "使用固定名 LPTV AppImage：$CHROME_APPIMAGE"
fi

# 清掉历史 Chrome 固定名与旧 lptv.AppImage，统一用 LPTV.AppImage。
rm "${APP_APPIMAGE_DIR}"/Google-Chrome-stable-*.AppImage "${APP_APPIMAGE_DIR}"/lptv.AppImage "${APP_APPIMAGE_DIR}"/LPTV.AppImage 2>/dev/null || true
chmod 0755 "${APP_APPIMAGE_DIR}"

case "$CATLINK_APP_ID" in
  rwps)
    wget -O "${APP_APPIMAGE_DIR}/WPS-Office-CN_12.1.2.29183-x86_64.AppImage" \
      "http://dl.corp.linakesi.cn/cde/catlink-builder/wps/WPS-Office-CN_12.1.2.29183-x86_64.AppImage"
    chmod 0755 "${APP_APPIMAGE_DIR}"/*.AppImage
    ;;
  rchrome)
    # 支持本地 AppImage 覆盖（CHROME_APPIMAGE=<path>）：远端 wget 源不可达时，
    # 用本地 LPTV/其他 AppImage 顶替，产物名固定为 LPTV.AppImage（rim 同步读该名）。
    if [ -n "${CHROME_APPIMAGE:-}" ] && [ -f "$CHROME_APPIMAGE" ]; then
      echo "使用本地 LPTV AppImage：$CHROME_APPIMAGE"
      cp "$CHROME_APPIMAGE" "${APP_APPIMAGE_DIR}/LPTV.AppImage"
    else
      wget -O "${APP_APPIMAGE_DIR}/LPTV.AppImage" \
        "http://dl.corp.linakesi.cn/cde/catlink-builder/chrome/Google-Chrome-stable-157.0.8103.50-1-x86_64.AppImage"
    fi
    chmod 0755 "${APP_APPIMAGE_DIR}"/*.AppImage
    ;;
  rhybrid)
    # Hybrid 的 CDE 播放器需要"真正的 Chromium"：rim 以 --kiosk <url> 启动并渲染到
    # xpra 捕获窗口（findChromiumBinary → /lzcapp/var/apps/chrome/chrome）。不能复用
    # lptv.AppImage（那是 rchrome 的 Electron 播放器，加载自身 HOME_URL_BASE，不认
    # --kiosk <url>）。故从内网源拉取官方 Google Chrome（squashfs-root 含 chrome）。
    # 优先本地缓存 appimage-source/chrome.AppImage，避免每次构建重下 162MB。
    # 注：Chrome 157 在该 lzc-cde 容器内可正常运行（先前以为 SIGTRAP 崩溃，实为
    # nsenter -m 仅进 mount ns 导致 /proc/self/exe 解析失败的测试假象；全命名空间
    # 下 headless 与 :0 窗口均验证通过）。rim 端用 --user-data-dir 隔离实例并每次
    # 清空 profile，避免残留 singleton socket 导致启动即退。
    RHYBRID_CHROME="${RHYBRID_CHROME_APPIMAGE:-./appimage-source/chrome.AppImage}"
    if [ -f "$RHYBRID_CHROME" ]; then
      echo "使用本地 Google Chrome AppImage：$RHYBRID_CHROME"
      cp "$RHYBRID_CHROME" "${APP_APPIMAGE_DIR}/LPTV.AppImage"
    else
      wget -O "${APP_APPIMAGE_DIR}/LPTV.AppImage" \
        "http://dl.corp.linakesi.cn/cde/catlink-builder/chrome/Google-Chrome-stable-157.0.8103.50-1-x86_64.AppImage"
    fi
    chmod 0755 "${APP_APPIMAGE_DIR}"/*.AppImage
    ;;
esac

gcc ./drop/drop.c -lX11 -o ./content/drop

pushd ./rim/
go build -o ../content/rim
go build -o ../content/cde-supervisor ./cmd/cde-supervisor
popd

pushd ui
pnpm install
npx vite build --emptyOutDir --outDir ../content/web/
popd

# 懒猫智慧屏（tvos）没有 catlink 投射插件，无法走远程投射；改为直接提供
# 网页版播放器（复用 Android 的 iframe + 注入层），智慧屏浏览器可直接播放。
# UI 入口（ui/src/main.js）检测到智慧屏 UA 后会跳转到 /web/。
# 注意：播放器必须避开 /tv/，因为 /tv/ 被反代到央视频 TV 页（见 lzc-manifest.yml），
# 央视频的 SPA 路由需要保持原始路径 /tv/home?pid=…，加前缀会导致路由错乱。
rm -rf ./content/web/web
mkdir -p ./content/web/web
# 容忍不可读的杂散文件（root 所有/600 权限，如 PM5544.png），不让单个坏文件
# 中断整个构建：rsync 跳过读不了的项，其余照常复制。下游步骤（index.html 等
# 必需文件）会各自校验存在性，缺失会在此后的步骤显式报错。
rsync -a --ignore-errors ../web/. ./content/web/web/ 2>/dev/null || \
  cp -r ../web/. ./content/web/web/ 2>/dev/null || true
test -f ./content/web/web/index.html
# 入口 /catlink/ 由 catlink-wrap 包装页提供（浏览器地址栏保持 catlink 地址），
# 包装页 iframe 内的 xpra 反代改走 /xpra/；包装页只需 home-sky.webp/icon.png。
rm -rf ./content/web/catlink
mkdir -p ./content/web/catlink
cp ./content/web/web/catlink-wrap.html ./content/web/catlink/index.html
cp ./content/web/web/home-sky.webp ./content/web/catlink/home-sky.webp
cp ./content/web/web/icon.png ./content/web/catlink/icon.png
test -f ./content/web/catlink/index.html
# 智慧屏版：播放器页把央视频 TV 页放进同源 iframe（/tv/ 已反代，保持原始路径），
# 并先注册 Service Worker，把页面内对 *.yangshipin.cn 的 fetch/XHR 经同源
# /rim/yspapi 转发（这些接口没有 CORS 头，直接跨域必失败）。另外自动点掉
# 央视频的隐私同意弹窗（智慧屏用遥控器操作，避免被覆盖层挡住点不到）。
python3 - <<'PYEOF'
p = "./content/web/web/index.html"
s = open(p).read()
sw = """<script>window.__LPTV_YSP_BASE="";window.__LPTV_SW_READY=false;if("serviceWorker" in navigator){navigator.serviceWorker.register("/sw.js",{scope:"/"}).then(function(){return navigator.serviceWorker.ready}).then(function(){window.__LPTV_SW_READY=true}).catch(function(){window.__LPTV_SW_READY=true})}else{window.__LPTV_SW_READY=true}</script>
  <script>setInterval(function(){try{var f=document.getElementById("lptv-iframe");if(!f||!f.contentDocument)return;var b=f.contentDocument.querySelector(".winE-policy-close-b");if(b&&b.offsetParent!==null)b.click()}catch(e){}},1500)</script>
  """
s = s.replace('<script src="bridge.js"></script>', sw + '<script src="bridge.js"></script>')
open(p, "w").write(s)
PYEOF
cat > ./content/web/sw.js <<'SWEOF'
// 智慧屏版 LPTV 的 Service Worker：央视频页经 /ysp/ 同源反代后，页面内对
// capi/csapi/h5api 等 *.yangshipin.cn 的 fetch/XHR 会变成跨域请求，而这些接口
// 不返回 CORS 头 → 浏览器拦截 → 页面显示“网络异常”。这里把这类请求转发到
// 同源 /rim/yspapi，由 rim 在服务端请求并回传，绕开浏览器 CORS。
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (e) => {
  const req = e.request
  const url = new URL(req.url)
  if (url.origin === self.location.origin) {
    // 央视频页里的 SDK 用 js-cookie 以 domain=yangshipin.cn 写 nseqId/nrequest-id，
    // 在应用域名下写不进去 → getSdkData 的签名输入每次都是新值 → get_live_info 401。
    // 在 /tv/ 的 HTML 顶部注入 cookie 补丁，去掉 domain，让 cookie 落在应用域名。
    if (url.pathname.indexOf('/tv/') === 0 && req.mode === 'navigate') {
      e.respondWith(injectCookiePatch(req))
    }
    return
  }
  if (!/(^|\.)yangshipin\.cn$/.test(url.hostname)) return
  // 只代理 fetch/XHR（destination 为空）；脚本/图片/CSS 不需要 CORS，直接放行。
  if (req.destination !== '') return
  e.respondWith(proxy(req))
})
async function proxy(req) {
  const headers = {}
  req.headers.forEach((v, k) => { headers[k] = v })
  // 央视频播放鉴权把 Referer 纳入签名；部分浏览器在 SW 的 request.headers 里
  // 不暴露 referer，rim 会兜底成 yangshipin.cn → 签名不符 401。这里补上页面
  // 的 referrer（应用域名），与浏览器原始请求保持一致。
  if (!headers['referer']) headers['referer'] = req.referrer || (self.location.origin + '/')
  // h5access 的 /web/open/token 校验 Referer 必须是央视频站点；带应用域名会返回
  // data.code=-1 "no valid"，后续 auth/get_live_info 的签名就全部 10012 请求异常。
  try {
    const u = new URL(req.url)
    if (/(^|\.)h5access\.yangshipin\.cn$/.test(u.hostname)) headers['referer'] = 'https://www.yangshipin.cn/'
  } catch (e) {}
  // 2026-12-14 实测：player-api 的 auth/get_live_info 要求 Referer 和 Origin 都是
  // 央视频站点；且 get_live_info 需要 version 组 cookie（缺任一 → 401/10012）。
  // 应用域名会被服务端拒，故这里统一改成央视频站点，并补齐 version cookie。
  try {
    const u = new URL(req.url)
    if (/(^|\.)player-api\.yangshipin\.cn$/.test(u.hostname)) {
      headers['referer'] = 'https://www.yangshipin.cn/'
      headers['origin'] = 'https://www.yangshipin.cn'
      const vc = 'versionName=99.99.99; versionCode=999999; vplatform=109; platformVersion=Chrome; deviceModel=150; newLogin=1; pc_version=1.1.16; ysp_uinfo_pc='
      headers['cookie'] = headers['cookie'] ? headers['cookie'] + '; ' + vc : vc
    }
  } catch (e) {}
  const init = {
    method: req.method,
    headers: {
      'X-Ysp-Target': req.url,
      'X-Ysp-Headers': encodeURIComponent(JSON.stringify(headers)),
    },
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = await req.clone().arrayBuffer()
  }
  try {
    return await fetch('/rim/yspapi', init)
  } catch (err) {
    return new Response('', { status: 502 })
  }
}
// 去掉 SDK cookie 的 domain=yangshipin.cn，让 nseqId/nrequest-id 能落在应用域名。
// 不改变页面其它逻辑；HTML 不是 text/html 时原样返回。
async function injectCookiePatch(req) {
  const patch = '<script>(function(){var d=Object.getOwnPropertyDescriptor(Document.prototype,"cookie");' +
    'Object.defineProperty(document,"cookie",{configurable:true,get:function(){return d.get.call(this)},' +
    'set:function(v){d.set.call(this,String(v).replace(/;\\s*domain=\\.?yangshipin\\.cn/i,""))}})})()</script>'
  try {
    const r = await fetch(req)
    const ct = r.headers.get('content-type') || ''
    if (ct.indexOf('text/html') < 0) return r
    let t = await r.text()
    const head = t.search(/<head(\\s|>)/i)
    if (head >= 0) {
      const end = t.indexOf('>', head)
      if (end >= 0) t = t.slice(0, end + 1) + patch + t.slice(end + 1)
    }
    const h = new Headers(r.headers)
    h.delete('content-length')
    return new Response(t, { status: r.status, statusText: r.statusText, headers: h })
  } catch (err) {
    return fetch(req)
  }
}
SWEOF
