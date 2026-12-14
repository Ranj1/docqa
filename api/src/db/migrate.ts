/**
 * A small SQL migration runner.
 *
 * - Migrations are plain .sql files in api/migrations, named 001_xxx.sql, 002_xxx.sql ...
 * - Each file runs once, inside a transaction, in name order.
 * - Applied files are recorded in the schema_migrations table, with a checksum.
 *   If someone edits a file that already ran, we stop with an error:
 *   the fix is always a NEW migration, never editing an old one.
 * - An advisory lock makes sure two app instances starting at the same time
 *   don't run migrations twice.
 *
 * Usage:  npm run migrate         (dev database, DATABASE_URL)
 *         npm run migrate:test    (test database, TEST_DATABASE_URL)
 *
 * Note: a statement like CREATE INDEX CONCURRENTLY can't run inside a
 * transaction. We'll handle that case when we first need it.
 */
import { config as loadDotenv } from 'dotenv';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { describeError } from '../lib/errors.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));
const FILE_PATTERN = /^\d{3}_[a-z0-9_]+\.sql$/;
// Any fixed number works; it just has to be the same for every instance.
const MIGRATION_LOCK_ID = 727_001;

type Log = (message: string) => void;

export async function runMigrations(connectionString: string, log: Log = console.log): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text PRIMARY KEY,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => FILE_PATTERN.test(f)).sort();
    const { rows } = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM schema_migrations',
    );
    const applied = new Map(rows.map((r) => [r.name, r.checksum]));
    const newlyApplied: string[] = [];

    for (const file of files) {
      const sql = await readFile(`${MIGRATIONS_DIR}${file}`, 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const previous = applied.get(file);

      if (previous !== undefined) {
        if (previous !== checksum) {
          throw new Error(
            `Migration ${file} was changed after it was applied. ` +
              'Put the change in a new migration file instead.',
          );
        }
        continue;
      }

      log(`Applying ${file}`);
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [file, checksum]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${describeError(err)}`, { cause: err });
      }
      newlyApplied.push(file);
    }

    log(newlyApplied.length ? `Applied ${newlyApplied.length} migration(s).` : 'Database is up to date.');
    return newlyApplied;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => {});
    await client.end();
  }
}

// Run from the command line: `npm run migrate` or `npm run migrate:test`.
const isMainModule = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  loadDotenv({ path: fileURLToPath(new URL('../../../.env', import.meta.url)), quiet: true });
  const useTestDb = process.argv.includes('--test');
  const url = useTestDb ? process.env.TEST_DATABASE_URL : process.env.DATABASE_URL;

  if (!url) {
    console.error(`${useTestDb ? 'TEST_DATABASE_URL' : 'DATABASE_URL'} is not set. Check your .env file.`);
    process.exit(1);
  }

  runMigrations(url).catch((err: Error & { code?: string }) => {
    // "Can't connect" arrives as an AggregateError (one error per address
    // tried, IPv6 and IPv4) whose message is empty, so say it in words.
    if (err.code === 'ECONNREFUSED') {
      console.error(
        `Can't reach Postgres at ${new URL(url).host}. Is it running? Try: docker compose up -d postgres`,
      );
    } else {
      console.error(describeError(err));
    }
    process.exit(1);
  });
}
