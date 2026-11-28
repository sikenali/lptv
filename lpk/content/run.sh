#!/bin/bash

set -ex

## uinput is a host-kernel module. Loading it here keeps the container usable
## on hosts that expose the device node but have not loaded the module yet.
#if command -v modprobe >/dev/null 2>&1; then
#    modprobe uinput || echo "warning: unable to load uinput; Xpra may use XTest" >&2
#else
#    echo "warning: modprobe is unavailable; Xpra may use XTest" >&2
#fi

case "${CATLINK_APP_ID:-}" in
    rwx|rwps|rchrome) ;;
    *) echo "CATLINK_APP_ID must be rwx, rwps, or rchrome" >&2; exit 1 ;;
esac

# ---- LPTV（本包 AppImage 是 Electron）任务栏/窗口图标 ----
# 移植自 lptv 包 run.sh：把 LPTV 猫图标铺到 hicolor 主题，任务栏按
# <appid>/WM_CLASS 查图标（LPTV 窗口 WM_CLASS 候选：rchrome/chrome/rlptv/lptv/default，
# 全尺寸覆盖不漏 16/32/64/512），并设 CATLINK_ICON_APP_ID/CATLINK_MAIN_ICON 让
# catlink 主进程把图标挂到 X11 窗口。
if [ "$CATLINK_APP_ID" = "rchrome" ]; then
    LPTV_ICON_NAMES="rchrome chrome rlptv lptv default"
    for px in 16 24 32 48 64 128 256 512; do
        [ -f "/lzcapp/pkg/content/icons/lptv-${px}.png" ] || continue
        mkdir -p "/usr/share/icons/hicolor/${px}x${px}/apps"
        for n in $LPTV_ICON_NAMES; do
            cp -f "/lzcapp/pkg/content/icons/lptv-${px}.png" "/usr/share/icons/hicolor/${px}x${px}/apps/$n.png"
        done
    done
    # 清微信残留图标（骨架 CDE 自带 wechat 会盖住 LPTV）
    for px in 16 24 32 48 64 128 256 512; do
        rm -f "/usr/share/icons/hicolor/${px}x${px}/apps/wechat.png" \
              "/usr/share/icons/hicolor/${px}x${px}/apps/WeChat.png" \
              "/usr/share/icons/hicolor/${px}x${px}/apps/weixin.png" 2>/dev/null || true
    done
    command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -f /usr/share/icons/hicolor 2>/dev/null || true

    # 确保 python3 + libX11 可用：LPTV main.js 用 getNativeWindowHandle()+write_netwm_icon.py
    # （ctypes+libX11 XChangeProperty）直写 _NET_WM_ICON，与真 Chrome 行为一致。
    # 缺 python3/libX11 时直写失败 → 退 windowicon 补丁兜底。
    if ! command -v python3 >/dev/null 2>&1; then
        echo "[run.sh] python3 缺失，尝试安装" >&2
        (apt-get update -qq 2>/dev/null && apt-get install -y -qq python3 2>/dev/null) || true
    fi
    _py_ok=0; _x11_ok=0
    command -v python3 >/dev/null 2>&1 && _py_ok=1
    python3 -c 'import ctypes; ctypes.CDLL("libX11.so.6")' >/dev/null 2>&1 && _x11_ok=1
    echo "[run.sh] _NET_WM_ICON 直写依赖: python3=$_py_ok libX11=$_x11_ok" >&2
    [ "$_py_ok" = 1 ] && [ "$_x11_ok" = 1 ] \
        && echo "[run.sh] _NET_WM_ICON 直写就绪（python3+libX11）" >&2 \
        || echo "[run.sh] 警告：python3/libX11 不完整，_NET_WM_ICON 直写将失败（依赖 windowicon 补丁兜底）" >&2

    # catlink normalizeContext() 标准图标路径；CATLINK_MAIN_ICON 写 PNG 给 macOS Dock
    # / Linux xpra 兜底（windowicon.py 补丁见下方）。
    export CATLINK_ICON_APP_ID=rchrome
    STDCOOL_ICON="/lzcapp/pkg/content/static/icon/apps/rchrome.png"
    if [ -f "$STDCOOL_ICON" ]; then
        export CATLINK_MAIN_ICON="$STDCOOL_ICON"
        echo "[run.sh] 标准静态图标路径：$STDCOOL_ICON → CATLINK_MAIN_ICON" >&2
    else
        echo "[run.sh] 警告：未找到 $STDCOOL_ICON" >&2
    fi

    # 把 LPTV 图标复制到 catlink 客户端 static/icon/apps/（若客户端在容器内），
    # normalizeContext 先命中 rchrome.png = LPTV logo；找不到则回退窗口图标补丁。
    LPTV_ICON_SRC="/lzcapp/pkg/content/static/icon/apps/rchrome.png"
    if [ -f "$LPTV_ICON_SRC" ]; then
        _catlink_roots="$(command -v catlink 2>/dev/null || true)"
        _catlink_roots="$_catlink_roots $(find "$HOME/.local/share/catlink" /lzcapp/var/.local/share/catlink -maxdepth 3 -name catlink -type f 2>/dev/null | head -5)"
        _catlink_roots="$_catlink_roots $(find /opt /usr/local/bin /usr/bin -maxdepth 4 -name catlink -type f 2>/dev/null | head -5)"
        _installed=0
        for _cb in $_catlink_roots; do
            [ -n "$_cb" ] || continue
            _root="$(dirname "$_cb")"
            [ -d "$_root" ] || continue
            _icon_dir="$_root/static/icon/apps"
            mkdir -p "$_icon_dir" 2>/dev/null || continue
            cp -f "$LPTV_ICON_SRC" "$_icon_dir/rchrome.png" 2>/dev/null || continue
            cp -f "$LPTV_ICON_SRC" "$_icon_dir/rlptv.png" 2>/dev/null || continue
            echo "[run.sh] 已复制 LPTV 图标到 catlink 客户端 static/icon/apps/：$_icon_dir" >&2
            _installed=1
        done
        [ "$_installed" = "1" ] || echo "[run.sh] 提示：容器内未定位 catlink 客户端二进制（可能在设备侧），依赖 content/static + web/static 路径" >&2
    fi
