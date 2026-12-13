import http from 'k6/http';
import { check } from 'k6';
import { Rate, Counter } from 'k6/metrics';
import { BASE_URL, loginAll, authHeaders } from './lib.js';

// ADD Section 9.4 TC-02 (surge) + TC-05 step 4: 1,500 requests/second (3x) through the gateway.
// Success: no cascading failure (5xx < 1%) and legitimate sessions are not rate-limited.
const serverErrors = new Rate('server_errors');
const rateLimited = new Counter('rate_limited_429');

export const options = {
  scenarios: {
    surge_load: {
      executor: 'constant-arrival-rate',
      rate: 1500,
      timeUnit: '1s',
      duration: __ENV.DURATION || '20s',
      preAllocatedVUs: 400,
      maxVUs: 1000,
    },
  },
  thresholds: {
    server_errors: ['rate<0.01'],          // no cascading 5xx failures
    checks: ['rate>0.95'],                 // service stays functional during the surge
    rate_limited_429: ['count==0'],        // H5: legitimate sessions are not rejected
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
