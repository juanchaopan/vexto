import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { NeonTargets } from './neon-targets.ts';
import {
  describePregenError,
  formatPregenItemLine,
  formatPregenScanLine,
  formatPregenSummary,
  parsePregenerateVocabularyAudioArgs,
  pregenerateVocabularyAudioUsage,
  VocabularyAudioPregenCommandError,
} from './vocabulary-audio-pregen-cli.ts';

const targets: NeonTargets = {
  staging: {
    projectId: 'bold-water-71503400',
    branchId: 'br-cool-king-bdzirfp0',
    database: 'neondb',
    storage: {
      bucket: 'vexto-staging-audio',
      endpoint: 'https://br-cool-king-bdzirfp0.storage.c-8.us-east-2.aws.neon.tech',
      region: 'us-east-2',
      credentialName: 'vexto-staging',
    },
  },
  production: {
    projectId: 'misty-art-39773764',
    branchId: 'br-mute-sea-bdqamwb7',
  },
};

describe('parsePregenerateVocabularyAudioArgs', () => {
  it('parses required and optional flags in separate and = forms', () => {
    expect(
      parsePregenerateVocabularyAudioArgs(['--target=staging', '--lame', '/opt/bin/lame'], targets),
    ).toEqual({
      target: 'staging',
      dryRun: false,
      lameBin: '/opt/bin/lame',
    });

    expect(
      parsePregenerateVocabularyAudioArgs(
        ['--target', 'staging', '--dry-run', '--lame=/usr/local/bin/lame'],
        targets,
      ),
    ).toEqual({
      target: 'staging',
      dryRun: true,
      lameBin: '/usr/local/bin/lame',
    });
  });

  it('omits lameBin when not provided and defaults dryRun to false', () => {
    const parsed = parsePregenerateVocabularyAudioArgs(['--target', 'staging'], targets);
    expect(parsed).toEqual({ target: 'staging', dryRun: false });
    expect('lameBin' in parsed).toBe(false);
  });

  it('permits a target without storage config during --dry-run, but rejects it on a real run', () => {
    expect(
      parsePregenerateVocabularyAudioArgs(['--target', 'production', '--dry-run'], targets),
    ).toEqual({
      target: 'production',
      dryRun: true,
    });

    expect(() => parsePregenerateVocabularyAudioArgs(['--target', 'production'], targets)).toThrow(
      /Target "production" has no storage configuration/,
    );
  });

  it('rejects missing or unknown targets and NUL bytes in --lame', () => {
    expect(() => parsePregenerateVocabularyAudioArgs([], targets)).toThrow(/--target <target>/);
    expect(() => parsePregenerateVocabularyAudioArgs(['--dry-run'], targets)).toThrow(
      /--target <target>/,
    );
    expect(() => parsePregenerateVocabularyAudioArgs(['--target', 'missing'], targets)).toThrow(
      /Unknown target "missing"/,
    );
    expect(() =>
      parsePregenerateVocabularyAudioArgs(['--target', 'staging', '--lame', 'bad\0lame'], targets),
    ).toThrow(/--lame must not contain a NUL character/);
  });

  it('rejects duplicate flags, unknown flags, empty or missing values, and stray arguments', () => {
    expect(() =>
      parsePregenerateVocabularyAudioArgs(['--target', 'staging', '--target', 'staging'], targets),
    ).toThrow(/Give --target only once/);
    expect(() =>
      parsePregenerateVocabularyAudioArgs(
        ['--target', 'staging', '--lame', '/a', '--lame', '/b'],
        targets,
      ),
    ).toThrow(/Give --lame only once/);
    expect(() =>
      parsePregenerateVocabularyAudioArgs(
        ['--target', 'staging', '--dry-run', '--dry-run'],
        targets,
      ),
    ).toThrow(/Give --dry-run only once/);
    expect(() =>
      parsePregenerateVocabularyAudioArgs(['--target', 'staging', '--email', 'a@b.c'], targets),
    ).toThrow(/Unknown option "--email"/);
    expect(() =>
      parsePregenerateVocabularyAudioArgs(['--target', 'staging', '--dry-run=1'], targets),
    ).toThrow(/Unknown option/);
    expect(() => parsePregenerateVocabularyAudioArgs(['--target', '--dry-run'], targets)).toThrow(
      /--target requires a value/,
    );
    expect(() =>
      parsePregenerateVocabularyAudioArgs(['--target', 'staging', '--lame'], targets),
    ).toThrow(/--lame requires a value/);
    expect(() => parsePregenerateVocabularyAudioArgs(['--target=   '], targets)).toThrow(
      /--target requires a non-empty value/,
    );
    expect(() =>
      parsePregenerateVocabularyAudioArgs(['--target', 'staging', 'extra'], targets),
    ).toThrow(/Unexpected argument "extra"/);
    expect(pregenerateVocabularyAudioUsage).toBe(
      'Usage: task pregenerate-vocabulary-audio -- --target <target> [--dry-run] [--lame <path>]',
    );
  });
});

