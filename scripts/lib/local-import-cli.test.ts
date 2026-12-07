import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  describeSafeImportError,
  extractPostgresSqlState,
  fetchNeonDatabaseUrl,
  formatImportSummary,
  parseImportFlags,
  readNeonTargetsFile,
  sanitizeReasonCode,
  stripControlChars,
  validatePathFlag,
  validateTargetFlag,
} from './local-import-cli.ts';
import type { NeonTargets } from './neon-targets.ts';
import { withTempDir } from './node-tools.ts';

class TestCliError extends Error {}
const makeError = (message: string) => new TestCliError(message);

describe('local-import-cli', () => {
  it('parses value flags and --dry-run and wraps errors with createError', () => {
    const allowed = new Set(['--input', '--target'] as const);
    expect(
      parseImportFlags(['--input', 'a.json', '--target=staging', '--dry-run'], allowed, makeError),
    ).toEqual({
      values: { '--input': 'a.json', '--target': 'staging' },
      dryRun: true,
    });
    expect(() => parseImportFlags(['--unknown'], allowed, makeError)).toThrow(TestCliError);
    expect(() => parseImportFlags(['--input', '--target'], allowed, makeError)).toThrow(
      /--input requires a value/,
    );
    expect(() => parseImportFlags(['--input=  '], allowed, makeError)).toThrow(
      /--input requires a non-empty value/,
    );
    expect(() => parseImportFlags(['--dry-run', '--dry-run'], allowed, makeError)).toThrow(
      /Give --dry-run only once/,
    );
    expect(() => parseImportFlags(['--input', 'a', '--input', 'b'], allowed, makeError)).toThrow(
      /Give --input only once/,
    );
    expect(() => parseImportFlags(['positional'], allowed, makeError)).toThrow(
      /Unexpected argument "positional"/,
    );
  });

  it('validates path flags for NUL bytes and target flags with optional storage checks', () => {
    expect(validatePathFlag('/usr/bin/lame', '--lame', makeError)).toBe('/usr/bin/lame');
    expect(() => validatePathFlag('bad\0path', '--input', makeError)).toThrow(TestCliError);
    expect(() => validatePathFlag('bad\0path', '--input', makeError)).toThrow(
      '--input must not contain a NUL character.',
    );

    const targets: NeonTargets = {
      staging: {
        projectId: 'proj-1',
        branchId: 'br-1',
        storage: {
          bucket: 'bucket-1',
          endpoint: 'https://storage.example.test',
          region: 'us-east-2',
          credentialName: 'cred-1',
        },
      },
      production: { projectId: 'proj-2', branchId: 'br-2' },
    };

    expect(validateTargetFlag('staging', targets, makeError, { requireStorage: true })).toBe(
      'staging',
    );
    expect(validateTargetFlag('production', targets, makeError)).toBe('production');
    expect(validateTargetFlag('production', targets, makeError, { requireStorage: false })).toBe(
      'production',
    );
    expect(() => validateTargetFlag(undefined, targets, makeError)).toThrow(
      'Name the deployment target with --target <target>.',
    );
    expect(() => validateTargetFlag('missing', targets, makeError)).toThrow(
      /Unknown target "missing"/,
    );
    expect(() =>
      validateTargetFlag('production', targets, makeError, { requireStorage: true }),
    ).toThrow(/Target "production" has no storage configuration/);
  });

  it('strips control characters, sanitizes reason codes, and formats summary counts', () => {
    expect(stripControlChars('\u001b[31mline\r\n\0\u009b')).toBe('[31mline');
    expect(sanitizeReasonCode('invalid_pos', 'fallback')).toBe('invalid_pos');
    expect(sanitizeReasonCode('secret=123', 'fallback')).toBe('fallback');
    expect(sanitizeReasonCode(undefined, 'fallback')).toBe('fallback');
    expect(
      formatImportSummary({
        dryRun: true,
        total: 4,
        imported: 1,
        skippedDuplicate: 1,
        skippedInvalid: 1,
        failed: 1,
      }),
    ).toBe('Summary (dry-run): total=4 imported=1 skipped_duplicate=1 skipped_invalid=1 failed=1');
  });

  it('extracts SQLSTATE across finite, cycle-safe cause chains and describes errors safely', () => {
    const pg = Object.assign(new Error('raw secret'), { name: 'PostgresError', code: '23505' });
    const wrapped = new Error('outer', { cause: new Error('middle', { cause: pg }) });
    expect(extractPostgresSqlState(wrapped)).toBe('23505');

    const deep = new Error('0', {
      cause: new Error('1', {
        cause: new Error('2', {
          cause: new Error('3', {
            cause: new Error('4', { cause: pg }),
          }),
        }),
      }),
    });
    expect(extractPostgresSqlState(deep)).toBeUndefined();

    const cycleA: { cause?: unknown } = new Error('a');
    const cycleB: { cause?: unknown } = new Error('b');
    cycleA.cause = cycleB;
    cycleB.cause = cycleA;
    expect(extractPostgresSqlState(cycleA)).toBeUndefined();

    expect(
      describeSafeImportError(new TestCliError('safe message'), {
        commandName: 'test import',
        missingTableMessage: 'missing table',
        isSafeError: (error) => error instanceof TestCliError,
      }),
    ).toBe('safe message');
    expect(
      describeSafeImportError(wrapped, {
        commandName: 'test import',
        missingTableMessage: 'missing table',
      }),
    ).toBe('The database rejected the test import (SQLSTATE 23505).');
  });

  it('reads valid Neon targets files and wraps missing/invalid files and CLI version errors', async () => {
    await withTempDir('vexto-targets-', async (dir) => {
      const validFile = path.join(dir, 'targets.json');
      await writeFile(
        validFile,
        JSON.stringify({
          staging: { projectId: 'proj-1', branchId: 'br-1', database: 'neondb' },
        }),
        'utf8',
      );
      expect(readNeonTargetsFile(validFile, makeError)).toEqual({
        staging: { projectId: 'proj-1', branchId: 'br-1', database: 'neondb' },
      });

      expect(() => readNeonTargetsFile(path.join(dir, 'missing.json'), makeError)).toThrow(
        TestCliError,
      );

      await expect(
        fetchNeonDatabaseUrl(
          'not-a-semver',
          { projectId: 'proj-1', branchId: 'br-1' },
          'staging',
          makeError,
        ),
      ).rejects.toThrow(TestCliError);
    });
  });
});
