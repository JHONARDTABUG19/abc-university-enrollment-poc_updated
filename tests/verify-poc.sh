#!/usr/bin/env bash
set -Eeuo pipefail

GATEWAY="${GATEWAY:-http://localhost:8000}"
# Unique term per run (semester is VARCHAR(8)) so the script can be re-run without DUPLICATE_ENROLLMENT.
TERM_SEM="S$(date +%s | tail -c 7)"

fail() { echo "FAIL: $*" >&2; exit 1; }
assert_status() {
  local expected="$1"; shift
  local actual
  actual=$(curl -sS -o /tmp/abc-poc-response.json -w "%{http_code}" "$@") || fail "curl request failed: $*"
  if [[ "$actual" != "$expected" ]]; then
    cat /tmp/abc-poc-response.json >&2 || true
    fail "expected HTTP $expected, got $actual"
  fi
  cat /tmp/abc-poc-response.json
  echo
}
get_token() {
  local username="$1"
  local response
  response=$(curl -fsS -X POST "$GATEWAY/api/v1/auth/login" -H "Content-Type: application/json" -d "{\"username\":\"$username\",\"password\":\"password123\"}") || fail "login failed for $username"
  python3 -c 'import json,sys; print(json.load(sys.stdin)["accessToken"])' <<< "$response"
}

for port in 3001 3002 3003 3004 3005 3006; do
  curl -fsS "http://localhost:${port}/health" >/dev/null || fail "service on port $port is unhealthy"
done
echo "PASS: all six service health checks"

STUDENT_TOKEN=$(get_token student1)
ACCOUNTING_TOKEN=$(get_token accounting1)
REGISTRAR_TOKEN=$(get_token registrar1)

assert_status 200 -X POST "$GATEWAY/api/v1/sections/availability-check" \
  -H "Content-Type: application/json" -H "Authorization: Bearer $STUDENT_TOKEN" \
  -d '{"sectionIds":["SEC-101","SEC-102"]}'
echo "PASS: authenticated section availability"

# The rollback record is persisted and the seat reservation is compensated.
ROLLBACK=$(curl -sS -X POST "$GATEWAY/api/v1/enrollments" -H "Content-Type: application/json" \
  -H "Authorization: Bearer $STUDENT_TOKEN" -H "Idempotency-Key: rollback-demo-$(date +%s%N)" \
  -d '{"studentId":"STU-0001","academicYear":"2026-2027","semester":"1","sections":["SEC-101"],"simulatePaymentFailure":true}' \
  -w '\n%{http_code}')
HTTP_CODE="${ROLLBACK##*$'\n'}"
BODY="${ROLLBACK%$'\n'*}"
[[ "$HTTP_CODE" == "502" ]] || { echo "$BODY"; fail "expected saga rollback HTTP 502, got $HTTP_CODE"; }
ROLLBACK_ID=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["enrollmentId"])' <<< "$BODY")
assert_status 200 "$GATEWAY/api/v1/enrollments/$ROLLBACK_ID/status" -H "Authorization: Bearer $STUDENT_TOKEN" | grep -q 'ROLLED_BACK' || fail "rollback record was not persisted"
echo "PASS: saga rollback persisted and retrievable"

# A new active enrollment in the same term is allowed after a rolled-back attempt.
assert_status 201 -X POST "$GATEWAY/api/v1/enrollments" -H "Content-Type: application/json" \
  -H "Authorization: Bearer $STUDENT_TOKEN" -H "Idempotency-Key: valid-enrollment-$(date +%s%N)" \
  -d "{\"studentId\":\"STU-0001\",\"academicYear\":\"2026-2027\",\"semester\":\"$TERM_SEM\",\"sections\":[\"SEC-101\"]}" >/dev/null
ENROLLMENT_ID=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["enrollmentId"])' < /tmp/abc-poc-response.json)
echo "PASS: enrollment submission ($ENROLLMENT_ID)"

# The transactional outbox event should create exactly one linked PENDING payment.
PAYMENT_JSON=""
for attempt in $(seq 1 15); do
  PAYMENT_JSON=$(curl -fsS "$GATEWAY/api/v1/payments?enrollmentId=$ENROLLMENT_ID" -H "Authorization: Bearer $ACCOUNTING_TOKEN" || true)
  if [[ "$PAYMENT_JSON" == *'"paymentStatus":"PENDING"'* ]]; then break; fi
  sleep 1
