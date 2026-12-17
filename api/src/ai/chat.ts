/**
 * The model that writes answers. The rest of the app only sees ChatModel,
 * so moving from Gemini to Claude or another provider means one new class here.
 */
import { config } from '../config/env.js';
import { sleep } from '../lib/sleep.js';
import { gemini } from './gemini.js';

export interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface ChatRequest {
  system: string;
  turns: ChatTurn[]; // oldest first; the last one is the new question
  signal?: AbortSignal; // stops generation when the user leaves
  /** 0 = always the same reply for the same input (for judging). Default 0.2. */
  temperature?: number;
  /** Ask for JSON only (Gemini's "JSON mode"), for replies that code reads. */
  json?: boolean;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

/** A streamed answer: text pieces as they arrive, then (maybe) token usage. */
export type ChatChunk = { type: 'text'; text: string } | { type: 'usage'; usage: Usage };

export interface ChatModel {
  readonly modelName: string;
  stream(request: ChatRequest): AsyncIterable<ChatChunk>;
}

export class GeminiChatModel implements ChatModel {
  constructor(
    readonly modelName: string,
    private readonly maxOutputTokens: number,
  ) {}

  async *stream(request: ChatRequest): AsyncIterable<ChatChunk> {
    const response = await gemini().models.generateContentStream({
      model: this.modelName,
      // Gemini calls the assistant "model".
      contents: request.turns.map((turn) => ({
        role: turn.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: turn.text }],
      })),
      config: {
        systemInstruction: request.system,
        // Low temperature: stick closely to the sources instead of being creative.
        temperature: request.temperature ?? 0.2,
        maxOutputTokens: this.maxOutputTokens,
        ...(request.json && { responseMimeType: 'application/json' }),
        ...(request.signal && { abortSignal: request.signal }),
      },
    });

    let usage: Usage | undefined;
    for await (const chunk of response) {
      const text = chunk.text;
      if (text) yield { type: 'text', text };
      if (chunk.usageMetadata) {
        usage = {
          inputTokens: chunk.usageMetadata.promptTokenCount ?? 0,
          outputTokens: chunk.usageMetadata.candidatesTokenCount ?? 0,
        };
      }
    }
    if (usage) yield { type: 'usage', usage };
  }
}

/**
 * A fake model for tests and offline work. It "answers" with the start of
 * the first source and cites it, streamed word by word like a real model.
 *
 * delayMs (FAKE_CHAT_DELAY_MS, for load tests): wait this long before the
 * first word, then send the words 20 ms apart, as a real model takes time.
 */
export class FakeChatModel implements ChatModel {
  readonly modelName = 'fake-chat';

  constructor(private readonly delayMs = 0) {}

  async *stream(request: ChatRequest): AsyncIterable<ChatChunk> {
    const question = request.turns.at(-1)?.text ?? '';
    const firstSource = /<source id="1"[^>]*>\n([\s\S]*?)\n<\/source>/.exec(question)?.[1];
    const answer = firstSource
      ? `According to your documents: ${firstSource.split(/(?<=[.!?])\s/)[0]?.trim()} [1]`
      : "I couldn't find this in your documents.";

    await sleep(this.delayMs, request.signal);
    for (const word of answer.split(/(?<= )/)) {
      if (request.signal?.aborted) return;
      yield { type: 'text', text: word };
      if (this.delayMs) await sleep(20, request.signal);
    }
    yield { type: 'usage', usage: { inputTokens: Math.ceil(question.length / 4), outputTokens: Math.ceil(answer.length / 4) } };
  }
}

export function buildChatModel(): ChatModel {
  return config.ai.chatProvider === 'fake'
    ? new FakeChatModel(config.ai.fakeChatDelayMs)
    : new GeminiChatModel(config.ai.chatModel, config.ai.chatMaxOutputTokens);
}