fi

WECHAT_OLD_ROOT=/lzcapp/var/wechat
WECHAT_ROOT=/lzcapp/var/apps/wechat

# 兼容历史路径：/lzcapp/var/wechat -> /lzcapp/var/apps/wechat
if [ -d "$WECHAT_OLD_ROOT" ] && [ ! -d "$WECHAT_ROOT" ]; then
    mkdir -p /lzcapp/var/apps
    mv "$WECHAT_OLD_ROOT" "$WECHAT_ROOT"
fi

# Make fonts mounted by the LPK immediately visible to GTK/Qt applications.
fc-cache -f

QT_SHORTCUTS_DIR="$HOME/shortcuts"
if [ ! -d "$QT_SHORTCUTS_DIR" ]; then
    mkdir -p "$QT_SHORTCUTS_DIR"
fi
if [ ! -e "$QT_SHORTCUTS_DIR/本地保存" ] && [ ! -L "$QT_SHORTCUTS_DIR/本地保存" ]; then
    ln -s /lzcapp/clientfs "$QT_SHORTCUTS_DIR/本地保存"
fi
if [ ! -e "$QT_SHORTCUTS_DIR/懒猫网盘" ] && [ ! -L "$QT_SHORTCUTS_DIR/懒猫网盘" ]; then
    ln -s /lzcapp/document "$QT_SHORTCUTS_DIR/懒猫网盘"
fi
if [ ! -e "$QT_SHORTCUTS_DIR/外接磁盘" ] && [ ! -L "$QT_SHORTCUTS_DIR/外接磁盘" ]; then
    ln -s /lzcapp/media "$QT_SHORTCUTS_DIR/外接磁盘"
fi

GTK_BOOKMARK=$HOME/.config/gtk-3.0/bookmarks
install -D /lzcapp/pkg/content/gtk-bookmark "$GTK_BOOKMARK"
QT_BOOKMARK=$HOME/.config/QtProject.conf
install -D /lzcapp/pkg/content/qt-bookmark.ini "$QT_BOOKMARK"
export QT_QPA_PLATFORMTHEME=gtk3

export XPRA_SCALING=false
export XPRA_DOWNSCALE=false
export XPRA_TEXT_USE_VIDEO=true
export XPRA_MIN_VIDEO_FPS=0
export XPRA_ENCODING_STRICT_MODE=true
export XPRA_DEFAULT_CONTENT_TYPE=video
export XPRA_CLIPBOARD_REMOTE_TIMEOUT=5000
# xpra info 默认 FULL_INFO=1 会省略 client.*.session-type-full / platform，
# 导致 Electron 无法按 UA 区分智慧屏与 CDE 桌面客户端，只能退回按画布尺寸
# 判定；多客户端共享会话（sharing=yes）时 ui-driver 随输入在两端切换，
# 窗口会在 1280x720 ↔ 1707x825 反复跳动。设为 2 让 xpra info 带上完整 UA。
export XPRA_FULL_INFO=2

