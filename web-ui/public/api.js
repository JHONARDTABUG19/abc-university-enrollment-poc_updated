// Thin wrapper around fetch() that talks to the Kong gateway (API_BASE),
// attaches the bearer token once logged in, and normalizes errors.
const Api = (() => {
  const BASE = window.APP_CONFIG.API_BASE;

  function token() {
    return localStorage.getItem('abc_token');
  }

  async function request(method, path, body, extraHeaders) {
    const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };
    const t = token();
    if (t) headers['Authorization'] = 'Bearer ' + t;

    let res;
    try {
      res = await fetch(BASE + path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
    } catch (networkErr) {
      throw new ApiError(
        `Could not reach the API Gateway at ${BASE}. Is "docker compose up" still running?`,
        0,
        null
      );
    }

    const contentType = res.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await res.json().catch(() => null) : await res.text();

    if (!res.ok) {
      const message = (data && (data.message || data.error)) || `Request failed (${res.status})`;
      throw new ApiError(message, res.status, data);
    }
    return data;
  }

  class ApiError extends Error {
    constructor(message, status, body) {
      super(message);
      this.status = status;
      this.body = body;
    }
  }

  return {
    BASE,
    ApiError,
    get: (path, headers) => request('GET', path, undefined, headers),
    post: (path, body, headers) => request('POST', path, body, headers),
    patch: (path, body, headers) => request('PATCH', path, body, headers),
    login: (username, password) => request('POST', '/api/v1/auth/login', { username, password })
  };
})();
