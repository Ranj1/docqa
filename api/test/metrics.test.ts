import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { HashingEmbedder } from '../src/ai/embeddings.js';
import { config } from '../src/config/env.js';
import { pool } from '../src/db/pool.js';
import {
  aiRequests,
  aiTokens,
  answerFirstTokenSeconds,
  createMetricsApp,
  embeddingCacheTotal,
  questionsTotal,
  searchSeconds,
} from '../src/lib/metrics.js';
import { api, bearer, createUser, metricValue, resetDatabase } from './helpers.js';

type User = Awaited<ReturnType<typeof createUser>>;

beforeEach(resetDatabase);
afterAll(() => pool.end());

const metricsApp = createMetricsApp();
const scrape = async () => (await request(metricsApp).get('/metrics').expect(200)).text;

/** The line for one series, for example: docqa_x_count{route="/health",status="200"} 3 */
const linesOf = (text: string, name: string) => text.split('\n').filter((line) => line.startsWith(`${name}{`) || line.startsWith(`${name} `));

describe('/metrics', () => {
  it('serves numbers in the Prometheus text format, including the standard process ones', async () => {
    const res = await request(metricsApp).get('/metrics').expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.text).toContain('# TYPE docqa_http_request_duration_seconds histogram');
    expect(res.text).toContain('process_resident_memory_bytes');
    expect(res.text).toContain('nodejs_eventloop_lag_seconds');
  });

  it('is not part of the main app, so it is never public', async () => {
    await api().get('/metrics').expect(404);
  });
});

describe('request numbers', () => {
  it('groups requests by route, with IDs replaced, so one endpoint is one series', async () => {
    const user = await createUser('Ranj');
    const workspaceId = randomUUID();
    await api().get('/health').expect(200);
    // Not a member: 404, but the route matched.
    await api().get(`/api/v1/workspaces/${workspaceId}/documents`).set(bearer(user.token)).expect(404);
    // No such route at all.
    await api().get('/api/v1/no-such-page/12345').expect(404);

    const text = await scrape();
    const counts = linesOf(text, 'docqa_http_request_duration_seconds_count');
    expect(counts.some((l) => l.includes('method="GET"') && l.includes('route="/health"') && l.includes('status="200"'))).toBe(true);
    expect(counts.some((l) => l.includes('route="/api/v1/workspaces/:id/documents"') && l.includes('status="404"'))).toBe(true);
    expect(counts.some((l) => l.includes('route="no_route"') && l.includes('status="404"'))).toBe(true);
    // Never a real ID or a raw URL in a label.
    expect(text).not.toContain(workspaceId);
    expect(text).not.toContain('no-such-page');
  });
});

