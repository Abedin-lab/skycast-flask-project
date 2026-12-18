#!/usr/bin/env bash
# -----------------------------------------------------------------------------
# Start Skycast with gunicorn if it isn't already running (used on the server).
#
#   deploy/start.sh PORT              start only if not running (safe to repeat)
#   deploy/start.sh PORT --restart    stop the running app first
#
# cron runs this at every reboot and every 5 minutes (installed by deploy.sh),
# so the app comes back after a server restart or a crash.
# -----------------------------------------------------------------------------
cd "$(dirname "$0")/.." || exit 1
PORT="${1:-8000}"
PIDFILE="gunicorn.pid"

running() {
  [ -f "$PIDFILE" ] || return 1
  local pid
  pid="$(cat "$PIDFILE")"
  # check the pid still belongs to gunicorn (after a reboot the number may be reused)
  ps -p "$pid" -o args= 2>/dev/null | grep -q "gunicorn"
}

if [ "${2:-}" = "--restart" ] && running; then
  kill "$(cat "$PIDFILE")"
  for _ in 1 2 3 4 5 6 7 8 9 10; do running || break; sleep 1; done
fi

if running; then
  exit 0
fi

rm -f "$PIDFILE"
echo "$(date '+%Y-%m-%d %H:%M:%S') starting Skycast on port $PORT" >> start.log
exec .venv/bin/gunicorn --workers 3 --threads 4 --timeout 60 \
  --bind "0.0.0.0:$PORT" --pid "$PIDFILE" --daemon \
  --access-logfile access.log --error-logfile error.log app:app
