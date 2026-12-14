import { pool, withTransaction } from '../db/pool.js';
import { conflict, forbidden, isPgError, notFound, PG_UNIQUE_VIOLATION } from '../lib/errors.js';
import { canManage, hasAtLeast, type Role } from '../lib/roles.js';

export interface Workspace {
  id: string;
  name: string;
  role: Role; // the current user's role in it
  memberCount: number;
  createdAt: Date;
}

export interface Member {
  userId: string;
  email: string;
  name: string;
  role: Role;
  joinedAt: Date;
}

interface Actor {
  userId: string;
  role: Role;
}

interface MemberRow {
  user_id: string;
  email: string;
  name: string;
  role: Role;
  joined_at: Date;
}

const toMember = (row: MemberRow): Member => ({
  userId: row.user_id,
  email: row.email,
  name: row.name,
  role: row.role,
  joinedAt: row.joined_at,
});

/** Name of the unique index from migration 004 (one name per creator). */
const UNIQUE_NAME_PER_CREATOR = 'workspaces_created_by_name_key';

/** Creates the workspace and makes the creator its owner, in one transaction. */
export async function createWorkspace(userId: string, name: string): Promise<Workspace> {
  try {
    return await insertWorkspaceWithOwner(userId, name);
  } catch (err) {
    // The unique index is the real guard. Checking "does this name exist?"
    // first would still let two fast requests both pass the check.
    if (isPgError(err, PG_UNIQUE_VIOLATION) && (err as { constraint?: string }).constraint === UNIQUE_NAME_PER_CREATOR) {
      throw conflict('You already have a workspace with this name.');
    }
    throw err;
  }
}

function insertWorkspaceWithOwner(userId: string, name: string): Promise<Workspace> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<{ id: string; name: string; created_at: Date }>(
      'INSERT INTO workspaces (name, created_by) VALUES ($1, $2) RETURNING id, name, created_at',
      [name, userId],
    );
    const workspace = rows[0]!;
    await client.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [workspace.id, userId],
    );
    return { id: workspace.id, name: workspace.name, role: 'owner', memberCount: 1, createdAt: workspace.created_at };
  });
}

const WORKSPACE_SELECT = `
  SELECT w.id, w.name, m.role, w.created_at,
         (SELECT count(*)::int FROM workspace_members c WHERE c.workspace_id = w.id) AS member_count
  FROM workspace_members m
  JOIN workspaces w ON w.id = m.workspace_id`;

interface WorkspaceRow {
  id: string;
  name: string;
  role: Role;
  created_at: Date;
  member_count: number;
}

const toWorkspace = (row: WorkspaceRow): Workspace => ({
  id: row.id,
  name: row.name,
  role: row.role,
  memberCount: row.member_count,
  createdAt: row.created_at,
});

export async function listWorkspacesForUser(userId: string): Promise<Workspace[]> {
  const { rows } = await pool.query<WorkspaceRow>(
    `${WORKSPACE_SELECT} WHERE m.user_id = $1 AND w.deleted_at IS NULL ORDER BY w.created_at`,
    [userId],
  );
  return rows.map(toWorkspace);
}

export async function getWorkspace(workspaceId: string, userId: string): Promise<Workspace> {
  const { rows } = await pool.query<WorkspaceRow>(
    `${WORKSPACE_SELECT} WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.deleted_at IS NULL`,
    [workspaceId, userId],
  );
  if (!rows[0]) throw notFound('Workspace not found.');
  return toWorkspace(rows[0]);
}

/**
 * Deletes a workspace for everyone, at once (owner only; the route checks).
 *
 * This is a soft delete: the workspace and its documents are only marked as
 * deleted, in one transaction, so they disappear immediately. The cleanup
 * job then removes the stored files and the rows in small batches. Deleting
 * everything here could mean millions of rows in one transaction, and the
 * database can't remove files from storage anyway.
 */
