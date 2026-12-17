import { GetBucketCorsCommand } from '@aws-sdk/client-s3';
import amqp, { type Channel, type ChannelModel } from 'amqplib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config/env.js';
import { pool } from '../src/db/pool.js';
import { closeQueue } from '../src/queue/ingestQueue.js';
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

describe('browser uploads (CORS)', () => {
  // The browser uploads straight to the bucket, a different site from the web
  // app. Before the PUT it sends a "preflight" OPTIONS request; if the bucket
  // says no, the browser blocks the upload and the document stays "uploading".
  it('lets the web app send files straight to the bucket', async () => {
    const webOrigin = config.storage.webOrigins[0]!;
    const res = await fetch(`${config.storage.endpoint}/${config.storage.bucket}/any-key`, {
      method: 'OPTIONS',
      headers: {
        Origin: webOrigin,
        'Access-Control-Request-Method': 'PUT',
        'Access-Control-Request-Headers': 'content-type',
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(webOrigin);
  });

  it('allows only the web app, and only PUT', async () => {
    const { CORSRules } = await s3.send(new GetBucketCorsCommand({ Bucket: config.storage.bucket }));
    expect(CORSRules).toEqual([
      expect.objectContaining({ AllowedOrigins: config.storage.webOrigins, AllowedMethods: ['PUT'] }),
    ]);
  });
});

/** Reads every job waiting in the test queue. */
async function takeJobs() {
  const jobs: Array<{ body: Record<string, unknown>; headers: Record<string, unknown> }> = [];
  for (;;) {
    const msg = await channel.get(config.queue.ingestQueue, { noAck: true });
    if (!msg) return jobs;
    jobs.push({ body: JSON.parse(msg.content.toString()), headers: msg.properties.headers ?? {} });
  }
}

async function workspaceWith(owner: User) {
  const res = await api().post('/api/v1/workspaces').set(bearer(owner.token)).send({ name: 'Docs' }).expect(201);
  return res.body.workspace.id as string;
}

async function addMember(wid: string, owner: User, user: User, role: string) {
  await api()
    .post(`/api/v1/workspaces/${wid}/members`)
    .set(bearer(owner.token))
    .send({ email: user.email, role })
    .expect(201);
}

const docsPath = (wid: string) => `/api/v1/workspaces/${wid}/documents`;

function startUpload(wid: string, user: User, fileName: string, sizeBytes: number) {
  return api().post(docsPath(wid)).set(bearer(user.token)).send({ fileName, sizeBytes });
}

/** Does what a browser would: PUT the bytes to the pre-signed URL. */
async function putFile(upload: { url: string; headers: Record<string, string> }, content: Buffer | string) {
  const res = await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: content });
  if (!res.ok) {
    // Show S3's own error (an XML body with a Code and Message), not just "false".
    throw new Error(`Upload to S3 failed: HTTP ${res.status}\n${await res.text()}`);
  }
}

/** Create + upload + complete: a document that is ready for the worker. */
async function uploadDocument(wid: string, user: User, fileName = 'report.pdf', content = '%PDF-1.4 test') {
  const created = await startUpload(wid, user, fileName, Buffer.byteLength(content)).expect(201);
  await putFile(created.body.upload, content);
  const done = await api()
    .post(`${docsPath(wid)}/${created.body.document.id}/complete`)
    .set(bearer(user.token))
    .expect(202);
  return done.body.document as { id: string; status: string; sizeBytes: number };
}

describe('starting an upload', () => {
  it('creates the document and returns a pre-signed PUT URL', async () => {
    const owner = await createUser('Owner');
    const wid = await workspaceWith(owner);

    const res = await startUpload(wid, owner, 'Q3 report.pdf', 1234).expect(201);

    expect(res.body.document).toMatchObject({
      fileName: 'Q3 report.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1234,
      status: 'uploading',
    });
    expect(res.body.upload).toMatchObject({ method: 'PUT', headers: { 'Content-Type': 'application/pdf' } });
    expect(res.body.upload.url).toContain(`/docqa-test/workspaces/${wid}/documents/${res.body.document.id}/original`);
    expect(res.body.upload.url).toContain('X-Amz-Signature=');
    // A checksum in the URL would be for an empty body, and real S3 would
    // reject the upload. Our local test S3 doesn't check it, so check here.
    expect(res.body.upload.url).not.toMatch(/x-amz-checksum|x-amz-sdk-checksum/i);
  });

  it('keeps only the file name, never a path, and never uses it in the storage key', async () => {
    const owner = await createUser('Owner');
    const wid = await workspaceWith(owner);

    const res = await startUpload(wid, owner, '../../etc/evil\u0007.pdf', 10).expect(201);
    expect(res.body.document.fileName).toBe('evil.pdf');
    expect(res.body.upload.url).not.toContain('evil');
  });

  it('rejects other file types, empty files and files over the limit', async () => {
    const owner = await createUser('Owner');
    const wid = await workspaceWith(owner);

    await startUpload(wid, owner, 'virus.exe', 10).expect(400);
    await startUpload(wid, owner, 'notes.txt', 0).expect(400);
    await startUpload(wid, owner, 'big.pdf', 2 * 1024 * 1024).expect(400); // limit is 1 MB in tests
  });

  it('needs the member role or higher; outsiders get 404', async () => {
    const owner = await createUser('Owner');
    const viewer = await createUser('Viewer');
    const outsider = await createUser('Outsider');
    const wid = await workspaceWith(owner);
    await addMember(wid, owner, viewer, 'viewer');

    await startUpload(wid, viewer, 'a.pdf', 10).expect(403);
    await startUpload(wid, outsider, 'a.pdf', 10).expect(404);
  });
});

describe('completing an upload', () => {
  it('checks the file is in S3, sets "queued" and sends one job to the worker', async () => {
    const owner = await createUser('Owner');
    const wid = await workspaceWith(owner);

    const doc = await uploadDocument(wid, owner, 'notes.txt', 'hello world');

    expect(doc.status).toBe('queued');
    const jobs = await takeJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.body).toEqual({
      version: 1,
      documentId: doc.id,
      workspaceId: wid,
      storageKey: `workspaces/${wid}/documents/${doc.id}/original`,
      requestId: expect.any(String),
    });
    expect(jobs[0]!.headers).toMatchObject({ attempt: 1 });
  });

  it("sends the request's ID with the job, so the worker's log lines can be matched to it", async () => {
    const owner = await createUser('Owner');
    const wid = await workspaceWith(owner);
    const created = await startUpload(wid, owner, 'notes.txt', 5).expect(201);
    await putFile(created.body.upload, 'hello');

    const res = await api()
      .post(`${docsPath(wid)}/${created.body.document.id}/complete`)
      .set(bearer(owner.token))
      .set('X-Request-Id', 'f3a9c1d2e4b5a6978877665544332211') // as nginx would send it
      .expect(202);

    expect(res.headers['x-request-id']).toBe('f3a9c1d2e4b5a6978877665544332211');
    const jobs = await takeJobs();
    expect(jobs[0]!.body.requestId).toBe('f3a9c1d2e4b5a6978877665544332211');
  });

  it('stores the real size from S3, not the size the client claimed', async () => {
    const owner = await createUser('Owner');
    const wid = await workspaceWith(owner);
    const created = await startUpload(wid, owner, 'notes.txt', 5).expect(201);
    await putFile(created.body.upload, 'twenty-one characters');

    const done = await api()
      .post(`${docsPath(wid)}/${created.body.document.id}/complete`)
      .set(bearer(owner.token))
      .expect(202);
    expect(done.body.document.sizeBytes).toBe('twenty-one characters'.length);
  });

  it('says so when the file was never uploaded', async () => {
    const owner = await createUser('Owner');
    const wid = await workspaceWith(owner);
    const created = await startUpload(wid, owner, 'a.pdf', 10).expect(201);

    const res = await api()
      .post(`${docsPath(wid)}/${created.body.document.id}/complete`)
      .set(bearer(owner.token))
      .expect(409);
    expect(res.body.error.code).toBe('UPLOAD_MISSING');
    expect(await takeJobs()).toHaveLength(0);
  });

  it('rejects and removes a file that is bigger than the limit once uploaded', async () => {
    const owner = await createUser('Owner');
    const wid = await workspaceWith(owner);
    const created = await startUpload(wid, owner, 'sneaky.txt', 10).expect(201);
    await putFile(created.body.upload, Buffer.alloc(1024 * 1024 + 1, 'a')); // 1 byte over the 1 MB test limit

    const res = await api()
      .post(`${docsPath(wid)}/${created.body.document.id}/complete`)
      .set(bearer(owner.token))
      .expect(400);
    expect(res.body.error.code).toBe('INVALID_UPLOAD');

    const { rows } = await pool.query('SELECT status, storage_key FROM documents WHERE id = $1', [
      created.body.document.id,
    ]);
    expect(rows[0].status).toBe('failed');
    expect(await getObjectSize(rows[0].storage_key)).toBeNull();
    expect(await takeJobs()).toHaveLength(0);
  });

  it('is safe to call again: the job is saved and sent only once', async () => {
    const owner = await createUser('Owner');
    const wid = await workspaceWith(owner);
    const doc = await uploadDocument(wid, owner);

    const again = await api().post(`${docsPath(wid)}/${doc.id}/complete`).set(bearer(owner.token)).expect(202);
    expect(again.body.document.status).toBe('queued');

    const jobs = await takeJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.body.documentId).toBe(doc.id);
  });

  it('does nothing for a document that is already ready', async () => {
    const owner = await createUser('Owner');
    const wid = await workspaceWith(owner);
    const doc = await uploadDocument(wid, owner);
    await takeJobs();
    await pool.query(`UPDATE documents SET status = 'ready' WHERE id = $1`, [doc.id]);

    const res = await api().post(`${docsPath(wid)}/${doc.id}/complete`).set(bearer(owner.token)).expect(202);
    expect(res.body.document.status).toBe('ready');
    expect(await takeJobs()).toHaveLength(0);
  });
});

