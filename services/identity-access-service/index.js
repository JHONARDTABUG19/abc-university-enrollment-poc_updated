const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');

const app = express();
app.use(express.json());

// CORS so the Student Portal / Staff Interface (served on a different origin)
// can call this API through the Kong gateway during local demos.
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Trace-Id, Idempotency-Key');
  res.header('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const JWT_SECRET = process.env.JWT_SECRET || 'abc-university-jwt-secret-2026';
const BCRYPT_ROUNDS = 10;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
pool.on('error', err => console.error('Postgres pool error (will reconnect on next query):', err.message));

// C4 Level 4 Classes (ADD Section 6.5)
class AccountRepository {
  async init() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_accounts (
        user_id VARCHAR(32) PRIMARY KEY,
        username VARCHAR(64) UNIQUE NOT NULL,
        password VARCHAR(128) NOT NULL,
        email VARCHAR(128) NOT NULL,
        role VARCHAR(32) NOT NULL,
        student_id VARCHAR(32),
        account_status VARCHAR(20) DEFAULT 'ACTIVE'
      );
      CREATE TABLE IF NOT EXISTS audit_logs (
        audit_id SERIAL PRIMARY KEY,
        trace_id VARCHAR(64),
        actor_id VARCHAR(64),
        action VARCHAR(64),
        resource VARCHAR(64),
        occurred_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    // Demo accounts. Passwords are bcrypt-hashed before being stored so the
    // database never holds a readable credential (ADD Sec. 6.6 security controls).
    const seedUsers = [
      ['USR-001', 'student1', 'password123', 'juan.delacruz@abc.edu.ph', 'Student', 'STU-0001'],
      ['USR-002', 'student2', 'password123', 'maria.santos@abc.edu.ph', 'Student', 'STU-0002'],
      ['USR-003', 'registrar1', 'password123', 'registrar@abc.edu.ph', 'Registrar Staff', null],
      ['USR-004', 'academic1', 'password123', 'academic@abc.edu.ph', 'Academic Staff', null],
      ['USR-005', 'accounting1', 'password123', 'accounting@abc.edu.ph', 'Accounting Staff', null],
      ['USR-006', 'admin1', 'password123', 'it.admin@abc.edu.ph', 'IT Administrator', null]
    ];
    for (const u of seedUsers) {
      const [userId, username, plainPassword, email, role, studentId] = u;
      const passwordHash = await bcrypt.hash(plainPassword, BCRYPT_ROUNDS);
      await pool.query(
        `INSERT INTO user_accounts (user_id, username, password, email, role, student_id)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (user_id) DO NOTHING`,
        [userId, username, passwordHash, email, role, studentId]
      );
    }
  }
  async findByUsername(username) {
    const res = await pool.query('SELECT * FROM user_accounts WHERE username = $1', [username]);
    return res.rows[0];
  }
  async findById(userId) {
    const res = await pool.query('SELECT user_id, username, email, role, student_id, account_status FROM user_accounts WHERE user_id = $1', [userId]);
    return res.rows[0];
  }
}

class TokenManager {
  generateToken(user) {
    return jwt.sign(
      { userId: user.user_id, username: user.username, role: user.role, studentId: user.student_id },
      JWT_SECRET,
      { expiresIn: '2h' }
    );
  }
  validateToken(token) {
    return jwt.verify(token, JWT_SECRET);
  }
}

class AuditLogger {
  async record(traceId, actorId, action, resource) {
    await pool.query(
      'INSERT INTO audit_logs (trace_id, actor_id, action, resource) VALUES ($1, $2, $3, $4)',
      [traceId || 'N/A', actorId || 'SYSTEM', action, resource]
    );
  }
  async list() {
    const res = await pool.query('SELECT * FROM audit_logs ORDER BY occurred_at DESC LIMIT 100');
    return res.rows;
  }
}

class AuthenticationService {
  constructor(repo, tokenMgr, auditLogger) {
    this.repo = repo;
    this.tokenMgr = tokenMgr;
    this.auditLogger = auditLogger;
  }
  async authenticateUser(username, password, traceId) {
    const user = await this.repo.findByUsername(username);
    const passwordMatches = user ? await bcrypt.compare(password, user.password) : false;
    if (!user || !passwordMatches || user.account_status !== 'ACTIVE') {
      await this.auditLogger.record(traceId, username, 'LOGIN_FAILED', 'auth');
      return null;
    }
    const token = this.tokenMgr.generateToken(user);
    await this.auditLogger.record(traceId, user.user_id, 'LOGIN_SUCCESS', 'auth');
    return {
      accessToken: token,
      tokenType: 'Bearer',
      user: {
        userId: user.user_id,
        username: user.username,
        email: user.email,
        role: user.role,
        studentId: user.student_id
      }
    };
  }
}

const repo = new AccountRepository();
const tokenMgr = new TokenManager();
const auditLogger = new AuditLogger();
const authService = new AuthenticationService(repo, tokenMgr, auditLogger);

function requireAuth(allowedRoles = []) {
  return (req, res, next) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Missing bearer token' });
    try {
      const claims = tokenMgr.validateToken(token);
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

app.get('/health', (_, res) => res.json({ status: 'UP', service: 'identity-access-service' }));

app.post('/api/v1/auth/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'BAD_REQUEST', message: 'username and password required' });
  const result = await authService.authenticateUser(username, password, req.headers['x-trace-id']);
  if (!result) return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Invalid credentials' });
  res.json(result);
});

app.get('/api/v1/users/me', requireAuth(), async (req, res) => {
  const user = await repo.findById(req.user.userId);
  res.json(user);
});

app.post('/api/v1/users', requireAuth(['IT Administrator']), async (req, res) => {
  const { userId, username, password, email, role, studentId } = req.body;
  if (!userId || !username || !password || !email || !role) {
    return res.status(400).json({ error: 'BAD_REQUEST', message: 'userId, username, password, email and role are required' });
  }
  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  await pool.query(
    'INSERT INTO user_accounts (user_id, username, password, email, role, student_id) VALUES ($1,$2,$3,$4,$5,$6)',
    [userId, username, passwordHash, email, role, studentId || null]
  );
  await auditLogger.record(req.headers['x-trace-id'], req.user.userId, 'CREATE_USER', userId);
  res.status(201).json({ userId, username, email, role });
});

app.patch('/api/v1/users/:userId/role', requireAuth(['IT Administrator']), async (req, res) => {
  const { role } = req.body;
  await pool.query('UPDATE user_accounts SET role = $1 WHERE user_id = $2', [role, req.params.userId]);
  await auditLogger.record(req.headers['x-trace-id'], req.user.userId, 'UPDATE_ROLE', req.params.userId);
  res.json({ userId: req.params.userId, role });
});

app.post('/api/v1/audit-logs', async (req, res) => {
  // Internal-only: otherwise anyone reaching the gateway could forge audit entries.
  if (!process.env.SERVICE_TOKEN || req.headers['x-service-token'] !== process.env.SERVICE_TOKEN) {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Audit entries may only be written by internal services' });
  }
  const { actorId, action, resource } = req.body || {};
  await auditLogger.record(req.headers['x-trace-id'], actorId, action, resource);
  res.status(201).json({ status: 'RECORDED' });
});

app.get('/api/v1/audit-logs', requireAuth(['IT Administrator']), async (_, res) => {
  res.json({ logs: await auditLogger.list() });
});

const start = async () => {
  for (let i = 0; i < 15; i++) {
    try { await repo.init(); break; } catch { await new Promise(r => setTimeout(r, 2000)); }
  }
  app.listen(3001, () => console.log('Identity and Access Service listening on 3001'));
};
start();
