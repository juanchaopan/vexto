// Offline vocabulary card speech pre-generation (.docs/design/rules.md, 朗读和存储上限 ->
// 本机离线预生成词卡读音; .docs/design/interfaces.md, task pregenerate-vocabulary-audio).
// Scans all vocabulary card lemmas and examples across all members, deduplicates by shared
// speech cache key, skips texts that already have ready audio, and synthesizes/uploads the
// missing ones locally without touching usage_records, job_leases, synthesis_cpu_months, or
// storage eviction.
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AUDIO_CONTENT_TYPE,
  audioAssets,
  claimSpeechAudioRow,
  deletePendingAudio,
  deleteRetiringAudioRow,
  findLiveAudio,
  markAudioReady,
  normalizeSpeechText,
  retirePendingAudioRow,
  SPEECH_TEXT_MAX_LENGTH,
  speechCacheKey,
  type AudioVersion,
  type ClaimedAudioRow,
  type LiveAudioRow,
} from '../../src/features/audio/index.ts';
import {
  narrate,
  NarrationError,
  type Mp3Encoder,
  type SpeechEngine,
} from '../../src/features/speech/index.ts';
import { speechConfig, speechVersionOf } from '../../src/lib/config/speech-config.ts';
import type { Database } from '../../src/lib/db/client.ts';
import {
  IMMUTABLE_AUDIO_CACHE_CONTROL,
  type ObjectStorage,
} from '../../src/lib/storage/object-storage.ts';

export type VocabularyAudioPregenScan = {
  total: number;
  missing: number;
  skippedReady: number;
  skippedInvalid: number;
};

export type VocabularyAudioPregenItemEvent =
  | { index: number; total: number; status: 'synthesized'; durationMs: number }
  | { index: number; total: number; status: 'skipped_ready' }
  | { index: number; total: number; status: 'failed'; reason?: string };

export type VocabularyAudioPregenSummary = {
  dryRun: boolean;
  total: number;
  synthesized: number;
  missing: number;
  skippedReady: number;
  skippedInvalid: number;
  failed: number;
};

export type SpeechItemSynthesis = {
  mp3: Uint8Array;
  durationMs: number;
};

export type SpeechItemSynthesizer = {
  synthesize(text: string): Promise<SpeechItemSynthesis>;
};

export type SpeechItemSynthesizerLoader = () => Promise<SpeechItemSynthesizer>;

export type VocabularyAudioPregenStore = {
  listVocabularyTexts(): Promise<readonly string[]>;
  findReadyCacheKeys(cacheKeys: readonly string[]): Promise<ReadonlySet<string>>;
  claimSpeechRow(text: string, version: AudioVersion): Promise<ClaimedAudioRow>;
  markReady(audioId: string, audio: { byteSize: number; durationMs: number }): Promise<boolean>;
  findLive(cacheKey: string): Promise<LiveAudioRow | undefined>;
  deletePending(audioId: string): Promise<boolean>;
  retirePending(audioId: string): Promise<boolean>;
  deleteRetiring(audioId: string): Promise<boolean>;
};

export type PregenerateVocabularyAudioOptions = {
  store: VocabularyAudioPregenStore;
  storage: ObjectStorage;
  loadSynthesizer: SpeechItemSynthesizerLoader;
  version?: AudioVersion;
  dryRun?: boolean;
  onScan?: (scan: VocabularyAudioPregenScan) => void;
  onProgress?: (event: VocabularyAudioPregenItemEvent) => void;
};

const READY_KEY_CHUNK_SIZE = 500;

const lemmaRowSchema = z.object({ lemma: z.string() });
const exampleRowSchema = z.object({ text: z.string() });

type SpeechCandidate = {
  text: string;
  cacheKey: string;
};

type ItemOutcome =
  | { status: 'synthesized'; durationMs: number }
  | { status: 'skipped_ready' }
  | { status: 'failed'; reason: string };

