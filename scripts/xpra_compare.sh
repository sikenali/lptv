#!/usr/bin/env bash
# 智慧屏 / CDE 播放链路对比采集（xpra 侧运行时指标）
#
# 用法：
#   bash scripts/xpra_compare.sh                 # 采集当前会话，打印关键指标
#   bash scripts/xpra_compare.sh smart.log       # 采集并保存到指定文件
#   bash scripts/xpra_compare.sh smart.log cde.log  # 对比两次已保存的采集结果
#
# 说明：脚本要在实际跑 LPTV 的容器/盒子里执行（xpra 服务端所在环境）。本机开发
# 环境没有 xpra 时只提示并退出，不影响其它测试。
#
# 判读：智慧屏 = 整屏 1280x720（0.92M 像素/帧）；CDE = 固定 1280x720 窗口。
# 两者编码区域相同，若 CDE 的 batch.delay 明显更高/实际 fps 更低，差异在客户端
# 合成或编码器，而不是前端播放实现。参考期望值（lpk/content/90_lzc.conf）：
#   quality=90 speed=80 refresh-rate=30 encoder=x264（软编）。

set -u

resolve_display() {
  # 与 electron/main.js 的 xpraSocketDisplay() 保持一致：优先 /run/xpra/<n>/socket
  if [ -d /run/xpra ]; then
    for n in /run/xpra/*; do
      [ -d "$n" ] || continue
      base="$(basename "$n")"
      case "$base" in
        ''|*[!0-9]*) continue ;;
      esac
      if [ -S "$n/socket" ]; then echo ":$base"; return 0; fi
    done
  fi
  if [ -n "${LPTV_DISPLAY:-}" ]; then echo "$LPTV_DISPLAY"; return 0; fi
  if [ -n "${DISPLAY:-}" ]; then echo "$DISPLAY"; return 0; fi
  echo ""
}

extract() {
  # 只挑与编码/延迟/几何相关的行，避免整份 info 刷屏
  grep -Ei 'batch\.delay|screen-size|refresh-rate|encoder|encoding\.|quality|speed|fps|damage|window\.0\.size' "$1" 2>/dev/null \
    | sed 's/^[[:space:]]*//' | sort -u
}

show() {
  local f="$1" label="$2"
  echo "== $label =="
  extract "$f" | sed 's/^/  /'
  echo
}

collect() {
  local out="$1"
  local disp
  disp="$(resolve_display)"
  if ! command -v xpra >/dev/null 2>&1; then
    echo "xpra 未安装（当前环境不是容器/盒子），跳过运行时采集。" >&2
    return 1
  fi
  if [ -z "$disp" ]; then
    echo "找不到 xpra 会话（/run/xpra 无 socket，DISPLAY 为空）。" >&2
    return 1
  fi
  echo "采集 xpra info $disp → $out" >&2
  if ! xpra info "$disp" > "$out" 2>/dev/null; then
    echo "xpra info $disp 失败（会话未运行？）" >&2
    return 1
  fi
  show "$out" "$disp"
  echo "关键指标期望: quality=90 speed=80 refresh-rate=30 encoder=x264, 编码区域 1280x720。"
}

if [ $# -ge 2 ]; then
  [ -f "$1" ] || { echo "文件不存在: $1" >&2; exit 1; }
  [ -f "$2" ] || { echo "文件不存在: $2" >&2; exit 1; }
  show "$1" "$1"
  show "$2" "$2"
  echo "== 对比提示 =="
  echo "  同一台设备、同一频道下分别连智慧屏与 CDE 采集，重点看 batch.delay 与实际 fps；"
  echo "  若编码区域都是 1280x720 但 CDE 明显更差，瓶颈在客户端合成/缩放或编码器，"
  echo "  不是前端播放/换台代码。"
  exit 0
fi

OUT="${1:-/tmp/opencode/xpra-info-$(date +%Y%m%d-%H%M%S).log}"
mkdir -p "$(dirname "$OUT")" 2>/dev/null || true
collect "$OUT"
