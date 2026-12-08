// Client-side presigned URL caching and access-error handling for word and example playback
// (.docs/design/rules.md, 朗读和存储上限 and 错误和断网): reuses URLs per locator within the
// 5-minute / expiresAt-margin window, evicts failed entries on non-access request failure, play()
// rejection, or audio error events, keeps query instances for access errors so the query client's
// access handling can retry or redirect without showing a local failure row, and clears cached
// URLs and stops playback on sign-out.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { createAccessHandledClient } from '../api/access-handling.ts';
import { pauseAllAudio, takeAudioFocus } from './audio-focus.ts';
import { runSignOutCleanups } from './sign-out-cleanup.ts';
import {
  playSpeechSilently,
  setSpeechElementFactory,
  SPEECH_URL_CACHE_MS,
  SPEECH_URL_EXPIRY_MARGIN_MS,
  speechQueryKey,
  stopSpeech,
  unlockSpeechAudio,
  useSpeech,
  type SilentSpeechOutcome,
  type Speech,
  type SpeechElement,
  type SpeechLocator,
  type UseSpeechOptions,
} from './speech-audio.ts';
import { SpeechFailureRow } from './speech-controls.tsx';
import { installFakeAudioSession } from './testing.ts';

const WORD_LOCATOR: SpeechLocator = { kind: 'lookup-word', lookupId: 'lookup-1' };
const CARD_WORD_LOCATOR: SpeechLocator = { kind: 'card-word', cardId: 'card-1' };
const CARD_WORD_2_LOCATOR: SpeechLocator = { kind: 'card-word', cardId: 'card-2' };
const EXAMPLE_1_LOCATOR: SpeechLocator = {
  kind: 'lookup-example',
  lookupId: 'lookup-1',
  exampleId: 'example-1',
};
const EXAMPLE_2_LOCATOR: SpeechLocator = {
  kind: 'lookup-example',
  lookupId: 'lookup-1',
  exampleId: 'example-2',
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

class FakeSpeech extends EventTarget implements SpeechElement {
  src = '';
  plays: string[] = [];
  unlockPlays = 0;
  pauses = 0;
  playing = false;
  rejectUnlockPlay: Error | null = null;
  rejectNextPlay: Error | null = null;
  nextPlayPromise: Promise<void> | null = null;

  play(): Promise<void> {
    if (!this.src) {
      this.unlockPlays += 1;
      if (this.rejectUnlockPlay) {
        const error = this.rejectUnlockPlay;
        this.rejectUnlockPlay = null;
        return Promise.reject(error);
      }
      return Promise.resolve();
    }
    this.plays.push(this.src);
    if (this.rejectNextPlay) {
      const error = this.rejectNextPlay;
      this.rejectNextPlay = null;
      this.playing = false;
      return Promise.reject(error);
    }
    this.playing = true;
    if (this.nextPlayPromise) {
      const pending = this.nextPlayPromise;
      this.nextPlayPromise = null;
      return pending;
    }
    return Promise.resolve();
  }

  pause(): void {
    this.playing = false;
    this.pauses += 1;
  }
}

let latestSpeech: Speech | null = null;

function Harness({ onBeforePlay, onEnded }: UseSpeechOptions) {
  const speech = useSpeech(onBeforePlay || onEnded ? { onBeforePlay, onEnded } : undefined);
  useEffect(() => {
    latestSpeech = speech;
  }, [speech]);
  return (
    <div>
      <button type="button" onClick={() => speech.play('word', WORD_LOCATOR)}>
        Play word
      </button>
      <button type="button" onClick={() => speech.play('example-1', EXAMPLE_1_LOCATOR)}>
        Play example 1
      </button>
      <button type="button" onClick={() => speech.play('example-2', EXAMPLE_2_LOCATOR)}>
        Play example 2
      </button>
      <button type="button" onClick={() => speech.stop()}>
        Stop
      </button>
      <div data-testid="pending">{speech.pending ?? 'none'}</div>
      <SpeechFailureRow speech={speech} />
      {speech.failure ? (
        <span data-testid="failure-code">{speech.failure.code ?? 'playback'}</span>
      ) : null}
    </div>
  );
}

const fetchMock = vi.spyOn(window, 'fetch');

let speech: FakeSpeech;
let nowMs: number;
let nowSpy: ReturnType<typeof vi.spyOn>;
let sentLocators: SpeechLocator[];
let queryClient: QueryClient;

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

function renderHarness(client = queryClient, options: UseSpeechOptions = {}) {
  return render(
    <QueryClientProvider client={client}>
      <Harness {...options} />
    </QueryClientProvider>,
  );
}

function abortablePendingResponse(signal?: AbortSignal | null): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const abort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
    if (signal?.aborted) {
      abort();
    } else {
      signal?.addEventListener('abort', abort, { once: true });
    }
  });
}

function mockPlayback(
  respond: (
    locator: SpeechLocator,
    callNumber: number,
    signal?: AbortSignal | null,
  ) => Response | Promise<Response>,
) {
  let count = 0;
  fetchMock.mockImplementation(async (_input, init) => {
    count += 1;
    const locator = JSON.parse(String(init?.body ?? '{}')) as SpeechLocator;
    sentLocators.push(locator);
    return respond(locator, count, init?.signal);
  });
}

function mockWordPlayback(ttlMs = 10 * 60 * 1000) {
  mockPlayback((_locator, n) =>
    json(200, {
      data: {
        url: `https://audio.test/word-${n}.mp3`,
        expiresAt: new Date(nowMs + ttlMs).toISOString(),
      },
    }),
  );
}

function mockPendingThenWordPlayback(url: string) {
  const signals: Array<AbortSignal | null | undefined> = [];
  mockPlayback((_locator, n, signal) => {
    signals.push(signal);
    if (n === 1) {
      return abortablePendingResponse(signal);
    }
    return json(200, {
      data: {
        url,
        expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
      },
    });
  });
  return signals;
}

beforeEach(() => {
  nowMs = Date.parse('2026-12-04T12:00:00.000Z');
  nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
  sentLocators = [];
  latestSpeech = null;
  fetchMock.mockReset();
  speech = new FakeSpeech();
  setSpeechElementFactory(() => speech);
  queryClient = createQueryClient();
});