RIM_CONFIG=/lzcapp/var/.config/rim.json
read_rim_bool() {
    python3 - "$RIM_CONFIG" "$1" "$2" <<'PY'
import json
import sys
path, key, default = sys.argv[1:]
try:
    with open(path, encoding="utf-8") as f:
        value = json.load(f).get(key, default == "1")
except Exception:
    value = default == "1"
print("1" if bool(value) else "0")
PY
}

export CATLINK_IM_ENHANCED_MODE=0
export CATLINK_IM_CURSOR_ENHANCED_MODE=0
export CATLINK_VIDEO_ALPHA_FIX=0
if [ "$CATLINK_APP_ID" = "rwps" ] || [ "$CATLINK_APP_ID" = "rchrome" ]; then
    export CATLINK_IM_ENHANCED_MODE=1
    export CATLINK_IM_CURSOR_ENHANCED_MODE="$(read_rim_bool im_cursor_enhanced_mode $([ "$CATLINK_APP_ID" = "rwps" ] && echo 1 || echo 0))"
fi
if [ "$CATLINK_APP_ID" = "rchrome" ]; then
    export CATLINK_VIDEO_ALPHA_FIX="$(read_rim_bool disable_partial_transparency_for_performance 1)"
    # LPTV（本包 AppImage 是 Electron）默认软件合成：Xdummy 无 EGL，Chromium
    # 自动探测 GPU 时常见 "Exiting GPU process due to errors during initialization"，
    # 极端情况下主进程在首连阶段直接退出 → xpra 不再重启子进程 → 客户端永远
    # "正在重连"。软件合成已验证稳定；VA-API 视频硬解走独立路径不受影响。
    # 需要实验硬件合成时在 rim.json 里显式设 chrome_hardware_acceleration_opt_in=1。
    export CATLINK_CHROME_HARDWARE_ACCELERATION="$(read_rim_bool chrome_hardware_acceleration_opt_in 0)"
fi

current_user="${USER:-${LOGNAME:-$(id -un 2>/dev/null || true)}}"
if [ -z "$current_user" ]; then current_user="$(getent passwd "$(id -u)" | cut -d: -f1)"; fi
export USER="$current_user"
export LOGNAME="$current_user"

if [ "$CATLINK_APP_ID" = "rchrome" ]; then
    CHROME_OLD_CACHE_DIR=/lzcapp/var/.cache/google-chrome
    CHROME_CACHE_HOME=/lzcapp/cache
    CHROME_CACHE_DIR=$CHROME_CACHE_HOME/google-chrome
    if mkdir -p "$CHROME_CACHE_HOME" && [ -d "$CHROME_CACHE_HOME" ] && [ -x "$CHROME_CACHE_HOME" ] && [ -w "$CHROME_CACHE_HOME" ]; then
        if [ -d "$CHROME_OLD_CACHE_DIR" ]; then
            if [ ! -e "$CHROME_CACHE_DIR" ]; then
                if ! mv "$CHROME_OLD_CACHE_DIR" "$CHROME_CACHE_DIR"; then
                    echo "warning: failed to migrate Chrome cache to $CHROME_CACHE_DIR" >&2
                fi
            elif ! rm -rf -- "$CHROME_OLD_CACHE_DIR"; then
                echo "warning: failed to remove stale Chrome cache at $CHROME_OLD_CACHE_DIR" >&2
            fi
        fi
        export XDG_CACHE_HOME="$CHROME_CACHE_HOME"
    else
        echo "warning: $CHROME_CACHE_HOME is unavailable; using the default Chrome cache" >&2
        unset XDG_CACHE_HOME
    fi

    CHROME_FALLBACK_DOWNLOAD_DIR=/lzcapp/var/Downloads
    CHROME_CLOUD_DOWNLOAD_DIR=/lzcapp/document/Downloads
    export CATLINK_CHROME_DEFAULT_DOWNLOAD_DIR="$CHROME_FALLBACK_DOWNLOAD_DIR"

    if [ ! -d "$CHROME_FALLBACK_DOWNLOAD_DIR" ] && ! mkdir -p "$CHROME_FALLBACK_DOWNLOAD_DIR" 2>/dev/null; then
        echo "warning: failed to prepare Chrome fallback download directory at $CHROME_FALLBACK_DOWNLOAD_DIR" >&2
    fi

    if [ -d /lzcapp/document ] && [ -x /lzcapp/document ]; then
        if [ ! -e "$CHROME_CLOUD_DOWNLOAD_DIR" ]; then
            mkdir "$CHROME_CLOUD_DOWNLOAD_DIR" 2>/dev/null || true
        fi
        if [ -d "$CHROME_CLOUD_DOWNLOAD_DIR" ] && [ -x "$CHROME_CLOUD_DOWNLOAD_DIR" ] && [ -w "$CHROME_CLOUD_DOWNLOAD_DIR" ]; then
            export CATLINK_CHROME_DEFAULT_DOWNLOAD_DIR="$CHROME_CLOUD_DOWNLOAD_DIR"
        else
            echo "warning: Chrome cloud download directory is unavailable; using $CHROME_FALLBACK_DOWNLOAD_DIR" >&2
        fi
    else
        echo "warning: /lzcapp/document is unavailable; using $CHROME_FALLBACK_DOWNLOAD_DIR" >&2
    fi
