// Word and example audio (.docs/design/screens.md, 读音, and .docs/design/rules.md, 朗读和存储上限):
// a tap on Play word or Play example asks `POST /api/media/playback` for the audio, which the
// server may first have to make, then plays it. Fetched presigned URLs are cached in the query
// client per locator for up to five minutes (bounded by the server's `expiresAt` minus a safety
// margin), so repeated taps reuse the URL without another request; non-access request or playback
// failures evict that locator's entry, and signing out stops playback and clears every cached URL.
// While a request runs, the tapped button spins; when a non-access failure occurs, the failure
// shows with Retry when another try can help. The request goes through the query client, so access
// errors keep their query entry for the client's renewal/redirect handling and show no local
// failure row. Automatic playback (such as post-judgment word audio in Speak review) reuses the
// same singleton element, audio focus, cancellation, and URL cache through `unlockSpeechAudio` and
// `playSpeechSilently` without updating button state or reporting errors. One audio element plays
// every word and example; it takes the audio focus before it plays, which pauses the article, and
// gives the focus up when it ends, so the article stays paused (.docs/design/rules.md,
// 文章列表、搜索和播放).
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
import { releaseAudioFocus, takeAudioFocus, type AudioHolder } from './audio-focus.ts';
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
>;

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

type ActivePlayback = {
  queryClient: QueryClient;
  locator: SpeechLocator;
  onError: () => void;
  onEnded?: () => void;
  onCancelled?: () => void;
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
let element: SpeechElement | null = null;
let unlocked = false;
let playToken = 0;
let cancelInFlight: (() => void) | null = null;
let activePlayback: ActivePlayback | null = null;
const cachedClients = new Set<WeakRef<QueryClient>>();
const trackedClients = new WeakSet<QueryClient>();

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

/** Removes every cached word and example playback URL from the query client. */
export function clearSpeechCache(queryClient: QueryClient): void {
  queryClient.removeQueries({ queryKey: SPEECH_QUERY_PREFIX });
}

function cancelSpeech(): number {
  playToken += 1;
  const current = activePlayback;
  activePlayback = null;
  const cancel = cancelInFlight;
  cancelInFlight = null;
  cancel?.();
  current?.onCancelled?.();
  element?.pause();
  return playToken;
}

const holder: AudioHolder = {
  pause() {
    cancelSpeech();
  },
};

function handleElementEnded(): void {
  const current = activePlayback;
  if (!current) {
    return;
  }
  activePlayback = null;
  releaseAudioFocus(holder);
  current.onEnded?.();
}

function handleElementError(): void {
  const current = activePlayback;
  if (!current) {
    return;
  }
  activePlayback = null;
  evictSpeechUrl(current.queryClient, current.locator);
  releaseAudioFocus(holder);
  current.onError();
}

function speechElement(): SpeechElement {
  if (!element) {
    element = createElement();
    element.addEventListener('ended', handleElementEnded);
    element.addEventListener('error', handleElementError);
  }
  return element;
}

/**
 * Lets the browser play later what a user gesture asked for: some browsers start audio only from
 * inside the gesture's own handler, so the singleton element is started and paused there once,
 * before anything waits, while routing the audio session to `'playback'`.
 */
export function unlockSpeechAudio(): void {
  setAudioSessionType('playback');
  const target = speechElement();
  if (!unlocked) {
    unlocked = true;
    target.play().catch(() => undefined);
    target.pause();
  }
}

function cachedSpeechUrl(queryClient: QueryClient, locator: SpeechLocator): string | null {
  const cached = queryClient.getQueryData<CachedSpeech>(speechQueryKey(locator));
  return cached && cached.validUntil > Date.now() ? cached.url : null;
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

async function fetchAndPlay(
  queryClient: QueryClient,
  locator: SpeechLocator,
  callbacks: { onCancelled: () => void; onPlaybackError: () => void; onEnded?: () => void },
): Promise<void> {
  const token = cancelSpeech();
  const cached = cachedSpeechUrl(queryClient, locator);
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
    const target = speechElement();
    activePlayback = {
      queryClient,
      locator,
      onError: callbacks.onPlaybackError,
      onEnded: callbacks.onEnded,
      onCancelled: callbacks.onCancelled,
    };
    setAudioSessionType('playback');
    target.src = url;
    await target.play();
    unlocked = true;
  } catch (error) {
    if (playToken !== token) {
      return;
    }
    activePlayback = null;
    // Keep the query instance on access errors so the query client's access handling can retry it
    // after session renewal and preserve its per-query retry throttle.
    if (!isAccessError(error)) {
      evictSpeechUrl(queryClient, locator);
    }
    element?.pause();
    releaseAudioFocus(holder);
    throw error;
  } finally {
    if (playToken === token) {
      cancelInFlight = null;
    }
  }
}

/**
 * Fetches and plays a word or example once without updating hook state or reporting errors.
 * Shares the singleton audio element, audio focus, cancellation, and URL cache with `useSpeech`,
 * and always settles with a deterministic terminal outcome.
 */
export function playSpeechSilently(
  queryClient: QueryClient,
  locator: SpeechLocator,
): Promise<SilentSpeechOutcome> {
  return new Promise<SilentSpeechOutcome>((resolve) => {
    let settled = false;
    const settle = (outcome: SilentSpeechOutcome) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(outcome);
    };

    void fetchAndPlay(queryClient, locator, {
      onCancelled: () => settle('cancelled'),
      onPlaybackError: () => settle('failed'),
      onEnded: () => settle('ended'),
    }).catch((error: unknown) => {
      settle(isAccessError(error) ? 'access-error' : 'failed');
    });
  });
}

/** Stops the word or example audio and cancels any in-flight request, as logging out does. */
export function stopSpeech(): void {
  cancelSpeech();
  releaseAudioFocus(holder);
}

onSignOut(() => {
  stopSpeech();
  clearTrackedSpeechCaches();
});

/** Gives the audio a stand-in element, for tests; the next play makes it. */
export function setSpeechElementFactory(factory: () => SpeechElement): void {
  cancelSpeech();
  releaseAudioFocus(holder);
  if (element) {
    element.removeEventListener('ended', handleElementEnded);
    element.removeEventListener('error', handleElementError);
  }
  createElement = factory;
  element = null;
  unlocked = false;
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
