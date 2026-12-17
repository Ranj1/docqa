import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/db/pool.js';

export const app = createApp();
export const api = () => request(app);

/** Empties every table between tests, so each test starts clean. */
export async function resetDatabase() {
  // Safety guard: never wipe a database that isn't a test database.
  const { rows } = await pool.query<{ db: string }>('SELECT current_database() AS db');
  if (!rows[0]?.db.endsWith('_test')) {
    throw new Error(`Refusing to clear "${rows[0]?.db}": tests must use a database whose name ends in _test.`);
  }
  await pool.query(
    `TRUNCATE users, workspaces, workspace_members, refresh_tokens, documents, document_chunks, ingestion_jobs,
              conversations, messages, job_runs, outbox CASCADE`,
  );
}

/** Pulls the refresh_token cookie ("refresh_token=abc") out of a response. */
export function refreshCookieFrom(res: request.Response): string | undefined {
  const raw = res.headers['set-cookie'] as unknown;
  const cookies = Array.isArray(raw) ? (raw as string[]) : typeof raw === 'string' ? [raw] : [];
  const cookie = cookies.find((c) => c.startsWith('refresh_token='));
  return cookie?.split(';')[0];
}

let counter = 0;

/** Signs up a new user and returns their token, cookie and details. */
export async function createUser(name = 'User') {
  counter += 1;
  const email = `${name.toLowerCase().replace(/\s+/g, '')}${counter}@example.com`;
  const res = await api()
    .post('/api/v1/auth/signup')
    .send({ email, name, password: 'correct-horse-battery' })
    .expect(201);

  return {
    id: res.body.user.id as string,
    email,
    token: res.body.accessToken as string,
    cookie: refreshCookieFrom(res)!,
  };
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

type ReadableMetric = {
  get(): Promise<{ values: Array<{ value: number; labels: Partial<Record<string, string | number>>; metricName?: string }> }>;
};

/**
 * A number from /metrics: a counter's value, or how many values a histogram
 * has seen (its _count), added up over the series that have these labels.
 */
export async function metricValue(metric: ReadableMetric, labels: Record<string, string> = {}): Promise<number> {
  const { values } = await metric.get();
  return values
    .filter((v) => !v.metricName || v.metricName.endsWith('_count'))
    .filter((v) => Object.entries(labels).every(([key, value]) => v.labels[key] === value))
    .reduce((sum, v) => sum + v.value, 0);
}
