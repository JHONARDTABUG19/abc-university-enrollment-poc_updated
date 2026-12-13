#!/usr/bin/env bash
# Shared helpers for the TC-01..TC-05 scripts. Source this file; do not run it directly.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && (pwd -W 2>/dev/null || pwd))"
GATEWAY="${GATEWAY:-http://localhost:8000}"
JWT_SECRET="${JWT_SECRET:-abc-university-jwt-secret-2026}"
EVID="${EVID:-$ROOT/tests/results/latest}"
TOOLS="$ROOT/tests/tools"
mkdir -p "$EVID"

now_ms() { python3 -c 'import time; print(int(time.time()*1000))'; }

login() {  # login <username> -> prints JWT
  curl -fsS -X POST "$GATEWAY/api/v1/auth/login" -H 'Content-Type: application/json' \
    -d "{\"username\":\"$1\",\"password\":\"password123\"}" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["accessToken"])'
}

gateway_up() { login student1 >/dev/null 2>&1; }

have_docker() { command -v docker >/dev/null 2>&1 && (cd "$ROOT" && docker compose ps >/dev/null 2>&1); }
dc() { (cd "$ROOT" && docker compose "$@"); }

seat_count() {  # seat_count <sectionId> <token> -> enrolledCount
  curl -fsS "$GATEWAY/api/v1/sections" -H "Authorization: Bearer $2" | python3 -c '
import json,sys
sid=sys.argv[1]; d=json.load(sys.stdin)
print(next(s["enrolledCount"] for s in d["sections"] if s["sectionId"]==sid))' "$1"
}

json_get() {  # json_get <key> < json
  python3 -c 'import json,sys; print(json.load(sys.stdin).get(sys.argv[1],""))' "$1"
}

# finish <TC> <PASSED|FAILED|INCONCLUSIVE> <summary> [metrics.json]
# Writes $EVID/<TC>_result.json, prints a banner and exits 0 / 1 / 2.
finish() {
  local tc="$1" status="$2" summary="$3" metrics="${4:-}"
  python3 - "$EVID/${tc}_result.json" "$tc" "$status" "$summary" "$metrics" <<'PY'
import json, sys, os
out, tc, status, summary, metrics = sys.argv[1:6]
m = {}
if metrics and os.path.exists(metrics):
    m = json.load(open(metrics))
json.dump({"tc": tc, "status": status, "summary": summary, "metrics": m}, open(out, "w"), indent=2)
PY
  echo
  echo "================ ${tc^^}: $status ================"
  echo "$summary"
  case "$status" in PASSED) exit 0;; FAILED) exit 1;; *) exit 2;; esac
}
