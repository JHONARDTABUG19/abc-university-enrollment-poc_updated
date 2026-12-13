const express = require('express');
const { Kafka } = require('kafkajs');
const jwt = require('jsonwebtoken');

const app = express();
app.use(express.json());

const kafka = new Kafka({ clientId: 'notification-service', brokers: [(process.env.KAFKA_BROKER || 'redpanda:9092')] });
const consumer = kafka.consumer({ groupId: 'notification-group' });
const producer = kafka.producer();
const EMAIL_SVC = process.env.EMAIL_SERVICE_URL || 'http://mock-email-service:4002';
const JWT_SECRET = process.env.JWT_SECRET || 'abc-university-jwt-secret-2026';
const STAFF_ROLES = ['Registrar Staff', 'Academic Staff', 'IT Administrator'];

// Same token scheme as the Identity & Access Service. Notification payloads contain student
// data, so the feed must not be readable anonymously (TC-05: unauthorized requests rejected).
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Missing bearer token' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Invalid or expired token' });
  }
}

// enrollmentId -> studentId, so payment events (which only carry enrollmentId) can be scoped to a student.
const enrollmentOwner = new Map();

// Idempotent Receiver tracking processed eventIds (ADD Section 6.7 & 8.1.5)
const processedEvents = new Set();
const notifications = [];

async function handleEvent(topic, messageValue) {
  let evt;
  try { evt = JSON.parse(messageValue); } catch { return; }
  if (!evt.eventId || processedEvents.has(evt.eventId)) return;
  processedEvents.add(evt.eventId);

  const recipient = evt.payload?.email || 'student@abc.edu.ph';
  const subject = `[ABC University] Update: ${evt.eventType}`;
  const body = JSON.stringify(evt.payload);
  const enrollmentId = evt.payload?.enrollmentId;
  if (enrollmentId && evt.payload?.studentId) enrollmentOwner.set(enrollmentId, evt.payload.studentId);
  const studentId = evt.payload?.studentId || (enrollmentId ? enrollmentOwner.get(enrollmentId) : undefined);
  const latencyMs = evt.occurredAt ? (Date.now() - new Date(evt.occurredAt).getTime()) : 0;

  try {
    const res = await fetch(`${EMAIL_SVC}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Trace-Id': evt.traceId || '' },
      body: JSON.stringify({ recipient, subject, body })
    });
    if (!res.ok) throw new Error('EMAIL_PROVIDER_ERROR');
    notifications.push({
      notificationId: evt.eventId,
      eventType: evt.eventType,
      recipientEmail: recipient,
      studentId,
      enrollmentId,
      status: 'SENT',
      deliveryLatencyMs: latencyMs,
      sentAt: new Date().toISOString()
    });
  } catch (err) {
    // Dead Letter Channel (ADD Section 6.6 & 6.7)
    const failedRecord = {
      notificationId: evt.eventId,
      eventType: evt.eventType,
      recipientEmail: recipient,
      studentId,
      enrollmentId,
      status: 'FAILED',
      failureReason: err.message,
      createdAt: new Date().toISOString()
    };
    notifications.push(failedRecord);
    await producer.send({
      topic: 'notification.failed',
      messages: [{ value: JSON.stringify(failedRecord) }]
    }).catch(() => {});
  }
}

app.get('/health', (_, res) => res.json({ status: 'UP', service: 'notification-service' }));

app.get('/api/v1/notifications', requireAuth, (req, res) => {
  const { status } = req.query;
  let list = status ? notifications.filter(n => n.status === status) : notifications;
  // Students only see their own notifications; staff roles see the full feed.
  if (!STAFF_ROLES.includes(req.user.role)) {
    list = list.filter(n => n.studentId && n.studentId === req.user.studentId);
  }
  res.json({ count: list.length, notifications: list });
});

const start = async () => {
  app.listen(3006, () => console.log('Notification Service listening on 3006'));
  for (let i = 0; i < 15; i++) {
    try {
      await producer.connect();
      await consumer.connect();
      await consumer.subscribe({ topics: ['enrollment.status.changed', 'payment.status.updated'], fromBeginning: true });
      await consumer.run({
        eachMessage: async ({ topic, message }) => {
          await handleEvent(topic, message.value.toString());
        }
      });
      break;
    } catch {
      await new Promise(r => setTimeout(r, 3000));
    }
  }
};
start();
