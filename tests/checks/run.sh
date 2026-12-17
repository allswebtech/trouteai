#!/bin/sh
# Runs in-process checks (tests/checks/check-*.mts) with tsx, each with its own throwaway
# DATA_DIR, and prints one summary line per check. No server, no network.
#
#   sh tests/checks/run.sh check-kiro-refusal.mts check-web-search.mts ...
#   sh tests/checks/run.sh                 every check in this folder
#   sh tests/checks/run.sh --suite         every check except those in not-here.txt (test:all)
#   sh tests/checks/run.sh --list          the names --suite runs, one per line
#
# A check fails when it prints a FAIL line, prints no PASS line, or exits non-zero; without a
# FAIL line its summary line counts it as 1 failed.
# CHECKS_VERBOSE=1 prints the full output of every check. CHECKS_JOBS=4 runs four checks at
# once (default 1); the summary lines still come in the order of the names.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
APP_DIR=$(cd "$HERE/../.." && pwd) || exit 1
cd "$APP_DIR" || exit 1

# The checks test:all runs: the folder, less the names in not-here.txt (each with its reason).
suite_list() {
  (cd "$HERE" && ls check-*.mts) | LC_ALL=C sort | while read -r f; do
    grep -q "^$f[[:space:]]" "$HERE/not-here.txt" || echo "$f"
  done
}

# One check: its output to $2/<check>.out, its exit code to $2/<check>.code.
if [ "${1:-}" = "--one" ]; then
  check=$2
  # Never start a check without its own data folder: an empty DATA_DIR means ~/.trouteai.
  CHECK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/trouteai-check.XXXXXX") || {
    echo "run.sh: no temporary data folder, the check was not started" > "$3/$check.out"
    exit 0
  }
  # Offline: no-network.mjs refuses every connection that leaves this computer, stand-ins.mts
  # answers the calls the gateway makes to the internet by itself (see tests/README.md).
  DATA_DIR="$CHECK_DIR" NODE_OPTIONS="--import $HERE/no-network.mjs ${NODE_OPTIONS:-}" \
    npx --no-install tsx --tsconfig tsconfig.json --import "$HERE/stand-ins.mts" "$HERE/$check" \
    > "$3/$check.out" 2>&1
  echo $? > "$3/$check.code"
  rm -rf "$CHECK_DIR"
  exit 0
fi

case "${1:-}" in
  --list) suite_list; exit 0 ;;
  --suite) set -- $(suite_list) ;;
esac
if [ $# -eq 0 ]; then
  set -- $(cd "$HERE" && ls check-*.mts)
fi

RESULTS=$(mktemp -d "${TMPDIR:-/tmp}/trouteai-checks.XXXXXX") || exit 1
printf "%s\n" "$@" | xargs -P "${CHECKS_JOBS:-1}" -I{} sh "$HERE/run.sh" --one {} "$RESULTS"

FAILED=0
for check in "$@"; do
  OUT=$(cat "$RESULTS/$check.out" 2>/dev/null)
  CODE=$(cat "$RESULTS/$check.code" 2>/dev/null || echo "not run")
  PASSES=$(printf "%s\n" "$OUT" | grep -c "^PASS")
  FAILS=$(printf "%s\n" "$OUT" | grep -c "^FAIL")
  # A check that crashed, was killed, was not run or printed no PASS line, without a FAIL line,
  # counts as one failed case, so the failed numbers of the rows add up to what did not pass.
  CRASHED=0
  if [ "$FAILS" -eq 0 ] && { [ "$PASSES" -eq 0 ] || [ "$CODE" != "0" ]; }; then
    CRASHED=1
    FAILS=1
  fi
  echo "  $check: $PASSES passed, $FAILS failed"
  [ "${CHECKS_VERBOSE:-0}" = "1" ] && printf "%s\n" "$OUT"
  if [ "$CRASHED" -eq 1 ]; then
    echo "    exit code $CODE, no FAIL line, counted as 1 failed; last lines:"
    printf "%s\n" "$OUT" | tail -10
    FAILED=1
  elif [ "$FAILS" -gt 0 ]; then
    printf "%s\n" "$OUT" | grep "^FAIL" | head -5
    FAILED=1
  fi
done
rm -rf "$RESULTS"
exit $FAILED
