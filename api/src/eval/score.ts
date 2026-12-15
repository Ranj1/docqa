/**
 * Scoring for the evaluation set (api/eval/questions.json).
 *
 * Plain checks, no AI judge: every run gives the same score for the same
 * answers, it costs nothing, and anyone can see why a question failed.
 *
 * Two things are measured separately, because they fail for different reasons:
 * - Search: did the chunk that holds the answer come back, and how high?
 * - Answer: does it contain the key facts, and cite the right source?
 */
import type { Source } from '../chat/retrieval.js';

export type QuestionType = 'fact' | 'exact' | 'followup' | 'switch' | 'not-found';

export interface Expected {
  file: string;
  /** Only for PDFs: the page the answer is on. */
  page?: number;
  /**
   * A short phrase copied exactly from the document, next to the answer.
   * A long file is split into several chunks; only a chunk that contains
   * this phrase counts as the right source.
   */
  evidence: string;
  /** Every fact must appear in the answer. Each fact lists the spellings we accept. */
  answerIncludes: string[][];
}

export interface EvalQuestion {
  id: string;
  type: QuestionType;
  question: string;
  /** Asked first, in the same conversation (for follow-up questions). */
  history?: string[];
  /** Missing for "not-found" questions: the documents don't answer them. */
  expected?: Expected;
}

export interface EvalAnswer {
  /** What search looked for (differs from the question for a rewritten follow-up). */
  searchQuestion?: string;
  sources: Source[];
  /** true when the reranker chose the sources; false when it failed and search's order was used. */
  reranked?: boolean;
  /** Input tokens of the reranking call (its output is a few short scores). */
  rerankInputTokens?: number;
  answer: string;
  citations: number[];
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
}

export interface QuestionScore {
  id: string;
  type: QuestionType;
  /** Position (1 = first) of the first chunk that holds the answer. null = not found, or not-found question. */
  rank: number | null;
  factsFound: number;
  factsTotal: number;
  /** The answer cites at least one chunk that holds the answer. */
  citedRight: boolean;
  /** The answer says it couldn't find the answer. */
  saidNotFound: boolean;
  /** Answerable: all facts + a right citation. Not-found: said so. */
  correct: boolean;
  /** Distance of the best match (0 = same meaning). Helps pick a threshold later. */
  topDistance: number | null;
}

/** Lower case, one kind of dash and apostrophe, single spaces: so "5,000" and "Rs. 5,000" compare simply. */
export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‐-―−]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ');
}

export function hasFact(answer: string, spellings: string[]): boolean {
  const text = normalize(answer);
  return spellings.some((s) => text.includes(normalize(s)));
}

/** The model is told to say "I couldn't find this in your documents"; the API's own fallback says "I couldn't find anything". */
export function saysNotFound(answer: string): boolean {
  return /\b(couldn't|could not|can't|cannot) find\b/.test(normalize(answer));
}

/**
 * The right file, the right page (PDFs only) and the evidence phrase in the
 * chunk's text. Checking only the file was too generous: when a file has
 * several chunks, a chunk without the answer still counted as a hit.
 */
export function isRightSource(source: Pick<Source, 'fileName' | 'pageStart' | 'pageEnd' | 'content'>, expected: Expected): boolean {
  if (source.fileName !== expected.file) return false;
  if (!normalize(source.content).includes(normalize(expected.evidence))) return false;
  if (expected.page === undefined) return true;
  if (source.pageStart === null) return false;
  return source.pageStart <= expected.page && expected.page <= (source.pageEnd ?? source.pageStart);
}

export function scoreQuestion(q: EvalQuestion, a: EvalAnswer): QuestionScore {
  const saidNotFound = saysNotFound(a.answer);
  const topDistance = a.sources[0]?.distance ?? null;
  const base = { id: q.id, type: q.type, saidNotFound, topDistance };

  if (!q.expected) {
    return { ...base, rank: null, factsFound: 0, factsTotal: 0, citedRight: false, correct: saidNotFound };
  }
  const expected = q.expected;
  const index = a.sources.findIndex((s) => isRightSource(s, expected));
  const factsFound = expected.answerIncludes.filter((spellings) => hasFact(a.answer, spellings)).length;
  const factsTotal = expected.answerIncludes.length;
  const citedRight = a.citations.some((n) => {
    const source = a.sources[n - 1];
    return source !== undefined && isRightSource(source, expected);
  });
  return {
    ...base,
    rank: index === -1 ? null : index + 1,
    factsFound,
    factsTotal,
    citedRight,
    correct: factsFound === factsTotal && citedRight,
  };
}

export interface GroupSummary {
  questions: number;
  /** Search, answerable questions only. Share of questions with the right source in the top 1, 3 and 8. */
  hitAt1: number | null;
  hitAt3: number | null;
  hitAt8: number | null;
  /** Mean reciprocal rank: 1 if the right source is always first, 0.5 if always second, 0 if never found. */
  mrr: number | null;
  /** Share of questions answered correctly (for not-found: share that said so). */
  correct: number;
  /** Answerable questions where the model wrongly said it couldn't find the answer. */
  falseNotFound: number;
}

const share = (part: number, whole: number) => (whole === 0 ? 0 : part / whole);

export function summarize(scores: QuestionScore[]): GroupSummary {
  const answerable = scores.filter((s) => s.type !== 'not-found');
  const hits = (k: number) => share(answerable.filter((s) => s.rank !== null && s.rank <= k).length, answerable.length);
  const searchable = answerable.length > 0;
  return {
    questions: scores.length,
    hitAt1: searchable ? hits(1) : null,
    hitAt3: searchable ? hits(3) : null,
    hitAt8: searchable ? hits(8) : null,
    mrr: searchable ? share(answerable.reduce((sum, s) => sum + (s.rank ? 1 / s.rank : 0), 0), answerable.length) : null,
    correct: share(scores.filter((s) => s.correct).length, scores.length),
    falseNotFound: answerable.filter((s) => s.saidNotFound).length,
  };
}

export const QUESTION_TYPES: QuestionType[] = ['fact', 'exact', 'followup', 'switch', 'not-found'];

/** One summary per question type, plus "all". */
export function summarizeByType(scores: QuestionScore[]): Record<QuestionType | 'all', GroupSummary> {
  const byType = Object.fromEntries(
    QUESTION_TYPES.map((type) => [type, summarize(scores.filter((s) => s.type === type))]),
  ) as Record<QuestionType, GroupSummary>;
  return { ...byType, all: summarize(scores) };
}
