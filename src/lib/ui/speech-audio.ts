// Word and example audio (.docs/design/screens.md, 读音, and .docs/design/rules.md, 朗读和存储上限):
// a tap on Play word or Play example asks `POST /api/media/playback` for the audio, which the
// server may first have to make, then plays it. Fetched presigned URLs (and presigned URLs seeded
// from Speak/Spell verdict responses) are cached in the query client per locator for up to five
// minutes (bounded by the server's `expiresAt` minus a safety margin), so repeated taps and
// post-judgment auto-playback reuse the URL without another request; non-access request or
// playback failures evict that locator's entry, and signing out stops playback, clears any
// preloaded slot, and clears every cached URL. While a request runs, the tapped button spins; when
// a non-access failure occurs, the failure shows with Retry when another try can help. The request
// goes through the query client, so access errors keep their query entry for the client's
// renewal/redirect handling and show no local failure row. Two `<audio>` slots back playback:
// slot 0 handles manual playback and post-judgment word playback, while the standby slot silently
// preloads (`preload="auto"`) a cached next example concurrently during word playback without
// taking audio focus or calling `play()`, then hands off directly without reassigning `src`.
// Active playback takes audio focus before starting, which pauses the article, and gives the focus
// up when it ends, so the article stays paused (.docs/design/rules.md, 文章列表、搜索和播放).
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import {
  apiRequest,
  ApiRequestError,
  dataBody,
  isAccessError,
  offersRetry,
  type ClientErrorCode,
} from '../api/client.ts';
import {
  onAudioFocusChange,
  releaseAudioFocus,
  takeAudioFocus,
  type AudioHolder,
} from './audio-focus.ts';
import { setAudioSessionType } from './audio-session.ts';
import { onSignOut } from './sign-out-cleanup.ts';

/** What a word or example audio request names, as `POST /api/media/playback` takes it. */
export type SpeechLocator =
  | { kind: 'lookup-word'; lookupId: string }
  | { kind: 'lookup-example'; lookupId: string; exampleId: string }
  | { kind: 'card-word'; cardId: string }
  | { kind: 'card-example'; cardId: string; exampleId: string };

export type SpeechElement = Pick<
  HTMLAudioElement,
  'src' | 'play' | 'pause' | 'addEventListener' | 'removeEventListener'
> & {
  preload?: string;
  load?: () => void;
  removeAttribute?: (name: string) => void;
};

/** Entry written into the client speech URL cache from an already-signed server payload. */
export type SpeechCacheEntry = {
  locator: SpeechLocator;
  url: string;
  expiresAt?: string;
};

/** Maximum client cache lifetime for a word or example presigned URL (shorter than the 10-minute server expiry). */
export const SPEECH_URL_CACHE_MS = 5 * 60 * 1000;

/** Safety margin subtracted from the server's `expiresAt` so an expiring URL is not reused. */
export const SPEECH_URL_EXPIRY_MARGIN_MS = 60 * 1000;

const SPEECH_QUERY_PREFIX = ['playback', 'speech'] as const;

const playbackSchema = dataBody(
  z.object({
    url: z.string(),
    expiresAt: z.string().optional(),
  }),
);

type CachedSpeech = {
  url: string;
  validUntil: number;
};

/** Terminal outcome of a `playSpeechSilently` call. */
export type SilentSpeechOutcome = 'ended' | 'failed' | 'cancelled' | 'access-error';

/** Optional configuration for `playSpeechSilently`. */
export type SilentSpeechOptions = {
  /** Cached next locator to preload concurrently on the standby slot as soon as playback starts. */
  preloadNext?: SpeechLocator;
};

type SlotIndex = 0 | 1;

type ActivePlayback = {
  slotIndex: SlotIndex;
  queryClient: QueryClient;
  locator: SpeechLocator;
  onError: () => void;
  onEnded?: () => void;
  onCancelled?: () => void;
};

type PreloadedSpeech = {
  slotIndex: SlotIndex;
  queryClient: QueryClient;
  locator: SpeechLocator;
  url: string;
};

