// Integration tests for offline vocabulary card audio pre-generation against real PostgreSQL and
// S3Mock (.docs/design/rules.md, 朗读和存储上限 -> 本机离线预生成词卡读音;
// .docs/design/interfaces.md, task pregenerate-vocabulary-audio): multi-member and archived card
// scanning, whitespace/NFC deduplication, dry-run zero-side-effect pre-checks, real MP3 encoding
// with mono 32 kbps and OpenRAIL-M ID3 comment, idempotent re-runs, Web playback reuse without
// calling vexto-tts, self-created vs. concurrent pending row failure cleanup, and invalid DB text
// handling.
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as requestPlayback } from '../src/app/api/media/playback/route.ts';
import { actAsClerkUser, createMember, signInAsMember } from '../src/features/account/testing.ts';
import {
  AUDIO_CONTENT_TYPE,
  audioAssets,
  claimSpeechAudioRow,
  normalizeSpeechText,
  SPEECH_TEXT_MAX_LENGTH,
  speechCacheKey,
} from '../src/features/audio/index.ts';
import { jobLeases, synthesisCpuMonths } from '../src/features/collection/server/schema.ts';
import { isolatedDatabase, type IsolatedDatabase } from '../src/features/collection/testing.ts';
import { playbackServices, readySpeechAudio } from '../src/features/playback/index.ts';
import {
  speechServiceDouble,
  stubSpeechService,
  TEST_SPEECH_SERVICE_URL,
} from '../src/features/playback/testing.ts';
import {
  NarrationError,
  readMp3,
  resolveLocalMp3Encoder,
  type Mp3Encoder,
} from '../src/features/speech/index.ts';
import {
  mp3Encoder,
  SAMPLES_PER_CHARACTER,
  TEST_SAMPLE_RATE,
  toneEngine,
} from '../src/features/speech/testing.ts';
import { usageRecords } from '../src/features/usage/index.ts';
import {
  FINAL_ROUND,
  vocabularyCards,
  vocabularyExamples,
} from '../src/features/vocabulary/index.ts';
import { cardRows, insertCard } from '../src/features/vocabulary/testing.ts';
import { jsonRequest, readSuccess } from '../src/lib/api/testing.ts';
import { speechConfig, speechVersionOf } from '../src/lib/config/speech-config.ts';
import { closeDatabase, getDatabase } from '../src/lib/db/client.ts';
import { sha256Hex } from '../src/lib/digest.ts';
import {
  IMMUTABLE_AUDIO_CACHE_CONTROL,
  objectStorageFromEnv,
  type ObjectStorage,
} from '../src/lib/storage/object-storage.ts';
import { testBucket } from '../src/lib/storage/testing.ts';
import {
  createLocalSpeechItemSynthesizer,
  drizzleVocabularyAudioStore,
  pregenerateVocabularyAudio,
  type SpeechItemSynthesizer,
  type VocabularyAudioPregenItemEvent,
  type VocabularyAudioPregenScan,
} from './lib/vocabulary-audio-pregen.ts';

vi.mock(
  '@clerk/nextjs/server',
  async () => (await import('../src/features/account/testing.ts')).clerkServerStandIn,
);
vi.mock('next/server', async () =>
  (await import('../src/features/account/testing.ts')).nextServerStandIn(),
);

const version = speechVersionOf(speechConfig);
const speech = speechServiceDouble();

let isolated: IsolatedDatabase;
let storage: ObjectStorage;

function resolveTestMp3Encoder(): Mp3Encoder {
  try {
    return resolveLocalMp3Encoder(speechConfig).encoder;
  } catch {
    return mp3Encoder(speechConfig.encoding.comment);
  }
}

async function resetTables() {
  const db = getDatabase();
  await db.execute(sql`
    TRUNCATE vocabulary_cards, vocabulary_examples, review_progress, translation_sets,
      lookup_entries, examples, audio_assets, usage_records, synthesis_cpu_months,
      operation_receipts, members CASCADE`);
  await db.execute(sql`
    UPDATE job_leases SET holder = NULL, expires_at = '-infinity'`);
}

async function seedReadyAudio(text: string) {
  const db = getDatabase();
  const normalized = normalizeSpeechText(text);
  const id = randomUUID();
  const objectKey = `speech/${id}.mp3`;
  const body = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  await storage.putObject(objectKey, body, AUDIO_CONTENT_TYPE);
  await db.insert(audioAssets).values({
    id,
    cacheKey: speechCacheKey(normalized, version),
    objectKey,
    state: 'ready',
    byteSize: body.byteLength,
    durationMs: 777,
    voice: version.voice,
    modelRevision: version.modelRevision,
    encoding: version.encoding,
  });
  return { id, objectKey };
}

