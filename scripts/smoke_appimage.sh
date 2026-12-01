#!/usr/bin/env bash
# AppImage 启动冒烟: 启动 AppImage, 从 DATA_DIR 的渲染层日志里确认
# [LPTV-boot] done / channels=N / [LPTV-splash] fade 都出现, 再杀掉进程。
# 用于验证 AppImage 不会卡在"LPTV正在路上"。
#
# 用法: bash scripts/smoke_appimage.sh [appimage路径]
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="${1:-$(ls -t "$ROOT"/electron/dist/LPTV-linux-*.AppImage 2>/dev/null | head -1)}"
LOG="${XDG_DATA_HOME:-$HOME/.local/share}/lptv/lptv.console.log"
WAIT="${WAIT:-30}"

[ -n "$APP" ] && [ -f "$APP" ] || { echo "FAIL 未找到 AppImage"; exit 1; }
[ -n "${DISPLAY:-}" ] || { echo "SKIP 无 DISPLAY"; exit 0; }

mkdir -p "$(dirname "$LOG")"
START=$(wc -l < "$LOG" 2>/dev/null || echo 0)

# 先清掉可能占着单实例锁的旧实例(进程名 lptv)
pkill -x lptv 2>/dev/null || true
sleep 1

APPIMAGE_EXTRACT_AND_RUN=1 "$APP" --no-sandbox >/tmp/lptv-smoke.out 2>&1 &
PID=$!

ok_boot=0; ok_ch=0; ok_fade=0
for _ in $(seq 1 "$WAIT"); do
  sleep 1
  new="$(tail -n +$((START+1)) "$LOG" 2>/dev/null)"
  printf '%s' "$new" | grep -q '\[LPTV-boot\] done' && ok_boot=1
  printf '%s' "$new" | grep -q '\[LPTV-boot\] channels=' && ok_ch=1
  printf '%s' "$new" | grep -q '\[LPTV-splash\] fade' && ok_fade=1
  [ "$ok_boot" = 1 ] && [ "$ok_ch" = 1 ] && [ "$ok_fade" = 1 ] && break
done

kill "$PID" 2>/dev/null || true
pkill -x lptv 2>/dev/null || true

echo "boot_done=$ok_boot channels=$ok_ch splash_fade=$ok_fade"
if [ "$ok_boot" = 1 ] && [ "$ok_ch" = 1 ] && [ "$ok_fade" = 1 ]; then
  echo "PASS AppImage 启动"
  exit 0
fi
echo "FAIL AppImage 启动 (最后日志)"
tail -n 15 "$LOG"
exit 1
