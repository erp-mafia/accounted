#!/usr/bin/env bash
# The production server the load test measures (README.md in this folder):
# `next start` from this checkout's build, on the local stack's app port, with
# the stack's keys only.
#
#   bash scripts/perf/load/server.sh start [--trace <file>]   # waits for /api/health
#   bash scripts/perf/load/server.sh stop
#
# Every call to Supabase gets LOAD_UPSTREAM_DELAY_MS (default 20) added, so a
# round trip costs about what it costs in production (trace-preload.cjs).
# --trace also writes every request's outbound calls to <file>. Measure
# without it; trace in a run of its own.
set -euo pipefail

dir=".local/load"
pidfile="$dir/server.pid"
log="$dir/server.log"
mkdir -p "$dir"

port=$(node -e "console.log(new URL(require('./.local/state.json').appUrl).port)")

stop() {
  if [ -f "$pidfile" ]; then
    pid=$(cat "$pidfile")
    # The process group: npm, next and its workers.
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
    rm -f "$pidfile"
  fi
}

case "${1:-}" in
  start)
    for file in .env .env.local; do
      if [ -e "$file" ]; then echo "server.sh: $file exists here and next start would load its keys" >&2; exit 1; fi
    done
    if [ ! -f .env.production.local ] || ! grep -q '^NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:' .env.production.local; then
      echo "server.sh: .env.production.local must carry the local stack's keys (README.md)" >&2; exit 1
    fi
    stop
    trace_env=(LOAD_UPSTREAM_DELAY_MS="${LOAD_UPSTREAM_DELAY_MS:-20}" NODE_OPTIONS="--require $(pwd)/scripts/perf/load/trace-preload.cjs")
    if [ "${2:-}" = "--trace" ]; then
      trace_env+=(LOAD_TRACE_FILE="$(cd "$(dirname "$3")" && pwd)/$(basename "$3")")
    fi
    set -m
    env "${trace_env[@]}" NODE_ENV=production node_modules/.bin/next start --port "$port" --hostname "::" > "$log" 2>&1 &
    echo $! > "$pidfile"
    curl -sf --retry 60 --retry-connrefused --retry-delay 1 "http://localhost:$port/api/health" > /dev/null
    echo "server up on http://localhost:$port (pid $(cat "$pidfile")), upstream delay ${LOAD_UPSTREAM_DELAY_MS:-20} ms${2:+, tracing to $3}"
    ;;
  stop)
    stop
    echo "server stopped"
    ;;
  *)
    echo "usage: server.sh start [--trace <file>] | stop" >&2
    exit 2
    ;;
esac
