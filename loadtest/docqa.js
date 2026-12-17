// DocQA load test (k6): many pretend users at the same time, through nginx
// like real ones. Three kinds of users run side by side:
//
//   browse  opens pages: who am I, workspaces, documents, conversations
//   ask     asks a question and reads the streamed answer
//   upload  uploads a small text file and waits until it is ready
//
// Run it with loadtest/run.sh (see docs/load-testing.md). It needs load test
// mode: fake AI that takes about as long as a real model, and high rate
// limits. Never run it against real Gemini: the free tier would run out
// within a minute.
//
// Settings (environment variables):
//   LOAD       question users at the peak (default 10). Browse users are
//              2 x LOAD, upload users LOAD / 5 (at least 1).
//   HOLD       how long to stay at the peak (default 2m)
//   SCENARIOS  which kinds of users (default browse,ask,upload)
//   BASE_URL   where the app is (default http://web:8080, nginx in Docker)

import { check, sleep } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import { Trend } from 'k6/metrics';

const BASE_URL = (__ENV.BASE_URL || 'http://web:8080').replace(/\/$/, '');
const API = `${BASE_URL}/api/v1`;
const LOAD = Number(__ENV.LOAD || 10);
const HOLD = __ENV.HOLD || '2m';
const SCENARIOS = (__ENV.SCENARIOS || 'browse,ask,upload').split(',').map((s) => s.trim());

// Made-up sample documents (api/samples), uploaded once before the test.
const SAMPLES = ['expense-policy-sample.pdf', 'leave-policy.md', 'customer-support-sla.md'].map((name) => ({
  name,
  data: open(`/samples/${name}`, 'b'),
}));

// Questions the sample documents answer.
const QUESTIONS = [
  'What is the hotel limit per night in Pune?',
  'How many days do I have to submit an expense claim?',
  'How many days of annual leave do employees get each year?',
  'How many days of sick leave are there?',
  'What is the response time for a P1 ticket on the Premium plan?',
  'How many days of casual leave can I take at a time?',
];

// Our own measures, on top of k6's standard ones (http_req_duration ...).
// true = they are times, so the summary shows them in ms and s.
const askDuration = new Trend('ask_duration', true); // question sent -> whole answer received
const uploadToReady = new Trend('upload_to_ready', true); // upload finished -> document ready

// Each kind of user: 30 s to reach the peak, HOLD at the peak, 15 s to stop.
const stages = (users) => [
  { duration: '30s', target: users },
  { duration: HOLD, target: users },
  { duration: '15s', target: 0 },
];

const ALL_SCENARIOS = {
  browse: { executor: 'ramping-vus', exec: 'browse', startVUs: 0, stages: stages(LOAD * 2), gracefulRampDown: '10s' },
  ask: { executor: 'ramping-vus', exec: 'ask', startVUs: 0, stages: stages(LOAD), gracefulRampDown: '30s' },
  upload: {
    executor: 'ramping-vus',
    exec: 'upload',
    startVUs: 0,
    stages: stages(Math.max(1, Math.round(LOAD / 5))),
    gracefulRampDown: '60s',
  },
};

// Pass or fail. k6 exits with an error when one is broken, and its summary
// shows each one with the measured value.
const ALL_THRESHOLDS = {
  browse: { 'http_req_duration{scenario:browse}': ['p(95)<500'] }, // 95% of page loads under 0.5 s
  ask: { ask_duration: ['p(95)<8000'] }, // 95% of whole answers under 8 s
  upload: { upload_to_ready: ['p(95)<30000'] }, // 95% of documents ready within 30 s
};

for (const name of SCENARIOS) {
  if (!ALL_SCENARIOS[name]) throw new Error(`Unknown scenario "${name}". Use: ${Object.keys(ALL_SCENARIOS).join(', ')}`);
}

export const options = {
  scenarios: Object.fromEntries(SCENARIOS.map((name) => [name, ALL_SCENARIOS[name]])),
  thresholds: Object.assign(
    {
      http_req_failed: ['rate<0.01'], // under 1% of requests fail
      checks: ['rate>0.99'], // over 99% of checks pass
    },
    ...SCENARIOS.map((name) => ALL_THRESHOLDS[name]),
  ),
  summaryTrendStats: ['avg', 'med', 'p(95)', 'max'],
  setupTimeout: '3m',
};

// ---- Helpers ----

/** Request options with the login token. `name` groups URLs with different IDs in the summary. */
function withToken(token, name, extra = {}) {
  return Object.assign(
    { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, tags: { name } },
    extra,
  );
}

/** Starts an upload, sends the file to S3, and tells the API it is there. Returns the document ID. */
function uploadFile(token, workspaceId, fileName, body) {
  const sizeBytes = typeof body === 'string' ? body.length : body.byteLength;
  const created = http.post(
    `${API}/workspaces/${workspaceId}/documents`,
    JSON.stringify({ fileName, sizeBytes }),
    withToken(token, 'POST /workspaces/:id/documents'),
  );
  if (!check(created, { 'upload started (201)': (r) => r.status === 201 })) return null;
  const { document, upload } = created.json();

  // Straight to the file store with the pre-signed link, as the browser does.
  const stored = http.request(upload.method, upload.url, body, { headers: upload.headers, tags: { name: 'PUT file to S3' } });
  if (!check(stored, { 'file stored in S3 (200)': (r) => r.status === 200 })) return null;

  const completed = http.post(
    `${API}/workspaces/${workspaceId}/documents/${document.id}/complete`,
    null,
    withToken(token, 'POST /workspaces/:id/documents/:id/complete'),
  );
  if (!check(completed, { 'upload completed (202)': (r) => r.status === 202 })) return null;
  return document.id;
}

