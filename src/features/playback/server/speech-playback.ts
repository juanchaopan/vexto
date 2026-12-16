// Word and example speech for playback (.docs/design/rules.md, 朗读和存储上限 and 用量记录):
//   1. the live audio row of the text's cache key, which is played at once when it is ready;
//   2. otherwise a `pending` row, inserted unless another request did first;
//   3. for a pending row, a call to vexto-tts writing the row's object key, between a `pending`
//      usage record and its outcome; then the row is marked ready with its size and duration.
// A failed call leaves the row pending for the next request. Two requests that meet the same
// pending row both call the service; they write the same object, and the second finds the row
// already ready. A pending row may also be retired while the service writes its object, as the
// collection job retires pending rows an hour after they were made, however recently a request
// took one up; the retirement may delete the object before it is written, so the request that
// wrote it deletes it again, or it would stay in the bucket with no row to count or remove it.
// Nothing here runs inside a transaction.
import { ApiError } from '../../../lib/api/errors.ts';
import {
  speechConfig,
  speechVersionOf,
  type SpeechConfig,
  type SpeechVersion,
} from '../../../lib/config/speech-config.ts';
import { getDatabase, type Database } from '../../../lib/db/client.ts';
import { errorFields, log } from '../../../lib/log.ts';
import { objectStorageFromEnv, type ObjectStorage } from '../../../lib/storage/object-storage.ts';
import { objectUrlsFromEnv, type ObjectUrls } from '../../../lib/storage/presigned-url.ts';
import {
  findLiveAudio,
  findReadyAudioByCacheKeys,
  markAudioReady,
  normalizeSpeechText,
  SPEECH_TEXT_MAX_LENGTH,
  speechAudioRow,
  speechCacheKey,
  type LiveAudioRow,
  type SpeechAnswer,
} from '../../audio/index.ts';
import { trackUsage, type UsageOutcome } from '../../usage/index.ts';
import {
  PLAYBACK_URL_SECONDS,
  playbackExpiry,
  type PlayableAudio,
  type Playback,
  type SpeechUsageKind,
} from '../domain/playback.ts';
import {
  speechServiceFromEnv,
  SpeechServiceError,
  type SpeechServiceClient,
} from './speech-service-client.ts';

export type PlaybackServices = {
  database: Database;
  speechService: SpeechServiceClient;
  urls: ObjectUrls;
  /** The bucket, for deleting an object whose row was retired while it was written. */
  storage: ObjectStorage;
  config: SpeechConfig;
  now: () => Date;
};

type BucketClients = Pick<PlaybackServices, 'urls' | 'storage'>;

let cachedSpeechService: SpeechServiceClient | undefined;
let cachedBucketClients: BucketClients | undefined;

function sharedSpeechService(): SpeechServiceClient {
  cachedSpeechService ??= speechServiceFromEnv();
  return cachedSpeechService;
}

function sharedBucketClients(): BucketClients {
  cachedBucketClients ??= {
    urls: objectUrlsFromEnv(),
    storage: objectStorageFromEnv(),
  };
  return cachedBucketClients;
}

/**
 * The shared database, the speech service and bucket of the runtime values, and the clock. The
 * speech service client and the bucket's clients are made once per process, so the identity
 * token and the bucket's connections are reused across requests.
 */
export function playbackServices(): PlaybackServices {
  return {
    speechService: sharedSpeechService(),
    ...sharedBucketClients(),
    database: getDatabase(),
    config: speechConfig,
    now: () => new Date(),
  };
}

export type SpeechToPlay = {
  /** The word's lemma or the example sentence, as stored. */
  text: string;
  usageKind: SpeechUsageKind;
  /** The member the speech is made for, recorded on the usage record. */
  ownerId: string;
};

function outcomeOfError(error: unknown): UsageOutcome {
  if (error instanceof SpeechServiceError) {
    return { status: error.outcome, errorCode: error.code };
  }
  return { status: 'failed', errorCode: 'internal' };
}

function playable(row: LiveAudioRow): PlayableAudio | null {
  return row.state === 'ready' && row.durationMs !== null
    ? { objectKey: row.objectKey, durationMs: row.durationMs }
    : null;
}

function synthesize(
  services: PlaybackServices,
  row: LiveAudioRow,
  text: string,
  speech: SpeechToPlay,
): Promise<SpeechAnswer> {
  const { config } = services;
  const usage = {
    kind: speech.usageKind,
    provider: config.provider,
    model: config.model,
    engineRevision: config.modelRevision,
    ownerId: speech.ownerId,
    resourceType: 'audio',
    resourceId: row.id,
  };
  return trackUsage(
    services.database,
    usage,
    async () => {
      const answer = await services.speechService.synthesize({
        key: row.objectKey,
        text,
        voice: config.voice,
        modelRevision: config.modelRevision,
        encodingVersion: config.encoding.version,
      });
      const outcome: UsageOutcome = {
        status: 'succeeded',
        audioMs: answer.durationMs,
        cpuMs: answer.usage.cpuMs,
        byteCount: answer.byteSize,
      };
      return { result: answer, outcome };
    },
    outcomeOfError,
  );
}

