#!/bin/bash
# launch_chrome.sh — rchrome 包启动 LPTV（Electron 单 AppImage YSP壳）。
#
# 本文件会被 rim（chrome_install.go）写成 /lzcapp/var/apps/chrome/AppRun.wrapper，
# 由 start_default_app.sh 经 start-child-after-connect 执行 —— 即本包实际的
# 应用启动入口。
#
# 移植自 lptv 项目的 launch_lptv.sh（经 lzc-cde 真实 LPTV 部署反复验证）：
#   * electron-builder 的 AppRun 用「第一个参数」探测 AppDir；run.sh/launch 链
#     首个参数是 --no-sandbox → 不显式 export APPDIR 时 BIN 解析成 /lptv
#     直接 "No such file or directory" → LPTV 永不启动 → 无窗口 → 投射失败。
#     故必须 export APPDIR（下方 launch_rim_copy/launch_self_extract）。
#   * DISPLAY 检测：宿主/run.sh 可能把 DISPLAY 设成 :100（无对应 X server），
#     Electron 连不上显示直接退出（"Missing X server or $DISPLAY"）。
#     从 /run/xpra/<n>/socket 反推真实 display。
#   * 渲染参数：硬件 present 是否可用需 drmSetMaster 实测；可用才注入
#     --use-angle=gl + 零拷贝（DMA-BUF 硬件 present），否则走标准软件合成
#     （与 rchrome 一致，规避几何撕裂）。
#   * 幂等：xpra 的 start-child-after-connect 与 rim 可能都拉起本脚本，
#     已有实例在跑直接退出，避免同一 App 开两个窗口。
#   * 自解包兜底：rim 未安装/半途失败时，自己把 AppImage 解包再跑，带哨兵
#     防「只有 AppRun 的半棵树」被反复复用。
set -e

CONTENT=/lzcapp/pkg/content
# rchrome 的 rim（chrome_install.go）把 AppImage 解包到 /lzcapp/var/apps/chrome。
RIM_APPS=/lzcapp/var/apps/chrome
# 自解包兜底目录（rim 安装缺失/失败时）。
SELF_EXTRACT=/lzcapp/var/chrome/app
# 哨兵：LPTV AppDir 最底层的应用资源文件，解包必须完整才会出现。
SENTINEL="resources/frontend/inject.js"

# 包内 AppImage：rchrome 固定名 Google-Chrome-stable-<ver>-x86_64.AppImage，
# 不写死文件名（LPK 内按前缀/通配匹配）。
shopt -s nullglob
_APPIMG=( "$CONTENT/appimage/"*.AppImage )
APPIMAGE="${_APPIMG[0]:-}"
unset _APPIMG
[ -n "$APPIMAGE" ] || APPIMAGE="$CONTENT/appimage/Google-Chrome-stable-157.0.8103.50-1-x86_64.AppImage"

