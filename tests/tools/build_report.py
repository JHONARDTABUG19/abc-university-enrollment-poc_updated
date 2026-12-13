#!/usr/bin/env python3
"""Builds REPORT.md (ADD Sec. 9.6 evidence) from the tcXX_result.json files in a results folder."""
import csv, json, os, platform, subprocess, sys, datetime, collections

evid = sys.argv[1]
H = {"tc01": ("H1", "Event delivery & throughput", "Delivery latency < 200 ms (p95), no lost events"),
     "tc02": ("H2", "API performance under peak & surge", "p95 < 300 ms at 500 req/s; no cascading failure at 1,500 req/s"),
     "tc03": ("H3", "Database/service failure recovery", "No data loss; recovery (RTO) < 30 s"),
     "tc04": ("H4", "Saga transaction consistency", "Consistent rollback within 2 s"),
     "tc05": ("H5", "Rate limiting & unauthorized requests", "Unauthorized rejected; abusive user throttled; legitimate users not blocked")}
def load(tc):
    p = f"{evid}/{tc}_result.json"
    return json.load(open(p)) if os.path.exists(p) else {"status": "NOT RUN", "summary": "Test was not executed.", "metrics": {}}

def sh(cmd):
    try: return subprocess.check_output(cmd, shell=True, stderr=subprocess.DEVNULL, text=True).strip()
    except Exception: return "n/a"

out = ["# POC Test Execution Report", "",
       f"Generated: {datetime.datetime.now().isoformat(timespec='seconds')}  ",
       f"Host: {platform.system()} {platform.release()}, {os.cpu_count()} logical CPUs  ",
       f"Docker: {sh('docker --version')}  ", f"k6: {sh('k6 version')}", "",
       "Status values follow ADD Sec. 9.4: **Passed** / **Failed** / **Inconclusive**.", "",
       "| Test | Hypothesis | Success criterion | Status | Result |", "|---|---|---|---|---|"]
for tc in sorted(H):
    h, name, crit = H[tc]; r = load(tc)
    out.append(f"| TC-{tc[2:]} {name} | {h} | {crit} | **{r['status'].title()}** | {r['summary']} |")

out += ["", "## Evidence files", ""]
for f in sorted(os.listdir(evid)):
    out.append(f"- `{f}`")

stats = f"{evid}/tc02_docker_stats.csv"
if os.path.exists(stats):
    peaks = collections.defaultdict(lambda: [0.0, 0.0])
    def mib(s):
        s = s.split("/")[0].strip(); n = float("".join(c for c in s if c in "0123456789."))
        return n * (1024 if "GiB" in s else 1 if "MiB" in s else 0.001 if "KiB" in s else 1)
    for row in csv.DictReader(open(stats)):
        try:
            c = float(row["cpu"].strip("%")); m = mib(row["mem"])
            peaks[row["container"]][0] = max(peaks[row["container"]][0], c)
            peaks[row["container"]][1] = max(peaks[row["container"]][1], m)
        except Exception: pass
    out += ["", "## TC-02 resource utilisation (peak during load tests)", "", "| Container | Peak CPU % | Peak memory (MiB) |", "|---|---|---|"]
    for k, (c, m) in sorted(peaks.items()): out.append(f"| {k} | {c:.1f} | {m:.0f} |")
open(f"{evid}/REPORT.md", "w").write("\n".join(out) + "\n")
print("\n".join(out[:16]))
