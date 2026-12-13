import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { BASE_URL, loginAll, authHeaders } from './lib.js';

// ADD Section 9.4 TC-05: ONE abusive user floods the gateway far beyond the per-user limit while
// a second, well-behaved user keeps working. Expected: the abuser receives HTTP 429, the
// well-behaved user never does.
const abuser429 = new Counter('abuser_429');
const abuser200 = new Counter('abuser_200');
const legit429 = new Counter('legit_429');
const legit200 = new Counter('legit_200');

export const options = {
  scenarios: {
    abuser: {
      executor: 'constant-arrival-rate', rate: 900, timeUnit: '1s', duration: '15s',
      preAllocatedVUs: 200, maxVUs: 600, exec: 'abuse',
    },
    legit: {
      executor: 'constant-arrival-rate', rate: 20, timeUnit: '1s', duration: '15s',
      preAllocatedVUs: 5, maxVUs: 20, exec: 'legit',
    },
  },
  thresholds: {
    abuser_429: ['count>0'],     // the flood IS throttled
    legit_429: ['count==0'],     // the legitimate session is NOT
    legit_200: ['count>100'],    // and keeps getting served
  },
};

export function setup() {
  return { tokens: loginAll() };   // [0]=student1 (abuser), [1]=student2 (legit)
}

export function abuse(data) {
  const res = http.get(`${BASE_URL}/api/v1/sections`, authHeaders(data.tokens[0]));
  if (res.status === 429) abuser429.add(1); else if (res.status === 200) abuser200.add(1);
  check(res, { 'abuser got 200 or 429': (r) => r.status === 200 || r.status === 429 });
}

export function legit(data) {
  const res = http.get(`${BASE_URL}/api/v1/sections`, authHeaders(data.tokens[1]));
  if (res.status === 429) legit429.add(1); else if (res.status === 200) legit200.add(1);
  check(res, { 'legit user got 200': (r) => r.status === 200 });
}
