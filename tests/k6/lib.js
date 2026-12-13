// Shared helpers for the TC-02 / TC-05 k6 scenarios.
//
// Every request goes through the Kong gateway WITH a bearer token. (The previous version called a
// protected endpoint anonymously, so it measured fast 401 rejections instead of real backend work.)
// Tokens for all six seeded accounts are obtained once in setup(), and requests are spread across
// them so that load is realistic and the per-user rate limit (gateway/kong.yml) is exercised fairly.
import http from 'k6/http';

export const BASE_URL = __ENV.BASE_URL || 'http://localhost:8000';
export const USERS = ['student1', 'student2', 'registrar1', 'academic1', 'accounting1', 'admin1'];

export function loginAll() {
  const tokens = [];
  for (const username of USERS) {
    const res = http.post(
      `${BASE_URL}/api/v1/auth/login`,
      JSON.stringify({ username, password: 'password123' }),
      { headers: { 'Content-Type': 'application/json' } }
    );
    if (res.status !== 200) {
      throw new Error(`setup: login failed for ${username} (HTTP ${res.status}). Is the stack healthy?`);
    }
    tokens.push(res.json('accessToken'));
  }
  return tokens;
}

export function authHeaders(token) {
  return { headers: { Authorization: `Bearer ${token}` } };
}
