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
  setSpeechElementFactory,
  SPEECH_URL_CACHE_MS,
  SPEECH_URL_EXPIRY_MARGIN_MS,
  speechQueryKey,
  useSpeech,
  type Speech,
  type SpeechElement,
  type SpeechLocator,
  type UseSpeechOptions,
} from './speech-audio.ts';
import { SpeechFailureRow } from './speech-controls.tsx';
import { installFakeAudioSession } from './testing.ts';

const WORD_LOCATOR: SpeechLocator = { kind: 'lookup-word', lookupId: 'lookup-1' };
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
  pauses = 0;
  playing = false;
  rejectNextPlay: Error | null = null;
  nextPlayPromise: Promise<void> | null = null;

  play(): Promise<void> {
    if (!this.src) {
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

  it('refetches after queryClient.clear and cleans up sign-out registration on unmount', async () => {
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
