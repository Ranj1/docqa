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
});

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
  },
} as const;

export type AppConfig = typeof config;
