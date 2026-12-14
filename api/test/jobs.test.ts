import { PutObjectCommand } from '@aws-sdk/client-s3';
import amqp, { type Channel, type ChannelModel } from 'amqplib';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config/env.js';
import { pool } from '../src/db/pool.js';
import {
  finishStuckUploads,
  purgeDeletedDocuments,
  purgeDeletedWorkspaces,
  removeOrphanFiles,
  retryStuckProcessing,
  settingsFromConfig,
  type CleanupSettings,
} from '../src/jobs/cleanup.js';
import { runCleanupRound } from '../src/jobs/runner.js';
import { closeQueue } from '../src/queue/ingestQueue.js';
import { relayOutbox } from '../src/queue/outbox.js';
import { ensureBucket, getObjectSize, s3 } from '../src/storage/s3.js';
import { api, bearer, createUser, resetDatabase } from './helpers.js';

type User = Awaited<ReturnType<typeof createUser>>;

let rabbit: ChannelModel;
let channel: Channel;

beforeAll(async () => {
  await ensureBucket();
  rabbit = await amqp.connect(config.queue.url);
  channel = await rabbit.createChannel();
  await channel.assertQueue(config.queue.ingestQueue, { durable: true });
});

beforeEach(async () => {
  await resetDatabase();
  await channel.purgeQueue(config.queue.ingestQueue);
});

afterAll(async () => {
  await channel.close();
  await rabbit.close();
  await closeQueue();
  await pool.end();
});

/** Settings where every row counts as "old enough", so tests don't wait. */
const NOW: CleanupSettings = {
  stuckUploadMs: 0,
  stuckProcessingMs: 0,
  maxProcessingAttempts: 3,
  purgeAfterMs: 0,
  orphanFileMs: 0,
  outboxKeepMs: 0,
  batchSize: 50,
};

async function takeJobs() {
  const jobs: Array<Record<string, unknown>> = [];
  for (;;) {
    const msg = await channel.get(config.queue.ingestQueue, { noAck: true });
    if (!msg) return jobs;
    jobs.push(JSON.parse(msg.content.toString()));
  }
}

async function workspaceWith(owner: User, name = 'Account team') {
  const res = await api().post('/api/v1/workspaces').set(bearer(owner.token)).send({ name }).expect(201);
  return res.body.workspace.id as string;
}

async function addMember(wid: string, owner: User, user: User, role: string) {
  await api().post(`/api/v1/workspaces/${wid}/members`).set(bearer(owner.token)).send({ email: user.email, role }).expect(201);
}

/** Step 1 of an upload only: the row exists, status "uploading". Optionally PUT the file too. */
async function startUpload(wid: string, user: User, { putFile }: { putFile: boolean }) {
  const content = 'Refunds take 5 to 7 working days.';
  const res = await api()
    .post(`/api/v1/workspaces/${wid}/documents`)
    .set(bearer(user.token))
    .send({ fileName: 'policy.txt', sizeBytes: Buffer.byteLength(content) })
    .expect(201);
  if (putFile) {
    const put = await fetch(res.body.upload.url, { method: 'PUT', headers: res.body.upload.headers, body: content });
    expect(put.ok).toBe(true);
  }
  return res.body.document.id as string;
}

async function documentRow(id: string) {
  const { rows } = await pool.query<{ status: string; error_message: string | null; storage_key: string }>(
    'SELECT status, error_message, storage_key FROM documents WHERE id = $1',
    [id],
  );
  return rows[0];
}

async function count(table: string, where = 'TRUE', params: unknown[] = []) {
  const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, params);
  return rows[0]!.n;
}

describe('deleting a workspace', () => {
  it('hides the workspace from every member at once', async () => {
    const owner = await createUser('Ranj');
    const archana = await createUser('Archana');
    const wid = await workspaceWith(owner);
    await addMember(wid, owner, archana, 'member');
    const docId = await startUpload(wid, owner, { putFile: true });

    await api().delete(`/api/v1/workspaces/${wid}`).set(bearer(owner.token)).expect(204);

    for (const user of [owner, archana]) {
      await api().get(`/api/v1/workspaces/${wid}`).set(bearer(user.token)).expect(404);
      await api().get(`/api/v1/workspaces/${wid}/documents`).set(bearer(user.token)).expect(404);
      const list = await api().get('/api/v1/workspaces').set(bearer(user.token)).expect(200);
      expect(list.body.workspaces).toEqual([]);
    }
    // Its documents are marked too, so the worker skips them.
    expect(await documentRow(docId)).toMatchObject({ status: 'deleting' });
  });

  it('is allowed for the owner only', async () => {
    const owner = await createUser('Ranj');
    const admin = await createUser('Admin');
    const outsider = await createUser('Outsider');
    const wid = await workspaceWith(owner);
    await addMember(wid, owner, admin, 'admin');

    const refused = await api().delete(`/api/v1/workspaces/${wid}`).set(bearer(admin.token)).expect(403);
    expect(refused.body.error.message).toBe('This needs the owner role or higher.');
    await api().delete(`/api/v1/workspaces/${wid}`).set(bearer(outsider.token)).expect(404);
    await api().get(`/api/v1/workspaces/${wid}`).set(bearer(owner.token)).expect(200);
  });

  it('frees the name, so a new workspace can use it', async () => {
    const owner = await createUser('Ranj');
    const wid = await workspaceWith(owner, 'Account team');
    await api().delete(`/api/v1/workspaces/${wid}`).set(bearer(owner.token)).expect(204);
    await workspaceWith(owner, 'Account team');
  });
});