async function insertRawCardWithExamples(
  ownerId: string,
  lemma: string,
  exampleTexts: readonly string[],
) {
  const db = getDatabase();
  const [card] = await db
    .insert(vocabularyCards)
    .values({
      ownerId,
      lemma,
      lemmaKey: normalizeSpeechText(lemma).toLowerCase() || 'blank',
      pos: 'noun',
      meaningZh: '测试词条',
      acceptedForms: [lemma],
    })
    .returning({ id: vocabularyCards.id });
  const insertedExamples = await db
    .insert(vocabularyExamples)
    .values(
      exampleTexts.map((text, position) => ({
        cardId: card.id,
        position,
        text,
        targetRanges: [[0, 1] as [number, number]],
        contentHash: sha256Hex(`${card.id}:${position}:${text}`),
      })),
    )
    .returning({ id: vocabularyExamples.id, text: vocabularyExamples.text });
  return { cardId: card.id, examples: insertedExamples };
}

async function audioRowsFor(text: string) {
  return getDatabase()
    .select()
    .from(audioAssets)
    .where(eq(audioAssets.cacheKey, speechCacheKey(text, version)));
}

async function readLeaseSnapshot() {
  return getDatabase()
    .select({
      name: jobLeases.name,
      holder: jobLeases.holder,
      expiresAtText: sql<string>`${jobLeases.expiresAt}::text`,
    })
    .from(jobLeases);
}

async function assertNoPipelineSideEffects(
  initialLeases: ReadonlyArray<{ name: string; holder: string | null; expiresAtText: string }>,
) {
  const db = getDatabase();
  const [usageCount] = await db.select({ count: sql<number>`count(*)::int` }).from(usageRecords);
  const [cpuCount] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(synthesisCpuMonths);
  const leases = await readLeaseSnapshot();
  expect(usageCount.count).toBe(0);
  expect(cpuCount.count).toBe(0);
  expect(leases).toEqual(initialLeases);
  expect(leases.every((lease) => lease.holder === null)).toBe(true);
}

beforeAll(async () => {
  isolated = await isolatedDatabase();
  await closeDatabase();
  vi.stubEnv('DATABASE_URL', isolated.url);
  vi.stubEnv('TTS_SERVICE_URL', TEST_SPEECH_SERVICE_URL);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  storage = objectStorageFromEnv();
  speech.server.listen();
}, 120_000);

beforeEach(async () => {
  await resetTables();
  speech.reset();
});

afterEach(() => {
  speech.reset();
});

afterAll(async () => {
  speech.server.close();
  await closeDatabase();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await isolated?.close();
});

