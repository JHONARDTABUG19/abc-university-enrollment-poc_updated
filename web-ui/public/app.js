// ABC University Enrollment Portal — Student Portal / Staff Interface (Presentation Layer)
// Vanilla JS SPA. No build step: open in any browser once `docker compose up` is running.

const State = {
  user: null,
  activeTab: null,
  notifTimer: null
};

const ROLE_TABS = {
  'Student': [
    { id: 'overview', label: 'Overview' },
    { id: 'catalog', label: 'Course Catalog' },
    { id: 'enrollment', label: 'My Enrollment' },
    { id: 'notifications', label: 'Notifications' }
  ],
  'Registrar Staff': [
    { id: 'overview', label: 'Overview' },
    { id: 'review-queue', label: 'Enrollment Review' },
    { id: 'catalog', label: 'Course Catalog' },
    { id: 'notifications', label: 'Notifications' }
  ],
  'Academic Staff': [
    { id: 'overview', label: 'Overview' },
    { id: 'review-queue', label: 'Enrollment Review' },
    { id: 'catalog', label: 'Course Catalog' },
    { id: 'notifications', label: 'Notifications' }
  ],
  'Accounting Staff': [
    { id: 'overview', label: 'Overview' },
    { id: 'payments', label: 'Payment Review' },
    { id: 'notifications', label: 'Notifications' }
  ],
  'IT Administrator': [
    { id: 'overview', label: 'Overview' },
    { id: 'audit', label: 'Audit Log' },
    { id: 'users', label: 'User Accounts' }
  ]
};

// ---------- bootstrap ----------

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('login-form').addEventListener('submit', onLogin);
  document.getElementById('logout-btn').addEventListener('click', onLogout);
  document.querySelectorAll('.demo-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      document.getElementById('login-username').value = btn.dataset.user;
      document.getElementById('login-password').value = 'password123';
    });
  });

  const savedToken = localStorage.getItem('abc_token');
  const savedUser = localStorage.getItem('abc_user');
  if (savedToken && savedUser) {
    State.user = JSON.parse(savedUser);
    enterApp();
  }
});

async function onLogin(e) {
  e.preventDefault();
  const username = document.getElementById('login-username').value.trim();
  const password = document.getElementById('login-password').value;
  const errorEl = document.getElementById('login-error');
  errorEl.classList.add('hidden');

  try {
    const result = await Api.login(username, password);
    localStorage.setItem('abc_token', result.accessToken);
    localStorage.setItem('abc_user', JSON.stringify(result.user));
    State.user = result.user;
    enterApp();
  } catch (err) {
    errorEl.textContent = err.message || 'Invalid username or password.';
    errorEl.classList.remove('hidden');
  }
}

function onLogout() {
  localStorage.removeItem('abc_token');
  localStorage.removeItem('abc_user');
  State.user = null;
  clearInterval(State.notifTimer);
  document.getElementById('app-shell').classList.add('hidden');
  document.getElementById('login-screen').classList.remove('hidden');
  document.getElementById('login-form').reset();
}

function enterApp() {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');
  document.getElementById('user-name').textContent = State.user.username;
  document.getElementById('user-role').textContent = State.user.role;

  const tabs = ROLE_TABS[State.user.role] || [{ id: 'overview', label: 'Overview' }];
  const nav = document.getElementById('tab-nav');
  nav.innerHTML = '';
  tabs.forEach((tab, i) => {
    const btn = document.createElement('button');
    btn.className = 'tab-btn';
    btn.textContent = tab.label;
    btn.addEventListener('click', () => selectTab(tab.id));
    btn.dataset.tabId = tab.id;
    nav.appendChild(btn);
  });
  selectTab(tabs[0].id);
}

function selectTab(tabId) {
  State.activeTab = tabId;
  document.querySelectorAll('.tab-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.tabId === tabId);
  });
  render();
}

// ---------- rendering ----------

