// Executes tracked TypeScript data migrations in ascending id order and records each applied
// migration with its source checksum in drizzle.__vexto_data_migrations. Keeping the tracking
// table in the drizzle schema leaves the public schema exclusively to application tables.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type postgres from 'postgres';

export type DataMigration = {
  id: string;
  checksum: string;
  run: (tx: postgres.TransactionSql) => Promise<void>;
};

export class DataMigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DataMigrationError';
  }
}

// Fixed 32-bit advisory lock key serializing concurrent creation of the tracking schema and table.
const DATA_MIGRATIONS_INIT_LOCK = 748_291_002;

const failedMigrationIds = new WeakMap<object, string>();

/** Returns the data migration id that threw `error`, when the failure occurred inside a migration. */
export function failedMigrationId(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? failedMigrationIds.get(error) : undefined;
}

type RecordedMigration = {
  id: string;
  checksum: string;
};

/**
 * Computes a lowercase hex SHA-256 checksum for a migration source file, normalizing CRLF line
 * endings to LF so checksums match identically across Windows and Linux.
 */
export function fileChecksum(fileUrl: string): string {
  const source = readFileSync(fileURLToPath(fileUrl), 'utf8').replaceAll('\r\n', '\n');
  return createHash('sha256').update(source, 'utf8').digest('hex');
}

function validateMigrations(migrations: readonly DataMigration[]): Map<string, DataMigration> {
  const byId = new Map<string, DataMigration>();
  let previousId: string | undefined;
  for (const migration of migrations) {
    if (migration.id.trim().length === 0) {
      throw new DataMigrationError('Data migration id must not be empty.');
    }
    if (byId.has(migration.id)) {
      throw new DataMigrationError(`Duplicate data migration id: ${migration.id}`);
    }
    if (previousId !== undefined && previousId >= migration.id) {
      throw new DataMigrationError(
        `Data migrations must be in strictly ascending order: ${migration.id} follows ${previousId}.`,
      );
    }
    byId.set(migration.id, migration);
    previousId = migration.id;
  }
  return byId;
}

async function ensureTrackingTable(sql: postgres.Sql): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${DATA_MIGRATIONS_INIT_LOCK})`;
    await tx`create schema if not exists drizzle`;
    await tx`
      create table if not exists drizzle.__vexto_data_migrations (
        id text primary key,
        checksum text not null,
        applied_at timestamptz not null default now()
      )
    `;
  });
}

async function verifyRecordedMigrations(
  tx: postgres.TransactionSql,
  byId: ReadonlyMap<string, DataMigration>,
): Promise<Set<string>> {
  // Serialize concurrent migration runs so two processes cannot apply the same migration or race
  // on checksum verification.
  await tx`lock table drizzle.__vexto_data_migrations in share row exclusive mode`;
  const recorded = await tx<RecordedMigration[]>`
    select id, checksum from drizzle.__vexto_data_migrations order by id asc
  `;
  const applied = new Set<string>();
  for (const row of recorded) {
    const migration = byId.get(row.id);
    if (!migration) {
      throw new DataMigrationError(
        `Recorded data migration is missing from the migration list: ${row.id}`,
      );
    }
    if (migration.checksum !== row.checksum) {
      throw new DataMigrationError(
        `Checksum mismatch for already-applied data migration: ${row.id}`,
      );
    }
    applied.add(row.id);
  }
  return applied;
}

async function applyMigration(
  sql: postgres.Sql,
  migration: DataMigration,
  byId: ReadonlyMap<string, DataMigration>,
): Promise<boolean> {
  return sql.begin(async (tx) => {
    const applied = await verifyRecordedMigrations(tx, byId);
    if (applied.has(migration.id)) {
      return false;
    }
    try {
      await migration.run(tx);
    } catch (error) {
      if (!(error instanceof DataMigrationError) && typeof error === 'object' && error !== null) {
        failedMigrationIds.set(error, migration.id);
      }
      throw error;
    }
    await tx`
      insert into drizzle.__vexto_data_migrations (id, checksum)
      values (${migration.id}, ${migration.checksum})
    `;
    return true;
  });
}

/**
 * Verifies all previously recorded data migrations and runs each pending migration in its own
 * transaction. Returns the ids of the migrations newly applied in this run.
 */
export async function runDataMigrations(
  sql: postgres.Sql,
  migrations: readonly DataMigration[],
): Promise<string[]> {
  const byId = validateMigrations(migrations);
  await ensureTrackingTable(sql);
  const alreadyApplied = await sql.begin((tx) => verifyRecordedMigrations(tx, byId));
  const newlyApplied: string[] = [];
  for (const migration of migrations) {
    if (alreadyApplied.has(migration.id)) {
      continue;
    }
    if (await applyMigration(sql, migration, byId)) {
      newlyApplied.push(migration.id);
    }
  }
  return newlyApplied;
}
