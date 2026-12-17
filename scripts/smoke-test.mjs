// Smoke test: checks that the whole running app works end to end, the way a
// person uses it. It signs up, makes a workspace, uploads a file, waits for
// the worker to process it, asks a question, and checks that the answer
// cites a source. At the end it deletes the workspace it made.
//
// It talks only to the web address (nginx), so one run checks nginx, the API,
// the worker, Postgres, RabbitMQ and the file store working together.
//
//   docker compose --profile app up -d
//   node scripts/smoke-test.mjs                            (http://localhost:8080)
//   BASE_URL=http://localhost:8081 node scripts/smoke-test.mjs
//
// It needs Node 22 or newer and no packages. CI runs it on every push.
// With the Gemini providers in .env it makes a few real Gemini calls; the
// sample file is made up, so that is safe on the free tier.

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE_URL = (process.env.BASE_URL ?? 'http://localhost:8080').replace(/\/$/, '');
const API = `${BASE_URL}/api/v1`;
const FILE = process.env.SMOKE_FILE ?? fileURLToPath(new URL('../api/samples/expense-policy-sample.pdf', import.meta.url));
const QUESTION = process.env.SMOKE_QUESTION ?? 'What is the hotel limit per night in Pune?';
// How long the worker may take to process the file.
const PROCESSING_TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS ?? 120_000);
// No single request may hang for longer than this.
const REQUEST_TIMEOUT_MS = 60_000;

let accessToken = null;
let workspaceId = null;

const step = (text) => console.log(`ok  ${text}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Calls the API with JSON and the login token. Throws on any non-2xx answer. */
async function api(method, path, body) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;

  const res = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} returned HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** Runs check() every second until it returns something, or gives up. */
async function waitFor(what, check, timeoutMs) {
  const giveUpAt = Date.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > giveUpAt) throw new Error(`Gave up waiting for ${what} after ${timeoutMs / 1000} s`);
    await sleep(1000);
  }
}

/** Splits a Server-Sent Events stream into { event, data } objects. */
function parseEvents(stream) {
  return stream
    .split('\n\n')
    .filter((block) => block.trim())
    .map((block) => {
      const event = /^event: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1];
      return { event, data: data ? JSON.parse(data) : null };
    });
}

async function run() {
  // 1. nginx serves the React app. It may still be starting, so retry for a while.
  await waitFor(
    'the web app',
    async () => {
      const res = await fetch(`${BASE_URL}/`).catch(() => null);
      return res?.ok && (await res.text()).includes('<div id="root">');
    },
    30_000,
  );
  step(`The web app loads at ${BASE_URL}`);

  // 2. nginx passes /api to the API, with its request ID. Without a login,
  //    /auth/me must say 401.
  const me = await fetch(`${API}/auth/me`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (me.status !== 401) throw new Error(`Expected HTTP 401 from /auth/me without a login, got ${me.status}`);
  if (!/^[0-9a-f]{32}$/.test(me.headers.get('x-request-id') ?? '')) {
    throw new Error(`Expected nginx's request ID in the X-Request-Id header, got "${me.headers.get('x-request-id')}"`);
  }
  step('nginx passes /api to the API, with a request ID');

  // The numbers for Prometheus must stay private. nginx passes on only /api,
  // so here /metrics must be just the web app's page, not the numbers.
  const metrics = await fetch(`${BASE_URL}/metrics`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if ((await metrics.text()).includes('# TYPE')) {
    throw new Error('/metrics is public through nginx. It must be reachable only inside Docker.');
  }
  step('/metrics is not public');

  // 3. Sign up as a new person, so the test never depends on old data.
  const email = `smoke-${Date.now()}@example.com`;
  const session = await api('POST', '/auth/signup', { email, name: 'Smoke Test', password: crypto.randomUUID() });
  accessToken = session.accessToken;
  step(`Signed up as ${email}`);

  const { workspace } = await api('POST', '/workspaces', { name: `Smoke test ${new Date().toISOString()}` });
  workspaceId = workspace.id;
  step('Made a workspace');

  // 4. Upload the way the browser does: get a signed link, send the file
  //    straight to the file store, then tell the API it's done.
  const file = await readFile(FILE);
  const fileName = basename(FILE);
  const started = await api('POST', `/workspaces/${workspaceId}/documents`, { fileName, sizeBytes: file.length });
  const put = await fetch(started.upload.url, {
    method: 'PUT',
    headers: started.upload.headers,
    body: file,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!put.ok) throw new Error(`The file store refused the upload: HTTP ${put.status} ${await put.text()}`);
  const documentPath = `/workspaces/${workspaceId}/documents/${started.document.id}`;
  await api('POST', `${documentPath}/complete`);
  step(`Uploaded ${fileName} (${file.length} bytes) straight to the file store`);

  // 5. The API queues the file; the worker reads, splits and embeds it.
  const ready = await waitFor(
    'the worker to process the file',
    async () => {
      const { document } = await api('GET', documentPath);
      if (document.status === 'failed') throw new Error(`The worker couldn't process the file: ${document.errorMessage}`);
      return document.status === 'ready' ? document : null;
    },
    PROCESSING_TIMEOUT_MS,
  );
  step(`The worker processed it: ${ready.pageCount} page(s), ${ready.chunkCount} chunk(s)`);

  // 6. Ask. The answer streams back as events: sources, token..., done.
  const { conversation } = await api('POST', `/workspaces/${workspaceId}/conversations`);
  const res = await fetch(`${API}/workspaces/${workspaceId}/conversations/${conversation.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ content: QUESTION }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Asking returned HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);

  const events = parseEvents(await res.text());
  const failed = events.find((e) => e.event === 'error');
  if (failed) throw new Error(`The answer failed: ${failed.data?.message}`);
  const sources = events.find((e) => e.event === 'sources')?.data ?? [];
  const message = events.find((e) => e.event === 'done')?.data?.message;
  if (!message) throw new Error('The answer stream ended without a "done" event');
  if (sources.length === 0 || message.citations.length === 0) {
    throw new Error(`The answer cites no source. It said: "${message.content}"`);
  }
  const tokens = events.filter((e) => e.event === 'token').length;
  step(`Asked "${QUESTION}": ${tokens} streamed piece(s), ${sources.length} source(s) found, ${message.citations.length} cited`);
  console.log(`    Answer: ${message.content}`);
}

/** Deletes the workspace the test made (its files and chunks go with it). */
async function cleanUp() {
  if (!workspaceId) return;
  try {
    await api('DELETE', `/workspaces/${workspaceId}`);
    step('Deleted the test workspace');
  } catch (err) {
    console.warn(`(Couldn't delete the test workspace: ${err.message})`);
  }
}

let failure = null;
try {
  await run();
} catch (err) {
  failure = err;
}
await cleanUp();

if (failure) {
  console.error(`\nSmoke test FAILED: ${failure.message}`);
  process.exitCode = 1;
} else {
  console.log('\nSmoke test passed.');
}