afterEach(() => {
  cleanup();
  pauseAllAudio();
  latestSpeech = null;
  queryClient.clear();
  nowSpy.mockRestore();
});

describe('speech presigned URL cache', () => {
  it('reuses a cached URL on repeated plays within 5 minutes without refetching', async () => {
    mockWordPlayback();
    renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('none'));

    nowMs += SPEECH_URL_CACHE_MS - 1_000;
    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() =>
      expect(speech.plays).toEqual([
        'https://audio.test/word-1.mp3',
        'https://audio.test/word-1.mp3',
      ]),
    );
    expect(sentLocators).toEqual([WORD_LOCATOR]);
  });

  it('caches different locators independently', async () => {
    mockPlayback((locator, n) => {
      const suffix =
        locator.kind === 'lookup-word'
          ? 'word'
          : locator.kind === 'lookup-example'
            ? locator.exampleId
            : locator.kind;
      return json(200, {
        data: {
          url: `https://audio.test/${suffix}-${n}.mp3`,
          expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
        },
      });
    });
    renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));

    await userEvent.click(screen.getByRole('button', { name: 'Play example 1' }));
    await waitFor(() =>
      expect(speech.plays).toEqual([
        'https://audio.test/word-1.mp3',
        'https://audio.test/example-1-2.mp3',
      ]),
    );

    await userEvent.click(screen.getByRole('button', { name: 'Play example 2' }));
    await waitFor(() =>
      expect(speech.plays).toEqual([
        'https://audio.test/word-1.mp3',
        'https://audio.test/example-1-2.mp3',
        'https://audio.test/example-2-3.mp3',
      ]),
    );

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await userEvent.click(screen.getByRole('button', { name: 'Play example 1' }));
    await waitFor(() => expect(speech.plays).toHaveLength(5));
    expect(speech.plays.slice(3)).toEqual([
      'https://audio.test/word-1.mp3',
      'https://audio.test/example-1-2.mp3',
    ]);
    expect(sentLocators).toEqual([WORD_LOCATOR, EXAMPLE_1_LOCATOR, EXAMPLE_2_LOCATOR]);
  });

  it('refetches once the 5-minute client window elapses', async () => {
    mockWordPlayback();
    renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));

    nowMs += SPEECH_URL_CACHE_MS;
    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() =>
      expect(speech.plays).toEqual([
        'https://audio.test/word-1.mp3',
        'https://audio.test/word-2.mp3',
      ]),
    );
    expect(sentLocators).toHaveLength(2);
  });

  it('refetches when expiresAt enters the safety margin even before 5 minutes', async () => {
    mockWordPlayback(2 * 60 * 1000);
    renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));

    nowMs += 30 * 1000;
    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toHaveLength(2));
    expect(sentLocators).toHaveLength(1);

    nowMs += 30 * 1000;
    expect(nowMs).toBeGreaterThanOrEqual(
      Date.parse('2026-12-04T12:02:00.000Z') - SPEECH_URL_EXPIRY_MARGIN_MS,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() =>
      expect(speech.plays).toEqual([
        'https://audio.test/word-1.mp3',
        'https://audio.test/word-1.mp3',
        'https://audio.test/word-2.mp3',
      ]),
    );
    expect(sentLocators).toHaveLength(2);
  });

  it('caches for 5 minutes when expiresAt is omitted from the playback response', async () => {
    mockPlayback((_locator, n) => json(200, { data: { url: `https://audio.test/word-${n}.mp3` } }));
    renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toHaveLength(2));
    expect(sentLocators).toHaveLength(1);
  });

  it('evicts the cached URL when play() rejects and refetches on Retry without touching other locators', async () => {
    mockPlayback((locator, n) =>
      json(200, {
        data: {
          url: `https://audio.test/${locator.kind}-${n}.mp3`,
          expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
        },
      }),
    );
    renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/lookup-word-1.mp3']));
    await userEvent.click(screen.getByRole('button', { name: 'Play example 1' }));
    await waitFor(() => expect(speech.plays).toHaveLength(2));

    speech.rejectNextPlay = new Error('Media load failed');
    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));

    await waitFor(() => expect(screen.getByRole('alert')).toBeVisible());
    expect(screen.getByTestId('failure-code')).toHaveTextContent('playback');
    expect(queryClient.getQueryData(speechQueryKey(WORD_LOCATOR))).toBeUndefined();
    expect(queryClient.getQueryData(speechQueryKey(EXAMPLE_1_LOCATOR))).toBeDefined();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(speech.plays.at(-1)).toBe('https://audio.test/lookup-word-3.mp3'));
    expect(sentLocators).toEqual([WORD_LOCATOR, EXAMPLE_1_LOCATOR, WORD_LOCATOR]);
  });

  it('evicts the cached URL when the audio element fires an error event and refetches on Retry', async () => {
    mockWordPlayback();
    renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toHaveLength(2));
    expect(sentLocators).toHaveLength(1);

    act(() => {
      speech.dispatchEvent(new Event('error'));
    });

    await waitFor(() => expect(screen.getByRole('alert')).toBeVisible());
    expect(queryClient.getQueryData(speechQueryKey(WORD_LOCATOR))).toBeUndefined();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(speech.plays.at(-1)).toBe('https://audio.test/word-2.mp3'));
    expect(sentLocators).toHaveLength(2);
  });

  it('evicts and refetches after a failed playback endpoint response', async () => {
    mockPlayback((_locator, n) =>
      n === 1
        ? json(503, {
            error: {
              code: 'UNAVAILABLE',
              message: 'Unavailable.',
              retryable: true,
              requestId: 'req_1',
            },
          })
        : json(200, {
            data: {
              url: 'https://audio.test/word-recovered.mp3',
              expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
            },
          }),
    );
    renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() =>
      expect(screen.getByTestId('failure-code')).toHaveTextContent('UNAVAILABLE'),
    );
    expect(queryClient.getQueryState(speechQueryKey(WORD_LOCATOR))).toBeUndefined();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-recovered.mp3']));
    expect(sentLocators).toHaveLength(2);
  });

  it('stops playback and clears cached URLs on runSignOutCleanups even before queryClient.clear', async () => {
    mockWordPlayback();
    queryClient.setQueryData(['other-query'], 'kept');
    renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));
    const pausesBefore = speech.pauses;

    act(() => {
      runSignOutCleanups();
    });

    expect(speech.pauses).toBeGreaterThan(pausesBefore);
    expect(queryClient.getQueryData(speechQueryKey(WORD_LOCATOR))).toBeUndefined();
    expect(queryClient.getQueryData(['other-query'])).toBe('kept');

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() =>
      expect(speech.plays).toEqual([
        'https://audio.test/word-1.mp3',
        'https://audio.test/word-2.mp3',
      ]),
    );
    expect(sentLocators).toHaveLength(2);
  });

  it('refetches after queryClient.clear and clears tracked cache once on sign-out after unmount', async () => {
    mockWordPlayback();
    const rendered = renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));

    act(() => {
      queryClient.clear();
    });

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() =>
      expect(speech.plays).toEqual([
        'https://audio.test/word-1.mp3',
        'https://audio.test/word-2.mp3',
      ]),
    );
    expect(sentLocators).toHaveLength(2);

    rendered.unmount();
    const removeSpy = vi.spyOn(queryClient, 'removeQueries');
    act(() => {
      runSignOutCleanups();
    });
    expect(queryClient.getQueryData(speechQueryKey(WORD_LOCATOR))).toBeUndefined();
    expect(removeSpy).toHaveBeenCalledTimes(1);

    removeSpy.mockClear();
    act(() => {
      runSignOutCleanups();
    });
    expect(removeSpy).not.toHaveBeenCalled();
  });

  it('keeps a valid cached URL when playback is stopped after a cache hit', async () => {
    mockWordPlayback();
    renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));
    expect(speech.playing).toBe(true);

    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(speech.playing).toBe(false);
    expect(queryClient.getQueryData(speechQueryKey(WORD_LOCATOR))).toBeDefined();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() =>
      expect(speech.plays).toEqual([
        'https://audio.test/word-1.mp3',
        'https://audio.test/word-1.mp3',
      ]),
    );
    expect(sentLocators).toHaveLength(1);
  });

  it('keeps a valid cached URL when stopped while a cached play() is still pending', async () => {
    mockWordPlayback();
    renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));

    let resolvePlay!: () => void;
    speech.nextPlayPromise = new Promise<void>((resolve) => {
      resolvePlay = resolve;
    });

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toHaveLength(2));

    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    resolvePlay();

    expect(speech.playing).toBe(false);
    expect(queryClient.getQueryData(speechQueryKey(WORD_LOCATOR))).toBeDefined();
    expect(sentLocators).toHaveLength(1);
  });
});

