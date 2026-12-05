import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { POSTGRES_IMAGE } from '../../scripts/lib/test-services.ts';
import {
  failedMigrationId,
  fileChecksum,
  runDataMigrations,
  type DataMigration,
} from './runner.ts';

let container: StartedPostgreSqlContainer;
let sql: postgres.Sql;

beforeAll(async () => {
  container = await new PostgreSqlContainer(POSTGRES_IMAGE).withDatabase('vexto').start();
  sql = postgres(container.getConnectionUri(), { max: 4, onnotice: () => {} });
}, 180_000);

afterAll(async () => {
  try {
    await sql?.end({ timeout: 5 });
  } finally {
    await container?.stop();
  }
});

beforeEach(async () => {
  await sql`drop schema if exists drizzle cascade`;
  await sql`drop table if exists public.runner_test_items`;
});

describe('runDataMigrations', () => {
  it('applies migrations in order and records them in drizzle without touching public', async () => {
    const executed: string[] = [];
    const migrations: DataMigration[] = [
      {
        id: '0001_first',
        checksum: 'checksum-1',
        run: async () => {
          executed.push('0001_first');
        },
      },
      {
        id: '0002_second',
        checksum: 'checksum-2',
        run: async () => {
          executed.push('0002_second');
        },
      },
    ];

    const applied = await runDataMigrations(sql, migrations);

    expect(applied).toEqual(['0001_first', '0002_second']);
    expect(executed).toEqual(['0001_first', '0002_second']);

    const recorded = await sql<{ id: string; checksum: string; applied_at: Date }[]>`
      select id, checksum, applied_at from drizzle.__vexto_data_migrations order by id asc
    `;
    expect(recorded).toHaveLength(2);
    expect(recorded[0]).toMatchObject({ id: '0001_first', checksum: 'checksum-1' });
    expect(recorded[0].applied_at).toBeInstanceOf(Date);
    expect(recorded[1]).toMatchObject({ id: '0002_second', checksum: 'checksum-2' });
    expect(recorded[1].applied_at).toBeInstanceOf(Date);

    const publicTables = await sql<{ table_name: string }[]>`
      select table_name from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE'
    `;
    expect(publicTables).toEqual([]);
  });

  it('skips already-applied migrations on subsequent runs', async () => {
    const firstRun = vi.fn(async () => {});
    const secondRun = vi.fn(async () => {});
    const first: DataMigration = { id: '0001_first', checksum: 'sum-1', run: firstRun };
    const second: DataMigration = { id: '0002_second', checksum: 'sum-2', run: secondRun };

    expect(await runDataMigrations(sql, [first])).toEqual(['0001_first']);
    expect(await runDataMigrations(sql, [first, second])).toEqual(['0002_second']);
    expect(await runDataMigrations(sql, [first, second])).toEqual([]);

    expect(firstRun).toHaveBeenCalledTimes(1);
    expect(secondRun).toHaveBeenCalledTimes(1);
  });

  it('stops before pending migrations when a recorded checksum changes', async () => {
    await runDataMigrations(sql, [{ id: '0001_first', checksum: 'original', run: async () => {} }]);

    const tamperedRun = vi.fn(async () => {});
    const pendingRun = vi.fn(async () => {});

    await expect(
      runDataMigrations(sql, [
        { id: '0001_first', checksum: 'modified', run: tamperedRun },
        { id: '0002_second', checksum: 'sum-2', run: pendingRun },
      ]),
    ).rejects.toThrow('0001_first');

    expect(tamperedRun).not.toHaveBeenCalled();
    expect(pendingRun).not.toHaveBeenCalled();

    const recorded = await sql<{ id: string }[]>`
      select id from drizzle.__vexto_data_migrations order by id asc
    `;
    expect(recorded).toEqual([{ id: '0001_first' }]);
  });

  it('rejects missing recorded migrations as well as duplicate or unsorted lists', async () => {
    const duplicateRun = vi.fn(async () => {});
    await expect(
      runDataMigrations(sql, [
        { id: '0001_same', checksum: 'a', run: duplicateRun },
        { id: '0001_same', checksum: 'a', run: duplicateRun },
      ]),
    ).rejects.toThrow('0001_same');
    expect(duplicateRun).not.toHaveBeenCalled();

    const unsortedRun = vi.fn(async () => {});
    await expect(
      runDataMigrations(sql, [
        { id: '0002_later', checksum: 'b', run: unsortedRun },
        { id: '0001_earlier', checksum: 'a', run: unsortedRun },
      ]),
    ).rejects.toThrow('0001_earlier');
    expect(unsortedRun).not.toHaveBeenCalled();

    await runDataMigrations(sql, [{ id: '0001_recorded', checksum: 'sum-1', run: async () => {} }]);
    const nextRun = vi.fn(async () => {});
    await expect(
      runDataMigrations(sql, [{ id: '0002_next', checksum: 'sum-2', run: nextRun }]),
    ).rejects.toThrow('0001_recorded');
    expect(nextRun).not.toHaveBeenCalled();
  });

  it('rolls back partial changes and does not record a migration that fails midway', async () => {
    await sql`create table public.runner_test_items (id text primary key)`;
    const afterRun = vi.fn(async () => {});

    let caught: unknown;
    try {
      await runDataMigrations(sql, [
        {
          id: '0001_ok',
          checksum: 'sum-1',
          run: async (tx) => {
            await tx`insert into public.runner_test_items (id) values ('kept')`;
          },
        },
        {
          id: '0002_fail',
          checksum: 'sum-2',
          run: async (tx) => {
            await tx`insert into public.runner_test_items (id) values ('rolled-back')`;
            throw new Error('migration failure');
          },
        },
        {
          id: '0003_after',
          checksum: 'sum-3',
          run: afterRun,
        },
      ]);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('migration failure');
    expect(failedMigrationId(caught)).toBe('0002_fail');

    expect(afterRun).not.toHaveBeenCalled();

    const items = await sql<{ id: string }[]>`select id from public.runner_test_items order by id`;
    expect(items).toEqual([{ id: 'kept' }]);

    const recorded = await sql<{ id: string }[]>`
      select id from drizzle.__vexto_data_migrations order by id asc
    `;
    expect(recorded).toEqual([{ id: '0001_ok' }]);
  });

  it('serializes concurrent initial runs without duplicate-table errors and applies each migration once', async () => {
    const runFn = vi.fn(async () => {});
    const migrations: DataMigration[] = [
      { id: '0001_concurrent', checksum: 'sum-concurrent', run: runFn },
    ];

    const [first, second] = await Promise.all([
      runDataMigrations(sql, migrations),
      runDataMigrations(sql, migrations),
    ]);

    expect([...first, ...second]).toEqual(['0001_concurrent']);
    expect(runFn).toHaveBeenCalledTimes(1);

    const recorded = await sql<{ id: string }[]>`
      select id from drizzle.__vexto_data_migrations order by id asc
    `;
    expect(recorded).toEqual([{ id: '0001_concurrent' }]);
  });
});

describe('fileChecksum', () => {
  it('produces identical lowercase SHA-256 digests for LF and CRLF line endings', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'vexto-checksum-'));
    try {
      const lfFile = path.join(dir, 'lf.ts');
      const crlfFile = path.join(dir, 'crlf.ts');
      const changedFile = path.join(dir, 'changed.ts');
      const lines = ['export const id = "0001";', '// comment with 中文', 'export const n = 1;'];

      writeFileSync(lfFile, `${lines.join('\n')}\n`, 'utf8');
      writeFileSync(crlfFile, `${lines.join('\r\n')}\r\n`, 'utf8');
      writeFileSync(changedFile, `${lines.join('\n')}\n// extra\n`, 'utf8');

      const lfDigest = fileChecksum(pathToFileURL(lfFile).href);
      const crlfDigest = fileChecksum(pathToFileURL(crlfFile).href);
      const changedDigest = fileChecksum(pathToFileURL(changedFile).href);

      expect(lfDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(crlfDigest).toBe(lfDigest);
      expect(changedDigest).not.toBe(lfDigest);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
