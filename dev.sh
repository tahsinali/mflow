#!/usr/bin/env bash
# MFlow dev servers — backend (:4000, ts-node) + frontend (:5173, vite).
# Usage:  ./dev.sh [start|stop|status|logs]   (start is the default)
#
# `start` first kills anything on the ports, so it doubles as a restart —
# important because ts-node has NO hot reload, so a stale backend process
# keeps serving old code after you change backend files.

set -uo pipefail

ROOT="$HOME/code/mflow"
BACK_LOG="/tmp/mflow-backend.log"
FRONT_LOG="/tmp/mflow-frontend.log"
BACK_PORT=4000
FRONT_PORT=5173

kill_port() {
  local pids
  pids=$(lsof -ti tcp:"$1" 2>/dev/null || true)
  if [ -n "$pids" ]; then
    echo "  killing port $1 ($(echo "$pids" | tr '\n' ' '))"
    echo "$pids" | xargs kill -9 2>/dev/null || true
  fi
}

status() {
  if lsof -ti tcp:"$BACK_PORT"  >/dev/null 2>&1; then echo "  ✓ backend   http://localhost:$BACK_PORT";  else echo "  ✗ backend   DOWN  (log: $BACK_LOG)";  fi
  if lsof -ti tcp:"$FRONT_PORT" >/dev/null 2>&1; then echo "  ✓ frontend  http://localhost:$FRONT_PORT"; else echo "  ✗ frontend  DOWN  (log: $FRONT_LOG)"; fi
}

start() {
  echo "Stopping any stale servers…"
  kill_port "$BACK_PORT"
  kill_port "$FRONT_PORT"
  sleep 1

  echo "Starting backend  (:$BACK_PORT)…"
  ( cd "$ROOT/backend"  && nohup npm run dev >"$BACK_LOG"  2>&1 & )
  echo "Starting frontend (:$FRONT_PORT)…"
  ( cd "$ROOT/frontend" && nohup npm run dev >"$FRONT_LOG" 2>&1 & )

  printf "Waiting for backend to connect"
  for _ in $(seq 1 40); do
    if grep -q "Server running on port" "$BACK_LOG" 2>/dev/null; then break; fi
    if grep -qiE "error|cannot|EADDRINUSE" "$BACK_LOG" 2>/dev/null; then echo " — backend errored:"; tail -n 8 "$BACK_LOG"; break; fi
    printf "."; sleep 1
  done
  echo
  echo "Status:"
  status
  echo
  echo "Preflight — Firebase ADC (needed for backend RTDB / purge):"
  if ( cd "$ROOT/backend" && npx --no-install ts-node src/check-adc.ts 2>/dev/null ); then :; else
    echo "  ⚠  Backend RTDB ops will hang until you re-auth:"
    echo "       gcloud auth application-default login   (then ./dev.sh to restart)"
  fi
  echo
  echo "  logs:  tail -f $BACK_LOG   (and $FRONT_LOG)"
  echo "  stop:  $ROOT/dev.sh stop"
}

case "${1:-start}" in
  start)  start ;;
  stop)   echo "Stopping servers…"; kill_port "$BACK_PORT"; kill_port "$FRONT_PORT"; echo "Stopped." ;;
  status) echo "Status:"; status ;;
  logs)   tail -n 40 -f "$BACK_LOG" "$FRONT_LOG" ;;
  *)      echo "usage: $0 [start|stop|status|logs]"; exit 1 ;;
esac