describe('speech cancellation and audio focus', () => {
  it('starts a fresh request when stop() and play() run in the same turn for an uncached locator', async () => {
    const signals = mockPendingThenWordPlayback('https://audio.test/word-replay.mp3');
    renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(sentLocators).toHaveLength(1));

    act(() => {
      latestSpeech?.stop();
      latestSpeech?.play('word', WORD_LOCATOR);
    });

    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-replay.mp3']));
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('none'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(sentLocators).toEqual([WORD_LOCATOR, WORD_LOCATOR]);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
  });

  it('starts a fresh request when re-tapping an uncached locator while its first fetch is still in flight', async () => {
    const signals = mockPendingThenWordPlayback('https://audio.test/word-second.mp3');
    renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(sentLocators).toHaveLength(1));

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));

    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-second.mp3']));
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('none'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(sentLocators).toEqual([WORD_LOCATOR, WORD_LOCATOR]);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
  });

  it('starts a fresh request when another audio holder interrupts an in-flight fetch and speech replays in the same turn', async () => {
    mockPendingThenWordPlayback('https://audio.test/word-after-focus.mp3');
    renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(sentLocators).toHaveLength(1));

    const articleHolder = { pause: vi.fn() };
    act(() => {
      takeAudioFocus(articleHolder);
      latestSpeech?.play('word', WORD_LOCATOR);
    });

    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-after-focus.mp3']));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(articleHolder.pause).toHaveBeenCalledOnce();
    expect(sentLocators).toEqual([WORD_LOCATOR, WORD_LOCATOR]);
  });

  it('pauses the currently playing audio when switching to an uncached locator that fails so subsequent article playback does not overlap', async () => {
    mockPlayback((locator) => {
      if (locator.kind === 'lookup-word') {
        return json(200, {
          data: {
            url: 'https://audio.test/word-1.mp3',
            expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
          },
        });
      }
      return json(503, {
        error: {
          code: 'UNAVAILABLE',
          message: 'Unavailable.',
          retryable: true,
          requestId: 'req_switch_fail',
        },
      });
    });
    renderHarness();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));
    expect(speech.playing).toBe(true);

    await userEvent.click(screen.getByRole('button', { name: 'Play example 1' }));
    await waitFor(() =>
      expect(screen.getByTestId('failure-code')).toHaveTextContent('UNAVAILABLE'),
    );

    expect(speech.playing).toBe(false);

    const articleHolder = { pause: vi.fn() };
    act(() => {
      takeAudioFocus(articleHolder);
    });
    expect(speech.playing).toBe(false);
    expect(articleHolder.pause).not.toHaveBeenCalled();
  });
});

function errorResponse(status: number, code: string, retryable = false) {
  return json(status, {
    error: {
      code,
      message: `${code}.`,
      retryable,
      requestId: `req_${code.toLowerCase()}`,
    },
  });
}

function createAccessClient(renewSessionResult = true) {
  const renewSession = vi.fn(async () => renewSessionResult);
  const openSignIn = vi.fn();
  const accessChanged = vi.fn();
  const client = createAccessHandledClient(
    { renewSession, openSignIn, accessChanged },
    { queries: { retry: false }, mutations: { retry: false } },
  );
  queryClient = client;
  return { client, renewSession, openSignIn, accessChanged };
}

