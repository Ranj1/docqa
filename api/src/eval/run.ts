/**
 * npm run eval -- [--label <name>] [--search-only] [--only id1,id2] [--compare <file>] [--delay <ms>]
 *
 * Runs every question in eval/questions.json through the SAME code the API
 * uses (prepareQuestion + streamAnswer), scores it, prints a report and saves
 * the result in eval/results/. Each later change to search or prompts is
 * judged against these numbers.
 *
 * Needs: Postgres, RabbitMQ and S3 running, and the worker (it processes the
 * sample documents the first time). It does NOT need the API server, and it
 * skips the rate limits, which live in the HTTP layer, and the embedding cache.
 *
 * The documents in api/samples/ are uploaded once into a workspace owned by
 * a separate "eval" user, one workspace per embedding model (vectors from
 * different models can't be compared). They are uploaded again if a file
 * changes.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { embeddingCacheDeps } from '../ai/embeddingCache.js';
import { providers } from '../ai/providers.js';
import { signup } from '../auth/auth.service.js';
import { createConversation, prepareQuestion, streamAnswer, type Message } from '../chat/chat.service.js';
import { config } from '../config/env.js';
import { pool } from '../db/pool.js';
import { completeUpload, createDocument, deleteDocument, listDocuments } from '../documents/documents.service.js';
import { AppError, describeError } from '../lib/errors.js';
import { closeQueue } from '../queue/ingestQueue.js';
import { relayOutbox } from '../queue/outbox.js';
import { ensureBucket } from '../storage/s3.js';
import { createWorkspace, listWorkspacesForUser } from '../workspaces/workspaces.service.js';
import { formatReport, type QuestionResult, type RunResult, type RunSettings } from './report.js';
import { scoreQuestion, summarizeByType, type EvalAnswer, type EvalQuestion } from './score.js';

const API_DIR = fileURLToPath(new URL('../../', import.meta.url));
const SAMPLES_DIR = path.join(API_DIR, 'samples');
const EVAL_DIR = path.join(API_DIR, 'eval');
const RESULTS_DIR = path.join(EVAL_DIR, 'results');
const EVAL_EMAIL = 'eval-bot@example.com';
const SAMPLE_FILE = /\.(pdf|docx|txt|md)$/i;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (text: string) => process.stdout.write(`${text}\n`);

/**
 * Gemini's free tier allows a limited number of calls per minute, so wait
 * after each question: 4 s for each chat model call it makes (the answer,
 * and the reranking when it's on), or 1 s when it only embeds.
 */
function defaultDelayMs(answers: boolean): number {
  if (config.ai.chatProvider === 'gemini') {
    const chatCalls = (answers ? 1 : 0) + (providers.reranker ? 1 : 0);
    if (chatCalls > 0) return 4000 * chatCalls;
  }
  if (config.ai.embeddingProvider === 'gemini') return 1000;
  return 0;
}
/** Waits before trying a question again after the AI failed (usually the per-minute limit). */
const RETRY_WAITS_MS = [15_000, 30_000, 60_000];

class AnswerFailed extends Error {}

async function evalUserId(): Promise<string> {
  const { rows } = await pool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [EVAL_EMAIL]);
  if (rows[0]) return rows[0].id;
  // Nobody logs in as this user, so the password is random and thrown away.
  const user = await signup({ email: EVAL_EMAIL, name: 'DocQA eval', password: randomBytes(24).toString('base64url') });
  return user.id;
}

async function evalWorkspaceId(userId: string): Promise<string> {
  const name = `Eval: ${providers.embedder.modelName}`;
  const existing = (await listWorkspacesForUser(userId)).find((w) => w.name === name);
  return existing ? existing.id : (await createWorkspace(userId, name)).id;
}

/** Uploads any sample file that is missing or changed, then waits until all are ready. */
async function syncSamples(workspaceId: string, userId: string): Promise<void> {
  const actor = { userId, role: 'owner' as const };
  const files = (await readdir(SAMPLES_DIR)).filter((f) => SAMPLE_FILE.test(f)).sort();
  const docs = await listDocuments(workspaceId);
  const waitingFor: string[] = [];

  for (const fileName of files) {
    const sizeBytes = (await stat(path.join(SAMPLES_DIR, fileName))).size;
    const sameName = docs.filter((d) => d.fileName === fileName);
    const current = sameName.find((d) => d.sizeBytes === sizeBytes && d.status !== 'failed');
    for (const old of sameName.filter((d) => d !== current)) await deleteDocument(workspaceId, actor, old.id);
    if (current) {
      if (current.status !== 'ready') waitingFor.push(current.id);
      continue;
    }
    const { document, upload } = await createDocument(workspaceId, userId, { fileName, sizeBytes });
    const body = await readFile(path.join(SAMPLES_DIR, fileName));
    const put = await fetch(upload.url, { method: 'PUT', headers: upload.headers, body });
    if (!put.ok) throw new Error(`Uploading ${fileName} to S3 failed: HTTP ${put.status}`);
    await completeUpload(workspaceId, actor, document.id);
    say(`  uploaded ${fileName}`);
    waitingFor.push(document.id);
  }
  // Documents removed from api/samples/ are removed from the eval workspace too.
  for (const extra of docs.filter((d) => !files.includes(d.fileName))) await deleteDocument(workspaceId, actor, extra.id);

  if (waitingFor.length === 0) return;
  say(`Waiting for the worker to process ${waitingFor.length} document(s)...`);
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    await relayOutbox().catch(() => {}); // the API normally does this; it may not be running
    const now = (await listDocuments(workspaceId)).filter((d) => waitingFor.includes(d.id));
    const failed = now.filter((d) => d.status === 'failed');
    if (failed.length) {
      throw new Error(`Processing failed: ${failed.map((d) => `${d.fileName} (${d.errorMessage})`).join(', ')}`);
    }
    if (now.every((d) => d.status === 'ready')) return;
    await sleep(1000);
  }
  throw new Error('Documents are still not ready after 3 minutes. Is the worker running? Start it with: cd worker && uv run docqa-worker');
}

