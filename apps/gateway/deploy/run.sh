#!/bin/sh
# claudefans 网关守护脚本：进程退出后自动重启（退避 2s→最长 30s），日志超过 10MB 时轮转。
# 用法：run.sh <网关目录> <配置文件> <日志文件>
# 有 root 权限的服务器应改用 systemd 单元；本脚本用于无 root、无 systemd --user 的环境。
set -u
DIR="$1"; CONFIG="$2"; LOG="$3"
NODE="${NODE:-/opt/safe-code/node/bin/node}"
delay=2
while :; do
  if [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt 10485760 ]; then mv -f "$LOG" "$LOG.1"; fi
  started=$(date +%s)
  "$NODE" "$DIR/claudefans-gateway.mjs" serve --config "$CONFIG" >> "$LOG" 2>&1
  code=$?
  # 正常运行超过 60 秒才退出的，视为偶发故障，退避重置。
  if [ $(( $(date +%s) - started )) -gt 60 ]; then delay=2; fi
  echo "$(date -Is) 网关退出（代码 $code），${delay}s 后重启" >> "$LOG"
  sleep "$delay"
  delay=$(( delay * 2 )); [ "$delay" -gt 30 ] && delay=30
done
