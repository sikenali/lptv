#!/usr/bin/env bash
# 换台压力自动化: 模拟 N 次频道切换(智慧屏 + CDE/桌面两种模式), 断言每次
# 都进入播放态、有真实视频帧(readyState/videoWidth/未暂停)。
#
# 用法: bash scripts/stress_switch.sh [N]   # N 默认 30
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHROME="${CHROME:-google-chrome}"
N="${1:-30}"
PASS=0
FAIL=0

run_mode() {
  local name="$1" query="$2"
  local out rc p
  out="$(timeout 180s "$CHROME" --headless=new --disable-gpu --no-sandbox \
    --window-size=1280,720 --virtual-time-budget=60000 \
    --dump-dom "file://$ROOT/web/test/smart-stress.html?rounds=$N$query" 2>/dev/null)"
  rc=$?
  p="$(printf '%s\n' "$out" | grep -o 'data-pass="[^"]*"' | head -1 | sed 's/.*="//;s/"//')"
  if [ "$p" = "1" ]; then
    PASS=$((PASS+1)); echo "PASS  $name 切换 ${N} 次"
  else
    FAIL=$((FAIL+1)); echo "FAIL  $name 切换 ${N} 次 (rc=$rc)"
    printf '%s\n' "$out" | grep -o 'data-test="[^"]*"' | head -1 | sed 's/&quot;/"/g' | cut -c1-600
  fi
}

run_mode "智慧屏" ""
run_mode "CDE/桌面窗口" "&smart=0"

echo "RESULT PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