function render() {
  const root = document.getElementById('view-root');
  root.innerHTML = '<p class="empty-state">Loading…</p>';
  const renderers = {
    overview: renderOverview,
    catalog: renderCatalog,
    enrollment: renderMyEnrollment,
    'review-queue': renderReviewQueue,
    payments: renderPayments,
    notifications: renderNotifications,
    audit: renderAuditLog,
    users: renderUsers
  };
  (renderers[State.activeTab] || renderOverview)(root).catch(err => showToast(err.message, true));
}

function el(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

function pill(value) {
  const cls = 'pill-' + String(value || '').toLowerCase();
  return `<span class="pill ${cls}">${escapeHtml(value || 'UNKNOWN')}</span>`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function showToast(message, isError) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.classList.remove('hidden');
  toast.classList.toggle('error', !!isError);
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.add('hidden'), 4000);
}

// ---------- Overview ----------

async function renderOverview(root) {
  const role = State.user.role;
  let cards = `
    <div class="card stat-card">
      <p class="stat-label">Signed in as</p>
      <p class="stat-value">${escapeHtml(State.user.username)}</p>
      <p class="stat-sub">${escapeHtml(role)}${State.user.studentId ? ' &middot; ' + escapeHtml(State.user.studentId) : ''}</p>
    </div>
    <div class="card stat-card">
      <p class="stat-label">Gateway</p>
      <p class="stat-value" style="font-size:1rem">${escapeHtml(Api.BASE)}</p>
      <p class="stat-sub">Kong API Gateway (:8000)</p>
    </div>
  `;

  if (role === 'Student') {
    try {
      const student = await Api.get(`/api/v1/students/${State.user.studentId}`);
      cards += `
        <div class="card stat-card">
          <p class="stat-label">Academic status</p>
          <p class="stat-value" style="font-size:1.1rem">${pill(student.status)}</p>
          <p class="stat-sub">${escapeHtml(student.program)} &middot; Year ${student.yearLevel}</p>
        </div>`;
    } catch (err) { /* non-fatal on overview */ }
  }

  root.innerHTML = `
    <div class="view-header">
      <div><h2>Overview</h2><p>ABC University Enrollment &amp; Student Records Integration System</p></div>
    </div>
    <div class="card-grid">${cards}</div>
    <div class="panel">
      <div class="panel-head"><h3>What this role can do</h3></div>
      <div class="panel-body">${roleBlurb(role)}</div>
    </div>
  `;
  return Promise.resolve();
}

function roleBlurb(role) {
  const blurbs = {
    'Student': 'Browse open course sections, submit an enrollment request, and track its status and payment verification in real time.',
    'Registrar Staff': 'Review submitted enrollments, confirm or reject them once payment has been verified, and monitor the course catalog.',
    'Academic Staff': 'Review submitted enrollments for academic eligibility and monitor course section offerings.',
    'Accounting Staff': 'Review payments awaiting verification, mark them Verified or Rejected, and export the reconciliation CSV.',
    'IT Administrator': 'Inspect the system-wide audit trail and provision new user accounts across roles.'
  };
  return `<p class="empty-state" style="color:var(--ink-300)">${blurbs[role] || ''}</p>`;
}

// ---------- Course Catalog ----------

async function renderCatalog(root) {
  const data = await Api.get('/api/v1/sections');
  const sections = data.sections || [];
  const isStudent = State.user.role === 'Student';

  root.innerHTML = `
    <div class="view-header">
      <div><h2>Course Catalog</h2><p>Open sections for the current term</p></div>
      ${isStudent ? '<button id="enroll-selected" class="btn btn-primary">Enroll in selected sections</button>' : ''}
    </div>
    <div class="panel">
      <div class="panel-body section-list" id="section-list">
        ${sections.map(s => `
          <div class="section-row">
            <div class="section-check">
              ${isStudent ? `<input type="checkbox" class="sec-checkbox" value="${s.sectionId}" ${s.status === 'FULL' ? 'disabled' : ''} />` : ''}
              <div class="section-info">
                <strong>${escapeHtml(s.courseCode)} &middot; ${escapeHtml(s.title)}</strong>
                <span>${escapeHtml(s.sectionId)} &middot; ${escapeHtml(s.schedule)} &middot; ${escapeHtml(s.room)} &middot; ${escapeHtml(s.instructor)}</span>
              </div>
            </div>
            <div style="text-align:right">
              ${pill(s.status)}
              <div class="section-info"><span>${s.enrolledCount}/${s.capacity} slots filled</span></div>
            </div>
          </div>
        `).join('') || '<p class="empty-state">No sections offered yet.</p>'}
      </div>
    </div>
  `;

  if (isStudent) {
    document.getElementById('enroll-selected').addEventListener('click', () => submitEnrollment(sections));
  }
}

