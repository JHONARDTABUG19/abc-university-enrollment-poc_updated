#!/usr/bin/env bash
# TC-04 (H4): when a later step of the enrollment saga fails, the reserved seats are released and the
# enrollment ends in a consistent ROLLED_BACK state within 2 seconds.
#   Scenario A: injected failure (simulatePaymentFailure), repeated RUNS times (after 1 warm-up).
#   Scenario B: real downstream outage - the Payment Status Service container is stopped (needs Docker).
# Usage: bash tests/tc04-saga-rollback.sh        (env: RUNS=20 SKIP_FAULT_B=1)
set -Eeuo pipefail
source "$(dirname "$0")/lib.sh"
TC=tc04; RUNS="${RUNS:-20}"; LIMIT_MS=2000
gateway_up || finish $TC INCONCLUSIVE "Gateway not reachable at $GATEWAY - start the stack first."
STUDENT=$(login student1); REG=$(login registrar1)
RUN_ID=$(date +%s); : > "$EVID/tc04_runs.csv"; echo "scenario,run,http,roundtrip_ms,compensation_ms,status,seats_restored" >> "$EVID/tc04_runs.csv"

enroll_fail() {  # enroll_fail <label> <simulate:true|false>  -> sets CODE RT_MS BODY ENR_ID COMP_MS
  local body_json="{\"studentId\":\"STU-0001\",\"academicYear\":\"2026-2027\",\"semester\":\"1\",\"sections\":[\"SEC-101\"],\"simulatePaymentFailure\":$2}"
  local out; out=$(curl -s -D "$EVID/tc04_hdr.txt" -o "$EVID/tc04_body.json" -w '%{http_code} %{time_total}' \
    -X POST "$GATEWAY/api/v1/enrollments" -H 'Content-Type: application/json' -H "Authorization: Bearer $STUDENT" \
    -H "Idempotency-Key: tc04-$RUN_ID-$1-$RANDOM$RANDOM" -d "$body_json")
  CODE=${out%% *}; RT_MS=$(python3 -c "print(int(float('${out##* }')*1000))")
  ENR_ID=$(json_get enrollmentId < "$EVID/tc04_body.json"); COMP_MS=$(json_get compensationMs < "$EVID/tc04_body.json")
  TRACE=$(grep -i '^x-trace-id' "$EVID/tc04_hdr.txt" | awk '{print $2}' | tr -d '\r' | head -1 || true)
}

BEFORE=$(seat_count SEC-101 "$STUDENT")
echo "SEC-101 enrolled seats before test: $BEFORE"
echo "== Warm-up (not measured) =="; enroll_fail warm true; echo "warm-up HTTP $CODE"

IDS=(); FAILS=0; declare -a RTS=() COMPS=()
echo "== Scenario A: injected payment failure x $RUNS =="
for i in $(seq 1 "$RUNS"); do
  enroll_fail A true
  STATUS=$(curl -fsS "$GATEWAY/api/v1/enrollments/$ENR_ID/status" -H "Authorization: Bearer $STUDENT" | json_get enrollmentStatus || true)
  AFTER=$(seat_count SEC-101 "$STUDENT"); RESTORED=$([[ "$AFTER" == "$BEFORE" ]] && echo yes || echo NO)
  echo "A,$i,$CODE,$RT_MS,${COMP_MS:-},$STATUS,$RESTORED" >> "$EVID/tc04_runs.csv"
  IDS+=("$ENR_ID"); RTS+=("$RT_MS"); COMPS+=("${COMP_MS:-0}")
  if [[ "$CODE" != 502 || "$STATUS" != ROLLED_BACK || "$RESTORED" != yes || "$RT_MS" -ge $LIMIT_MS ]]; then
    FAILS=$((FAILS+1)); echo "  run $i: HTTP $CODE status=$STATUS seats_restored=$RESTORED roundtrip=${RT_MS}ms  <-- FAIL"
  fi
done
echo "  trace id of last run: ${TRACE:-n/a}"

