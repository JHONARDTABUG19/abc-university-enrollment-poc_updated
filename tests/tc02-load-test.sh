#!/usr/bin/env bash
# TC-02 (H2): p95 < 300 ms at 500 req/s and no cascading failure at 1,500 req/s, through the gateway,
# authenticated, with CPU/memory evidence sampled from `docker stats`.
# Needs k6 installed locally OR Docker (the grafana/k6 image is used as a fallback).
# Usage: bash tests/tc02-load-test.sh        (env: DURATION_BASE=30s DURATION_SURGE=20s)
set -Eeuo pipefail
source "$(dirname "$0")/lib.sh"
TC=tc02
gateway_up || finish $TC INCONCLUSIVE "Gateway not reachable at $GATEWAY - start the stack first."

run_k6() {  # run_k6 <script-name-without-.js> <duration>
  local name="$1" dur="$2"
  if command -v k6 >/dev/null 2>&1; then
    k6 run -e BASE_URL="$GATEWAY" -e DURATION="$dur" --summary-export "$EVID/tc02_${name}.json" "$ROOT/tests/k6/${name}.js" | tee "$EVID/tc02_${name}.txt" || true
  elif command -v docker >/dev/null 2>&1; then
    docker run --rm -i --add-host=host.docker.internal:host-gateway -v "$ROOT/tests/k6:/scripts:ro" -v "$EVID:/out" \
      -e BASE_URL="${GATEWAY/localhost/host.docker.internal}" -e DURATION="$dur" grafana/k6 run \
      --summary-export "/out/tc02_${name}.json" "/scripts/${name}.js" | tee "$EVID/tc02_${name}.txt" || true
  else
    finish $TC INCONCLUSIVE "Neither k6 nor Docker is available to run the load test. Install k6: https://k6.io/docs/get-started/installation/"
  fi
}
sample_stats() {  # background CPU/memory sampler -> csv
  while true; do
    docker stats --no-stream --format "$(date +%T),{{.Name}},{{.CPUPerc}},{{.MemUsage}}" >> "$EVID/tc02_docker_stats.csv" 2>/dev/null || true
    sleep 2
  done
}
STATS_PID=""
if have_docker; then echo "time,container,cpu,mem" > "$EVID/tc02_docker_stats.csv"; sample_stats & STATS_PID=$!; trap '[[ -n "$STATS_PID" ]] && kill $STATS_PID 2>/dev/null || true' EXIT; fi

echo "== Baseline: 500 req/s =="; run_k6 baseline-500rps "${DURATION_BASE:-30s}"
sleep 5
echo "== Surge: 1,500 req/s =="; run_k6 surge-1500rps "${DURATION_SURGE:-20s}"
sleep 3
[[ -n "$STATS_PID" ]] && kill $STATS_PID 2>/dev/null || true; STATS_PID=""

# Cascading-failure evidence: gateway still serves, and no container died or is restart-looping.
POST=$(curl -s -o /dev/null -w '%{http_code}' "$GATEWAY/api/v1/sections" -H "Authorization: Bearer $(login student1)" || echo 000)
BAD="n/a"
if have_docker; then
  dc ps -a --format '{{.Service}} {{.State}}' > "$EVID/tc02_containers_after.txt" 2>&1 || true
  BAD=$(grep -v ' running$' "$EVID/tc02_containers_after.txt" | wc -l | tr -d ' ')
fi
echo "Post-surge catalog request: HTTP $POST; containers not running: $BAD"

python3 - "$EVID" "$POST" "$BAD" <<'PY' > "$EVID/tc02_metrics.json"
import json, sys
evid, post, bad = sys.argv[1], sys.argv[2], sys.argv[3]
def load(n):
    m = json.load(open(f"{evid}/tc02_{n}.json"))["metrics"]
    g = lambda k, f: (m.get(k, {}).get("values", m.get(k, {})) or {}).get(f)
    return {"p95_ms": g("http_req_duration", "p(95)"), "avg_ms": g("http_req_duration", "avg"),
            "requests": g("http_reqs", "count"), "achieved_rps": g("http_reqs", "rate"),
            "dropped_iterations": g("dropped_iterations", "count") or 0,
            "server_error_rate": g("server_errors", "rate") if g("server_errors", "rate") is not None else g("server_errors", "value"),
            "http_429": g("rate_limited_429", "count") or 0,
            "check_pass_rate": g("checks", "value") if g("checks", "value") is not None else g("checks", "rate")}
b, s = load("baseline-500rps"), load("surge-1500rps")
reached = lambda d, t: d["achieved_rps"] is not None and d["achieved_rps"] >= 0.95 * t
checks = {
  "baseline_p95_lt_300ms": b["p95_ms"] is not None and b["p95_ms"] < 300,
  "baseline_no_5xx_over_1pct": (b["server_error_rate"] or 0) < 0.01,
  "baseline_not_rate_limited": b["http_429"] == 0,
  "surge_no_cascading_5xx": (s["server_error_rate"] or 0) < 0.01,
  "baseline_success_rate_ge_99pct": (b["check_pass_rate"] or 0) >= 0.99,
  "surge_success_rate_ge_95pct": (s["check_pass_rate"] or 0) >= 0.95,
  "surge_legit_not_rate_limited": s["http_429"] == 0,
  "gateway_operational_after_surge": post == "200",
  "no_container_crashed": bad in ("0", "n/a"),
}
load_reached = {"baseline_target_rps_reached": reached(b, 500), "surge_target_rps_reached": reached(s, 1500)}
print(json.dumps({"baseline": b, "surge": s, "checks": checks, "load_generator": load_reached, "containers_not_running": bad}))
PY
python3 -c '
import json,sys; m=json.load(open(sys.argv[1]))
print("baseline:", {k: m["baseline"][k] for k in ("p95_ms","achieved_rps","server_error_rate","http_429")})
print("surge:   ", {k: m["surge"][k] for k in ("p95_ms","achieved_rps","server_error_rate","http_429","dropped_iterations")})
for k,v in {**m["checks"], **m["load_generator"]}.items(): print(("PASS  " if v else "FAIL  ")+k)' "$EVID/tc02_metrics.json"
ALL=$(python3 -c 'import json;m=json.load(open("'"$EVID"'/tc02_metrics.json"));print(all(m["checks"].values()))')
REACHED=$(python3 -c 'import json;m=json.load(open("'"$EVID"'/tc02_metrics.json"));print(all(m["load_generator"].values()))')
P95=$(python3 -c 'import json;print(round(json.load(open("'"$EVID"'/tc02_metrics.json"))["baseline"]["p95_ms"],1))')
if   [[ "$ALL" != True ]];    then finish $TC FAILED "At least one TC-02 criterion failed (baseline p95 ${P95} ms). See $EVID/tc02_metrics.json." "$EVID/tc02_metrics.json"
elif [[ "$REACHED" != True ]]; then finish $TC INCONCLUSIVE "Criteria met, but the load generator could not sustain the target rate on this machine (see achieved_rps) - rerun on a stronger host or lengthen ramp." "$EVID/tc02_metrics.json"
else finish $TC PASSED "Baseline p95 ${P95} ms (< 300 ms) at 500 req/s; surge at 1,500 req/s produced no 5xx cascade, no throttling of legitimate users, and the gateway stayed operational (containers not running: ${BAD})." "$EVID/tc02_metrics.json"; fi
