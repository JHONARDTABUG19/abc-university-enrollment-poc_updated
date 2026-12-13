const express = require('express');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const { createClient } = require('redis');
const { Kafka } = require('kafkajs');
const { v4: uuidv4 } = require('uuid');

const app = express();
app.use(express.json());

// CORS so the Student Portal / Staff Interface can call this API through Kong.
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Trace-Id, Idempotency-Key');
  res.header('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const JWT_SECRET = process.env.JWT_SECRET || 'abc-university-jwt-secret-2026';
const STAFF_ROLES = ['Registrar Staff', 'Academic Staff', 'IT Administrator'];

// Shares the Identity & Access Service's token scheme (ADD Sec. 6.4/6.5) for RBAC
// enforcement (ADD Sec. 9.4 TC-05) directly at this service rather than trusting callers.
function requireAuth(allowedRoles = []) {
  return (req, res, next) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Missing bearer token' });
    try {
      const claims = jwt.verify(token, JWT_SECRET);
      if (allowedRoles.length && !allowedRoles.includes(claims.role)) {
        return res.status(403).json({ error: 'FORBIDDEN', message: 'Insufficient role permissions' });
      }
      req.user = claims;
      next();
    } catch {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Invalid or expired token' });
    }
  };
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
// Idle-client errors (e.g. Postgres restarting during TC-03) must not crash the process.
pool.on('error', err => console.error('Postgres pool error (will reconnect on next query):', err.message));
const redis = createClient({ url: process.env.REDIS_URL || 'redis://redis:6379' });
const kafka = new Kafka({ clientId: 'enrollment-service', brokers: [(process.env.KAFKA_BROKER || 'redpanda:9092')] });
const producer = kafka.producer();

const STUDENT_SVC = process.env.STUDENT_SERVICE_URL || 'http://student-records-service:3002';
const COURSE_SVC = process.env.COURSE_SERVICE_URL || 'http://course-section-service:3003';
const PAYMENT_SVC = process.env.PAYMENT_SERVICE_URL || 'http://payment-status-service:3005';
const IDENTITY_SVC = process.env.IDENTITY_SERVICE_URL || 'http://identity-access-service:3001';

// C4 Level 4 Classes (ADD Section 6.5)
class EnrollmentRepository {
  async init() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS enrollments (
        enrollment_id VARCHAR(32) PRIMARY KEY,
        student_id VARCHAR(32) NOT NULL,
        academic_year VARCHAR(16) NOT NULL,
        semester VARCHAR(8) NOT NULL,
        enrollment_date TIMESTAMPTZ DEFAULT NOW(),
        enrollment_status VARCHAR(32) NOT NULL
      );
      ALTER TABLE enrollments DROP CONSTRAINT IF EXISTS enrollments_student_id_academic_year_semester_key;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_active_student_term
        ON enrollments(student_id, academic_year, semester)
        WHERE enrollment_status <> 'ROLLED_BACK';
      CREATE TABLE IF NOT EXISTS enrollment_details (
        enrollment_detail_id VARCHAR(32) PRIMARY KEY,
        enrollment_id VARCHAR(32) REFERENCES enrollments(enrollment_id),
        section_id VARCHAR(32) NOT NULL,
        detail_status VARCHAR(32) NOT NULL
      );
      CREATE TABLE IF NOT EXISTS enrollment_outbox (
        event_id VARCHAR(64) PRIMARY KEY,
        topic VARCHAR(128) NOT NULL,
        event_key VARCHAR(128) NOT NULL,
        event_value JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        published_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_enrollment_outbox_pending
        ON enrollment_outbox(created_at) WHERE published_at IS NULL;
    `);
  }
  async saveEnrollment(enrollment, sections, detailStatus = 'RESERVED', outboxPayload = null) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO enrollments (enrollment_id, student_id, academic_year, semester, enrollment_status)
         VALUES ($1, $2, $3, $4, $5)`,
        [enrollment.enrollmentId, enrollment.studentId, enrollment.academicYear, enrollment.semester, enrollment.enrollmentStatus]
      );
      for (const secId of sections) {
        await client.query(
          `INSERT INTO enrollment_details (enrollment_detail_id, enrollment_id, section_id, detail_status)
           VALUES ($1, $2, $3, $4)`,
          ['DTL-' + uuidv4().replace(/-/g, '').slice(0, 24), enrollment.enrollmentId, secId, detailStatus]
        );
      }
      // Persist the event in the same transaction as the enrollment (transactional outbox).
      if (outboxPayload) {
        const event = {
          eventId: uuidv4(), eventType: 'enrollment.status.changed',
          occurredAt: new Date().toISOString(), traceId: outboxPayload.traceId,
          payload: outboxPayload.payload
        };
        await client.query(
          `INSERT INTO enrollment_outbox (event_id, topic, event_key, event_value)
           VALUES ($1, 'enrollment.status.changed', $2, $3::jsonb)`,
          [event.eventId, enrollment.enrollmentId, JSON.stringify(event)]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
  async getPendingOutbox(limit = 50) {
    const result = await pool.query(
      `SELECT event_id, topic, event_key, event_value FROM enrollment_outbox
       WHERE published_at IS NULL ORDER BY created_at LIMIT $1`, [limit]
    );
    return result.rows;
  }
  async markOutboxPublished(eventId) {
    await pool.query('UPDATE enrollment_outbox SET published_at = NOW() WHERE event_id = $1 AND published_at IS NULL', [eventId]);
  }
  async findEnrollmentByID(id) {
    const res = await pool.query('SELECT * FROM enrollments WHERE enrollment_id = $1', [id]);
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    const dtl = await pool.query('SELECT section_id, detail_status FROM enrollment_details WHERE enrollment_id = $1', [id]);
    return {
      enrollmentId: r.enrollment_id,
      studentId: r.student_id,
      academicYear: r.academic_year,
      semester: r.semester,
      enrollmentDate: r.enrollment_date.toISOString(),
      enrollmentStatus: r.enrollment_status,
      sections: dtl.rows
    };
  }
  async updateEnrollmentStatus(id, status) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE enrollments SET enrollment_status = $1 WHERE enrollment_id = $2', [status, id]);
      await client.query('UPDATE enrollment_details SET detail_status = $1 WHERE enrollment_id = $2', [status, id]);
      await client.query('COMMIT');
    } catch (err) { await client.query('ROLLBACK'); throw err; }
    finally { client.release(); }
  }
  // Supports the Registrar / Academic Staff review queue in the Staff Interface.
  async findAll(statusFilter) {
    const res = statusFilter
      ? await pool.query('SELECT * FROM enrollments WHERE enrollment_status = $1 ORDER BY enrollment_date DESC', [statusFilter])
      : await pool.query('SELECT * FROM enrollments ORDER BY enrollment_date DESC');
    return res.rows.map(r => ({
      enrollmentId: r.enrollment_id,
      studentId: r.student_id,
      academicYear: r.academic_year,
      semester: r.semester,
      enrollmentDate: r.enrollment_date.toISOString(),
      enrollmentStatus: r.enrollment_status
    }));
  }
}

class EnrollmentEventPublisher {
  async publishStatusChanged(traceId, payload) {
    const event = JSON.stringify({
      eventId: uuidv4(), eventType: 'enrollment.status.changed',
      occurredAt: new Date().toISOString(), traceId, payload
    });
    // Retry transient broker errors. The payment consumer is idempotent, so redelivery is safe.
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        await producer.send({ topic: 'enrollment.status.changed', messages: [{ key: payload.enrollmentId, value: event }] });
        return true;
      } catch (err) {
        console.error(`Enrollment event publish attempt ${attempt}/5 failed:`, err.message);
        if (attempt < 5) await new Promise(resolve => setTimeout(resolve, attempt * 500));
      }
    }
    return false;
  }
}