describe('speech access error handling', () => {
  it('keeps the query in cache on 401 so session renewal retries and caches the renewed URL without showing an alert', async () => {
    const { client, renewSession, openSignIn, accessChanged } = createAccessClient(true);
    mockPlayback((_locator, n) =>
      n === 1
        ? errorResponse(401, 'UNAUTHENTICATED')
        : json(200, {
            data: {
              url: 'https://audio.test/word-renewed.mp3',
              expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
            },
          }),
    );
    renderHarness(client);

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(sentLocators).toHaveLength(2));
    await waitFor(() => expect(client.getQueryData(speechQueryKey(WORD_LOCATOR))).toBeDefined());
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('none'));

    expect(renewSession).toHaveBeenCalledTimes(1);
    expect(openSignIn).not.toHaveBeenCalled();
    expect(accessChanged).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText("Audio isn't available right now.")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-renewed.mp3']));
    expect(sentLocators).toHaveLength(2);
  });

  it('opens sign-in when the automatic retry after session renewal is refused with 401 again within a minute', async () => {
    const { client, openSignIn, accessChanged } = createAccessClient(true);
    mockPlayback(() => errorResponse(401, 'UNAUTHENTICATED'));
    renderHarness(client);

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(openSignIn).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('none'));

    expect(sentLocators).toHaveLength(2);
    expect(accessChanged).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText("Audio isn't available right now.")).not.toBeInTheDocument();
  });

  it('does not bypass the 1-minute renewal throttle when Play is tapped again within a minute and refused with 401', async () => {
    const { client, openSignIn, accessChanged } = createAccessClient(true);
    mockPlayback((_locator, n) =>
      n === 2
        ? json(200, {
            data: {
              url: 'https://audio.test/word-short-lived.mp3',
              expiresAt: new Date(nowMs + SPEECH_URL_EXPIRY_MARGIN_MS + 10_000).toISOString(),
            },
          })
        : errorResponse(401, 'UNAUTHENTICATED'),
    );
    renderHarness(client);

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(sentLocators).toHaveLength(2));
    await waitFor(() => expect(client.getQueryData(speechQueryKey(WORD_LOCATOR))).toBeDefined());
    expect(openSignIn).not.toHaveBeenCalled();

    nowMs += 30_000;
    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(openSignIn).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('none'));

    expect(sentLocators).toHaveLength(3);
    expect(accessChanged).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText("Audio isn't available right now.")).not.toBeInTheDocument();
  });

  it('opens sign-in and shows no alert on 401 when session renewal fails', async () => {
    const { client, renewSession, openSignIn, accessChanged } = createAccessClient(false);
    mockPlayback(() => errorResponse(401, 'UNAUTHENTICATED'));
    renderHarness(client);

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(openSignIn).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('none'));

    expect(renewSession).toHaveBeenCalledTimes(1);
    expect(sentLocators).toHaveLength(1);
    expect(accessChanged).not.toHaveBeenCalled();
    expect(
      client.getQueryCache().find({ queryKey: speechQueryKey(WORD_LOCATOR), exact: true }),
    ).toBeDefined();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText("Audio isn't available right now.")).not.toBeInTheDocument();
  });

  it.each(['NOT_A_MEMBER', 'TERMS_REQUIRED'] as const)(
    'delegates 403 %s to accessChanged without evicting the query or showing an alert',
    async (code) => {
      const { client, renewSession, openSignIn, accessChanged } = createAccessClient(true);
      mockPlayback(() => errorResponse(403, code));
      renderHarness(client);

      await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
      await waitFor(() => expect(accessChanged).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('none'));

      const cachedQuery = client
        .getQueryCache()
        .find({ queryKey: speechQueryKey(WORD_LOCATOR), exact: true });
      expect(cachedQuery).toBeDefined();
      expect(accessChanged).toHaveBeenCalledWith(cachedQuery);
      expect(renewSession).not.toHaveBeenCalled();
      expect(openSignIn).not.toHaveBeenCalled();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.queryByText("Audio isn't available right now.")).not.toBeInTheDocument();
    },
  );

  it('evicts the locator and renders a retryable alert on 500 INTERNAL', async () => {
    const { client, renewSession, openSignIn, accessChanged } = createAccessClient(true);
    mockPlayback((_locator, n) =>
      n === 1
        ? errorResponse(500, 'INTERNAL', true)
        : json(200, {
            data: {
              url: 'https://audio.test/word-after-internal.mp3',
              expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
            },
          }),
    );
    renderHarness(client);

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeVisible());

    expect(screen.getByText("Audio isn't available right now.")).toBeVisible();
    expect(screen.getByTestId('failure-code')).toHaveTextContent('INTERNAL');
    expect(client.getQueryState(speechQueryKey(WORD_LOCATOR))).toBeUndefined();
    expect(renewSession).not.toHaveBeenCalled();
    expect(openSignIn).not.toHaveBeenCalled();
    expect(accessChanged).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(speech.plays).toEqual(['https://audio.test/word-after-internal.mp3']),
    );
    expect(sentLocators).toHaveLength(2);
  });

  it('evicts the locator and renders a retryable alert on network failure (NO_RESPONSE)', async () => {
    const { client, renewSession, openSignIn, accessChanged } = createAccessClient(true);
    mockPlayback((_locator, n) => {
      if (n === 1) {
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return json(200, {
        data: {
          url: 'https://audio.test/word-after-offline.mp3',
          expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
        },
      });
    });
    renderHarness(client);

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeVisible());

    expect(screen.getByText("Audio isn't available right now.")).toBeVisible();
    expect(screen.getByTestId('failure-code')).toHaveTextContent('NO_RESPONSE');
    expect(client.getQueryState(speechQueryKey(WORD_LOCATOR))).toBeUndefined();
    expect(renewSession).not.toHaveBeenCalled();
    expect(openSignIn).not.toHaveBeenCalled();
    expect(accessChanged).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(speech.plays).toEqual(['https://audio.test/word-after-offline.mp3']),
    );
    expect(sentLocators).toHaveLength(2);
  });
});

