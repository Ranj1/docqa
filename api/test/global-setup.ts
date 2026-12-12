// Runs once before all test files: brings the test database up to date.
import { config as loadDotenv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '../src/db/migrate.js';

export default async function globalSetup() {
  loadDotenv({ path: fileURLToPath(new URL('../../.env', import.meta.url)), quiet: true });
  const url = process.env.TEST_DATABASE_URL || 'postgres://docqa:docqa@localhost:5432/docqa_test';
  await runMigrations(url, () => {});
}
