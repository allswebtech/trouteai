#!/bin/sh
# First-byte timing: mock-speed.mjs (instant upstream) + the built TRouteAI with a throwaway data
# folder, then speed-e2e.mjs. SPEED_ASSERT=1 makes twenty-at-once a pass or fail.
#
#   sh tests/smoke/speed.sh        (run npm run build first)
#
# Env: SPEED_PORT (default 8818), SPEED_MOCK_PORT (default 20992), SPEED_APP_DIR (default this
#      repository), SPEED_SEQ, SPEED_CONC, SPEED_BURSTS, SPEED_ASSERT, SPEED_OUT (copy of the JSON summary),
#      SPEED_NODE_OPTS (extra node flags for the app, for example --cpu-prof)
HERE=$(cd "$(dirname "$0")" && pwd)
APP_DIR=$(cd "${SPEED_APP_DIR:-$HERE/../..}" && pwd) || exit 1
PORT=${SPEED_PORT:-8818}
MOCK_PORT=${SPEED_MOCK_PORT:-20992}
PASSWORD="Speed-Test-Pass-123"
DATA=$(mktemp -d "${TMPDIR:-/tmp}/trouteai-speed.XXXXXX")
APP_PID=""
MOCK_PID=""

stop_app() {
  [ -n "$APP_PID" ] || return 0
  kill -INT "$APP_PID" 2>/dev/null
  n=0
  while kill -0 "$APP_PID" 2>/dev/null && [ "$n" -lt 30 ]; do
    sleep 0.5
    n=$((n + 1))
  done
  kill -KILL "$APP_PID" 2>/dev/null
  APP_PID=""
}
cleanup() {
  stop_app
  [ -n "$MOCK_PID" ] && kill "$MOCK_PID" 2>/dev/null
  [ -n "${SPEED_KEEP_LOG:-}" ] && cp "$DATA/app.log" "$SPEED_KEEP_LOG" 2>/dev/null
  rm -rf "$DATA"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

node "$HERE/mock-speed.mjs" "$MOCK_PORT" > "$DATA/mock.log" 2>&1 &
MOCK_PID=$!
waited=0
until grep -q "mock speed on" "$DATA/mock.log" 2>/dev/null; do
  waited=$((waited + 1))
  if [ "$waited" -gt 240 ] || ! kill -0 "$MOCK_PID" 2>/dev/null; then
    echo "Mock upstream (pid $MOCK_PID, port $MOCK_PORT) did not start in 120 s or exited:"; cat "$DATA/mock.log"; exit 1
  fi
  sleep 0.5
done

(cd "$APP_DIR" && DATA_DIR="$DATA" PORT="$PORT" API_PORT="$PORT" DASHBOARD_PORT="$PORT" \
  INITIAL_PASSWORD="$PASSWORD" exec node ${SPEED_NODE_OPTS:-} app.cjs) > "$DATA/app.log" 2>&1 &
APP_PID=$!
waited=0
until grep -q "listening on" "$DATA/app.log" 2>/dev/null; do
  waited=$((waited + 1))
  if [ "$waited" -gt 90 ] || ! kill -0 "$APP_PID" 2>/dev/null; then
    echo "TRouteAI did not start:"; tail -30 "$DATA/app.log"; exit 1
  fi
  sleep 1
done

node "$HERE/speed-e2e.mjs" "http://127.0.0.1:$PORT" "$PASSWORD" "http://127.0.0.1:$MOCK_PORT" \
  "$DATA/summary.json"
S=$?
[ -n "${SPEED_OUT:-}" ] && [ -f "$DATA/summary.json" ] && cp "$DATA/summary.json" "$SPEED_OUT"
exit $S
