#!/usr/bin/env bash
# -----------------------------------------------------------------------------
# run-appimage.sh — 直启 LPTV AppImage（避开 FUSE 按需解压）
#
# 背景：AppImage 默认经 FUSE 只读挂载 squashfs，Electron 运行时（libffmpeg.so、
# .pak、asar、前端资源等）首次访问都要按需解压。实测本机（catlink/lightos 盒子）
# window_shown：直接 FUSE 6352ms → APPIMAGE_EXTRACT_AND_RUN=1 解包到磁盘 3275ms
# （约省 3s）。容器/LPK 路径（lpk/content/launch_chrome.sh）本就解包到磁盘并预热，
# 不受影响；此脚本只给「桌面直接双击/命令行启动 AppImage」用。
#
# 用法：
#   bash run-appimage.sh                     # 自动取 electron/dist 下最新 AppImage
#   bash run-appimage.sh <path.AppImage> [额外参数...]
# -----------------------------------------------------------------------------
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

APP=""
if [ "${1:-}" != "" ] && [ -f "$1" ]; then
  APP="$1"; shift
else
  APP="$(ls -t "$HERE"/electron/dist/LPTV-linux-*.AppImage 2>/dev/null | head -1 || true)"
  if [ -z "$APP" ]; then
    echo "未找到 AppImage。请先构建：cd electron && npm run dist" >&2
    echo "或显式传入：bash run-appimage.sh <path.AppImage>" >&2
    exit 1
  fi
fi

echo "==> 启动 $(basename "$APP")（extract-and-run，跳过 FUSE 按需解压）"
APPIMAGE_EXTRACT_AND_RUN=1 exec "$APP" "$@"
