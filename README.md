# ABC University — Enrollment & Student Records Integration System (POC)

**Course:** INTE 301 – Systems Integration and Architecture 1 (BSIT 3-2)  
**Deliverable:** Appendix 15.4 – Proof of Concept (POC) Source Code & Documentation  

## Architecture Alignment (ADD Sections 5–9)
This repository implements the target **Service-Oriented / Microservices & Event-Driven Architecture** defined in the Architectural Design Document (ADD):

| Component | Tech Stack | Port | Owned Database | ADD Reference |
| :--- | :--- | :--- | :--- | :--- |
| **API Gateway (Kong)** | Kong Declarative (DB-less) | `8000` | — | Sec. 7.2, 8.3, 8.4 |
| **Identity & Access Service** | Node.js | `3001` | `identity_db` (Postgres) | Sec. 6.4, 6.5, 6.6 |
| **Student Records Service** | Node.js | `3002` | `student_records_db` (Postgres) | Sec. 6.4, 6.5, 6.6 |
| **Course & Section Service** | Go (Golang) | `3003` | `course_section_db` (Postgres) | Sec. 6.4, 6.5, 6.6 |
| **Enrollment Processing Service** | Node.js | `3004` | `enrollment_db` (Postgres) + Redis | Sec. 6.4, 6.5, 6.8 |
| **Payment Status Service** | Go (Golang) | `3005` | `payment_db` (Postgres) | Sec. 6.4, 6.5, 6.6 |
| **Notification Service** | Node.js | `3006` | In-Memory/DLQ Store | Sec. 6.4, 6.5, 6.8 |
| **Central Message Broker** | Kafka (Redpanda) | `9092` | — | Sec. 5.6, 7.1, 8.4 |
| **Mock Payment & Email Services** | Node.js | `4001-4002` | — | Sec. 9.3 |
| **Observability Stack** | Prometheus, Jaeger | `9090, 16686` | — | Sec. 7.6, 9.3 |
| **Web UI — Student Portal / Staff Interface** | Static HTML/JS (nginx) | `8080` | — | Sec. 5.4 Presentation Layer |

A full run-through, including a suggested live-demo script, is in **[RUN_GUIDE.md](RUN_GUIDE.md)**. The summary below is enough to boot the platform.

---

## Quick Start (Local Execution)

### Prerequisites
- Docker & Docker Compose v2+

### 1. Start the Entire Integration Platform
```bash
docker compose up --build -d
```

### 2. Open the Presentation Layer
Once the containers are up (give it ~30-60s on first boot for Postgres/Kafka to settle), open:
```
http://localhost:8080
```
Sign in with any seeded account below — the login screen has one-click buttons for each.

### 3. Verify All Services Are Healthy (optional, CLI)
```bash
bash tests/verify-poc.sh
```

### 4. Seeded Test Accounts (`POST /api/v1/auth/login`)
| Username | Password | Role | Student ID |
| :--- | :--- | :--- | :--- |
| `student1` | `password123` | `Student` | `STU-0001` (Active) |
| `student2` | `password123` | `Student` | `STU-0002` (Incomplete Docs) |
| `registrar1` | `password123` | `Registrar Staff` | — |
| `academic1` | `password123` | `Academic Staff` | — |
| `accounting1` | `password123` | `Accounting Staff` | — |
| `admin1` | `password123` | `IT Administrator` | — |

---

## Running POC Test Cases (ADD Section 9.4)

Everything is automated and writes evidence to `tests/results/<timestamp>/` (with a `REPORT.md` that uses the Passed / Failed / Inconclusive statuses from ADD Sec. 9.4):

```bash
bash tests/run-poc-tests.sh                      # smoke test + TC-01..TC-05 + report
TESTS="tc01 tc04" bash tests/run-poc-tests.sh    # only some tests
bash tests/tc03-failure-recovery.sh              # or any single test on its own
```

| Test | Script | What it proves | Pass criterion |
| :--- | :--- | :--- | :--- |
| **TC-01** Event delivery (H1) | `tests/tc01-event-delivery.sh` | 100 concurrent enrollment events + a full enrollment/payment lifecycle flow through Redpanda; counts produced vs. consumed, latency, consumer-group lag | no lost/duplicate events, p95 < 200 ms |
| **TC-02** Load (H2) | `tests/tc02-load-test.sh` (k6: `tests/k6/baseline-500rps.js`, `surge-1500rps.js`) | Authenticated traffic through Kong at 500 and 1,500 req/s, with `docker stats` CPU/memory samples | baseline p95 < 300 ms; no 5xx cascade; no container crash; legit users not throttled |
| **TC-03** Failure recovery (H3) | `tests/tc03-failure-recovery.sh` (`FAULT=postgres` for the harsher variant) | crashes the service process (`kill -INT 1`); Docker's restart policy recovers it; compares committed records before/after; checks unrelated services stay up | RTO < 30 s, no data loss |
| **TC-04** Saga rollback (H4) | `tests/tc04-saga-rollback.sh` | 20 injected payment failures + a real outage of the Payment Status Service; checks `ROLLED_BACK`, seats restored, nothing leaked into SUBMITTED/CONFIRMED | every rollback < 2 s and consistent |
| **TC-05** Security & rate limit (H5) | `tests/tc05-security-ratelimit.sh` (k6: `tests/k6/rate-limit-abuse.js`) | missing / malformed / forged / expired / `alg=none` tokens, RBAC per role, and a per-user flood | unauthorized -> 401/403; abuser gets 429; legit user never does |