/** Query key for a cached word or example presigned URL. */
export function speechQueryKey(locator: SpeechLocator) {
  return [...SPEECH_QUERY_PREFIX, locator] as const;
}

/** Computes the timestamp until which a fetched speech URL may be reused from cache. */
export function speechCacheValidUntil(nowMs: number, expiresAt?: string): number {
  const cap = nowMs + SPEECH_URL_CACHE_MS;
  if (expiresAt === undefined) {
    return cap;
  }
  const parsed = Date.parse(expiresAt);
  if (Number.isNaN(parsed)) {
    return nowMs;
  }
  return Math.min(cap, parsed - SPEECH_URL_EXPIRY_MARGIN_MS);
}

let createElement: () => SpeechElement = () => new Audio();
const slots: [SpeechElement | null, SpeechElement | null] = [null, null];
const slotUnlocked: [boolean, boolean] = [false, false];
let playToken = 0;
let cancelInFlight: (() => void) | null = null;
let activePlayback: ActivePlayback | null = null;
let preloaded: PreloadedSpeech | null = null;
const cachedClients = new Set<WeakRef<QueryClient>>();
const trackedClients = new WeakSet<QueryClient>();
const interruptionListeners = new Set<() => void>();

/**
 * Subscribes to external audio-focus interruptions (`takeAudioFocus` by another holder or
 * `pauseAllAudio`), including when speech audio already released focus between sequential clips.
 */
export function onSpeechAudioInterrupted(listener: () => void): () => void {
  interruptionListeners.add(listener);
  return () => {
    interruptionListeners.delete(listener);
  };
}

function otherSlotIndex(index: SlotIndex): SlotIndex {
  return index === 0 ? 1 : 0;
}

function locatorKey(locator: SpeechLocator): string {
  switch (locator.kind) {
    case 'lookup-word':
      return `lookup-word\0${locator.lookupId}`;
    case 'lookup-example':
      return `lookup-example\0${locator.lookupId}\0${locator.exampleId}`;
    case 'card-word':
      return `card-word\0${locator.cardId}`;
    case 'card-example':
      return `card-example\0${locator.cardId}\0${locator.exampleId}`;
  }
}

function locatorsEqual(a: SpeechLocator, b: SpeechLocator): boolean {
  return locatorKey(a) === locatorKey(b);
}

function trackSpeechClient(queryClient: QueryClient): void {
  if (trackedClients.has(queryClient)) {
    return;
  }
  for (const ref of cachedClients) {
    if (ref.deref() === undefined) {
      cachedClients.delete(ref);
    }
  }
  trackedClients.add(queryClient);
  cachedClients.add(new WeakRef(queryClient));
}

function clearTrackedSpeechCaches(): void {
  for (const ref of cachedClients) {
    const client = ref.deref();
    if (client) {
      clearSpeechCache(client);
      trackedClients.delete(client);
    }
    cachedClients.delete(ref);
  }
}

function evictSpeechUrl(queryClient: QueryClient, locator: SpeechLocator): void {
  queryClient.removeQueries({ queryKey: speechQueryKey(locator), exact: true });
}

/**
 * Seeds the client speech URL cache with presigned URLs returned alongside another response
 * (such as Speak/Spell judgment). Respects the 5-minute ceiling and expiry safety margin, skips
 * expired or empty entries, and tracks the query client for sign-out cleanup.
 */
export function seedSpeechCache(
  queryClient: QueryClient,
  entries: readonly SpeechCacheEntry[],
): void {
  trackSpeechClient(queryClient);
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.url) {
      continue;
    }
    const validUntil = speechCacheValidUntil(now, entry.expiresAt);
    if (validUntil > now) {
      queryClient.setQueryData<CachedSpeech>(speechQueryKey(entry.locator), {
        url: entry.url,
        validUntil,
      });
    }
  }
}

/** Removes every cached word and example playback URL from the query client. */
export function clearSpeechCache(queryClient: QueryClient): void {
  queryClient.removeQueries({ queryKey: SPEECH_QUERY_PREFIX });
}