/**
 * Builds the default Drizzle-backed store for vocabulary audio pre-generation.
 * Queries vocabulary tables with raw SQL so Node 26 CLI execution never imports vocabulary `.tsx`
 * modules through `src/features/vocabulary/index.ts`.
 */
export function drizzleVocabularyAudioStore(database: Database): VocabularyAudioPregenStore {
  return {
    async listVocabularyTexts(): Promise<readonly string[]> {
      const lemmaRows = z
        .array(lemmaRowSchema)
        .parse(
          Array.from(await database.execute(sql`SELECT lemma FROM vocabulary_cards ORDER BY id`)),
        );
      const exampleRows = z
        .array(exampleRowSchema)
        .parse(
          Array.from(
            await database.execute(
              sql`SELECT text FROM vocabulary_examples ORDER BY card_id, position, id`,
            ),
          ),
        );
      return [...lemmaRows.map((row) => row.lemma), ...exampleRows.map((row) => row.text)];
    },

    async findReadyCacheKeys(cacheKeys: readonly string[]): Promise<ReadonlySet<string>> {
      const ready = new Set<string>();
      for (let offset = 0; offset < cacheKeys.length; offset += READY_KEY_CHUNK_SIZE) {
        const chunk = cacheKeys.slice(offset, offset + READY_KEY_CHUNK_SIZE);
        const rows = await database
          .select({ cacheKey: audioAssets.cacheKey })
          .from(audioAssets)
          .where(and(eq(audioAssets.state, 'ready'), inArray(audioAssets.cacheKey, chunk)));
        for (const row of rows) {
          ready.add(row.cacheKey);
        }
      }
      return ready;
    },

    claimSpeechRow(text: string, version: AudioVersion): Promise<ClaimedAudioRow> {
      return claimSpeechAudioRow(database, text, version);
    },

    markReady(audioId: string, audio: { byteSize: number; durationMs: number }): Promise<boolean> {
      return markAudioReady(database, audioId, audio);
    },

    findLive(cacheKey: string): Promise<LiveAudioRow | undefined> {
      return findLiveAudio(database, cacheKey);
    },

    deletePending(audioId: string): Promise<boolean> {
      return deletePendingAudio(database, audioId);
    },

    retirePending(audioId: string): Promise<boolean> {
      return retirePendingAudioRow(database, audioId);
    },

    deleteRetiring(audioId: string): Promise<boolean> {
      return deleteRetiringAudioRow(database, audioId);
    },
  };
}

/**
 * Wraps the local ONNX speech engine and MP3 encoder to synthesize one normalized word or example
 * sentence identically to `vexto-tts` (mono 32 kbps MP3 with the configured AI-voice ID3 comment).
 */
export function createLocalSpeechItemSynthesizer(
  engine: SpeechEngine,
  encoder: Mp3Encoder,
): SpeechItemSynthesizer {
  return {
    async synthesize(text: string): Promise<SpeechItemSynthesis> {
      const { mp3, durationMs } = await narrate(engine, encoder, [text], 0);
      return { mp3, durationMs };
    },
  };
}

function collectCandidates(
  rawTexts: readonly string[],
  version: AudioVersion,
): { unique: SpeechCandidate[]; skippedInvalid: number } {
  const uniqueByKey = new Map<string, SpeechCandidate>();
  let skippedInvalid = 0;

  for (const raw of rawTexts) {
    const normalized = normalizeSpeechText(raw);
    if (normalized === '' || normalized.length > SPEECH_TEXT_MAX_LENGTH) {
      skippedInvalid += 1;
      continue;
    }
    const cacheKey = speechCacheKey(normalized, version);
    if (!uniqueByKey.has(cacheKey)) {
      uniqueByKey.set(cacheKey, { text: normalized, cacheKey });
    }
  }

  return { unique: Array.from(uniqueByKey.values()), skippedInvalid };
}

