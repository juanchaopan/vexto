// Security tests for offline vocabulary audio pre-generation and background card speech synthesis
// (.docs/design/rules.md, 权限和数据隔离 & 朗读和存储上限; .docs/design/interfaces.md,
// task pregenerate-vocabulary-audio): native Node 26 CLI execution without .tsx import errors,
// strict CLI argument rejection with safe error output, zero leakage of lemmas, examples, member
// emails, database URLs or S3 credentials in stdout/stderr/progress/errors, and unbroken auth,
// membership, terms and cross-member isolation on the modified vocabulary write routes and media
// playback endpoint.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { and, DrizzleQueryError, eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { POST as requestPlayback } from '../src/app/api/media/playback/route.ts';
import { POST as refreshExampleRoute } from '../src/app/api/vocabulary/[id]/examples/[exampleId]/refresh/route.ts';
import { POST as replaceCardRoute } from '../src/app/api/vocabulary/[id]/replace/route.ts';
import { POST as saveCardRoute } from '../src/app/api/vocabulary/route.ts';
import {
  actAsClerkUser,
  flushAfterTasks,
  signInAsMember,
  signInToClerk,
  signOutOfClerk,
  uniqueEmail,
} from '../src/features/account/testing.ts';
import {
  AUDIO_CONTENT_TYPE,
  audioAssets,
  normalizeSpeechText,
  speechCacheKey,
  type AudioVersion,
  type ClaimedAudioRow,
} from '../src/features/audio/index.ts';
import { openAiDouble, stubOpenAiEnv } from '../src/features/lookup/testing.ts';
import { speechServiceDouble, TEST_SPEECH_SERVICE_URL } from '../src/features/playback/testing.ts';
import { usageRecords } from '../src/features/usage/index.ts';
import {
  cardRows,
  insertCard,
  insertLookup,
  uniqueLemma,
  vocabularyAnswers,
} from '../src/features/vocabulary/testing.ts';
import type { ErrorCode } from '../src/lib/api/errors.ts';
import {
  expectApiError,
  expectNotFound,
  jsonRequest,
  readSuccess,
} from '../src/lib/api/testing.ts';
import { speechConfig, speechVersionOf } from '../src/lib/config/speech-config.ts';
import { closeDatabase, getDatabase } from '../src/lib/db/client.ts';
import { objectStorageFromEnv, type ObjectStorage } from '../src/lib/storage/object-storage.ts';
import type { NeonTargets } from './lib/neon-targets.ts';
import { repoRoot } from './lib/node-tools.ts';
import {
  describePregenError,
  formatPregenItemLine,
  formatPregenScanLine,
  formatPregenSummary,
  parsePregenerateVocabularyAudioArgs,
  VocabularyAudioPregenCommandError,
} from './lib/vocabulary-audio-pregen-cli.ts';
import {
  pregenerateVocabularyAudio,
  type VocabularyAudioPregenStore,
} from './lib/vocabulary-audio-pregen.ts';

vi.mock(
  '@clerk/nextjs/server',
  async () => (await import('../src/features/account/testing.ts')).clerkServerStandIn,
);
vi.mock('next/server', async () =>
  (await import('../src/features/account/testing.ts')).nextServerStandIn(),
);

const execFileAsync = promisify(execFile);
const cliScriptPath = path.join(repoRoot, 'scripts', 'pregenerate-vocabulary-audio.ts');
const neonTargetsPath = path.join(repoRoot, 'scripts', 'neon-targets.json');
const openai = openAiDouble({ defaults: vocabularyAnswers });
const speech = speechServiceDouble();
const db = getDatabase();
const version = speechVersionOf(speechConfig);

beforeAll(() => {
  stubOpenAiEnv();
  vi.stubEnv('TTS_SERVICE_URL', TEST_SPEECH_SERVICE_URL);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  openai.server.use(...speech.handlers);
  openai.server.listen();
});

afterEach(async () => {
  await flushAfterTasks();
  openai.reset();
  speech.reset();
});

afterAll(async () => {
  openai.server.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await closeDatabase();
});

type CliOutcome = { code: number; stdout: string; stderr: string };