describe('speech audioSession and onEnded lifecycle', () => {
  it('calls onBeforePlay before unlock() and playback on both play() and retry(), using the latest callback', async () => {
    const fakeSession = installFakeAudioSession('auto');
    try {
      mockPlayback((_locator, n) =>
        n === 1
          ? errorResponse(503, 'UNAVAILABLE', true)
          : json(200, {
              data: {
                url: 'https://audio.test/word-retried.mp3',
                expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
              },
            }),
      );
      const observed: Array<{
        phase: string;
        sessionType: string;
        unlockedYet: boolean;
        requestsSent: number;
        plays: number;
      }> = [];
      const firstBeforePlay = vi.fn(() => {
        observed.push({
          phase: 'first',
          sessionType: fakeSession.session.type,
          unlockedYet: speech.pauses > 0,
          requestsSent: sentLocators.length,
          plays: speech.plays.length,
        });
      });
      const latestBeforePlay = vi.fn(() => {
        observed.push({
          phase: 'latest',
          sessionType: fakeSession.session.type,
          unlockedYet: speech.pauses > 0,
          requestsSent: sentLocators.length,
          plays: speech.plays.length,
        });
      });
      const rendered = renderHarness(queryClient, { onBeforePlay: firstBeforePlay });

      await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
      await waitFor(() => expect(screen.getByRole('alert')).toBeVisible());
      expect(firstBeforePlay).toHaveBeenCalledOnce();
      expect(fakeSession.session.type).toBe('playback');
      expect(speech.pauses).toBeGreaterThan(0);

      rendered.rerender(
        <QueryClientProvider client={queryClient}>
          <Harness onBeforePlay={latestBeforePlay} />
        </QueryClientProvider>,
      );

      fakeSession.session.type = 'auto';
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-retried.mp3']));
      expect(firstBeforePlay).toHaveBeenCalledOnce();
      expect(latestBeforePlay).toHaveBeenCalledOnce();
      expect(fakeSession.session.type).toBe('playback');
      expect(observed).toEqual([
        { phase: 'first', sessionType: 'auto', unlockedYet: false, requestsSent: 0, plays: 0 },
        { phase: 'latest', sessionType: 'auto', unlockedYet: true, requestsSent: 1, plays: 0 },
      ]);
    } finally {
      fakeSession.restore();
    }
  });

  it('sets navigator.audioSession.type to playback on tap and right before target.play()', async () => {
    const fakeSession = installFakeAudioSession('play-and-record');
    let resolveFetch!: (response: Response) => void;
    try {
      mockPlayback(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      );
      renderHarness();

      await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
      await waitFor(() => expect(sentLocators).toHaveLength(1));
      expect(fakeSession.session.type).toBe('playback');

      // Simulate another source switching the session while the playback URL fetch is in flight.
      fakeSession.session.type = 'auto';
      resolveFetch(
        json(200, {
          data: {
            url: 'https://audio.test/word-session.mp3',
            expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
          },
        }),
      );

      await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-session.mp3']));
      expect(fakeSession.session.type).toBe('playback');
    } finally {
      fakeSession.restore();
    }
  });

  it('calls onEnded only when playback finishes naturally and uses the latest callback', async () => {
    mockWordPlayback();
    const firstEnded = vi.fn();
    const latestEnded = vi.fn();
    const rendered = renderHarness(queryClient, { onEnded: firstEnded });

    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));

    rendered.rerender(
      <QueryClientProvider client={queryClient}>
        <Harness onEnded={latestEnded} />
      </QueryClientProvider>,
    );

    act(() => {
      speech.dispatchEvent(new Event('ended'));
    });

    expect(firstEnded).not.toHaveBeenCalled();
    expect(latestEnded).toHaveBeenCalledOnce();
  });

  it('does not call onEnded when stopped, interrupted by audio focus, failed, or unmounted', async () => {
    mockWordPlayback();
    const onEnded = vi.fn();
    const rendered = renderHarness(queryClient, { onEnded });

    // Stopped explicitly via speech.stop().
    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toHaveLength(1));
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    act(() => {
      speech.dispatchEvent(new Event('ended'));
    });
    expect(onEnded).not.toHaveBeenCalled();

    // Interrupted by another audio holder taking focus.
    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toHaveLength(2));
    act(() => {
      takeAudioFocus({ pause: vi.fn() });
      speech.dispatchEvent(new Event('ended'));
    });
    expect(onEnded).not.toHaveBeenCalled();

    // Media error while playing.
    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toHaveLength(3));
    act(() => {
      speech.dispatchEvent(new Event('error'));
      speech.dispatchEvent(new Event('ended'));
    });
    expect(onEnded).not.toHaveBeenCalled();

    // play() rejection.
    speech.rejectNextPlay = new Error('Playback rejected');
    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeVisible());
    act(() => {
      speech.dispatchEvent(new Event('ended'));
    });
    expect(onEnded).not.toHaveBeenCalled();

    // Unmounted while playing.
    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await waitFor(() => expect(speech.plays).toHaveLength(5));
    rendered.unmount();
    act(() => {
      speech.dispatchEvent(new Event('ended'));
    });
    expect(onEnded).not.toHaveBeenCalled();
  });

  it('aborts play before unlocking audio or fetching when onBeforePlay returns false', async () => {
    const fakeSession = installFakeAudioSession('auto');
    try {
      mockWordPlayback();
      const onBeforePlay = vi.fn(() => false);
      renderHarness(queryClient, { onBeforePlay });

      await userEvent.click(screen.getByRole('button', { name: 'Play word' }));

      expect(onBeforePlay).toHaveBeenCalledOnce();
      expect(sentLocators).toHaveLength(0);
      expect(speech.plays).toHaveLength(0);
      expect(speech.pauses).toBe(0);
      expect(fakeSession.session.type).toBe('auto');
      expect(screen.getByTestId('pending')).toHaveTextContent('none');
    } finally {
      fakeSession.restore();
    }
  });
});

