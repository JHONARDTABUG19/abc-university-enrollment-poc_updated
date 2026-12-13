# Wording to align in the ADD / PDF so it matches what the POC actually does

The repo now satisfies all five test cases, but a few sentences in ADD Section 9 and Appendix 15.4
describe tooling the POC does not use. A panelist who reads the code will notice. Suggested edits:

| Where | Current wording | Change to (what is true) |
|---|---|---|
| 9.1 / 9.3 / 9.4 | Kubernetes cluster, LitmusChaos, Toxiproxy, Grafana | "The POC runs on Docker Compose. Failure injection crashes the service process inside its container (`kill -INT 1`) and relies on Docker restart policies (equivalent to a Kubernetes pod-kill + self-healing). LitmusChaos, Toxiproxy and Grafana are planned for the production-like environment." |
| 9.2 H5 | "rate limiting and token-bucket throttling" | "Per-user fixed-window rate limiting (Kong `rate-limiting` plugin, 400 req/s and 20,000 req/min per bearer token). A token-bucket policy is a production option." |
| 9.4 TC-05 / 15.4 | "per-user rate limit" "Kong's declarative rate-limiting plugin" | State the actual limits above and that the surge test uses six accounts (~250 req/s each). |
| 9.1 / 9.3 / 15.4 | "five isolated PostgreSQL databases" | "five logical databases, one per service, hosted on one PostgreSQL instance in the POC (separate instances in production)". The service-per-database ownership is real; physical separation is not. |
| 9.4 TC-04 / evidence | "distributed traces showing original and compensating actions" | "Structured saga log lines with a shared trace ID (`X-Trace-Id`) and `compensationMs`; Jaeger is deployed but services are not yet instrumented with OpenTelemetry." |
| 9.4 TC-01 | "event delivery latency" | Define it: time from the event's `occurredAt` to consumption by the Notification Service (same host clock). Evaluated on p95. |
| 9.2 H1 | "Apache Kafka or RabbitMQ" | "Redpanda (Kafka-compatible)" — as in ADR-004. |
| 9.2 H3 | "automated RTO" | "Automated by the Docker restart policy; RTO = time from the kill until the gateway serves requests again." |
| 15.4 TC steps | `docker restart course-section-service`, k6 run commands | Replace with `bash tests/run-poc-tests.sh` and the per-test scripts (see README). |
| Limitations (add) | — | Single-node, single-broker, one Postgres instance, `local` rate-limit policy (counts are per Kong node), amount due is a constant (12,500.00), JWT secret is a demo default. |

Be explicit in 9.6 that the load results are from one development machine and are not capacity figures for production.
