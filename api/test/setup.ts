// Runs before each test file, BEFORE the app code is imported.
// Points the app at test-only resources and quiets the logs.
import { config as loadDotenv } from 'dotenv';
import { fileURLToPath } from 'node:url';

loadDotenv({ path: fileURLToPath(new URL('../../.env', import.meta.url)), quiet: true });

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://docqa:docqa@localhost:5432/docqa_test';
process.env.JWT_ACCESS_SECRET ||= 'test-only-secret-that-is-at-least-32-characters-long';

// Separate bucket and queue, so tests never touch dev files or feed jobs
// to a worker you have running.
process.env.S3_BUCKET = 'docqa-test';
process.env.INGEST_QUEUE = 'test.ingest.jobs';
// A small limit makes the "file too large" test quick.
process.env.MAX_UPLOAD_MB = '1';
// No network calls to Gemini in tests: keyword-hashing embeddings and a fake chat model.
process.env.EMBEDDING_PROVIDER = 'fake';
process.env.CHAT_PROVIDER = 'fake';
