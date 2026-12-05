// Brings the database up to the latest SQL migration script in drizzle/ and runs any pending
// tracked TypeScript data migrations in drizzle/data/. Migrations need a direct connection, so
// DATABASE_URL_UNPOOLED is used when it is set; otherwise DATABASE_URL, which is what a local
// database has. drizzle.config.ts reads DATABASE_URL, so the chosen address is handed to
// drizzle-kit under that name.
// Usage: node scripts/migrate.ts [drizzle-kit migrate arguments...]
import { existsSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { dataMigrations } from '../drizzle/data/index.ts';
import {
  DataMigrationError,
  failedMigrationId,
  runDataMigrations,
} from '../drizzle/data/runner.ts';
import { repoRoot, runPackageBin } from './lib/node-tools.ts';

const INFO_FLAGS = new Set(['--help', '-h', '--version', '-v']);

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function describeMigrationError(error: unknown): string {
  if (error instanceof DataMigrationError) {
    return error.message;
  }
  const migrationId = failedMigrationId(error);
  const subject = migrationId ? `Data migration ${migrationId}` : 'Data migrations';
  const code = errorCodeOf(error);
  if (code) {
    const isPostgresError = error instanceof Error && error.name === 'PostgresError';
    if (isPostgresError && /^[0-9A-Z]{5}$/.test(code)) {
      return `${subject} failed (SQLSTATE ${code}).`;
    }
    if (/^[A-Z][A-Z0-9_]+$/.test(code)) {
      return `${subject} failed (${code}).`;
    }
  }
  return `${subject} failed.`;
}

const args = process.argv.slice(2);
const infoOnly = args.some((arg) => INFO_FLAGS.has(arg));

// drizzle-kit lists the generated scripts in this journal; without it there is nothing to run.
const journal = path.join(repoRoot, 'drizzle', 'meta', '_journal.json');

if (!infoOnly && !existsSync(journal)) {
  console.log(
    'No migration scripts yet (drizzle/meta/_journal.json does not exist); nothing to do.',
  );
  process.exit(0);
}

const databaseUrl = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;

if (!infoOnly && !databaseUrl) {
  console.error(
    'Neither DATABASE_URL_UNPOOLED nor DATABASE_URL is set; one must point at the database to migrate.',
  );
  process.exit(1);
}

const drizzleExitCode = await runPackageBin(
  'drizzle-kit',
  'drizzle-kit',
  ['migrate', '--config', 'drizzle.config.ts', ...args],
  { env: { ...process.env, DATABASE_URL: databaseUrl ?? '' } },
);

if (drizzleExitCode !== 0) {
  process.exitCode = drizzleExitCode;
} else if (!infoOnly && databaseUrl) {
  let sql: postgres.Sql | undefined;
  try {
    sql = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    const applied = await runDataMigrations(sql, dataMigrations);
    if (applied.length > 0) {
      console.log(`Applied ${applied.length} data migration(s): ${applied.join(', ')}.`);
    }
  } catch (error) {
    console.error(describeMigrationError(error));
    process.exitCode = 1;
  } finally {
    await sql?.end({ timeout: 5 }).catch(() => undefined);
  }
}
