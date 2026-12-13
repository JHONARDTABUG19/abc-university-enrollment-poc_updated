#!/usr/bin/env python3
"""TC-05 rate-limit probe (no k6 needed). One abusive user floods the gateway while a second,
well-behaved user makes ordinary requests. Prints a JSON summary.
Usage: burst.py <gateway> <abuser_token> <legit_token> [seconds] [threads]"""
import http.client, json, sys, threading, time, urllib.parse

gw, abuser_tok, legit_tok = sys.argv[1:4]
seconds = float(sys.argv[4]) if len(sys.argv) > 4 else 8
threads = int(sys.argv[5]) if len(sys.argv) > 5 else 48
u = urllib.parse.urlparse(gw)
lock = threading.Lock()
abuser, legit = {}, {}

def bump(d, code):
    with lock: d[code] = d.get(code, 0) + 1

def worker(token, counts, deadline, pause):
    conn = http.client.HTTPConnection(u.hostname, u.port, timeout=5)
    while time.time() < deadline:
        try:
            conn.request("GET", "/api/v1/sections", headers={"Authorization": f"Bearer {token}"})
            r = conn.getresponse(); r.read(); bump(counts, r.status)
        except Exception:
            bump(counts, "error"); conn.close()
            conn = http.client.HTTPConnection(u.hostname, u.port, timeout=5)
        if pause: time.sleep(pause)

deadline = time.time() + seconds
ts = [threading.Thread(target=worker, args=(abuser_tok, abuser, deadline, 0)) for _ in range(threads)]
ts.append(threading.Thread(target=worker, args=(legit_tok, legit, deadline, 0.05)))
t0 = time.time()
for t in ts: t.start()
for t in ts: t.join()
el = time.time() - t0
total = sum(abuser.values())
print(json.dumps({"seconds": round(el, 1), "abuser_total": total, "abuser_rps": round(total / el),
                  "abuser_codes": abuser, "legit_codes": legit}))