fi

# avoid chromium detect as "browser"
rm -rf /etc/xpra/content-*/

#export XPRA_ALPHA=false
export XPRA_USER_CONF_DIRS=/tmp/catlink/
export CATLINK_RESTORE_ACTIVE_TRANSIENT_ON_UNMAP="${CATLINK_RESTORE_ACTIVE_TRANSIENT_ON_UNMAP:-1}"
install -D /lzcapp/pkg/content/90_lzc.conf /tmp/catlink/xpra.conf

# HTML5 客户端播放稳定性：不再使用 xpra "stream" 连续流模式。
# 实测 stream + vah264lpenc 在客户端画布/窗口尺寸变化时会被
# update_window_dimensions 反复 stop/start 管线，每次重启都要重新协商
# profile/keyframe；客户端一旦解码失败就停止 ack，server 端 client-latency
# 从 100ms 涨到 10s+、damage.fps 掉到 0，包装页永远“正在重连”。
# damage 逐帧编码每帧自带完整解码语义，不依赖长管线生命周期；硬编
# vah264lpenc 在 damage 下仍能到 ~25fps，稳定性优先。
export XPRA_STREAM_MODE=none

# VA-API 硬编可用性探测：90_lzc.conf 只留 gstreamer(硬编)+vpx，因为 xpra 6.5
# 的打分里 gstreamer spec(speed=20)永远输给 x264——只要列表里有 x264 就永远
# 选软编。反过来，硬编不可用（无 /dev/dri、驱动缺失、vainfo 不可用）时也必须
# 把 x264 加回来：否则 gstreamer 硬编 spec 起不来会退到 PNG/RGB 整窗编码，
# 比 x264 软编更卡。探测 H.264 编码入口点（High/Main + EncSlice）。
if [ "$CATLINK_APP_ID" = "rchrome" ]; then
    if command -v vainfo >/dev/null 2>&1 && \
       vainfo 2>/dev/null | grep -qE 'VAProfileH264(High|Main).*VAEntrypointEncSlice'; then
        echo "[run.sh] VA-API H.264 硬编可用 → xpra gstreamer(硬编),vpx（damage 模式）" >&2
    else
        sed -i 's/^video-encoders.*/video-encoders = x264,vpx/' /tmp/catlink/xpra.conf 2>/dev/null || true
        echo "[run.sh] VA-API H.264 硬编不可用 → xpra 回退 x264,vpx" >&2
    fi
fi

# VA-API H.264 硬编选择。实测(2026-12-09) vah264lpenc(低功耗) 吞吐 83.6M px/s、
# batch.delay 18ms、无 pipeline 错误/撕裂 → 平滑。而 2026-12-11 实测 vaapih264enc
# (标准主档) 在 libgstvaapi.so 里 SEGFAULT(encoder:src 线程，dmesg 可见
# "encoder:src segfault in libgstvaapi.so")，直接把整个 xpra 带崩 → 7890 关闭 → 502。
# vah264enc(新 va 插件) 在 xpra 6.5 管线里报 "erroneous pipeline: syntax error"。
# 故：保留 vah264lpenc(稳定+平滑)，注释 vah264enc(syntax error) 与 vaapih264enc(segfault)。
GST_ENC=/usr/lib/python3/dist-packages/xpra/codecs/gstreamer/encoder.py
if [ -f "$GST_ENC" ]; then
    sed -i -e 's/^        # *add("vah264lpenc"/        add("vah264lpenc"/' \
           -e 's/^        add("vah264enc"/        # add("vah264enc"/' \
           -e 's/^        add("vaapih264enc"/        # add("vaapih264enc"/' "$GST_ENC" 2>/dev/null || true
    echo "[run.sh] VA-API 硬编: 启用 vah264lpenc, 禁用 vah264enc/vaapih264enc" >&2
fi

