#!/usr/bin/env bash
# TC-01 (H1): enrollment-status and payment-status events are delivered through Kafka (Redpanda)
# with no loss and < 200 ms delivery latency (p95).
#   Leg 1: N concurrent enrollments that trigger the saga rollback -> N enrollment.status.changed events.
#   Leg 2: one full lifecycle -> enrollment SUBMITTED/CONFIRMED + payment FOR_REVIEW/VERIFIED events.
# Latency = time the Notification Service consumed the event minus the event's occurredAt.
# Usage: bash tests/tc01-event-delivery.sh        (env: N=100 CONC=10)
set -Eeuo pipefail
source "$(dirname "$0")/lib.sh"
TC=tc01; N="${N:-100}"; CONC="${CONC:-10}"
gateway_up || finish $TC INCONCLUSIVE "Gateway not reachable at $GATEWAY - start the stack first."

STUDENT=$(login student1); STAFF=$(login admin1); ACCT=$(login accounting1); REG=$(login registrar1)
RUN_ID=$(date +%s)
notif_json() { curl -fsS "$GATEWAY/api/v1/notifications" -H "Authorization: Bearer $STAFF"; }
notif_count() { notif_json | python3 -c 'import json,sys; print(json.load(sys.stdin)["count"])'; }
wait_for_count() {  # wait_for_count <target> <timeout_s>
  for _ in $(seq 1 $(( $2 * 2 ))); do
    [[ "$(notif_count)" -ge "$1" ]] && return 0; sleep 0.5
  done; return 1
}
analyze() {  # analyze <before_index> <outfile> [enrollmentId]  -> metrics json
  notif_json | python3 -c '
import json, sys
before = int(sys.argv[1]); enr = sys.argv[2] if len(sys.argv) > 2 else ""
items = json.load(sys.stdin)["notifications"][before:]
sent = [n for n in items if n["status"] == "SENT"]
failed = [n for n in items if n["status"] == "FAILED"]
lat = sorted(n["deliveryLatencyMs"] for n in sent)
def pct(p): return lat[min(len(lat)-1, int(round(p/100*(len(lat)-1))))] if lat else None
ids = [n["notificationId"] for n in items]
by_type = {}
for n in items:
    if not enr or n.get("enrollmentId") == enr:
        by_type[n["eventType"]] = by_type.get(n["eventType"], 0) + 1
print(json.dumps({"delivered": len(items), "sent": len(sent), "failed": len(failed),
  "duplicates": len(ids) - len(set(ids)), "latency_ms": {"min": lat[0] if lat else None,
  "p50": pct(50), "p95": pct(95), "max": lat[-1] if lat else None}, "by_event_type_for_enrollment": by_type}))
' "$1" "${3:-}" > "$2"
}

echo "== Leg 1: $N concurrent enrollment events (concurrency $CONC) =="
BEFORE=$(notif_count)
export GATEWAY STUDENT RUN_ID
seq 1 "$N" | xargs -P "$CONC" -I{} bash -c '
  out=$(curl -s -o /dev/null -w "%{http_code} %{time_total}" -X POST "$GATEWAY/api/v1/enrollments" \
    -H "Content-Type: application/json" -H "Authorization: Bearer $STUDENT" \
    -H "Idempotency-Key: tc01-$RUN_ID-{}" \
    -d "{\"studentId\":\"STU-0001\",\"academicYear\":\"2026-2027\",\"semester\":\"1\",\"sections\":[\"SEC-101\"],\"simulatePaymentFailure\":true}")
  echo "{} $out"' > "$EVID/tc01_requests.txt"
PRODUCED=$(awk '$2==502' "$EVID/tc01_requests.txt" | wc -l | tr -d ' ')
echo "Requests accepted and event-producing (HTTP 502 saga rollback): $PRODUCED / $N"
[[ "$PRODUCED" -ge $(( N * 9 / 10 )) ]] || finish $TC INCONCLUSIVE "Only $PRODUCED of $N requests produced events (see $EVID/tc01_requests.txt). Check rate limiting / service health."
wait_for_count $(( BEFORE + PRODUCED )) 30 || echo "WARN: not all events were consumed within 30 s"
analyze "$BEFORE" "$EVID/tc01_leg1.json"
echo "Leg 1:"; cat "$EVID/tc01_leg1.json"; echo

echo "== Leg 2: full enrollment + payment lifecycle =="
SEM="P$(date +%s | tail -c 7)"; BEFORE2=$(notif_count)
ENR=$(curl -fsS -X POST "$GATEWAY/api/v1/enrollments" -H "Content-Type: application/json" \
  -H "Authorization: Bearer $STUDENT" -H "Idempotency-Key: tc01-life-$RUN_ID" \
  -d "{\"studentId\":\"STU-0001\",\"academicYear\":\"2026-2027\",\"semester\":\"$SEM\",\"sections\":[\"SEC-101\"]}" | json_get enrollmentId)
