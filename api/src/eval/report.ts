/**
 * Turns an evaluation run into the text printed at the end: two tables
 * (search, answers), the questions that failed, and what changed since the
 * previous run. Pure functions, so they're easy to test.
 */
import { QUESTION_TYPES, summarize, type GroupSummary, type QuestionScore, type QuestionType } from './score.js';

export interface RunSettings {
  embeddingModel: string;
  chatModel: string;
  topK: number;
  /** false = search only, no answers (cheaper: one embedding call per question). */
  answers: boolean;
  /** Every other setting that changes search or answers (added in later parts). */
  [key: string]: unknown;
}

export interface QuestionResult extends QuestionScore {
  question: string;
  /** Only when search looked for something else: a follow-up rewritten to stand on its own. */
  searchQuestion?: string;
  answer: string;
  sources: {
    fileName: string;
    pageStart: number | null;
    pageEnd: number | null;
    distance: number;
    /** Where vector search and keyword search placed this chunk; null = not in that list. */
    vectorRank?: number | null;
    keywordRank?: number | null;
    /** The reranker's score, 0-3, when reranking was on. */
    rerankScore?: number;
  }[];
  /** Only when reranking was on: did it work for this question, or fall back to search's order? */
  reranked?: boolean;
  rerankInputTokens?: number;
  citations: number[];
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  /** Set when the question could not be run at all (for example, Gemini kept failing). */
  error?: string;
}

export interface RunResult {
  label: string;
  startedAt: string;
  settings: RunSettings;
  /** Size of the eval workspace. "Top 8 of 15 chunks" is a much easier test than "top 8 of 10,000". */
  collection?: { documents: number; chunks: number };
  summary: Record<QuestionType | 'all', GroupSummary>;
  questions: QuestionResult[];
}

const pct = (n: number | null) => (n === null ? '-' : `${Math.round(n * 100)}%`);
const num = (n: number | null) => (n === null ? '-' : n.toFixed(2));
const pad = (s: string | number, width: number) => String(s).padStart(width);
const ROWS: (QuestionType | 'all')[] = [...QUESTION_TYPES, 'all'];

function searchTable(run: RunResult): string[] {
  const lines = ['SEARCH: is the chunk that holds the answer among the results?', '  type          questions   top 1   top 3   top 8    MRR'];
  for (const type of ROWS.filter((t) => t !== 'not-found')) {
    const s = run.summary[type];
    const answerable = type === 'all' ? s.questions - run.summary['not-found'].questions : s.questions;
    if (answerable === 0) continue;
    lines.push(
      `  ${type.padEnd(12)}${pad(answerable, 11)}${pad(pct(s.hitAt1), 8)}${pad(pct(s.hitAt3), 8)}${pad(pct(s.hitAt8), 8)}${pad(num(s.mrr), 7)}`,
    );
  }
  return lines;
}

function answerTable(run: RunResult): string[] {
  const lines = [
    'ANSWERS: all key facts, with a citation to the right source',
    '  type          questions   correct   wrongly said "not found"',
  ];
  for (const type of ROWS) {
    const s = run.summary[type];
    if (s.questions === 0) continue;
    const right = Math.round(s.correct * s.questions);
    const note = type === 'not-found' ? '   (correct = said it couldn\'t find it)' : pad(s.falseNotFound, 12);
    lines.push(`  ${type.padEnd(12)}${pad(s.questions, 11)}${pad(`${right}/${s.questions}`, 10)}${note}`);
  }
  return lines;
}

function whyFailed(q: QuestionResult, answers: boolean): string {
  if (q.error) return `could not run: ${q.error}`;
  const search = q.type === 'not-found' ? '' : `search: ${q.rank === null ? 'not in results' : `rank ${q.rank}`}`;
  if (!answers) return search;
  if (q.type === 'not-found') return 'answered instead of saying "not found"';
  const parts = [search, `facts ${q.factsFound}/${q.factsTotal}`, q.citedRight ? 'cited right' : 'no right citation'];
  if (q.saidNotFound) parts.push('said "not found"');
  return parts.join(' · ');
}

const firstLine = (text: string, max = 110) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** Questions that failed. In search-only runs, "failed" means the right source wasn't first. */
export function failedQuestions(run: RunResult): QuestionResult[] {
  return run.questions.filter((q) =>
    q.error ? true : run.settings.answers ? !q.correct : q.type !== 'not-found' && q.rank !== 1,
  );
}