/**
 * Deletes the object just written for a row that was retired meanwhile. The object key is the
 * row's own, so no other row's audio is touched.
 */
async function deleteRetiredObject(services: PlaybackServices, row: LiveAudioRow) {
  try {
    await services.storage.deleteObject(row.objectKey);
  } catch (error) {
    log('WARNING', 'Deleting the object of a retired audio row failed.', {
      audioId: row.id,
      ...errorFields(error),
    });
  }
}

const loggedSpeechErrors = new WeakSet<Error>();

async function synthesizedAudio(
  services: PlaybackServices,
  row: LiveAudioRow,
  text: string,
  speech: SpeechToPlay,
): Promise<PlayableAudio> {
  let answer: SpeechAnswer;
  try {
    answer = await synthesize(services, row, text, speech);
  } catch (error) {
    log('WARNING', 'The speech service did not make the audio.', {
      audioId: row.id,
      ...errorFields(error),
    });
    const unavailable = new ApiError('UNAVAILABLE', 'The speech service is not available.');
    loggedSpeechErrors.add(unavailable);
    throw unavailable;
  }
  if (await markAudioReady(services.database, row.id, answer)) {
    return { objectKey: row.objectKey, durationMs: answer.durationMs };
  }
  // Another request marked the row ready first, or the row was retired meanwhile; a retired row
  // is no longer the live row of its cache key.
  const cacheKey = speechCacheKey(text, speechVersionOf(services.config));
  const current = await findLiveAudio(services.database, cacheKey);
  if (current?.id !== row.id) {
    await deleteRetiredObject(services, row);
  }
  const ready = current && playable(current);
  if (!ready) {
    throw new ApiError('UNAVAILABLE', 'The audio was retired while it was made.');
  }
  return ready;
}

/** The ready audio of a word or example, made by the speech service when there is none. */
export async function readySpeechAudio(
  services: PlaybackServices,
  speech: SpeechToPlay,
): Promise<PlayableAudio> {
  const text = normalizeSpeechText(speech.text);
  if (text === '' || text.length > SPEECH_TEXT_MAX_LENGTH) {
    throw new Error(`Speech text must have 1 to ${SPEECH_TEXT_MAX_LENGTH} characters.`);
  }
  const row = await speechAudioRow(services.database, text, speechVersionOf(services.config));
  return playable(row) ?? synthesizedAudio(services, row, text, speech);
}

/** The playback answer for an audio object: its presigned address, expiry and length. */
export async function signedPlayback(
  services: PlaybackServices,
  audio: PlayableAudio,
): Promise<Playback> {
  const expiresAt = playbackExpiry(services.now());
  const url = await services.urls.getUrl(audio.objectKey, PLAYBACK_URL_SECONDS);
  return { url, expiresAt, durationMs: audio.durationMs };
}

export type CardSpeechTarget = {
  lemma: string;
  examples: readonly { id: string; text: string }[];
};

export type CardSpeechPlayback = {
  word?: Playback;
  examples?: Record<string, Playback>;
};

export type ReadyPlaybackServices = Pick<PlaybackServices, 'database' | 'urls' | 'config' | 'now'>;

function readyPlaybackServices(services?: ReadyPlaybackServices): ReadyPlaybackServices {
  if (services) {
    return services;
  }
  return {
    database: getDatabase(),
    urls: sharedBucketClients().urls,
    config: speechConfig,
    now: () => new Date(),
  };
}

function validSpeechCacheKey(text: string, version: SpeechVersion): string | null {
  const normalized = normalizeSpeechText(text);
  if (normalized === '' || normalized.length > SPEECH_TEXT_MAX_LENGTH) {
    return null;
  }
  return speechCacheKey(normalized, version);
}

function buildCardSpeechPlayback(
  wordKey: string | null,
  exampleKeys: readonly { id: string; key: string | null }[],
  signedByKey: ReadonlyMap<string, Playback>,
): CardSpeechPlayback | undefined {
  const word = wordKey ? signedByKey.get(wordKey) : undefined;
  const examples: Record<string, Playback> = {};
  let hasExamples = false;
  for (const example of exampleKeys) {
    const signed = example.key ? signedByKey.get(example.key) : undefined;
    if (signed) {
      examples[example.id] = signed;
      hasExamples = true;
    }
  }
  if (!word && !hasExamples) {
    return undefined;
  }
  return {
    ...(word ? { word } : {}),
    ...(hasExamples ? { examples } : {}),
  };
}