describe('listing and reading documents', () => {
  it('lists newest first and lets viewers read', async () => {
    const owner = await createUser('Owner');
    const viewer = await createUser('Viewer');
    const wid = await workspaceWith(owner);
    await addMember(wid, owner, viewer, 'viewer');
    await startUpload(wid, owner, 'first.pdf', 10).expect(201);
    const second = await startUpload(wid, owner, 'second.pdf', 10).expect(201);

    const list = await api().get(docsPath(wid)).set(bearer(viewer.token)).expect(200);
    expect(list.body.documents.map((d: { fileName: string }) => d.fileName)).toEqual(['second.pdf', 'first.pdf']);

    const one = await api().get(`${docsPath(wid)}/${second.body.document.id}`).set(bearer(viewer.token)).expect(200);
    expect(one.body.document.fileName).toBe('second.pdf');
  });

  it("never shows another workspace's document", async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    const aliceWs = await workspaceWith(alice);
    const bobWs = await workspaceWith(bob);
    const doc = await startUpload(aliceWs, alice, 'secret.pdf', 10).expect(201);

    // Bob asks for Alice's document through his own workspace: not found.
    await api().get(`${docsPath(bobWs)}/${doc.body.document.id}`).set(bearer(bob.token)).expect(404);
    const list = await api().get(docsPath(bobWs)).set(bearer(bob.token)).expect(200);
    expect(list.body.documents).toEqual([]);
  });
});