function classifySynthesisError(error: unknown): string {
  if (error instanceof NarrationError) {
    return error.step === 'encoding' ? 'encode_error' : 'tts_error';
  }
  return 'synthesis_error';
}

async function deleteObjectQuietly(storage: ObjectStorage, objectKey: string): Promise<boolean> {
  try {
    await storage.deleteObject(objectKey);
    return true;
  } catch {
    // Best-effort cleanup so a secondary storage error never masks the primary failure; when a
    // `retiring` row remains in the database, vexto-collect retries object deletion later.
    return false;
  }
}

async function findLiveQuietly(
  store: VocabularyAudioPregenStore,
  cacheKey: string,
): Promise<{ ok: true; row: LiveAudioRow | undefined } | { ok: false }> {
  try {
    return { ok: true, row: await store.findLive(cacheKey) };
  } catch {
    return { ok: false };
  }
}

async function deletePendingQuietly(
  store: VocabularyAudioPregenStore,
  audioId: string,
): Promise<void> {
  try {
    await store.deletePending(audioId);
  } catch {
    // Best-effort cleanup so a secondary DB error never masks the primary failure.
  }
}

async function retirePendingQuietly(
  store: VocabularyAudioPregenStore,
  audioId: string,
): Promise<boolean | undefined> {
  try {
    return await store.retirePending(audioId);
  } catch {
    return undefined;
  }
}

async function deleteRetiringQuietly(
  store: VocabularyAudioPregenStore,
  audioId: string,
): Promise<void> {
  try {
    await store.deleteRetiring(audioId);
  } catch {
    // Best-effort cleanup so a secondary DB error never masks the primary failure.
  }
}

async function deleteObjectIfNotLive(
  store: VocabularyAudioPregenStore,
  storage: ObjectStorage,
  cacheKey: string,
  row: LiveAudioRow,
): Promise<void> {
  const live = await findLiveQuietly(store, cacheKey);
  if (live.ok && live.row?.id !== row.id) {
    await deleteObjectQuietly(storage, row.objectKey);
  }
}

async function cleanupFailedAttempt(
  store: VocabularyAudioPregenStore,
  storage: ObjectStorage,
  candidate: SpeechCandidate,
  claimed: ClaimedAudioRow,
  uploadAttempted: boolean,
): Promise<void> {
  if (!uploadAttempted) {
    // Never delete a pre-existing pending row that a concurrent request may still be using.
    if (claimed.created) {
      await deletePendingQuietly(store, claimed.row.id);
    }
    return;
  }
  if (!claimed.created) {
    await deleteObjectIfNotLive(store, storage, candidate.cacheKey, claimed.row);
    return;
  }
  const retired = await retirePendingQuietly(store, claimed.row.id);
  if (retired === undefined) {
    return;
  }
  if (retired) {
    if (await deleteObjectQuietly(storage, claimed.row.objectKey)) {
      await deleteRetiringQuietly(store, claimed.row.id);
    }
    return;
  }
  await deleteObjectIfNotLive(store, storage, candidate.cacheKey, claimed.row);
}

async function resolveUnmarkedRow(
  store: VocabularyAudioPregenStore,
  storage: ObjectStorage,
  candidate: SpeechCandidate,
  row: LiveAudioRow,
): Promise<ItemOutcome> {
  const current = await store.findLive(candidate.cacheKey);
  if (current?.id !== row.id) {
    await deleteObjectQuietly(storage, row.objectKey);
  }
  if (current?.state === 'ready') {
    return { status: 'skipped_ready' };
  }
  return { status: 'failed', reason: 'retired' };
}