async function runPregenCli(args: readonly string[]): Promise<CliOutcome> {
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

describe('real Node 26 CLI execution for scripts/pregenerate-vocabulary-audio.ts', () => {
  const configuredTargets = JSON.parse(readFileSync(neonTargetsPath, 'utf8')) as NeonTargets;
  const targetWithoutStorage = Object.entries(configuredTargets).find(
    ([, entry]) => !entry.storage,
  );

  const cliCases: Array<{
    name: string;
    args: string[];
    expectedPattern: RegExp;
    forbiddenTokens: string[];
  }> = [
    {
      name: 'missing --target',
      args: [],
      expectedPattern: /--target <target>/,
      forbiddenTokens: [],
    },
    {
      name: 'missing --target with --dry-run',
      args: ['--dry-run'],
      expectedPattern: /--target <target>/,
      forbiddenTokens: [],
    },
    {
      name: 'unknown --target',
      args: ['--target', 'nonexistent-env'],
      expectedPattern: /Unknown target/,
      forbiddenTokens: [],
    },
    {
      name: 'unknown flag carrying an email address',
      args: ['--target', 'staging', '--email', 'leaked-cli-user@example.test'],
      expectedPattern: /Unknown option/,
      forbiddenTokens: ['leaked-cli-user@example.test'],
    },
    {
      name: 'positional argument',
      args: ['--target', 'staging', 'stray-positional'],
      expectedPattern: /Unexpected argument/,
      forbiddenTokens: [],
    },
    {
      name: 'unusable --lame path on non-dry-run',
      args: ['--target', 'staging', '--lame', 'vexto-nonexistent-lame-binary'],
      expectedPattern: /not executable/,
      forbiddenTokens: [],
    },
  ];

  if (targetWithoutStorage) {
    cliCases.push({
      name: `target without storage config on non-dry-run (${targetWithoutStorage[0]})`,
      args: ['--target', targetWithoutStorage[0]],
      expectedPattern: /no storage configuration/,
      forbiddenTokens: [],
    });
  }

  it.each(cliCases)(
    'executes directly in Node with zero .tsx/module errors on $name',
    async ({ args, expectedPattern, forbiddenTokens }) => {
      const outcome = await runPregenCli(args);
      const combined = `${outcome.stdout}\n${outcome.stderr}`;

      expect(outcome.code).not.toBe(0);
      expect(combined).toMatch(expectedPattern);
      expect(combined).not.toMatch(
        /SyntaxError|ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED|Cannot find module|Unexpected token|\.tsx/i,
      );
      for (const secret of forbiddenTokens) {
        expect(combined).not.toContain(secret);
      }
    },
  );

  it('rejects NUL bytes in --lame and targets missing storage configuration on non-dry-run', () => {
    const fixtureTargets: NeonTargets = {
      staging: {
        projectId: 'proj-staging',
        branchId: 'br-staging',
        storage: {
          bucket: 'bucket-staging',
          endpoint: 'https://storage.example.test',
          region: 'us-east-2',
          credentialName: 'cred-staging',
        },
      },
      noStorage: { projectId: 'proj-prod', branchId: 'br-prod' },
    };

    expect(() =>
      parsePregenerateVocabularyAudioArgs(
        ['--target', 'staging', '--lame', '/usr/bin/lame\0--evil'],
        fixtureTargets,
      ),
    ).toThrow(VocabularyAudioPregenCommandError);
    expect(() =>
      parsePregenerateVocabularyAudioArgs(
        ['--target', 'staging', '--lame', '/usr/bin/lame\0--evil'],
        fixtureTargets,
      ),
    ).toThrow(/NUL character/);

    expect(() =>
      parsePregenerateVocabularyAudioArgs(['--target', 'noStorage'], fixtureTargets),
    ).toThrow(/no storage configuration/);
  });
});

describe('sensitive data redaction in scan, progress, summary and errors', () => {
  const secretDbUrl = 'postgresql://neondb_owner:ultraSecretDbPass42@ep-test.neon.tech/neondb';
  const secretS3Key = 'AKIA_VEXTO_SECRET_ACCESS_KEY_99';
  const secretS3Secret = 'neon_s3_secret_access_key_DO_NOT_LEAK_88';
  const secretEmail = 'private-member@secret.example';
  const secretLemma = 'quicksilver_secret_lemma';
  const secretExample = 'CONFIDENTIAL_EXAMPLE containing quicksilver_secret_lemma for test.';
  const secretReady = 'already_ready_secret_word';
  const allSecrets = [
    secretDbUrl,
    'ultraSecretDbPass42',
    secretS3Key,
    secretS3Secret,
    secretEmail,
    secretLemma,
    secretExample,
    secretReady,
  ];

  function createMemoryStore(texts: readonly string[], readyTexts: readonly string[]) {
    const readySet = new Set(readyTexts.map((text) => speechCacheKey(text, version)));
    let seq = 0;
    const store: VocabularyAudioPregenStore = {
      listVocabularyTexts: async () => texts,
      findReadyCacheKeys: async (keys) => new Set(keys.filter((key) => readySet.has(key))),
      claimSpeechRow: async (
        text: string,
        audioVersion: AudioVersion,
      ): Promise<ClaimedAudioRow> => {
        const key = speechCacheKey(text, audioVersion);
        seq += 1;
        const id = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
        return {
          created: !readySet.has(key),
          row: {
            id,
            objectKey: `speech/${id}.mp3`,
            state: readySet.has(key) ? 'ready' : 'pending',
            byteSize: readySet.has(key) ? 512 : null,
            durationMs: readySet.has(key) ? 400 : null,
          },
        };
      },
      markReady: async () => true,
      findLive: async () => undefined,
      deletePending: async () => true,
      retirePending: async () => true,
      deleteRetiring: async () => true,
    };
    return store;
  }

  it('never leaks lemmas, examples, emails, or credentials across dry-run, synthesis, and item failures', async () => {
    const oversizedSecret = `${secretExample} ${'secret '.repeat(50)}`;
    const store = createMemoryStore(
      [secretReady, secretLemma, secretExample, oversizedSecret],
      [secretReady],
    );
    const noopStorage: ObjectStorage = {
      putObject: async () => undefined,
      deleteObject: async () => undefined,
    };

    const outputLines: string[] = [];
    for (const dryRun of [true, false]) {
      const summary = await pregenerateVocabularyAudio({
        store,
        storage: noopStorage,
        dryRun,
        loadSynthesizer: async () => ({
          async synthesize(text) {
            if (text === secretExample) {
              throw new Error(
                `TTS crashed for ${secretEmail} ${secretExample} ${secretDbUrl} ${secretS3Key} ${secretS3Secret}`,
              );
            }
            return { mp3: new Uint8Array([0xff, 0xfb]), durationMs: 1_100 };
          },
        }),
        onScan: (scan) => {
          outputLines.push(formatPregenScanLine(scan));
        },
        onProgress: (event) => {
          outputLines.push(formatPregenItemLine(event));
        },
      });
      outputLines.push(formatPregenSummary(summary));
    }

    const combined = outputLines.join('\n');
    expect(combined).toContain('Scanned vocabulary audio candidates:');
    expect(combined).toContain('synthesized (1.1s audio)');
    expect(combined).toContain('failed (synthesis_error)');
    expect(combined).toContain('Summary:');
    for (const secret of allSecrets) {
      expect(combined).not.toContain(secret);
    }
  });

  it('redacts database URLs, S3 credentials, member emails, lemmas, and examples in describePregenError', () => {
    const driverErrors: unknown[] = [
      new Error(`Connection failed: ${secretDbUrl} ${secretEmail} ${secretLemma}`),
      Object.assign(new Error(`S3 AccessDenied key=${secretS3Key} secret=${secretS3Secret}`), {
        name: 'S3ServiceException',
        code: 'AccessDenied',
      }),
      Object.assign(new Error(`Socket timeout ${secretS3Secret} ${secretExample}`), {
        code: 'ETIMEDOUT',
      }),
      Object.assign(new Error(`SQL error ${secretDbUrl} ${secretEmail}`), {
        name: 'PostgresError',
        code: '57P01',
      }),
      new DrizzleQueryError(
        `SELECT lemma FROM vocabulary_cards -- ${secretDbUrl}`,
        [secretLemma, secretExample, secretEmail, secretS3Key, secretS3Secret],
        Object.assign(new Error(`column missing ${secretDbUrl}`), {
          name: 'PostgresError',
          code: '42703',
        }),
      ),
      new Error(`outer ${secretEmail}`, {
        cause: new Error(`inner ${secretDbUrl} ${secretS3Key} ${secretS3Secret} ${secretExample}`),
      }),
    ];

    for (const error of driverErrors) {
      const described = describePregenError(error);
      for (const secret of allSecrets) {
        expect(described).not.toContain(secret);
      }
    }
  });
});

describe('Web route security for modified vocabulary routes and pre-generated playback', () => {
  const params = <T>(value: T) => ({ params: Promise.resolve(value) });

  async function speechAudioRows(texts: readonly string[]) {
    const keys = texts.map((text) => speechCacheKey(text, version));
    return db.select().from(audioAssets).where(inArray(audioAssets.cacheKey, keys));
  }

  async function ttsUsageForOwner(ownerId: string) {
    return db
      .select()
      .from(usageRecords)
      .where(
        and(
          eq(usageRecords.ownerId, ownerId),
          inArray(usageRecords.kind, ['word_tts', 'example_tts']),
        ),
      );
  }

  it('never triggers background speech pre-synthesis on unauthenticated, non-member, revoked, unaccepted-terms, or cross-member vocabulary requests', async () => {
    const owner = await signInAsMember();
    const ownerLemma = uniqueLemma();
    const ownerLookup = await insertLookup(owner.id, { lemma: ownerLemma });
    const ownerCardId = await insertCard(owner.id, { lemma: ownerLemma });
    const ownerCard = await cardRows(ownerCardId);
    const ownerExampleId = ownerCard.examples[0].id;
    const trackedTexts = [
      ownerLemma,
      ...ownerLookup.examples,
      ...ownerCard.examples.map((example) => example.text),
    ];

    const callWriteRoutes = (lookupId: string) => [
      () => saveCardRoute(jsonRequest('/api/vocabulary', { operationId: randomUUID(), lookupId })),
      () =>
        replaceCardRoute(
          jsonRequest(`/api/vocabulary/${ownerCardId}/replace`, {
            operationId: randomUUID(),
            lookupId,
            updatedAt: ownerCard.card.updatedAt.toISOString(),
          }),
          params({ id: ownerCardId }),
        ),
      () =>
        refreshExampleRoute(
          jsonRequest(`/api/vocabulary/${ownerCardId}/examples/${ownerExampleId}/refresh`, {
            operationId: randomUUID(),
          }),
          params({ id: ownerCardId, exampleId: ownerExampleId }),
        ),
    ];

    const deniedCases: Array<[string, () => Promise<string | null>, ErrorCode]> = [
      [
        'without session',
        async () => {
          signOutOfClerk();
          return null;
        },
        'UNAUTHENTICATED',
      ],
      [
        'for non-member Clerk user',
        async () => {
          signInToClerk([{ address: uniqueEmail('pregen-outsider') }]);
          return null;
        },
        'NOT_A_MEMBER',
      ],
      [
        'for revoked member',
        async () => (await signInAsMember({ status: 'revoked' })).id,
        'NOT_A_MEMBER',
      ],
      [
        'for active member without accepted terms',
        async () => (await signInAsMember({ termsVersion: null })).id,
        'TERMS_REQUIRED',
      ],
    ];

    for (const [, arrange, expectedCode] of deniedCases) {
      const deniedMemberId = await arrange();
      for (const invoke of callWriteRoutes(ownerLookup.lookupId)) {
        await expectApiError(await invoke(), expectedCode);
      }
      await flushAfterTasks();
      expect(speech.requests).toEqual([]);
      if (deniedMemberId) {
        expect(await ttsUsageForOwner(deniedMemberId)).toEqual([]);
      }
    }

    // Cross-member intruder: active member with accepted terms gets 404 and triggers zero speech.
    const intruder = await signInAsMember();
    const intruderCardId = await insertCard(intruder.id, { lemma: ownerLemma });
    const intruderCard = await cardRows(intruderCardId);
    const intruderLookup = await insertLookup(intruder.id, { lemma: ownerLemma });

    const crossMemberCalls = [
      () =>
        saveCardRoute(
          jsonRequest('/api/vocabulary', {
            operationId: randomUUID(),
            lookupId: ownerLookup.lookupId,
          }),
        ),
      () =>
        replaceCardRoute(
          jsonRequest(`/api/vocabulary/${ownerCardId}/replace`, {
            operationId: randomUUID(),
            lookupId: intruderLookup.lookupId,
            updatedAt: ownerCard.card.updatedAt.toISOString(),
          }),
          params({ id: ownerCardId }),
        ),
      () =>
        replaceCardRoute(
          jsonRequest(`/api/vocabulary/${intruderCardId}/replace`, {
            operationId: randomUUID(),
            lookupId: ownerLookup.lookupId,
            updatedAt: intruderCard.card.updatedAt.toISOString(),
          }),
          params({ id: intruderCardId }),
        ),
      () =>
        refreshExampleRoute(
          jsonRequest(`/api/vocabulary/${ownerCardId}/examples/${ownerExampleId}/refresh`, {
            operationId: randomUUID(),
          }),
          params({ id: ownerCardId, exampleId: ownerExampleId }),
        ),
    ];

    for (const invoke of crossMemberCalls) {
      await expectNotFound(await invoke());
    }

    await flushAfterTasks();
    expect(speech.requests).toEqual([]);
    expect(await speechAudioRows(trackedTexts)).toEqual([]);
    expect(await ttsUsageForOwner(intruder.id)).toEqual([]);
    expect(await ttsUsageForOwner(owner.id)).toEqual([]);
  });

  it('enforces auth, membership, terms and card ownership for pre-generated card audio playback', async () => {
    const owner = await signInAsMember();
    const lemma = uniqueLemma();
    const cardId = await insertCard(owner.id, { lemma });
    const rows = await cardRows(cardId);
    const example = rows.examples[0];

    // Seed pre-generated ready audio rows directly as the offline CLI would.
    const storage = objectStorageFromEnv();
    for (const text of [lemma, example.text]) {
      const id = randomUUID();
      const objectKey = `speech/${id}.mp3`;
      await storage.putObject(objectKey, new Uint8Array([0xff, 0xfb]), AUDIO_CONTENT_TYPE);
      await db.insert(audioAssets).values({
        id,
        cacheKey: speechCacheKey(normalizeSpeechText(text), version),
        objectKey,
        state: 'ready',
        byteSize: 2,
        durationMs: 500,
        voice: version.voice,
        modelRevision: version.modelRevision,
        encoding: version.encoding,
      });
    }

    const playbackCalls = [
      () => requestPlayback(jsonRequest('/api/media/playback', { kind: 'card-word', cardId })),
      () =>
        requestPlayback(
          jsonRequest('/api/media/playback', {
            kind: 'card-example',
            cardId,
            exampleId: example.id,
          }),
        ),
    ];

    signOutOfClerk();
    for (const invoke of playbackCalls) {
      await expectApiError(await invoke(), 'UNAUTHENTICATED');
    }

    await signInAsMember({ status: 'revoked' });
    for (const invoke of playbackCalls) {
      await expectApiError(await invoke(), 'NOT_A_MEMBER');
    }

    await signInAsMember({ termsVersion: null });
    for (const invoke of playbackCalls) {
      await expectApiError(await invoke(), 'TERMS_REQUIRED');
    }

    // Another active member cannot play owner's card even though the shared audio rows are ready.
    await signInAsMember();
    for (const invoke of playbackCalls) {
      await expectNotFound(await invoke());
    }

    // The owner gets immediate playback from the pre-generated audio without calling vexto-tts.
    actAsClerkUser(owner.clerkUserId);
    for (const invoke of playbackCalls) {
      const body = (await readSuccess(await invoke())) as { data: { durationMs: number } };
      expect(body.data.durationMs).toBe(500);
    }
    expect(speech.requests).toEqual([]);
  });
});
