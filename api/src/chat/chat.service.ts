import { config } from '../config/env.js';
import { withWorkspace, type Queryable } from '../db/pool.js';
import { AppError, notFound } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { answerFirstTokenSeconds, questionsTotal, searchSeconds, secondsSince, type QuestionOutcome } from '../lib/metrics.js';
import type { ChatTurn, Usage } from '../ai/chat.js';
import { embedQuestion } from '../ai/embeddingCache.js';
import { providers } from '../ai/providers.js';
import { buildQuestionTurn, NOT_FOUND_ANSWER, parseCitations, SYSTEM_PROMPT } from './prompt.js';
import { rerankSources } from './rerank.js';
import { searchChunks, type Source } from './retrieval.js';
import { searchQuestionFor } from './rewrite.js';

export interface Conversation {
  id: string;
  title: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: 'complete' | 'stopped' | 'error';
  sources: Source[];
  citations: number[];
  createdAt: Date;
}

interface MessageRow {
  id: string;
  role: Message['role'];
  content: string;
  status: Message['status'];
  sources: Source[];
  citations: number[];
  created_at: Date;
}

const toMessage = (row: MessageRow): Message => ({
  id: row.id,
  role: row.role,
  content: row.content,
  status: row.status,
  sources: row.sources,
  citations: row.citations,
  createdAt: row.created_at,
});