function comparison(run: RunResult, previous: RunResult, previousName: string): string[] {
  // Compare only the questions both runs have, so adding a question doesn't move the numbers.
  const ids = run.questions.map((q) => q.id).filter((id) => previous.questions.some((q) => q.id === id));
  const shared = (r: RunResult) => r.questions.filter((q) => ids.includes(q.id));
  const a = summarize(shared(previous));
  const b = summarize(shared(run));
  const change = (before: number | null, after: number | null, asPct: boolean) => {
    if (before === null || after === null) return '-';
    const diff = after - before;
    const shown = asPct ? `${Math.round(diff * 100)}` : diff.toFixed(2);
    const sign = diff > 0 ? '+' : '';
    return `${asPct ? pct(before) : num(before)} → ${asPct ? pct(after) : num(after)} (${sign}${shown})`;
  };
  const lines = [`COMPARED WITH ${previousName} ("${previous.label}")`];
  if (ids.length !== run.questions.length || ids.length !== previous.questions.length) {
    lines.push(`  (only the ${ids.length} question${ids.length === 1 ? '' : 's'} both runs have)`);
  }
  lines.push(`  top 1: ${change(a.hitAt1, b.hitAt1, true)}   top 3: ${change(a.hitAt3, b.hitAt3, true)}   MRR: ${change(a.mrr, b.mrr, false)}`);
  if (run.settings.answers && previous.settings.answers) {
    lines.push(`  correct: ${change(a.correct, b.correct, true)}`);
  }
  const passed = (r: RunResult) => new Set(r.questions.filter((q) => !failedQuestions(r).includes(q)).map((q) => q.id));
  const before = passed(previous);
  const after = passed(run);
  const fixed = ids.filter((id) => after.has(id) && !before.has(id));
  const broke = ids.filter((id) => before.has(id) && !after.has(id));
  lines.push(`  now passing: ${fixed.length ? fixed.join(', ') : 'none'}`);
  lines.push(`  now failing: ${broke.length ? broke.join(', ') : 'none'}`);
  return lines;
}

export function formatReport(run: RunResult, previous?: { run: RunResult; name: string }): string {
  const s = run.settings;
  const extra = Object.entries(s)
    .filter(([key]) => !['embeddingModel', 'chatModel', 'topK', 'answers'].includes(key))
    .map(([key, value]) => `${key}=${String(value)}`);
  const reranking = typeof s.rerank === 'string' && s.rerank !== 'off';
  const searched = reranking ? Number(s.rerankCandidates) : s.topK;
  const size =
    (run.collection ? ` of ${run.collection.chunks} chunks (${run.collection.documents} documents)` : ' sources') +
    (reranking ? `, reranked to at most ${String(s.rerankTopK)}` : '');
  const lines = [
    `DocQA evaluation · "${run.label}" · ${run.questions.length} questions${s.answers ? '' : ' · search only'}`,
    `Models: ${s.embeddingModel} (search)${s.answers ? `, ${s.chatModel} (answers)` : ''} · top ${searched}${size}${extra.length ? ` · ${extra.join(', ')}` : ''}`,
    '',
    ...searchTable(run),
  ];
  if (s.answers) {
    const ran = run.questions.filter((q) => !q.error);
    const avg = ran.length ? ran.reduce((sum, q) => sum + q.latencyMs, 0) / ran.length / 1000 : 0;
    const tokensIn = ran.reduce((sum, q) => sum + q.inputTokens, 0);
    const tokensOut = ran.reduce((sum, q) => sum + q.outputTokens, 0);
    lines.push('', ...answerTable(run), '');
    lines.push(`Time per question: ${avg.toFixed(1)} s on average · tokens: ${tokensIn.toLocaleString('en-IN')} in, ${tokensOut.toLocaleString('en-IN')} out`);
  }
  if (s.rerank && s.rerank !== 'off') {
    const ran = run.questions.filter((q) => !q.error);
    const fellBack = ran.filter((q) => q.reranked === false).length;
    const rerankTokens = ran.reduce((sum, q) => sum + (q.rerankInputTokens ?? 0), 0);
    const nothingKept = ran.filter((q) => q.reranked && q.sources.length === 0).length;
    lines.push(
      `Reranking: ${ran.length - fellBack} of ${ran.length} questions (${fellBack} fell back to search's order) · ` +
        `${nothingKept} with no chunk good enough · ${rerankTokens.toLocaleString('en-IN')} tokens in`,
    );
  }
  const failed = failedQuestions(run);
  lines.push('', `${s.answers ? 'FAILED' : 'RIGHT SOURCE NOT FIRST'} (${failed.length})`);
  for (const q of failed) {
    lines.push(`  ${q.id.padEnd(26)}${whyFailed(q, s.answers)}`);
    if (q.searchQuestion) lines.push(`      searched for: "${firstLine(q.searchQuestion)}"`);
    if (s.answers && q.answer) lines.push(`      "${firstLine(q.answer)}"`);
  }
  if (previous) lines.push('', ...comparison(run, previous.run, previous.name));
  return lines.join('\n');
}
