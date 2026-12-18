#!/usr/bin/env bash
# -----------------------------------------------------------------------------
# Deploy Skycast to a Linux server over SSH.
#
#   ./deploy/deploy.sh                                # uses deploy/server.env
#   ./deploy/deploy.sh USER@SERVER_IP            # default port 8000
#   ./deploy/deploy.sh USER@SERVER_IP 8080       # choose the web port
#   SSH_PORT=2222 ./deploy/deploy.sh USER@HOST         # if SSH isn't on port 22
#
# What it does:
#   1. copies the project to ~/skycast on the server (rsync, skipping .venv etc.)
#   2. creates a Python virtual environment there and installs requirements
#   3. (re)starts the app with gunicorn on 0.0.0.0:PORT, in the background
#   4. installs cron entries so it starts again after a reboot or crash
# Afterwards the app is at http://HOST:PORT  (the port must be open in the
# server's firewall).
# -----------------------------------------------------------------------------
set -euo pipefail

# defaults from deploy/server.env (command-line arguments override them)
ENV_FILE="$(dirname "$0")/server.env"
if [ -f "$ENV_FILE" ]; then . "$ENV_FILE"; fi
TARGET="${1:-${DEPLOY_TARGET:?usage: deploy.sh USER@HOST [PORT]}}"
PORT="${2:-${APP_PORT:-8000}}"
SSH_PORT="${SSH_PORT:-22}"
REMOTE_DIR="skycast"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
SSH=(ssh -p "$SSH_PORT" -o ConnectTimeout=10)

echo "==> Checking SSH connection to $TARGET (port $SSH_PORT)…"
"${SSH[@]}" "$TARGET" 'echo "connected to $(hostname) ($(uname -s)), python: $(python3 --version 2>&1)"'

echo "==> Copying project files…"
rsync -az --delete -e "ssh -p $SSH_PORT" \
  --exclude ".venv/" --exclude ".git/" --exclude "__pycache__/" --exclude "*.pyc" \
  --exclude ".DS_Store" --exclude "scripts/.cache/" --exclude "gunicorn.pid" --exclude "*.log" --exclude "deploy/server.env" \
  "$HERE/" "$TARGET:$REMOTE_DIR/"

echo "==> Installing and starting on port ${PORT}…"
"${SSH[@]}" "$TARGET" bash -s -- "$REMOTE_DIR" "$PORT" <<'REMOTE'
set -euo pipefail
cd "$HOME/$1"
PORT="$2"
if [ ! -d .venv ]; then python3 -m venv .venv; fi
.venv/bin/pip install -q --upgrade pip
.venv/bin/pip install -q -r requirements.txt

# (re)start the app
chmod +x deploy/start.sh
deploy/start.sh "$PORT" --restart
sleep 3

# auto-start: at every reboot, and every 5 minutes if it has stopped (no sudo needed)
( crontab -l 2>/dev/null | grep -v "skycast/deploy/start.sh" || true
  echo "@reboot sleep 20 && $HOME/skycast/deploy/start.sh $PORT"
  echo "*/5 * * * * $HOME/skycast/deploy/start.sh $PORT"
) | crontab -
echo "Auto-start installed (cron):"; crontab -l | grep "skycast/deploy/start.sh"

if .venv/bin/python -c "import urllib.request,sys; urllib.request.urlopen('http://127.0.0.1:'+sys.argv[1]+'/', timeout=10)" "$PORT" 2>/dev/null; then
  echo "Skycast is running on port $PORT (pid $(cat gunicorn.pid))"
else
  echo "Skycast did not start, last log lines:"; tail -20 error.log; exit 1
fi
REMOTE

HOST="${TARGET#*@}"
echo
echo "Done. Open  http://$HOST:$PORT   and   http://$HOST:$PORT/3d"
echo "If the page doesn't load from your laptop, the server firewall may be blocking port $PORT."