describe('multi-member, archived cards, deduplication and --dry-run', () => {
  it('scans all members including archived cards, deduplicates whitespace/NFC variants, and performs zero writes in --dry-run', async () => {
    const memberA = await createMember();
    const memberB = await createMember();

    // Member A: one archived card (all three modes at FINAL_ROUND = 7) and one normal card.
    const archivedExamples: [string, string] = [
      'Resilient teams adapt quickly when conditions shift.',
      'A resilient bridge endures heavy coastal winds.',
    ];
    await insertCard(memberA.id, {
      lemma: 'resilient',
      examples: archivedExamples,
      progress: {
        speak: { round: FINAL_ROUND, dueAt: null },
        spell: { round: FINAL_ROUND, dueAt: null },
        translate: { round: FINAL_ROUND, dueAt: null },
      },
    });
    await insertRawCardWithExamples(memberA.id, 'caf\u00e9', ['The caf\u00e9 served warm tea.']);

    // Member B: NFD + whitespace variants duplicating member A's lemma and example, plus a new example.
    await insertRawCardWithExamples(memberB.id, '  cafe\u0301  ', [
      'The   cafe\u0301\tserved  warm tea.',
      'Quiet mornings at the caf\u00e9 invite focus.',
    ]);

    // Pre-seed one ready audio row for the archived card's lemma.
    const readySeed = await seedReadyAudio('resilient');

    const storageSpy: ObjectStorage = {
      putObject: vi.fn(storage.putObject.bind(storage)),
      deleteObject: vi.fn(storage.deleteObject.bind(storage)),
    };
    const loadSynthesizer = vi.fn(async (): Promise<SpeechItemSynthesizer> => {
      throw new Error('Synthesizer must not load in --dry-run');
    });
    const scans: VocabularyAudioPregenScan[] = [];
    const events: VocabularyAudioPregenItemEvent[] = [];

    const summary = await pregenerateVocabularyAudio({
      store: drizzleVocabularyAudioStore(getDatabase()),
      storage: storageSpy,
      loadSynthesizer,
      dryRun: true,
      onScan: (scan) => scans.push(scan),
      onProgress: (event) => events.push(event),
    });

    // Unique normalized texts:
    // 1. "resilient" (ready)
    // 2. "Resilient teams adapt quickly when conditions shift." (missing)
    // 3. "A resilient bridge endures heavy coastal winds." (missing)
    // 4. "café" (missing, deduplicated across member A and member B)
    // 5. "The café served warm tea." (missing, deduplicated across member A and member B)
    // 6. "Quiet mornings at the café invite focus." (missing)
    expect(scans).toEqual([{ total: 6, missing: 5, skippedReady: 1, skippedInvalid: 0 }]);
    expect(summary).toEqual({
      dryRun: true,
      total: 6,
      synthesized: 0,
      missing: 5,
      skippedReady: 1,
      skippedInvalid: 0,
      failed: 0,
    });
    expect(events).toEqual([]);
    expect(loadSynthesizer).not.toHaveBeenCalled();
    expect(storageSpy.putObject).not.toHaveBeenCalled();
    expect(storageSpy.deleteObject).not.toHaveBeenCalled();

    const rows = await getDatabase().select().from(audioAssets);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: readySeed.id, state: 'ready', durationMs: 777 });
  });
});

