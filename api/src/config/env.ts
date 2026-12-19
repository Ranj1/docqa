import { config as loadDotenv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// One .env file at the project root is shared by Docker Compose and the API.
// Values already set in the real environment win over the file.
loadDotenv({ path: fileURLToPath(new URL('../../../.env', import.meta.url)), quiet: true });

// "SETTING=" with nothing after it means "not set", so the default applies.
const blankIsUnset = (value: unknown) => (value === '' ? undefined : value);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // Prometheus reads the API's numbers from /metrics on this separate port.
  // nginx never passes it on, so users can't see it. 0 = off.
  API_METRICS_PORT: z.coerce.number().int().min(0).max(65535).default(9464),

  DATABASE_URL: z.string().startsWith('postgres', 'must be a postgres:// connection string'),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),

  JWT_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  // Send the refresh-token cookie over HTTPS only. Default: yes in production.
  // The local Docker stack is production code on plain http://localhost, so it sets false.
  COOKIE_SECURE: z.preprocess(blankIsUnset, z.stringbool().optional()),

  // Defaults match docker-compose.yml, so local development works without setting these.
  RABBITMQ_URL: z.string().startsWith('amqp', 'must be an amqp:// URL').default('amqp://docqa:docqa@localhost:5672'),
  INGEST_QUEUE: z.string().min(1).default('ingest.jobs'),

  S3_ENDPOINT: z.url().default('http://localhost:8333'),
  // The address the BROWSER uses for the file store, when it differs from
  // S3_ENDPOINT. In Docker the API reaches it by service name
  // (http://seaweedfs:8333), which the browser can't, so upload links are
  // signed for this address instead. Leave it out when both are the same.
  S3_PUBLIC_ENDPOINT: z.preprocess(blankIsUnset, z.url().optional()),
  // Create the bucket and its upload rule at startup. Default: yes outside
  // production. In production the bucket is made once by infrastructure tools.
  S3_CREATE_BUCKET: z.preprocess(blankIsUnset, z.stringbool().optional()),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_BUCKET: z.string().min(3).default('docqa-documents'),
  S3_ACCESS_KEY: z.string().min(1).default('docqa-local-key'),
  S3_SECRET_KEY: z.string().min(1).default('docqa-local-secret'),
  MAX_UPLOAD_MB: z.coerce.number().int().positive().max(500).default(50),
  // The web app's address, or several separated by commas. The API lets these
  // sites upload straight to the bucket (CORS).
  WEB_ORIGIN: z
    .string()
    .default('http://localhost:5173')
    .transform((value) => value.split(',').map((origin) => origin.trim().replace(/\/$/, '')).filter(Boolean))
    .pipe(z.array(z.url()).min(1, 'needs at least one address')),

  // Redis: rate limits (Phase 4). Keys start with the prefix, so tests and
  // other apps sharing the same Redis never touch our keys.
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  // How many proxies (load balancer, nginx) sit in front of the API. Needed to
  // read the real client IP from X-Forwarded-For. 0 = none (local development).
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  REDIS_KEY_PREFIX: z.string().default('docqa:'),
  RATE_LIMIT_ASK_PER_MINUTE: z.coerce.number().int().positive().default(10),
  RATE_LIMIT_UPLOADS_PER_HOUR: z.coerce.number().int().positive().default(30),
  RATE_LIMIT_LOGINS_PER_15_MIN: z.coerce.number().int().positive().default(10),

  // Outbox relay (Phase 4): how often the API sends waiting jobs to RabbitMQ.
  OUTBOX_POLL_MS: z.coerce.number().int().min(100).default(1000),

  // Cleanup jobs (Phase 4). They run inside the API every JOBS_INTERVAL_SECONDS.
  // A lock in Postgres makes sure only one API server runs them at a time.
  JOBS_ENABLED: z.stringbool().default(true),
  JOBS_INTERVAL_SECONDS: z.coerce.number().int().min(5).default(60),
  // An upload link lasts 15 minutes, so after 20 an "uploading" row is stuck.
  STUCK_UPLOAD_MINUTES: z.coerce.number().int().positive().default(20),
  STUCK_PROCESSING_MINUTES: z.coerce.number().int().positive().default(30),
  MAX_PROCESSING_ATTEMPTS: z.coerce.number().int().positive().default(5),
  // How long after a delete the files and rows are really removed.
  PURGE_AFTER_MINUTES: z.coerce.number().int().min(0).default(1),
  // A file in storage with no document row is removed once it is this old.
  ORPHAN_FILE_HOURS: z.coerce.number().int().positive().default(24),

  // Must match the worker's settings, or questions and documents end up in
  // different "vector spaces" and search returns nonsense.
  EMBEDDING_PROVIDER: z.enum(['gemini', 'fake']).default('gemini'),
  EMBEDDING_MODEL: z.string().min(1).default('gemini-embedding-001'),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().refine((n) => n === 768, 'the database column is vector(768)').default(768),
  // How long Redis keeps the embedding of a question, so the same question asked
  // again in the same workspace skips the embedding call. 0 = no cache. Max 30 days.
  EMBEDDING_CACHE_TTL_SECONDS: z.coerce.number().int().min(0).max(30 * 24 * 60 * 60).default(24 * 60 * 60),

  CHAT_PROVIDER: z.enum(['gemini', 'fake']).default('gemini'),
  CHAT_MODEL: z.string().min(1).default('gemini-3.1-flash-lite'),
  CHAT_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(1024),
  GEMINI_API_KEY: z.string().optional(),
  // Load tests only: make the fake models take about as long as real ones,
  // so the app holds connections open the way it would in real use. 0 = instant.
  FAKE_CHAT_DELAY_MS: z.coerce.number().int().min(0).max(60_000).default(0),
  FAKE_EMBEDDING_DELAY_MS: z.coerce.number().int().min(0).max(60_000).default(0),

  // How many chunks to send with each question, and how many earlier messages.
  RETRIEVAL_TOP_K: z.coerce.number().int().min(1).max(30).default(8),
  CHAT_HISTORY_MESSAGES: z.coerce.number().int().min(0).max(20).default(6),
  // "hybrid" runs vector search (meaning) AND keyword search (exact words) and
  // merges the two lists. "vector" or "keyword" runs one alone, to compare in the eval.
  SEARCH_MODE: z.enum(['hybrid', 'vector', 'keyword']).default('hybrid'),
  // How many chunks each search brings before the two lists are merged.
  SEARCH_CANDIDATES: z.coerce.number().int().min(1).max(100).default(20),
  // Keyword matches that score less than this share of the best one are dropped (0 keeps all).
  KEYWORD_MIN_SHARE: z.coerce.number().min(0).max(1).default(0.5),
  // How a follow-up ("And for P2?") becomes a search question: "model" asks the
  // chat model to rewrite it, "join" adds the previous question, "off" searches as typed.
  FOLLOWUP_REWRITE: z.enum(['model', 'join', 'off']).default('model'),
  // If the rewrite takes longer than this, search for the question as typed.
  REWRITE_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(8000),
  // Reranking: the chat model reads search's top RERANK_CANDIDATES chunks and
  // scores each 0-3 for how well it answers the question. Chunks scoring under
  // RERANK_MIN_SCORE are dropped (none left = "not found", with no answer call),
  // and at most RERANK_TOP_K go to the answer model. "off" sends search's top
  // RETRIEVAL_TOP_K as before. Costs one more model call per question.
  RERANK: z.enum(['model', 'off']).default('off'),
  RERANK_CANDIDATES: z.coerce.number().int().min(1).max(30).default(12),
  RERANK_TOP_K: z.coerce.number().int().min(1).max(30).default(4),
  RERANK_MIN_SCORE: z.coerce.number().int().min(0).max(3).default(2),
  RERANK_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
}).refine(
  (env) => (env.EMBEDDING_PROVIDER !== 'gemini' && env.CHAT_PROVIDER !== 'gemini') || Boolean(env.GEMINI_API_KEY),
  { path: ['GEMINI_API_KEY'], message: 'is empty. Add it to .env, or set EMBEDDING_PROVIDER=fake and CHAT_PROVIDER=fake' },
);

