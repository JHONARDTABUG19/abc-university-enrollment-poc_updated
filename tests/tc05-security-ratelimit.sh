#!/usr/bin/env bash
# TC-05 (H5): unauthorized requests are rejected, RBAC is enforced server-side, and the gateway's
# per-user rate limit throttles an abusive session without blocking a legitimate one.
#   Part 1: missing / malformed / forged / expired / alg=none tokens  -> 401
#   Part 2: role-based access (student, accounting, registrar, admin)  -> 403 / 200
#   Part 3: per-user rate limit under flood (python burst; k6 version: tests/k6/rate-limit-abuse.js)
# Usage: bash tests/tc05-security-ratelimit.sh
set -Eeuo pipefail
source "$(dirname "$0")/lib.sh"
TC=tc05; : > "$EVID/tc05_checks.txt"; FAILS=0; TOTAL=0
gateway_up || finish $TC INCONCLUSIVE "Gateway not reachable at $GATEWAY - start the stack first."

expect() {  # expect <name> <allowed codes, e.g. "401|403"> <curl args...>
  local name="$1" allowed="$2"; shift 2
  local code; code=$(curl -s -o /dev/null -w '%{http_code}' "$@" || echo 000)
  TOTAL=$((TOTAL+1))
  if [[ "$code" =~ ^($allowed)$ ]]; then echo "PASS  $name (HTTP $code)" | tee -a "$EVID/tc05_checks.txt"
  else echo "FAIL  $name (expected $allowed, got $code)" | tee -a "$EVID/tc05_checks.txt"; FAILS=$((FAILS+1)); fi
}
J='Content-Type: application/json'
STU=$(login student1); ACC=$(login accounting1); REG=$(login registrar1); ADM=$(login admin1); STU2=$(login student2)
EXPIRED=$(python3 "$TOOLS/forge_jwt.py" expired Student STU-0001)
BADSIG=$(python3 "$TOOLS/forge_jwt.py" badsig "IT Administrator" STU-0001)
NONE=$(python3 "$TOOLS/forge_jwt.py" none "IT Administrator" STU-0001)

echo "== Part 1: unauthenticated / invalid tokens =="
expect "no token -> course catalog (Go service)"      401 "$GATEWAY/api/v1/sections"
expect "no token -> enrollment queue (Node service)"  401 "$GATEWAY/api/v1/enrollments"
expect "no token -> submit enrollment"                401 -X POST "$GATEWAY/api/v1/enrollments" -H "$J" -d '{}'
expect "no token -> payments"                         401 "$GATEWAY/api/v1/payments"
expect "no token -> notifications"                    401 "$GATEWAY/api/v1/notifications"
expect "no token -> audit logs (read)"                401 "$GATEWAY/api/v1/audit-logs"
expect "no token -> audit logs (forge entry)"         "401|403" -X POST "$GATEWAY/api/v1/audit-logs" -H "$J" -d '{"actorId":"x","action":"FORGED","resource":"x"}'
expect "malformed token -> catalog"                   401 "$GATEWAY/api/v1/sections" -H "Authorization: Bearer not.a.jwt"
expect "malformed token -> enrollments"               401 "$GATEWAY/api/v1/enrollments" -H "Authorization: Bearer garbage"
expect "wrong-secret signature -> catalog"            401 "$GATEWAY/api/v1/sections" -H "Authorization: Bearer $BADSIG"
expect "wrong-secret signature -> enrollments"        401 "$GATEWAY/api/v1/enrollments" -H "Authorization: Bearer $BADSIG"
expect "expired token -> catalog"                     401 "$GATEWAY/api/v1/sections" -H "Authorization: Bearer $EXPIRED"
expect "expired token -> enrollments"                 401 "$GATEWAY/api/v1/enrollments" -H "Authorization: Bearer $EXPIRED"
expect "alg=none token -> catalog"                    401 "$GATEWAY/api/v1/sections" -H "Authorization: Bearer $NONE"
expect "alg=none token -> enrollments"                401 "$GATEWAY/api/v1/enrollments" -H "Authorization: Bearer $NONE"
expect "wrong password -> login"                      401 -X POST "$GATEWAY/api/v1/auth/login" -H "$J" -d '{"username":"student1","password":"wrong"}'

