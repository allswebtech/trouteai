#!/bin/sh
# The Anthropic Messages API conformance checks (anthropic-conformance.mjs) and the stream
# failure checks (kiro-stream-failures.mjs) through the whole TRouteAI server against a FAKE
# Kiro (mock-kiro.mjs), so no account and no network are needed. Run by run.sh; needs
# `npm run build`. Temporary data folder and ports.
#   sh tests/smoke/kiro-mock.sh
# Env: KIRO_MOCK_SMOKE_PORT, KIRO_MOCK_PORT (default: free ports the system gives),
#      KIRO_MOCK_KEEP_LOG=<file> keeps the server log (kept anyway when a check fails),
#      KIRO_MOCK_CLAUDE_CODE=1 also runs an installed `claude` (Claude Code) through the server
#      (claude-code-e2e.mjs, temporary config folders, no login needed: it talks only to this
#      server); KIRO_MOCK_CAPTURE_DIR=<dir> then also writes every /v1/messages body it sends.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
APP_DIR=$(cd "$HERE/../.." && pwd) || exit 1
# Ports the system gives as free, not fixed ones: on a shared computer a fixed port can be in
# another program's range, and that program's clean-up once ended this server in the middle of
# the checks (5 Dec 2026: ECONNREFUSED on 8796 after 67 checks).
free_port() {
  node -e 'const s = require("net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });'
}
PORT=${KIRO_MOCK_SMOKE_PORT:-$(free_port)}
MOCK_PORT=${KIRO_MOCK_PORT:-$(free_port)}
while [ "$MOCK_PORT" = "$PORT" ]; do MOCK_PORT=$(free_port); done
PASSWORD="Kiro-Mock-Pass-123"
DATA=$(mktemp -d "${TMPDIR:-/tmp}/trouteai-kiromock.XXXXXX")
LOG="$DATA/app.log"
APP_PID=""
MOCK_PID=""

# Ctrl-C the server, give it up to 15 s to shut down, then kill it.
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
  # KIRO_MOCK_KEEP_LOG=<file>: keep the server log for debugging.
  [ -n "${KIRO_MOCK_KEEP_LOG:-}" ] && cp "$LOG" "$KIRO_MOCK_KEEP_LOG" 2>/dev/null
  rm -rf "$DATA"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

DATA_DIR="$DATA"
STORAGE_ENCRYPTION_KEY=$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')
JWT_SECRET=$(node -e 'console.log(require("crypto").randomBytes(64).toString("hex"))')
API_KEY_SECRET=$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')
TROUTEAI_KIRO_RUNTIME_URL="http://127.0.0.1:$MOCK_PORT"
TROUTEAI_HEALTHCHECK_SKIP_PROVIDERS=kiro
# The server runs offline: tests/checks/no-network.mjs refuses every connection that leaves this
# computer and names it here, and a refused one fails the run (the background calls too).
NO_NETWORK_LOG="$DATA/no-network.log"
# The egress address lookup (src/lib/proxyEgress.ts) asks the fake Kiro, not a public echo service.
TROUTEAI_PROXY_ECHO_URL="http://127.0.0.1:$MOCK_PORT/__echo"
export DATA_DIR STORAGE_ENCRYPTION_KEY JWT_SECRET API_KEY_SECRET TROUTEAI_KIRO_RUNTIME_URL \
  TROUTEAI_HEALTHCHECK_SKIP_PROVIDERS NO_NETWORK_LOG TROUTEAI_PROXY_ECHO_URL

node "$HERE/mock-kiro.mjs" "$MOCK_PORT" > "$DATA/mock.log" 2>&1 &
MOCK_PID=$!
waited=0
until grep -q "mock kiro on" "$DATA/mock.log" 2>/dev/null; do
  waited=$((waited + 1))
  if [ "$waited" -gt 600 ] || ! kill -0 "$MOCK_PID" 2>/dev/null; then
    echo "FAIL  the fake Kiro (pid $MOCK_PID, port $MOCK_PORT) did not start in 120 s or exited"
    tail -5 "$DATA/mock.log"
    exit 1
  fi
  sleep 0.2
done

