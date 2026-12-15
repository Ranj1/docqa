import { describe, expect, it } from 'vitest';
import type { ChatModel, ChatRequest } from '../src/ai/chat.js';
import {
  applyScores,
  ModelReranker,
  parseScores,
  RERANK_PROMPT,
  rerankSources,
  type RelevanceScore,
  type Reranker,
} from '../src/chat/rerank.js';
import type { Source } from '../src/chat/retrieval.js';

const source = (n: number, content = `chunk ${n}`): Source => ({
  n,
  chunkId: `c${n}`,
  documentId: `d${n}`,
  fileName: `f${n}.txt`,
  pageStart: null,
  pageEnd: null,
  content,
  distance: 0.1 * n,
});
const candidates = [source(1), source(2), source(3), source(4)];
const scores = (pairs: Array<[number, RelevanceScore]>) => new Map(pairs);

describe("reading the reranker's reply", () => {
  it('reads a JSON list, even inside a code fence or with text around it', () => {
    const reply = 'Here you go:\n```json\n[{"id": 1, "score": 0}, {"id": "2", "score": "3"}]\n```';
    expect(parseScores(reply, 4)).toEqual(scores([[1, 0], [2, 3]]));
  });

  it('ignores ids that are not candidates', () => {
    expect(parseScores('[{"id": 9, "score": 3}, {"id": 2, "score": 1}]', 4)).toEqual(scores([[2, 1]]));
  });

  it('throws when the reply is not a list of scores, so the caller falls back to search order', () => {
    expect(() => parseScores('The best passage is 2.', 4)).toThrow();
    expect(() => parseScores('[{"id": 1, "score": 7}]', 4)).toThrow();
  });
});

describe('using the scores', () => {
  it('puts the best first, keeps search order on a tie, drops low scores and numbers them again', () => {
    const kept = applyScores(candidates, scores([[1, 2], [2, 3], [3, 0], [4, 2]]), { keep: 3, minScore: 2 });
    expect(kept.map((s) => s.chunkId)).toEqual(['c2', 'c1', 'c4']);
    expect(kept.map((s) => s.n)).toEqual([1, 2, 3]);
    expect(kept.map((s) => s.rerankScore)).toEqual([3, 2, 2]);
  });

  it('keeps at most `keep`, and counts a chunk without a score as 0', () => {
    expect(applyScores(candidates, scores([[3, 3], [4, 3]]), { keep: 1, minScore: 0 }).map((s) => s.chunkId)).toEqual(['c3']);
    expect(applyScores(candidates, scores([[3, 3]]), { keep: 4, minScore: 1 }).map((s) => s.chunkId)).toEqual(['c3']);
  });

  it('keeps nothing when no chunk scores high enough: the answer is "not found"', () => {
    expect(applyScores(candidates, scores([[1, 1], [2, 0]]), { keep: 4, minScore: 2 })).toEqual([]);
  });
});

describe('the model reranker', () => {
  class ScriptedModel implements ChatModel {
    readonly modelName = 'scripted';
    requests: ChatRequest[] = [];
    async *stream(request: ChatRequest) {
      this.requests.push(request);
      yield { type: 'text' as const, text: '[{"id": 1, "score": 3}, {"id": 2, "score": 0}]' };
      yield { type: 'usage' as const, usage: { inputTokens: 900, outputTokens: 20 } };
    }
  }

  it('sends every candidate with its number, asks for JSON at temperature 0, and reports token use', async () => {
    const model = new ScriptedModel();
    const result = await new ModelReranker(model).rerank('Who approves it?', [source(1, 'Managers approve.'), source(2, 'Lunch is at 1.')], new AbortController().signal);

    expect(result.scores).toEqual(scores([[1, 3], [2, 0]]));
    expect(result.usage).toEqual({ inputTokens: 900, outputTokens: 20 });
    const request = model.requests[0]!;
    expect(request).toMatchObject({ system: RERANK_PROMPT, temperature: 0, json: true });
    expect(request.turns[0]!.text).toContain('Question: Who approves it?');
    expect(request.turns[0]!.text).toContain('<passage id="1">\nManagers approve.\n</passage>');
    expect(request.turns[0]!.text).toContain('<passage id="2">\nLunch is at 1.\n</passage>');
  });
});

describe('reranking with a safety net', () => {
  const options = { keep: 2, minScore: 2, fallbackCount: 3, timeoutMs: 5000 };
  const failing: Reranker = {
    name: 'failing',
    rerank: async () => {
      throw new Error('quota exceeded');
    },
  };
  const slow: Reranker = {
    name: 'slow',
    rerank: (_q, _c, signal) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
  };

  it("uses the reranker's choice when it works", async () => {
    const good: Reranker = { name: 'good', rerank: async () => ({ scores: scores([[4, 3], [1, 2]]) }) };
    const result = await rerankSources(good, 'q', candidates, options);
    expect(result.reranked).toBe(true);
    expect(result.sources.map((s) => s.chunkId)).toEqual(['c4', 'c1']);
  });

  it("falls back to search's top chunks when the reranker fails", async () => {
    const result = await rerankSources(failing, 'q', candidates, options);
    expect(result).toMatchObject({ reranked: false });
    expect(result.sources.map((s) => s.chunkId)).toEqual(['c1', 'c2', 'c3']);
  });

  it("falls back to search's top chunks when the reranker is too slow", async () => {
    const started = Date.now();
    const result = await rerankSources(slow, 'q', candidates, { ...options, timeoutMs: 50 });
    expect(result.reranked).toBe(false);
    expect(result.sources).toHaveLength(3);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("uses search's top chunks when reranking is off", async () => {
    const result = await rerankSources(null, 'q', candidates, options);
    expect(result).toMatchObject({ reranked: false });
    expect(result.sources).toHaveLength(3);
  });
});