describe('unlockSpeechAudio', () => {
  it('sets audioSession.type to playback and unlocks the singleton element once', async () => {
    const fakeSession = installFakeAudioSession('auto');
    const unhandled = vi.fn();
    window.addEventListener('unhandledrejection', unhandled);
    try {
      let created = 0;
      setSpeechElementFactory(() => {
        created += 1;
        return speech;
      });
      speech.rejectUnlockPlay = new DOMException('Empty media source', 'NotSupportedError');

      unlockSpeechAudio();
      await Promise.resolve();

      expect(created).toBe(1);
      expect(fakeSession.session.type).toBe('playback');
      expect(speech.unlockPlays).toBe(1);
      expect(speech.pauses).toBe(1);
      expect(speech.plays).toEqual([]);
      expect(unhandled).not.toHaveBeenCalled();

      // Subsequent calls still restore audioSession.type without re-creating or re-unlocking.
      fakeSession.session.type = 'auto';
      unlockSpeechAudio();

      expect(created).toBe(1);
      expect(fakeSession.session.type).toBe('playback');
      expect(speech.unlockPlays).toBe(1);
      expect(speech.pauses).toBe(1);
    } finally {
      window.removeEventListener('unhandledrejection', unhandled);
      fakeSession.restore();
    }
  });

  it('does not pause active playback when called again after the first unlock', async () => {
    mockWordPlayback();
    unlockSpeechAudio();
    const pausesAfterUnlock = speech.pauses;

    playSpeechSilently(queryClient, CARD_WORD_LOCATOR);
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));
    const pausesWhilePlaying = speech.pauses;
    expect(speech.playing).toBe(true);

    unlockSpeechAudio();

    expect(speech.playing).toBe(true);
    expect(speech.unlockPlays).toBe(1);
    expect(speech.pauses).toBe(pausesWhilePlaying);
    expect(pausesAfterUnlock).toBe(1);
  });
});