function resetSlotPreload(slot: SpeechElement | null): void {
  if (slot?.preload === 'auto') {
    slot.preload = 'none';
  }
}

function releaseSlotMedia(slot: SpeechElement): void {
  slot.pause();
  slot.preload = 'none';
  if (typeof slot.removeAttribute === 'function') {
    slot.removeAttribute('src');
  } else {
    slot.src = '';
  }
  slot.load?.();
}

/** Aborts and releases any standby audio slot currently preloading from cache. */
export function clearPreloadedSpeech(): void {
  const current = preloaded;
  if (!current) {
    return;
  }
  // Clear state before resetting the element so any synthetic `error` event fired by browsers when
  // removing `src` and calling `load()` is ignored without evicting the URL cache.
  preloaded = null;
  const slot = slots[current.slotIndex];
  if (slot && activePlayback?.slotIndex !== current.slotIndex) {
    releaseSlotMedia(slot);
  }
}

function cancelSpeech(preserveSlotIndex?: SlotIndex): number {
  playToken += 1;
  const current = activePlayback;
  activePlayback = null;
  const cancel = cancelInFlight;
  cancelInFlight = null;
  cancel?.();
  current?.onCancelled?.();
  const clearedSlot = preloaded ? slots[preloaded.slotIndex] : null;
  clearPreloadedSpeech();
  const target = slots[current ? current.slotIndex : 0];
  const preservedSlot = preserveSlotIndex === undefined ? null : slots[preserveSlotIndex];
  if (target && target !== preservedSlot && target !== clearedSlot) {
    target.pause();
    resetSlotPreload(target);
  }
  return playToken;
}

const holder: AudioHolder = {
  pause() {
    cancelSpeech();
  },
};

onAudioFocusChange((next) => {
  if (next === holder) {
    return;
  }
  clearPreloadedSpeech();
  for (const listener of [...interruptionListeners]) {
    listener();
  }
});

function handleSlotEnded(slotIndex: SlotIndex): void {
  const current = activePlayback;
  if (!current || current.slotIndex !== slotIndex) {
    return;
  }
  activePlayback = null;
  resetSlotPreload(slots[slotIndex]);
  releaseAudioFocus(holder);
  current.onEnded?.();
}

function handleSlotError(slotIndex: SlotIndex): void {
  const current = activePlayback;
  if (current && current.slotIndex === slotIndex) {
    activePlayback = null;
    resetSlotPreload(slots[slotIndex]);
    evictSpeechUrl(current.queryClient, current.locator);
    releaseAudioFocus(holder);
    current.onError();
    return;
  }
  const standby = preloaded;
  if (standby && standby.slotIndex === slotIndex) {
    preloaded = null;
    evictSpeechUrl(standby.queryClient, standby.locator);
    const slot = slots[slotIndex];
    if (slot) {
      releaseSlotMedia(slot);
    }
  }
}

const slotEndedHandlers: [() => void, () => void] = [
  () => handleSlotEnded(0),
  () => handleSlotEnded(1),
];
const slotErrorHandlers: [() => void, () => void] = [
  () => handleSlotError(0),
  () => handleSlotError(1),
];

function speechSlot(index: SlotIndex): SpeechElement {
  const existing = slots[index];
  if (existing) {
    return existing;
  }
  const created = createElement();
  slots[index] = created;
  created.addEventListener('ended', slotEndedHandlers[index]);
  created.addEventListener('error', slotErrorHandlers[index]);
  return created;
}

function unlockSlot(index: SlotIndex): void {
  const target = speechSlot(index);
  if (!slotUnlocked[index]) {
    slotUnlocked[index] = true;
    const other = otherSlotIndex(index);
    if (slots[other] === target && slotUnlocked[other]) {
      return;
    }
    target.play().catch(() => undefined);
    target.pause();
  }
}

/**
 * Lets the browser play later what a user gesture asked for: some browsers start audio only from
 * inside the gesture's own handler, so slot 0 is started and paused there once, before anything
 * waits, while routing the audio session to `'playback'`.
 */