# 修复 xpra gstreamer stream 管线 bug：get_element_str 把 Gst 枚举对象直接
# f-string 成 "<enum GST_FORMAT_TIME of type Gst.Format>"，parse_launch 无法解析
# → "erroneous pipeline: syntax error"（could not set property "format" in
# "appsrc"）。转成 value_nick（"time"）即可。幂等：仅当未打补丁时应用。
GST_COMMON=/usr/lib/python3/dist-packages/xpra/gstreamer/common.py
if [ -f "$GST_COMMON" ] && ! grep -q "value_nick" "$GST_COMMON"; then
    python3 - "$GST_COMMON" <<'PYEOF' || echo "[run.sh] get_element_str 补丁失败" >&2
import sys
p = sys.argv[1]
src = open(p).read()
old = '''def get_element_str(element: str, eopts=None) -> str:
    s = element
    if eopts:
        s += " " + " ".join(f"{k}={v}" for k, v in eopts.items())
    return s'''
new = '''def get_element_str(element: str, eopts=None) -> str:
    s = element
    if eopts:
        def _v(v):
            # Gst 枚举对象(如 Gst.Format.TIME)必须转成 value_nick("time")，
            # 否则 f-string 产生 "<enum GST_FORMAT_TIME of type Gst.Format>"，
            # gst.parse_launch 报 syntax error。布尔/数值/字符串原样返回。
            if hasattr(v, "value_nick"):
                return v.value_nick
            return v
        s += " " + " ".join(f"{k}={_v(v)}" for k, v in eopts.items())
    return s'''
if old in src and "value_nick" not in src:
    open(p, "w").write(src.replace(old, new))
    print("[run.sh] patched get_element_str: Gst enum -> value_nick")
else:
    print("[run.sh] get_element_str 已打过补丁或未找到，跳过")
PYEOF
fi

# 修复 xpra gstreamer 编码器不标注关键帧：on_new_sample 从不设置 type="IDR"，
# 客户端把首帧当 delta → WebCodecs 报 "A key frame is required after
# configure() or flush()"（2026-12-10 实测，stream 模式主界面进不去）。
# 必须同时补两条编码路径：
#   encoder.py   —— damage 模式的视频编码（xpra/codecs/gstreamer/encoder.py）
#   capture.py   —— stream 模式连续视频流（xpra/codecs/gstreamer/capture.py）
# 旧补丁只改了 encoder.py，stream 模式走的 CaptureAndEncode 完全没被标注。
# 关键帧判定不依赖 Gst.BufferFlags.DELTA_UNIT（VA-API 低功耗编码器该标志
# 不可靠），而是直接扫描 H.264 Annex B 码流里的 IDR slice NAL(type 5)；
# 标志只作为快速路径。幂等：检测到 _lptv_has_idr 即跳过。
GST_CAP=/usr/lib/python3/dist-packages/xpra/codecs/gstreamer/capture.py
if [ -f "$GST_ENC" ] || [ -f "$GST_CAP" ]; then
    python3 - "$GST_ENC" "$GST_CAP" <<'PYEOF' || echo "[run.sh] on_new_sample IDR 补丁失败" >&2
import os
import sys

helper = '''def _lptv_has_idr(data) -> bool:
    """Return True if H.264 Annex B data contains an IDR slice NAL unit."""
    if not data:
        return False
    n = len(data)
    i = 0
    while i + 3 < n:
        if data[i] == 0 and data[i + 1] == 0:
            if data[i + 2] == 1:
                sc = i + 3
            elif data[i + 3] == 1:
                sc = i + 4
            else:
                i += 1
                continue
            if sc < n and (data[sc] & 0x1F) == 5:
                return True
            i = sc + 1
            continue
        i += 1
    return False'''

enc_orig = '''            client_info["frame"] = self.frames
            self.frames += 1
            pts = normv(buf.pts)'''
enc_old = '''            client_info["frame"] = self.frames
            self.frames += 1
            if not (buf.get_flags() & import_gst().BufferFlags.DELTA_UNIT):
                client_info["type"] = "IDR"
            pts = normv(buf.pts)'''
enc_new = '''            client_info["frame"] = self.frames
            self.frames += 1
            _lptv_key = not (buf.get_flags() & import_gst().BufferFlags.DELTA_UNIT)
            if not _lptv_key and self.encoding == "h264":
                _lptv_key = _lptv_has_idr(data)
            if _lptv_key:
                client_info["type"] = "IDR"
            pts = normv(buf.pts)'''

cap_orig = '''            self.frames += 1
            client_info = self.extra_client_info
            client_info["frame"] = self.frames
            client_info["csc"] = CSC_ALIAS.get(self.pixel_format, self.pixel_format)'''