async function synthesizePendingRow(
  store: VocabularyAudioPregenStore,
  storage: ObjectStorage,
  synthesizer: SpeechItemSynthesizer,
  candidate: SpeechCandidate,
  claimed: ClaimedAudioRow,
): Promise<ItemOutcome> {
  let audio: SpeechItemSynthesis;
  try {
    audio = await synthesizer.synthesize(candidate.text);
  } catch (error) {
    await cleanupFailedAttempt(store, storage, candidate, claimed, false);
    return { status: 'failed', reason: classifySynthesisError(error) };
  }

  let uploadAttempted = false;
  let failureReason = 'upload_error';
  try {
    uploadAttempted = true;
    await storage.putObject(claimed.row.objectKey, audio.mp3, AUDIO_CONTENT_TYPE, {
      cacheControl: IMMUTABLE_AUDIO_CACHE_CONTROL,
    });
    failureReason = 'db_error';
    const marked = await store.markReady(claimed.row.id, {
      byteSize: audio.mp3.byteLength,
      durationMs: audio.durationMs,
    });
    if (marked) {
      return { status: 'synthesized', durationMs: audio.durationMs };
    }
    return await resolveUnmarkedRow(store, storage, candidate, claimed.row);
  } catch {
    await cleanupFailedAttempt(store, storage, candidate, claimed, uploadAttempted);
    return { status: 'failed', reason: failureReason };
  }
}

async function processCandidate(
  store: VocabularyAudioPregenStore,
  storage: ObjectStorage,
  synthesizer: SpeechItemSynthesizer,
  candidate: SpeechCandidate,
  version: AudioVersion,
): Promise<ItemOutcome> {
  let claimed: ClaimedAudioRow;
  try {
    claimed = await store.claimSpeechRow(candidate.text, version);
  } catch {
    return { status: 'failed', reason: 'db_error' };
  }
  if (claimed.row.state === 'ready') {
    return { status: 'skipped_ready' };
  }
  return synthesizePendingRow(store, storage, synthesizer, candidate, claimed);
}

/**
 * Scans all vocabulary card lemmas and examples in the target database and offline-synthesizes any
 * unique normalized text that does not yet have a `ready` shared audio asset.
 */
export async function pregenerateVocabularyAudio(
  options: PregenerateVocabularyAudioOptions,
): Promise<VocabularyAudioPregenSummary> {
  const version = options.version ?? speechVersionOf(speechConfig);
  const dryRun = options.dryRun ?? false;

  const rawTexts = await options.store.listVocabularyTexts();
  const { unique, skippedInvalid } = collectCandidates(rawTexts, version);

  const readyKeys =
    unique.length > 0
      ? await options.store.findReadyCacheKeys(unique.map((candidate) => candidate.cacheKey))
      : new Set<string>();

  const toSynthesize: SpeechCandidate[] = [];
  let skippedReady = 0;
  for (const candidate of unique) {
    if (readyKeys.has(candidate.cacheKey)) {
      skippedReady += 1;
    } else {
      toSynthesize.push(candidate);
    }
  }

  const total = unique.length + skippedInvalid;
  options.onScan?.({ total, missing: toSynthesize.length, skippedReady, skippedInvalid });

  if (dryRun || toSynthesize.length === 0) {
    return {
      dryRun,
      total,
      synthesized: 0,
      missing: toSynthesize.length,
      skippedReady,
      skippedInvalid,
      failed: 0,
    };
  }

  const synthesizer = await options.loadSynthesizer();
  let synthesized = 0;
  let failed = 0;

  for (let idx = 0; idx < toSynthesize.length; idx += 1) {
    const candidate = toSynthesize[idx];
    const outcome = await processCandidate(
      options.store,
      options.storage,
      synthesizer,
      candidate,
      version,
    );

    if (outcome.status === 'synthesized') {
      synthesized += 1;
    } else if (outcome.status === 'skipped_ready') {
      skippedReady += 1;
    } else {
      failed += 1;
    }

    options.onProgress?.({ index: idx + 1, total: toSynthesize.length, ...outcome });
  }

  return {
    dryRun: false,
    total,
    synthesized,
    missing: 0,
    skippedReady,
    skippedInvalid,
    failed,
  };
}
