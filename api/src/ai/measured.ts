/**
 * Wrappers that time and count every AI call, without changing the code
 * that makes the calls (the "decorator" pattern): a MeasuredChatModel is a
 * ChatModel too, so the answer, rewrite and rerank code use it as before.
 */
import { aiFirstTokenSeconds, aiRequests, aiSeconds, aiTokens, secondsSince } from '../lib/metrics.js';
import type { ChatChunk, ChatModel, ChatRequest } from './chat.js';
import type { QueryEmbedder } from './embeddings.js';

/** What a call is for. One chat model serves three purposes, so this tells them apart. */
export type Purpose = 'answer' | 'rewrite' | 'rerank' | 'question';

type Outcome = 'ok' | 'error' | 'timeout' | 'stopped';

/** AbortSignal.timeout() means "too slow"; any other abort means the user left. */
function failedOutcome(signal: AbortSignal | undefined): Outcome {
  if (!signal?.aborted) return 'error';
  return signal.reason instanceof Error && signal.reason.name === 'TimeoutError' ? 'timeout' : 'stopped';
}

export class MeasuredChatModel implements ChatModel {
  constructor(
    private readonly inner: ChatModel,
    private readonly purpose: Purpose,
  ) {}

  get modelName(): string {
    return this.inner.modelName;
  }

  async *stream(request: ChatRequest): AsyncIterable<ChatChunk> {
    const labels = { purpose: this.purpose, model: this.inner.modelName };
    const started = performance.now();
    let sawText = false;
    let outcome: Outcome = 'ok';
    try {
      for await (const chunk of this.inner.stream(request)) {
        if (chunk.type === 'text' && !sawText) {
          sawText = true;
          aiFirstTokenSeconds.observe(labels, secondsSince(started));
        } else if (chunk.type === 'usage') {
          aiTokens.inc({ ...labels, direction: 'input' }, chunk.usage.inputTokens);
          aiTokens.inc({ ...labels, direction: 'output' }, chunk.usage.outputTokens);
        }
        yield chunk;
      }
      // Some models end quietly when stopped, without an error.
      if (request.signal?.aborted) outcome = failedOutcome(request.signal);
    } catch (err) {
      outcome = failedOutcome(request.signal);
      throw err;
    } finally {
      // Runs however the call ends: finished, failed, or the caller stopped reading.
      aiRequests.inc({ ...labels, outcome });
      aiSeconds.observe(labels, secondsSince(started));
    }
  }
}

export class MeasuredEmbedder implements QueryEmbedder {
  constructor(
    private readonly inner: QueryEmbedder,
    private readonly purpose: Purpose,
  ) {}

  get modelName(): string {
    return this.inner.modelName;
  }

  async embedQuery(text: string, signal?: AbortSignal): Promise<number[]> {
    const labels = { purpose: this.purpose, model: this.inner.modelName };
    const started = performance.now();
    let outcome: Outcome = 'ok';
    try {
      return await this.inner.embedQuery(text, signal);
    } catch (err) {
      outcome = failedOutcome(signal);
      throw err;
    } finally {
      aiRequests.inc({ ...labels, outcome });
      aiSeconds.observe(labels, secondsSince(started));
    }
  }
}
