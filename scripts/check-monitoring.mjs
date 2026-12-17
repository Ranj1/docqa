// Checks that monitoring works end to end: Prometheus reads every /metrics
// page, the alert rules load, every dashboard query is valid, and Grafana
// shows the DocQA dashboard with data from Prometheus.
//
//   docker compose --profile app --profile monitoring up -d
//   node scripts/check-monitoring.mjs
//
// Best run after the smoke test, so there is traffic to see. It needs Node 22
// or newer and no packages. CI runs it on every push.

import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const PROMETHEUS = (process.env.PROMETHEUS_URL ?? 'http://localhost:9090').replace(/\/$/, '');
const GRAFANA = (process.env.GRAFANA_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const DASHBOARDS = fileURLToPath(new URL('../monitoring/grafana/dashboards/', import.meta.url));
// Prometheus reads every 15 s, so a few rounds may be needed after a start.
const WAIT_MS = Number(process.env.MONITORING_TIMEOUT_MS ?? 120_000);
const EXPECTED_JOBS = ['api', 'worker', 'rabbitmq', 'prometheus'];

const step = (text) => console.log(`ok  ${text}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${url} returned HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/** Runs check() every 2 seconds until it returns true, or gives up with the last reason. */
async function waitFor(what, check) {
  const giveUpAt = Date.now() + WAIT_MS;
  let reason = '';
  for (;;) {
    try {
      const result = await check();
      if (result === true) return;
      reason = result;
    } catch (err) {
      reason = err.message;
    }
    if (Date.now() > giveUpAt) throw new Error(`Gave up waiting for ${what} after ${WAIT_MS / 1000} s. Last problem: ${reason}`);
    await sleep(2000);
  }
}

/** Asks Prometheus a PromQL question. A bad query comes back as { status: 'error', error }. */
async function query(promql) {
  const res = await fetch(`${PROMETHEUS}/api/v1/query?query=${encodeURIComponent(promql)}`, {
    signal: AbortSignal.timeout(15_000),
  });
  return res.json();
}

async function run() {
  // 1. Prometheus is up and reads every target.
  await waitFor('Prometheus', async () => (await fetch(`${PROMETHEUS}/-/ready`)).ok || 'not ready yet');
  await waitFor('every target to be read', async () => {
    const { data } = await getJson(`${PROMETHEUS}/api/v1/targets?state=active`);
    const targets = data.activeTargets;
    const missing = EXPECTED_JOBS.filter((job) => !targets.some((t) => t.labels.job === job));
    if (missing.length) return `no target yet for: ${missing.join(', ')}`;
    const down = targets.filter((t) => t.health !== 'up');
    if (down.length) return down.map((t) => `${t.labels.job} ${t.scrapeUrl}: ${t.health} ${t.lastError}`).join('; ');
    return true;
  });
  step(`Prometheus reads ${EXPECTED_JOBS.join(', ')}`);

  // 2. The alert rules load and run without errors.
  await waitFor('the alert rules', async () => {
    const { data } = await getJson(`${PROMETHEUS}/api/v1/rules`);
    const rules = data.groups.flatMap((g) => g.rules);
    if (!rules.length) return 'no rules loaded';
    const notOk = rules.filter((r) => r.health !== 'ok');
    if (notOk.length) return notOk.map((r) => `${r.name}: ${r.health} ${r.lastError ?? ''}`).join('; ');
    return true;
  });
  const { data: ruleData } = await getJson(`${PROMETHEUS}/api/v1/rules`);
  const firing = ruleData.groups.flatMap((g) => g.rules).filter((r) => r.state === 'firing');
  step(`Alert rules load and run (${firing.length ? `firing now: ${firing.map((r) => r.name).join(', ')}` : 'none firing'})`);

  // 3. The app's own numbers arrive (not just "the page answered").
  for (const [what, promql] of [
    ['API requests', 'sum(docqa_http_request_duration_seconds_count)'],
    ['the worker', 'sum(docqa_worker_jobs_in_progress) >= 0'],
    ['RabbitMQ queues', 'count(rabbitmq_detailed_queue_messages)'],
  ]) {
    const { data } = await query(promql);
    if (!data.result.length) throw new Error(`No numbers yet for ${what} (${promql})`);
  }
  step('The API, worker and RabbitMQ numbers are in Prometheus');

  // 4. Every dashboard query is valid PromQL (a typo would show an error panel).
  const files = (await readdir(DASHBOARDS)).filter((f) => f.endsWith('.json'));
  let count = 0;
  for (const file of files) {
    const dashboard = JSON.parse(await readFile(`${DASHBOARDS}${file}`, 'utf8'));
    for (const panel of dashboard.panels) {
      for (const target of panel.targets ?? []) {
        const result = await query(target.expr);
        if (result.status !== 'success') throw new Error(`Panel "${panel.title}" query failed: ${result.error}\n  ${target.expr}`);
        count++;
      }
    }
  }
  step(`All ${count} dashboard queries run in Prometheus`);

  // 5. Grafana is up, shows the dashboard without a login, and reaches Prometheus.
  await waitFor('Grafana', async () => (await getJson(`${GRAFANA}/api/health`)).database === 'ok' || 'database not ready');
  await waitFor('the DocQA dashboard in Grafana', async () => {
    const found = await getJson(`${GRAFANA}/api/search?query=DocQA`);
    return found.some((d) => d.uid === 'docqa-overview') || 'not loaded yet';
  });
  const answer = await getJson(`${GRAFANA}/api/ds/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'now-5m',
      to: 'now',
      queries: [{ refId: 'A', datasource: { type: 'prometheus', uid: 'prometheus' }, expr: 'up', instant: true }],
    }),
  });
  const frames = answer.results?.A?.frames ?? [];
  if (answer.results?.A?.error || frames.length === 0) {
    throw new Error(`Grafana could not get data from Prometheus: ${answer.results?.A?.error ?? 'no data'}`);
  }
  step(`Grafana shows the DocQA dashboard and gets data from Prometheus (${frames.length} series of "up")`);
}

run().then(
  () => console.log('\nMonitoring check passed.'),
  (err) => {
    console.error(`\nMonitoring check FAILED: ${err.message}`);
    process.exitCode = 1;
  },
);