export function unlockSpeechAudio(): void {
  setAudioSessionType('playback');
  unlockSlot(0);
}

/**
 * Synchronously unlocks both audio slots inside a user gesture handler while routing the audio
 * session to `'playback'`, allowing sequential post-judgment word playback and preloaded example
 * playback without mobile autoplay blocking.
 */
export function unlockDualSpeechAudio(): void {
  setAudioSessionType('playback');
  unlockSlot(0);
  unlockSlot(1);
}

function cachedSpeechUrl(queryClient: QueryClient, locator: SpeechLocator): string | null {
  const cached = queryClient.getQueryData<CachedSpeech>(speechQueryKey(locator));
  return cached && cached.validUntil > Date.now() ? cached.url : null;
}

function isPreloadAlreadyCurrent(
  standbyIndex: SlotIndex,
  queryClient: QueryClient,
  locator: SpeechLocator,
  url: string,
): boolean {
  return (
    preloaded !== null &&
    preloaded.slotIndex === standbyIndex &&
    preloaded.queryClient === queryClient &&
    preloaded.url === url &&
    locatorsEqual(preloaded.locator, locator)
  );
}

/**
 * Starts silent background preloading (`preload="auto"`) on the standby `<audio>` slot using an
 * already-cached presigned URL. Makes no `/api/media/playback` request, never calls `play()`, and
 * never takes audio focus. Returns true when the locator is cached and preloaded, false otherwise.
 */
export function preloadSpeechFromCache(queryClient: QueryClient, locator: SpeechLocator): boolean {
  const url = cachedSpeechUrl(queryClient, locator);
  if (url === null) {
    return false;
  }
  const standbyIndex: SlotIndex =
    activePlayback !== null ? otherSlotIndex(activePlayback.slotIndex) : 1;
  if (isPreloadAlreadyCurrent(standbyIndex, queryClient, locator, url)) {
    return true;
  }
  const activeSlot = activePlayback !== null ? slots[activePlayback.slotIndex] : null;
  const standbySlot = speechSlot(standbyIndex);
  if (standbySlot === activeSlot) {
    return false;
  }
  clearPreloadedSpeech();
  preloaded = { slotIndex: standbyIndex, queryClient, locator, url };
  standbySlot.preload = 'auto';
  standbySlot.src = url;
  standbySlot.load?.();
  return true;
}

function takeMatchingPreload(
  queryClient: QueryClient,
  locator: SpeechLocator,
): PreloadedSpeech | null {
  if (
    preloaded === null ||
    preloaded.queryClient !== queryClient ||
    !locatorsEqual(preloaded.locator, locator)
  ) {
    return null;
  }
  const cached = cachedSpeechUrl(queryClient, locator);
  if (cached === null || cached !== preloaded.url) {
    return null;
  }
  const matched = preloaded;
  preloaded = null;
  return matched;
}

async function fetchSpeechUrl(queryClient: QueryClient, locator: SpeechLocator): Promise<string> {
  trackSpeechClient(queryClient);
  const entry = await queryClient.fetchQuery<CachedSpeech>({
    queryKey: speechQueryKey(locator),
    queryFn: async ({ signal }) => {
      const { url, expiresAt } = (
        await apiRequest('/api/media/playback', playbackSchema, {
          method: 'POST',
          body: locator,
          signal,
        })
      ).data;
      return { url, validUntil: speechCacheValidUntil(Date.now(), expiresAt) };
    },
    staleTime: 0,
    gcTime: SPEECH_URL_CACHE_MS,
  });
  return entry.url;
}

type PlaybackCallbacks = {
  onCancelled: () => void;
  onPlaybackError: () => void;
  onEnded?: () => void;
};