# Consistency: no rolled-back enrollment may appear as SUBMITTED or CONFIRMED in the review queue.
LEAK=0
for st in SUBMITTED CONFIRMED; do
  Q=$(curl -fsS "$GATEWAY/api/v1/enrollments?status=$st" -H "Authorization: Bearer $REG")
  for id in "${IDS[@]}"; do [[ "$Q" == *"$id"* ]] && LEAK=$((LEAK+1)); done
done
echo "Rolled-back enrollments leaked into SUBMITTED/CONFIRMED queues: $LEAK"

B_STATUS="skipped"; B_RT=""; B_RESTORED=""
if [[ -z "${SKIP_FAULT_B:-}" ]] && have_docker; then
  echo "== Scenario B: Payment Status Service is down (real outage) =="
  trap 'dc start payment-status-service >/dev/null 2>&1 || true' EXIT
  dc stop payment-status-service >/dev/null 2>&1
  enroll_fail B false
  B_RT=$RT_MS; B_CODE=$CODE
  B_STATUS=$(curl -fsS "$GATEWAY/api/v1/enrollments/$ENR_ID/status" -H "Authorization: Bearer $STUDENT" | json_get enrollmentStatus || true)
  AFTER=$(seat_count SEC-101 "$STUDENT"); B_RESTORED=$([[ "$AFTER" == "$BEFORE" ]] && echo yes || echo NO)
  echo "B,1,$B_CODE,$B_RT,${COMP_MS:-},$B_STATUS,$B_RESTORED" >> "$EVID/tc04_runs.csv"
  echo "  HTTP $B_CODE status=$B_STATUS seats_restored=$B_RESTORED roundtrip=${B_RT}ms"
  dc start payment-status-service >/dev/null 2>&1; trap - EXIT
  for _ in $(seq 1 30); do curl -fsS http://localhost:3005/health >/dev/null 2>&1 && break; sleep 1; done
  [[ "$B_CODE" == 502 && "$B_STATUS" == ROLLED_BACK && "$B_RESTORED" == yes && "$B_RT" -lt $LIMIT_MS ]] || FAILS=$((FAILS+1))
else
  echo "== Scenario B skipped (Docker not available or SKIP_FAULT_B set) =="
fi

if have_docker; then
  dc logs --no-log-prefix --since 10m enrollment-processing-service 2>/dev/null | grep '"log":"saga"' > "$EVID/tc04_saga_log.txt" || true
  echo "Saga log lines captured (original + compensating steps, with timestamps): $(wc -l < "$EVID/tc04_saga_log.txt")"
fi

python3 - "$EVID" "$FAILS" "$LEAK" "$B_STATUS" <<'PY' > "$EVID/tc04_metrics.json"
import csv, json, sys
evid, fails, leak, b = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
rows = [r for r in csv.DictReader(open(f"{evid}/tc04_runs.csv")) if r["scenario"] == "A"]
rt = sorted(int(r["roundtrip_ms"]) for r in rows)
comp = sorted(int(r["compensation_ms"]) for r in rows if r["compensation_ms"])
p95 = lambda a: a[min(len(a)-1, int(round(.95*(len(a)-1))))] if a else None
print(json.dumps({"runs": len(rows), "failed_runs": fails, "leaked_into_queues": leak,
  "roundtrip_ms": {"p95": p95(rt), "max": rt[-1] if rt else None},
  "server_compensation_ms": {"p95": p95(comp), "max": comp[-1] if comp else None},
  "scenario_b": b, "threshold_ms": 2000}))
PY
cat "$EVID/tc04_metrics.json"; echo
MAXRT=$(python3 -c 'import json;print(json.load(open("'"$EVID"'/tc04_metrics.json"))["roundtrip_ms"]["max"])')
if [[ $FAILS -eq 0 && $LEAK -eq 0 ]]; then
  finish $TC PASSED "All $RUNS injected failures ended ROLLED_BACK with seats restored; slowest end-to-end rollback ${MAXRT} ms (< 2000 ms); no inconsistent records. Scenario B (real outage): $B_STATUS." "$EVID/tc04_metrics.json"
else
  finish $TC FAILED "$FAILS run(s) violated consistency or the 2 s threshold; $LEAK leaked record(s). Slowest rollback ${MAXRT} ms. See $EVID/tc04_runs.csv." "$EVID/tc04_metrics.json"
fi
