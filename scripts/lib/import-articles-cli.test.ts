import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  LocalArticleImportError,
  type LocalArticleImportItemResult,
  type LocalArticleImportSummary,
} from '../../src/features/collection/index.ts';
import { sharedConfig, type SharedConfig } from '../../src/lib/config/shared-config.ts';
import {
  describeImportError,
  formatImportItemLine,
  formatImportSummary,
  ImportCommandError,
  parseImportArticlesArgs,
} from './import-articles-cli.ts';
import type { NeonTargets } from './neon-targets.ts';

const sharedWithStatic: SharedConfig = {
  ...sharedConfig,
  feeds: [
    ...sharedConfig.feeds,
    {
      key: 'curated-essays',
      name: 'Curated Essays',
      category: 'science',
      mark: 'CE',
      color: '#1b5e20',
      attribution: 'Curated by the owner.',
    },
  ],
};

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

describe('parseImportArticlesArgs', () => {
  it('parses required and optional flags with both separate values and = syntax', () => {
    expect(
      parseImportArticlesArgs(
        [
          '--input',
          '/tmp/articles',
          '--target=staging',
          '--source',
          'curated-essays',
          '--category=technology',
          '--lame',
          '/opt/bin/lame',
        ],
        sharedWithStatic,
        targets,
      ),
    ).toEqual({
      inputPath: '/tmp/articles',
      target: 'staging',
      feedKey: 'curated-essays',
      categoryKey: 'technology',
      dryRun: false,
      lameBin: '/opt/bin/lame',
    });
  });

  it('defaults --category to the source feed category and supports static display sources', () => {
    expect(
      parseImportArticlesArgs(
        ['--input', 'essay.md', '--target', 'staging', '--source', 'curated-essays'],
        sharedWithStatic,
        targets,
      ),
    ).toEqual({
      inputPath: 'essay.md',
      target: 'staging',
      feedKey: 'curated-essays',
      categoryKey: 'science',
      dryRun: false,
    });
  });

  it('allows a target without storage config during --dry-run, but rejects it for real runs', () => {
    expect(
      parseImportArticlesArgs(
        [
          '--input',
          'essay.md',
          '--target',
          'production',
          '--source',
          'nasa-technology',
          '--dry-run',
        ],
        sharedWithStatic,
        targets,
      ),
    ).toEqual({
      inputPath: 'essay.md',
      target: 'production',
      feedKey: 'nasa-technology',
      categoryKey: 'technology',
      dryRun: true,
    });

    expect(() =>
      parseImportArticlesArgs(
        ['--input', 'essay.md', '--target', 'production', '--source', 'nasa-technology'],
        sharedWithStatic,
        targets,
      ),
    ).toThrow(/Target "production" has no storage configuration/);
  });

  it('rejects missing required options, unknown sources/categories/targets and NUL bytes', () => {
    expect(() =>
      parseImportArticlesArgs(
        ['--target', 'staging', '--source', 'curated-essays'],
        sharedWithStatic,
        targets,
      ),
    ).toThrow(/--input <path>/);
    expect(() =>
      parseImportArticlesArgs(
        ['--input', 'a.md', '--source', 'curated-essays'],
        sharedWithStatic,
        targets,
      ),
    ).toThrow(/--target <target>/);
    expect(() =>
      parseImportArticlesArgs(
        ['--input', 'a.md', '--target', 'staging'],
        sharedWithStatic,
        targets,
      ),
    ).toThrow(/--source <source>/);
    expect(() =>
      parseImportArticlesArgs(
        ['--input', 'a.md', '--target', 'unknown', '--source', 'curated-essays'],
        sharedWithStatic,
        targets,
      ),
    ).toThrow(/Unknown target "unknown"/);
    expect(() =>
      parseImportArticlesArgs(
        ['--input', 'a.md', '--target', 'staging', '--source', 'missing-source'],
        sharedWithStatic,
        targets,
      ),
    ).toThrow(/Unknown source "missing-source"/);
    expect(() =>
      parseImportArticlesArgs(
        [
          '--input',
          'a.md',
          '--target',
          'staging',
          '--source',
          'curated-essays',
          '--category',
          'unknown-cat',
        ],
        sharedWithStatic,
        targets,
      ),
    ).toThrow(/Unknown category "unknown-cat"/);
    expect(() =>
      parseImportArticlesArgs(
        ['--input', 'bad\0path.md', '--target', 'staging', '--source', 'curated-essays'],
        sharedWithStatic,
        targets,
      ),
    ).toThrow(/--input must not contain a NUL character/);
    expect(() =>
      parseImportArticlesArgs(
        [
          '--input',
          'a.md',
          '--target',
          'staging',
          '--source',
          'curated-essays',
          '--lame',
          'lame\0bin',
        ],
        sharedWithStatic,
        targets,
      ),
    ).toThrow(/--lame must not contain a NUL character/);
  });

  it('rejects unknown flags, duplicate flags, empty values and stray positional arguments', () => {
    const base = ['--input', 'a.md', '--target', 'staging', '--source', 'curated-essays'];
    expect(() => parseImportArticlesArgs([...base, '--force'], sharedWithStatic, targets)).toThrow(
      /Unknown option "--force"/,
    );
    expect(() =>
      parseImportArticlesArgs([...base, '--dry-run=true'], sharedWithStatic, targets),
    ).toThrow(/Unknown option/);
    expect(() =>
      parseImportArticlesArgs([...base, '--dry-run', '--dry-run'], sharedWithStatic, targets),
    ).toThrow(/Give --dry-run only once/);
    expect(() =>
      parseImportArticlesArgs([...base, '--source', 'nasa-technology'], sharedWithStatic, targets),
    ).toThrow(/Give --source only once/);
    expect(() =>
      parseImportArticlesArgs(['--input', '--target', 'staging'], sharedWithStatic, targets),
    ).toThrow(/--input requires a value/);
    expect(() =>
      parseImportArticlesArgs(
        ['--input=   ', '--target', 'staging', '--source', 'curated-essays'],
        sharedWithStatic,
        targets,
      ),
    ).toThrow(/--input requires a non-empty value/);
    expect(() => parseImportArticlesArgs([...base, 'extra.md'], sharedWithStatic, targets)).toThrow(
      /Unexpected argument "extra\.md"/,
    );
  });
});