async function submitEnrollment(sections) {
  const chosen = Array.from(document.querySelectorAll('.sec-checkbox:checked')).map(c => c.value);
  if (chosen.length === 0) {
    showToast('Select at least one open section first.', true);
    return;
  }
  const simulateFail = confirm('Simulate a payment-gateway failure to demonstrate the saga rollback (TC-04)?\n\nOK = simulate failure, Cancel = normal enrollment.');

  try {
    const body = {
      studentId: State.user.studentId,
      academicYear: '2026-2027',
      semester: '1',
      sections: chosen,
      simulatePaymentFailure: simulateFail
    };
    const idempotencyKey = 'ui-' + Date.now();
    const result = await Api.post('/api/v1/enrollments', body, { 'Idempotency-Key': idempotencyKey });
    localStorage.setItem('abc_last_enrollment', result.enrollmentId);
    showToast(`Enrollment ${result.enrollmentId} submitted with status ${result.enrollmentStatus}.`);
    selectTab('enrollment');
  } catch (err) {
    if (err.body && err.body.enrollmentId) {
      localStorage.setItem('abc_last_enrollment', err.body.enrollmentId);
    }
    showToast(err.message, true);
    if (err.body && err.body.error === 'SAGA_COMPENSATED_FAILURE') {
      selectTab('enrollment');
    }
  }
}

// ---------- My Enrollment (Student) ----------

async function renderMyEnrollment(root) {
  const lastId = localStorage.getItem('abc_last_enrollment') || '';
  root.innerHTML = `
    <div class="view-header">
      <div><h2>My Enrollment</h2><p>Track orchestration status and payment verification</p></div>
    </div>
    <div class="panel">
      <div class="panel-head">
        <h3>Look up an enrollment</h3>
      </div>
      <div class="panel-body">
        <div class="inline-form">
          <label style="flex:1;min-width:200px">Enrollment ID
            <input type="text" id="enrollment-id-input" value="${escapeHtml(lastId)}" placeholder="e.g. ENR-AB12CD" />
          </label>
          <button id="lookup-btn" class="btn btn-primary">Check status</button>
        </div>
        <div id="enrollment-result" style="margin-top:16px"></div>
      </div>
    </div>
  `;

  document.getElementById('lookup-btn').addEventListener('click', lookupEnrollment);
  if (lastId) lookupEnrollment();
}

