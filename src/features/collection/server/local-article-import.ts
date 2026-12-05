// Local article import pipeline (.docs/design/rules.md, 本机导入文章): parses .json, .md and .txt
// files, applies the English sentence splitter and import word limits, deduplicates by
// body_hash, synthesizes and uploads MP3 audio outside any database transaction, and publishes
// ready articles (`origin = 'import'`) with sentence timings in one transaction. Never touches
// collection job leases, seen_items, feed_cursors, synthesis_cpu_months, usage_records or
// storage eviction.
import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, TransactionRollbackError } from 'drizzle-orm';
import { collectionConfig, type CollectionConfig } from '../../../lib/config/collection-config.ts';
import { sharedConfig, type SharedConfig } from '../../../lib/config/shared-config.ts';
import type { Database } from '../../../lib/db/client.ts';
import { sha256Hex } from '../../../lib/digest.ts';
import type { ObjectStorage } from '../../../lib/storage/object-storage.ts';
import { articleSentences, articles } from '../../articles/index.ts';
import { articleAudioRow, audioAssets, markAudioReady } from '../../audio/index.ts';
import {
  withinWordLimits,
  withoutTitleParagraph,
  type ArticleBody,
} from '../domain/article-body.ts';
import {
  isSupportedImportFile,
  parseJsonImportText,
  parseTextImportFile,
  type ImportParseOutcome,
  type ParsedImportArticle,
} from '../domain/local-article-import.ts';
import {
  ArticleSynthesisError,
  checkedSynthesizedResult,
  type ArticleSynthesizer,
  type ArticleSynthesizerLoader,
  type SynthesizedArticle,
} from './article-synthesizer.ts';
import { buildEnglishArticleBody } from './sentence-splitter.ts';

/** A user-facing local import input or configuration error whose message is safe to display. */
export class LocalArticleImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalArticleImportError';
  }
}

export type LocalArticleImportStatus =
  'imported' | 'skipped_duplicate' | 'skipped_invalid' | 'failed';

export type LocalArticleImportItemResult = {
  label: string;
  index: number;
  total: number;
  status: LocalArticleImportStatus;
  articleId?: string;
  wordCount?: number;
  sentenceCount?: number;
  durationMs?: number;
  /** Safe short failure or skip code; never contains raw article body text or secrets. */
  reason?: string;
};

export type LocalArticleImportSummary = {
  total: number;
  imported: number;
  skippedDuplicate: number;
  skippedInvalid: number;
  failed: number;
  dryRun: boolean;
  items: LocalArticleImportItemResult[];
};

export type LocalArticleImportOptions = {
  inputPath: string;
  feedKey: string;
  categoryKey?: string;
  dryRun?: boolean;
  database: Database;
  storage: ObjectStorage;
  synthesizer: ArticleSynthesizerLoader;
  config?: CollectionConfig;
  shared?: SharedConfig;
  now?: () => Date;
  onProgress?: (event: LocalArticleImportItemResult) => void;
};

type DiscoveredItem = {
  label: string;
  outcome: ImportParseOutcome;
};

type ImportContext = {
  feedKey: string;
  categoryKey: string;
  dryRun: boolean;
  database: Database;
  storage: ObjectStorage;
  getSynthesizer: () => Promise<ArticleSynthesizer>;
  config: CollectionConfig;
  now: () => Date;
  seenHashes: Set<string>;
};

type PublishResult = 'published' | 'duplicate' | 'audio_changed';

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function resolveTargetMetadata(
  feedKey: string,
  categoryKey: string | undefined,
  shared: SharedConfig,
): { feedKey: string; categoryKey: string } {
  const feed = shared.feeds.find((entry) => entry.key === feedKey);
  if (!feed) {
    throw new LocalArticleImportError(`Unknown source key "${feedKey}" in config/shared.json.`);
  }
  const resolvedCategory = categoryKey ?? feed.category;
  if (!shared.categories.some((category) => category.key === resolvedCategory)) {
    throw new LocalArticleImportError(
      `Unknown category key "${resolvedCategory}" in config/shared.json.`,
    );
  }
  return { feedKey: feed.key, categoryKey: resolvedCategory };
}