describe('question numbers', () => {
  const hashing = new HashingEmbedder();

  async function workspaceWithDocument(owner: User, name = 'Team') {
    const ws = await api().post('/api/v1/workspaces').set(bearer(owner.token)).send({ name }).expect(201);
    const workspaceId = ws.body.workspace.id as string;
    const documentId = randomUUID();
    const text = 'Refunds are paid within 5 working days.';
    await pool.query(
      `INSERT INTO documents (id, workspace_id, uploaded_by, file_name, mime_type, size_bytes, storage_key, status)
       VALUES ($1, $2, $3, 'refunds.txt', 'text/plain', 100, $4, 'ready')`,
      [documentId, workspaceId, owner.id, `k/${documentId}`],
    );
    await pool.query(
      `INSERT INTO document_chunks (workspace_id, document_id, chunk_index, content, token_count, embedding, embedding_model)
       VALUES ($1, $2, 0, $3, 10, $4::vector, $5)`,
      [workspaceId, documentId, text, `[${hashing.embed(text).join(',')}]`, hashing.modelName],
    );
    const conversation = await api()
      .post(`/api/v1/workspaces/${workspaceId}/conversations`)
      .set(bearer(owner.token))
      .expect(201);
    return { workspaceId, conversationId: conversation.body.conversation.id as string };
  }

  it('counts the question, its AI calls, tokens and how long the user waited', async () => {
    const owner = await createUser('Ranj');
    const { workspaceId, conversationId } = await workspaceWithDocument(owner);
    const before = {
      answered: await metricValue(questionsTotal, { outcome: 'answered' }),
      answerCalls: await metricValue(aiRequests, { purpose: 'answer', model: 'fake-chat', outcome: 'ok' }),
      questionEmbeds: await metricValue(aiRequests, { purpose: 'question', model: hashing.modelName, outcome: 'ok' }),
      outputTokens: await metricValue(aiTokens, { purpose: 'answer', direction: 'output' }),
      firstTokens: await metricValue(answerFirstTokenSeconds),
      searches: await metricValue(searchSeconds),
    };

    const res = await api()
      .post(`/api/v1/workspaces/${workspaceId}/conversations/${conversationId}/messages`)
      .set(bearer(owner.token))
      .send({ content: 'How long do refunds take?' })
      .expect(200);
    expect(res.text).toContain('event: done');

    expect(await metricValue(questionsTotal, { outcome: 'answered' })).toBe(before.answered + 1);
    expect(await metricValue(aiRequests, { purpose: 'answer', model: 'fake-chat', outcome: 'ok' })).toBe(before.answerCalls + 1);
    expect(await metricValue(aiRequests, { purpose: 'question', model: hashing.modelName, outcome: 'ok' })).toBe(
      before.questionEmbeds + 1,
    );
    expect(await metricValue(aiTokens, { purpose: 'answer', direction: 'output' })).toBeGreaterThan(before.outputTokens);
    expect(await metricValue(answerFirstTokenSeconds)).toBe(before.firstTokens + 1);
    expect(await metricValue(searchSeconds)).toBe(before.searches + 1);
  });

  it('a question asked again in the same workspace skips the embedding call', async () => {
    const owner = await createUser('Ranj');
    const first = await workspaceWithDocument(owner);
    const other = await workspaceWithDocument(owner, 'Other team');
    const embedCalls = () => metricValue(aiRequests, { purpose: 'question', model: hashing.modelName, outcome: 'ok' });
    const askIn = async (workspaceId: string, content: string) => {
      const conversation = await api()
        .post(`/api/v1/workspaces/${workspaceId}/conversations`)
        .set(bearer(owner.token))
        .expect(201);
      const res = await api()
        .post(`/api/v1/workspaces/${workspaceId}/conversations/${conversation.body.conversation.id}/messages`)
        .set(bearer(owner.token))
        .send({ content })
        .expect(200);
      return res.text.split('\n\n')[0]; // the sources event
    };
    const before = { calls: await embedCalls(), hits: await metricValue(embeddingCacheTotal, { result: 'hit' }) };

    const sources = await askIn(first.workspaceId, 'How long do refunds take?');
    expect(await askIn(first.workspaceId, '  How long do  refunds take? ')).toBe(sources); // same search result
    expect(await embedCalls()).toBe(before.calls + 1);
    expect(await metricValue(embeddingCacheTotal, { result: 'hit' })).toBe(before.hits + 1);

    await askIn(other.workspaceId, 'How long do refunds take?'); // another workspace has its own entries
    expect(await embedCalls()).toBe(before.calls + 2);
  });
});

describe('database pool numbers', () => {
  it('reports connections in use, idle and waiting, and the pool size', async () => {
    const text = await scrape();
    for (const state of ['in_use', 'idle', 'waiting']) {
      expect(linesOf(text, 'docqa_db_pool_connections').some((l) => l.includes(`state="${state}"`))).toBe(true);
    }
    expect(linesOf(text, 'docqa_db_pool_max_connections')).toEqual([`docqa_db_pool_max_connections ${config.db.poolMax}`]);
  });
});

describe('outbox numbers', () => {
  it('reports jobs waiting in the outbox and the age of the oldest', async () => {
    let text = await scrape();
    expect(linesOf(text, 'docqa_outbox_pending_jobs')).toEqual(['docqa_outbox_pending_jobs 0']);

    await pool.query(
      `INSERT INTO outbox (topic, payload, created_at) VALUES ('ingest', '{}', now() - interval '90 seconds'),
                                                              ('ingest', '{}', now())`,
    );
    text = await scrape();
    expect(linesOf(text, 'docqa_outbox_pending_jobs')).toEqual(['docqa_outbox_pending_jobs 2']);
    const oldest = Number(linesOf(text, 'docqa_outbox_oldest_pending_seconds')[0]!.split(' ')[1]);
    expect(oldest).toBeGreaterThanOrEqual(90);
    expect(oldest).toBeLessThan(120);
  });
});
