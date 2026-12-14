import { Router, type Request } from 'express';
import { z } from 'zod';
import { notFound } from '../lib/errors.js';
import { currentUser } from '../middleware/requireAuth.js';
import { currentMembership, requireWorkspaceRole } from '../middleware/requireWorkspaceRole.js';
import { askLimit } from '../rateLimit/limits.js';
import {
  createConversation,
  deleteConversation,
  listConversations,
  listMessages,
  prepareQuestion,
  streamAnswer,
} from './chat.service.js';
import { openEventStream } from './sse.js';

const askSchema = z.object({
  content: z.string().trim().min(1, 'Ask a question.').max(2000, 'Questions can be at most 2000 characters.'),
});

// mergeParams: lets these routes read :wid from the parent workspaces router.
export const chatRouter = Router({ mergeParams: true });

// Every workspace member can ask questions, viewers included.
chatRouter.use(requireWorkspaceRole('viewer'));

function conversationId(req: Request): string {
  const parsed = z.uuid().safeParse(req.params.cid);
  if (!parsed.success) throw notFound('Conversation not found.');
  return parsed.data;
}

chatRouter.post('/', async (req, res) => {
  const conversation = await createConversation(currentMembership(req).workspaceId, currentUser(req).id);
  res.status(201).json({ conversation });
});

chatRouter.get('/', async (req, res) => {
  const conversations = await listConversations(currentMembership(req).workspaceId, currentUser(req).id);
  res.json({ conversations });
});

chatRouter.get('/:cid/messages', async (req, res) => {
  const messages = await listMessages(currentMembership(req).workspaceId, currentUser(req).id, conversationId(req));
  res.json({ messages });
});

chatRouter.delete('/:cid', async (req, res) => {
  await deleteConversation(currentMembership(req).workspaceId, currentUser(req).id, conversationId(req));
  res.status(204).end();
});

/**
 * Ask a question. The answer comes back as a stream of events:
 *   sources  the chunks found, numbered as the model sees them
 *   token    a piece of the answer (many of these)
 *   done     the saved answer, with the source numbers it cited
 *   error    the answer couldn't be finished
 */
chatRouter.post('/:cid/messages', askLimit, async (req, res) => {
  const { content } = askSchema.parse(req.body);
  // Validation, access checks, embedding and search run first: if they fail,
  // the client gets a normal JSON error.
  const prepared = await prepareQuestion(
    currentMembership(req).workspaceId,
    currentUser(req).id,
    conversationId(req),
    content,
  );

  // If the user closes the page, stop the model: no point paying for tokens nobody reads.
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) controller.abort();
  });

  const stream = openEventStream(res);
  stream.send('sources', prepared.sources);
  await streamAnswer(prepared, stream.send, controller.signal);
  stream.close();
});
