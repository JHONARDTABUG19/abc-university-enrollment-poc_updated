# POC Test Execution Report

Generated: 2026-12-13T19:41:14  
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
| abc-university-enrollment-poc-enrollment-processing-service-1 | 16.9 | 32 |
| abc-university-enrollment-poc-identity-access-service-1 | 9.3 | 19 |
| abc-university-enrollment-poc-jaeger-1 | 1.6 | 15 |
| abc-university-enrollment-poc-kong-1 | 180.2 | 392 |
| abc-university-enrollment-poc-mock-email-service-1 | 0.0 | 21 |
| abc-university-enrollment-poc-mock-payment-provider-1 | 30.9 | 16 |
| abc-university-enrollment-poc-notification-service-1 | 24.8 | 29 |
| abc-university-enrollment-poc-payment-status-service-1 | 14.2 | 11 |
| abc-university-enrollment-poc-postgres-1 | 56.2 | 72 |
| abc-university-enrollment-poc-prometheus-1 | 2.6 | 48 |
| abc-university-enrollment-poc-redis-1 | 1.7 | 4 |
| abc-university-enrollment-poc-redpanda-1 | 20.3 | 49 |
| abc-university-enrollment-poc-student-records-service-1 | 10.0 | 19 |
| abc-university-enrollment-poc-web-ui-1 | 0.0 | 4 |
| course-section-service | 32.1 | 16 |
