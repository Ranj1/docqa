/**
 * Reranking: a second, closer look at the chunks search found.
 *
 * Search is fast but rough: it compares a question with each chunk by meaning
 * (vectors) and by words (keywords), without reading the chunk properly. A
 * reranker READS the question and each candidate together and scores how well
 * the chunk answers it. That is slower, so it only looks at search's top few.
 *
 * Two things come from the scores:
 * 1. Better order, and fewer chunks: only the best few go to the answer model.
 * 2. A real "not found": when no chunk scores high enough, the answer is "I
 *    couldn't find this" without calling the answer model at all. (A raw
 *    vector distance can't do this: in the eval, unanswerable questions had
 *    distances as good as answerable ones. A score that means "answers it" can.)
 *
 * Here the reranker is the chat model, asked to score every candidate in one
 * call. Production systems often use a smaller "cross-encoder" model made just
 * for this, which is faster and cheaper; only ModelReranker would change.
 */
import { z } from 'zod';
import type { ChatModel, Usage } from '../ai/chat.js';
import { config } from '../config/env.js';
import { describeError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import type { Source } from './retrieval.js';

/** 3 = answers the question, 2 = partly answers it, 1 = same topic only, 0 = unrelated. */
export type RelevanceScore = 0 | 1 | 2 | 3;

export interface RerankResult {
  /** One score per candidate, by its number [n]. */
  scores: Map<number, RelevanceScore>;
  /** Tokens the reranking call used, so the eval can count its cost. */
  usage?: Usage;
}

export interface Reranker {
  readonly name: string;
  rerank(question: string, candidates: Source[], signal: AbortSignal): Promise<RerankResult>;
}

export const RERANK_PROMPT = `You judge how well each passage answers a question, for a document search.

Score every passage:
3 = it contains the answer to the question
2 = it contains part of the answer, or facts needed to answer
1 = same topic, but it does not help answer the question
0 = unrelated

Judge only from the passage's text. Do not answer the question.
Reply with JSON only, one entry per passage: [{"id": 1, "score": 3}, ...]`;

const replySchema = z.array(z.object({ id: z.coerce.number().int(), score: z.coerce.number().int().min(0).max(3) }));

/**
 * Reads the model's reply. Even in JSON mode a model may wrap the JSON in
 * text or a code fence, so this takes everything from the first "[" to the
 * last "]". Throws if the reply isn't a list of {id, score}.
 */
export function parseScores(reply: string, candidates: number): Map<number, RelevanceScore> {
  const start = reply.indexOf('[');
  const end = reply.lastIndexOf(']');
  if (start === -1 || end < start) throw new Error('The reranker reply has no JSON list');
  const entries = replySchema.parse(JSON.parse(reply.slice(start, end + 1)));
  const scores = new Map<number, RelevanceScore>();
  for (const { id, score } of entries) {
    if (id >= 1 && id <= candidates) scores.set(id, score as RelevanceScore);
  }
  return scores;
}

/** The chat model, asked to score all candidates in one call. */
export class ModelReranker implements Reranker {
  readonly name = 'model';
  constructor(private readonly model: ChatModel) {}

  async rerank(question: string, candidates: Source[], signal: AbortSignal): Promise<RerankResult> {
    const passages = candidates.map((s) => `<passage id="${s.n}">\n${s.content}\n</passage>`).join('\n\n');
    const prompt = `Question: ${question}\n\nPassages:\n${passages}`;

    let reply = '';
    let usage: Usage | undefined;
    const request = { system: RERANK_PROMPT, turns: [{ role: 'user' as const, text: prompt }], signal, temperature: 0, json: true };
    for await (const chunk of this.model.stream(request)) {
      if (chunk.type === 'text') reply += chunk.text;
      else usage = chunk.usage;
    }
    return { scores: parseScores(reply, candidates.length), ...(usage && { usage }) };
  }
}

/**
 * For tests and offline runs (the fake chat model can't judge): the share of
 * the question's words that appear in the passage, as a 0–3 score.
 */
export class WordOverlapReranker implements Reranker {
  readonly name = 'words';
  async rerank(question: string, candidates: Source[]): Promise<RerankResult> {
    const words = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
    const asked = words(question);
    const scores = new Map<number, RelevanceScore>();
    for (const source of candidates) {
      const found = words(source.content);
      const share = asked.size ? [...asked].filter((w) => found.has(w)).length / asked.size : 0;
      scores.set(source.n, share >= 0.75 ? 3 : share >= 0.5 ? 2 : share >= 0.25 ? 1 : 0);
    }
    return { scores };
  }
}

/** null = reranking is off. */
export function buildReranker(chat: ChatModel): Reranker | null {
  if (config.ai.rerank === 'off') return null;
  return config.ai.chatProvider === 'fake' ? new WordOverlapReranker() : new ModelReranker(chat);
}

export interface RerankOptions {
  /** At most this many chunks go to the answer model. */
  keep: number;
  /** Chunks scoring below this are dropped. */
  minScore: number;
}

/**
 * Best score first; on a tie, search's order. Drops chunks under minScore and
 * keeps at most `keep`, numbered again [1], [2], ... for the answer prompt.
 * A candidate the reranker didn't score counts as 0.
 */
export function applyScores(candidates: Source[], scores: Map<number, RelevanceScore>, options: RerankOptions): Source[] {
  return candidates
    .map((source) => ({ source, score: scores.get(source.n) ?? 0 }))
    .filter(({ score }) => score >= options.minScore)
    .sort((a, b) => b.score - a.score || a.source.n - b.source.n)
    .slice(0, options.keep)
    .map(({ source, score }, i) => ({ ...source, n: i + 1, rerankScore: score }));
}

export interface Reranked {
  sources: Source[];
  /** false when reranking is off, or failed and search's order was used. */
  reranked: boolean;
  usage?: Usage;
}

/**
 * Reranks search's candidates. If the reranker fails or is too slow, the
 * answer uses search's own top chunks instead: a little less precise, but the
 * user still gets an answer.
 */
export async function rerankSources(
  reranker: Reranker | null,
  question: string,
  candidates: Source[],
  options: RerankOptions & { fallbackCount: number; timeoutMs: number },
): Promise<Reranked> {
  const fallback = { sources: candidates.slice(0, options.fallbackCount), reranked: false };
  if (!reranker || candidates.length === 0) return fallback;

  const signal = AbortSignal.timeout(options.timeoutMs);
  try {
    const { scores, usage } = await reranker.rerank(question, candidates, signal);
    return { sources: applyScores(candidates, scores, options), reranked: true, ...(usage && { usage }) };
  } catch (err) {
    const reason = signal.aborted ? `took longer than ${options.timeoutMs} ms` : describeError(err);
    logger.warn({ reranker: reranker.name, reason }, "Reranking failed; using search's own order");
    return fallback;
  }
}
