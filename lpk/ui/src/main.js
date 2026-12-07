import { createApp } from 'vue'
import './style.css'
import App from './App.vue'
import { installRimFetchGuard } from './rimApi'

installRimFetchGuard()

// 智慧屏：页面内所有光标统一为"浏览器默认光标"（遥控指针），避免 DOM 光标（默认
// 箭头 / cursor:pointer 手型）覆盖白色圆圈。仅智慧屏 UA 生效，CDE/桌面保持系统鼠标
// 指针。远程 xpra 客户端的权威处理在 web/catlink-wrap.html 的 installTvCursor；此处
// 是设置页自己的文档，同样用 cursor:default —— 与智慧屏默认光标（窗口外显示的圆圈）
// 是同一颗系统光标，大小/样式完全一致，且不依赖 data-URI 光标图支持。
if (/LazyCatTvOsClient|Lazycat_ContentView/i.test(navigator.userAgent)) {
  const st = document.createElement('style')
  st.textContent = 'html,html *{cursor:url("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAwUlEQVR42u2XQRKDMAhFA+Oh8QTh1rhx0VpBIFHTmfytAg/E+C1l6mVBIoaMaxxNtkQLi0hVuwEIg0CPwicgqxcEosU/kv9IuY+zAGQUZms3TuJUCPQs2qEbNhaQlSlReNNlVya4NccxMA3ggUBHIk4CcI+xUeNBdzkFvKl7dzyWlzUBhgfo8RY8d4JlcuFdXbTCP/YtWCxTISJVRGrQ6Xx5CMs/WI+AFaNhHc9kuCf+S0c0hCeMuuI1sCtj/BdMTW1poasj/L1HEwAAAABJRU5ErkJggg==") 16 16, default!important}'
  document.head.appendChild(st)
}

const params = new URLSearchParams(window.location.search)

// 智慧屏（HDMI 直连的电视 Chromium，UA 含 LazyCatTvOsClient / lazycattvos）：
// 直接走 /web/ 纯 Web 播放器 —— 智慧屏浏览器本地 MSE 解码，无需容器 Chromium
// （lzc-cde 镜像不含 Chromium 二进制，xpra 链路因此无画面）。央视频接口经 Service
// Worker 转发到 /rim/yspapi（rim 服务端转发，绕开浏览器 CORS/401，2026-11-25 实测
// 401 由此解决）。
// CDE 桌面：仍经 /catlink/ xpra 链路观看 rim 管理的容器 Chromium 窗口。
const isSmartClient = /LazyCatTvOsClient|Lazycat_ContentView|lazycattvos/i.test(navigator.userAgent)
if (!params.has('setting')) {
  if (isSmartClient) {
    window.location.replace('/web/?smart_mode=1')
  } else {
    window.location.replace('/web/catlink-wrap.html')
  }
} else {
  createApp(App).mount('#app')
}
