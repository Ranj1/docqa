import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { HashingEmbedder } from '../src/ai/embeddings.js';
import { config } from '../src/config/env.js';
import { APP_ROLE, pool, withWorkspace } from '../src/db/pool.js';
import { api, bearer, createUser, resetDatabase } from './helpers.js';

/**
 * Row-Level Security (migration 009). The API's own WHERE clauses are tested
 * everywhere else; these tests check the safety net underneath them: what
 * Postgres lets through when a query has NO workspace filter at all.
 */

type User = Awaited<ReturnType<typeof createUser>>;
const hashing = new HashingEmbedder();
const TABLES = ['documents', 'document_chunks', 'conversations', 'messages'] as const;
const NORMAL_POLICY = 'workspace_id = current_workspace_id()';

async function setPolicies(expression: string) {
  for (const table of TABLES) {
    await pool.query(`ALTER POLICY workspace_isolation ON ${table} USING (${expression}) WITH CHECK (${expression})`);
  }
}

// If an earlier run was stopped half-way through the "every route" test,
// put the normal policies back before starting.
beforeAll(() => setPolicies(NORMAL_POLICY));
beforeEach(resetDatabase);
afterAll(() => pool.end());

async function workspaceWith(owner: User, name: string) {
  const res = await api().post('/api/v1/workspaces').set(bearer(owner.token)).send({ name }).expect(201);
  return res.body.workspace.id as string;
}