async function resolveInputFiles(inputPath: string): Promise<string[]> {
  const info = await stat(inputPath);
  if (info.isFile()) {
    if (!isSupportedImportFile(path.basename(inputPath))) {
      throw new LocalArticleImportError(
        'Input file must be a non-hidden .json, .md, or .txt file.',
      );
    }
    return [inputPath];
  }
  if (!info.isDirectory()) {
    throw new LocalArticleImportError('Input path must be a file or directory.');
  }
  const entries = await readdir(inputPath, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && isSupportedImportFile(entry.name))
    .map((entry) => entry.name)
    .sort(compareNames)
    .map((name) => path.join(inputPath, name));
  if (files.length === 0) {
    throw new LocalArticleImportError(
      'No supported .json, .md, or .txt files found in input directory.',
    );
  }
  return files;
}

async function loadItemsFromFile(filePath: string): Promise<DiscoveredItem[]> {
  const fileName = path.basename(filePath);
  const text = await readFile(filePath, 'utf8');
  if (fileName.toLowerCase().endsWith('.json')) {
    const outcomes = parseJsonImportText(text);
    return outcomes.map((outcome, index) => ({
      label: outcomes.length === 1 ? fileName : `${fileName}#${index + 1}`,
      outcome,
    }));
  }
  const fallbackTitle = fileName.slice(0, fileName.lastIndexOf('.'));
  return [{ label: fileName, outcome: parseTextImportFile(text, fallbackTitle) }];
}

async function discoverItems(inputPath: string): Promise<DiscoveredItem[]> {
  const files = await resolveInputFiles(inputPath);
  const items: DiscoveredItem[] = [];
  for (const file of files) {
    items.push(...(await loadItemsFromFile(file)));
  }
  return items;
}

async function hasArticleBodyHash(database: Database, bodyHash: string): Promise<boolean> {
  const rows = await database
    .select({ id: articles.id })
    .from(articles)
    .where(eq(articles.bodyHash, bodyHash))
    .limit(1);
  return rows.length > 0;
}

async function deleteRetiringRow(database: Database, audioId: string): Promise<void> {
  try {
    await database
      .delete(audioAssets)
      .where(and(eq(audioAssets.id, audioId), eq(audioAssets.state, 'retiring')));
  } catch {
    // Best-effort cleanup so a secondary DB error never masks the primary outcome.
  }
}

/**
 * Retires a pending audio row before removing its uploaded object. Transitions the row from
 * `pending` to `retiring` first so an ambiguous publish failure never deletes an object whose
 * transaction actually committed (`ready`), nor deletes while the database is unreachable. Once
 * marked `retiring`, deletes the object and then the row; if object deletion fails, the `retiring`
 * row stays so vexto-collect retries cleanup later.
 */
async function cleanupPendingAudio(
  database: Database,
  storage: ObjectStorage,
  audioId: string,
  objectKey: string,
): Promise<void> {
  let retired: Array<{ id: string }>;
  try {
    retired = await database
      .update(audioAssets)
      .set({ state: 'retiring' })
      .where(and(eq(audioAssets.id, audioId), eq(audioAssets.state, 'pending')))
      .returning({ id: audioAssets.id });
  } catch {
    return;
  }
  if (retired.length === 0) {
    return;
  }
  try {
    await storage.deleteObject(objectKey);
  } catch {
    return;
  }
  await deleteRetiringRow(database, audioId);
}

/**
 * Removes an uploaded object whose pending row was already retired or deleted while synthesis ran.
 * Confirms the row is not `ready` before deleting the object, and removes any remaining `retiring`
 * row once deletion succeeds.
 */
