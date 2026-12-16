// The one audio row of a cache key that is not retiring (.docs/design/rules.md, 朗读和存储上限).
// Among such rows a cache key is unique, so every request for the same audio finds the same row:
// an existing one, or a new `pending` row with a new ID and object key. When two requests insert
// at once, the first insert wins (ON CONFLICT DO NOTHING) and both read the row back.
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import type { Executor } from '../../../lib/db/client.ts';
import type { SpeechVersion } from '../../../lib/config/speech-config.ts';
import { audioAssets } from './schema.ts';

/** What an audio was made with, as each audio row records it. */
export type AudioVersion = SpeechVersion;

export type LiveAudioRow = {
  id: string;
  objectKey: string;
  state: 'pending' | 'ready';
  byteSize: number | null;
  durationMs: number | null;
};

export type ReadyAudioRow = {
  id: string;
  cacheKey: string;
  objectKey: string;
  byteSize: number | null;
  durationMs: number;
};

export type ClaimedAudioRow = { row: LiveAudioRow; created: boolean };

/**
 * The predicate of the partial unique index on cache_key, written as a literal: ON CONFLICT
 * finds the index only when its WHERE implies the index's own.
 */
const uniqueAmongLive = sql.raw(`state <> 'retiring'`);

const liveColumns = {
  id: audioAssets.id,
  objectKey: audioAssets.objectKey,
  state: audioAssets.state,
  byteSize: audioAssets.byteSize,
  durationMs: audioAssets.durationMs,
};

/** The row of this cache key that is not retiring, if there is one. */
export async function findLiveAudio(
  executor: Executor,
  cacheKey: string,
): Promise<LiveAudioRow | undefined> {
  const [row] = await executor
    .select(liveColumns)
    .from(audioAssets)
    .where(and(eq(audioAssets.cacheKey, cacheKey), ne(audioAssets.state, 'retiring')));
  return row as LiveAudioRow | undefined;
}

/**
 * Ready audio rows for the given cache keys whose duration is recorded, keyed by `cacheKey`.
 * Runs a single read-only query and returns an empty map immediately when `cacheKeys` is empty.
 */
export async function findReadyAudioByCacheKeys(
  executor: Executor,
  cacheKeys: readonly string[],
): Promise<Map<string, ReadyAudioRow>> {
  const uniqueKeys = [...new Set(cacheKeys)];
  if (uniqueKeys.length === 0) {
    return new Map();
  }
  const rows = await executor
    .select({
      id: audioAssets.id,
      cacheKey: audioAssets.cacheKey,
      objectKey: audioAssets.objectKey,
      byteSize: audioAssets.byteSize,
      durationMs: audioAssets.durationMs,
    })
    .from(audioAssets)
    .where(
      and(
        inArray(audioAssets.cacheKey, uniqueKeys),
        eq(audioAssets.state, 'ready'),
        isNotNull(audioAssets.durationMs),
      ),
    );
  const byKey = new Map<string, ReadyAudioRow>();
  for (const row of rows) {
    if (row.durationMs !== null) {
      byKey.set(row.cacheKey, {
        id: row.id,
        cacheKey: row.cacheKey,
        objectKey: row.objectKey,
        byteSize: row.byteSize,
        durationMs: row.durationMs,
      });
    }
  }
  return byKey;
}

export type AudioRowRequest = {
  cacheKey: string;
  /** The object key of a new row, from its ID. */
  objectKeyOf: (audioId: string) => string;
  version: AudioVersion;
};

const MAX_CLAIM_ATTEMPTS = 2;

/**
 * The live row of the cache key, inserting a `pending` one when there is none and reporting
 * whether this call inserted the row (`created: true`) or found an existing one. Retries once if a
 * conflicting `pending` row is retired or deleted between the conflict and the follow-up lookup.
 */
export async function claimLiveAudioRow(
  executor: Executor,
  request: AudioRowRequest,
): Promise<ClaimedAudioRow> {
  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
    const existing = await findLiveAudio(executor, request.cacheKey);
    if (existing) {
      return { row: existing, created: false };
    }
    const id = randomUUID();
    const [inserted] = await executor
      .insert(audioAssets)
      .values({
        id,
        cacheKey: request.cacheKey,
        objectKey: request.objectKeyOf(id),
        state: 'pending',
        ...request.version,
      })
      .onConflictDoNothing({ target: audioAssets.cacheKey, where: uniqueAmongLive })
      .returning(liveColumns);
    if (inserted) {
      return { row: inserted as LiveAudioRow, created: true };
    }
    const row = await findLiveAudio(executor, request.cacheKey);
    if (row) {
      return { row, created: false };
    }
  }
  throw new Error('The audio row of the cache key was retired as it was made.');
}

/** The live row of the cache key, inserting a `pending` one when there is none. */
export async function liveAudioRow(
  executor: Executor,
  request: AudioRowRequest,
): Promise<LiveAudioRow> {
  return (await claimLiveAudioRow(executor, request)).row;
}

/**
 * Marks a pending audio row ready with its size and duration; false when the row is no longer
 * pending, so the caller leaves its transaction without publishing.
 */
export async function markAudioReady(
  executor: Executor,
  audioId: string,
  audio: { byteSize: number; durationMs: number },
): Promise<boolean> {
  const marked = await executor
    .update(audioAssets)
    .set({ state: 'ready', byteSize: audio.byteSize, durationMs: audio.durationMs })
    .where(and(eq(audioAssets.id, audioId), eq(audioAssets.state, 'pending')))
    .returning({ id: audioAssets.id });
  return marked.length === 1;
}

/**
 * Deletes an audio row only while it is still `pending`, so an aborted pre-upload synthesis never
 * removes a row that transitioned to `ready` or `retiring`.
 */
export async function deletePendingAudio(executor: Executor, audioId: string): Promise<boolean> {
  const deleted = await executor
    .delete(audioAssets)
    .where(and(eq(audioAssets.id, audioId), eq(audioAssets.state, 'pending')))
    .returning({ id: audioAssets.id });
  return deleted.length === 1;
}

/**
 * Transitions a single `pending` audio row to `retiring` so an ambiguous post-upload failure never
 * deletes an object whose row already committed as `ready`, and leaves a trackable `retiring` row
 * if object deletion fails.
 */
export async function retirePendingAudioRow(executor: Executor, audioId: string): Promise<boolean> {
  const retired = await executor
    .update(audioAssets)
    .set({ state: 'retiring' })
    .where(and(eq(audioAssets.id, audioId), eq(audioAssets.state, 'pending')))
    .returning({ id: audioAssets.id });
  return retired.length === 1;
}

/**
 * Deletes an audio row only while it is `retiring`, after its uploaded object has been removed
 * from storage.
 */
export async function deleteRetiringAudioRow(
  executor: Executor,
  audioId: string,
): Promise<boolean> {
  const deleted = await executor
    .delete(audioAssets)
    .where(and(eq(audioAssets.id, audioId), eq(audioAssets.state, 'retiring')))
    .returning({ id: audioAssets.id });
  return deleted.length === 1;
}
