#!/usr/bin/env bash
# Start / stop / restart the download manager. Tracks the process by pidfile at
# the repo root (NOT inside data/, which is disposable) and refuses to report
# success when the port is held by a process it did not start.
set -euo pipefail
cd "$(dirname "$0")/.."
PIDFILE=.server.pid
PORT="${PORT:-8770}"

port_owner() {
  if command -v ss >/dev/null 2>&1; then
    ss -ltnpH "sport = :$PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2 || true
  fi
}

healthy() {
  curl -sf -m 1 "http://localhost:$PORT/api/stats" >/dev/null 2>&1
}

stop() {
  local pid="${1:-}"
  if [ -z "$pid" ] && [ -f "$PIDFILE" ]; then pid="$(cat "$PIDFILE")"; fi
  if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 40); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -f "$PIDFILE"
}

start() {
  local owner
  owner="$(port_owner || true)"
  if [ -n "${owner:-}" ]; then
    echo "port $PORT is already in use by pid $owner — stopping it first" >&2
    stop "$owner"
    sleep 0.5
  fi

  mkdir -p data
  PORT="$PORT" nohup node src/server.js >> data/server.log 2>&1 &
  local pid=$!
  echo "$pid" > "$PIDFILE"

  for _ in $(seq 1 40); do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "server exited immediately; last log lines:" >&2
      tail -20 data/server.log >&2
      rm -f "$PIDFILE"
      return 1
    fi
    if healthy; then
      echo "running on http://localhost:$PORT (pid $pid)"
      return 0
    fi
    sleep 0.25
  done

  echo "server started (pid $pid) but is not answering on port $PORT" >&2
  tail -20 data/server.log >&2
  return 1
}

case "${1:-start}" in
  start) start ;;
  stop) stop; echo "stopped" ;;
  restart) stop; sleep 0.3; start ;;
  status)
    pid="$(cat "$PIDFILE" 2>/dev/null || true)"
    if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null && healthy; then
      echo "running (pid $pid) on port $PORT"
    elif healthy; then
      echo "something is answering on port $PORT but it is not tracked by $PIDFILE"
      exit 1
    else
      echo "not running"
      exit 1
    fi ;;
  *) echo "usage: $0 {start|stop|restart|status}" >&2; exit 2 ;;
esac
