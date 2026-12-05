#!/bin/sh
# Every offline test suite (`npm run test:all`): the smoke test (`npm test`), the context-size
# and usage-limit routing suites, the status-code contract suite, the model list suite, what
# programs around the gateway rely on (fit), the idle check, the load playback, the first-byte timing, and the in-process checks that the
# smoke test does not run.
# Needs `npm run build` first. No account, no network beyond localhost, throwaway data folders.
# Runs the suites one after the other and exits non-zero when any of them failed.
#
#   sh tests/all.sh                        every suite: smoke, context, quota, status, answers,
#                                          models, fit, idle, load, speed, checks
#   sh tests/all.sh context quota checks   only the named suites
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
FAILED=""

suite() {
  name=$1
  shift
  echo
  echo "=== $name"
  if "$@"; then
    echo "=== $name: passed"
  else
    echo "=== $name: FAILED"
    FAILED="$FAILED $name"
  fi
}

[ $# -eq 0 ] && set -- smoke context quota status answers models fit restart idle load speed checks
for s in "$@"; do
  case "$s" in
    smoke) suite smoke sh "$HERE/smoke/run.sh" ;;
    context) suite context sh "$HERE/smoke/context.sh" ;;
    quota) suite quota sh "$HERE/smoke/quota.sh" ;;
    status) suite status sh "$HERE/smoke/status.sh" ;;
    answers) suite answers sh "$HERE/smoke/answers.sh" ;;
    models) suite models sh "$HERE/smoke/models.sh" ;;
    fit) suite fit sh "$HERE/smoke/fit.sh" ;;
    restart) suite restart sh "$HERE/smoke/restart.sh" ;;
    idle) suite idle sh "$HERE/smoke/idle.sh" ;;
    load) suite load sh "$HERE/smoke/load.sh" ;;
    speed) suite speed env SPEED_ASSERT=1 SPEED_SEQ=10 sh "$HERE/smoke/speed.sh" ;;
    # the checks the smoke test does not run already
    checks) suite checks sh "$HERE/checks/run.sh" check-context-overflow.mts \
      check-quota-windows.mts check-quota-skip.mts check-combo-all-accounts.mts \
      check-account-quota-words.mts check-kiro-identity.mts check-kiro-effort.mts \
      check-stream-flag.mts check-kiro-wire.mts check-kiro-openai-golden.mts \
      check-status-mapping.mts check-claude-upstream.mts check-claude-fixes.mts \
      check-claude-reference.mts check-vision.mts check-answer-model.mts \
      check-models-catalog.mts check-swaps.mts check-combo-status.mts \
      check-cache-pass.mts check-fair-queue.mts check-cost-view.mts \
      check-new-conversations.mts check-high-load.mts check-key-priority.mts \
      check-response-ids.mts check-externals.mts check-accounts-summary.mts \
      check-menu-places.mts check-home-connect.mts check-no-link-folds.mts check-theme-button.mts \
      check-easy-tokens.mts check-manage-routes.mts check-cache-truth.mts check-ready-route.mts check-cache-warm.mts check-db-reuse.mts check-db-reads.mts check-cluster-records.mts \
      check-built-platform.mts check-counter-log.mts check-kiro-conversation-id.mts \
      check-kiro-thinking-off.mts check-kiro-tool-choice.mts \
      check-kiro-claude-blocks.mts check-kiro-tool-turn.mts \
      check-kiro-tool-schemas.mts check-kiro-prefix.mts check-claude-wire.mts \
      check-cache-subscription.mts check-own-caller-headers.mts check-data-permissions.mts \
      check-pii-off.mts check-own-providers-only.mts check-missing-model.mts \
      check-round-robin-waits.mts check-priority-day.mts check-session-pins.mts check-round-robin-slots.mts \
      check-round-robin-cases.mts check-round-robin-refused-key.mts check-kiro-thinking-stream.mts \
      check-kiro-thinking-refusal.mts check-kiro-thinking-back.mts check-kiro-refusal-direct.mts \
      check-kiro-tool-names-back.mts check-kiro-answer-edges.mts check-kiro-tool-text.mts check-usage-ttft.mts \
      check-combo-sentences.mts check-claude-stream-error-end.mts check-kiro-thinking-line.mts check-round-robin-all-limited.mts \
      check-round-robin-all-limited-load.mts check-round-robin-kiro-limited.mts check-round-robin-kiro-limited-four.mts \
      check-claude-signatures.mts check-real-run-faults.mts \
      check-kiro-tool-name-history.mts check-s1-explicit-ceiling.mts ;;
    *) echo "unknown suite: $s (smoke, context, quota, status, answers, models, fit, restart, idle, load, speed, checks)"; exit 2 ;;
  esac
done

echo
if [ -n "$FAILED" ]; then
  echo "FAILED:$FAILED"
  exit 1
fi
echo "All suites passed."
