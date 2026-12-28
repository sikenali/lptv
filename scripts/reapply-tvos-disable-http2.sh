#!/bin/bash
# -----------------------------------------------------------------------------
# reapply-tvos-disable-http2.sh — 重新给懒猫智慧屏(tvos)容器的 Chromium 加
# --disable-http2，修复智慧屏打开 LPTV 黑屏 / "connection failed, invalid address"。
#
# 根因：懒猫智慧屏 0.2.23 升级 Chromium 版本后，其网络栈走 HTTP/2；而盒子
# lzc-ingress(443 唯一入口) 只宣告 ALPN h2、不支持 HTTP/2 WebSocket
# (RFC 8441 CONNECT)，导致 /xpra/ 的 WS 升级返回 200(非 101) → xpra 连不上
# → 黑屏。给智慧屏 Chromium(lzc-tvos) 加 --disable-http2，使其走 HTTP/1.1
# → WS 升级 101 成功 → rim 解包 → Electron 启动 → 正常播放。
#
# 注意：补丁打在 tvos 容器可写层(非持久挂载)。容器被重建(智慧屏 app 更新 /
# 平台重启/升级)后会丢失，需重跑本脚本。
#
# 用法(在盒子 root 下执行，如 root@100.64.0.1)：
#   bash reapply-tvos-disable-http2.sh            # 打补丁 + 重启容器生效
#   bash reapply-tvos-disable-http2.sh --no-restart  # 只打补丁，不重启
# 幂等：已打补丁且 lzc-tvos 已带 flag 时跳过；已打补丁但未生效时仍会重启。
# -----------------------------------------------------------------------------
set -euo pipefail

RESTART=1
[ "${1:-}" = "--no-restart" ] && RESTART=0

# lzc-docker 兼容 docker 输出(表格)。取 tvos 容器 ID。
find_ctn() {
  /lzcsys/bin/lzc-docker ps -a 2>/dev/null \
    | grep -aE 'lzctvcontroller-tvos|tvos-release' \
    | awk '{print $1}' | head -1
}
CTN=$(find_ctn)
[ -n "$CTN" ] || { echo "错误：未找到 tvos 容器(lzctvcontroller-tvos / tvos-release)"; exit 1; }
echo "==> tvos 容器: $CTN"

# 确保容器在运行(启动后 run.sh 才会拉起 Chromium)。
status_of() {
  /lzcsys/bin/lzc-docker ps -a 2>/dev/null | grep -a "^$CTN" | grep -aoE 'Up|Exited' | head -1
}
if [ "$(status_of)" != "Up" ]; then
  echo "==> 容器未运行，启动..."
  /lzcsys/bin/lzc-docker start "$CTN" >/dev/null 2>&1 || true
  sleep 12
fi

# 找容器内进程(任一即可，/proc/<pid>/root 指向容器根文件系统)。
find_pid() {
  ps -eo pid,args 2>/dev/null | grep -a 'lzc-tvos-linux-x64/lzc-tvos' \
    | grep -av -- '--type=' | grep -av grep | awk '{print $1}' | head -1
}
PID=$(find_pid)
[ -n "$PID" ] || { echo "错误：未找到 lzc-tvos 进程(容器可能仍在启动，稍后重跑)"; exit 1; }
F="/proc/$PID/root/home/tvos/.local/bin/run-tvos-app"
[ -f "$F" ] || { echo "错误：找不到 $F"; exit 1; }

PATCHED=0
if grep -q -- '--disable-http2' "$F"; then
  echo "==> run-tvos-app 已打补丁(--disable-http2 已存在)"
else
  echo "==> 打补丁：else 分支 \"\$@ &\" → \"\$@ --disable-http2 &\""
  cp -p "$F" "${F}.bak.disablehttp2" 2>/dev/null || true
  sed -i 's/"$@" &/"$@" --disable-http2 \&/' "$F"
  grep -q -- '--disable-http2' "$F" || { echo "错误：打补丁失败(未生效)"; exit 1; }
  echo "==> 已打补丁"
  PATCHED=1
fi

# 若 lzc-tvos 已在运行且带 flag，无需重启。
running_with_flag() {
  ps -eo pid,args 2>/dev/null | grep -a 'lzc-tvos-linux-x64/lzc-tvos' \
    | grep -a -- '--disable-http2' | grep -av -- '--type=' | grep -av grep | head -1
}
if [ -n "$(running_with_flag)" ]; then
  echo "==> lzc-tvos 已在运行且带 --disable-http2，无需重启"
  RESTART=0
fi

if [ "$RESTART" = "1" ]; then
  echo "==> 重启容器使补丁生效(重跑 run.sh → 重新读取 run-tvos-app)..."
  /lzcsys/bin/lzc-docker restart "$CTN" >/dev/null 2>&1 \
    || { /lzcsys/bin/lzc-docker stop "$CTN" >/dev/null 2>&1; /lzcsys/bin/lzc-docker start "$CTN" >/dev/null 2>&1; } || true
  sleep 15
fi

echo ""
echo "==> 验证"
if [ -n "$(running_with_flag)" ]; then
  ps -eo pid,args 2>/dev/null | grep -a 'lzc-tvos-linux-x64/lzc-tvos' \
    | grep -a -- '--disable-http2' | grep -av -- '--type=' | grep -av grep | cut -c1-170 | head -2
  echo "==> OK：lzc-tvos 已带 --disable-http2，智慧屏应走 HTTP/1.1"
else
  echo "==> 警告：未见到带 --disable-http2 的 lzc-tvos(容器可能仍在启动，重跑本脚本)"
fi