echo "== Part 2: role-based access control =="
expect "student -> catalog (allowed)"                 200 "$GATEWAY/api/v1/sections" -H "Authorization: Bearer $STU"
expect "student -> enrollment review queue"           403 "$GATEWAY/api/v1/enrollments" -H "Authorization: Bearer $STU"
expect "student -> payment ledger"                    403 "$GATEWAY/api/v1/payments" -H "Authorization: Bearer $STU"
expect "student -> audit logs"                        403 "$GATEWAY/api/v1/audit-logs" -H "Authorization: Bearer $STU"
expect "student -> enroll ANOTHER student"            403 -X POST "$GATEWAY/api/v1/enrollments" -H "$J" -H "Authorization: Bearer $STU" \
  -d '{"studentId":"STU-0002","academicYear":"2026-2027","semester":"1","sections":["SEC-101"]}'
expect "student2 -> section reserve (internal only)"  403 -X POST "$GATEWAY/api/v1/sections/reserve" -H "$J" -H "Authorization: Bearer $STU2" -d '{"sectionIds":["SEC-101"]}'
expect "accounting -> enrollment review queue"        403 "$GATEWAY/api/v1/enrollments" -H "Authorization: Bearer $ACC"
expect "registrar -> audit logs"                      403 "$GATEWAY/api/v1/audit-logs" -H "Authorization: Bearer $REG"
expect "registrar -> enrollment review queue (allowed)" 200 "$GATEWAY/api/v1/enrollments" -H "Authorization: Bearer $REG"
expect "accounting -> payment ledger (allowed)"       200 "$GATEWAY/api/v1/payments" -H "Authorization: Bearer $ACC"
expect "admin -> audit logs (allowed)"                200 "$GATEWAY/api/v1/audit-logs" -H "Authorization: Bearer $ADM"
expect "student -> own notification feed (allowed)"   200 "$GATEWAY/api/v1/notifications" -H "Authorization: Bearer $STU"

echo "== Part 3: per-user rate limiting under flood =="
BURST=$(python3 "$TOOLS/burst.py" "$GATEWAY" "$STU" "$STU2" "${BURST_SECONDS:-8}")
echo "$BURST" | tee "$EVID/tc05_burst.json"
RL_STATUS=$(python3 - "$BURST" <<'PY'
import json, sys
b = json.loads(sys.argv[1]); a = b["abuser_codes"]; l = b["legit_codes"]
a429 = a.get("429", 0); l429 = l.get("429", 0); l200 = l.get("200", 0)
if b["abuser_rps"] < 450: print("INCONCLUSIVE"); sys.exit()   # generator too slow to exceed the 400 rps/user limit
print("PASS" if (a429 > 0 and l429 == 0 and l200 > 0) else "FAIL")
PY
)
case "$RL_STATUS" in
  PASS) echo "PASS  abusive user throttled (HTTP 429) while the legitimate user was never blocked" | tee -a "$EVID/tc05_checks.txt";;
  FAIL) echo "FAIL  rate limiting: abuser not throttled, or the legitimate user was throttled" | tee -a "$EVID/tc05_checks.txt"; FAILS=$((FAILS+1));;
  *)    echo "INFO  load generator reached < 450 req/s - cannot exceed the 400 req/s per-user limit; rerun with k6: k6 run tests/k6/rate-limit-abuse.js" | tee -a "$EVID/tc05_checks.txt";;
esac
TOTAL=$((TOTAL+1))

python3 - "$EVID" "$TOTAL" "$FAILS" "$RL_STATUS" <<'PY' > "$EVID/tc05_metrics.json"
import json, sys
evid, total, fails, rl = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
print(json.dumps({"checks_total": total, "checks_failed": fails, "rate_limit_result": rl,
                  "burst": json.load(open(f"{evid}/tc05_burst.json")),
                  "rate_limit_policy": "400/second and 20000/minute per bearer token (gateway/kong.yml)"}))
PY
if   [[ $FAILS -gt 0 ]];            then finish $TC FAILED "$FAILS of $TOTAL TC-05 checks failed - see $EVID/tc05_checks.txt." "$EVID/tc05_metrics.json"
elif [[ "$RL_STATUS" == INCONCLUSIVE ]]; then finish $TC INCONCLUSIVE "Auth and RBAC checks passed ($((TOTAL-1))/$((TOTAL-1))); the rate-limit flood could not reach the limit from this machine - run the k6 abuse test." "$EVID/tc05_metrics.json"
else finish $TC PASSED "All $TOTAL checks passed: invalid/expired/forged tokens rejected (401), RBAC enforced (403), abusive user throttled (429) while a legitimate user was unaffected." "$EVID/tc05_metrics.json"; fi