describe('playSpeechSilently', () => {
  it('fetches card-word audio, plays once, takes and releases audio focus, and reuses the 5-minute cache', async () => {
    const fakeSession = installFakeAudioSession('auto');
    try {
      mockWordPlayback();
      const otherHolder = { pause: vi.fn() };
      takeAudioFocus(otherHolder);

      const firstOutcome = playSpeechSilently(queryClient, CARD_WORD_LOCATOR);

      await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));
      expect(sentLocators).toEqual([CARD_WORD_LOCATOR]);
      expect(otherHolder.pause).toHaveBeenCalledOnce();
      expect(fakeSession.session.type).toBe('playback');
      expect(speech.playing).toBe(true);

      speech.dispatchEvent(new Event('ended'));
      await expect(firstOutcome).resolves.toBe('ended');
      const pausesBeforePauseAll = speech.pauses;
      pauseAllAudio();
      expect(speech.pauses).toBe(pausesBeforePauseAll);

      nowMs += SPEECH_URL_CACHE_MS - 1_000;
      const secondOutcome = playSpeechSilently(queryClient, CARD_WORD_LOCATOR);

      await waitFor(() =>
        expect(speech.plays).toEqual([
          'https://audio.test/word-1.mp3',
          'https://audio.test/word-1.mp3',
        ]),
      );
      speech.dispatchEvent(new Event('ended'));
      await expect(secondOutcome).resolves.toBe('ended');
      expect(sentLocators).toEqual([CARD_WORD_LOCATOR]);
    } finally {
      fakeSession.restore();
    }
  });

  it('does not update useSpeech pending/failure state or fire useSpeech onEnded', async () => {
    mockWordPlayback();
    const onEnded = vi.fn();
    renderHarness(queryClient, { onEnded });

    playSpeechSilently(queryClient, CARD_WORD_LOCATOR);

    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));
    expect(screen.getByTestId('pending')).toHaveTextContent('none');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    act(() => {
      speech.dispatchEvent(new Event('ended'));
    });

    expect(onEnded).not.toHaveBeenCalled();
    expect(screen.getByTestId('pending')).toHaveTextContent('none');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('cancels in-flight fetch and pauses playback when stopSpeech() is called, settling as cancelled', async () => {
    const signals = mockPendingThenWordPlayback('https://audio.test/card-after-stop.mp3');

    const fetchingOutcome = playSpeechSilently(queryClient, CARD_WORD_LOCATOR);
    await waitFor(() => expect(sentLocators).toHaveLength(1));

    stopSpeech();
    await expect(fetchingOutcome).resolves.toBe('cancelled');
    expect(signals[0]?.aborted).toBe(true);
    expect(queryClient.getQueryState(speechQueryKey(CARD_WORD_LOCATOR))).toBeUndefined();

    // Verify audio focus was released when stopped during fetch.
    const pausesAfterStop = speech.pauses;
    pauseAllAudio();
    expect(speech.pauses).toBe(pausesAfterStop);

    // Replay fetches cleanly and plays; calling stopSpeech() while playing pauses, settles as
    // cancelled immediately, and keeps cache.
    const playingOutcome = playSpeechSilently(queryClient, CARD_WORD_LOCATOR);
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/card-after-stop.mp3']));
    expect(speech.playing).toBe(true);

    stopSpeech();
    await expect(playingOutcome).resolves.toBe('cancelled');
    expect(speech.playing).toBe(false);
    expect(queryClient.getQueryData(speechQueryKey(CARD_WORD_LOCATOR))).toBeDefined();
  });

  it('settles as cancelled on pauseAllAudio(), setSpeechElementFactory(), and pending play() cancellation', async () => {
    mockWordPlayback();

    const pausedOutcome = playSpeechSilently(queryClient, CARD_WORD_LOCATOR);
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));
    pauseAllAudio();
    await expect(pausedOutcome).resolves.toBe('cancelled');

    const factoryOutcome = playSpeechSilently(queryClient, CARD_WORD_LOCATOR);
    await waitFor(() => expect(speech.plays).toHaveLength(2));
    const replacement = new FakeSpeech();
    setSpeechElementFactory(() => replacement);
    speech = replacement;
    await expect(factoryOutcome).resolves.toBe('cancelled');

    let resolvePlay!: () => void;
    speech.nextPlayPromise = new Promise<void>((resolve) => {
      resolvePlay = resolve;
    });
    const pendingPlayOutcome = playSpeechSilently(queryClient, CARD_WORD_LOCATOR);
    await waitFor(() => expect(speech.plays).toHaveLength(1));
    stopSpeech();
    await expect(pendingPlayOutcome).resolves.toBe('cancelled');
    resolvePlay();
  });

  it('is cancelled by another playSpeechSilently(), by useSpeech().play(), and by another AudioHolder', async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    mockPlayback((locator, _n, signal) => {
      signals.push(signal);
      if (locator.kind === 'card-word' && locator.cardId === 'card-1' && signals.length === 1) {
        return abortablePendingResponse(signal);
      }
      const id =
        locator.kind === 'card-word'
          ? locator.cardId
          : locator.kind === 'lookup-word'
            ? locator.lookupId
            : locator.kind;
      return json(200, {
        data: {
          url: `https://audio.test/${id}-${signals.length}.mp3`,
          expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
        },
      });
    });

    // Cancelled while in-flight by another playSpeechSilently().
    const firstSilent = playSpeechSilently(queryClient, CARD_WORD_LOCATOR);
    await waitFor(() => expect(signals).toHaveLength(1));

    const secondSilent = playSpeechSilently(queryClient, CARD_WORD_2_LOCATOR);
    await expect(firstSilent).resolves.toBe('cancelled');
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/card-2-2.mp3']));
    expect(signals[0]?.aborted).toBe(true);
    expect(speech.playing).toBe(true);

    // Cancelled while playing by useSpeech().play().
    renderHarness();
    await userEvent.click(screen.getByRole('button', { name: 'Play word' }));
    await expect(secondSilent).resolves.toBe('cancelled');
    await waitFor(() =>
      expect(speech.plays).toEqual([
        'https://audio.test/card-2-2.mp3',
        'https://audio.test/lookup-1-3.mp3',
      ]),
    );

    // Cancelled while in-flight by useSpeech().play().
    const silentSignals: Array<AbortSignal | null | undefined> = [];
    mockPlayback((locator, _n, signal) => {
      if (locator.kind === 'card-word') {
        silentSignals.push(signal);
        return abortablePendingResponse(signal);
      }
      return json(200, {
        data: {
          url: 'https://audio.test/example-1-interrupt.mp3',
          expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
        },
      });
    });
    const thirdSilent = playSpeechSilently(queryClient, CARD_WORD_LOCATOR);
    await waitFor(() => expect(silentSignals).toHaveLength(1));

    await userEvent.click(screen.getByRole('button', { name: 'Play example 1' }));
    await expect(thirdSilent).resolves.toBe('cancelled');
    await waitFor(() =>
      expect(speech.plays.at(-1)).toBe('https://audio.test/example-1-interrupt.mp3'),
    );
    expect(silentSignals[0]?.aborted).toBe(true);

    // Cancelled while playing by another AudioHolder taking focus.
    const fourthSilent = playSpeechSilently(queryClient, CARD_WORD_2_LOCATOR);
    await waitFor(() => expect(speech.plays).toHaveLength(4));
    expect(speech.playing).toBe(true);

    const otherHolder = { pause: vi.fn() };
    takeAudioFocus(otherHolder);
    await expect(fourthSilent).resolves.toBe('cancelled');
    expect(speech.playing).toBe(false);
    expect(otherHolder.pause).not.toHaveBeenCalled();

    // Cancelled while in-flight by another AudioHolder taking focus.
    const inFlightSignals = mockPendingThenWordPlayback('https://audio.test/unused.mp3');
    const fifthSilent = playSpeechSilently(queryClient, CARD_WORD_LOCATOR);
    await waitFor(() => expect(inFlightSignals).toHaveLength(1));

    takeAudioFocus({ pause: vi.fn() });
    await expect(fifthSilent).resolves.toBe('cancelled');
    expect(inFlightSignals[0]?.aborted).toBe(true);
  });

  it.each([
    { label: '503 UNAVAILABLE', respond: () => errorResponse(503, 'UNAVAILABLE', true) },
    { label: '404 NOT_FOUND', respond: () => errorResponse(404, 'NOT_FOUND', false) },
    { label: '500 INTERNAL', respond: () => errorResponse(500, 'INTERNAL', true) },
    { label: 'network failure', respond: () => Promise.reject(new TypeError('Failed to fetch')) },
  ])(
    'degrades silently on $label without unhandled rejection, evicts cache, and releases focus',
    async ({ respond }) => {
      const unhandled = vi.fn();
      window.addEventListener('unhandledrejection', unhandled);
      try {
        mockPlayback(() => respond());
        renderHarness();

        const otherHolder = { pause: vi.fn() };
        takeAudioFocus(otherHolder);

        const outcome: SilentSpeechOutcome = await playSpeechSilently(
          queryClient,
          CARD_WORD_LOCATOR,
        );

        expect(outcome).toBe('failed');
        expect(sentLocators).toHaveLength(1);
        expect(queryClient.getQueryState(speechQueryKey(CARD_WORD_LOCATOR))).toBeUndefined();

        // Allow microtasks to flush to confirm no unhandled rejection escapes.
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(unhandled).not.toHaveBeenCalled();
        expect(otherHolder.pause).toHaveBeenCalledOnce();
        expect(screen.getByTestId('pending')).toHaveTextContent('none');
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();

        const pausesAfterError = speech.pauses;
        pauseAllAudio();
        expect(speech.pauses).toBe(pausesAfterError);
      } finally {
        window.removeEventListener('unhandledrejection', unhandled);
      }
    },
  );

  it('degrades silently on audio.play() rejection and audio error event, evicting cache and releasing focus', async () => {
    const unhandled = vi.fn();
    window.addEventListener('unhandledrejection', unhandled);
    try {
      mockWordPlayback();
      renderHarness();

      // play() rejection on initial play.
      speech.rejectNextPlay = new DOMException('Playback blocked', 'NotAllowedError');
      const rejectedOutcome = await playSpeechSilently(queryClient, CARD_WORD_LOCATOR);

      expect(rejectedOutcome).toBe('failed');
      expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']);
      expect(queryClient.getQueryData(speechQueryKey(CARD_WORD_LOCATOR))).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).not.toHaveBeenCalled();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      const pausesAfterReject = speech.pauses;
      pauseAllAudio();
      expect(speech.pauses).toBe(pausesAfterReject);

      // Audio element error event during playback.
      const elementErrorOutcome = playSpeechSilently(queryClient, CARD_WORD_LOCATOR);
      await waitFor(() =>
        expect(speech.plays).toEqual([
          'https://audio.test/word-1.mp3',
          'https://audio.test/word-2.mp3',
        ]),
      );
      expect(queryClient.getQueryData(speechQueryKey(CARD_WORD_LOCATOR))).toBeDefined();

      act(() => {
        speech.dispatchEvent(new Event('error'));
      });

      await expect(elementErrorOutcome).resolves.toBe('failed');

      expect(queryClient.getQueryData(speechQueryKey(CARD_WORD_LOCATOR))).toBeUndefined();
      expect(unhandled).not.toHaveBeenCalled();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      const pausesAfterElementError = speech.pauses;
      pauseAllAudio();
      expect(speech.pauses).toBe(pausesAfterElementError);
    } finally {
      window.removeEventListener('unhandledrejection', unhandled);
    }
  });

  it('keeps the query entry on 401 UNAUTHENTICATED so createAccessHandledClient handles session renewal and sign-in', async () => {
    const unhandled = vi.fn();
    window.addEventListener('unhandledrejection', unhandled);
    try {
      const { client, renewSession, openSignIn, accessChanged } = createAccessClient(true);
      mockPlayback((_locator, n) =>
        n === 1
          ? errorResponse(401, 'UNAUTHENTICATED')
          : json(200, {
              data: {
                url: 'https://audio.test/card-renewed.mp3',
                expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
              },
            }),
      );

      await expect(playSpeechSilently(client, CARD_WORD_LOCATOR)).resolves.toBe('access-error');

      await waitFor(() => expect(sentLocators).toHaveLength(2));
      await waitFor(() =>
        expect(client.getQueryData(speechQueryKey(CARD_WORD_LOCATOR))).toBeDefined(),
      );
      expect(renewSession).toHaveBeenCalledTimes(1);
      expect(openSignIn).not.toHaveBeenCalled();
      expect(accessChanged).not.toHaveBeenCalled();
      expect(unhandled).not.toHaveBeenCalled();

      // When renewal fails, query stays in cache and openSignIn is triggered.
      const failing = createAccessClient(false);
      mockPlayback(() => errorResponse(401, 'UNAUTHENTICATED'));

      await expect(playSpeechSilently(failing.client, CARD_WORD_2_LOCATOR)).resolves.toBe(
        'access-error',
      );

      await waitFor(() => expect(failing.openSignIn).toHaveBeenCalledTimes(1));
      expect(
        failing.client
          .getQueryCache()
          .find({ queryKey: speechQueryKey(CARD_WORD_2_LOCATOR), exact: true }),
      ).toBeDefined();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('unhandledrejection', unhandled);
    }
  });

  it.each(['NOT_A_MEMBER', 'TERMS_REQUIRED'] as const)(
    'keeps the query entry on 403 %s so createAccessHandledClient delegates to accessChanged',
    async (code) => {
      const unhandled = vi.fn();
      window.addEventListener('unhandledrejection', unhandled);
      try {
        const { client, renewSession, openSignIn, accessChanged } = createAccessClient(true);
        mockPlayback(() => errorResponse(403, code));

        await expect(playSpeechSilently(client, CARD_WORD_LOCATOR)).resolves.toBe('access-error');

        await waitFor(() => expect(accessChanged).toHaveBeenCalledTimes(1));
        const cachedQuery = client
          .getQueryCache()
          .find({ queryKey: speechQueryKey(CARD_WORD_LOCATOR), exact: true });
        expect(cachedQuery).toBeDefined();
        expect(accessChanged).toHaveBeenCalledWith(cachedQuery);
        expect(renewSession).not.toHaveBeenCalled();
        expect(openSignIn).not.toHaveBeenCalled();
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener('unhandledrejection', unhandled);
      }
    },
  );

  it('stops active and in-flight silent playback and clears cached URLs on runSignOutCleanups even with no useSpeech mounted', async () => {
    // Active silent playback with no React component mounted.
    mockWordPlayback();
    queryClient.setQueryData(['other-query'], 'kept');
    const activeOutcome = playSpeechSilently(queryClient, CARD_WORD_LOCATOR);
    await waitFor(() => expect(speech.plays).toEqual(['https://audio.test/word-1.mp3']));
    expect(speech.playing).toBe(true);
    expect(queryClient.getQueryData(speechQueryKey(CARD_WORD_LOCATOR))).toBeDefined();
    const pausesBefore = speech.pauses;

    runSignOutCleanups();

    await expect(activeOutcome).resolves.toBe('cancelled');
    expect(speech.playing).toBe(false);
    expect(speech.pauses).toBeGreaterThan(pausesBefore);
    expect(queryClient.getQueryData(speechQueryKey(CARD_WORD_LOCATOR))).toBeUndefined();
    expect(queryClient.getQueryData(['other-query'])).toBe('kept');

    // A subsequent play after sign-out refetches instead of reusing the cleared cache entry.
    const replayOutcome = playSpeechSilently(queryClient, CARD_WORD_LOCATOR);
    await waitFor(() =>
      expect(speech.plays).toEqual([
        'https://audio.test/word-1.mp3',
        'https://audio.test/word-2.mp3',
      ]),
    );
    expect(sentLocators).toEqual([CARD_WORD_LOCATOR, CARD_WORD_LOCATOR]);

    // In-flight silent playback with no React component mounted.
    const signals = mockPendingThenWordPlayback('https://audio.test/unused.mp3');
    const inFlightOutcome = playSpeechSilently(queryClient, CARD_WORD_2_LOCATOR);
    await expect(replayOutcome).resolves.toBe('cancelled');
    await waitFor(() => expect(signals).toHaveLength(1));

    runSignOutCleanups();

    await expect(inFlightOutcome).resolves.toBe('cancelled');

    expect(signals[0]?.aborted).toBe(true);
    expect(queryClient.getQueryState(speechQueryKey(CARD_WORD_2_LOCATOR))).toBeUndefined();
    expect(queryClient.getQueryData(speechQueryKey(CARD_WORD_LOCATOR))).toBeUndefined();
  });
});
