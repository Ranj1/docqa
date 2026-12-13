import { buildChatModel, type ChatModel } from './chat.js';
import { buildQueryEmbedder, type QueryEmbedder } from './embeddings.js';

/**
 * The AI providers the app uses, chosen from settings at startup.
 * Tests can swap one out (for example, a chat model that fails on purpose).
 */
export const providers: { embedder: QueryEmbedder; chat: ChatModel } = {
  embedder: buildQueryEmbedder(),
  chat: buildChatModel(),
};
