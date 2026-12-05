// Integration tests for local article import against real PostgreSQL and S3Mock: file/directory
// parsing, static display sources, 150-3000 import word limits, English sentence splitting and
// timings, body_hash deduplication, dry-run mode, partial failure cleanup, concurrent body_hash
// rollback, isolation from collection state tables, and storage eviction exemption.
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectionConfig } from '../../../lib/config/collection-config.ts';
import { sharedConfig, type SharedConfig } from '../../../lib/config/shared-config.ts';
import { speechConfig } from '../../../lib/config/speech-config.ts';
import type { Database } from '../../../lib/db/client.ts';
import { sha256Hex } from '../../../lib/digest.ts';
import {
  createObjectStorage,
  storageSettingsFromEnv,
  type ObjectStorage,
} from '../../../lib/storage/object-storage.ts';
import { articleSentences, articles } from '../../articles/index.ts';
import { AUDIO_CONTENT_TYPE, audioAssets } from '../../audio/index.ts';
import { usageRecords } from '../../usage/index.ts';
import {
  articleParagraphs,
  isolatedDatabase,
  resetCollectionTables,
  testBucket,
  type IsolatedDatabase,
} from '../testing.ts';
import {
  ArticleSynthesisError,
  type ArticleSynthesisRequest,
  type ArticleSynthesizer,
  type SynthesizedArticle,
} from './article-synthesizer.ts';
import { importLocalArticles, type LocalArticleImportItemResult } from './local-article-import.ts';
import { feedCursors, jobLeases, seenItems, synthesisCpuMonths } from './schema.ts';
import { buildEnglishArticleBody } from './sentence-splitter.ts';
import { createAudioStorageRoom } from './storage-room.ts';

let db: IsolatedDatabase;
let database: Database;
let storage: ObjectStorage;
let workDir: string;

const bucket = () => testBucket();

const STATIC_SOURCE_KEY = 'curated-essays';
const sharedWithStaticSource: SharedConfig = {
  ...sharedConfig,
  feeds: [
    ...sharedConfig.feeds,
    {
      key: STATIC_SOURCE_KEY,
      name: 'Curated Essays',
      category: 'science',
      mark: 'CE',
      color: '#1b5e20',
      attribution: 'Curated by the owner.',
    },
  ],
};

type UploadingSynthesizer = {
  load: () => Promise<ArticleSynthesizer>;
  loads: number;
  requests: ArticleSynthesisRequest[];
  uploadedKeys: string[];
  onSynthesize?: (request: ArticleSynthesisRequest) => Promise<void>;
};

function makeUploadingSynthesizer(
  onSynthesize?: (request: ArticleSynthesisRequest) => Promise<void>,
): UploadingSynthesizer {
  const voice = {
    provider: 'test-speech',
    model: 'supertonic-3',
    voice: 'F1',
    modelRevision: 'test-revision',
    encoding: 'mp3-mono-32k-test',
  };
  const tracker: UploadingSynthesizer = {
    loads: 0,
    requests: [],
    uploadedKeys: [],
    onSynthesize,
    async load() {
      tracker.loads += 1;
      return {
        voice,
        async synthesize(request): Promise<SynthesizedArticle> {
          tracker.requests.push(request);
          if (tracker.onSynthesize) {
            await tracker.onSynthesize(request);
          }
          const payload = new Uint8Array([
            0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
          ]);
          await storage.putObject(request.objectKey, payload, AUDIO_CONTENT_TYPE);
          tracker.uploadedKeys.push(request.objectKey);
          const count = request.sentences.length;
          return {
            byteSize: 4000 * count,
            durationMs: 1000 * count,
            sentenceTimings: request.sentences.map((_, index) => ({
              startMs: index * 1000,
              endMs: index * 1000 + 850,
            })),
            cpuMs: 20,
          };
        },
      };
    },
  };
  return tracker;
}

beforeAll(async () => {
  db = await isolatedDatabase();
  database = db.database;
  storage = createObjectStorage(storageSettingsFromEnv());
}, 120_000);