const toConversation = (row: { id: string; title: string | null; created_at: Date; updated_at: Date }): Conversation => ({
  id: row.id,
  title: row.title,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export async function createConversation(workspaceId: string, userId: string): Promise<Conversation> {
  const { rows } = await withWorkspace(workspaceId, (client) =>
    client.query(
      `INSERT INTO conversations (workspace_id, user_id) VALUES ($1, $2)
       RETURNING id, title, created_at, updated_at`,
      [workspaceId, userId],
    ),
  );
  return toConversation(rows[0]);
}

export async function listConversations(workspaceId: string, userId: string): Promise<Conversation[]> {
  const { rows } = await withWorkspace(workspaceId, (client) =>
    client.query(
      `SELECT id, title, created_at, updated_at FROM conversations
       WHERE workspace_id = $1 AND user_id = $2
       ORDER BY updated_at DESC
       LIMIT 100`,
      [workspaceId, userId],
    ),
  );
  return rows.map(toConversation);
}

/** A conversation is private: only the user who started it can use it. Others get 404. */
async function requireOwnConversation(
  client: Queryable,
  workspaceId: string,
  userId: string,
  conversationId: string,
): Promise<void> {
  const { rowCount } = await client.query(
    'SELECT 1 FROM conversations WHERE id = $1 AND workspace_id = $2 AND user_id = $3',
    [conversationId, workspaceId, userId],
  );
  if (!rowCount) throw notFound('Conversation not found.');
}

export async function listMessages(workspaceId: string, userId: string, conversationId: string): Promise<Message[]> {
  const { rows } = await withWorkspace(workspaceId, async (client) => {
    await requireOwnConversation(client, workspaceId, userId, conversationId);
    return client.query<MessageRow>(
      `SELECT id, role, content, status, sources, citations, created_at
       FROM messages WHERE conversation_id = $1 ORDER BY created_at, id`,
      [conversationId],
    );
  });
  return rows.map(toMessage);
}

export async function deleteConversation(workspaceId: string, userId: string, conversationId: string): Promise<void> {
  await withWorkspace(workspaceId, async (client) => {
    await requireOwnConversation(client, workspaceId, userId, conversationId);
    await client.query('DELETE FROM conversations WHERE id = $1', [conversationId]);
  });
}

export interface PreparedQuestion {
  workspaceId: string;
  conversationId: string;
  question: string;
  /** What search looked for: the question itself, or a follow-up rewritten to stand on its own. */
  searchQuestion: string;
  history: ChatTurn[];
  sources: Source[];
  /** true when the reranker chose the sources; false when it is off or failed (search's order). */
  reranked: boolean;
  /** Tokens the reranking call used. */
  rerankUsage?: Usage;
  /** performance.now() when the question arrived, to time the wait for the first words. */
  receivedAt: number;
}

/**
 * Everything that happens BEFORE the answer starts streaming: check access,
 * save the question, embed it and search. If any of this fails, the client
 * gets a normal JSON error instead of a half-open stream.
 */
export async function prepareQuestion(
  workspaceId: string,
  userId: string,
  conversationId: string,
  question: string,
): Promise<PreparedQuestion> {
  const receivedAt = performance.now();
  // Check access, read the history and save the question in one transaction.
  // The AI calls below stay outside it, so no transaction waits on the network.
  const history = await withWorkspace(workspaceId, async (client) => {
    await requireOwnConversation(client, workspaceId, userId, conversationId);

    // Earlier turns give the model context for follow-up questions. Only
    // finished answers are used, newest N, then put back in time order.
    const { rows } = await client.query<{ role: ChatTurn['role']; content: string }>(
      `SELECT role, content FROM messages
       WHERE conversation_id = $1 AND status = 'complete'
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [conversationId, config.ai.historyMessages],
    );

    await client.query(
      `INSERT INTO messages (conversation_id, workspace_id, role, content) VALUES ($1, $2, 'user', $3)`,
      [conversationId, workspaceId, question],
    );
    // The first question becomes the title; every message moves the conversation to the top of the list.
    await client.query(
      `UPDATE conversations SET title = COALESCE(title, left($2, 80)), updated_at = now() WHERE id = $1`,
      [conversationId, question],
    );
    return rows.reverse().map((row) => ({ role: row.role, text: row.content }));
  });

  // "And for P2?" -> "How quickly does the IT service desk respond to a P2 ticket?"
  const searchQuestion = await searchQuestionFor(providers.rewriter, history, question);
  if (searchQuestion !== question) logger.debug({ question, searchQuestion }, 'Follow-up rewritten for search');

  let embedding: number[];
  try {
    // A question asked before in this workspace gets its embedding from Redis.
    embedding = await embedQuestion(providers.embedder, workspaceId, searchQuestion);
  } catch (err) {
    logger.error({ err }, 'Embedding the question failed');
    questionsTotal.inc({ outcome: 'error' });
    throw new AppError(503, 'AI_UNAVAILABLE', 'The search service is not available right now. Please try again.');
  }

  // With reranking on, search brings more candidates and the reranker keeps the best few.
  const reranking = providers.reranker !== null;
  const stopSearchTimer = searchSeconds.startTimer();
  const candidates = await searchChunks(
    workspaceId,
    { text: searchQuestion, embedding, embeddingModel: providers.embedder.modelName },
    reranking ? config.ai.rerankCandidates : config.ai.topK,
  );
  stopSearchTimer();
  const { sources, reranked, usage } = await rerankSources(providers.reranker, searchQuestion, candidates, {
    keep: config.ai.rerankTopK,
    minScore: config.ai.rerankMinScore,
    fallbackCount: config.ai.topK,
    timeoutMs: config.ai.rerankTimeoutMs,
  });
  return {
    workspaceId,
    conversationId,
    question,
    searchQuestion,
    history,
    sources,
    reranked,
    ...(usage && { rerankUsage: usage }),
    receivedAt,
  };
}

type Emit = (event: 'token' | 'done' | 'error', data: unknown) => void;

/**
 * Streams the answer through `emit`, then saves it. Never throws: once the
 * stream is open, failures are reported as an "error" event instead.
 */
export async function streamAnswer(prepared: PreparedQuestion, emit: Emit, signal: AbortSignal): Promise<void> {
  const started = Date.now();
  // The first words the user sees: how long did they wait for them?
  let firstToken = true;
  const emitToken = (text: string) => {
    if (firstToken) {
      firstToken = false;
      answerFirstTokenSeconds.observe(secondsSince(prepared.receivedAt));
    }
    emit('token', { text });
  };
  let answer = '';
  let usage: Usage | undefined;
  let status: Message['status'] = 'complete';
  const model = prepared.sources.length ? providers.chat.modelName : null;

  if (!prepared.sources.length) {
    answer = NOT_FOUND_ANSWER;
    emitToken(answer);
  } else {
    try {
      const turns: ChatTurn[] = [
        ...prepared.history,
        { role: 'user', text: buildQuestionTurn(prepared.question, prepared.sources) },
      ];
      for await (const chunk of providers.chat.stream({ system: SYSTEM_PROMPT, turns, signal })) {
        if (chunk.type === 'text') {
          answer += chunk.text;
          emitToken(chunk.text);
        } else {
          usage = chunk.usage;
        }
      }
    } catch (err) {
      if (!signal.aborted) {
        status = 'error';
        logger.error({ err, conversationId: prepared.conversationId }, 'The chat model failed while answering');
      }
    }
    if (signal.aborted) status = 'stopped';
  }

  const citations = parseCitations(answer, prepared.sources.length);
  let outcome: QuestionOutcome = status === 'complete' ? 'answered' : status;
  if (status === 'complete' && !prepared.sources.length) outcome = 'no_sources';
  else if (status === 'complete' && !citations.length) outcome = 'uncited';
  try {
    const { rows } = await withWorkspace(prepared.workspaceId, (client) =>
      client.query<MessageRow>(
        `INSERT INTO messages (conversation_id, workspace_id, role, content, status, sources, citations,
                               model, input_tokens, output_tokens, latency_ms)
         VALUES ($1, $2, 'assistant', $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id, role, content, status, sources, citations, created_at`,
        [
          prepared.conversationId,
          prepared.workspaceId,
          answer,
          status,
          JSON.stringify(prepared.sources),
          JSON.stringify(citations),
          model,
          usage?.inputTokens ?? null,
          usage?.outputTokens ?? null,
          Date.now() - started,
        ],
      ),
    );
    if (status === 'error') {
      emit('error', { code: 'AI_ERROR', message: "The answer couldn't be finished. Please try again." });
    } else if (status === 'complete') {
      emit('done', { message: toMessage(rows[0]!) });
    }
  } catch (err) {
    logger.error({ err, conversationId: prepared.conversationId }, 'Saving the answer failed');
    emit('error', { code: 'INTERNAL_ERROR', message: 'The answer could not be saved.' });
    outcome = 'error';
  }
  questionsTotal.inc({ outcome });
}