describe('real MP3 encoding, idempotent re-run, and Web playback reuse', () => {
  it('uploads valid mono 32 kbps MP3s with the OpenRAIL-M ID3 comment, skips on re-run, and serves Web playback without vexto-tts', async () => {
    const memberA = await signInAsMember();
    const memberB = await createMember();

    const archivedLemma = 'resilient';
    const archivedExamples: [string, string] = [
      'Resilient hulls handle rough ocean swells.',
      'Engineers value resilient power grids.',
    ];
    const archivedCardId = await insertCard(memberA.id, {
      lemma: archivedLemma,
      examples: archivedExamples,
      progress: {
        speak: { round: FINAL_ROUND, dueAt: null },
        spell: { round: FINAL_ROUND, dueAt: null },
        translate: { round: FINAL_ROUND, dueAt: null },
      },
    });
    const archivedRows = await cardRows(archivedCardId);

    // Member B shares the archived lemma with extra whitespace and adds one new example.
    const sharedExample = 'Steady habits build resilient memory.';
    await insertRawCardWithExamples(memberB.id, '  resilient  ', [
      archivedExamples[0],
      sharedExample,
    ]);

    // One example is already ready before the pre-generation run.
    await seedReadyAudio(archivedExamples[1]);

    const initialLeases = await readLeaseSnapshot();

    const engine = toneEngine();
    const encoder = resolveTestMp3Encoder();
    const loadSynthesizer = vi.fn(async () => createLocalSpeechItemSynthesizer(engine, encoder));

    const summary = await pregenerateVocabularyAudio({
      store: drizzleVocabularyAudioStore(getDatabase()),
      storage,
      loadSynthesizer,
    });

    const newlySynthesized = [archivedLemma, archivedExamples[0], sharedExample];
    expect(summary).toEqual({
      dryRun: false,
      total: 4,
      synthesized: 3,
      missing: 0,
      skippedReady: 1,
      skippedInvalid: 0,
      failed: 0,
    });
    expect(loadSynthesizer).toHaveBeenCalledTimes(1);
    expect(engine.texts.slice().sort()).toEqual(newlySynthesized.slice().sort());

    const bucket = testBucket();
    for (const text of newlySynthesized) {
      const rows = await audioRowsFor(text);
      expect(rows).toHaveLength(1);
      const [row] = rows;
      const expectedDurationMs = Math.round(
        (text.length * SAMPLES_PER_CHARACTER * 1000) / TEST_SAMPLE_RATE,
      );
      expect(row).toMatchObject({
        state: 'ready',
        objectKey: `speech/${row.id}.mp3`,
        durationMs: expectedDurationMs,
        voice: version.voice,
        modelRevision: version.modelRevision,
        encoding: version.encoding,
      });

      const stored = await bucket.read(row.objectKey);
      const meta = await bucket.head(row.objectKey);
      expect(stored.contentType).toBe(AUDIO_CONTENT_TYPE);
      expect(meta.cacheControl).toBe(IMMUTABLE_AUDIO_CACHE_CONTROL);
      expect(stored.bytes.byteLength).toBe(row.byteSize);

      const mp3 = readMp3(stored.bytes);
      expect(mp3).toMatchObject({
        comment: speechConfig.encoding.comment,
        bitratesKbps: [speechConfig.encoding.bitrateKbps],
        sampleRateHz: speechConfig.encoding.sampleRateHz,
        channelMode: 'mono',
      });
      expect(mp3.durationMs).toBeGreaterThanOrEqual(expectedDurationMs);
      expect(mp3.durationMs).toBeLessThan(expectedDurationMs + 200);
    }

    await assertNoPipelineSideEffects(initialLeases);

    // Idempotent second run skips all candidates and never loads the synthesizer.
    const secondLoad = vi.fn(async (): Promise<SpeechItemSynthesizer> => {
      throw new Error('Synthesizer must not load when all items are already ready');
    });
    const rerun = await pregenerateVocabularyAudio({
      store: drizzleVocabularyAudioStore(getDatabase()),
      storage,
      loadSynthesizer: secondLoad,
    });
    expect(rerun).toEqual({
      dryRun: false,
      total: 4,
      synthesized: 0,
      missing: 0,
      skippedReady: 4,
      skippedInvalid: 0,
      failed: 0,
    });
    expect(secondLoad).not.toHaveBeenCalled();

    // Web playback via readySpeechAudio and POST /api/media/playback immediately serves the
    // pre-generated rows without invoking vexto-tts or writing usage_records.
    const [lemmaRow] = await audioRowsFor(archivedLemma);
    const [firstExampleRow] = await audioRowsFor(archivedExamples[0]);

    const failingPlayback = {
      ...playbackServices(),
      speechService: stubSpeechService(new Error('vexto-tts must not be called')),
    };
    expect(
      await readySpeechAudio(failingPlayback, {
        text: archivedLemma,
        usageKind: 'word_tts',
        ownerId: memberA.id,
      }),
    ).toEqual({ objectKey: lemmaRow.objectKey, durationMs: lemmaRow.durationMs });
    expect(
      await readySpeechAudio(failingPlayback, {
        text: archivedExamples[0],
        usageKind: 'example_tts',
        ownerId: memberA.id,
      }),
    ).toEqual({ objectKey: firstExampleRow.objectKey, durationMs: firstExampleRow.durationMs });

    actAsClerkUser(memberA.clerkUserId);
    speech.answerWith('refuse');

    const wordPlayback = (await readSuccess(
      await requestPlayback(
        jsonRequest('/api/media/playback', { kind: 'card-word', cardId: archivedCardId }),
      ),
    )) as { data: { url: string; durationMs: number } };
    const examplePlayback = (await readSuccess(
      await requestPlayback(
        jsonRequest('/api/media/playback', {
          kind: 'card-example',
          cardId: archivedCardId,
          exampleId: archivedRows.examples[0].id,
        }),
      ),
    )) as { data: { url: string; durationMs: number } };

    expect(new URL(wordPlayback.data.url).pathname).toBe(
      `/${process.env.S3_BUCKET}/${lemmaRow.objectKey}`,
    );
    expect(wordPlayback.data.durationMs).toBe(lemmaRow.durationMs);
    expect(new URL(examplePlayback.data.url).pathname).toBe(
      `/${process.env.S3_BUCKET}/${firstExampleRow.objectKey}`,
    );
    expect(examplePlayback.data.durationMs).toBe(firstExampleRow.durationMs);
    expect(speech.requests).toEqual([]);
    await assertNoPipelineSideEffects(initialLeases);
  }, 60_000);
});