cap_new = '''            self.frames += 1
            client_info = self.extra_client_info
            client_info["frame"] = self.frames
            _lptv_key = not (buf.get_flags() & import_gst().BufferFlags.DELTA_UNIT)
            if not _lptv_key and self.encoding == "h264":
                _lptv_key = _lptv_has_idr(data)
            if _lptv_key:
                client_info["type"] = "IDR"
            client_info["csc"] = CSC_ALIAS.get(self.pixel_format, self.pixel_format)'''


def patch(path, anchor, orig, old, new):
    if not os.path.isfile(path):
        print(f"[run.sh] {path} 不存在，跳过")
        return
    src = open(path).read()
    if "_lptv_has_idr" in src:
        print(f"[run.sh] {path} 已打过关键帧补丁，跳过")
        return
    if anchor not in src:
        print(f"[run.sh] {path} 未找到锚点 {anchor!r}，跳过")
        return
    src = src.replace(anchor, helper.strip() + "\n\n\n" + anchor, 1)
    if orig and orig in src:
        src = src.replace(orig, new, 1)
    elif old and old in src:
        src = src.replace(old, new, 1)
    else:
        print(f"[run.sh] {path} 未找到 on_new_sample 片段，跳过")
        return
    open(path, "w").write(src)
    print(f"[run.sh] patched {path}: mark H.264 keyframes type=IDR")


patch(sys.argv[1], "class Encoder(VideoPipeline):", enc_orig, enc_old, enc_new)
patch(sys.argv[2], "class Capture(Pipeline):", cap_orig, "", cap_new)
PYEOF
fi

# 修复 xpra HTML5 客户端 H.264 解码 profile 不匹配：
# stream 模式用 vah264lpenc 只能输出 High profile（SPS profile_idc=0x64），
# 而 xpra-html5 18.1 的 VideoDecoder.js 把 h264 解码器配置成 Baseline
# （avc1.42C01E），Client.js 也只上报 profile=baseline/level=2.1。
# Chrome 158 因此解码失败 → 客户端不 ack damage → damage.fps 掉到 2、
# client-latency 1s+ → 包装页一直“正在重连”。
# 把客户端解码器与 caps 都改成 High profile 4.0，与 vah264lpenc 输出一致；
# 同时删除 .gz/.br 压缩副本，避免浏览器继续拿到旧文件。幂等。
XPRA_WWW_JS=/usr/share/xpra/www/js
if [ -d "$XPRA_WWW_JS" ]; then
    python3 - "$XPRA_WWW_JS" <<'PYEOF' || echo "[run.sh] HTML5 client profile 补丁失败" >&2
import os
import re
import sys

jsdir = sys.argv[1]
www = os.path.dirname(jsdir)
changed = []


def patch_path(p, old, new):
    rel = os.path.relpath(p, www)
    if not os.path.isfile(p):
        changed.append(rel + ":missing")
        return
    src = open(p, encoding="utf-8").read()
    if new in src:
        changed.append(rel + ":already")
        return
    if old not in src:
        changed.append(rel + ":notfound")
        return
    open(p, "w", encoding="utf-8").write(src.replace(old, new, 1))
    changed.append(rel + ":patched")


# 1) 解码器与客户端 caps 统一到 vah264lpenc 实际输出的 High profile 4.0。
patch_path(os.path.join(jsdir, "VideoDecoder.js"), "avc1.42C01E", "avc1.640028")
patch_path(os.path.join(jsdir, "Client.js"),
           'profile:"baseline",level:"2.1"', 'profile:"high",level:"4.0"')
# 2) 版本化整个 xpra HTML5 客户端 JS，强制浏览器绕过残留的旧缓存。
#    必须整组一起版本化：若只版本化部分文件（如 Client.js），浏览器会用
#    旧缓存的其它文件与新版 Client.js 混搭。2026-12-27 实测：只给
#    Client.js 加 ?v=lptv2 而未给 Keycodes.js 加版本 → 浏览器命中旧
#    Keycodes.js（未定义 CHARCODE_TO_NAME）与新 Client.js（引用它）混搭
#    → _get_keycodes 抛 "CHARCODE_TO_NAME is not defined"，CDE/智慧屏全挂。
#    lptv3：新版本号，所有 JS URL 换新 → 一次性全量刷新，杜绝新旧混搭。
CLIENT_VER = "lptv3"