/** One document, one chunk, one conversation and one message, written as the owner role (like the worker). */
async function fillWorkspace(workspaceId: string, user: User) {
  const documentId = randomUUID();
  await pool.query(
    `INSERT INTO documents (id, workspace_id, uploaded_by, file_name, mime_type, size_bytes, storage_key, status)
     VALUES ($1, $2, $3, 'policy.txt', 'text/plain', 100, $4, 'ready')`,
    [documentId, workspaceId, user.id, `k/${documentId}`],
  );
  await pool.query(
    `INSERT INTO document_chunks (workspace_id, document_id, chunk_index, content, token_count, embedding, embedding_model)
     VALUES ($1, $2, 0, 'Refunds take 5 days.', 5, $3::vector, $4)`,
    [workspaceId, documentId, `[${hashing.embed('Refunds take 5 days.').join(',')}]`, hashing.modelName],
  );
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO conversations (workspace_id, user_id, title) VALUES ($1, $2, 'Refunds') RETURNING id`,
    [workspaceId, user.id],
  );
  const conversationId = rows[0]!.id;
  await pool.query(
    `INSERT INTO messages (conversation_id, workspace_id, role, content) VALUES ($1, $2, 'user', 'How long?')`,
    [conversationId, workspaceId],
  );
  return { documentId, conversationId };
}

async function twoWorkspaces() {
  const owner = await createUser('Owner');
  const a = await workspaceWith(owner, 'Team A');
  const b = await workspaceWith(owner, 'Team B');
  return { owner, a, b, rowsA: await fillWorkspace(a, owner), rowsB: await fillWorkspace(b, owner) };
}

describe('row-level security', () => {
  it('a query with no WHERE clause sees only the current workspace', async () => {
    const { a } = await twoWorkspaces();

    await withWorkspace(a, async (client) => {
      const { rows } = await client.query<{ user: string }>('SELECT current_user AS user');
      expect(rows[0]!.user).toBe(APP_ROLE);

      for (const table of TABLES) {
        // No WHERE: exactly the mistake RLS is there to catch.
        const { rows: seen } = await client.query<{ workspace_id: string }>(`SELECT workspace_id FROM ${table}`);
        expect(seen.map((r) => r.workspace_id), table).toEqual([a]);
      }
    });

    // The owner role (worker, cleanup jobs, migrations) still sees both workspaces.
    for (const table of TABLES) {
      const { rows } = await pool.query(`SELECT 1 FROM ${table}`);
      expect(rows, table).toHaveLength(2);
    }
  });

  it("can't read, change or delete another workspace's rows, even by their id", async () => {
    const { a, rowsB } = await twoWorkspaces();

    await withWorkspace(a, async (client) => {
      const read = await client.query('SELECT 1 FROM documents WHERE id = $1', [rowsB.documentId]);
      const changed = await client.query(`UPDATE documents SET file_name = 'hacked.txt' WHERE id = $1`, [rowsB.documentId]);
      const deleted = await client.query('DELETE FROM conversations WHERE id = $1', [rowsB.conversationId]);
      expect([read.rowCount, changed.rowCount, deleted.rowCount]).toEqual([0, 0, 0]);
    });

    const { rows } = await pool.query('SELECT file_name FROM documents WHERE id = $1', [rowsB.documentId]);
    expect(rows[0]!.file_name).toBe('policy.txt');
    const { rowCount } = await pool.query('SELECT 1 FROM conversations WHERE id = $1', [rowsB.conversationId]);
    expect(rowCount).toBe(1);
  });

  it("can't write a row into another workspace, or move one there", async () => {
    const { owner, a, b, rowsA } = await twoWorkspaces();

    await expect(
      withWorkspace(a, (client) =>
        client.query('INSERT INTO conversations (workspace_id, user_id) VALUES ($1, $2)', [b, owner.id]),
      ),
    ).rejects.toThrow(/row-level security/);

    await expect(
      withWorkspace(a, (client) =>
        client.query('UPDATE documents SET workspace_id = $2 WHERE id = $1', [rowsA.documentId, b]),
      ),
    ).rejects.toThrow(/row-level security/);

    const { rows } = await pool.query('SELECT workspace_id FROM documents WHERE id = $1', [rowsA.documentId]);
    expect(rows[0]!.workspace_id).toBe(a);
  });

  it('fails closed: with no workspace set, it sees nothing and writes nothing', async () => {
    const { owner, a } = await twoWorkspaces();
    // A brand-new connection, not one from the pool, so the setting really was never set.
    const client = new pg.Client({ connectionString: config.db.url });
    await client.connect();
    try {
      // 1. The setting was never set on this connection: current_setting() gives NULL.
      // 2. It was set by an earlier transaction, which ended: it gives '' instead.
      //    The NULLIF in current_workspace_id() makes both mean "no workspace".
      for (const earlier of [false, true]) {
        if (earlier) {
          await client.query('BEGIN');
          await client.query(`SELECT set_config('app.workspace_id', $1, true)`, [a]);
          await client.query('COMMIT');
        }
        await client.query('BEGIN');
        await client.query(`SET LOCAL ROLE ${APP_ROLE}`);
        const { rows } = await client.query(`SELECT current_setting('app.workspace_id', true) AS value`);
        expect(rows[0]!.value).toBe(earlier ? '' : null);
        const { rowCount } = await client.query('SELECT 1 FROM documents');
        expect(rowCount).toBe(0);
        await expect(
          client.query('INSERT INTO conversations (workspace_id, user_id) VALUES ($1, $2)', [a, owner.id]),
        ).rejects.toThrow(/row-level security/);
        await client.query('ROLLBACK');
      }
    } finally {
      await client.end();
    }
  });

  it('the role and the workspace end with the transaction, so a reused connection starts clean', async () => {
    const { a } = await twoWorkspaces();
    const client = await pool.connect();
    try {
      for (const finish of ['COMMIT', 'ROLLBACK']) {
        // The same statement withWorkspace() runs.
        await client.query('BEGIN');
        await client.query(`SELECT set_config('role', $1, true), set_config('app.workspace_id', $2, true)`, [APP_ROLE, a]);
        await client.query(finish);

        const { rows } = await client.query<{ user: string; workspace: string }>(
          `SELECT current_user AS user, current_setting('app.workspace_id', true) AS workspace`,
        );
        expect(rows[0]!.user, finish).not.toBe(APP_ROLE);
        expect(rows[0]!.workspace, finish).toBe('');
      }
    } finally {
      client.release();
    }
  });

  it('the app role can only touch the tables it needs', async () => {
    const { a } = await twoWorkspaces();
    for (const sql of ['SELECT 1 FROM users', 'SELECT 1 FROM refresh_tokens', 'SELECT payload FROM outbox']) {
      await expect(withWorkspace(a, (client) => client.query(sql)), sql).rejects.toThrow(/permission denied/);
    }
  });

  it('every content route really goes through it', async () => {
    const { owner, a, rowsA } = await twoWorkspaces();
    const base = `/api/v1/workspaces/${a}`;

    // With the normal policy, the owner sees their workspace's data.
    expect((await api().get(`${base}/documents`).set(bearer(owner.token)).expect(200)).body.documents).toHaveLength(1);

    // Now make every policy say "no rows at all". A route that skips
    // withWorkspace() would still see the data; one that uses it sees nothing.
    await setPolicies('false');
    try {
      const documents = await api().get(`${base}/documents`).set(bearer(owner.token)).expect(200);
      expect(documents.body.documents).toEqual([]);
      await api().get(`${base}/documents/${rowsA.documentId}`).set(bearer(owner.token)).expect(404);
      await api().delete(`${base}/documents/${rowsA.documentId}`).set(bearer(owner.token)).expect(404);

      const conversations = await api().get(`${base}/conversations`).set(bearer(owner.token)).expect(200);
      expect(conversations.body.conversations).toEqual([]);
      await api().get(`${base}/conversations/${rowsA.conversationId}/messages`).set(bearer(owner.token)).expect(404);
      await api()
        .post(`${base}/conversations/${rowsA.conversationId}/messages`)
        .set(bearer(owner.token))
        .send({ content: 'How long do refunds take?' })
        .expect(404);
    } finally {
      await setPolicies(NORMAL_POLICY);
    }

    // And the data is all still there.
    const { rowCount } = await pool.query('SELECT 1 FROM documents WHERE id = $1', [rowsA.documentId]);
    expect(rowCount).toBe(1);
  });
});
