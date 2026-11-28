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

// 智慧屏（HDMI 直连的电视 Chromium，UA 含 LazyCatTvOsClient / lazycattvos）与
// CDE 桌面统一走 /catlink/（catlink-wrap 包装页）→ /xpra/ xpra 链路观看容器内
// Electron 窗口。入口地址保持 catlink 路径，兼容旧 /web/catlink-wrap.html 直达；
// 纯 Web 播放器 /web/ 仍保留（Android/调试用）。
const isSmartClient = /LazyCatTvOsClient|Lazycat_ContentView|lazycattvos/i.test(navigator.userAgent)
if (!params.has('setting')) {
  window.location.replace('/catlink/')
} else {
  createApp(App).mount('#app')
}