def version_html_scripts(p):
    rel = os.path.relpath(p, www)
    if not os.path.isfile(p):
        changed.append(rel + ":missing")
        return
    src = open(p, encoding="utf-8").read()
    # 给 index.html 里所有 <script src="js/*.js"> 加版本参数（含 js/lib/），
    # 已带 ?v= 的（如旧 lptv2）统一替换成 CLIENT_VER，不重复叠加。
    new_src = re.sub(
        r'(<script[^>]*\bsrc=")(js/[^"]+?\.js)(\?v=[^"]*)?(")',
        lambda m: m.group(1) + m.group(2) + "?v=" + CLIENT_VER + m.group(4),
        src)
    if new_src != src:
        open(p, "w", encoding="utf-8").write(new_src)
        changed.append(rel + ":versioned")
    else:
        changed.append(rel + ":nochange")


version_html_scripts(os.path.join(www, "index.html"))
patch_path(os.path.join(jsdir, "Client.js"),
           'new Worker("js/OffscreenDecodeWorker.js")',
           'new Worker("js/OffscreenDecodeWorker.js?v=' + CLIENT_VER + '")')
patch_path(os.path.join(jsdir, "OffscreenDecodeWorker.js"),
           'importScripts("./VideoDecoder.js")',
           'importScripts("./VideoDecoder.js?v=' + CLIENT_VER + '")')
# 3) 删除压缩副本；xpra 静态服务会回落到明文新文件。覆盖 index.html 里
#    引用的全部客户端 JS 及 worker 文件，避免浏览器继续拿到旧 .gz/.br。
gz_files = []
try:
    idx = open(os.path.join(www, "index.html"), encoding="utf-8").read()
    gz_files = re.findall(r'src="(js/[^"]+?\.js)', idx)
except OSError:
    pass
for rel in ["index.html"] + gz_files + ["js/OffscreenDecodeWorker.js"]:
    for ext in (".gz", ".br"):
        p = os.path.join(www, rel + ext)
        if os.path.isfile(p):
            os.unlink(p)
            changed.append(rel + ext + ":removed")
print("[run.sh] HTML5 client profile patch: " + ", ".join(changed))
PYEOF
fi

# 诊断(临时): pipeline.py 失败时打印失败管线字符串到 stderr(docker logs 捕获)。
# 定位 HTML5 客户端 stream 管线的 "erroneous pipeline: syntax error"。幂等。
GST_PIPE=/usr/lib/python3/dist-packages/xpra/gstreamer/pipeline.py
if [ -f "$GST_PIPE" ] && ! grep -q "PIPE-FAIL" "$GST_PIPE"; then
    python3 - "$GST_PIPE" <<'PYEOF' || echo "[run.sh] PIPE-FAIL 插桩失败" >&2
import sys
p = sys.argv[1]
src = open(p).read()
old = '''        except Exception as e:
            self.pipeline = None
            log.error("Error setting up the pipeline:")'''
new = '''        except Exception as e:
            self.pipeline = None
            import sys as _sys
            print(f"[PIPE-FAIL] str={self.pipeline_str!r} err={e!r}", file=_sys.stderr, flush=True)
            log.error("Error setting up the pipeline:")'''
if old in src and "PIPE-FAIL" not in src:
    open(p, "w").write(src.replace(old, new))
    print("[run.sh] patched PIPE-FAIL instrumentation")
else:
    print("[run.sh] PIPE-FAIL 已打过补丁或未找到，跳过")
PYEOF
fi

# 真实 GPU 渲染：xvfb=Xorg 时把 /etc/xpra/xorg.conf 从 Xdummy 的 dummy 驱动
# 换成 modesetting，Chromium 才能拿到真实 GL → VA-API 硬解。Xdummy（软件 X）
# 下 GPU feature 恒为 video_decode=disabled_software，720p 软解掉帧。
if grep -q '^xvfb=Xorg' /tmp/catlink/xpra.conf 2>/dev/null; then
    cat > /etc/xpra/xorg.conf <<'XORGEOF'
Section "ServerFlags"
  Option "DontVTSwitch" "on"
  Option "AllowMouseOpenFail" "on"
  Option "AutoEnableDevices" "off"
  Option "AutoAddDevices" "off"
EndSection
Section "Device"
  Identifier "modesetting"
  Driver "modesetting"
EndSection
Section "Screen"
  Identifier "screen"
  Device "modesetting"
EndSection
XORGEOF
    echo "[run.sh] xvfb=Xorg → /etc/xpra/xorg.conf 使用 modesetting 驱动" >&2
fi

install -D /lzcapp/pkg/content/dummyscreen.sh /usr/bin/spectacle

