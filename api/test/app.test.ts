import { afterAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { api } from './helpers.js';

afterAll(() => pool.end());

describe('health checks', () => {
  it('reports the process is alive', async () => {
    await api().get('/health').expect(200, { status: 'ok' });
  });

  it('reports ready when the database answers', async () => {
    await api().get('/health/ready').expect(200, { status: 'ready', database: 'ok', redis: 'ok' });
  });
});

describe('error responses', () => {
  it('uses one JSON shape for unknown routes', async () => {
    const res = await api().get('/api/v1/nope').expect(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('rejects broken JSON with a 400', async () => {
    const res = await api()
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email": ')
      .expect(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
  });

  it('rejects bodies over 100 KB', async () => {
    const res = await api()
      .post('/api/v1/auth/login')
      .send({ email: 'a@example.com', password: 'x'.repeat(200_000) })
      .expect(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('sends back a request ID for tracing', async () => {
    const res = await api().get('/health');
    expect(res.headers['x-request-id']).toEqual(expect.any(String));
  });

  it("keeps nginx's request ID, but replaces one that could fake a log line", async () => {
    const kept = await api().get('/health').set('X-Request-Id', '4f1c2b9e8d7a6b5c4d3e2f1a0b9c8d7e');
    expect(kept.headers['x-request-id']).toBe('4f1c2b9e8d7a6b5c4d3e2f1a0b9c8d7e');

    const replaced = await api().get('/health').set('X-Request-Id', 'abc" level=error msg="fake');
    expect(replaced.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});
