import { describe, expect, it } from 'vitest';
import { NOT_FOUND_ANSWER } from '../src/chat/prompt.js';
import type { Source } from '../src/chat/retrieval.js';
import { formatReport, type QuestionResult, type RunResult } from '../src/eval/report.js';
import { saysNotFound, scoreQuestion, summarize, summarizeByType, type EvalAnswer, type EvalQuestion } from '../src/eval/score.js';

function source(n: number, fileName: string, pageStart: number | null = null, pageEnd = pageStart, content = '...'): Source {
  return { n, chunkId: `c${n}`, documentId: `d${n}`, fileName, pageStart, pageEnd, content, distance: 0.1 * n };
}

const HOTEL_TABLE = 'Tier 1  Mumbai, Pune   Rs. 6,000';

const answer = (sources: Source[], text: string, citations: number[]): EvalAnswer => ({
  sources,
  answer: text,
  citations,
  latencyMs: 1000,
  inputTokens: 100,
  outputTokens: 20,
});

const hotel: EvalQuestion = {
  id: 'hotel-pune',
  type: 'fact',
  question: 'What is the hotel limit per night in Pune?',
  expected: { file: 'expense.pdf', page: 2, evidence: 'Mumbai, Pune Rs. 6,000', answerIncludes: [['6,000', '6000']] },
};

describe('scoring one question', () => {
  it('finds the rank of the right file and page, even in a chunk that spans pages', () => {
    const sources = [source(1, 'faq.txt'), source(2, 'expense.pdf', 1, 1, HOTEL_TABLE), source(3, 'expense.pdf', 1, 2, HOTEL_TABLE)];
    const score = scoreQuestion(hotel, answer(sources, 'Up to Rs. 6,000 per night [3].', [3]));
    expect(score).toMatchObject({ rank: 3, factsFound: 1, citedRight: true, correct: true });
  });

  it('counts only a chunk that contains the evidence, not just any chunk from the right file', () => {
    const q: EvalQuestion = {
      id: 'ext',
      type: 'exact',
      question: 'What is extension 4460 for?',
      expected: { file: 'vendor.docx', evidence: 'extension 4460', answerIncludes: [['ap helpdesk']] },
    };
    const sources = [
      source(1, 'vendor.docx', null, null, '1. Purpose ... 5. Approval'),
      source(2, 'faq.txt', null, null, 'Call extension 4460.'), // right words, wrong file
      source(3, 'vendor.docx', null, null, 'Contact the AP helpdesk at\nextension   4460.'),
    ];
    const score = scoreQuestion(q, answer(sources, 'It is the AP helpdesk [1].', [1]));
    expect(score).toMatchObject({ rank: 3, factsFound: 1, citedRight: false, correct: false });
    expect(scoreQuestion(q, answer(sources, 'It is the AP helpdesk [3].', [3])).correct).toBe(true);
  });

  it('is not correct when the citation points to the wrong source, even with the right facts', () => {
    const sources = [source(1, 'faq.txt'), source(2, 'expense.pdf', 2, 2, HOTEL_TABLE)];
    const score = scoreQuestion(hotel, answer(sources, 'Rs. 6000 per night [1].', [1]));
    expect(score).toMatchObject({ rank: 2, factsFound: 1, citedRight: false, correct: false });
  });

  it('needs every fact, and accepts any listed spelling, in any letter case', () => {
    const q: EvalQuestion = {
      id: 'days',
      type: 'fact',
      question: 'Which days?',
      expected: { file: 'vendor.docx', evidence: 'Tuesday and Friday', answerIncludes: [['tuesday'], ['friday']] },
    };
    const sources = [source(1, 'vendor.docx', null, null, 'Payment runs happen every Tuesday and Friday.')];
    expect(scoreQuestion(q, answer(sources, 'Every Tuesday [1].', [1])).correct).toBe(false);
    expect(scoreQuestion(q, answer(sources, 'Every TUESDAY and Friday [1].', [1])).correct).toBe(true);
  });

  it('marks a not-found question correct only when the answer says it could not find it', () => {
    const q: EvalQuestion = { id: 'bonus', type: 'not-found', question: 'How is the bonus calculated?' };
    const sources = [source(1, 'leave.md')];
    expect(scoreQuestion(q, answer(sources, "I couldn’t find this in your documents.", [])).correct).toBe(true);
    expect(scoreQuestion(q, answer([], NOT_FOUND_ANSWER, [])).correct).toBe(true);
    expect(scoreQuestion(q, answer(sources, 'The bonus is 10% of salary [1].', [1])).correct).toBe(false);
    expect(saysNotFound('I could not find that.')).toBe(true);
  });
});

describe('summaries', () => {
  it('works out top-k hit rates and MRR over answerable questions only', () => {
    const at = (rank: number | null, type: 'fact' | 'not-found' = 'fact') => ({
      id: `q${rank}`,
      type,
      rank,
      factsFound: 1,
      factsTotal: 1,
      citedRight: true,
      saidNotFound: false,
      correct: rank !== null,
      topDistance: 0.2,
    });
    const s = summarize([at(1), at(2), at(5), at(null), at(null, 'not-found')]);
    expect(s.questions).toBe(5);
    expect(s.hitAt1).toBe(0.25);
    expect(s.hitAt3).toBe(0.5);
    expect(s.hitAt8).toBe(0.75);
    expect(s.mrr).toBeCloseTo((1 + 1 / 2 + 1 / 5 + 0) / 4);
  });
});

describe('the report', () => {
  const result = (id: string, correct: boolean): QuestionResult => ({
    ...scoreQuestion(hotel, answer([source(1, 'expense.pdf', 2, 2, HOTEL_TABLE)], correct ? 'Rs. 6,000 [1]' : 'No idea.', correct ? [1] : [])),
    id,
    question: 'q',
    answer: correct ? 'Rs. 6,000 [1]' : 'No idea.',
    citations: correct ? [1] : [],
    sources: [],
    latencyMs: 1000,
    inputTokens: 100,
    outputTokens: 20,
  });
  const run = (label: string, results: QuestionResult[]): RunResult => ({
    label,
    startedAt: '2026-12-14T10:00:00.000Z',
    settings: { embeddingModel: 'emb', chatModel: 'chat', topK: 8, answers: true },
    summary: summarizeByType(results),
    questions: results,
  });

  it('lists what failed, and what changed since the previous run', () => {
    const before = run('baseline', [result('a', true), result('b', false)]);
    const after = run('hybrid', [result('a', false), result('b', true)]);
    const text = formatReport(after, { run: before, name: 'old.json' });
    expect(text).toContain('FAILED (1)');
    expect(text).toMatch(/now passing: b\b/);
    expect(text).toMatch(/now failing: a\b/);
  });

  it('compares only the questions both runs have, so a new question does not move the numbers', () => {
    const before = run('baseline', [result('a', false)]);
    const after = run('more', [result('a', true), result('new', false)]);
    const text = formatReport(after, { run: before, name: 'old.json' });
    expect(text).toContain('(only the 1 question both runs have)');
    expect(text).toMatch(/correct: 0% → 100%/);
  });
});