# LPTV 任务栏/窗口图标兜底：覆盖 xpra 的 windowicon.py，无条件强制 LPTV 图标，
# 不依赖 CATLINK_FORCE_WINDOW_ICON 环境变量（run.sh 的 export 传不进
# cde-supervisor 启动的 xpra）。多策略动态定位 xpra 模块路径。
if [ "$CATLINK_APP_ID" = "rchrome" ]; then
    mkdir -p /tmp/catlink 2>/dev/null
    _icon_log=/tmp/catlink/windowicon.log
    : > "$_icon_log" 2>/dev/null
    { echo "[$(date '+%F %T')] run.sh windowicon patch: begin"; } >> "$_icon_log" 2>/dev/null
    XPRA_WINDOWICON_MOD=""
    _cand="$(python3 -c 'import xpra.server.window.windowicon as m; print(m.__file__)' 2>/dev/null | head -1)"
    [ -n "$_cand" ] && [ -f "$_cand" ] && XPRA_WINDOWICON_MOD="$_cand"
    if [ -z "$XPRA_WINDOWICON_MOD" ]; then
        _cand="$(find /usr/lib /usr/local/lib /opt /home -name 'windowicon.py' -path '*xpra/server/window*' 2>/dev/null | head -1)"
        [ -n "$_cand" ] && [ -f "$_cand" ] && XPRA_WINDOWICON_MOD="$_cand"
    fi
    if [ -z "$XPRA_WINDOWICON_MOD" ]; then
        for _c in \
            /usr/lib/python3/dist-packages/xpra/server/window/windowicon.py \
            /usr/lib/python3.13/dist-packages/xpra/server/window/windowicon.py \
            /usr/lib/python3.12/dist-packages/xpra/server/window/windowicon.py \
            /usr/lib/python3.11/dist-packages/xpra/server/window/windowicon.py \
            /usr/local/lib/python3.13/dist-packages/xpra/server/window/windowicon.py \
            /usr/local/lib/python3.12/dist-packages/xpra/server/window/windowicon.py; do
            [ -f "$_c" ] && XPRA_WINDOWICON_MOD="$_c" && break
        done
    fi
    if [ -f /lzcapp/pkg/content/xpra_patch/windowicon.py ] && [ -n "$XPRA_WINDOWICON_MOD" ]; then
        if install -m 0644 /lzcapp/pkg/content/xpra_patch/windowicon.py "$XPRA_WINDOWICON_MOD" 2>/dev/null; then
            export CATLINK_FORCE_WINDOW_ICON=/lzcapp/pkg/content/icons/rlptv-64.png
            echo "[$(date '+%F %T')] run.sh windowicon patch: OK installed→$XPRA_WINDOWICON_MOD" >> "$_icon_log" 2>/dev/null
            echo "[run.sh] LPTV 任务栏图标兜底：windowicon.py 已补丁→$XPRA_WINDOWICON_MOD" >&2
        else
            echo "[$(date '+%F %T')] run.sh windowicon patch: FAIL install(perm) $XPRA_WINDOWICON_MOD" >> "$_icon_log" 2>/dev/null
        fi
    else
        echo "[$(date '+%F %T')] run.sh windowicon patch: FAIL no-module (patch not installed)" >> "$_icon_log" 2>/dev/null
        echo "[run.sh] LPTV 任务栏图标兜底跳过：找不到 xpra windowicon.py" >&2
    fi
fi

# 预热解包 LPTV AppImage（后台）：客户端连接后启动零等待，首帧画面更快。
# 不阻塞主流程，失败也不影响正常启动。launch_chrome.sh 已支持 LPTV_PREWARM=1
# （只解包、不启动 Electron）。
if [ "$CATLINK_APP_ID" = "rchrome" ] && [ -x /lzcapp/pkg/content/launch_chrome.sh ] \
   && compgen -G "/lzcapp/pkg/content/appimage/*.AppImage" >/dev/null; then
    LPTV_PREWARM=1 nohup /lzcapp/pkg/content/launch_chrome.sh >/dev/null 2>&1 &
fi

# 卡顿诊断：容器启动 60s 后后台采集 GPU/VA-API/GL/Vulkan/xpra编码 信息，
# 写到 /tmp/catlink/diag.txt，经 /d/diag.txt 在浏览器直接读取（无需进容器）。
# 只对 LPTV 生效，失败不影响正常启动。
if [ "$CATLINK_APP_ID" = "rchrome" ] && [ -x /lzcapp/pkg/content/diag_lptv.sh ]; then
    ( sleep 60; /lzcapp/pkg/content/diag_lptv.sh > /tmp/catlink/diag.txt 2>&1 || true ) &
fi

exec /lzcapp/pkg/content/cde-supervisor \
    xpra seamless --backend=gtk --bind-ws 0.0.0.0:7890 --daemon=no
