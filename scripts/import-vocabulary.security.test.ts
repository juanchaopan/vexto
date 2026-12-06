// Security tests for local vocabulary import (.docs/design/rules.md, 本机导入词卡 & 权限和数据隔离):
// native Node CLI execution without module/JSX errors and without echoing member emails;
// progress lines, summary lines and error messages never leak card text, emails or database
// credentials; and imported cards enforce Clerk auth, active membership, terms acceptance and
// strict per-member data isolation across Web API routes.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { DrizzleQueryError } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { POST as requestPlayback } from '../src/app/api/media/playback/route.ts';
import { countsRequest, readCounts } from '../src/app/api/review/testing.ts';
import { DELETE as deleteCard, GET as readCard } from '../src/app/api/vocabulary/[id]/route.ts';
import { GET as listVocabulary } from '../src/app/api/vocabulary/route.ts';
import {
  actAsClerkUser,
  createMember,
  signInAsMember,
  signOutOfClerk,
  uniqueEmail,
} from '../src/features/account/testing.ts';
import { cardRows } from '../src/features/vocabulary/testing.ts';
import type { ErrorCode } from '../src/lib/api/errors.ts';
import { expectApiError, jsonRequest, readSuccess } from '../src/lib/api/testing.ts';
import { closeDatabase } from '../src/lib/db/client.ts';
import { repoRoot } from './lib/node-tools.ts';
import {
  describeVocabularyImportError,
  formatVocabularyImportItemLine,
  formatVocabularyImportSummary,
} from './lib/vocabulary-import-cli.ts';
import {
  importLocalVocabulary,
  postgresVocabularyDatabase,
  VocabularyImportError,
  type LocalVocabularyImportItemResult,
} from './lib/vocabulary-import.ts';

vi.mock(
  '@clerk/nextjs/server',
  async () => (await import('../src/features/account/testing.ts')).clerkServerStandIn,
);
vi.mock('next/server', async () =>
  (await import('../src/features/account/testing.ts')).nextServerStandIn(),
);

const execFileAsync = promisify(execFile);
const cliScriptPath = path.join(repoRoot, 'scripts', 'import-vocabulary.ts');
const sql = postgres(process.env.DATABASE_URL ?? '', { max: 2, onnotice: () => {} });
const importDb = postgresVocabularyDatabase(sql);

let workDir: string;

beforeAll(async () => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  workDir = await mkdtemp(path.join(tmpdir(), 'vexto-vocab-import-sec-'));
});

afterAll(async () => {
  vi.restoreAllMocks();
  try {
    await sql.end({ timeout: 5 });
    await closeDatabase();
  } finally {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true });
    }
  }
});

type CliOutcome = { code: number; stdout: string; stderr: string };

async function runImportCli(args: readonly string[]): Promise<CliOutcome> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliScriptPath, ...args], {
      cwd: repoRoot,
      timeout: 15_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number | string; stdout?: string; stderr?: string };
    return {
      code: typeof failed.code === 'number' ? failed.code : 1,
      stdout: failed.stdout ?? '',
      stderr: failed.stderr ?? '',
    };
  }
}

describe('real Node 26 CLI execution for scripts/import-vocabulary.ts', () => {
  const cliCases: Array<{
    name: string;
    args: string[];
    expectedPattern: RegExp;
    forbiddenTokens: string[];
  }> = [
    {
      name: 'missing required flags',
      args: [],
      expectedPattern: /--input <path>/,
      forbiddenTokens: [],
    },
    {
      name: 'unknown option',
      args: [
        '--input',
        'cards.json',
        '--target',
        'staging',
        '--email',
        'cli-unknown-opt@example.test',
        '--dangerous-flag',
      ],
      expectedPattern: /Unknown option/,
      forbiddenTokens: ['cli-unknown-opt@example.test'],
    },
    {
      name: 'invalid --email value',
      args: ['--input', 'cards.json', '--target', 'staging', '--email', 'not-a-valid-email-secret'],
      expectedPattern: /not a valid email address/,
      forbiddenTokens: ['not-a-valid-email-secret'],
    },
    {
      name: 'unknown mode in --skip-modes',
      args: [
        '--input',
        'cards.json',
        '--target',
        'staging',
        '--email',
        'cli-bad-mode@example.test',
        '--skip-modes',
        'listen',
      ],
      expectedPattern: /Unknown review mode/,
      forbiddenTokens: ['cli-bad-mode@example.test'],
    },
    {
      name: 'skipping all review modes',
      args: [
        '--input',
        'cards.json',
        '--target',
        'staging',
        '--email',
        'cli-all-modes@example.test',
        '--skip-modes',
        'speak,spell,translate',
      ],
      expectedPattern: /Cannot skip all review modes/,
      forbiddenTokens: ['cli-all-modes@example.test'],
    },
    {
      name: 'unknown --target',
      args: [
        '--input',
        'cards.json',
        '--target',
        'nonexistent-env',
        '--email',
        'cli-bad-target@example.test',
      ],
      expectedPattern: /Unknown target/,
      forbiddenTokens: ['cli-bad-target@example.test'],
    },
  ];

  it.each(cliCases)(
    'runs natively in Node without module/JSX errors on $name and never echoes emails',
    async ({ args, expectedPattern, forbiddenTokens }) => {
      const outcome = await runImportCli(args);
      const combined = `${outcome.stdout}\n${outcome.stderr}`;

      expect(outcome.code).not.toBe(0);
      expect(combined).toMatch(expectedPattern);
      expect(combined).not.toMatch(
        /SyntaxError|ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED|Cannot find module|Unexpected token/i,
      );
      for (const secret of forbiddenTokens) {
        expect(combined).not.toContain(secret);
      }
    },
  );
});