describe('deleting documents', () => {
  it('removes the row, its chunks and the file in S3', async () => {
    const owner = await createUser('Owner');
    const wid = await workspaceWith(owner);
    const doc = await uploadDocument(wid, owner, 'notes.txt', 'hello');
    const { rows } = await pool.query('SELECT storage_key FROM documents WHERE id = $1', [doc.id]);

    await api().delete(`${docsPath(wid)}/${doc.id}`).set(bearer(owner.token)).expect(204);

    await api().get(`${docsPath(wid)}/${doc.id}`).set(bearer(owner.token)).expect(404);
    expect(await getObjectSize(rows[0].storage_key)).toBeNull();
    const left = await pool.query('SELECT count(*)::int AS n FROM documents WHERE id = $1', [doc.id]);
    expect(left.rows[0].n).toBe(0);
  });

  it("lets the uploader and admins delete, but not other members", async () => {
    const owner = await createUser('Owner');
    const admin = await createUser('Admin');
    const member = await createUser('Member');
    const other = await createUser('Other');
    const wid = await workspaceWith(owner);
    await addMember(wid, owner, admin, 'admin');
    await addMember(wid, owner, member, 'member');
    await addMember(wid, owner, other, 'member');

    const mine = await startUpload(wid, member, 'mine.pdf', 10).expect(201);
    const theirs = await startUpload(wid, member, 'theirs.pdf', 10).expect(201);

    await api().delete(`${docsPath(wid)}/${mine.body.document.id}`).set(bearer(other.token)).expect(403);
    await api().delete(`${docsPath(wid)}/${mine.body.document.id}`).set(bearer(member.token)).expect(204);
    await api().delete(`${docsPath(wid)}/${theirs.body.document.id}`).set(bearer(admin.token)).expect(204);
  });
});