describe('job: finish stuck uploads', () => {
  it('queues an upload whose file arrived but whose /complete never came', async () => {
    const owner = await createUser('Ranj');
    const wid = await workspaceWith(owner);
    const docId = await startUpload(wid, owner, { putFile: true });

    expect(await finishStuckUploads(NOW)).toEqual({ queued: 1, failed: 0, retryLater: 0 });
    expect(await documentRow(docId)).toMatchObject({ status: 'queued' });
    expect(await takeJobs()).toEqual([expect.objectContaining({ documentId: docId, workspaceId: wid })]);
  });

  it('marks an upload failed when the file never arrived', async () => {
    const owner = await createUser('Ranj');
    const wid = await workspaceWith(owner);
    const docId = await startUpload(wid, owner, { putFile: false });

    expect(await finishStuckUploads(NOW)).toEqual({ queued: 0, failed: 1, retryLater: 0 });
    expect(await documentRow(docId)).toMatchObject({
      status: 'failed',
      error_message: "The upload didn't finish. Please upload the file again.",
    });
  });

  it('leaves recent uploads alone (the upload link may still be in use)', async () => {
    const owner = await createUser('Ranj');
    const wid = await workspaceWith(owner);
    const docId = await startUpload(wid, owner, { putFile: false });

    expect(await finishStuckUploads(settingsFromConfig())).toEqual({ queued: 0, failed: 0, retryLater: 0 });
    expect(await documentRow(docId)).toMatchObject({ status: 'uploading' });
  });
});

describe('job: retry stuck processing', () => {
  async function stuckDocument(attempts: number) {
    const owner = await createUser('Ranj');
    const wid = await workspaceWith(owner);
    const docId = await startUpload(wid, owner, { putFile: true });
    await pool.query(`UPDATE documents SET status = 'processing' WHERE id = $1`, [docId]);
    for (let i = 1; i <= attempts; i++) {
      await pool.query(`INSERT INTO ingestion_jobs (document_id, attempt, status) VALUES ($1, $2, 'failed')`, [docId, i]);
    }
    return docId;
  }

  it('sends the job again (through the outbox)', async () => {
    const docId = await stuckDocument(1);

    expect(await retryStuckProcessing(NOW)).toEqual({ requeued: 1, failed: 0 });
    await relayOutbox();
    expect(await takeJobs()).toEqual([expect.objectContaining({ documentId: docId })]);
    expect(await documentRow(docId)).toMatchObject({ status: 'processing' });
  });

  it('gives up after too many attempts', async () => {
    const docId = await stuckDocument(3);
    expect(await retryStuckProcessing(NOW)).toEqual({ requeued: 0, failed: 1 });
    expect(await takeJobs()).toEqual([]);
    expect(await documentRow(docId)).toMatchObject({
      status: 'failed',
      error_message: 'Processing kept stopping before it finished. Please upload the file again.',
    });
  });

  it('waits a full period before trying the same document again', async () => {
    await stuckDocument(1);
    const settings = { ...NOW, stuckProcessingMs: 60_000 };
    await retryStuckProcessing(NOW); // touches updated_at
    expect(await retryStuckProcessing(settings)).toEqual({ requeued: 0, failed: 0 });
  });
});