/** Asks for the document's status every second until it is ready or failed. */
function waitUntilProcessed(token, workspaceId, documentId, maxSeconds) {
  for (let i = 0; i < maxSeconds; i++) {
    const res = http.get(
      `${API}/workspaces/${workspaceId}/documents/${documentId}`,
      withToken(token, 'GET /workspaces/:id/documents/:id'),
    );
    const status = res.status === 200 ? res.json('document.status') : 'error';
    if (status === 'ready' || status === 'failed') return status;
    sleep(1);
  }
  return 'timeout';
}

// ---- Before the test: one user, one workspace, three sample documents ----

export function setup() {
  // Wait up to 60 s for the app.
  for (let i = 0; i < 30 && http.get(`${BASE_URL}/`, { tags: { name: 'GET / (waiting for the app)' } }).status !== 200; i++) {
    sleep(2);
  }

  const password = `Lt-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  const signup = http.post(
    `${API}/auth/signup`,
    JSON.stringify({ email: `loadtest-${Date.now()}@example.com`, name: 'Load Test', password }),
    { headers: { 'Content-Type': 'application/json' }, tags: { name: 'POST /auth/signup' } },
  );
  if (signup.status !== 201) {
    throw new Error(`Sign-up failed (HTTP ${signup.status}): ${signup.body}. Is the app in load test mode?`);
  }
  const token = signup.json('accessToken');

  const workspace = http.post(
    `${API}/workspaces`,
    JSON.stringify({ name: `Load test ${new Date().toISOString()}` }),
    withToken(token, 'POST /workspaces'),
  );
  if (workspace.status !== 201) throw new Error(`Creating the workspace failed (HTTP ${workspace.status}): ${workspace.body}`);
  const workspaceId = workspace.json('workspace.id');

  for (const sample of SAMPLES) {
    const documentId = uploadFile(token, workspaceId, sample.name, sample.data);
    const status = documentId && waitUntilProcessed(token, workspaceId, documentId, 90);
    if (status !== 'ready') throw new Error(`Sample ${sample.name} was not processed (${status}). Is the worker running?`);
  }
  console.log(`Ready: workspace ${workspaceId} with ${SAMPLES.length} documents. Starting the users.`);
  return { token, workspaceId };
}

// ---- The three kinds of users ----

export function browse({ token, workspaceId }) {
  const ok = (r) => r.status === 200;
  check(http.get(`${API}/auth/me`, withToken(token, 'GET /auth/me')), { 'me (200)': ok });
  check(http.get(`${API}/workspaces`, withToken(token, 'GET /workspaces')), { 'workspaces (200)': ok });
  check(http.get(`${API}/workspaces/${workspaceId}/documents`, withToken(token, 'GET /workspaces/:id/documents')), {
    'documents (200)': ok,
  });
  check(
    http.get(`${API}/workspaces/${workspaceId}/conversations`, withToken(token, 'GET /workspaces/:id/conversations')),
    { 'conversations (200)': ok },
  );
  sleep(1 + Math.random()); // a person looks at the page
}

export function ask({ token, workspaceId }) {
  const conversation = http.post(
    `${API}/workspaces/${workspaceId}/conversations`,
    null,
    withToken(token, 'POST /workspaces/:id/conversations'),
  );
  if (!check(conversation, { 'conversation started (201)': (r) => r.status === 201 })) {
    sleep(1);
    return;
  }
  const conversationId = conversation.json('conversation.id');
  const question = QUESTIONS[Math.floor(Math.random() * QUESTIONS.length)];

  // The answer streams back (server-sent events). k6 waits for the whole stream.
  const started = Date.now();
  const answer = http.post(
    `${API}/workspaces/${workspaceId}/conversations/${conversationId}/messages`,
    JSON.stringify({ content: question }),
    withToken(token, 'POST /workspaces/:id/conversations/:id/messages', { timeout: '60s' }),
  );
  askDuration.add(Date.now() - started);
  check(answer, {
    'answer finished': (r) => r.status === 200 && r.body.includes('event: done') && !r.body.includes('event: error'),
  });
  sleep(3); // a person reads the answer
}

const NOTE = 'The office opens at 9 am and closes at 6 pm. Visitors sign in at the reception desk. '.repeat(30);

export function upload({ token, workspaceId }) {
  const id = `${exec.vu.idInTest}-${exec.scenario.iterationInTest}`;
  const documentId = uploadFile(token, workspaceId, `load-test-note-${id}.txt`, `Load test note ${id}.\n${NOTE}`);
  if (!documentId) {
    sleep(5);
    return;
  }
  const started = Date.now();
  const status = waitUntilProcessed(token, workspaceId, documentId, 60);
  if (status === 'ready') uploadToReady.add(Date.now() - started);
  check(status, { 'document ready': (s) => s === 'ready' });
  sleep(10); // people upload now and then, not all the time
}

// ---- After the test: delete the workspace (the cleanup jobs remove its files) ----

export function teardown({ token, workspaceId }) {
  const res = http.del(`${API}/workspaces/${workspaceId}`, null, withToken(token, 'DELETE /workspaces/:id'));
  if (res.status !== 204) console.warn(`Could not delete the load test workspace ${workspaceId} (HTTP ${res.status})`);
}
