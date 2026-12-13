const express = require('express');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const app = express();
app.use(express.json());

// CORS so the Student Portal / Staff Interface can call this API through Kong.
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Trace-Id');
  res.header('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const JWT_SECRET = process.env.JWT_SECRET || 'abc-university-jwt-secret-2026';
function requireServiceToken(req, res, next) {
  const expected = process.env.SERVICE_TOKEN;
  if (!expected || req.headers['x-service-token'] !== expected) {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Internal service authentication required' });
  }
  next();
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
pool.on('error', err => console.error('Postgres pool error (will reconnect on next query):', err.message));

// Shares the Identity & Access Service's token scheme (ADD Sec. 6.4/6.5) so this
// service can enforce RBAC directly instead of trusting every caller.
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

const STAFF_ROLES = ['Registrar Staff', 'Academic Staff', 'IT Administrator'];

class StudentRecordRepository {
  async init() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS students (
        student_id VARCHAR(32) PRIMARY KEY,
        student_no VARCHAR(32) UNIQUE NOT NULL,
        first_name VARCHAR(64) NOT NULL,
        last_name VARCHAR(64) NOT NULL,
        email VARCHAR(128) NOT NULL,
        program VARCHAR(64) NOT NULL,
        year_level INT NOT NULL,
        status VARCHAR(32) NOT NULL
      );
    `);
    await pool.query(`
      INSERT INTO students (student_id, student_no, first_name, last_name, email, program, year_level, status)
      VALUES
        ('STU-0001', '2024-00001-QC-0', 'Juan', 'Dela Cruz', 'juan.delacruz@abc.edu.ph', 'BSIT', 3, 'ACTIVE'),
        ('STU-0002', '2024-00002-QC-0', 'Maria', 'Santos', 'maria.santos@abc.edu.ph', 'BSIT', 3, 'INCOMPLETE_DOCS')
      ON CONFLICT (student_id) DO NOTHING;
    `);
  }
  async findById(studentId) {
    const res = await pool.query('SELECT * FROM students WHERE student_id = $1', [studentId]);
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    // Canonical Data Model (CDM) mapping (ADD Section 8.2)
    return {
      studentId: r.student_id,
      studentNo: r.student_no,
      firstName: r.first_name,
      lastName: r.last_name,
      email: r.email,
      program: r.program,
      yearLevel: r.year_level,
      status: r.status
    };
  }
}

const repo = new StudentRecordRepository();

app.get('/health', (_, res) => res.json({ status: 'UP', service: 'student-records-service' }));

app.post('/api/v1/students/:studentId/validation', requireServiceToken, async (req, res) => {
  const student = await repo.findById(req.params.studentId);
  if (!student) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Student record not found' });
  }
  if (student.status === 'INCOMPLETE_DOCS') {
    return res.status(422).json({
      error: 'REQUIRED_DOCUMENT_MISSING',
      valid: false,
      studentId: student.studentId,
      message: 'Required enrollment documents are incomplete'
    });
  }
  res.json({
    studentId: student.studentId,
    valid: student.status === 'ACTIVE',
    program: student.program,
    email: student.email
  });
});

// A student may view only their own record; staff/admin roles may view any record.
app.get('/api/v1/students/:studentId', requireAuth(), async (req, res) => {
  const isOwner = req.user.studentId === req.params.studentId;
  if (!isOwner && !STAFF_ROLES.includes(req.user.role)) {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Cannot view another student\'s record' });
  }
  const student = await repo.findById(req.params.studentId);
  if (!student) return res.status(404).json({ error: 'NOT_FOUND' });
  res.json(student);
});

app.patch('/api/v1/students/:studentId', requireAuth(STAFF_ROLES), async (req, res) => {
  const { status, yearLevel } = req.body || {};
  await pool.query(
    'UPDATE students SET status = COALESCE($1, status), year_level = COALESCE($2, year_level) WHERE student_id = $3',
    [status, yearLevel, req.params.studentId]
  );
  res.json(await repo.findById(req.params.studentId));
});

const start = async () => {
  for (let i = 0; i < 15; i++) {
    try { await repo.init(); break; } catch { await new Promise(r => setTimeout(r, 2000)); }
  }
  app.listen(3002, () => console.log('Student Records Service listening on 3002'));
};
start();