describe('formatPregenScanLine, formatPregenItemLine, and formatPregenSummary', () => {
  it('formats scan, progress, and summary lines verbatim to the CLI specification', () => {
    expect(
      formatPregenScanLine({ total: 120, missing: 45, skippedReady: 75, skippedInvalid: 0 }),
    ).toBe(
      'Scanned vocabulary audio candidates: total=120 missing=45 skipped_ready=75 skipped_invalid=0',
    );

    expect(
      formatPregenItemLine({ index: 1, total: 45, status: 'synthesized', durationMs: 1_240 }),
    ).toBe('[1/45] audio #1 -> synthesized (1.2s audio)');

    expect(formatPregenItemLine({ index: 2, total: 45, status: 'skipped_ready' })).toBe(
      '[2/45] audio #2 -> skipped (already ready)',
    );

    expect(
      formatPregenItemLine({ index: 3, total: 45, status: 'failed', reason: 'upload_error' }),
    ).toBe('[3/45] audio #3 -> failed (upload_error)');

    expect(
      formatPregenSummary({
        dryRun: true,
        total: 120,
        synthesized: 0,
        missing: 45,
        skippedReady: 75,
        skippedInvalid: 0,
        failed: 0,
      }),
    ).toBe(
      'Summary: total=120 synthesized=0 missing=45 skipped_ready=75 skipped_invalid=0 failed=0',
    );

    expect(
      formatPregenSummary({
        dryRun: false,
        total: 120,
        synthesized: 44,
        missing: 0,
        skippedReady: 75,
        skippedInvalid: 0,
        failed: 1,
      }),
    ).toBe(
      'Summary: total=120 synthesized=44 missing=0 skipped_ready=75 skipped_invalid=0 failed=1',
    );
  });

  it('replaces missing or untrusted failure reasons with synthesis_error', () => {
    expect(formatPregenItemLine({ index: 1, total: 1, status: 'failed' })).toBe(
      '[1/1] audio #1 -> failed (synthesis_error)',
    );

    const sanitized = formatPregenItemLine({
      index: 1,
      total: 1,
      status: 'failed',
      reason: 'secret lemma=ephemeral\u001b[31m',
    });
    expect(sanitized).toBe('[1/1] audio #1 -> failed (synthesis_error)');
    expect(sanitized).not.toContain('ephemeral');
    expect(sanitized).not.toContain('\u001b');
  });
});

describe('describePregenError', () => {
  const dbSecret = 'postgresql://user:top-secret-password@host.example.test/neondb';
  const s3Secret = 's3-secret-token-value';
  const lemmaText = 'PRIVATE_LEMMA_AND_EXAMPLE_TEXT';
  const memberEmail = 'member@private.example';

  it('keeps VocabularyAudioPregenCommandError messages verbatim', () => {
    expect(
      describePregenError(new VocabularyAudioPregenCommandError('Unknown target "foo".')),
    ).toBe('Unknown target "foo".');
  });

  it('maps Postgres and wrapped DrizzleQueryError errors safely without leaking sensitive data', () => {
    const missingTable = new DrizzleQueryError(
      `SELECT lemma FROM vocabulary_cards -- ${dbSecret}`,
      [lemmaText],
      Object.assign(new Error(`relation missing ${memberEmail}`), {
        name: 'PostgresError',
        code: '42P01',
      }),
    );
    expect(describePregenError(missingTable)).toBe(
      'The vocabulary or audio tables do not exist in this database; run the migrations first.',
    );

    const missingColumn = Object.assign(new Error(`column missing ${dbSecret}`), {
      name: 'PostgresError',
      code: '42703',
    });
    expect(describePregenError(missingColumn)).toBe(
      'The database schema is missing an expected column; run the migrations first.',
    );

    const genericPg = Object.assign(new Error(`pg reject ${dbSecret}`), {
      name: 'PostgresError',
      code: '57P01',
    });
    expect(describePregenError(genericPg)).toBe(
      'The database rejected the vocabulary audio pre-generation command (SQLSTATE 57P01).',
    );

    const timeout = Object.assign(new Error(`socket timeout ${s3Secret}`), {
      code: 'ETIMEDOUT',
    });
    expect(describePregenError(timeout)).toBe(
      'The vocabulary audio pre-generation command could not complete (ETIMEDOUT).',
    );
  });

  it('never leaks credentials, emails, or vocabulary text from arbitrary or cyclic errors', () => {
    const cyclicA: { cause?: unknown } = new Error(`a ${dbSecret}`);
    const cyclicB: { cause?: unknown } = new Error(`b ${s3Secret}`);
    cyclicA.cause = cyclicB;
    cyclicB.cause = cyclicA;

    for (const candidate of [
      cyclicA,
      new Error(`${dbSecret} ${s3Secret} ${lemmaText} ${memberEmail}`),
      `${dbSecret} ${lemmaText}`,
      undefined,
    ]) {
      const output = describePregenError(candidate);
      expect(output).toBe('The vocabulary audio pre-generation command failed.');
      expect(output).not.toContain('top-secret-password');
      expect(output).not.toContain(s3Secret);
      expect(output).not.toContain(lemmaText);
      expect(output).not.toContain(memberEmail);
    }
  });
});
