#!/usr/bin/env bash
# TC-03 (H3): a crashed service is restarted automatically, no committed data is lost, the recovery
# time is < 30 s (RTO), and unrelated services/databases keep working during the outage.
#   default       : kill course-section-service (owns course_section_db)
#   FAULT=postgres: kill the Postgres container (all service-owned databases) - harsher, optional
# Failure injection crashes the container's main process (kill -INT 1) + the `restart: unless-stopped` policy in docker-compose.yml
# (the Compose equivalent of the Kubernetes self-healing / LitmusChaos pod-kill described in ADD 9.4).
# Usage: bash tests/tc03-failure-recovery.sh        (env: FAULT=postgres)
set -Eeuo pipefail
source "$(dirname "$0")/lib.sh"
TC=tc03; FAULT="${FAULT:-service}"
if [[ "$FAULT" == postgres ]]; then TARGET=postgres; MODE=postgres; else TARGET=course-section-service; MODE=service; fi
gateway_up || finish $TC INCONCLUSIVE "Gateway not reachable at $GATEWAY - start the stack first."
have_docker || finish $TC INCONCLUSIVE "Docker Compose is required to inject the failure (run from the project folder)."
STU=$(login student1); STAFF=$(login registrar1); RUN_ID=$(date +%s)

snapshot() {  # snapshot <outfile>: committed enrollments (id:status) + seat counts
  { curl -fsS "$GATEWAY/api/v1/enrollments" -H "Authorization: Bearer $STAFF" | python3 -c '
import json,sys
for e in sorted(json.load(sys.stdin)["enrollments"], key=lambda e: e["enrollmentId"]):
    print("enrollment", e["enrollmentId"], e["enrollmentStatus"])'
    curl -fsS "$GATEWAY/api/v1/sections" -H "Authorization: Bearer $STU" | python3 -c '
import json,sys
for s in json.load(sys.stdin)["sections"]: print("section", s["sectionId"], s["enrolledCount"])'
  } > "$1"
}

echo "== Step 1-2: normal read/write, then record committed state =="
SEM="F$(date +%s | tail -c 7)"
MARK=$(curl -fsS -X POST "$GATEWAY/api/v1/enrollments" -H 'Content-Type: application/json' -H "Authorization: Bearer $STU" \
  -H "Idempotency-Key: tc03-$RUN_ID" -d "{\"studentId\":\"STU-0001\",\"academicYear\":\"2026-2027\",\"semester\":\"$SEM\",\"sections\":[\"SEC-101\"]}" | json_get enrollmentId)
echo "Committed marker enrollment: $MARK"
sleep 2; snapshot "$EVID/tc03_before.txt"; wc -l < "$EVID/tc03_before.txt" | xargs echo "records snapshotted:"

echo "== Step 3-4: inject failure ($TARGET killed) and measure recovery =="
PROBE=$(python3 "$TOOLS/failover_probe.py" "$GATEWAY" "$ROOT" "$TARGET" "$MODE" "$STU" "$STAFF")
echo "$PROBE" | tee "$EVID/tc03_probe.json"
dc ps -a --format '{{.Service}} {{.State}}' > "$EVID/tc03_containers_after.txt" 2>&1 || true
dc logs --no-log-prefix --since 3m "$TARGET" > "$EVID/tc03_${TARGET}_logs.txt" 2>&1 || true
[[ "$MODE" == postgres ]] && sleep 5   # let Node services finish reconnecting before verifying

echo "== Step 5: verify committed records =="
snapshot "$EVID/tc03_after.txt" || true
if diff -u "$EVID/tc03_before.txt" "$EVID/tc03_after.txt" > "$EVID/tc03_diff.txt"; then DATA_OK=1; echo "No committed record changed or disappeared."; else DATA_OK=0; cat "$EVID/tc03_diff.txt"; fi
grep -q "$MARK" "$EVID/tc03_after.txt" && MARK_OK=1 || MARK_OK=0
WRITE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$GATEWAY/api/v1/enrollments" -H 'Content-Type: application/json' -H "Authorization: Bearer $STU" \
  -H "Idempotency-Key: tc03-post-$RUN_ID" -d '{"studentId":"STU-0001","academicYear":"2026-2027","semester":"1","sections":["SEC-101"],"simulatePaymentFailure":true}')
[[ "$WRITE" == 502 ]] && WRITE_OK=1 || WRITE_OK=0   # 502 = reserve + release + persist all worked end to end

python3 - "$PROBE" "$DATA_OK" "$MARK_OK" "$WRITE_OK" <<'PY' > "$EVID/tc03_metrics.json"
import json, sys
p = json.loads(sys.argv[1]); data_ok, mark_ok, write_ok = (sys.argv[i] == "1" for i in (2, 3, 4))
iso = p["isolation_failures_during_outage"]
checks = {
  "outage_observed": p["outage_observed"],
  "recovered_automatically": p["recovered"],
  "rto_lt_30s": p["rto_seconds"] is not None and p["rto_seconds"] < 30,
  "no_committed_data_lost": data_ok and mark_ok,
  "writes_work_after_recovery": write_ok,
}
if p["mode"] == "service": checks["unrelated_services_stayed_up"] = not iso
print(json.dumps({"probe": p, "checks": checks}))
PY
python3 -c '
import json,sys; m=json.load(open(sys.argv[1])); c=m["checks"]
print("\n".join(("PASS  " if v else "FAIL  ")+k for k,v in c.items()))
sys.exit(0 if all(c.values()) else 1)' "$EVID/tc03_metrics.json" && OK=1 || OK=0
RTO=$(python3 -c 'import json;print(json.load(open("'"$EVID"'/tc03_metrics.json"))["probe"]["rto_seconds"])')
if [[ "$(python3 -c 'import json;print(json.load(open("'"$EVID"'/tc03_metrics.json"))["probe"]["outage_observed"])')" == False ]]; then
  finish $TC INCONCLUSIVE "The outage was never observed by the probe, so recovery time cannot be measured." "$EVID/tc03_metrics.json"
elif [[ $OK == 1 ]]; then finish $TC PASSED "$TARGET killed; automatic recovery in ${RTO} s (< 30 s RTO); all committed records intact; writes succeed after recovery; unrelated services stayed up." "$EVID/tc03_metrics.json"
else finish $TC FAILED "TC-03 check(s) failed (recovery ${RTO} s) - see $EVID/tc03_metrics.json." "$EVID/tc03_metrics.json"; fi
