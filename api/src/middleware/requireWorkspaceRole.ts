import type { Request, RequestHandler } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { forbidden, notFound } from '../lib/errors.js';
import { hasAtLeast, type Role } from '../lib/roles.js';
import { currentUser } from './requireAuth.js';

const workspaceIdSchema = z.uuid();

/**
 * Checks that the logged-in user belongs to the workspace in the URL (:wid)
 * and has at least `minimum` role. Sets req.membership.
 *
 * Not a member -> 404, not 403. A 403 would tell an outsider
 * "this workspace exists", which leaks information.
 */
export function requireWorkspaceRole(minimum: Role): RequestHandler {
  return async (req, _res, next) => {
    const user = currentUser(req);
    const parsed = workspaceIdSchema.safeParse(req.params.wid);
    if (!parsed.success) throw notFound('Workspace not found.');

    // A deleted workspace counts as "not found" for everyone, at once.
    const { rows } = await pool.query<{ role: Role }>(
      `SELECT m.role FROM workspace_members m
       JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.workspace_id = $1 AND m.user_id = $2 AND w.deleted_at IS NULL`,
      [parsed.data, user.id],
    );
    const membership = rows[0];

    if (!membership) throw notFound('Workspace not found.');
    if (!hasAtLeast(membership.role, minimum)) {
      throw forbidden(`This needs the ${minimum} role or higher.`);
    }

    req.membership = { workspaceId: parsed.data, role: membership.role };
    next();
  };
}

/** Reads req.membership in a route that runs after requireWorkspaceRole. */
export function currentMembership(req: Request): { workspaceId: string; role: Role } {
  if (!req.membership) throw forbidden();
  return req.membership;
}
