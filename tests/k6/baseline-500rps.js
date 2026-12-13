import http from 'k6/http';
import { check } from 'k6';
import { Rate, Counter } from 'k6/metrics';
import { BASE_URL, loginAll, authHeaders } from './lib.js';

// ADD Section 9.4 TC-02 (baseline): 500 requests/second through the gateway, authenticated,
// success criterion p95 < 300 ms. Requests are spread across the six seeded accounts.
const serverErrors = new Rate('server_errors');
const rateLimited = new Counter('rate_limited_429');

export const options = {
  scenarios: {
    peak_load: {
      executor: 'constant-arrival-rate',
      rate: 500,
      timeUnit: '1s',
      duration: __ENV.DURATION || '30s',
      preAllocatedVUs: 150,
      maxVUs: 400,
    },
  },
  // 200/429 are not "failed" for http_req_failed purposes only if expected; here only 200 is expected.
  thresholds: {
    http_req_duration: ['p(95)<300'],      // H2 success criterion
    checks: ['rate>0.99'],                 // >99% of requests return HTTP 200
    server_errors: ['rate<0.01'],          // <1% 5xx
    rate_limited_429: ['count==0'],        // legitimate sessions must not be throttled at baseline
  },
};

export function setup() {
  return { tokens: loginAll() };
}

export default function (data) {
  const token = data.tokens[__ITER % data.tokens.length];
  const res = http.get(`${BASE_URL}/api/v1/sections`, authHeaders(token));
  serverErrors.add(res.status >= 500);
  if (res.status === 429) rateLimited.add(1);
  check(res, { 'status is 200': (r) => r.status === 200 });
}