async function cleanupExpiredAudio(
  database: Database,
  storage: ObjectStorage,
  audioId: string,
  objectKey: string,
): Promise<void> {
  let rows: Array<{ state: string }>;
  try {
    rows = await database
      .select({ state: audioAssets.state })
      .from(audioAssets)
      .where(eq(audioAssets.id, audioId))
      .limit(1);
  } catch {
    return;
  }
  const state = rows[0]?.state;
  if (state === 'ready') {
    return;
  }
  try {
    await storage.deleteObject(objectKey);
  } catch {
    return;
  }
  if (state === 'retiring') {
    await deleteRetiringRow(database, audioId);
  }
}

function safeFailureReason(error: unknown): string {
  if (error instanceof ArticleSynthesisError) {
    return error.code;
  }
  return 'import_error';
}

type PublishParams = {
  articleId: string;
  audioId: string;
  article: ParsedImportArticle;
  body: ArticleBody;
  bodyHash: string;
  synthesized: SynthesizedArticle;
};

async function publishImportedArticle(
  context: ImportContext,
  params: PublishParams,
): Promise<PublishResult> {
  const { articleId, audioId, article, body, bodyHash, synthesized } = params;
  let rollbackReason: PublishResult = 'published';
  try {
    await context.database.transaction(async (tx) => {
      if (!(await markAudioReady(tx, audioId, synthesized))) {
        rollbackReason = 'audio_changed';
        tx.rollback();
      }
      const inserted = await tx
        .insert(articles)
        .values({
          id: articleId,
          feedKey: context.feedKey,
          categoryKey: context.categoryKey,
          origin: 'import',
          sourceUrl: article.sourceUrl,
          title: article.title,
          author: article.author,
          bodyText: body.text,
          bodyHash,
          state: 'ready',
          audioAssetId: audioId,
          collectedAt: article.collectedAt ?? context.now(),
          retryAt: null,
        })
        .onConflictDoNothing({ target: articles.bodyHash })
        .returning({ id: articles.id });
      if (inserted.length === 0) {
        rollbackReason = 'duplicate';
        tx.rollback();
      }
      await tx.insert(articleSentences).values(
        body.sentences.map((sentence, sentenceIndex) => ({
          articleId,
          sentenceIndex,
          paragraphIndex: sentence.paragraphIndex,
          text: sentence.text,
          bodyStart: sentence.bodyStart,
          bodyEnd: sentence.bodyEnd,
          startMs: synthesized.sentenceTimings[sentenceIndex].startMs,
          endMs: synthesized.sentenceTimings[sentenceIndex].endMs,
        })),
      );
    });
    return 'published';
  } catch (error) {
    if (error instanceof TransactionRollbackError) {
      return rollbackReason;
    }
    throw error;
  }
}

async function synthesizeAndPublish(
  context: ImportContext,
  meta: { label: string; index: number; total: number },
  article: ParsedImportArticle,
  body: ArticleBody,
  bodyHash: string,
): Promise<LocalArticleImportItemResult> {
  const synth = await context.getSynthesizer();
  const articleId = randomUUID();
  const audio = await articleAudioRow(context.database, articleId, synth.voice);
  const base = {
    ...meta,
    wordCount: body.wordCount,
    sentenceCount: body.sentences.length,
  };
  try {
    const raw = await synth.synthesize({
      articleId,
      objectKey: audio.objectKey,
      sentences: body.sentences.map((sentence) => sentence.text),
    });
    const synthesized = checkedSynthesizedResult(raw, body.sentences.length);
    const result = await publishImportedArticle(context, {
      articleId,
      audioId: audio.id,
      article,
      body,
      bodyHash,
      synthesized,
    });
    if (result === 'duplicate') {
      await cleanupPendingAudio(context.database, context.storage, audio.id, audio.objectKey);
      return { ...base, status: 'skipped_duplicate', reason: 'duplicate_body' };
    }
    if (result === 'audio_changed') {
      await cleanupExpiredAudio(context.database, context.storage, audio.id, audio.objectKey);
      return { ...base, status: 'failed', reason: 'audio_state_changed' };
    }
    context.seenHashes.add(bodyHash);
    return { ...base, status: 'imported', articleId, durationMs: synthesized.durationMs };
  } catch (error) {
    await cleanupPendingAudio(context.database, context.storage, audio.id, audio.objectKey);
    return { ...base, status: 'failed', reason: safeFailureReason(error) };
  }
}