afterAll(async () => {
  await db?.close();
});

beforeEach(async () => {
  await resetCollectionTables(database);
  workDir = await mkdtemp(path.join(tmpdir(), 'vexto-import-'));
  vi.restoreAllMocks();
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

afterEach(async () => {
  if (workDir) {
    await rm(workDir, { recursive: true, force: true });
  }
});

async function writeFixture(relativeName: string, content: string): Promise<string> {
  const fullPath = path.join(workDir, relativeName);
  await writeFile(fullPath, content, 'utf8');
  return fullPath;
}

async function countRows(
  table: typeof seenItems | typeof feedCursors | typeof synthesisCpuMonths | typeof usageRecords,
) {
  const [row] = await database.select({ count: sql<number>`count(*)::int` }).from(table);
  return row.count;
}

describe('importLocalArticles', () => {
  it('imports a directory of .md, .txt and .json files for a static display source, ignoring hidden files', async () => {
    const mdParagraphs = articleParagraphs('alpha', 20); // 200 words
    const txtParagraphs = articleParagraphs('beta', 22); // 220 words
    const jsonParagraphs = articleParagraphs('gamma', 120); // 1200 words (>1100!)

    await writeFixture('.hidden.md', `# Secret\n\n${articleParagraphs('hidden', 20).join('\n\n')}`);
    await writeFixture('README.html', '<p>ignored</p>');
    await writeFixture(
      '01-alpha.md',
      [
        '---',
        'author: Ada Lovelace',
        'collectedAt: 2026-12-01T10:00:00Z',
        '---',
        '# Alpha Research Essay',
        '',
        ...mdParagraphs.flatMap((p) => [p, '']),
      ].join('\n'),
    );
    await writeFixture('02-beta.txt', txtParagraphs.join('\n\n'));
    await writeFixture(
      '03-gamma.json',
      JSON.stringify([
        {
          title: 'Gamma Long Essay',
          paragraphs: jsonParagraphs,
          sourceUrl: 'https://example.org/gamma',
        },
        {
          title: 'Too Short Essay',
          paragraphs: articleParagraphs('short', 5), // 50 words (<150)
        },
        {
          title: 'Too Long Essay',
          paragraphs: articleParagraphs('huge', 310), // 3100 words (>3000)
        },
      ]),
    );

    const progress: LocalArticleImportItemResult[] = [];
    const synth = makeUploadingSynthesizer();

    const summary = await importLocalArticles({
      inputPath: workDir,
      feedKey: STATIC_SOURCE_KEY,
      database,
      storage,
      synthesizer: synth.load,
      shared: sharedWithStaticSource,
      onProgress: (event) => progress.push(event),
    });

    expect(summary).toMatchObject({
      total: 5,
      imported: 3,
      skippedDuplicate: 0,
      skippedInvalid: 2,
      failed: 0,
      dryRun: false,
    });
    expect(progress.map((item) => [item.label, item.status, item.reason])).toEqual([
      ['01-alpha.md', 'imported', undefined],
      ['02-beta.txt', 'imported', undefined],
      ['03-gamma.json#1', 'imported', undefined],
      ['03-gamma.json#2', 'skipped_invalid', 'word_count'],
      ['03-gamma.json#3', 'skipped_invalid', 'word_count'],
    ]);
    expect(synth.loads).toBe(1);
    expect(synth.requests).toHaveLength(3);

    const rows = await database.select().from(articles).orderBy(asc(articles.title));
    expect(rows).toHaveLength(3);
    expect(
      rows.map((r) => ({
        title: r.title,
        feedKey: r.feedKey,
        categoryKey: r.categoryKey,
        origin: r.origin,
        state: r.state,
        sourceUrl: r.sourceUrl,
      })),
    ).toEqual([
      {
        title: '02-beta',
        feedKey: STATIC_SOURCE_KEY,
        categoryKey: 'science',
        origin: 'import',
        state: 'ready',
        sourceUrl: null,
      },
      {
        title: 'Alpha Research Essay',
        feedKey: STATIC_SOURCE_KEY,
        categoryKey: 'science',
        origin: 'import',
        state: 'ready',
        sourceUrl: null,
      },
      {
        title: 'Gamma Long Essay',
        feedKey: STATIC_SOURCE_KEY,
        categoryKey: 'science',
        origin: 'import',
        state: 'ready',
        sourceUrl: 'https://example.org/gamma',
      },
    ]);
    expect(rows[1].author).toBe('Ada Lovelace');
    expect(rows[1].collectedAt?.toISOString()).toBe('2026-12-01T10:00:00.000Z');

    for (const key of synth.uploadedKeys) {
      expect(await bucket().has(key)).toBe(true);
    }

    // Collection-only state tables remain completely untouched.
    expect(await countRows(seenItems)).toBe(0);
    expect(await countRows(feedCursors)).toBe(0);
    expect(await countRows(synthesisCpuMonths)).toBe(0);
    expect(await countRows(usageRecords)).toBe(0);
    const [lease] = await database.select().from(jobLeases);
    expect(lease.holder).toBeNull();
  });

  it('applies English sentence splitting (abbreviations and independent-clause semicolons) and stores sentence timings', async () => {
    const specialParagraph =
      'Dr. Elena Vance visited the U.S. observatory in winter (p. 42). ' +
      'The atmospheric sensors stabilized quickly; the engineers recorded every thermal reading overnight.';
    const padding = articleParagraphs('splitcheck', 18);
    const filePath = await writeFixture(
      'single.json',
      JSON.stringify({
        title: 'Observatory Notes',
        paragraphs: [specialParagraph, ...padding],
      }),
    );

    const synth = makeUploadingSynthesizer();
    const summary = await importLocalArticles({
      inputPath: filePath,
      feedKey: STATIC_SOURCE_KEY,
      categoryKey: 'technology',
      database,
      storage,
      synthesizer: synth.load,
      shared: sharedWithStaticSource,
    });

    expect(summary.imported).toBe(1);
    const [article] = await database.select().from(articles);
    expect(article.categoryKey).toBe('technology');
    expect(article.origin).toBe('import');
    expect(article.sourceUrl).toBeNull();
    expect(article.state).toBe('ready');

    const sentences = await database
      .select()
      .from(articleSentences)
      .where(eq(articleSentences.articleId, article.id))
      .orderBy(asc(articleSentences.sentenceIndex));
    expect(sentences[0].text).toBe(
      'Dr. Elena Vance visited the U.S. observatory in winter (p. 42).',
    );
    expect(sentences[1].text).toBe('The atmospheric sensors stabilized quickly;');
    expect(sentences[2].text).toBe('the engineers recorded every thermal reading overnight.');
    expect(sentences[0]).toMatchObject({ startMs: 0, endMs: 850 });
    expect(sentences[1]).toMatchObject({ startMs: 1000, endMs: 1850 });
    expect(sentences[2]).toMatchObject({ startMs: 2000, endMs: 2850 });
    for (const sentence of sentences) {
      expect(article.bodyText.slice(sentence.bodyStart, sentence.bodyEnd)).toBe(sentence.text);
    }

    const [audio] = await database
      .select()
      .from(audioAssets)
      .where(eq(audioAssets.id, article.audioAssetId!));
    expect(audio.state).toBe('ready');
    expect(await bucket().has(audio.objectKey)).toBe(true);
  });

  it('skips duplicates by body_hash on re-run without loading the synthesizer or uploading audio', async () => {
    const filePath = await writeFixture(
      'essay.md',
      `# Repeated Essay\n\n${articleParagraphs('repeat', 20).join('\n\n')}`,
    );

    const firstSynth = makeUploadingSynthesizer();
    const first = await importLocalArticles({
      inputPath: filePath,
      feedKey: STATIC_SOURCE_KEY,
      database,
      storage,
      synthesizer: firstSynth.load,
      shared: sharedWithStaticSource,
    });
    expect(first.imported).toBe(1);

    const secondSynth = makeUploadingSynthesizer();
    const second = await importLocalArticles({
      inputPath: filePath,
      feedKey: STATIC_SOURCE_KEY,
      database,
      storage,
      synthesizer: secondSynth.load,
      shared: sharedWithStaticSource,
    });
    expect(second).toMatchObject({
      total: 1,
      imported: 0,
      skippedDuplicate: 1,
      skippedInvalid: 0,
      failed: 0,
    });
    expect(secondSynth.loads).toBe(0);
    expect(secondSynth.requests).toHaveLength(0);
    expect(secondSynth.uploadedKeys).toHaveLength(0);
  });

  it('supports dryRun with zero synthesizer calls, zero DB writes and zero S3 uploads', async () => {
    const body = articleParagraphs('dryrun', 20);
    const filePath = await writeFixture(
      'batch.json',
      JSON.stringify([
        { title: 'Dry One', paragraphs: body },
        { title: 'Dry Duplicate In Batch', paragraphs: body },
        { title: 'Dry Too Short', paragraphs: ['Too short.'] },
      ]),
    );

    const synth = makeUploadingSynthesizer();
    const summary = await importLocalArticles({
      inputPath: filePath,
      feedKey: STATIC_SOURCE_KEY,
      dryRun: true,
      database,
      storage,
      synthesizer: synth.load,
      shared: sharedWithStaticSource,
    });

    expect(summary).toMatchObject({
      total: 3,
      imported: 1,
      skippedDuplicate: 1,
      skippedInvalid: 1,
      failed: 0,
      dryRun: true,
    });
    expect(synth.loads).toBe(0);
    expect(synth.requests).toHaveLength(0);
    expect(synth.uploadedKeys).toHaveLength(0);
    expect(await database.select().from(articles)).toEqual([]);
    expect(await database.select().from(audioAssets)).toEqual([]);
  });

  it('continues past invalid items and synthesis failures without leaving orphan preparing rows or S3 objects', async () => {
    const firstFile = await writeFixture(
      '01-bad.json',
      JSON.stringify({
        title: 'Bad URL',
        paragraphs: articleParagraphs('bad', 20),
        sourceUrl: 'http://bad',
      }),
    );
    expect(firstFile).toBeTruthy();
    await writeFixture(
      '02-fail-after-upload.md',
      `# Fails After Upload\n\n${articleParagraphs('failupload', 20).join('\n\n')}`,
    );
    await writeFixture(
      '03-succeeds.md',
      `# Succeeds Cleanly\n\n${articleParagraphs('succeeds', 20).join('\n\n')}`,
    );

    let failedObjectKey: string | undefined;
    let callNumber = 0;
    const synth = makeUploadingSynthesizer(async (request) => {
      callNumber += 1;
      if (callNumber === 1) {
        failedObjectKey = request.objectKey;
        // Simulate an object uploaded before a synthesis/encoding error aborts publication.
        await storage.putObject(request.objectKey, new Uint8Array([1, 2, 3]), AUDIO_CONTENT_TYPE);
        throw new ArticleSynthesisError('encode_error', 'Encoder failed mid-batch.');
      }
    });

    const summary = await importLocalArticles({
      inputPath: workDir,
      feedKey: STATIC_SOURCE_KEY,
      database,
      storage,
      synthesizer: synth.load,
      shared: sharedWithStaticSource,
    });

    expect(summary).toMatchObject({
      total: 3,
      imported: 1,
      skippedDuplicate: 0,
      skippedInvalid: 1,
      failed: 1,
    });
    expect(summary.items[1]).toMatchObject({ status: 'failed', reason: 'encode_error' });

    const allArticles = await database.select().from(articles);
    expect(allArticles).toHaveLength(1);
    expect(allArticles[0].title).toBe('Succeeds Cleanly');
    expect(allArticles[0].state).toBe('ready');

    const allAudio = await database.select().from(audioAssets);
    expect(allAudio).toHaveLength(1);
    expect(allAudio[0].state).toBe('ready');
    expect(failedObjectKey).toBeDefined();
    expect(await bucket().has(failedObjectKey!)).toBe(false);
  });

  it('rolls back and cleans up uploaded audio on concurrent body_hash conflict', async () => {
    const paragraphs = articleParagraphs('race', 20);
    const body = buildEnglishArticleBody(paragraphs);
    const bodyHash = sha256Hex(body.text);
    const filePath = await writeFixture(
      'race.json',
      JSON.stringify({ title: 'Racing Article', paragraphs }),
    );

    let uploadedKeyDuringRace: string | undefined;
    const synth = makeUploadingSynthesizer(async (request) => {
      uploadedKeyDuringRace = request.objectKey;
      // Another worker writes the same body_hash while offline synthesis is running.
      await database.insert(articles).values({
        id: randomUUID(),
        feedKey: 'nasa-technology',
        categoryKey: 'technology',
        origin: 'feed',
        sourceUrl: 'https://news.example.org/raced',
        title: 'Already Collected',
        bodyText: body.text,
        bodyHash,
        state: 'preparing',
        retryAt: new Date(),
      });
    });

    const summary = await importLocalArticles({
      inputPath: filePath,
      feedKey: STATIC_SOURCE_KEY,
      database,
      storage,
      synthesizer: synth.load,
      shared: sharedWithStaticSource,
    });

    expect(summary).toMatchObject({
      total: 1,
      imported: 0,
      skippedDuplicate: 1,
      skippedInvalid: 0,
      failed: 0,
    });
    expect(uploadedKeyDuringRace).toBeDefined();
    expect(await bucket().has(uploadedKeyDuringRace!)).toBe(false);
    expect(await database.select().from(audioAssets)).toEqual([]);
    const rows = await database.select().from(articles);
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('Already Collected');
  });

  it('preserves uploaded audio and ready row when publish throws after commit', async () => {
    const filePath = await writeFixture(
      'post-commit-drop.md',
      `# Post Commit Drop\n\n${articleParagraphs('postcommit', 20).join('\n\n')}`,
    );

    const synth = makeUploadingSynthesizer();
    const originalTransaction = database.transaction.bind(database);
    const transactionSpy = vi
      .spyOn(database, 'transaction')
      .mockImplementationOnce(async (callback, config) => {
        await originalTransaction(callback, config);
        throw Object.assign(new Error('Connection terminated after commit'), {
          code: 'ECONNRESET',
        });
      });

    const summary = await importLocalArticles({
      inputPath: filePath,
      feedKey: STATIC_SOURCE_KEY,
      database,
      storage,
      synthesizer: synth.load,
      shared: sharedWithStaticSource,
    });

    expect(transactionSpy).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({
      total: 1,
      imported: 0,
      skippedDuplicate: 0,
      skippedInvalid: 0,
      failed: 1,
    });
    expect(summary.items[0]).toMatchObject({ status: 'failed', reason: 'import_error' });

    const uploadedKey = synth.uploadedKeys[0];
    expect(uploadedKey).toBeDefined();
    expect(await bucket().has(uploadedKey)).toBe(true);

    const allAudio = await database.select().from(audioAssets);
    expect(allAudio).toHaveLength(1);
    expect(allAudio[0].state).toBe('ready');

    const allArticles = await database.select().from(articles);
    expect(allArticles).toHaveLength(1);
    expect(allArticles[0].state).toBe('ready');
    expect(allArticles[0].audioAssetId).toBe(allAudio[0].id);
  });

  it('deletes uploaded audio and retiring row when pending audio expired during synthesis', async () => {
    const filePath = await writeFixture(
      'expired-pending.md',
      `# Expired Pending Audio\n\n${articleParagraphs('expired', 20).join('\n\n')}`,
    );

    let uploadedKey: string | undefined;
    const synth = makeUploadingSynthesizer(async (request) => {
      uploadedKey = request.objectKey;
      await database
        .update(audioAssets)
        .set({ state: 'retiring' })
        .where(eq(audioAssets.objectKey, request.objectKey));
    });

    const summary = await importLocalArticles({
      inputPath: filePath,
      feedKey: STATIC_SOURCE_KEY,
      database,
      storage,
      synthesizer: synth.load,
      shared: sharedWithStaticSource,
    });

    expect(summary).toMatchObject({ total: 1, imported: 0, failed: 1 });
    expect(summary.items[0]).toMatchObject({ status: 'failed', reason: 'audio_state_changed' });
    expect(uploadedKey).toBeDefined();
    expect(await bucket().has(uploadedKey!)).toBe(false);
    expect(await database.select().from(audioAssets)).toEqual([]);
    expect(await database.select().from(articles)).toEqual([]);
  });

  it('exempts imported articles from createAudioStorageRoom 95% eviction', async () => {
    const filePath = await writeFixture(
      'keep-me.md',
      `# Protected Import\n\n${articleParagraphs('protected', 20).join('\n\n')}`,
    );

    const synth = makeUploadingSynthesizer();
    const summary = await importLocalArticles({
      inputPath: filePath,
      feedKey: STATIC_SOURCE_KEY,
      database,
      storage,
      synthesizer: synth.load,
      shared: sharedWithStaticSource,
    });
    expect(summary.imported).toBe(1);

    const [importedArticle] = await database.select().from(articles);
    const [importedAudio] = await database
      .select()
      .from(audioAssets)
      .where(eq(audioAssets.id, importedArticle.audioAssetId!));

    // Make the imported audio older than a feed audio row and push stored bytes past 95% of cap.
    await database
      .update(audioAssets)
      .set({ byteSize: 60_000, createdAt: new Date(Date.now() - 60 * 60_000) })
      .where(eq(audioAssets.id, importedAudio.id));

    const feedAudioId = randomUUID();
    const feedObjectKey = `articles/${feedAudioId}.mp3`;
    await storage.putObject(feedObjectKey, new Uint8Array([1, 2, 3]), AUDIO_CONTENT_TYPE);
    await database.insert(audioAssets).values({
      id: feedAudioId,
      cacheKey: randomUUID(),
      objectKey: feedObjectKey,
      state: 'ready',
      byteSize: 40_000,
      durationMs: 10_000,
      voice: 'F1',
      modelRevision: 'test-revision',
      encoding: 'mp3-mono-32k-test',
      createdAt: new Date(Date.now() - 10 * 60_000),
    });
    const feedArticleId = randomUUID();
    await database.insert(articles).values({
      id: feedArticleId,
      feedKey: 'nasa-technology',
      categoryKey: 'technology',
      origin: 'feed',
      sourceUrl: 'https://news.example.org/evictable',
      title: 'Evictable Feed Story',
      bodyText: 'Short feed body.',
      bodyHash: randomUUID(),
      state: 'ready',
      audioAssetId: feedAudioId,
      collectedAt: new Date(),
    });

    const room = createAudioStorageRoom({
      database,
      storage,
      config: {
        ...collectionConfig,
        storage: { capBytes: 100_000, evictAtRatio: 0.95, evictToRatio: 0.9, evictBatchSize: 10 },
      },
      speech: speechConfig,
    });
    await room.makeRoomFor({ articleId: randomUUID(), wordCount: 15, sentenceCount: 1 });

    // Feed article was evicted, while the older imported article and its MP3 remain intact.
    expect(
      await database.select().from(articles).where(eq(articles.id, importedArticle.id)),
    ).toHaveLength(1);
    expect(await database.select().from(articles).where(eq(articles.id, feedArticleId))).toEqual(
      [],
    );
    expect(await bucket().has(importedAudio.objectKey)).toBe(true);
    expect(await bucket().has(feedObjectKey)).toBe(false);
  });
});