async function lookupEnrollment() {
  const id = document.getElementById('enrollment-id-input').value.trim();
  const resultEl = document.getElementById('enrollment-result');
  if (!id) return;
  resultEl.innerHTML = '<p class="empty-state">Loading…</p>';
  try {
    const record = await Api.get(`/api/v1/enrollments/${id}/status`);
    const payment = record.payment || null;

    resultEl.innerHTML = `
      <div class="card-grid">
        <div class="card stat-card">
          <p class="stat-label">Enrollment</p>
          <p class="stat-value" style="font-size:1.1rem">${escapeHtml(record.enrollmentId)}</p>
          <p class="stat-sub">${pill(record.enrollmentStatus)}</p>
        </div>
        <div class="card stat-card">
          <p class="stat-label">Term</p>
          <p class="stat-value" style="font-size:1.1rem">${escapeHtml(record.academicYear)} &middot; Sem ${escapeHtml(record.semester)}</p>
          <p class="stat-sub">Submitted ${new Date(record.enrollmentDate).toLocaleString()}</p>
        </div>
        <div class="card stat-card">
          <p class="stat-label">Payment status</p>
          <p class="stat-value" style="font-size:1.1rem">${payment ? pill(payment.paymentStatus) : pill('UNKNOWN')}</p>
          <p class="stat-sub">${payment && payment.referenceNumber ? 'Ref ' + escapeHtml(payment.referenceNumber) : 'No payment record yet'}</p>
        </div>
      </div>
      <div class="panel" style="margin-top:16px">
        <div class="panel-head"><h3>Reserved sections</h3></div>
        <div class="panel-body">
          ${(record.sections || []).length ? `
            <table><thead><tr><th>Section</th><th>Status</th></tr></thead><tbody>
              ${record.sections.map(s => `<tr><td>${escapeHtml(s.section_id || s.sectionId)}</td><td>${pill(s.detail_status || s.status)}</td></tr>`).join('')}
            </tbody></table>
          ` : '<p class="empty-state">No section detail on this record.</p>'}
        </div>
      </div>
    `;
  } catch (err) {
    resultEl.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
}

// ---------- Enrollment Review Queue (Registrar / Academic staff) ----------

async function renderReviewQueue(root) {
  root.innerHTML = `
    <div class="view-header">
      <div><h2>Enrollment Review Queue</h2><p>Confirm or reject submitted enrollments (payment must be VERIFIED to confirm)</p></div>
      <div class="inline-form">
        <label>Filter by status
          <select id="status-filter">
            <option value="SUBMITTED">SUBMITTED</option>
            <option value="">All</option>
            <option value="CONFIRMED">CONFIRMED</option>
            <option value="REJECTED">REJECTED</option>
            <option value="ROLLED_BACK">ROLLED_BACK</option>
          </select>
        </label>
      </div>
    </div>
    <div class="panel"><div class="panel-body" id="queue-body"><p class="empty-state">Loading…</p></div></div>
  `;
  document.getElementById('status-filter').addEventListener('change', loadQueue);
  await loadQueue();
}

async function loadQueue() {
  const status = document.getElementById('status-filter').value;
  const body = document.getElementById('queue-body');
  try {
    const data = await Api.get(`/api/v1/enrollments${status ? '?status=' + status : ''}`);
    const list = data.enrollments || [];
    if (!list.length) {
      body.innerHTML = '<p class="empty-state">No enrollments match this filter.</p>';
      return;
    }
    body.innerHTML = `
      <table>
        <thead><tr><th>Enrollment</th><th>Student</th><th>Term</th><th>Status</th><th>Submitted</th><th></th></tr></thead>
        <tbody>
          ${list.map(e => `
            <tr>
              <td>${escapeHtml(e.enrollmentId)}</td>
              <td>${escapeHtml(e.studentId)}</td>
              <td>${escapeHtml(e.academicYear)} &middot; Sem ${escapeHtml(e.semester)}</td>
              <td>${pill(e.enrollmentStatus)}</td>
              <td>${new Date(e.enrollmentDate).toLocaleDateString()}</td>
              <td style="text-align:right;white-space:nowrap">
                <button class="btn btn-ok btn-sm" data-action="confirm" data-id="${e.enrollmentId}">Confirm</button>
                <button class="btn btn-danger btn-sm" data-action="reject" data-id="${e.enrollmentId}">Reject</button>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
    body.querySelectorAll('button[data-action]').forEach(btn => {
      btn.addEventListener('click', () => reviewEnrollment(btn.dataset.id, btn.dataset.action));
    });
  } catch (err) {
    body.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
}

async function reviewEnrollment(enrollmentId, action) {
  const enrollmentStatus = action === 'confirm' ? 'CONFIRMED' : 'REJECTED';
  const reason = action === 'confirm' ? 'Confirmed via Staff Interface' : prompt('Reason for rejection?', 'Documentation incomplete') || 'Rejected via Staff Interface';
  try {
    await Api.patch(`/api/v1/enrollments/${enrollmentId}/review`, { enrollmentStatus, reason });
    showToast(`${enrollmentId} marked ${enrollmentStatus}.`);
    loadQueue();
  } catch (err) {
    showToast(err.message, true);
  }
}

// ---------- Payment Review (Accounting staff) ----------

async function renderPayments(root) {
  root.innerHTML = `
    <div class="view-header">
      <div><h2>Payment Review</h2><p>Verify or reject postings from the external payment provider</p></div>
      <div class="view-actions"><button id="poll-payments" class="btn btn-ghost">Poll provider</button><button id="export-payments" class="btn btn-ghost">Export reconciliation CSV</button></div>
    </div>
    <div class="panel"><div class="panel-body" id="payments-body"><p class="empty-state">Loading…</p></div></div>
  `;
  document.getElementById('export-payments').addEventListener('click', exportPayments);
  document.getElementById('poll-payments').addEventListener('click', async () => {
    try {
      const result = await Api.post('/api/v1/payments/poll', {});
      showToast(`Provider poll completed: ${result.polledRecords} record(s) processed.`);
      await loadPayments();
    } catch (err) { showToast(err.message, true); }
  });
  await loadPayments();
}

async function exportPayments() {
  try {
    const response = await fetch(`${Api.BASE}/api/v1/payments/export`, { headers: { Authorization: `Bearer ${localStorage.getItem('abc_token') || ''}` } });
    if (!response.ok) throw new Error(`Export failed (${response.status})`);
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = 'payments-reconciliation.csv'; link.click();
    URL.revokeObjectURL(url);
  } catch (err) { showToast(err.message, true); }
}

async function loadPayments() {
  const body = document.getElementById('payments-body');
  try {
    const data = await Api.get('/api/v1/payments');
    const list = data.payments || [];
    if (!list.length) {
      body.innerHTML = '<p class="empty-state">No payment records yet. Try "Trigger External Poll" from the README test script, or wait ~30s for the scheduled poll.</p>';
      return;
    }
    body.innerHTML = `
      <table>
        <thead><tr><th>Payment</th><th>Enrollment</th><th>Reference</th><th>Amount</th><th>Status</th><th></th></tr></thead>
        <tbody>
          ${list.map(p => `
            <tr>
              <td>${escapeHtml(p.paymentId)}</td>
              <td>${escapeHtml(p.enrollmentId)}</td>
              <td>${escapeHtml(p.referenceNumber)}</td>
              <td>&#8369;${Number(p.amount).toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>
              <td>${pill(p.paymentStatus)}</td>
              <td style="text-align:right;white-space:nowrap">
                ${p.paymentStatus === 'FOR_REVIEW' ? `<button class="btn btn-ok btn-sm" data-action="VERIFIED" data-id="${escapeHtml(p.paymentId)}">Verify</button>
                <button class="btn btn-danger btn-sm" data-action="REJECTED" data-id="${escapeHtml(p.paymentId)}">Reject</button>` : '<span class="muted">Awaiting posting / review</span>'}
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
    body.querySelectorAll('button[data-action]').forEach(btn => {
      btn.addEventListener('click', () => reviewPayment(btn.dataset.id, btn.dataset.action));
    });
  } catch (err) {
    body.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
}

async function reviewPayment(paymentId, paymentStatus) {
  try {
    await Api.patch(`/api/v1/payments/${paymentId}`, { paymentStatus, remarks: 'Reviewed via Staff Interface' });
    showToast(`${paymentId} marked ${paymentStatus}.`);
    loadPayments();
  } catch (err) {
    showToast(err.message, true);
  }
}

// ---------- Notifications feed (all roles) ----------

async function renderNotifications(root) {
  root.innerHTML = `
    <div class="view-header">
      <div><h2>Notifications</h2><p>Live feed from the Notification Service (event-driven, polled every 5s)</p></div>
    </div>
    <div class="panel"><div class="panel-body"><div class="feed" id="notif-feed"><p class="empty-state">Loading…</p></div></div></div>
  `;
  await loadNotifications();
  clearInterval(State.notifTimer);
  State.notifTimer = setInterval(() => {
    if (State.activeTab === 'notifications') loadNotifications();
  }, 5000);
}

async function loadNotifications() {
  const feed = document.getElementById('notif-feed');
  if (!feed) return;
  try {
    const data = await Api.get('/api/v1/notifications');
    const list = (data.notifications || []).slice().reverse();
    feed.innerHTML = list.length
      ? list.map(n => `
          <div class="feed-item">
            <div>${pill(n.status)} <strong>${escapeHtml(n.eventType)}</strong> &rarr; ${escapeHtml(n.recipientEmail)}</div>
            <div class="feed-meta">${escapeHtml(n.notificationId)} &middot; ${n.deliveryLatencyMs != null ? n.deliveryLatencyMs + 'ms latency' : escapeHtml(n.failureReason || '')} &middot; ${new Date(n.sentAt || n.createdAt).toLocaleTimeString()}</div>
          </div>
        `).join('')
      : '<p class="empty-state">No events delivered yet. Submit an enrollment to see one appear here within ~200ms (TC-01).</p>';
  } catch (err) {
    feed.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
}

// ---------- Audit Log (IT Administrator) ----------

async function renderAuditLog(root) {
  root.innerHTML = `
    <div class="view-header"><div><h2>Audit Log</h2><p>Every authentication and administrative action, most recent first</p></div></div>
    <div class="panel"><div class="panel-body" id="audit-body"><p class="empty-state">Loading…</p></div></div>
  `;
  const body = document.getElementById('audit-body');
  try {
    const data = await Api.get('/api/v1/audit-logs');
    const list = data.logs || [];
    body.innerHTML = list.length ? `
      <table>
        <thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Resource</th><th>Trace</th></tr></thead>
        <tbody>
          ${list.map(l => `
            <tr>
              <td>${new Date(l.occurred_at).toLocaleString()}</td>
              <td>${escapeHtml(l.actor_id)}</td>
              <td>${escapeHtml(l.action)}</td>
              <td>${escapeHtml(l.resource)}</td>
              <td><code>${escapeHtml(l.trace_id)}</code></td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    ` : '<p class="empty-state">No audit entries yet.</p>';
  } catch (err) {
    body.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
}

// ---------- User accounts (IT Administrator) ----------

async function renderUsers(root) {
  root.innerHTML = `
    <div class="view-header"><div><h2>User Accounts</h2><p>Provision a new account (Identity &amp; Access Service)</p></div></div>
    <div class="panel">
      <div class="panel-body">
        <form id="create-user-form">
          <div class="form-row">
            <label>User ID <input type="text" name="userId" placeholder="USR-010" required /></label>
            <label>Username <input type="text" name="username" required /></label>
            <label>Email <input type="email" name="email" required /></label>
          </div>
          <div class="form-row">
            <label>Password <input type="password" name="password" required /></label>
            <label>Role
              <select name="role">
                <option>Student</option>
                <option>Registrar Staff</option>
                <option>Academic Staff</option>
                <option>Accounting Staff</option>
                <option>IT Administrator</option>
              </select>
            </label>
            <label>Student ID (if Student) <input type="text" name="studentId" placeholder="STU-0003" /></label>
          </div>
          <button type="submit" class="btn btn-primary">Create account</button>
          <p id="create-user-msg" class="form-error hidden"></p>
        </form>
      </div>
    </div>
  `;
  document.getElementById('create-user-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = Object.fromEntries(fd.entries());
    const msg = document.getElementById('create-user-msg');
    try {
      await Api.post('/api/v1/users', payload);
      showToast(`Account ${payload.username} created.`);
      e.target.reset();
      msg.classList.add('hidden');
    } catch (err) {
      msg.textContent = err.message;
      msg.classList.remove('hidden');
    }
  });
}
