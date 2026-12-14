import amqp, { type Channel, type ChannelModel } from 'amqplib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config/env.js';
import { pool } from '../src/db/pool.js';
import { pruneOutbox } from '../src/jobs/cleanup.js';
import { closeQueue } from '../src/queue/ingestQueue.js';
import { enqueueIngestJob, relayOutbox } from '../src/queue/outbox.js';
import { ensureBucket } from '../src/storage/s3.js';
import { api, bearer, createUser, resetDatabase } from './helpers.js';

type User = Awaited<ReturnType<typeof createUser>>;

let rabbit: ChannelModel;
let channel: Channel;
const realQueueUrl = config.queue.url;

/** Makes the API's next RabbitMQ connection fail, as if RabbitMQ were down. */
async function rabbitDown() {
  await closeQueue();
  (config.queue as { url: string }).url = 'amqp://docqa:docqa@localhost:1';
}

async function rabbitUp() {
  await closeQueue();
  (config.queue as { url: string }).url = realQueueUrl;
}

beforeAll(async () => {
  await ensureBucket();
  rabbit = await amqp.connect(realQueueUrl);
  channel = await rabbit.createChannel();
  await channel.assertQueue(config.queue.ingestQueue, { durable: true });
});

beforeEach(async () => {
  await resetDatabase();
  await channel.purgeQueue(config.queue.ingestQueue);
});

afterEach(rabbitUp);

afterAll(async () => {
  await channel.close();
  await rabbit.close();
  await closeQueue();
  await pool.end();
});

async function takeJobs() {
  const jobs: Array<{ body: Record<string, unknown>; headers: Record<string, unknown> }> = [];
  for (;;) {
    const msg = await channel.get(config.queue.ingestQueue, { noAck: true });
    if (!msg) return jobs;
    jobs.push({ body: JSON.parse(msg.content.toString()), headers: msg.properties.headers ?? {} });
  }
}

/** Creates a workspace and uploads one file, without calling /complete yet. */
async function uploadedFile(owner: User) {
  const ws = await api().post('/api/v1/workspaces').set(bearer(owner.token)).send({ name: 'Outbox' }).expect(201);
  const wid = ws.body.workspace.id as string;
  const content = 'Vendors are paid every Tuesday and Friday.';
  const res = await api()
    .post(`/api/v1/workspaces/${wid}/documents`)
    .set(bearer(owner.token))
    .send({ fileName: 'vendors.txt', sizeBytes: Buffer.byteLength(content) })
    .expect(201);
  const put = await fetch(res.body.upload.url, { method: 'PUT', headers: res.body.upload.headers, body: content });
  expect(put.ok).toBe(true);
  return { wid, docId: res.body.document.id as string };
}

const complete = (owner: User, wid: string, docId: string) =>
  api().post(`/api/v1/workspaces/${wid}/documents/${docId}/complete`).set(bearer(owner.token));

async function outboxRows() {
  const { rows } = await pool.query<{
    id: string;
    payload: { documentId: string };
    attempts: number;
    last_error: string | null;
    published_at: Date | null;
    wait_seconds: number;
  }>(
    `SELECT id, payload, attempts, last_error, published_at,
            extract(epoch FROM available_at - now())::float AS wait_seconds
     FROM outbox ORDER BY id`,
  );
  return rows;
}

