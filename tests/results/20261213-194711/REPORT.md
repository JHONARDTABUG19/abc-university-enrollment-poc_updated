# POC Test Execution Report

Generated: 2026-12-13T19:47:47  
Host: Windows 10, 4 logical CPUs  
Docker: Docker version 29.10.1, build c48360f  
k6: k6.exe v2.4.0 (commit/dd9395906d, go1.26.11, windows/amd64)

Status values follow ADD Sec. 9.4: **Passed** / **Failed** / **Inconclusive**.

| Test | Hypothesis | Success criterion | Status | Result |
|---|---|---|---|---|
| TC-01 Event delivery & throughput | H1 | Delivery latency < 200 ms (p95), no lost events | **Not Run** | Test was not executed. |
| TC-02 API performance under peak & surge | H2 | p95 < 300 ms at 500 req/s; no cascading failure at 1,500 req/s | **Not Run** | Test was not executed. |
| TC-03 Database/service failure recovery | H3 | No data loss; recovery (RTO) < 30 s | **Failed** | TC-03 check(s) failed (recovery 12.57 s) - see C:/Users/Jessica Maria Mamuri/Downloads/abc-university-enrollment-poc-updated (1)/abc-university-enrollment-poc/tests/results/20261213-194711/tc03_metrics.json. |
| TC-04 Saga transaction consistency | H4 | Consistent rollback within 2 s | **Not Run** | Test was not executed. |
| TC-05 Rate limiting & unauthorized requests | H5 | Unauthorized rejected; abusive user throttled; legitimate users not blocked | **Not Run** | Test was not executed. |

## Evidence files

- `tc03.log`
- `tc03_after.txt`
- `tc03_before.txt`
- `tc03_containers_after.txt`
- `tc03_course-section-service_logs.txt`
- `tc03_diff.txt`
- `tc03_metrics.json`
- `tc03_probe.json`
- `tc03_result.json`
