import { describe, expect, it } from 'vitest';
import type { NeonTargets } from './neon-targets.ts';
import {
  describeVocabularyImportError,
  formatVocabularyImportItemLine,
  formatVocabularyImportSummary,
  importVocabularyUsage,
  parseImportVocabularyArgs,
  VocabularyImportCommandError,
} from './vocabulary-import-cli.ts';
import {
  VocabularyImportError,
  type LocalVocabularyImportItemResult,
  type LocalVocabularyImportSummary,
} from './vocabulary-import.ts';

const targets: NeonTargets = {
  staging: {
    projectId: 'bold-water-71503400',
    branchId: 'br-cool-king-bdzirfp0',
    database: 'neondb',
  },
  production: {
    projectId: 'misty-art-39773764',
    branchId: 'br-mute-sea-bdqamwb7',
  },
};

describe('parseImportVocabularyArgs', () => {
  it('parses required and optional flags with both separate values and = syntax and normalizes email and skip-modes', () => {
    expect(
      parseImportVocabularyArgs(
        [
          '--input',
          '/tmp/cards.json',
          '--target=production',
          '--email',
          '  Alice.Wu@Example.COM  ',
          '--skip-modes=translate, speak',
          '--dry-run',
        ],
        targets,
      ),
    ).toEqual({
      inputPath: '/tmp/cards.json',
      target: 'production',
      email: 'alice.wu@example.com',
      skipModes: ['speak', 'translate'],
      dryRun: true,
    });
  });

  it('defaults --skip-modes to empty array and --dry-run to false, and accepts targets without storage config', () => {
    expect(
      parseImportVocabularyArgs(
        ['--input', 'cards.json', '--target', 'production', '--email', 'bob@example.com'],
        targets,
      ),
    ).toEqual({
      inputPath: 'cards.json',
      target: 'production',
      email: 'bob@example.com',
      skipModes: [],
      dryRun: false,
    });
  });

  it('rejects invalid email addresses without echoing the email value', () => {
    const badEmail = 'secret-not-an-email-value';
    let message = '';
    try {
      parseImportVocabularyArgs(
        ['--input', 'cards.json', '--target', 'staging', '--email', badEmail],
        targets,
      );
    } catch (error) {
      expect(error).toBeInstanceOf(VocabularyImportCommandError);
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe('The --email value is not a valid email address.');
    expect(message).not.toContain(badEmail);
  });

  it('validates --skip-modes thoroughly and rejects skipping all three modes', () => {
    const base = ['--input', 'cards.json', '--target', 'staging', '--email', 'bob@example.com'];
    expect(() =>
      parseImportVocabularyArgs([...base, '--skip-modes', 'translate,'], targets),
    ).toThrow(/empty mode name/);
    expect(() =>
      parseImportVocabularyArgs([...base, '--skip-modes', ',translate'], targets),
    ).toThrow(/empty mode name/);
    expect(() =>
      parseImportVocabularyArgs([...base, '--skip-modes', 'speak,,spell'], targets),
    ).toThrow(/empty mode name/);
    expect(() => parseImportVocabularyArgs([...base, '--skip-modes', 'listen'], targets)).toThrow(
      /Unknown review mode "listen"/,
    );
    expect(() =>
      parseImportVocabularyArgs([...base, '--skip-modes', 'translate,translate'], targets),
    ).toThrow(/Duplicate review mode "translate"/);
    expect(() =>
      parseImportVocabularyArgs([...base, '--skip-modes', 'speak,spell,translate'], targets),
    ).toThrow(/Cannot skip all review modes/);
  });

  it('rejects missing required options, unknown targets, NUL bytes, duplicate/unknown flags and stray positionals', () => {
    const base = ['--input', 'cards.json', '--target', 'staging', '--email', 'bob@example.com'];
    expect(() =>
      parseImportVocabularyArgs(['--target', 'staging', '--email', 'bob@example.com'], targets),
    ).toThrow(/--input <path>/);
    expect(() =>
      parseImportVocabularyArgs(['--input', 'cards.json', '--email', 'bob@example.com'], targets),
    ).toThrow(/--target <target>/);
    expect(() =>
      parseImportVocabularyArgs(['--input', 'cards.json', '--target', 'staging'], targets),
    ).toThrow(/--email <email>/);
    expect(() =>
      parseImportVocabularyArgs(
        ['--input', 'cards.json', '--target', 'missing', '--email', 'bob@example.com'],
        targets,
      ),
    ).toThrow(/Unknown target "missing"/);
    expect(() =>
      parseImportVocabularyArgs(
        ['--input', 'bad\0path.json', '--target', 'staging', '--email', 'bob@example.com'],
        targets,
      ),
    ).toThrow(/NUL character/);
    expect(() => parseImportVocabularyArgs([...base, '--force'], targets)).toThrow(
      /Unknown option "--force"/,
    );
    expect(() => parseImportVocabularyArgs([...base, '--dry-run=true'], targets)).toThrow(
      /Unknown option/,
    );
    expect(() => parseImportVocabularyArgs([...base, '--dry-run', '--dry-run'], targets)).toThrow(
      /Give --dry-run only once/,
    );
    expect(() =>
      parseImportVocabularyArgs([...base, '--email', 'other@example.com'], targets),
    ).toThrow(/Give --email only once/);
    expect(() => parseImportVocabularyArgs(['--input', '--target', 'staging'], targets)).toThrow(
      /--input requires a value/,
    );
    expect(() =>
      parseImportVocabularyArgs(
        ['--input=   ', '--target', 'staging', '--email', 'bob@example.com'],
        targets,
      ),
    ).toThrow(/non-empty value/);
    expect(() => parseImportVocabularyArgs([...base, 'extra.json'], targets)).toThrow(
      /Unexpected argument "extra\.json"/,
    );
    expect(importVocabularyUsage).toContain('task import-vocabulary --');
  });
});

describe('formatVocabularyImportItemLine and formatVocabularyImportSummary', () => {
  it('formats imported, dry-run, duplicate, invalid and failed lines cleanly', () => {
    const importedTwo: LocalVocabularyImportItemResult = {
      label: 'item #1',
      index: 1,
      total: 3,
      status: 'imported',
      exampleCount: 2,
      skippedModes: ['translate'],
    };
    expect(formatVocabularyImportItemLine(importedTwo)).toBe(
      '[1/3] item #1 -> imported (2 examples, skipped modes: translate)',
    );
    expect(formatVocabularyImportItemLine(importedTwo, true)).toBe(
      '[1/3] item #1 -> would import (2 examples, skipped modes: translate)',
    );
    expect(
      formatVocabularyImportItemLine({
        label: 'cards.json#1',
        index: 1,
        total: 1,
        status: 'imported',
        exampleCount: 1,
        skippedModes: [],
      }),
    ).toBe('[1/1] cards.json#1 -> imported (1 example)');

    expect(
      formatVocabularyImportItemLine({
        label: 'item #2',
        index: 2,
        total: 3,
        status: 'skipped_duplicate',
        reason: 'duplicate_card',
      }),
    ).toBe('[2/3] item #2 -> skipped (duplicate card)');

    expect(
      formatVocabularyImportItemLine({
        label: 'item #3',
        index: 3,
        total: 3,
        status: 'skipped_invalid',
        reason: 'missing_target_range',
      }),
    ).toBe('[3/3] item #3 -> skipped (invalid: missing_target_range)');

    expect(
      formatVocabularyImportItemLine({
        label: 'item #3',
        index: 3,
        total: 3,
        status: 'failed',
        reason: 'db_error',
      }),
    ).toBe('[3/3] item #3 -> failed (db_error)');
  });

  it('sanitizes control characters in labels and untrusted reason values', () => {
    const line = formatVocabularyImportItemLine({
      label: '\u001b[31mcard\u009b2J\r\n\0.json#1',
      index: 1,
      total: 1,
      status: 'failed',
      reason: 'raw lemma leaked=secret',
    });
    expect(line).toBe('[1/1] [31mcard2J.json#1 -> failed (db_error)');
    expect(line).not.toContain('\u001b');
    expect(line).not.toContain('\u009b');
    expect(line).not.toContain('leaked=secret');
  });

  it('formats real and dry-run summary lines', () => {
    const summary: LocalVocabularyImportSummary = {
      dryRun: false,
      total: 3,
      imported: 2,
      skippedDuplicate: 1,
      skippedInvalid: 0,
      failed: 0,
      items: [],
    };
    expect(formatVocabularyImportSummary(summary)).toBe(
      'Summary: total=3 imported=2 skipped_duplicate=1 skipped_invalid=0 failed=0',
    );
    expect(formatVocabularyImportSummary({ ...summary, dryRun: true })).toBe(
      'Summary (dry-run): total=3 imported=2 skipped_duplicate=1 skipped_invalid=0 failed=0',
    );
  });
});

describe('describeVocabularyImportError', () => {
  const dbSecret = 'postgresql://owner:super-secret-pass@db.example.test/neondb';
  const secretEmail = 'private.user@example.test';
  const cardText = 'CONFIDENTIAL_CARD_LEMMA_AND_EXAMPLE';

  it('returns safe messages for command and import errors', () => {
    expect(
      describeVocabularyImportError(new VocabularyImportCommandError('Unknown target "foo".')),
    ).toBe('Unknown target "foo".');
    expect(
      describeVocabularyImportError(
        new VocabularyImportError('Target member was not found in the database.'),
      ),
    ).toBe('Target member was not found in the database.');
  });

  it('classifies Postgres, filesystem, driver, and nested cause errors without leaking sensitive details', () => {
    const missingTable = Object.assign(new Error(`failed ${dbSecret} ${secretEmail}`), {
      name: 'PostgresError',
      code: '42P01',
    });
    expect(describeVocabularyImportError(missingTable)).toBe(
      'A required table does not exist in this database; run the migrations first.',
    );

    const missingCol = new Error(`outer ${cardText}`, {
      cause: Object.assign(new Error(`inner ${dbSecret}`), {
        name: 'PostgresError',
        code: '42703',
      }),
    });
    expect(describeVocabularyImportError(missingCol)).toBe(
      'The database schema is missing an expected column; run the migrations first.',
    );

    const pgError = Object.assign(new Error(`query ${dbSecret}`), {
      name: 'PostgresError',
      code: '23505',
    });
    expect(describeVocabularyImportError(pgError)).toBe(
      'The database rejected the vocabulary import command (SQLSTATE 23505).',
    );

    expect(
      describeVocabularyImportError(
        Object.assign(new Error(`ENOENT ${cardText}`), { code: 'ENOENT' }),
      ),
    ).toBe('The input path does not exist.');
    expect(
      describeVocabularyImportError(
        Object.assign(new Error(`EACCES ${cardText}`), { code: 'EACCES' }),
      ),
    ).toBe('The input path cannot be read (permission denied).');
    expect(
      describeVocabularyImportError(
        Object.assign(new Error(`timeout ${dbSecret}`), { code: 'CONNECT_TIMEOUT' }),
      ),
    ).toBe('The vocabulary import command could not complete (CONNECT_TIMEOUT).');

    const cycleA: { cause?: unknown } = new Error(`cycle ${dbSecret}`);
    const cycleB: { cause?: unknown } = new Error(`cycle ${secretEmail}`);
    cycleA.cause = cycleB;
    cycleB.cause = cycleA;
    expect(describeVocabularyImportError(cycleA)).toBe('The vocabulary import command failed.');

    for (const raw of [new Error(`${dbSecret} ${secretEmail} ${cardText}`), dbSecret, null]) {
      const output = describeVocabularyImportError(raw);
      expect(output).toBe('The vocabulary import command failed.');
      expect(output).not.toContain('super-secret-pass');
      expect(output).not.toContain(secretEmail);
      expect(output).not.toContain(cardText);
    }
  });
});