cd "$APP_DIR" || exit 1
CONN_ID=$(KIRO_SEED_ACCOUNTS=1 npx --no-install tsx --tsconfig tsconfig.json "$HERE/kiro-seed.mts" 2>"$DATA/seed.err" | grep '^CONN_ID=' | tail -1 | cut -d= -f2)
if [ -z "$CONN_ID" ]; then
  echo "FAIL  could not add the Kiro test connection"
  grep -v '^\[' "$DATA/seed.err"
  exit 1
fi

PORT="$PORT" INITIAL_PASSWORD="$PASSWORD" node --import "$HERE/../checks/no-network.mjs" app.cjs > "$LOG" 2>&1 &
APP_PID=$!
waited=0
until grep -q "listening on" "$LOG" 2>/dev/null; do
  waited=$((waited + 1))
  if [ "$waited" -gt 90 ] || ! kill -0 "$APP_PID" 2>/dev/null; then
    echo "TRouteAI did not start. Last log lines:"
    tail -30 "$LOG"
    exit 1
  fi
  sleep 1
done

# Admin login and a temporary API key, written as the key file the conformance script reads.
node --input-type=module -e '
import { writeFileSync } from "node:fs";
const [base, password, file] = process.argv.slice(1);
const login = await fetch(base + "/api/auth/login", { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify({ password }) });
const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
const key = await (await fetch(base + "/api/keys", { method: "POST", headers: { origin: base, cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "kiro-mock-key" }) })).json();
if (!key.key) { console.log("FAIL  could not create an API key"); process.exit(1); }
writeFileSync(file, `id ${key.id || "-"}\n${key.key}\n`, { mode: 0o600 });
' "http://127.0.0.1:$PORT" "$PASSWORD" "$DATA/key" || exit 1

node "$HERE/anthropic-conformance.mjs" "$DATA/key" "http://127.0.0.1:$PORT" kiro/claude-sonnet-5
STATUS=$?
node "$HERE/kiro-stream-failures.mjs" "$DATA/key" "http://127.0.0.1:$PORT" kiro/claude-sonnet-5 \
  "http://127.0.0.1:$MOCK_PORT" || STATUS=1
node "$HERE/vision-e2e.mjs" "$DATA/key" "http://127.0.0.1:$PORT" "http://127.0.0.1:$MOCK_PORT" || STATUS=1
# KIRO_MOCK_CLAUDE_CODE=1: also real Claude Code (the installed `claude`) through the server, in
# the sixteen scenarios of claude-code-e2e.mjs (tools, thinking, compaction, refusals, retries,
# an interrupt, a sub-agent, ...), each with its own temporary config and project folder.
if [ "${KIRO_MOCK_CLAUDE_CODE:-0}" = "1" ] && command -v claude >/dev/null 2>&1; then
  node "$HERE/claude-code-e2e.mjs" "$DATA/key" "http://127.0.0.1:$PORT" \
    "http://127.0.0.1:$MOCK_PORT" kiro/claude-sonnet-5 || STATUS=1
fi
if [ -s "$NO_NETWORK_LOG" ]; then
  HOSTS=$(sed 's/^no-network: [a-z]* \([^ ]*\) refused.*/\1/' "$NO_NETWORK_LOG" | sort | uniq -c |
    awk '{ printf "%s%s (%s)", (NR > 1 ? ", " : ""), $2, $1 }')
  echo "FAIL  the server under test tried to reach other computers: $HOSTS"
  STATUS=1
else
  echo "PASS  the server under test reached no other computer"
fi
# A check failed or a request was refused: say whether the server under test still runs, and
# keep its whole log, so the cause can be read afterwards (run.sh prints the SERVER lines).
if [ "$STATUS" -ne 0 ]; then
  KEPT=${KIRO_MOCK_KEEP_LOG:-${TMPDIR:-/tmp}/trouteai-kiromock-failed-$$.log}
  if kill -0 "$APP_PID" 2>/dev/null; then
    state="still runs"
  else
    wait "$APP_PID"
    state="had ended before the checks did (exit $?)"
  fi
  cp "$LOG" "$KEPT" 2>/dev/null
  echo "SERVER  the server under test (pid $APP_PID, port $PORT) $state; whole log: $KEPT; its last lines:"
  tail -8 "$LOG" | sed 's/^/SERVER    /'
fi
exit $STATUS
