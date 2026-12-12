// Runs before each test file, BEFORE the app code is imported.
// Points the app at the test database and quiets the logs.
import { config as loadDotenv } from 'dotenv';
import { fileURLToPath } from 'node:url';

loadDotenv({ path: fileURLToPath(new URL('../../.env', import.meta.url)), quiet: true });

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://docqa:docqa@localhost:5432/docqa_test';
process.env.JWT_ACCESS_SECRET ||= 'test-only-secret-that-is-at-least-32-characters-long';
