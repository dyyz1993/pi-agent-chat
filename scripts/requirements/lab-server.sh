#!/bin/bash
# 起停实验用的 app server：隔离的 HOME / agent 目录 / 配置目录，不碰真实的 ~/.pi。
# 用法：
#   bash scripts/requirements/lab-server.sh start <lab 目录> <端口>
#   bash scripts/requirements/lab-server.sh stop <lab 目录>
# token 由 lab-setup.ts 写在 <lab 目录>/token 里；这里只把它当参数用，不打印。
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ACTION="${1:-}"
LAB="${2:-}"

case "$ACTION" in
  start)
    PORT="${3:?缺少端口}"
    [ -s "$LAB/token" ] || { echo "lab 目录里没有 token，先跑 lab-setup.ts" >&2; exit 2; }
    [ -s "$REPO/node_modules/@earendil-works/pi-coding-agent/dist/cli.js" ] || { echo "依赖没装：先 bun install" >&2; exit 2; }
    if [ -f "$LAB/server.pid" ] && kill -0 "$(cat "$LAB/server.pid")" 2>/dev/null; then
      echo "已经在跑（pid "$(cat "$LAB/server.pid")"）"
      exit 0
    fi
    mkdir -p "$LAB/home" "$LAB/app-config" "$LAB/logs"
    (
      cd "$REPO"
      HOME="$LAB/home" \
      PI_CODING_AGENT_DIR="$LAB/agent" \
      PI_APP_CONFIG_DIR="$LAB/app-config" \
      PORT="$PORT" \
      AUTH_TOKEN="$(cat "$LAB/token")" \
      LOG_DIR="$LAB/logs" \
      nohup bun src/server.ts > "$LAB/server.out" 2>&1 &
      echo $! > "$LAB/server.pid"
    )
    echo "server pid "$(cat "$LAB/server.pid")"，端口 "${PORT}""
    ;;
  stop)
    if [ -f "$LAB/server.pid" ]; then
      PID="$(cat "$LAB/server.pid")"
      if kill -0 "$PID" 2>/dev/null; then
        # 先温和地停，给它 5 秒把子进程收掉
        kill -TERM "$PID" 2>/dev/null || true
        for _ in 1 2 3 4 5; do
          kill -0 "$PID" 2>/dev/null || break
          sleep 1
        done
        kill -0 "$PID" 2>/dev/null && kill -KILL "$PID" 2>/dev/null || true
        echo "已停（pid ${PID}）"
      else
        echo "已经不在了（pid ${PID}）"
      fi
      rm -f "$LAB/server.pid"
    else
      echo "没有 pid 文件"
    fi
    ;;
  *)
    echo "用法: bash scripts/requirements/lab-server.sh start <lab 目录> <端口> | stop <lab 目录>" >&2
    exit 2
    ;;
esac
