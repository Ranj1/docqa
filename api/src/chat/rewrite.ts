/**
 * Follow-up questions, rewritten for search.
 *
 * "And for P2?" means nothing on its own, so searching for it finds the wrong
 * chunks. The answer model sees the earlier messages and copes, but search
 * doesn't. So before searching, a follow-up is turned into a question that
 * stands on its own: "How quickly does the IT service desk respond to a P2 ticket?"
 *
 * Only SEARCH uses the rewritten question. The answer model still gets the
 * user's own words plus the history, and the user's words are what is saved.
 */
import type { ChatModel, ChatTurn } from '../ai/chat.js';
import { config } from '../config/env.js';
import { describeError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

export interface QuestionRewriter {
  readonly name: string;
  /** `history` is oldest first and not empty; `question` is the new message. */
  rewrite(history: ChatTurn[], question: string, signal: AbortSignal): Promise<string>;
}

/** Off: search for the question exactly as typed. */
export class NoRewriter implements QuestionRewriter {
  readonly name = 'off';
  async rewrite(_history: ChatTurn[], question: string): Promise<string> {
    return question;
  }
}

/**
 * The cheap way, with no AI call: search for the previous question and the new
 * one together ("How long does my password have to be? How often do I have to
 * change it?"). Often good enough, and it's what tests and offline runs use.
 */
export class JoinRewriter implements QuestionRewriter {
  readonly name = 'join';
  async rewrite(history: ChatTurn[], question: string): Promise<string> {
    const previous = history.filter((turn) => turn.role === 'user').at(-1);
    return previous ? `${previous.text} ${question}` : question;
  }
}

export const REWRITE_PROMPT = `You rewrite the user's latest message as a question that can be understood on its own, for a document search.

Rules:
- Use the conversation only to fill in what the latest message leaves out, such as what "it", "that" or "and for Pune?" refers to.
- Keep the user's own words, names, numbers and codes exactly as written.
- Do not answer the question, and do not add facts that are not in the conversation.
- If the message is already clear on its own, return it unchanged.
- Reply with the rewritten question only, on one line.`;

/** Each earlier message is cut to this length: the rewrite needs the topic, not the whole answer. */
const MAX_TURN_CHARS = 600;
/** A sane length for a search question. Anything longer is a sign the model went wrong. */
const MAX_QUESTION_CHARS = 500;

/** The better way: one short call to the chat model. Costs a call, and about half a second. */
export class ModelRewriter implements QuestionRewriter {
  readonly name = 'model';
  constructor(private readonly model: ChatModel) {}

  async rewrite(history: ChatTurn[], question: string, signal: AbortSignal): Promise<string> {
    const conversation = history
      .map((turn) => `${turn.role === 'user' ? 'User' : 'Assistant'}: ${cut(turn.text, MAX_TURN_CHARS)}`)
      .join('\n');
    const prompt = `Conversation:\n${conversation}\n\nLatest message: ${question}\n\nStandalone question:`;

    let text = '';
    for await (const chunk of this.model.stream({ system: REWRITE_PROMPT, turns: [{ role: 'user', text: prompt }], signal })) {
      if (chunk.type === 'text') text += chunk.text;
    }
    return cleanRewrite(text) ?? question;
  }
}

/** First non-empty line, without quotes or a "Standalone question:" label. null if nothing usable is left. */
export function cleanRewrite(text: string): string | null {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return null;
  const cleaned = line
    .replace(/^(standalone question|question)\s*:\s*/i, '')
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .trim();
  if (!cleaned || cleaned.length > MAX_QUESTION_CHARS) return null;
  return cleaned;
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

export function buildRewriter(chat: ChatModel): QuestionRewriter {
  switch (config.ai.followupRewrite) {
    case 'off':
      return new NoRewriter();
    case 'join':
      return new JoinRewriter();
    case 'model':
      // The fake chat model can't rewrite, so offline runs join instead.
      return config.ai.chatProvider === 'fake' ? new JoinRewriter() : new ModelRewriter(chat);
  }
}

/**
 * The question to search for. A first question is used as it is. For a
 * follow-up, the rewriter runs with a time limit; if it fails or is slow, the
 * search uses the question as typed. A worse search is better than no answer.
 */
export async function searchQuestionFor(
  rewriter: QuestionRewriter,
  history: ChatTurn[],
  question: string,
  timeoutMs: number = config.ai.rewriteTimeoutMs,
): Promise<string> {
  if (history.length === 0) return question;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await rewriter.rewrite(history, question, signal);
  } catch (err) {
    // One readable line. Logging the whole error of an aborted call printed
    // a browser-style DOMException with 25 lines of constants.
    const reason = signal.aborted ? `took longer than ${timeoutMs} ms` : describeError(err);
    logger.warn({ rewriter: rewriter.name, reason }, 'Rewriting the follow-up question failed; searching for it as typed');
    return question;
  }
}