describe('output and error redaction', () => {
  const secretDbUrl = 'postgres://secret-user:super-secret-pass@db.example/neondb';
  const secretEmail = uniqueEmail('redacted-member');
  const secretLemma = 'quicksilver';
  const secretForm = 'quicksilvers';
  const secretMeaning = '绝密词汇测试释义';
  const secretExample = 'CONFIDENTIAL_SENTENCE using quicksilver and quicksilvers for testing.';
  const secretList = [
    secretDbUrl,
    'secret-user',
    'super-secret-pass',
    secretEmail,
    secretLemma,
    secretForm,
    secretMeaning,
    secretExample,
  ];

  it('never leaks card text, target emails or credentials in progress or summary output', async () => {
    const member = await createMember({ email: secretEmail });
    const subDir = await mkdtemp(path.join(workDir, 'redact-'));
    const filePath = path.join(subDir, 'sensitive.json');
    await writeFile(
      filePath,
      JSON.stringify([
        {
          lemma: secretLemma,
          pos: 'noun',
          meaningZh: secretMeaning,
          acceptedForms: [secretLemma, secretForm],
          examples: [secretExample],
        },
        {
          lemma: secretLemma,
          pos: 'noun',
          meaningZh: secretMeaning,
          acceptedForms: [secretLemma],
          examples: [secretExample],
        },
        {
          lemma: secretLemma,
          pos: 'noun',
          meaningZh: secretMeaning,
          acceptedForms: [secretLemma],
          examples: ['Unmatched sentence without the word.'],
        },
      ]),
      'utf8',
    );

    const outputLines: string[] = [];
    for (const dryRun of [true, false]) {
      const summary = await importLocalVocabulary({
        inputPath: filePath,
        email: member.email,
        skipModes: ['translate'],
        dryRun,
        database: importDb,
        onProgress: (event: LocalVocabularyImportItemResult) => {
          outputLines.push(formatVocabularyImportItemLine(event, dryRun));
        },
      });
      outputLines.push(formatVocabularyImportSummary(summary));
    }

    const combined = outputLines.join('\n');
    expect(combined).toContain('Summary (dry-run):');
    expect(combined).toContain('Summary:');
    expect(combined).toContain('skipped (duplicate card)');
    expect(combined).toContain('skipped (invalid: missing_target_range)');
    for (const secret of secretList) {
      expect(combined).not.toContain(secret);
    }
  });

  it('redacts connection strings, emails and card payloads in describeVocabularyImportError', async () => {
    const filePath = path.join(workDir, 'err-check.json');
    await writeFile(
      filePath,
      JSON.stringify({
        lemma: secretLemma,
        pos: 'noun',
        meaningZh: secretMeaning,
        acceptedForms: [secretLemma],
        examples: [secretExample],
      }),
      'utf8',
    );

    const missingEmail = uniqueEmail('nonexistent-secret');
    let missingMemberErr: unknown;
    try {
      await importLocalVocabulary({
        inputPath: filePath,
        email: missingEmail,
        skipModes: ['translate'],
        database: importDb,
      });
    } catch (error) {
      missingMemberErr = error;
    }
    expect(missingMemberErr).toBeInstanceOf(VocabularyImportError);

    const failures: unknown[] = [
      missingMemberErr,
      new Error(
        `Connection failed: ${secretDbUrl} (${secretEmail}) ${secretLemma} ${secretMeaning}`,
      ),
      Object.assign(new Error(`SQL fail ${secretDbUrl} ${secretExample}`), {
        name: 'PostgresError',
        code: '23505',
      }),
      new DrizzleQueryError(
        `INSERT INTO vocabulary_cards VALUES ($1) -- ${secretDbUrl}`,
        [secretLemma, secretMeaning, secretExample, secretEmail],
        Object.assign(new Error(`inner ${secretDbUrl} ${secretForm}`), {
          name: 'PostgresError',
          code: '42703',
        }),
      ),
      new Error(`outer ${secretEmail}`, {
        cause: new Error(`nested ${secretDbUrl} ${secretExample}`),
      }),
    ];

    for (const failure of failures) {
      const described = describeVocabularyImportError(failure);
      expect(described).not.toContain(missingEmail);
      for (const secret of secretList) {
        expect(described).not.toContain(secret);
      }
    }
  });
});