async function processItem(
  context: ImportContext,
  item: DiscoveredItem,
  index: number,
  total: number,
): Promise<LocalArticleImportItemResult> {
  const meta = { label: item.label, index, total };
  if (!item.outcome.ok) {
    return { ...meta, status: 'skipped_invalid', reason: item.outcome.code };
  }
  const article = item.outcome.article;
  const body = buildEnglishArticleBody(withoutTitleParagraph(article.paragraphs, article.title));
  if (body.sentences.length === 0) {
    return { ...meta, status: 'skipped_invalid', reason: 'invalid_body', wordCount: 0 };
  }
  if (!withinWordLimits(body.wordCount, context.config.importWords)) {
    return { ...meta, status: 'skipped_invalid', reason: 'word_count', wordCount: body.wordCount };
  }
  const bodyHash = sha256Hex(body.text);
  const base = { ...meta, wordCount: body.wordCount, sentenceCount: body.sentences.length };
  if (context.seenHashes.has(bodyHash) || (await hasArticleBodyHash(context.database, bodyHash))) {
    context.seenHashes.add(bodyHash);
    return { ...base, status: 'skipped_duplicate', reason: 'duplicate_body' };
  }
  if (context.dryRun) {
    context.seenHashes.add(bodyHash);
    return { ...base, status: 'imported' };
  }
  return synthesizeAndPublish(context, meta, article, body, bodyHash);
}

function summarize(
  items: LocalArticleImportItemResult[],
  dryRun: boolean,
): LocalArticleImportSummary {
  let imported = 0;
  let skippedDuplicate = 0;
  let skippedInvalid = 0;
  let failed = 0;
  for (const item of items) {
    if (item.status === 'imported') {
      imported += 1;
    } else if (item.status === 'skipped_duplicate') {
      skippedDuplicate += 1;
    } else if (item.status === 'skipped_invalid') {
      skippedInvalid += 1;
    } else {
      failed += 1;
    }
  }
  return { total: items.length, imported, skippedDuplicate, skippedInvalid, failed, dryRun, items };
}

/**
 * Imports one local article file or a sorted directory of files into the target database and
 * object storage, synthesizing audio offline outside any database transaction.
 */
export async function importLocalArticles(
  options: LocalArticleImportOptions,
): Promise<LocalArticleImportSummary> {
  const shared = options.shared ?? sharedConfig;
  const config = options.config ?? collectionConfig;
  const { feedKey, categoryKey } = resolveTargetMetadata(
    options.feedKey,
    options.categoryKey,
    shared,
  );
  const discovered = await discoverItems(options.inputPath);

  let loadedSynthesizer: ArticleSynthesizer | undefined;
  const context: ImportContext = {
    feedKey,
    categoryKey,
    dryRun: options.dryRun ?? false,
    database: options.database,
    storage: options.storage,
    getSynthesizer: async () => {
      loadedSynthesizer ??= await options.synthesizer();
      return loadedSynthesizer;
    },
    config,
    now: options.now ?? (() => new Date()),
    seenHashes: new Set<string>(),
  };

  const results: LocalArticleImportItemResult[] = [];
  for (let i = 0; i < discovered.length; i += 1) {
    const result = await processItem(context, discovered[i], i + 1, discovered.length);
    results.push(result);
    options.onProgress?.(result);
  }
  return summarize(results, context.dryRun);
}