describe('the outbox', () => {
  it('saves the job with the status change and sends it at once', async () => {
    const owner = await createUser('Ranj');
    const { wid, docId } = await uploadedFile(owner);

    const res = await complete(owner, wid, docId).expect(202);
    expect(res.body.document.status).toBe('queued');

    const [row] = await outboxRows();
    expect(row).toMatchObject({ payload: { documentId: docId }, attempts: 1, last_error: null });
    expect(row!.published_at).not.toBeNull();

    const jobs = await takeJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.headers).toMatchObject({ outboxId: row!.id }); // easy to trace back
  });

  it('still accepts the upload while RabbitMQ is down, and sends the job when it is back', async () => {
    const owner = await createUser('Ranj');
    const { wid, docId } = await uploadedFile(owner);
    await rabbitDown();

    // Before the outbox this was a 503 and a document stuck at "queued".
    const res = await complete(owner, wid, docId).expect(202);
    expect(res.body.document.status).toBe('queued');

    const [waiting] = await outboxRows();
    expect(waiting).toMatchObject({ attempts: 1, published_at: null });
    // The real reason, readable, even on a machine where localhost has two
    // addresses (macOS): there Node reports a connect error with an EMPTY message.
    expect(waiting!.last_error).toMatch(/ECONNREFUSED/);
    expect(waiting!.wait_seconds).toBeGreaterThan(0); // backoff: not retried at once

    // A retry before the wait is over does nothing.
    expect(await relayOutbox()).toEqual({ sent: 0, failed: 0 });

    await rabbitUp();
    await pool.query('UPDATE outbox SET available_at = now()'); // skip the wait
    expect(await relayOutbox()).toEqual({ sent: 1, failed: 0 });
    expect((await takeJobs()).map((j) => j.body.documentId)).toEqual([docId]);
    expect((await outboxRows())[0]!.published_at).not.toBeNull();
  });

  it('waits longer after each failed try (1, 2, 4 ... seconds)', async () => {
    const owner = await createUser('Ranj');
    const { wid, docId } = await uploadedFile(owner);
    await rabbitDown();
    await complete(owner, wid, docId).expect(202); // try 1 fails

    const waits = [];
    for (let i = 0; i < 2; i++) {
      await pool.query('UPDATE outbox SET available_at = now()');
      await relayOutbox(); // tries 2 and 3 fail
      waits.push(Math.round((await outboxRows())[0]!.wait_seconds));
    }
    expect(waits).toEqual([2, 4]);
    expect((await outboxRows())[0]!.attempts).toBe(3);
  });

  it('saves both or neither: if the job cannot be saved, the status does not change', async () => {
    const owner = await createUser('Ranj');
    const { wid, docId } = await uploadedFile(owner);

    // Break the outbox table for a moment, so saving the job fails.
    await pool.query('ALTER TABLE outbox RENAME TO outbox_broken');
    try {
      await complete(owner, wid, docId).expect(500);
    } finally {
      await pool.query('ALTER TABLE outbox_broken RENAME TO outbox');
    }

    const { rows } = await pool.query('SELECT status FROM documents WHERE id = $1', [docId]);
    expect(rows[0].status).toBe('uploading'); // rolled back with the failed insert
    // The browser (or the cleanup job) can simply try again.
    await complete(owner, wid, docId).expect(202);
  });

  it('never sends a row twice when two relays run at the same time', async () => {
    for (let i = 0; i < 20; i++) {
      await enqueueIngestJob(pool, {
        version: 1,
        documentId: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`,
        workspaceId: '00000000-0000-0000-0000-000000000000',
        storageKey: `test/${i}`,
      });
    }

    // FOR UPDATE SKIP LOCKED: each relay takes rows the other has not locked.
    const results = await Promise.all([relayOutbox({ limit: 20 }), relayOutbox({ limit: 20 })]);

    expect(results[0]!.sent + results[1]!.sent).toBe(20);
    const ids = (await takeJobs()).map((j) => j.body.documentId);
    expect(ids).toHaveLength(20);
    expect(new Set(ids).size).toBe(20);
  });

  it('removes old sent rows, but never unsent ones', async () => {
    const job = { version: 1 as const, documentId: 'd', workspaceId: 'w', storageKey: 'k' };
    await enqueueIngestJob(pool, job);
    await relayOutbox();
    await rabbitDown();
    await enqueueIngestJob(pool, job);
    await relayOutbox(); // this one stays unsent

    const keepNothing = {
      stuckUploadMs: 0,
      stuckProcessingMs: 0,
      maxProcessingAttempts: 1,
      purgeAfterMs: 0,
      orphanFileMs: 0,
      outboxKeepMs: 0,
      batchSize: 50,
    };
    expect(await pruneOutbox(keepNothing)).toEqual({ removed: 1 });
    const left = await outboxRows();
    expect(left).toHaveLength(1);
    expect(left[0]!.published_at).toBeNull();
  });
});