# xpra 是本容器唯一的 X server，display 号看 /run/xpra/<n>/socket。
if [ -z "${LPTV_DISPLAY:-}" ]; then
    for d in /run/xpra/*/socket; do
        [ -e "$d" ] || continue
        LPTV_DISPLAY=":${d#/run/xpra/}"; LPTV_DISPLAY="${LPTV_DISPLAY%%/*}"
        break
    done
fi
export DISPLAY="${LPTV_DISPLAY:-:0}"

# ---- 幂等 ------------------------------------------------------------------
PID_FILE=/tmp/catlink/lptv.pid
mkdir -p /tmp/catlink 2>/dev/null || true
if [ -f "$PID_FILE" ]; then
    OLD_PID="$(cat "$PID_FILE" 2>/dev/null || echo "")"
    if [ -n "$OLD_PID" ] && [ -d "/proc/$OLD_PID" ]; then
        ST="$(awk "{print \$3}" "/proc/$OLD_PID/stat" 2>/dev/null || echo "")"
        CM="$(cat "/proc/$OLD_PID/cmdline" 2>/dev/null | tr "\000" " " || echo "")"
        if [ "$ST" != "Z" ] && echo "$CM" | grep -qE "app\.asar|lptv"; then
            echo "[launch_chrome] 已有实例在运行 pid=$OLD_PID，跳过重复启动" >&2
            exit 0
        fi
    fi
    rm -f "$PID_FILE"
fi
printf '%s\n' "$$" > "$PID_FILE"

# ---- 渲染/性能参数 -----------------------------------------------------------
hw_present_available() {
    python3 - <<'PY' 2>/dev/null
import ctypes, os, sys
try:
    libdrm = ctypes.CDLL("libdrm.so.2")
    fd = os.open('/dev/dri/card0', os.O_RDWR)
    r = libdrm.drmSetMaster(ctypes.c_int(fd))
    os.close(fd)
    sys.exit(0 if r == 0 else 1)
except Exception:
    sys.exit(1)
PY
}

build_lptv_args() {
    LPTV_ARGS=(--no-sandbox --disable-dev-shm-usage)
    # Xdummy 虚拟屏（xvfb=Xdummy）下 Chromium 的 --use-angle=gl/零拷贝/DMA-BUF
    # 都走软件合成，注入反而撕裂（几何碎片化，lptv 实测：无条件注入零拷贝是
    # 撕裂根因）。对齐 lptv 软路径：不注入任何 GPU/零拷贝参数 → 标准软件 present
    # → 规避撕裂。硬编在编码侧（video-encoders=gstreamer vaapih264enc），
    # 与渲染参数无关，流畅/清晰不受影响。若日后换真 Xorg modesetting（硬件
    # present），再按 hw_present_available 加回 --use-angle=gl + 零拷贝。
    echo "[launch_chrome] Xdummy 软件合成（不注入 GPU/零拷贝，规避撕裂）" >&2
}

launch_rim_copy() {
    if [ -x "$RIM_APPS/AppRun" ] && [ -f "$RIM_APPS/$SENTINEL" ]; then
        echo "[launch_chrome] 使用 rim 安装的 LPTV 副本：$RIM_APPS/AppRun" >&2
        export APPDIR="$RIM_APPS"
        build_lptv_args
        exec "$RIM_APPS/AppRun" "${LPTV_ARGS[@]}"
    fi
    return 1
}

do_extract() {
    if [ ! -x "$APPIMAGE" ]; then
        echo "[launch_chrome] AppImage 缺失: $APPIMAGE" >&2
        return 1
    fi
    MARKER="$SELF_EXTRACT/.lptv-appimage-mtime"
    MTIME="$(stat -c %Y "$APPIMAGE" 2>/dev/null || echo 0)"
    if [ -x "$SELF_EXTRACT/AppRun" ] && [ -f "$SELF_EXTRACT/$SENTINEL" ] \
       && [ "$(cat "$MARKER" 2>/dev/null || echo 0)" = "$MTIME" ]; then
        return 0
    fi
    echo "[launch_chrome] 解包 AppImage → $SELF_EXTRACT (mtime=$MTIME)" >&2
    rm -rf "$SELF_EXTRACT"
    TMP="$(mktemp -d /tmp/lptv.XXXXXX)"
    ( cd "$TMP" && "$APPIMAGE" --appimage-extract >/dev/null 2>&1 ) || true
    if [ ! -f "$TMP/squashfs-root/$SENTINEL" ]; then
        echo "[launch_chrome] AppImage 解包不完整，放弃本次启动" >&2
        rm -rf "$TMP" "$SELF_EXTRACT"
        return 1
    fi
    mkdir -p "$(dirname "$SELF_EXTRACT")"
    mv "$TMP/squashfs-root" "$SELF_EXTRACT"
    printf '%s\n' "$MTIME" > "$SELF_EXTRACT/.lptv-appimage-mtime"
    rm -rf "$TMP"
    return 0
}

# --prewarm：容器启动时后台预热解包，客户端连接后启动零等待。
if [ "${LPTV_PREWARM:-0}" = "1" ]; then
    do_extract && echo "[launch_chrome] 预热解包完成: $SELF_EXTRACT" >&2 || echo "[launch_chrome] 预热解包失败（不影响正常启动）" >&2
    exit 0
fi

launch_self_extract() {
    if do_extract; then
        export APPDIR="$SELF_EXTRACT"
        build_lptv_args
        exec "$SELF_EXTRACT/AppRun" "${LPTV_ARGS[@]}"
    fi
    return 1
}

# 清理残留的 Chromium 单实例锁: 容器重启后 PID 复用（例如上次实例也是 PID 203）
# 会让 Electron 把 SingletonLock 里的 hostname-PID 当成另一个活实例，直接
# app.quit() —— 日志只打印 userData/GPU 两行，没有任何 boot 日志，表现为
# 首连启动 2s 后 terminated、无窗口、客户端反复"正在重连"。
# launch_chrome 走到这里说明 PID 文件里的实例已不在，删除锁是安全的。
for d in /lzcapp/var/.config/LPTV/instance-*; do
    [ -d "$d" ] || continue
    rm -f "$d/SingletonLock" "$d/SingletonSocket" "$d/SingletonCookie"
done

launch_rim_copy || launch_self_extract

echo "[launch_chrome] 两条启动路径都不可用" >&2
exit 1