describe('job: purge deleted documents and workspaces', () => {
  it('removes the file first, then the row and its chunks', async () => {
    const owner = await createUser('Ranj');
    const wid = await workspaceWith(owner);
    const docId = await startUpload(wid, owner, { putFile: true });
    const { storage_key: key } = (await documentRow(docId))!;
    await pool.query(
      `INSERT INTO document_chunks (workspace_id, document_id, chunk_index, content, token_count, embedding, embedding_model)
       VALUES ($1, $2, 0, 'text', 1, array_fill(0.1, ARRAY[768])::vector, 'fake-hashing-v1')`,
      [wid, docId],
    );
    // As if the inline delete hid the document but couldn't remove the file.
    await pool.query(`UPDATE documents SET status = 'deleting', deleted_at = now() WHERE id = $1`, [docId]);

    expect(await purgeDeletedDocuments(NOW)).toEqual({ purged: 1, retryLater: 0 });
    expect(await getObjectSize(key)).toBeNull();
    expect(await documentRow(docId)).toBeUndefined();
    expect(await count('document_chunks', 'document_id = $1', [docId])).toBe(0);
  });

  it('waits before purging, so a just-deleted document is safe for a moment', async () => {
    const owner = await createUser('Ranj');
    const wid = await workspaceWith(owner);
    const docId = await startUpload(wid, owner, { putFile: true });
    await pool.query(`UPDATE documents SET status = 'deleting', deleted_at = now() WHERE id = $1`, [docId]);

    expect(await purgeDeletedDocuments({ ...NOW, purgeAfterMs: 60_000 })).toEqual({ purged: 0, retryLater: 0 });
  });

  it('removes a deleted workspace only after all its documents are gone', async () => {
    const owner = await createUser('Ranj');
    const wid = await workspaceWith(owner);
    await startUpload(wid, owner, { putFile: true });
    await api().delete(`/api/v1/workspaces/${wid}`).set(bearer(owner.token)).expect(204);

    expect(await purgeDeletedWorkspaces(NOW)).toEqual({ purged: 0 }); // a document is still there
    await purgeDeletedDocuments(NOW);
    expect(await purgeDeletedWorkspaces(NOW)).toEqual({ purged: 1 });
    expect(await count('workspaces', 'id = $1', [wid])).toBe(0);
  });
});

describe('job: remove orphan files', () => {
  it('removes old files that no document knows about, and keeps the rest', async () => {
    const owner = await createUser('Ranj');
    const wid = await workspaceWith(owner);
    const docId = await startUpload(wid, owner, { putFile: true });
    const { storage_key: knownKey } = (await documentRow(docId))!;
    const orphanKey = `workspaces/${randomUUID()}/documents/${randomUUID()}/original`;
    await s3.send(new PutObjectCommand({ Bucket: config.storage.bucket, Key: orphanKey, Body: 'left behind' }));

    // A big batch: the shared test bucket may hold files from earlier runs.
    const result = await removeOrphanFiles({ ...NOW, batchSize: 10_000 });
    expect(result.removed).toBeGreaterThanOrEqual(1);
    expect(await getObjectSize(orphanKey)).toBeNull();
    expect(await getObjectSize(knownKey)).not.toBeNull();
  });

  it('never touches recent files (an upload may be happening right now)', async () => {
    const orphanKey = `workspaces/${randomUUID()}/documents/${randomUUID()}/original`;
    await s3.send(new PutObjectCommand({ Bucket: config.storage.bucket, Key: orphanKey, Body: 'just uploaded' }));

    await removeOrphanFiles({ ...NOW, orphanFileMs: 60 * 60_000, batchSize: 10_000 });
    expect(await getObjectSize(orphanKey)).not.toBeNull();
  });
});

describe('the runner', () => {
  it('cleans up a deleted workspace completely in one round, and records each job', async () => {
    const owner = await createUser('Ranj');
    const wid = await workspaceWith(owner);
    const keys = [];
    for (let i = 0; i < 2; i++) keys.push((await documentRow(await startUpload(wid, owner, { putFile: true })))!.storage_key);
    await api().post(`/api/v1/workspaces/${wid}/conversations`).set(bearer(owner.token)).expect(201);
    await api().delete(`/api/v1/workspaces/${wid}`).set(bearer(owner.token)).expect(204);

    const round = await runCleanupRound(NOW);

    expect(round.ran).toBe(true);
    for (const key of keys) expect(await getObjectSize(key)).toBeNull();
    expect(await count('documents', 'workspace_id = $1', [wid])).toBe(0);
    expect(await count('conversations', 'workspace_id = $1', [wid])).toBe(0);
    expect(await count('workspaces', 'id = $1', [wid])).toBe(0);

    const { rows } = await pool.query<{ job: string; result: Record<string, number> }>(
      'SELECT job, result FROM job_runs ORDER BY id',
    );
    expect(rows.map((r) => r.job)).toEqual([
      'finish-stuck-uploads',
      'retry-stuck-processing',
      'purge-deleted-documents',
      'purge-deleted-workspaces',
      'remove-orphan-files',
      'prune-outbox',
    ]);
    expect(rows[2]!.result).toEqual({ purged: 2, retryLater: 0 });
    expect(rows[3]!.result).toEqual({ purged: 1 });
  });

  it('skips the round while another process holds the lock', async () => {
    const other = await pool.connect();
    try {
      await other.query('SELECT pg_advisory_lock(727002)');
      expect(await runCleanupRound(NOW)).toEqual({ ran: false });
      expect(await count('job_runs')).toBe(0);
    } finally {
      await other.query('SELECT pg_advisory_unlock(727002)');
      other.release();
    }
    expect((await runCleanupRound(NOW)).ran).toBe(true);
  });
});