async function collectionSize(workspaceId: string): Promise<{ documents: number; chunks: number }> {
  const { rows } = await pool.query<{ documents: number; chunks: number }>(
    `SELECT count(DISTINCT c.document_id)::int AS documents, count(*)::int AS chunks
     FROM document_chunks c
     JOIN documents d ON d.id = c.document_id
     WHERE c.workspace_id = $1 AND c.embedding_model = $2 AND d.status = 'ready' AND d.deleted_at IS NULL`,
    [workspaceId, providers.embedder.modelName],
  );
  return rows[0] ?? { documents: 0, chunks: 0 };
}

async function ask(workspaceId: string, userId: string, conversationId: string, text: string, answers: boolean): Promise<EvalAnswer> {
  const started = Date.now();
  const prepared = await prepareQuestion(workspaceId, userId, conversationId, text);
  if (!answers) {
    return {
      searchQuestion: prepared.searchQuestion,
      sources: prepared.sources,
      reranked: prepared.reranked,
      rerankInputTokens: prepared.rerankUsage?.inputTokens ?? 0,
      answer: '',
      citations: [],
      latencyMs: Date.now() - started,
      inputTokens: 0,
      outputTokens: 0,
    };
  }
  let message: Message | undefined;
  let failure = 'no answer';
  await streamAnswer(
    prepared,
    (event, data) => {
      if (event === 'done') message = (data as { message: Message }).message;
      if (event === 'error') failure = (data as { message: string }).message;
    },
    new AbortController().signal,
  );
  if (!message) throw new AnswerFailed(failure);
  const { rows } = await pool.query<{ input_tokens: number | null; output_tokens: number | null }>(
    'SELECT input_tokens, output_tokens FROM messages WHERE id = $1',
    [message.id],
  );
  return {
    searchQuestion: prepared.searchQuestion,
    sources: prepared.sources,
    reranked: prepared.reranked,
    rerankInputTokens: prepared.rerankUsage?.inputTokens ?? 0,
    answer: message.content,
    citations: message.citations,
    latencyMs: Date.now() - started,
    inputTokens: rows[0]?.input_tokens ?? 0,
    outputTokens: rows[0]?.output_tokens ?? 0,
  };
}

/** One question, in a new conversation, with its history asked first. Retries when the AI fails. */
async function runQuestion(
  q: EvalQuestion,
  workspaceId: string,
  userId: string,
  answers: boolean,
  delayMs: number,
): Promise<QuestionResult> {
  for (let attempt = 0; ; attempt++) {
    try {
      const conversation = await createConversation(workspaceId, userId);
      for (const turn of q.history ?? []) {
        await ask(workspaceId, userId, conversation.id, turn, answers);
        await sleep(delayMs);
      }
      const answer = await ask(workspaceId, userId, conversation.id, q.question, answers);
      await sleep(delayMs);
      return toResult(q, answer);
    } catch (err) {
      const aiFailed = err instanceof AnswerFailed || (err instanceof AppError && err.status === 503);
      const wait = RETRY_WAITS_MS[attempt];
      if (!aiFailed || wait === undefined) {
        return { ...toResult(q, emptyAnswer()), correct: false, error: describeError(err) };
      }
      say(`  ${q.id}: the AI failed (${describeError(err)}); trying again in ${wait / 1000} s`);
      await sleep(wait);
    }
  }
}

const emptyAnswer = (): EvalAnswer => ({ sources: [], answer: '', citations: [], latencyMs: 0, inputTokens: 0, outputTokens: 0 });

function toResult(q: EvalQuestion, a: EvalAnswer): QuestionResult {
  return {
    ...scoreQuestion(q, a),
    question: q.question,
    ...(a.searchQuestion && a.searchQuestion !== q.question && { searchQuestion: a.searchQuestion }),
    answer: a.answer,
    sources: a.sources.map((s) => ({
      fileName: s.fileName,
      pageStart: s.pageStart,
      pageEnd: s.pageEnd,
      distance: s.distance,
      vectorRank: s.vectorRank ?? null,
      keywordRank: s.keywordRank ?? null,
      ...(s.rerankScore !== undefined && { rerankScore: s.rerankScore }),
    })),
    ...(a.reranked !== undefined && { reranked: a.reranked }),
    ...(a.rerankInputTokens && { rerankInputTokens: a.rerankInputTokens }),
    citations: a.citations,
    latencyMs: a.latencyMs,
    inputTokens: a.inputTokens,
    outputTokens: a.outputTokens,
  };
}

