import { Router, type Request } from 'express';
import { chatRouter } from '../chat/chat.routes.js';
import { documentsRouter } from '../documents/documents.routes.js';
import { notFound } from '../lib/errors.js';
import { currentUser, requireAuth } from '../middleware/requireAuth.js';
import { currentMembership, requireWorkspaceRole } from '../middleware/requireWorkspaceRole.js';
import { addMemberSchema, changeRoleSchema, createWorkspaceSchema, userIdParamSchema } from './workspaces.schemas.js';
import {
  addMember,
  changeMemberRole,
  createWorkspace,
  deleteWorkspace,
  getWorkspace,
  listMembers,
  listWorkspacesForUser,
  removeMember,
} from './workspaces.service.js';

export const workspacesRouter = Router();

// Every workspace route needs a logged-in user.
workspacesRouter.use(requireAuth);

/** The logged-in user plus their role in the workspace from the URL. */
function actorFrom(req: Request) {
  return { userId: currentUser(req).id, role: currentMembership(req).role };
}

function targetUserId(req: Request): string {
  const parsed = userIdParamSchema.safeParse(req.params.uid);
  if (!parsed.success) throw notFound('Member not found.');
  return parsed.data;
}

workspacesRouter.post('/', async (req, res) => {
  const { name } = createWorkspaceSchema.parse(req.body);
  const workspace = await createWorkspace(currentUser(req).id, name);
  res.status(201).json({ workspace });
});

workspacesRouter.get('/', async (req, res) => {
  const workspaces = await listWorkspacesForUser(currentUser(req).id);
  res.json({ workspaces });
});

workspacesRouter.get('/:wid', requireWorkspaceRole('viewer'), async (req, res) => {
  const workspace = await getWorkspace(currentMembership(req).workspaceId, currentUser(req).id);
  res.json({ workspace });
});

workspacesRouter.get('/:wid/members', requireWorkspaceRole('viewer'), async (req, res) => {
  const members = await listMembers(currentMembership(req).workspaceId);
  res.json({ members });
});

workspacesRouter.post('/:wid/members', requireWorkspaceRole('admin'), async (req, res) => {
  const input = addMemberSchema.parse(req.body);
  const member = await addMember(currentMembership(req).workspaceId, actorFrom(req), input);
  res.status(201).json({ member });
});

workspacesRouter.patch('/:wid/members/:uid', requireWorkspaceRole('admin'), async (req, res) => {
  const { role } = changeRoleSchema.parse(req.body);
  const member = await changeMemberRole(currentMembership(req).workspaceId, actorFrom(req), targetUserId(req), role);
  res.json({ member });
});

// Only the owner can delete the whole workspace.
workspacesRouter.delete('/:wid', requireWorkspaceRole('owner'), async (req, res) => {
  await deleteWorkspace(currentMembership(req).workspaceId);
  res.status(204).end();
});

// "viewer" here so any member can leave; removeMember checks the rest.
workspacesRouter.delete('/:wid/members/:uid', requireWorkspaceRole('viewer'), async (req, res) => {
  await removeMember(currentMembership(req).workspaceId, actorFrom(req), targetUserId(req));
  res.status(204).end();
});

// Documents and conversations live inside a workspace: /workspaces/:wid/...
workspacesRouter.use('/:wid/documents', documentsRouter);
workspacesRouter.use('/:wid/conversations', chatRouter);
