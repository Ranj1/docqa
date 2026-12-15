import { buildReranker, type Reranker } from '../chat/rerank.js';
import { buildRewriter, type QuestionRewriter } from '../chat/rewrite.js';
import { buildChatModel, type ChatModel } from './chat.js';
import { buildQueryEmbedder, type QueryEmbedder } from './embeddings.js';

/**
 * The AI providers the app uses, chosen from settings at startup.
 * Tests can swap one out (for example, a chat model that fails on purpose).
 */
const chat = buildChatModel();

export const providers: {
  embedder: QueryEmbedder;
  chat: ChatModel;
  rewriter: QuestionRewriter;
  /** null = reranking is off. */
  reranker: Reranker | null;
} = {
  embedder: buildQueryEmbedder(),
  chat,
  rewriter: buildRewriter(chat),
  reranker: buildReranker(chat),
};