/**
 * Looks up already-ready speech audio for a card's lemma and examples in one read-only query and
 * locally signs ten-minute playback URLs. Never inserts `pending` rows, calls `vexto-tts` or
 * writes `usage_records`; items without ready audio are omitted, and `undefined` is returned when
 * neither the word nor any example is ready.
 */
export async function readyCardSpeechPlaybacks(
  target: CardSpeechTarget,
  services?: ReadyPlaybackServices,
): Promise<CardSpeechPlayback | undefined> {
  const resolved = readyPlaybackServices(services);
  const version = speechVersionOf(resolved.config);
  const wordKey = validSpeechCacheKey(target.lemma, version);
  const exampleKeys = target.examples.map((example) => ({
    id: example.id,
    key: validSpeechCacheKey(example.text, version),
  }));
  const cacheKeys = [wordKey, ...exampleKeys.map((example) => example.key)].filter(
    (key): key is string => key !== null,
  );
  if (cacheKeys.length === 0) {
    return undefined;
  }

  const readyByKey = await findReadyAudioByCacheKeys(resolved.database, cacheKeys);
  if (readyByKey.size === 0) {
    return undefined;
  }

  const expiresAt = playbackExpiry(resolved.now());
  const signedByKey = new Map<string, Playback>();
  await Promise.all(
    [...readyByKey.entries()].map(async ([cacheKey, row]) => {
      const url = await resolved.urls.getUrl(row.objectKey, PLAYBACK_URL_SECONDS);
      signedByKey.set(cacheKey, { url, expiresAt, durationMs: row.durationMs });
    }),
  );

  return buildCardSpeechPlayback(wordKey, exampleKeys, signedByKey);
}

/**
 * Sends a warmup request to the speech service so a cold instance can start loading the model
 * before the member plays audio. Failures are logged without lookup content and never propagate;
 * no usage record is written.
 */
export async function warmUpSpeechService(
  services?: Pick<PlaybackServices, 'speechService'>,
): Promise<void> {
  try {
    const speechService = services?.speechService ?? sharedSpeechService();
    await speechService.warmUp();
  } catch (error) {
    log('WARNING', 'Warming up the speech service failed.', errorFields(error));
  }
}

export type SpeechPreSynthesisItem = {
  /** The word's lemma or the example sentence, as stored. */
  text: string;
  usageKind: SpeechUsageKind;
};

async function preSynthesizeOne(
  services: PlaybackServices,
  speech: SpeechToPlay,
  failureMessage: string,
): Promise<void> {
  try {
    await readySpeechAudio(services, speech);
  } catch (error) {
    if (error instanceof Error && loggedSpeechErrors.has(error)) {
      return;
    }
    log('WARNING', failureMessage, errorFields(error));
  }
}

function resolveBackgroundServices(
  services: PlaybackServices | undefined,
  failureMessage: string,
): PlaybackServices | null {
  try {
    return services ?? playbackServices();
  } catch (error) {
    log('WARNING', failureMessage, errorFields(error));
    return null;
  }
}

/**
 * Ensures the site-wide speech audio of a looked-up lemma is ready in the background. When a
 * ready row already exists for its cache key, nothing is synthesized and no usage record is
 * written; failures are logged without the word text and never propagate.
 */
export async function preSynthesizeWordSpeech(
  speech: { text: string; ownerId: string },
  services?: PlaybackServices,
): Promise<void> {
  const resolvedServices = resolveBackgroundServices(
    services,
    'Pre-synthesizing word speech failed.',
  );
  if (!resolvedServices) {
    return;
  }
  await preSynthesizeOne(
    resolvedServices,
    { text: speech.text, usageKind: 'word_tts', ownerId: speech.ownerId },
    'Pre-synthesizing word speech failed.',
  );
}

/**
 * Ensures the site-wide speech audio of a sequence of words and examples is ready in the
 * background. Items run sequentially in caller order (for example lemma first, then examples) so
 * single-instance vexto-tts is not overwhelmed, and duplicate normalized texts within the batch
 * are attempted once. When a ready row already exists for an item's cache key, nothing is
 * synthesized and no usage record is written; a failure on one item is logged without its text
 * and does not stop the remaining items.
 */
export async function preSynthesizeSpeechItems(
  batch: { items: readonly SpeechPreSynthesisItem[]; ownerId: string },
  services?: PlaybackServices,
): Promise<void> {
  if (batch.items.length === 0) {
    return;
  }
  const resolvedServices = resolveBackgroundServices(
    services,
    'Pre-synthesizing speech items failed.',
  );
  if (!resolvedServices) {
    return;
  }
  const seen = new Set<string>();
  for (const item of batch.items) {
    const normalized = normalizeSpeechText(item.text);
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    await preSynthesizeOne(
      resolvedServices,
      { text: item.text, usageKind: item.usageKind, ownerId: batch.ownerId },
      'Pre-synthesizing speech item failed.',
    );
  }
}
