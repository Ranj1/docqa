import { Router, type Request } from 'express';
import { notFound } from '../lib/errors.js';
import { currentUser } from '../middleware/requireAuth.js';
import { currentMembership, requireWorkspaceRole } from '../middleware/requireWorkspaceRole.js';
import { uploadLimit } from '../rateLimit/limits.js';
import { createDocumentSchema, documentIdSchema } from './documents.schemas.js';
import { completeUpload, createDocument, deleteDocument, getDocument, listDocuments } from './documents.service.js';

// mergeParams: lets these routes read :wid from the parent workspaces router.
export const documentsRouter = Router({ mergeParams: true });

function documentId(req: Request): string {
  const parsed = documentIdSchema.safeParse(req.params.did);
  if (!parsed.success) throw notFound('Document not found.');
  return parsed.data;
}

function actorFrom(req: Request) {
  return { userId: currentUser(req).id, role: currentMembership(req).role };
}

documentsRouter.post('/', requireWorkspaceRole('member'), uploadLimit, async (req, res) => {
  const input = createDocumentSchema.parse(req.body);
  const result = await createDocument(currentMembership(req).workspaceId, currentUser(req).id, input);
  res.status(201).json(result);
});

documentsRouter.post('/:did/complete', requireWorkspaceRole('member'), async (req, res) => {
  const document = await completeUpload(
    currentMembership(req).workspaceId,
    actorFrom(req),
    documentId(req),
    String(req.id), // pino-http's request ID: the worker logs it too
  );
  // 202 Accepted: the work has started but isn't finished.
  res.status(202).json({ document });
});

documentsRouter.get('/', requireWorkspaceRole('viewer'), async (req, res) => {
  const documents = await listDocuments(currentMembership(req).workspaceId);
  res.json({ documents });
});

documentsRouter.get('/:did', requireWorkspaceRole('viewer'), async (req, res) => {
  const document = await getDocument(currentMembership(req).workspaceId, documentId(req));
  res.json({ document });
});

documentsRouter.delete('/:did', requireWorkspaceRole('member'), async (req, res) => {
  await deleteDocument(currentMembership(req).workspaceId, actorFrom(req), documentId(req));
  res.status(204).end();
});