describe('failure cleanup, concurrent pending protection, and invalid DB text', () => {
  it('cleans up self-created pending rows and uploaded objects on synthesis, upload, or markReady failures while completing remaining items', async () => {
    const member = await createMember();
    await insertRawCardWithExamples(member.id, 'fail-synth', [
      'fail-upload',
      'fail-after-upload',
      'succeeds-cleanly',
    ]);

    const baseStore = drizzleVocabularyAudioStore(getDatabase());
    const fastSynthesizer = createLocalSpeechItemSynthesizer(
      toneEngine(),
      mp3Encoder(speechConfig.encoding.comment),
    );

    let failUploadKey = '';
    let failAfterUploadKey = '';
    const failUploadCacheKey = speechCacheKey('fail-upload', version);
    const failAfterUploadCacheKey = speechCacheKey('fail-after-upload', version);
    let failAfterUploadAudioId = '';

    const store = {
      ...baseStore,
      async claimSpeechRow(text: string, audioVersion: typeof version) {
        const claimed = await baseStore.claimSpeechRow(text, audioVersion);
        if (claimed.row.id && speechCacheKey(text, audioVersion) === failUploadCacheKey) {
          failUploadKey = claimed.row.objectKey;
        }
        if (claimed.row.id && speechCacheKey(text, audioVersion) === failAfterUploadCacheKey) {
          failAfterUploadKey = claimed.row.objectKey;
          failAfterUploadAudioId = claimed.row.id;
        }
        return claimed;
      },
      async markReady(audioId: string, audio: { byteSize: number; durationMs: number }) {
        if (audioId === failAfterUploadAudioId) {
          throw new Error('simulated post-upload database error');
        }
        return baseStore.markReady(audioId, audio);
      },
    };

    const interceptedStorage: ObjectStorage = {
      async putObject(key, body, contentType, options) {
        if (key === failUploadKey) {
          throw new Error('simulated S3 put failure');
        }
        await storage.putObject(key, body, contentType, options);
      },
      deleteObject(key) {
        return storage.deleteObject(key);
      },
    };

    const summary = await pregenerateVocabularyAudio({
      store,
      storage: interceptedStorage,
      loadSynthesizer: async () => ({
        async synthesize(text) {
          if (text === 'fail-synth') {
            throw new NarrationError('synthesis', 'simulated synthesis failure');
          }
          return fastSynthesizer.synthesize(text);
        },
      }),
    });

    expect(summary).toEqual({
      dryRun: false,
      total: 4,
      synthesized: 1,
      missing: 0,
      skippedReady: 0,
      skippedInvalid: 0,
      failed: 3,
    });

    const bucket = testBucket();
    expect(await audioRowsFor('fail-synth')).toEqual([]);
    expect(await audioRowsFor('fail-upload')).toEqual([]);
    expect(await audioRowsFor('fail-after-upload')).toEqual([]);
    expect(failUploadKey).not.toBe('');
    expect(failAfterUploadKey).not.toBe('');
    expect(await bucket.has(failUploadKey)).toBe(false);
    expect(await bucket.has(failAfterUploadKey)).toBe(false);

    const [okRow] = await audioRowsFor('succeeds-cleanly');
    expect(okRow.state).toBe('ready');
    expect(await bucket.has(okRow.objectKey)).toBe(true);
  });

  it('leaves a retiring row in PostgreSQL when S3 delete fails after a post-upload error so scheduled cleanup can retry', async () => {
    const member = await createMember();
    await insertRawCardWithExamples(member.id, 'retiring-on-s3-delete-fail', ['recovers-cleanly']);

    const baseStore = drizzleVocabularyAudioStore(getDatabase());
    const fastSynthesizer = createLocalSpeechItemSynthesizer(
      toneEngine(),
      mp3Encoder(speechConfig.encoding.comment),
    );
    const targetCacheKey = speechCacheKey('retiring-on-s3-delete-fail', version);
    let targetAudioId = '';
    let targetObjectKey = '';

    const store = {
      ...baseStore,
      async claimSpeechRow(text: string, audioVersion: typeof version) {
        const claimed = await baseStore.claimSpeechRow(text, audioVersion);
        if (speechCacheKey(text, audioVersion) === targetCacheKey) {
          targetAudioId = claimed.row.id;
          targetObjectKey = claimed.row.objectKey;
        }
        return claimed;
      },
      async markReady(audioId: string, audio: { byteSize: number; durationMs: number }) {
        if (audioId === targetAudioId) {
          throw new Error('simulated markReady failure');
        }
        return baseStore.markReady(audioId, audio);
      },
    };

    const interceptedStorage: ObjectStorage = {
      putObject: (key, body, contentType, options) =>
        storage.putObject(key, body, contentType, options),
      async deleteObject(key) {
        if (key === targetObjectKey) {
          throw new Error('simulated transient S3 delete failure');
        }
        return storage.deleteObject(key);
      },
    };

    const summary = await pregenerateVocabularyAudio({
      store,
      storage: interceptedStorage,
      loadSynthesizer: async () => fastSynthesizer,
    });

    expect(summary).toEqual({
      dryRun: false,
      total: 2,
      synthesized: 1,
      missing: 0,
      skippedReady: 0,
      skippedInvalid: 0,
      failed: 1,
    });

    const retiringRows = await audioRowsFor('retiring-on-s3-delete-fail');
    expect(retiringRows).toHaveLength(1);
    expect(retiringRows[0]).toMatchObject({
      id: targetAudioId,
      objectKey: targetObjectKey,
      state: 'retiring',
    });
    expect(await testBucket().has(targetObjectKey)).toBe(true);

    const [okRow] = await audioRowsFor('recovers-cleanly');
    expect(okRow.state).toBe('ready');
    expect(await testBucket().has(okRow.objectKey)).toBe(true);
  });

  it('preserves a pre-existing concurrent pending row when synthesis fails and still completes remaining items', async () => {
    const member = await createMember();
    await insertRawCardWithExamples(member.id, 'concurrent-pending', ['subsequent-valid']);

    // Simulate another process having already inserted the pending row.
    const preExisting = await claimSpeechAudioRow(getDatabase(), 'concurrent-pending', version);
    expect(preExisting.created).toBe(true);
    expect(preExisting.row.state).toBe('pending');

    const fastSynthesizer = createLocalSpeechItemSynthesizer(
      toneEngine(),
      mp3Encoder(speechConfig.encoding.comment),
    );
    const summary = await pregenerateVocabularyAudio({
      store: drizzleVocabularyAudioStore(getDatabase()),
      storage,
      loadSynthesizer: async () => ({
        async synthesize(text) {
          if (text === 'concurrent-pending') {
            throw new NarrationError('synthesis', 'simulated failure on concurrent row');
          }
          return fastSynthesizer.synthesize(text);
        },
      }),
    });

    expect(summary).toEqual({
      dryRun: false,
      total: 2,
      synthesized: 1,
      missing: 0,
      skippedReady: 0,
      skippedInvalid: 0,
      failed: 1,
    });

    const [stillPending] = await audioRowsFor('concurrent-pending');
    expect(stillPending).toMatchObject({
      id: preExisting.row.id,
      objectKey: preExisting.row.objectKey,
      state: 'pending',
    });

    const [okRow] = await audioRowsFor('subsequent-valid');
    expect(okRow.state).toBe('ready');
    expect(await testBucket().has(okRow.objectKey)).toBe(true);
  });

  it('counts whitespace-only and over-300-char database texts as skippedInvalid while synthesizing remaining valid items', async () => {
    const member = await createMember();
    const oversizedExample = 'x'.repeat(SPEECH_TEXT_MAX_LENGTH + 1);
    const validExample = 'Valid example remains audible.';
    await insertRawCardWithExamples(member.id, '   \t\n  ', [oversizedExample, validExample]);

    const store = drizzleVocabularyAudioStore(getDatabase());
    const drySummary = await pregenerateVocabularyAudio({
      store,
      storage,
      dryRun: true,
      loadSynthesizer: async () => {
        throw new Error('Must not load in dry-run');
      },
    });
    expect(drySummary).toEqual({
      dryRun: true,
      total: 3,
      synthesized: 0,
      missing: 1,
      skippedReady: 0,
      skippedInvalid: 2,
      failed: 0,
    });

    const fastSynthesizer = createLocalSpeechItemSynthesizer(
      toneEngine(),
      mp3Encoder(speechConfig.encoding.comment),
    );
    const realSummary = await pregenerateVocabularyAudio({
      store,
      storage,
      loadSynthesizer: async () => fastSynthesizer,
    });
    expect(realSummary).toEqual({
      dryRun: false,
      total: 3,
      synthesized: 1,
      missing: 0,
      skippedReady: 0,
      skippedInvalid: 2,
      failed: 0,
    });

    const allAudio = await getDatabase().select().from(audioAssets);
    expect(allAudio).toHaveLength(1);
    expect(allAudio[0]).toMatchObject({
      cacheKey: speechCacheKey(validExample, version),
      state: 'ready',
    });
    expect(await testBucket().has(allAudio[0].objectKey)).toBe(true);
  });
});