async function startSlotPlayback(params: {
  slotIndex: SlotIndex;
  queryClient: QueryClient;
  locator: SpeechLocator;
  url: string;
  reusePreloadedSrc: boolean;
  callbacks: PlaybackCallbacks;
  preloadNext?: SpeechLocator;
}): Promise<void> {
  const target = speechSlot(params.slotIndex);
  cancelInFlight = null;
  activePlayback = {
    slotIndex: params.slotIndex,
    queryClient: params.queryClient,
    locator: params.locator,
    onError: params.callbacks.onPlaybackError,
    onEnded: params.callbacks.onEnded,
    onCancelled: params.callbacks.onCancelled,
  };
  setAudioSessionType('playback');
  if (!params.reusePreloadedSrc) {
    target.src = params.url;
  }
  const playPromise = target.play();
  if (params.preloadNext) {
    preloadSpeechFromCache(params.queryClient, params.preloadNext);
  }
  await playPromise;
  slotUnlocked[params.slotIndex] = true;
}

function handlePlaybackFailure(
  error: unknown,
  slotIndex: SlotIndex,
  queryClient: QueryClient,
  locator: SpeechLocator,
): void {
  activePlayback = null;
  // Keep the query instance on access errors so the query client's access handling can retry it
  // after session renewal and preserve its per-query retry throttle.
  if (isAccessError(error)) {
    clearPreloadedSpeech();
  } else {
    evictSpeechUrl(queryClient, locator);
  }
  const slot = slots[slotIndex];
  if (slot) {
    slot.pause();
    resetSlotPreload(slot);
  }
  releaseAudioFocus(holder);
}

async function fetchAndPlay(
  queryClient: QueryClient,
  locator: SpeechLocator,
  callbacks: PlaybackCallbacks,
  options?: SilentSpeechOptions,
): Promise<void> {
  const matchedPreload = takeMatchingPreload(queryClient, locator);
  const token = cancelSpeech(matchedPreload?.slotIndex);
  const slotIndex: SlotIndex = matchedPreload ? matchedPreload.slotIndex : 0;
  const cached = matchedPreload ? matchedPreload.url : cachedSpeechUrl(queryClient, locator);
  let fetching = cached === null;
  cancelInFlight = () => {
    if (fetching) {
      fetching = false;
      // Removing the in-flight query synchronously aborts its signal and detaches it from the
      // cache so a same-turn replay for the same locator starts a fresh fetch instead of joining
      // the cancelled promise.
      evictSpeechUrl(queryClient, locator);
    }
    callbacks.onCancelled();
  };
  takeAudioFocus(holder);
  try {
    const url = cached ?? (await fetchSpeechUrl(queryClient, locator));
    fetching = false;
    if (playToken !== token) {
      return;
    }
    await startSlotPlayback({
      slotIndex,
      queryClient,
      locator,
      url,
      reusePreloadedSrc: matchedPreload !== null,
      callbacks,
      preloadNext: options?.preloadNext,
    });
  } catch (error) {
    if (playToken !== token) {
      return;
    }
    handlePlaybackFailure(error, slotIndex, queryClient, locator);
    throw error;
  } finally {
    if (playToken === token) {
      cancelInFlight = null;
    }
  }
}

/**
 * Fetches and plays a word or example once without updating hook state or reporting errors.
 * Shares the dual `<audio>` slots, audio focus, cancellation, and URL cache with `useSpeech`,
 * and always settles with a deterministic terminal outcome.
 */
export function playSpeechSilently(
  queryClient: QueryClient,
  locator: SpeechLocator,
  options?: SilentSpeechOptions,
): Promise<SilentSpeechOutcome> {
  return new Promise<SilentSpeechOutcome>((resolve) => {
    void fetchAndPlay(
      queryClient,
      locator,
      {
        onCancelled: () => resolve('cancelled'),
        onPlaybackError: () => resolve('failed'),
        onEnded: () => resolve('ended'),
      },
      options,
    ).catch((error: unknown) => {
      resolve(isAccessError(error) ? 'access-error' : 'failed');
    });
  });
}

/** Stops word or example audio, cancels any in-flight request, and clears any preloaded slot. */
export function stopSpeech(): void {
  cancelSpeech();
  releaseAudioFocus(holder);
}