/** The settings that change search or answers. Later parts of Phase 5 add theirs here. */
function currentSettings(answers: boolean): RunSettings {
  return {
    embeddingModel: providers.embedder.modelName,
    chatModel: providers.chat.modelName,
    topK: config.ai.topK,
    answers,
    searchMode: config.ai.searchMode,
    searchCandidates: config.ai.searchCandidates,
    keywordMinShare: config.ai.keywordMinShare,
    followupRewrite: providers.rewriter.name,
    rerank: providers.reranker?.name ?? 'off',
    ...(providers.reranker && {
      rerankCandidates: config.ai.rerankCandidates,
      rerankTopK: config.ai.rerankTopK,
      rerankMinScore: config.ai.rerankMinScore,
    }),
  };
}

async function latestResult(answers: boolean): Promise<{ run: RunResult; name: string } | undefined> {
  const names = (await readdir(RESULTS_DIR).catch(() => [] as string[])).filter((f) => f.endsWith('.json')).sort().reverse();
  for (const name of names) {
    const run = JSON.parse(await readFile(path.join(RESULTS_DIR, name), 'utf8')) as RunResult;
    if (run.settings.answers === answers) return { run, name };
  }
  return undefined;
}

async function main(): Promise<void> {
  // No embedding cache: every run makes the real calls, and the eval doesn't need Redis.
  embeddingCacheDeps.ttlSeconds = 0;
  const { values } = parseArgs({
    options: {
      label: { type: 'string', default: 'run' },
      'search-only': { type: 'boolean', default: false },
      only: { type: 'string' },
      compare: { type: 'string' },
      delay: { type: 'string' },
    },
  });
  const answers = !values['search-only'];
  const delayMs = values.delay === undefined ? defaultDelayMs(answers) : Number(values.delay);
  const label = values.label.replace(/[^\w.-]+/g, '-');

  const all = (JSON.parse(await readFile(path.join(EVAL_DIR, 'questions.json'), 'utf8')) as { questions: EvalQuestion[] })
    .questions;
  const only = values.only?.split(',').map((s) => s.trim());
  const questions = only ? all.filter((q) => only.includes(q.id)) : all;
  if (questions.length === 0) throw new Error(`No questions match --only ${values.only}`);
  const noEvidence = questions.filter((q) => q.expected && !q.expected.evidence?.trim()).map((q) => q.id);
  if (noEvidence.length) throw new Error(`These questions need an "evidence" phrase: ${noEvidence.join(', ')}`);

  say(`Preparing the eval workspace (${providers.embedder.modelName})...`);
  await ensureBucket();
  const userId = await evalUserId();
  const workspaceId = await evalWorkspaceId(userId);
  await syncSamples(workspaceId, userId);
  const collection = await collectionSize(workspaceId);

  // Pick the previous run BEFORE saving this one, so it isn't compared with itself.
  const previous = values.compare
    ? { run: JSON.parse(await readFile(values.compare, 'utf8')) as RunResult, name: path.basename(values.compare) }
    : await latestResult(answers);

  const startedAt = new Date();
  say(`Asking ${questions.length} questions${answers ? '' : ' (search only)'}${delayMs ? `, ${delayMs / 1000} s apart (Gemini free tier)` : ''}...`);
  const results: QuestionResult[] = [];
  for (const [i, q] of questions.entries()) {
    const result = await runQuestion(q, workspaceId, userId, answers, delayMs);
    // Search only: ✓ = the right chunk came first; not-found questions have no right chunk, so "·".
    const mark = result.error ? '!' : answers ? (result.correct ? '✓' : '✗') : !q.expected ? '·' : result.rank === 1 ? '✓' : '✗';
    say(`  ${String(i + 1).padStart(2)}/${questions.length} ${mark} ${q.id}`);
    results.push(result);
  }

  const run: RunResult = {
    label,
    startedAt: startedAt.toISOString(),
    settings: currentSettings(answers),
    collection,
    summary: summarizeByType(results),
    questions: results,
  };
  await mkdir(RESULTS_DIR, { recursive: true });
  const stamp = startedAt.toISOString().slice(0, 16).replace(':', '-');
  const file = path.join(RESULTS_DIR, `${stamp}-${label}${answers ? '' : '-search'}.json`);
  await writeFile(file, `${JSON.stringify(run, null, 2)}\n`);

  say(`\n${formatReport(run, previous)}\n\nSaved: ${path.relative(API_DIR, file)}`);
}

main()
  .catch((err: unknown) => {
    process.stderr.write(`Eval failed: ${describeError(err)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeQueue().catch(() => {});
    await pool.end().catch(() => {});
  });