echo "Enrollment: $ENR"
PAY=""
for _ in $(seq 1 20); do
  PAY=$(curl -fsS "$GATEWAY/api/v1/payments?enrollmentId=$ENR" -H "Authorization: Bearer $ACCT" 2>/dev/null || true)
  [[ "$PAY" == *'"paymentStatus":"PENDING"'* ]] && break; sleep 1
done
[[ "$PAY" == *PENDING* ]] || finish $TC FAILED "Payment record was not created from the enrollment event (event lost or delayed > 20 s)."
PAY_ID=$(json_get paymentId <<< "$PAY")
curl -fsS -X POST http://localhost:4001/payments -H 'Content-Type: application/json' \
  -d "{\"enrollmentId\":\"$ENR\",\"referenceNumber\":\"TC01-$ENR\",\"amount\":12500}" >/dev/null
curl -fsS -X POST "$GATEWAY/api/v1/payments/poll" -H "Authorization: Bearer $ACCT" >/dev/null
curl -fsS -X PATCH "$GATEWAY/api/v1/payments/$PAY_ID" -H 'Content-Type: application/json' -H "Authorization: Bearer $ACCT" \
  -d '{"paymentStatus":"VERIFIED","remarks":"TC-01 lifecycle"}' >/dev/null
curl -fsS -X PATCH "$GATEWAY/api/v1/enrollments/$ENR/review" -H 'Content-Type: application/json' -H "Authorization: Bearer $REG" \
  -d '{"enrollmentStatus":"CONFIRMED"}' >/dev/null
wait_for_count $(( BEFORE2 + 4 )) 20 || echo "WARN: fewer than 4 lifecycle events consumed within 20 s"
analyze "$BEFORE2" "$EVID/tc01_leg2.json" "$ENR"
echo "Leg 2:"; cat "$EVID/tc01_leg2.json"; echo

LAG="n/a"
if have_docker; then
  dc exec -T redpanda rpk group describe notification-group > "$EVID/tc01_consumer_group.txt" 2>&1 || true
  dc exec -T redpanda rpk topic describe enrollment.status.changed payment.status.updated > "$EVID/tc01_topics.txt" 2>&1 || true
  LAG=$(grep -i 'TOTAL-LAG' "$EVID/tc01_consumer_group.txt" | awk '{print $2}' | head -1 || true); LAG="${LAG:-n/a}"
fi
echo "Notification consumer group lag after test: $LAG"

python3 - "$EVID" "$PRODUCED" "$LAG" <<'PY' > "$EVID/tc01_metrics.json"
import json, sys
evid, produced, lag = sys.argv[1], int(sys.argv[2]), sys.argv[3]
l1 = json.load(open(f"{evid}/tc01_leg1.json")); l2 = json.load(open(f"{evid}/tc01_leg2.json"))
t = l2["by_event_type_for_enrollment"]
checks = {
  "leg1_all_events_delivered": l1["delivered"] >= produced,
  "leg1_no_failed_or_duplicate": l1["failed"] == 0 and l1["duplicates"] == 0,
  "leg1_p95_lt_200ms": l1["latency_ms"]["p95"] is not None and l1["latency_ms"]["p95"] < 200,
  "leg2_enrollment_events_ge_2": t.get("enrollment.status.changed", 0) >= 2,
  "leg2_payment_events_ge_2": t.get("payment.status.updated", 0) >= 2,
  "leg2_p95_lt_200ms": l2["latency_ms"]["p95"] is not None and l2["latency_ms"]["p95"] < 200,
  "no_consumer_lag": lag in ("0", "n/a"),
}
print(json.dumps({"events_produced_leg1": produced, "leg1": l1, "leg2": l2, "consumer_lag": lag, "checks": checks}))
PY
python3 -c '
import json,sys; m=json.load(open(sys.argv[1])); c=m["checks"]
print("\n".join(("PASS  " if v else "FAIL  ")+k for k,v in c.items()))
sys.exit(0 if all(c.values()) else 1)' "$EVID/tc01_metrics.json" && OK=1 || OK=0
P95_1=$(python3 -c 'import json;print(json.load(open("'"$EVID"'/tc01_metrics.json"))["leg1"]["latency_ms"]["p95"])')
MAX_1=$(python3 -c 'import json;print(json.load(open("'"$EVID"'/tc01_metrics.json"))["leg1"]["latency_ms"]["max"])')
if [[ $OK == 1 ]]; then finish $TC PASSED "$PRODUCED events produced and all consumed, none lost/duplicated, p95 latency ${P95_1} ms (max ${MAX_1} ms) < 200 ms; payment events verified in lifecycle leg." "$EVID/tc01_metrics.json"
else finish $TC FAILED "One or more TC-01 checks failed (p95 ${P95_1} ms, max ${MAX_1} ms) - see $EVID/tc01_metrics.json." "$EVID/tc01_metrics.json"; fi
