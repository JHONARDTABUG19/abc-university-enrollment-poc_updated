#!/usr/bin/env bash
# One-command execution of the whole POC test plan (ADD Sec. 9.4/9.5).
#   bash tests/run-poc-tests.sh            # smoke test + TC-01..TC-05, writes tests/results/<timestamp>/REPORT.md
#   TESTS="tc01 tc04" bash tests/run-poc-tests.sh   # run a subset
# Order: functional first, load next, destructive (failure injection) last.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && (pwd -W 2>/dev/null || pwd))"
export EVID="$ROOT/tests/results/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$EVID"; ln -sfn "$EVID" "$ROOT/tests/results/latest" 2>/dev/null || true
export GATEWAY="${GATEWAY:-http://localhost:8000}"
TESTS="${TESTS:-smoke tc01 tc04 tc05 tc02 tc03}"
declare -A SCRIPT=([tc01]=tc01-event-delivery.sh [tc02]=tc02-load-test.sh [tc03]=tc03-failure-recovery.sh [tc04]=tc04-saga-rollback.sh [tc05]=tc05-security-ratelimit.sh)
echo "Evidence folder: $EVID"
for t in $TESTS; do
  echo; echo "################ $t ################"
  if [[ "$t" == smoke ]]; then
    bash "$ROOT/tests/verify-poc.sh" 2>&1 | tee "$EVID/smoke.log"; [[ ${PIPESTATUS[0]} -eq 0 ]] || { echo "Smoke test failed - fix the stack before running the TCs."; exit 1; }
  else
    bash "$ROOT/tests/${SCRIPT[$t]}" 2>&1 | tee "$EVID/$t.log"
  fi
done
python3 "$ROOT/tests/tools/build_report.py" "$EVID"
echo; echo "Full report: $EVID/REPORT.md"
