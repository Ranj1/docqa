/**
 * Turns a question into a vector, the same way the worker turned document chunks into vectors.
 *
 * The two sides MUST use the same model, size and settings. Documents are
 * embedded as RETRIEVAL_DOCUMENT and questions as RETRIEVAL_QUERY: Gemini
 * tunes each side for its job, so a short question lands near the passage
 * that answers it.
 */
import { config } from '../config/env.js';
import { sleep } from '../lib/sleep.js';
import { gemini } from './gemini.js';

export interface QueryEmbedder {
  /** Saved with every chunk; search only compares vectors from the same model. */
  readonly modelName: string;
  embedQuery(text: string, signal?: AbortSignal): Promise<number[]>;
}

/** Scales a vector to length 1, as the worker does, so all stored vectors compare the same way. */
export function normalize(vector: number[]): number[] {
  const length = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
  return length ? vector.map((x) => x / length) : vector;
}

export class GeminiQueryEmbedder implements QueryEmbedder {
  constructor(
    readonly modelName: string,
    private readonly dimensions: number,
  ) {}

  async embedQuery(text: string, signal?: AbortSignal): Promise<number[]> {
    const response = await gemini().models.embedContent({
      model: this.modelName,
      contents: [text],
      config: {
        taskType: 'RETRIEVAL_QUERY',
        outputDimensionality: this.dimensions,
        ...(signal && { abortSignal: signal }),
      },
    });
    const values = response.embeddings?.[0]?.values;
    if (!values || values.length !== this.dimensions) {
      throw new Error(`Gemini returned ${values?.length ?? 0} numbers, expected ${this.dimensions}`);
    }
    return normalize(values);
  }
}

// Common words that carry no meaning for search. Same list as the worker's.
const STOPWORDS = new Set(
  'a an and are as at be by for from has have how i in is it of on or that the this to was what when where which who why will with you your'.split(
    ' ',
  ),
);

/**
 * A fake embedding for tests and offline work: the "hashing trick".
 * Each word is hashed to one of 768 positions and counted, so texts that
 * share words get similar vectors. It understands no meaning ("refund" and
 * "money back" don't match), but keyword search works without any network.
 * The worker uses exactly the same algorithm, so the two sides agree.
 */
export class HashingEmbedder implements QueryEmbedder {
  readonly modelName = 'fake-hashing-v1';

  /** delayMs (FAKE_EMBEDDING_DELAY_MS, for load tests): wait like a real API call. */
  constructor(
    private readonly dimensions = 768,
    private readonly delayMs = 0,
  ) {}

  async embedQuery(text: string, signal?: AbortSignal): Promise<number[]> {
    await sleep(this.delayMs, signal);
    return this.embed(text);
  }

  embed(text: string): number[] {
    const vector: number[] = Array.from({ length: this.dimensions }, () => 0);
    const words = wordsOf(text);
    for (const word of words) {
      vector[fnv1a(word) % this.dimensions]! += 1;
    }
    if (words.length === 0) vector[0] = 1; // a text with no words still needs a direction
    return normalize(vector);
  }
}

export function wordsOf(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !STOPWORDS.has(word));
}

/** FNV-1a: a tiny, well-known hash. Written the same way in Python, byte for byte. */
export function fnv1a(word: string): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(word)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

export function buildQueryEmbedder(): QueryEmbedder {
  return config.ai.embeddingProvider === 'fake'
    ? new HashingEmbedder(config.ai.embeddingDimensions, config.ai.fakeEmbeddingDelayMs)
    : new GeminiQueryEmbedder(config.ai.embeddingModel, config.ai.embeddingDimensions);
}