onSignOut(() => {
  stopSpeech();
  for (const slot of new Set(slots)) {
    if (slot) {
      releaseSlotMedia(slot);
    }
  }
  clearTrackedSpeechCaches();
});

/** Gives the audio stand-in elements, for tests; the next play or unlock makes them. */
export function setSpeechElementFactory(factory: () => SpeechElement): void {
  cancelSpeech();
  releaseAudioFocus(holder);
  for (const index of [0, 1] as const) {
    const slot = slots[index];
    if (slot) {
      slot.removeEventListener('ended', slotEndedHandlers[index]);
      slot.removeEventListener('error', slotErrorHandlers[index]);
      slots[index] = null;
    }
    slotUnlocked[index] = false;
  }
  createElement = factory;
}

export type SpeechFailure = {
  key: string;
  locator: SpeechLocator;
  /** The interface's error code, or null when the audio itself would not play. */
  code: ClientErrorCode | null;
  retryable: boolean;
};

export type Speech = {
  /** The key of the button whose audio is being fetched or made, or null. */
  pending: string | null;
  /** The last request that failed, or null. */
  failure: SpeechFailure | null;
  /** Plays the audio of a button; call it right in the tap's handler. */
  play(key: string, locator: SpeechLocator): void;
  /** Sends the failed request again. */
  retry(): void;
  /** Cancels any pending audio fetch and pauses playback. */
  stop(): void;
};

function playbackFailure(key: string, locator: SpeechLocator, error?: unknown): SpeechFailure {
  const apiError = error instanceof ApiRequestError ? error : null;
  return {
    key,
    locator,
    code: apiError ? apiError.code : null,
    retryable: !apiError || offersRetry(apiError),
  };
}

export type UseSpeechOptions = {
  /**
   * Called synchronously at the start of `play()` and `retry()`, before unlocking audio.
   * Returning `false` prevents playback from starting.
   */
  onBeforePlay?: () => boolean | void;
  /** Called when active playback initiated by this hook finishes naturally via `ended`. */
  onEnded?: () => void;
};

/** The audio state of a group of play buttons that share one failure row, such as a lookup's. */
export function useSpeech(options?: UseSpeechOptions): Speech {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<SpeechFailure | null>(null);
  const seqRef = useRef(0);
  const onBeforePlayRef = useRef(options?.onBeforePlay);
  const onEndedRef = useRef(options?.onEnded);

  useEffect(() => {
    onBeforePlayRef.current = options?.onBeforePlay;
    onEndedRef.current = options?.onEnded;
  }, [options?.onBeforePlay, options?.onEnded]);

  useEffect(() => {
    const removeSignOut = onSignOut(() => {
      seqRef.current += 1;
      setPending(null);
      setFailure(null);
    });
    return () => {
      seqRef.current += 1;
      removeSignOut();
    };
  }, []);

  const play = useCallback(
    (key: string, locator: SpeechLocator) => {
      if (onBeforePlayRef.current?.() === false) {
        return;
      }
      const seq = seqRef.current + 1;
      seqRef.current = seq;
      const fail = (error?: unknown) => {
        if (seqRef.current !== seq) {
          return;
        }
        setPending(null);
        if (isAccessError(error)) {
          return;
        }
        setFailure(playbackFailure(key, locator, error));
      };
      const clearPending = () => {
        if (seqRef.current === seq) {
          setPending(null);
        }
      };
      unlockSpeechAudio();
      setPending(key);
      setFailure(null);
      fetchAndPlay(queryClient, locator, {
        onCancelled: clearPending,
        onPlaybackError: () => fail(),
        onEnded: () => {
          if (seqRef.current === seq) {
            onEndedRef.current?.();
          }
        },
      }).then(clearPending, fail);
    },
    [queryClient],
  );

  const retry = useCallback(() => {
    if (failure) {
      play(failure.key, failure.locator);
    }
  }, [failure, play]);

  const stop = useCallback(() => {
    seqRef.current += 1;
    setPending(null);
    stopSpeech();
  }, []);

  return { pending, failure, play, retry, stop };
}
