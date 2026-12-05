// Keeping the audio storage under its cap before each article synthesis (.docs/design/rules.md,
// 朗读和存储上限; .docs/design/data.md, 什么删掉什么). Total stored bytes count every ready and
// retiring audio row (including imported articles), reflecting actual bucket usage. When eviction
// is due, the oldest evictable ready audio goes first in batches: audio referenced by an imported
// article (`articles.origin = 'import'`) is exempt, while feed articles (with their sentences and
// everyone's visits) and word or example audio are evicted. One transaction per batch marks the
// audio retiring and deletes matching feed articles. Once enough is marked, the objects and then
// the rows of the retiring audio are removed. Audio the pass marked counts as gone from then on,
// so a bucket that refuses deletions never makes it evict more; the next pass tries those
// deletions again.
import { and, asc, eq, inArray, notExists, sql } from 'drizzle-orm';
import type { CollectionConfig } from '../../../lib/config/collection-config.ts';
import type { SpeechConfig } from '../../../lib/config/speech-config.ts';
import type { Database, Executor } from '../../../lib/db/client.ts';
import { log } from '../../../lib/log.ts';
import type { ObjectStorage } from '../../../lib/storage/object-storage.ts';
import { articles } from '../../articles/index.ts';
import { audioAssets, deleteRetiringAudio, storedAudioBytes } from '../../audio/index.ts';
import {
  bytesOverTarget,
  estimatedArticleBytes,
  evictionCount,
  needsEviction,
} from '../domain/storage-eviction.ts';
import type { ArticleToStore, AudioStorageRoom } from './article-synthesizer.ts';

export type StorageRoomDependencies = {
  database: Database;
  storage: ObjectStorage;
  config: CollectionConfig;
  speech: SpeechConfig;
};

type EvictableAudio = { id: string; byteSize: number };

/** Matches audio rows not referenced by a locally imported article. */
function notImportedAudio(executor: Executor) {
  return notExists(
    executor
      .select({ one: sql`1` })
      .from(articles)
      .where(and(eq(articles.audioAssetId, audioAssets.id), eq(articles.origin, 'import'))),
  );
}

/** The oldest ready audio rows eligible for eviction, at most `limit`, oldest first. */
async function oldestEvictableAudio(executor: Executor, limit: number): Promise<EvictableAudio[]> {
  const rows = await executor
    .select({ id: audioAssets.id, byteSize: audioAssets.byteSize })
    .from(audioAssets)
    .where(and(eq(audioAssets.state, 'ready'), notImportedAudio(executor)))
    .orderBy(asc(audioAssets.createdAt), asc(audioAssets.id))
    .limit(limit);
  return rows.map((row) => ({ id: row.id, byteSize: row.byteSize ?? 0 }));
}

/** Retires the evictable audio and deletes its feed articles in one transaction. */
async function retireBatch(database: Database, batch: readonly EvictableAudio[]) {
  if (batch.length === 0) {
    return [];
  }
  return database.transaction(async (tx) => {
    const retiredRows = await tx
      .update(audioAssets)
      .set({ state: 'retiring' })
      .where(
        and(
          inArray(
            audioAssets.id,
            batch.map((audio) => audio.id),
          ),
          eq(audioAssets.state, 'ready'),
          notImportedAudio(tx),
        ),
      )
      .returning({ id: audioAssets.id });
    const retired = new Set(retiredRows.map((row) => row.id));
    if (retired.size > 0) {
      await tx
        .delete(articles)
        .where(and(inArray(articles.audioAssetId, [...retired]), eq(articles.origin, 'feed')));
    }
    return batch.filter((audio) => retired.has(audio.id));
  });
}

export function createAudioStorageRoom(dependencies: StorageRoomDependencies): AudioStorageRoom {
  const { database, storage, config, speech } = dependencies;
  const cap = config.storage;
  const rate = {
    wordsPerMinute: config.synthesisEstimate.wordsPerMinute,
    bitrateKbps: speech.encoding.bitrateKbps,
    sentenceGapMs: speech.sentenceGapMs,
  };

  /** Marks the oldest evictable audio retiring until the target is met; returns the bytes left. */
  async function markOldest(storedBytes: number, incomingBytes: number) {
    let remaining = storedBytes;
    let marked = 0;
    while (bytesOverTarget(remaining, incomingBytes, cap) >= 0) {
      const batch = await oldestEvictableAudio(database, cap.evictBatchSize);
      const count = evictionCount(
        batch.map((audio) => audio.byteSize),
        bytesOverTarget(remaining, incomingBytes, cap),
      );
      const retired = await retireBatch(database, batch.slice(0, count));
      if (retired.length === 0) {
        log('WARNING', 'No evictable ready audio is left to evict.', { storedBytes: remaining });
        break;
      }
      remaining -= retired.reduce((sum, audio) => sum + audio.byteSize, 0);
      marked += retired.length;
    }
    return { remaining, marked };
  }

  return {
    async makeRoomFor(article: ArticleToStore) {
      const incomingBytes = estimatedArticleBytes(article, rate);
      const storedBytes = await storedAudioBytes(database);
      if (!needsEviction(storedBytes, incomingBytes, cap)) {
        return;
      }
      const { remaining, marked } = await markOldest(storedBytes, incomingBytes);
      const deletion = await deleteRetiringAudio(database, storage);
      log('INFO', 'Audio evicted to keep the storage under its cap.', {
        articleId: article.articleId,
        evicted: marked,
        objectsDeleted: deletion.deleted,
        objectsLeft: deletion.failed,
        storedBytesBefore: storedBytes,
        storedBytesAfter: remaining,
        incomingBytes,
      });
    },
  };
}
