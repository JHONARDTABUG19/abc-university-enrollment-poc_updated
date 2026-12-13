# POC Test Execution Report

Generated: 2026-12-13T19:15:40  
Host: Windows 10, 4 logical CPUs  
Docker: Docker version 29.10.1, build c48360f  
k6: k6.exe v2.4.0 (commit/dd9395906d, go1.26.11, windows/amd64)

Status values follow ADD Sec. 9.4: **Passed** / **Failed** / **Inconclusive**.

| Test | Hypothesis | Success criterion | Status | Result |
|---|---|---|---|---|
| TC-01 Event delivery & throughput | H1 | Delivery latency < 200 ms (p95), no lost events | **Not Run** | Test was not executed. |
| TC-02 API performance under peak & surge | H2 | p95 < 300 ms at 500 req/s; no cascading failure at 1,500 req/s | **Not Run** | Test was not executed. |
| TC-03 Database/service failure recovery | H3 | No data loss; recovery (RTO) < 30 s | **Not Run** | Test was not executed. |
| TC-04 Saga transaction consistency | H4 | Consistent rollback within 2 s | **Not Run** | Test was not executed. |
| TC-05 Rate limiting & unauthorized requests | H5 | Unauthorized rejected; abusive user throttled; legitimate users not blocked | **Not Run** | Test was not executed. |

## Evidence files

- `tc02.log`
- `tc02_baseline-500rps.json`
- `tc02_baseline-500rps.txt`
- `tc02_containers_after.txt`
- `tc02_docker_stats.csv`
- `tc02_surge-1500rps.json`
- `tc02_surge-1500rps.txt`

## TC-02 resource utilisation (peak during load tests)

| Container | Peak CPU % | Peak memory (MiB) |
|---|---|---|
| abc-university-enrollment-poc-enrollment-processing-service-1 | 9.6 | 31 |
| abc-university-enrollment-poc-identity-access-service-1 | 24.5 | 21 |
| abc-university-enrollment-poc-jaeger-1 | 62.3 | 14 |
| abc-university-enrollment-poc-kong-1 | 48.4 | 285 |
| abc-university-enrollment-poc-mock-email-service-1 | 4.1 | 27 |
| abc-university-enrollment-poc-mock-payment-provider-1 | 13.3 | 23 |
| abc-university-enrollment-poc-notification-service-1 | 11.7 | 26 |
| abc-university-enrollment-poc-payment-status-service-1 | 6.6 | 13 |
| abc-university-enrollment-poc-postgres-1 | 19.9 | 77 |
| abc-university-enrollment-poc-prometheus-1 | 58.3 | 59 |
| abc-university-enrollment-poc-redis-1 | 0.8 | 5 |
| abc-university-enrollment-poc-redpanda-1 | 5.7 | 86 |
| abc-university-enrollment-poc-student-records-service-1 | 0.0 | 20 |
| abc-university-enrollment-poc-web-ui-1 | 0.0 | 5 |
| course-section-service | 6.2 | 16 |