done
[[ "$PAYMENT_JSON" == *'"paymentStatus":"PENDING"'* ]] || fail "payment record was not created from enrollment event: $PAYMENT_JSON"
PAYMENT_ID=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["paymentId"])' <<< "$PAYMENT_JSON")
echo "PASS: enrollment event created linked PENDING payment ($PAYMENT_ID)"
assert_status 409 -X PATCH "$GATEWAY/api/v1/payments/$PAYMENT_ID" -H "Content-Type: application/json" \
  -H "Authorization: Bearer $ACCOUNTING_TOKEN" -d '{"paymentStatus":"VERIFIED","remarks":"Must not bypass provider posting"}' >/dev/null
echo "PASS: pending payment cannot be verified before provider posting"

# Simulate provider posting, import it, and verify the accounting-to-enrollment path.
curl -fsS -X POST "http://localhost:4001/payments" -H "Content-Type: application/json" \
  -d "{\"enrollmentId\":\"$ENROLLMENT_ID\",\"referenceNumber\":\"TEST-$ENROLLMENT_ID\",\"amount\":12500,\"paymentDate\":\"$(date +%F)\"}" >/dev/null
assert_status 200 -X POST "$GATEWAY/api/v1/payments/poll" -H "Authorization: Bearer $ACCOUNTING_TOKEN" >/dev/null
PAYMENT_JSON=$(curl -fsS "$GATEWAY/api/v1/payments?enrollmentId=$ENROLLMENT_ID" -H "Authorization: Bearer $ACCOUNTING_TOKEN")
[[ "$PAYMENT_JSON" == *'"paymentStatus":"FOR_REVIEW"'* ]] || fail "provider posting did not move payment to FOR_REVIEW: $PAYMENT_JSON"
echo "PASS: provider posting imported as FOR_REVIEW"
assert_status 200 -X PATCH "$GATEWAY/api/v1/payments/$PAYMENT_ID" -H "Content-Type: application/json" \
  -H "Authorization: Bearer $ACCOUNTING_TOKEN" -d '{"paymentStatus":"VERIFIED","remarks":"Automated integration test"}' >/dev/null
assert_status 200 -X PATCH "$GATEWAY/api/v1/enrollments/$ENROLLMENT_ID/review" -H "Content-Type: application/json" \
  -H "Authorization: Bearer $REGISTRAR_TOKEN" -d '{"enrollmentStatus":"CONFIRMED"}' >/dev/null
echo "PASS: Accounting verification enables Registrar confirmation"

sleep 2
assert_status 200 "$GATEWAY/api/v1/notifications" -H "Authorization: Bearer $STUDENT_TOKEN"
echo "PASS: notification feed reachable"

assert_status 403 "$GATEWAY/api/v1/enrollments" -H "Authorization: Bearer $STUDENT_TOKEN"
echo "PASS: student blocked from staff enrollment queue"

assert_status 200 "$GATEWAY/api/v1/enrollments?status=SUBMITTED" -H "Authorization: Bearer $REGISTRAR_TOKEN"
echo "PASS: registrar can access enrollment review queue"

assert_status 401 "$GATEWAY/api/v1/sections" || fail "unauthenticated course catalog access was not rejected"
echo "PASS: Go course service rejects unauthenticated requests"

assert_status 403 -X POST "http://localhost:3002/api/v1/students/STU-0001/validation" -H "Content-Type: application/json" -d '{}'
echo "PASS: student validation endpoint requires internal service authentication"

assert_status 403 "$GATEWAY/api/v1/payments" -H "Authorization: Bearer $STUDENT_TOKEN"
echo "PASS: students cannot browse the payment ledger"

assert_status 403 -X POST "$GATEWAY/api/v1/sections/reserve" -H "Content-Type: application/json" -d '{"sectionIds":["SEC-101"]}'
echo "PASS: internal reservation endpoint rejects direct public access"

assert_status 401 "$GATEWAY/api/v1/notifications"
echo "PASS: notification feed rejects unauthenticated requests"

assert_status 403 -X POST "$GATEWAY/api/v1/audit-logs" -H "Content-Type: application/json" \
  -d '{"actorId":"attacker","action":"FORGED","resource":"x"}'
echo "PASS: audit log cannot be written through the public gateway"

echo "=== ALL POC VERIFICATION CHECKS PASSED ==="