describe('formatImportItemLine and formatImportSummary', () => {
  it('formats imported, dry-run, duplicate, invalid and failed items', () => {
    const imported: LocalArticleImportItemResult = {
      label: '01-essay.md',
      index: 1,
      total: 3,
      status: 'imported',
      wordCount: 842,
      sentenceCount: 34,
      durationMs: 318_420,
    };
    expect(formatImportItemLine(imported)).toBe(
      '[1/3] 01-essay.md -> imported (842 words, 34 sentences, 318.4s audio)',
    );
    expect(formatImportItemLine({ ...imported, durationMs: undefined }, true)).toBe(
      '[1/3] 01-essay.md -> would import (842 words, 34 sentences)',
    );

    expect(
      formatImportItemLine({
        label: '02-essay.md',
        index: 2,
        total: 3,
        status: 'skipped_duplicate',
        reason: 'duplicate_body',
      }),
    ).toBe('[2/3] 02-essay.md -> skipped (duplicate body_hash)');

    expect(
      formatImportItemLine({
        label: '03-short.json#2',
        index: 3,
        total: 3,
        status: 'skipped_invalid',
        reason: 'word_count',
        wordCount: 42,
      }),
    ).toBe('[3/3] 03-short.json#2 -> skipped (invalid: word_count, 42 words)');

    expect(
      formatImportItemLine({
        label: '04-bad.json',
        index: 4,
        total: 4,
        status: 'failed',
        reason: 'upload_error',
      }),
    ).toBe('[4/4] 04-bad.json -> failed (upload_error)');
  });

  it('sanitizes unexpected reason strings and all control characters in labels', () => {
    const line = formatImportItemLine({
      label: '\u001b[31msecret\u009b2J\r\n\0.md',
      index: 1,
      total: 1,
      status: 'failed',
      reason: 'raw body text with secret_key=xyz',
    });
    expect(line).toBe('[1/1] [31msecret2J.md -> failed (import_error)');
    expect(line).not.toContain('\u001b');
    expect(line).not.toContain('\u009b');
    expect(line).not.toContain('secret_key');
  });

  it('formats the final summary line for real and dry-run runs', () => {
    const summary: LocalArticleImportSummary = {
      total: 3,
      imported: 2,
      skippedDuplicate: 1,
      skippedInvalid: 0,
      failed: 0,
      dryRun: false,
      items: [],
    };
    expect(formatImportSummary(summary)).toBe(
      'Summary: total=3 imported=2 skipped_duplicate=1 skipped_invalid=0 failed=0',
    );
    expect(formatImportSummary({ ...summary, dryRun: true })).toBe(
      'Summary (dry-run): total=3 imported=2 skipped_duplicate=1 skipped_invalid=0 failed=0',
    );
  });
});

