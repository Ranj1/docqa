import { describe, expect, it } from 'vitest';
import type { ChatModel, ChatRequest, ChatTurn } from '../src/ai/chat.js';
import {
  cleanRewrite,
  JoinRewriter,
  ModelRewriter,
  REWRITE_PROMPT,
  searchQuestionFor,
  type QuestionRewriter,
} from '../src/chat/rewrite.js';

const history: ChatTurn[] = [
  { role: 'user', text: 'How quickly does the IT service desk respond to a P1 ticket?' },
  { role: 'assistant', text: 'Within 15 minutes [1].' },
];

/** A chat model that replies with fixed text and remembers what it was asked. */
class ScriptedModel implements ChatModel {
  readonly modelName = 'scripted';
  requests: ChatRequest[] = [];
  constructor(private readonly reply: string) {}
  async *stream(request: ChatRequest) {
    this.requests.push(request);
    yield { type: 'text' as const, text: this.reply };
  }
}

describe('rewriting a follow-up question', () => {
  it('asks the model with the rewrite prompt and the conversation, and keeps only the question', async () => {
    const model = new ScriptedModel('Standalone question: "How quickly does the IT service desk respond to a P2 ticket?"\n');
    const rewritten = await new ModelRewriter(model).rewrite(history, 'And for P2?', new AbortController().signal);

    expect(rewritten).toBe('How quickly does the IT service desk respond to a P2 ticket?');
    const request = model.requests[0]!;
    expect(request.system).toBe(REWRITE_PROMPT);
    expect(request.turns).toHaveLength(1);
    expect(request.turns[0]!.text).toContain('User: How quickly does the IT service desk respond to a P1 ticket?');
    expect(request.turns[0]!.text).toContain('Assistant: Within 15 minutes [1].');
    expect(request.turns[0]!.text).toContain('Latest message: And for P2?');
  });

  it('cuts long earlier answers: the rewrite needs the topic, not the whole answer', async () => {
    const model = new ScriptedModel('Who approves a second monitor?');
    const long: ChatTurn[] = [{ role: 'user', text: 'Can I get a second monitor?' }, { role: 'assistant', text: 'x'.repeat(5000) }];
    await new ModelRewriter(model).rewrite(long, 'Who approves it?', new AbortController().signal);
    expect(model.requests[0]!.turns[0]!.text.length).toBeLessThan(1000);
  });

  it('keeps the question as typed when the model returns nothing usable', async () => {
    const rewriter = new ModelRewriter(new ScriptedModel('   \n'));
    expect(await rewriter.rewrite(history, 'And for P2?', new AbortController().signal)).toBe('And for P2?');
  });

  it('cleans the reply: first line, no label or quotes, nothing absurdly long', () => {
    expect(cleanRewrite('\n  “What is the P2 response time?”  \nBecause the user asked...')).toBe('What is the P2 response time?');
    expect(cleanRewrite('Question: Who approves it?')).toBe('Who approves it?');
    expect(cleanRewrite('')).toBeNull();
    expect(cleanRewrite('""')).toBeNull();
    expect(cleanRewrite('word '.repeat(200))).toBeNull();
  });

  it('the join rewriter adds the previous question, with no AI call', async () => {
    const joined = await new JoinRewriter().rewrite(history, 'And for P2?');
    expect(joined).toBe('How quickly does the IT service desk respond to a P1 ticket? And for P2?');
  });
});

describe('choosing the question to search for', () => {
  const failing: QuestionRewriter = {
    name: 'failing',
    rewrite: async () => {
      throw new Error('quota exceeded');
    },
  };
  /** Never answers; only stops when the time limit aborts it. */
  const slow: QuestionRewriter = {
    name: 'slow',
    rewrite: (_h, _q, signal) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
  };

  it('uses a first question as it is, without calling the rewriter', async () => {
    expect(await searchQuestionFor(failing, [], 'How long do refunds take?')).toBe('How long do refunds take?');
  });

  it('searches for the question as typed when the rewriter fails', async () => {
    expect(await searchQuestionFor(failing, history, 'And for P2?')).toBe('And for P2?');
  });

  it('searches for the question as typed when the rewriter is too slow', async () => {
    const started = Date.now();
    expect(await searchQuestionFor(slow, history, 'And for P2?', 50)).toBe('And for P2?');
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