k6 is run locally if installed, otherwise through the `grafana/k6` Docker image.

**Rate limiting (Kong):** counted **per bearer token** — 400 requests/second and 20,000/minute per user (`gateway/kong.yml`). The surge test spreads 1,500 req/s over six accounts (~250 req/s each, under the limit), while `rate-limit-abuse.js` / TC-05 floods one account and expects HTTP 429 for it only. Kong's plugin is a fixed-window counter, not a token bucket.

## Code Hardening Applied in This Revision
- **Password storage:** `identity-access-service` now stores bcrypt hashes instead of plaintext passwords (seed data and `POST /api/v1/users` both hash on write; login compares with `bcrypt.compare`).
- **RBAC enforced at each service, not just the gateway:** `enrollment-processing-service` and `student-records-service` now independently verify the JWT issued by the Identity & Access Service (shared `JWT_SECRET`) and enforce role checks — e.g. a Student can only view/submit their own records, and only Registrar/Academic/IT roles can see the enrollment review queue or edit a student record. This matches ADD Sec. 9.4 TC-05 more literally than relying on Kong alone.
- **New endpoint:** `GET /api/v1/enrollments` (optionally `?status=`) on the Enrollment Processing Service, so the Staff Interface has something to list — the API previously only supported looking up one enrollment at a time by ID.
- **CORS:** a Kong `cors` plugin (plus defense-in-depth headers on each Node service) so the browser-based Web UI can call the gateway directly from `localhost:8080`.
- **Go-service authentication:** `course-section-service` validates the shared HS256 JWT for catalog and availability reads. Reservation/release operations require the internal `X-Service-Token`. `payment-status-service` validates JWTs for Accounting Staff / IT Administrator actions and accepts the internal service token for enrollment orchestration. `student-records-service` protects its validation endpoint with the same internal service token.
- **Payment event integration:** submitted enrollments write an event to a transactional outbox in the same database transaction; a retrying publisher sends it to Kafka, and the Payment Status Service creates one linked `PENDING` payment row idempotently. External mock-provider postings are imported as `FOR_REVIEW`; Accounting verification is required before Registrar confirmation.
- **Saga persistence:** compensated failures are saved as `ROLLED_BACK` enrollment records, and the student can retrieve the rollback result. The active-enrollment uniqueness rule excludes rolled-back records, so a student can retry the term after a compensated failure.
- **Idempotency:** Redis uses an atomic `SET NX` claim scoped to the authenticated user. Concurrent duplicate requests receive `409 REQUEST_IN_PROGRESS`; completed outcomes are cached.
- **Database consistency:** enrollment and detail records are written in one PostgreSQL transaction; status updates use a single checked-out connection and transaction. Course reservations and releases are transactional.
- **Verification:** `tests/verify-poc.sh` now asserts expected HTTP status codes and checks the rollback record, authenticated catalog access, service-only operations, and role restrictions. Run it only after the stack is healthy.

### Local secrets

The Compose defaults are demo-only. For local use, you may create a `.env` file beside `docker-compose.yml` and set:

```env
JWT_SECRET=replace-with-a-long-random-secret
SERVICE_TOKEN=replace-with-a-different-long-random-secret
```

Use the same values across the services as configured in `docker-compose.yml`. Never use the demo defaults outside a local classroom demonstration.

### Revision 3 fixes (test-readiness)
- **k6 scripts now authenticate** (they previously hit a protected endpoint anonymously and measured 401s, not backend work) and spread load across the six seeded accounts.
- **Per-user rate limiting** replaces the single global 3000/min counter; a Prometheus plugin now feeds the Prometheus scrape job.
- **Event latency:** the outbox is drained immediately after commit (and every 200 ms instead of 1 s); payment events carry millisecond timestamps (they were truncated to whole seconds, which made latency unmeasurable).
- **Notification feed requires a JWT** (students see only their own); **audit-log writes are internal-only** (they were anonymously writable through the gateway).
- **Automatic recovery:** every container has `restart: unless-stopped`; Node services no longer crash on a Postgres restart.
- **Saga evidence:** the enrollment service logs structured `saga` lines and returns `compensationMs` on rollback.
- `tests/verify-poc.sh` is now re-runnable (unique term per run) and checks the two new security rules.

## Web UI — Student Portal / Staff Interface
`web-ui/` is a dependency-free static site (plain HTML/CSS/JS, no build step) served by nginx on **http://localhost:8080**. It talks directly to the Kong gateway at `http://localhost:8000` from the browser, so it exercises the exact same APIs the `verify-poc.sh` script does — nothing is faked. See `RUN_GUIDE.md` for a tour of what each role can do and a suggested demo flow.
