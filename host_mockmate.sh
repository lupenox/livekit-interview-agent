#!/usr/bin/env bash
# On-demand production host for MockMate on this Linux PC.
# Usage:
#   ./host_mockmate.sh start
#   ./host_mockmate.sh stop
#   ./host_mockmate.sh status
#
# start_interview.sh remains the local development launcher.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
RUN_DIR="$ROOT/data/run"
LOG_DIR="$RUN_DIR/logs"
FRONTEND_PID="$RUN_DIR/frontend.pid"
WORKER_PID="$RUN_DIR/worker.pid"
TUNNEL_PID="$RUN_DIR/tunnel.pid"
HOST_BIND="127.0.0.1"
HOST_PORT="3000"
PUBLIC_URL="https://mockmate.lupenox.dev"

mkdir -p "$RUN_DIR" "$LOG_DIR"
chmod 700 "$ROOT/data" "$RUN_DIR" "$LOG_DIR" 2>/dev/null || true

usage() {
  echo "Usage: $0 {start|stop|status}"
}

is_running() {
  local pid_file="$1"
  [[ -f "$pid_file" ]] || return 1
  local pid
  pid="$(cat "$pid_file")"
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null
}

stop_pid() {
  local pid_file="$1"
  local name="$2"
  if is_running "$pid_file"; then
    local pid
    pid="$(cat "$pid_file")"
    kill "$pid" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.3
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -9 "$pid" 2>/dev/null || true
    fi
    echo "Stopped $name."
  fi
  rm -f "$pid_file"
}

has_key() {
  local file="$1"
  local key="$2"
  [[ -f "$file" ]] && grep -Eq "^${key}=.+" "$file"
}

require_runtime() {
  if [[ ! -d "$ROOT/.venv" ]]; then
    python3 -m venv "$ROOT/.venv"
    # shellcheck disable=SC1091
    source "$ROOT/.venv/bin/activate"
    pip install -r "$ROOT/requirements.txt"
  fi
  if [[ ! -d "$ROOT/frontend/node_modules" ]]; then
    (cd "$ROOT/frontend" && npm ci)
  fi
}

warn_missing_auth() {
  local missing=0
  for key in AUTH0_DOMAIN AUTH0_CLIENT_ID AUTH0_CLIENT_SECRET AUTH0_SECRET APP_BASE_URL; do
    if ! has_key "$ROOT/frontend/.env.local" "$key"; then
      missing=1
    fi
  done
  if [[ "$missing" -eq 1 ]]; then
    echo "Auth0 is not fully configured in frontend/.env.local."
    echo "The site will load, but sign-in stays unavailable until those values are set."
    echo "Production APP_BASE_URL should be $PUBLIC_URL"
  fi
}

start_tunnel() {
  if ! command -v cloudflared >/dev/null 2>&1; then
    echo "cloudflared is not installed. MockMate is local only at http://$HOST_BIND:$HOST_PORT"
    echo "Install a Cloudflare tunnel before pointing $PUBLIC_URL at this PC."
    return 0
  fi
  if [[ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]]; then
    nohup cloudflared tunnel run --token "$CLOUDFLARE_TUNNEL_TOKEN" \
      >"$LOG_DIR/tunnel.log" 2>&1 &
    echo $! >"$TUNNEL_PID"
    echo "Started Cloudflare tunnel."
    return 0
  fi
  if [[ -f "$HOME/.cloudflared/config.yml" ]]; then
    nohup cloudflared tunnel run mockmate \
      >"$LOG_DIR/tunnel.log" 2>&1 &
    echo $! >"$TUNNEL_PID"
    echo "Started Cloudflare tunnel mockmate."
    return 0
  fi
  echo "No Cloudflare tunnel token or ~/.cloudflared/config.yml found."
  echo "MockMate is local only at http://$HOST_BIND:$HOST_PORT"
}

cmd_start() {
  if is_running "$FRONTEND_PID" || is_running "$WORKER_PID"; then
    echo "MockMate is already running. Use '$0 status' or '$0 stop'."
    exit 1
  fi

  require_runtime
  warn_missing_auth

  echo "Building the production frontend..."
  (cd "$ROOT/frontend" && npm run build)

  echo "Starting LiveKit worker..."
  (
    cd "$ROOT"
    # shellcheck disable=SC1091
    source "$ROOT/.venv/bin/activate"
    nohup python agent.py start >"$LOG_DIR/worker.log" 2>&1 &
    echo $! >"$WORKER_PID"
  )

  echo "Starting Next.js on http://$HOST_BIND:$HOST_PORT ..."
  (
    cd "$ROOT/frontend"
    nohup npm run start -- --hostname "$HOST_BIND" --port "$HOST_PORT" \
      >"$LOG_DIR/frontend.log" 2>&1 &
    echo $! >"$FRONTEND_PID"
  )

  sleep 2
  if ! is_running "$WORKER_PID" || ! is_running "$FRONTEND_PID"; then
    echo "Startup failed. Check logs in $LOG_DIR"
    cmd_stop
    exit 1
  fi

  start_tunnel

  echo
  echo "MockMate is running."
  echo "Local:  http://$HOST_BIND:$HOST_PORT"
  echo "Public: $PUBLIC_URL  (only after DNS and the tunnel are configured)"
  echo "Stop with: $0 stop"
  if command -v notify-send >/dev/null 2>&1; then
    notify-send "MockMate" "Host is running on this PC."
  fi
}

cmd_stop() {
  stop_pid "$TUNNEL_PID" "tunnel"
  stop_pid "$FRONTEND_PID" "frontend"
  stop_pid "$WORKER_PID" "worker"
  echo "MockMate is stopped."
  if command -v notify-send >/dev/null 2>&1; then
    notify-send "MockMate" "Host is stopped."
  fi
}

cmd_status() {
  local any=0
  if is_running "$WORKER_PID"; then
    echo "Worker:   running (pid $(cat "$WORKER_PID"))"
    any=1
  else
    echo "Worker:   stopped"
  fi
  if is_running "$FRONTEND_PID"; then
    echo "Frontend: running (pid $(cat "$FRONTEND_PID"))"
    any=1
  else
    echo "Frontend: stopped"
  fi
  if is_running "$TUNNEL_PID"; then
    echo "Tunnel:   running (pid $(cat "$TUNNEL_PID"))"
    any=1
  else
    echo "Tunnel:   stopped"
  fi
  if [[ "$any" -eq 1 ]]; then
    echo "Local URL: http://$HOST_BIND:$HOST_PORT"
  fi
}

case "${1:-}" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  *) usage; exit 1 ;;
esac