export async function deleteWorkspace(workspaceId: string): Promise<void> {
  await withTransaction(async (client) => {
    await client.query('UPDATE workspaces SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL', [workspaceId]);
    // Also stops the worker: it skips documents that are marked deleted.
    await client.query(
      `UPDATE documents SET status = 'deleting', deleted_at = now()
       WHERE workspace_id = $1 AND deleted_at IS NULL`,
      [workspaceId],
    );
  });
}

export async function listMembers(workspaceId: string): Promise<Member[]> {
  const { rows } = await pool.query<MemberRow>(
    `SELECT u.id AS user_id, u.email, u.name, m.role, m.created_at AS joined_at
     FROM workspace_members m
     JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = $1
     ORDER BY m.created_at`,
    [workspaceId],
  );
  return rows.map(toMember);
}

export async function addMember(
  workspaceId: string,
  actor: Actor,
  input: { email: string; role: Role },
): Promise<Member> {
  if (!canManage(actor.role, input.role)) {
    throw forbidden('You can only give roles lower than your own.');
  }

  const { rows: users } = await pool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [input.email]);
  const user = users[0];
  // Email invites for people without an account come in a later phase.
  if (!user) throw notFound('No account uses this email. Ask them to sign up first.');

  try {
    await pool.query('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)', [
      workspaceId,
      user.id,
      input.role,
    ]);
  } catch (err) {
    if (isPgError(err, PG_UNIQUE_VIOLATION)) throw conflict('This user is already a member.');
    throw err;
  }

  return getMember(workspaceId, user.id);
}

export async function changeMemberRole(
  workspaceId: string,
  actor: Actor,
  targetUserId: string,
  newRole: Role,
): Promise<Member> {
  if (targetUserId === actor.userId) throw forbidden("You can't change your own role.");

  await withTransaction(async (client) => {
    // Lock the row so two admins changing the same member don't overwrite each other.
    const { rows } = await client.query<{ role: Role }>(
      'SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR UPDATE',
      [workspaceId, targetUserId],
    );
    const target = rows[0];
    if (!target) throw notFound('Member not found.');
    if (!canManage(actor.role, target.role)) {
      throw forbidden('You can only change members whose role is lower than yours.');
    }
    if (!canManage(actor.role, newRole)) {
      throw forbidden('You can only give roles lower than your own.');
    }
    await client.query('UPDATE workspace_members SET role = $3 WHERE workspace_id = $1 AND user_id = $2', [
      workspaceId,
      targetUserId,
      newRole,
    ]);
  });

  return getMember(workspaceId, targetUserId);
}

/**
 * Two cases:
 * - Removing yourself = leaving. Anyone can leave, except the owner.
 * - Removing someone else needs admin or owner, and their role must be lower than yours.
 */
export async function removeMember(workspaceId: string, actor: Actor, targetUserId: string): Promise<void> {
  if (targetUserId === actor.userId) {
    if (actor.role === 'owner') {
      throw conflict("The owner can't leave the workspace. Ownership transfer comes in a later phase.");
    }
    await pool.query('DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [
      workspaceId,
      targetUserId,
    ]);
    return;
  }

  if (!hasAtLeast(actor.role, 'admin')) throw forbidden('Only admins and owners can remove members.');

  await withTransaction(async (client) => {
    const { rows } = await client.query<{ role: Role }>(
      'SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR UPDATE',
      [workspaceId, targetUserId],
    );
    const target = rows[0];
    if (!target) throw notFound('Member not found.');
    if (!canManage(actor.role, target.role)) {
      throw forbidden('You can only remove members whose role is lower than yours.');
    }
    await client.query('DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [
      workspaceId,
      targetUserId,
    ]);
  });
}

async function getMember(workspaceId: string, userId: string): Promise<Member> {
  const { rows } = await pool.query<MemberRow>(
    `SELECT u.id AS user_id, u.email, u.name, m.role, m.created_at AS joined_at
     FROM workspace_members m
     JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = $1 AND m.user_id = $2`,
    [workspaceId, userId],
  );
  if (!rows[0]) throw notFound('Member not found.');
  return toMember(rows[0]);
}
