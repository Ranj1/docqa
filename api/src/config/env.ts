import { config as loadDotenv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// One .env file at the project root is shared by Docker Compose and the API.
// Values already set in the real environment win over the file.
loadDotenv({ path: fileURLToPath(new URL('../../../.env', import.meta.url)), quiet: true });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.string().startsWith('postgres', 'must be a postgres:// connection string'),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),

  JWT_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),

  // Defaults match docker-compose.yml, so local development works without setting these.
  RABBITMQ_URL: z.string().startsWith('amqp', 'must be an amqp:// URL').default('amqp://docqa:docqa@localhost:5672'),
  INGEST_QUEUE: z.string().min(1).default('ingest.jobs'),

  S3_ENDPOINT: z.url().default('http://localhost:8333'),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_BUCKET: z.string().min(3).default('docqa-documents'),
  S3_ACCESS_KEY: z.string().min(1).default('docqa-local-key'),
  S3_SECRET_KEY: z.string().min(1).default('docqa-local-secret'),
  MAX_UPLOAD_MB: z.coerce.number().int().positive().max(500).default(50),
  // The web app's address. Locally the API lets this site upload straight to the bucket (CORS).
  WEB_ORIGIN: z.url().default('http://localhost:5173'),

  // Must match the worker's settings, or questions and documents end up in
  // different "vector spaces" and search returns nonsense.
  EMBEDDING_PROVIDER: z.enum(['gemini', 'fake']).default('gemini'),
  EMBEDDING_MODEL: z.string().min(1).default('gemini-embedding-001'),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().refine((n) => n === 768, 'the database column is vector(768)').default(768),

  CHAT_PROVIDER: z.enum(['gemini', 'fake']).default('gemini'),
  CHAT_MODEL: z.string().min(1).default('gemini-3.1-flash-lite'),
  CHAT_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(1024),
  GEMINI_API_KEY: z.string().optional(),

  // How many chunks to send with each question, and how many earlier messages.
  RETRIEVAL_TOP_K: z.coerce.number().int().min(1).max(30).default(8),
  CHAT_HISTORY_MESSAGES: z.coerce.number().int().min(0).max(20).default(6),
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
  logLevel: env.LOG_LEVEL,
  db: {
    url: env.DATABASE_URL,
    poolMax: env.DB_POOL_MAX,
  },
  auth: {
    accessSecret: env.JWT_ACCESS_SECRET,
    accessTtlSeconds: env.ACCESS_TOKEN_TTL_SECONDS,
    refreshTtlDays: env.REFRESH_TOKEN_TTL_DAYS,
  },
  queue: {
    url: env.RABBITMQ_URL,
    ingestQueue: env.INGEST_QUEUE,
  },
  storage: {
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    bucket: env.S3_BUCKET,
    accessKeyId: env.S3_ACCESS_KEY,
    secretAccessKey: env.S3_SECRET_KEY,
    maxUploadBytes: env.MAX_UPLOAD_MB * 1024 * 1024,
    uploadUrlTtlSeconds: 15 * 60,
    webOrigin: env.WEB_ORIGIN.replace(/\/$/, ''),
  },
  ai: {
    geminiApiKey: env.GEMINI_API_KEY ?? '',
    embeddingProvider: env.EMBEDDING_PROVIDER,
    embeddingModel: env.EMBEDDING_MODEL,
    embeddingDimensions: env.EMBEDDING_DIMENSIONS,
    chatProvider: env.CHAT_PROVIDER,
    chatModel: env.CHAT_MODEL,
    chatMaxOutputTokens: env.CHAT_MAX_OUTPUT_TOKENS,
    topK: env.RETRIEVAL_TOP_K,
    historyMessages: env.CHAT_HISTORY_MESSAGES,
  },
} as const;

export type AppConfig = typeof config;