// Fail fast: if any setting is missing or wrong, stop at startup with a clear
// message instead of failing later in the middle of a request.
const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const problems = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
    .join('\n');
  console.error(`Invalid environment settings:\n${problems}\nCheck your .env file (see .env.example).`);
  process.exit(1);
}

const env = parsed.data;

export const config = {
  env: env.NODE_ENV,
  isProduction: env.NODE_ENV === 'production',
  port: env.PORT,
  metricsPort: env.API_METRICS_PORT,
  logLevel: env.LOG_LEVEL,
  db: {
    url: env.DATABASE_URL,
    poolMax: env.DB_POOL_MAX,
  },
  auth: {
    accessSecret: env.JWT_ACCESS_SECRET,
    accessTtlSeconds: env.ACCESS_TOKEN_TTL_SECONDS,
    refreshTtlDays: env.REFRESH_TOKEN_TTL_DAYS,
    cookieSecure: env.COOKIE_SECURE ?? env.NODE_ENV === 'production',
  },
  queue: {
    url: env.RABBITMQ_URL,
    ingestQueue: env.INGEST_QUEUE,
  },
  storage: {
    endpoint: env.S3_ENDPOINT,
    publicEndpoint: env.S3_PUBLIC_ENDPOINT,
    createBucket: env.S3_CREATE_BUCKET ?? env.NODE_ENV !== 'production',
    region: env.S3_REGION,
    bucket: env.S3_BUCKET,
    accessKeyId: env.S3_ACCESS_KEY,
    secretAccessKey: env.S3_SECRET_KEY,
    maxUploadBytes: env.MAX_UPLOAD_MB * 1024 * 1024,
    uploadUrlTtlSeconds: 15 * 60,
    webOrigins: env.WEB_ORIGIN,
  },
  trustProxyHops: env.TRUST_PROXY_HOPS,
  redis: {
    url: env.REDIS_URL,
    prefix: env.REDIS_KEY_PREFIX,
  },
  /**
   * Token buckets: "capacity" requests are allowed at once, and the bucket
   * refills completely over "windowMs". So 10 per minute = a burst of up to
   * 10, then one more every 6 seconds.
   */
  rateLimits: {
    ask: { capacity: env.RATE_LIMIT_ASK_PER_MINUTE, windowMs: 60_000 },
    upload: { capacity: env.RATE_LIMIT_UPLOADS_PER_HOUR, windowMs: 60 * 60_000 },
    // Logins per email (someone guessing one account's password), and
    // logins + signups per IP address (someone trying many accounts). The IP
    // limit is 5x looser, because a whole office can share one IP address.
    loginEmail: { capacity: env.RATE_LIMIT_LOGINS_PER_15_MIN, windowMs: 15 * 60_000 },
    authIp: { capacity: env.RATE_LIMIT_LOGINS_PER_15_MIN * 5, windowMs: 15 * 60_000 },
  },
  outbox: {
    pollMs: env.OUTBOX_POLL_MS,
  },
  jobs: {
    enabled: env.JOBS_ENABLED,
    intervalMs: env.JOBS_INTERVAL_SECONDS * 1000,
    stuckUploadMs: env.STUCK_UPLOAD_MINUTES * 60_000,
    stuckProcessingMs: env.STUCK_PROCESSING_MINUTES * 60_000,
    maxProcessingAttempts: env.MAX_PROCESSING_ATTEMPTS,
    purgeAfterMs: env.PURGE_AFTER_MINUTES * 60_000,
    orphanFileMs: env.ORPHAN_FILE_HOURS * 60 * 60_000,
    batchSize: 50,
  },
  ai: {
    geminiApiKey: env.GEMINI_API_KEY ?? '',
    embeddingProvider: env.EMBEDDING_PROVIDER,
    embeddingModel: env.EMBEDDING_MODEL,
    embeddingDimensions: env.EMBEDDING_DIMENSIONS,
    embeddingCacheTtlSeconds: env.EMBEDDING_CACHE_TTL_SECONDS,
    chatProvider: env.CHAT_PROVIDER,
    chatModel: env.CHAT_MODEL,
    chatMaxOutputTokens: env.CHAT_MAX_OUTPUT_TOKENS,
    fakeChatDelayMs: env.FAKE_CHAT_DELAY_MS,
    fakeEmbeddingDelayMs: env.FAKE_EMBEDDING_DELAY_MS,
    topK: env.RETRIEVAL_TOP_K,
    historyMessages: env.CHAT_HISTORY_MESSAGES,
    searchMode: env.SEARCH_MODE,
    searchCandidates: env.SEARCH_CANDIDATES,
    keywordMinShare: env.KEYWORD_MIN_SHARE,
    followupRewrite: env.FOLLOWUP_REWRITE,
    rewriteTimeoutMs: env.REWRITE_TIMEOUT_MS,
    rerank: env.RERANK,
    rerankCandidates: env.RERANK_CANDIDATES,
    rerankTopK: env.RERANK_TOP_K,
    rerankMinScore: env.RERANK_MIN_SCORE,
    rerankTimeoutMs: env.RERANK_TIMEOUT_MS,
  },
} as const;

export type AppConfig = typeof config;