describe('member data isolation and Web API authorization for imported cards', () => {
  let memberA: { id: string; email: string; clerkUserId: string };
  let importedCardId: string;
  let importedExampleId: string;

  beforeAll(async () => {
    memberA = await signInAsMember();
    const filePath = path.join(workDir, 'member-a-card.json');
    await writeFile(
      filePath,
      JSON.stringify({
        lemma: 'ephemeral',
        pos: 'adjective',
        meaningZh: '短暂的；转瞬即逝的',
        acceptedForms: ['ephemeral'],
        examples: ['Morning mist is ephemeral once the summer sun climbs higher.'],
      }),
      'utf8',
    );

    const summary = await importLocalVocabulary({
      inputPath: filePath,
      email: memberA.email,
      skipModes: ['translate'],
      database: importDb,
    });
    expect(summary.imported).toBe(1);
    importedCardId = summary.items[0].cardId!;
    const rows = await cardRows(importedCardId);
    importedExampleId = rows.examples[0].id;
  });

  const protectedEndpoints = (): Array<[string, () => Promise<Response>]> => [
    [
      'GET /api/vocabulary',
      () => listVocabulary(new Request('http://localhost:3000/api/vocabulary')),
    ],
    [
      'GET /api/vocabulary/:id',
      () =>
        readCard(new Request(`http://localhost:3000/api/vocabulary/${importedCardId}`), {
          params: Promise.resolve({ id: importedCardId }),
        }),
    ],
    ['GET /api/review/counts', () => countsRequest()],
    [
      'POST /api/media/playback (card-word)',
      () =>
        requestPlayback(
          jsonRequest('/api/media/playback', { kind: 'card-word', cardId: importedCardId }),
        ),
    ],
    [
      'POST /api/media/playback (card-example)',
      () =>
        requestPlayback(
          jsonRequest('/api/media/playback', {
            kind: 'card-example',
            cardId: importedCardId,
            exampleId: importedExampleId,
          }),
        ),
    ],
    [
      'DELETE /api/vocabulary/:id',
      () =>
        deleteCard(
          jsonRequest(`/api/vocabulary/${importedCardId}`, { operationId: randomUUID() }, 'DELETE'),
          { params: Promise.resolve({ id: importedCardId }) },
        ),
    ],
  ];

  const authFailureCases: Array<[string, () => Promise<unknown>, ErrorCode]> = [
    ['without authentication (401)', async () => signOutOfClerk(), 'UNAUTHENTICATED'],
    ['for a revoked member (403)', () => signInAsMember({ status: 'revoked' }), 'NOT_A_MEMBER'],
    [
      'for an active member without accepted terms (403)',
      () => signInAsMember({ termsVersion: null }),
      'TERMS_REQUIRED',
    ],
  ];

  it.each(authFailureCases)('denies all vocabulary and media routes %s', async (_, setup, code) => {
    await setup();
    for (const [, invoke] of protectedEndpoints()) {
      await expectApiError(await invoke(), code);
    }
  });

  it('hides member A imported cards from member B and returns 404 on direct access, playback and delete', async () => {
    await signInAsMember();

    const memberBList = (await readSuccess(
      await listVocabulary(new Request('http://localhost:3000/api/vocabulary')),
    )) as { data: unknown[]; meta: { nextCursor: string | null; totalCount: number } };
    expect(memberBList).toEqual({ data: [], meta: { nextCursor: null, totalCount: 0 } });

    expect(await readCounts()).toEqual({
      speak: { due: 0, new: 0 },
      spell: { due: 0, new: 0 },
      translate: { due: 0, new: 0 },
    });

    await expectApiError(
      await readCard(new Request(`http://localhost:3000/api/vocabulary/${importedCardId}`), {
        params: Promise.resolve({ id: importedCardId }),
      }),
      'NOT_FOUND',
    );
    await expectApiError(
      await requestPlayback(
        jsonRequest('/api/media/playback', { kind: 'card-word', cardId: importedCardId }),
      ),
      'NOT_FOUND',
    );
    await expectApiError(
      await requestPlayback(
        jsonRequest('/api/media/playback', {
          kind: 'card-example',
          cardId: importedCardId,
          exampleId: importedExampleId,
        }),
      ),
      'NOT_FOUND',
    );
    await expectApiError(
      await deleteCard(
        jsonRequest(`/api/vocabulary/${importedCardId}`, { operationId: randomUUID() }, 'DELETE'),
        { params: Promise.resolve({ id: importedCardId }) },
      ),
      'NOT_FOUND',
    );

    // Confirm member A's imported card remained intact and accessible to member A.
    actAsClerkUser(memberA.clerkUserId);
    const ownerView = (await readSuccess(
      await readCard(new Request(`http://localhost:3000/api/vocabulary/${importedCardId}`), {
        params: Promise.resolve({ id: importedCardId }),
      }),
    )) as { data: { id: string; lemma: string } };
    expect(ownerView.data).toMatchObject({ id: importedCardId, lemma: 'ephemeral' });
  });
});