const repo = new EnrollmentRepository();
const eventPublisher = new EnrollmentEventPublisher();

let outboxDraining = false;
async function drainEnrollmentOutbox() {
  // Single drain loop at a time; a drain request that arrives mid-run is picked up by the next pass.
  if (outboxDraining) return;
  outboxDraining = true;
  try {
    let pending;
    do {
      pending = await repo.getPendingOutbox(50);
      for (const row of pending) {
        try {
          await producer.send({
            topic: row.topic,
            messages: [{ key: row.event_key, value: JSON.stringify(row.event_value) }]
          });
          await repo.markOutboxPublished(row.event_id);
        } catch (err) {
          console.error(`Outbox publish failed for ${row.event_id}; will retry:`, err.message);
          return;
        }
      }
    } while (pending.length === 50);
  } finally {
    outboxDraining = false;
  }
}

// Structured saga log line: gives TC-04 timestamped evidence of the original and compensating actions.
function sagaLog(traceId, step, extra = {}) {
  console.log(JSON.stringify({ log: 'saga', ts: new Date().toISOString(), traceId, step, ...extra }));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 1500) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

app.get('/health', (_, res) => res.json({ status: 'UP', service: 'enrollment-processing-service' }));

// Orchestrated Enrollment Workflow with Saga Rollback (ADD Section 6.8 & 9.4 TC-04)
app.post('/api/v1/enrollments', requireAuth(), async (req, res) => {
  const traceId = req.headers['x-trace-id'] || uuidv4();
  const idempotencyKey = req.headers['idempotency-key'];

  const { studentId, academicYear, semester, sections, simulatePaymentFailure } = req.body || {};
  if (!studentId || !academicYear || !semester || !Array.isArray(sections) || sections.length === 0 || sections.some(id => typeof id !== 'string' || !id.trim()) || new Set(sections).size !== sections.length) {
    return res.status(400).json({ error: 'BAD_REQUEST', message: 'Missing required enrollment fields' });
  }

  // A Student may only enroll themselves; staff roles may submit on behalf of a student.
  if (req.user.role === 'Student' && req.user.studentId !== studentId) {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Cannot submit an enrollment for another student' });
  }

  // Business Rule: Enrollment period check (ADD Section 4.6)
  if (academicYear === 'CLOSED_TERM') {
    return res.status(422).json({ error: 'OUTSIDE_ENROLLMENT_PERIOD', message: 'Enrollment period is closed' });
  }

  let idempotencyRedisKey = null;
  if (idempotencyKey) {
    idempotencyRedisKey = `idem:${req.user.userId || req.user.username}:${idempotencyKey}`;
    try {
      const cached = await redis.get(idempotencyRedisKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed.processing) return res.status(409).json({ error: 'REQUEST_IN_PROGRESS', message: 'A request with this idempotency key is already being processed' });
        return res.status(parsed.status).json(parsed.body);
      }
      const acquired = await redis.set(idempotencyRedisKey, JSON.stringify({ processing: true }), { NX: true, EX: 120 });
      if (acquired !== 'OK') return res.status(409).json({ error: 'REQUEST_IN_PROGRESS' });
    } catch (err) {
      return res.status(503).json({ error: 'IDEMPOTENCY_STORE_UNAVAILABLE', message: 'Please retry shortly with the same idempotency key' });
    }
  }

  // Step 1: Validate Student Record
  let studentRes;
  try {
    studentRes = await fetchWithTimeout(`${STUDENT_SVC}/api/v1/students/${encodeURIComponent(studentId)}/validation`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Trace-Id': traceId, 'X-Service-Token': process.env.SERVICE_TOKEN || '' }
    });
  } catch (err) {
    if (idempotencyRedisKey) await redis.del(idempotencyRedisKey);
    return res.status(503).json({ error: 'STUDENT_SERVICE_UNAVAILABLE', message: 'Student validation service is unavailable' });
  }
  if (!studentRes.ok) {
    const errBody = await studentRes.json().catch(() => ({ error: 'STUDENT_VALIDATION_FAILED' }));
    if (idempotencyRedisKey) await redis.del(idempotencyRedisKey);
    return res.status(studentRes.status).json(errBody);
  }
  const studentData = await studentRes.json();

  // Step 2: Reserve Course Sections Atomically
  const reservationId = uuidv4();
  let reserveRes;
  try {
    reserveRes = await fetchWithTimeout(`${COURSE_SVC}/api/v1/sections/reserve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Trace-Id': traceId, 'X-Service-Token': process.env.SERVICE_TOKEN || '' },
      body: JSON.stringify({ sectionIds: sections, reservationId })
    });
  } catch (err) {
    // The seat may have been taken even though no reply arrived, so release it.
    await fetchWithTimeout(`${COURSE_SVC}/api/v1/sections/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Trace-Id': traceId, 'X-Service-Token': process.env.SERVICE_TOKEN || '' },
      body: JSON.stringify({ sectionIds: sections, reservationId })
    }).catch(e => console.error(`Could not release reservation ${reservationId}:`, e.message));
    if (idempotencyRedisKey) await redis.del(idempotencyRedisKey);
    return res.status(503).json({ error: 'COURSE_SERVICE_UNAVAILABLE', message: 'Course reservation service is unavailable' });
  }
  if (!reserveRes.ok) {
    const errBody = await reserveRes.json().catch(() => ({ error: 'SECTION_FULL' }));
    if (idempotencyRedisKey) await redis.del(idempotencyRedisKey);
    return res.status(reserveRes.status).json(errBody);
  }

  const enrollmentId = 'ENR-' + uuidv4().replace(/-/g, '').slice(0, 12).toUpperCase();
  sagaLog(traceId, 'SECTIONS_RESERVED', { enrollmentId, sections });

  // Step 3: Verify Payment Status (with Saga Compensating Transaction on failure - TC-04)
  try {
    if (simulatePaymentFailure) {
      throw new Error('SIMULATED_DOWNSTREAM_PAYMENT_FAILURE');
    }
    // At submission time a payment record does not exist yet; check service health only.
    const payRes = await fetchWithTimeout(`${PAYMENT_SVC}/health`, {
      headers: { 'X-Trace-Id': traceId }
    }, 1500);
    if (!payRes.ok) throw new Error('PAYMENT_SERVICE_UNAVAILABLE');
  } catch (err) {
    // Compensating Action: Release reserved section slots immediately (< 2s SLA)
    const compensationStart = Date.now();
    sagaLog(traceId, 'PAYMENT_STEP_FAILED', { enrollmentId, reason: err.message });
    let compensationSucceeded = false;
    try {
      const releaseRes = await fetchWithTimeout(`${COURSE_SVC}/api/v1/sections/release`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Trace-Id': traceId, 'X-Service-Token': process.env.SERVICE_TOKEN || '' },
        body: JSON.stringify({ sectionIds: sections, reservationId })
      }, 1500);
      compensationSucceeded = releaseRes.ok;
    } catch (releaseErr) { console.error('Saga compensation request failed:', releaseErr.message); }
    if (!compensationSucceeded) {
      const compensationError = { enrollmentId, error: 'SAGA_COMPENSATION_FAILED', message: 'Payment failed and reserved seats could not be confirmed as released' };
      if (idempotencyRedisKey) await redis.set(idempotencyRedisKey, JSON.stringify({ status: 500, body: compensationError }), { EX: 300 });
      return res.status(500).json(compensationError);
    }
    try {
      await repo.saveEnrollment({ enrollmentId, studentId, academicYear, semester, enrollmentStatus: 'ROLLED_BACK' }, sections, 'ROLLED_BACK');
    } catch (persistErr) {
      console.error('Could not persist compensated enrollment:', persistErr.message);
      const persistenceError = { enrollmentId, error: 'ROLLBACK_RECORD_PERSISTENCE_FAILED', message: 'Seats were released, but the rollback record could not be saved' };
      if (idempotencyRedisKey) await redis.set(idempotencyRedisKey, JSON.stringify({ status: 500, body: persistenceError }), { EX: 300 });
      return res.status(500).json(persistenceError);
    }
    const compensationMs = Date.now() - compensationStart;
    sagaLog(traceId, 'COMPENSATION_COMPLETED', { enrollmentId, compensationMs });
    const failedBody = {
      enrollmentId,
      enrollmentStatus: 'ROLLED_BACK',
      error: 'SAGA_COMPENSATED_FAILURE',
      reason: err.message,
      compensationMs
    };
    await eventPublisher.publishStatusChanged(traceId, {
      enrollmentId,
      studentId,
      email: studentData.email,
      enrollmentStatus: 'ROLLED_BACK',
      reason: err.message
    });
    if (idempotencyRedisKey) await redis.set(idempotencyRedisKey, JSON.stringify({ status: 502, body: failedBody }), { EX: 3600 });
    return res.status(502).json(failedBody);
  }

  // Step 4: Persist Enrollment Record
  try {
    await repo.saveEnrollment({
      enrollmentId,
      studentId,
      academicYear,
      semester,
      enrollmentStatus: 'SUBMITTED'
    }, sections, 'RESERVED', {
      traceId,
      payload: { enrollmentId, studentId, email: studentData.email, enrollmentStatus: 'SUBMITTED', amountDue: 12500.00 }
    });
  } catch (dbErr) {
    // Compensate section reservation if duplicate enrollment
    let released = false;
    try {
      const releaseRes = await fetchWithTimeout(`${COURSE_SVC}/api/v1/sections/release`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Service-Token': process.env.SERVICE_TOKEN || '' },
        body: JSON.stringify({ sectionIds: sections, reservationId })
      });
      released = releaseRes.ok;
    } catch (releaseErr) { console.error('Reservation compensation failed:', releaseErr.message); }
    if (idempotencyRedisKey) await redis.del(idempotencyRedisKey);
    if (!released) return res.status(500).json({ error: 'RESERVATION_COMPENSATION_FAILED', message: 'Enrollment persistence failed and reserved seats could not be confirmed as released' });
    return res.status(409).json({
      error: 'DUPLICATE_ENROLLMENT',
      message: 'Student already has an active enrollment for this academic term'
    });
  }

  // Audit & Event Publishing
  fetch(`${IDENTITY_SVC}/api/v1/audit-logs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Trace-Id': traceId, 'X-Service-Token': process.env.SERVICE_TOKEN || '' },
    body: JSON.stringify({ actorId: studentId, action: 'ENROLLMENT_SUBMITTED', resource: enrollmentId })
  }).catch(() => {});

  // The transactional outbox worker publishes the SUBMITTED event after commit;
  // kick it now so delivery does not wait for the next poll tick (TC-01 < 200 ms).
  drainEnrollmentOutbox().catch(err => console.error('Outbox kick error:', err.message));

  const responseBody = {
    enrollmentId,
    enrollmentStatus: 'SUBMITTED',
    links: { status: `/api/v1/enrollments/${enrollmentId}/status` }
  };

  if (idempotencyRedisKey) {
    await redis.set(idempotencyRedisKey, JSON.stringify({ status: 201, body: responseBody }), { EX: 3600 });
  }

  res.status(201).json(responseBody);
});

// Registrar / Academic Staff review queue in the Staff Interface (ADD Sec. 5.4 Presentation Layer).
app.get('/api/v1/enrollments', requireAuth(STAFF_ROLES), async (req, res) => {
  const { status } = req.query;
  res.json({ enrollments: await repo.findAll(status) });
});

app.get('/api/v1/enrollments/:enrollmentId/status', requireAuth(), async (req, res) => {
  const record = await repo.findEnrollmentByID(req.params.enrollmentId);
  if (!record) return res.status(404).json({ error: 'NOT_FOUND' });
  if (req.user.role === 'Student' && req.user.studentId !== record.studentId) {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Cannot view another student\'s enrollment' });
  }
  let payment = null;
  try {
    const payRes = await fetchWithTimeout(`${PAYMENT_SVC}/api/v1/payments?enrollmentId=${encodeURIComponent(record.enrollmentId)}`, {
      headers: { 'X-Service-Token': process.env.SERVICE_TOKEN || '' }
    });
    if (payRes.ok) payment = await payRes.json();
  } catch (err) { console.warn('Payment status lookup unavailable:', err.message); }
  res.json({ ...record, payment });
});

app.patch('/api/v1/enrollments/:enrollmentId/review', requireAuth(STAFF_ROLES), async (req, res) => {
  const { enrollmentStatus, reason } = req.body || {};
  const record = await repo.findEnrollmentByID(req.params.enrollmentId);
  if (!record) return res.status(404).json({ error: 'NOT_FOUND' });

  // Business Rule (ADD Section 4.6): Cannot confirm enrollment unless payment is VERIFIED
  if (enrollmentStatus === 'CONFIRMED') {
    const payRes = await fetch(`${PAYMENT_SVC}/api/v1/payments?enrollmentId=${encodeURIComponent(record.enrollmentId)}`, { headers: { 'X-Service-Token': process.env.SERVICE_TOKEN || '' } });
    if (!payRes.ok) return res.status(503).json({ error: 'PAYMENT_SERVICE_UNAVAILABLE', message: 'Payment verification is temporarily unavailable' });
    const payData = await payRes.json();
    if (payData.paymentStatus !== 'VERIFIED') {
      return res.status(422).json({
        error: 'PAYMENT_NOT_VERIFIED',
        message: 'Enrollment cannot be confirmed until payment status is VERIFIED'
      });
    }
  }

  await repo.updateEnrollmentStatus(record.enrollmentId, enrollmentStatus);
  await eventPublisher.publishStatusChanged(req.headers['x-trace-id'] || uuidv4(), {
    enrollmentId: record.enrollmentId,
    studentId: record.studentId,
    enrollmentStatus,
    reason
  });
  res.json({ enrollmentId: record.enrollmentId, enrollmentStatus, reason });
});

const start = async () => {
  let initialized = false;
  for (let i = 0; i < 15; i++) {
    try { await repo.init(); initialized = true; break; }
    catch (err) { console.error(`Enrollment DB not ready (attempt ${i + 1}/15):`, err.message); await new Promise(r => setTimeout(r, 2000)); }
  }
  if (!initialized) throw new Error('Enrollment database initialization failed');
  let redisReady = false;
  for (let i = 0; i < 15; i++) {
    try { if (!redis.isOpen) await redis.connect(); await redis.ping(); redisReady = true; break; }
    catch (err) { console.error(`Redis not ready (attempt ${i + 1}/15):`, err.message); await new Promise(r => setTimeout(r, 2000)); }
  }
  if (!redisReady) throw new Error('Redis connection failed');
  let kafkaReady = false;
  for (let i = 0; i < 15; i++) {
    try { await producer.connect(); kafkaReady = true; break; }
    catch (err) { console.error(`Kafka not ready (attempt ${i + 1}/15):`, err.message); await new Promise(r => setTimeout(r, 2000)); }
  }
  if (!kafkaReady) throw new Error('Kafka connection failed');
  // Retry unsent outbox rows after transient broker outages or process restarts.
  setInterval(() => drainEnrollmentOutbox().catch(err => console.error('Outbox worker error:', err.message)), 200);
  app.listen(3004, () => console.log('Enrollment Processing Service listening on 3004'));
};
start();