describe('describeImportError', () => {
  const dbSecret = 'postgresql://owner:super-secret-db-pass@db.example.test/neondb';
  const s3Secret = 'aws_secret_access_key_should_not_leak';
  const bodySnippet = 'Confidential essay body paragraph that must never be logged.';

  it('returns safe messages for ImportCommandError and LocalArticleImportError', () => {
    expect(describeImportError(new ImportCommandError('Unknown source "foo".'))).toBe(
      'Unknown source "foo".',
    );
    expect(
      describeImportError(
        new LocalArticleImportError(
          'No supported .json, .md, or .txt files found in input directory.',
        ),
      ),
    ).toBe('No supported .json, .md, or .txt files found in input directory.');
  });

  it('describes Postgres and filesystem errors by code without repeating raw text', () => {
    const missingTable = Object.assign(new Error(`query failed for ${dbSecret}`), {
      name: 'PostgresError',
      code: '42P01',
    });
    expect(describeImportError(missingTable)).toBe(
      'The articles table does not exist in this database; run the migrations first.',
    );

    const pgError = Object.assign(new Error(`failed ${dbSecret}`), {
      name: 'PostgresError',
      code: '23505',
    });
    expect(describeImportError(pgError)).toBe(
      'The database rejected the import command (SQLSTATE 23505).',
    );

    const missingPath = Object.assign(new Error(`ENOENT ${bodySnippet}`), { code: 'ENOENT' });
    expect(describeImportError(missingPath)).toBe('The input path does not exist.');

    const netError = Object.assign(new Error(`timeout with ${s3Secret}`), {
      code: 'CONNECT_TIMEOUT',
    });
    expect(describeImportError(netError)).toBe(
      'The import command could not complete (CONNECT_TIMEOUT).',
    );
  });

  it('unwraps DrizzleQueryError cause chains without leaking SQL, parameters, or credentials', () => {
    const missingTableQuery = new DrizzleQueryError(
      `SELECT id FROM articles WHERE body_text = $1 -- ${dbSecret}`,
      [bodySnippet, s3Secret],
      Object.assign(new Error(`relation "articles" missing (${dbSecret})`), {
        name: 'PostgresError',
        code: '42P01',
      }),
    );
    const missingTableText = describeImportError(missingTableQuery);
    expect(missingTableText).toBe(
      'The articles table does not exist in this database; run the migrations first.',
    );
    expect(missingTableText).not.toContain('super-secret-db-pass');
    expect(missingTableText).not.toContain(bodySnippet);

    const missingColumnQuery = new DrizzleQueryError(
      'INSERT INTO articles (origin) VALUES ($1)',
      [bodySnippet],
      Object.assign(new Error('column "origin" does not exist'), {
        name: 'PostgresError',
        code: '42703',
      }),
    );
    expect(describeImportError(missingColumnQuery)).toBe(
      'The database schema is missing an expected column; run the migrations first.',
    );

    const refusedQuery = new DrizzleQueryError(
      `SELECT 1 -- ${dbSecret}`,
      [s3Secret],
      Object.assign(new Error(`connect ECONNREFUSED ${dbSecret}`), {
        code: 'ECONNREFUSED',
      }),
    );
    const refusedText = describeImportError(refusedQuery);
    expect(refusedText).toBe('The import command could not complete (ECONNREFUSED).');
    expect(refusedText).not.toContain('super-secret-db-pass');
    expect(refusedText).not.toContain(s3Secret);

    // Cyclic cause chains terminate cleanly without throwing or leaking.
    const cycleA: { cause?: unknown } = new Error(`cycle ${dbSecret}`);
    const cycleB: { cause?: unknown } = new Error(`cycle ${s3Secret}`);
    cycleA.cause = cycleB;
    cycleB.cause = cycleA;
    expect(describeImportError(cycleA)).toBe('The import command failed.');
  });

  it('never leaks connection strings, S3 secrets or article body text from arbitrary errors', () => {
    const hostileErrors: unknown[] = [
      new Error(`Connection failed: ${dbSecret}`),
      new Error(`S3 upload rejected with key ${s3Secret}`),
      new Error(`Parse crash near: ${bodySnippet}`),
      `${dbSecret} ${s3Secret} ${bodySnippet}`,
      null,
    ];
    for (const err of hostileErrors) {
      const description = describeImportError(err);
      expect(description).toBe('The import command failed.');
      expect(description).not.toContain('super-secret-db-pass');
      expect(description).not.toContain(s3Secret);
      expect(description).not.toContain(bodySnippet);
    }
  });
});
