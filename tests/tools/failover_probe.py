#!/usr/bin/env python3
"""TC-03 probe: crash a container's main process, then poll until the platform recovers; measure the RTO and check
that unrelated services stay up. Usage:
   failover_probe.py <gateway> <repo_root> <service> <mode:service|postgres> <student_token> <staff_token>"""
import json, subprocess, sys, time, urllib.request, urllib.error

gw, root, service, mode, stu, staff = sys.argv[1:7]
TIMEOUT_S = 60

def get(url, token=None, timeout=1.0):
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"} if token else {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r: return r.status
    except urllib.error.HTTPError as e: return e.code
    except Exception: return 0

def probes():
    ok = get(f"{gw}/api/v1/sections", stu) == 200
    if mode == "postgres":   # every DB-backed service must work again
        ok = ok and get(f"{gw}/api/v1/enrollments", staff) == 200
    return ok

# services that must stay healthy while `service` is down (service-mode isolation evidence)
others = {"identity(3001)": 3001, "student-records(3002)": 3002, "enrollment(3004)": 3004,
          "payment(3005)": 3005, "notification(3006)": 3006}
isolation_failures = {}

t_kill = time.time()
subprocess.run(["docker", "compose", "exec", "-T", service, "kill", "-INT", "1"], cwd=root, check=True,
               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
t_failed = t_recovered = None
samples = []
while time.time() - t_kill < TIMEOUT_S:
    ok = probes()
    now = time.time()
    samples.append((round(now - t_kill, 2), ok))
    if t_failed is None and not ok: t_failed = now
    if t_failed is not None and ok and t_recovered is None:
        t_recovered = now; break
    if mode == "service" and t_failed is not None and t_recovered is None:
        for name, port in others.items():
            if get(f"http://localhost:{port}/health", timeout=0.5) != 200:
                isolation_failures[name] = isolation_failures.get(name, 0) + 1
        if get(f"{gw}/api/v1/enrollments", staff) != 200:
            isolation_failures["enrollment-list-via-gateway"] = isolation_failures.get("enrollment-list-via-gateway", 0) + 1
    time.sleep(0.1)

print(json.dumps({
    "service_killed": service, "mode": mode,
    "outage_observed": t_failed is not None,
    "rto_seconds": round(t_recovered - t_kill, 2) if t_recovered else None,
    "downtime_seconds": round(t_recovered - t_failed, 2) if (t_recovered and t_failed) else None,
    "recovered": t_recovered is not None,
    "isolation_failures_during_outage": isolation_failures,
}))
