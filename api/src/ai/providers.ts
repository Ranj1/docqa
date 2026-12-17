import { buildReranker, type Reranker } from '../chat/rerank.js';
import { buildRewriter, type QuestionRewriter } from '../chat/rewrite.js';
import { buildChatModel, type ChatModel } from './chat.js';
import { buildQueryEmbedder, type QueryEmbedder } from './embeddings.js';
import { MeasuredChatModel, MeasuredEmbedder } from './measured.js';

/**
 * The AI providers the app uses, chosen from settings at startup.
 * Tests can swap one out (for example, a chat model that fails on purpose).
 *
 * Each one is wrapped so its calls show up in /metrics. One chat model does
 * three jobs, and each job gets its own wrapper, so the numbers say which
 * job was slow or expensive.
 */
const chat = buildChatModel();

export const providers: {
  embedder: QueryEmbedder;
  chat: ChatModel;
  rewriter: QuestionRewriter;
  /** null = reranking is off. */
  reranker: Reranker | null;
} = {
  embedder: new MeasuredEmbedder(buildQueryEmbedder(), 'question'),
  chat: new MeasuredChatModel(chat, 'answer'),
  rewriter: buildRewriter(new MeasuredChatModel(chat, 'rewrite')),
  reranker: buildReranker(new MeasuredChatModel(chat, 'rerank')),
};
