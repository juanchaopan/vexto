// Client-side presigned URL caching for word and example playback (.docs/design/rules.md,
// 朗读和存储上限): reuses URLs per locator within the 5-minute / expiresAt-margin window, evicts
// failed entries on request failure, play() rejection, or audio error events, and clears cached
// URLs and stops playback on sign-out.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { runSignOutCleanups } from './sign-out-cleanup.ts';
import {
  setSpeechElementFactory,
  SPEECH_URL_CACHE_MS,
  SPEECH_URL_EXPIRY_MARGIN_MS,
  speechQueryKey,
  useSpeech,
  type SpeechElement,
  type SpeechLocator,
} from './speech-audio.ts';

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
  rejectNextPlay: Error | null = null;

  play(): Promise<void> {
    if (!this.src) {
      return Promise.resolve();
    }
    this.plays.push(this.src);
    if (this.rejectNextPlay) {
      const error = this.rejectNextPlay;
      this.rejectNextPlay = null;
      return Promise.reject(error);
    }
    return Promise.resolve();
  }

  pause(): void {
    this.pauses += 1;
  }
}

function Harness() {
  const speech = useSpeech();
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
      {speech.failure ? (
        <div role="alert">
          <span data-testid="failure-code">{speech.failure.code ?? 'playback'}</span>
          {speech.failure.retryable ? (
            <button type="button" onClick={() => speech.retry()}>
              Retry
            </button>
          ) : null}
        </div>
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

function renderHarness(client = queryClient) {
  return render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
}

function mockPlayback(
  respond: (locator: SpeechLocator, callNumber: number) => Response | Promise<Response>,
) {
  let count = 0;
  fetchMock.mockImplementation(async (_input, init) => {
    count += 1;
    const locator = JSON.parse(String(init?.body ?? '{}')) as SpeechLocator;
    sentLocators.push(locator);
    return respond(locator, count);
  });
}

beforeEach(() => {
  nowMs = Date.parse('2026-12-04T12:00:00.000Z');
  nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
  sentLocators = [];
  fetchMock.mockReset();
  speech = new FakeSpeech();
  setSpeechElementFactory(() => speech);
  queryClient = createQueryClient();
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  nowSpy.mockRestore();
});

describe('speech presigned URL cache', () => {
  it('reuses a cached URL on repeated plays within 5 minutes without refetching', async () => {
    mockPlayback((_locator, n) =>
      json(200, {
        data: {
          url: `https://audio.test/word-${n}.mp3`,
          expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
          durationMs: 600,
        },
      }),
    );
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
    mockPlayback((_locator, n) =>
      json(200, {
        data: {
          url: `https://audio.test/word-${n}.mp3`,
          expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
        },
      }),
    );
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
    mockPlayback((_locator, n) =>
      json(200, {
        data: {
          url: `https://audio.test/word-${n}.mp3`,
          expiresAt: new Date(nowMs + 2 * 60 * 1000).toISOString(),
        },
      }),
    );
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
    mockPlayback((_locator, n) =>
      json(200, {
        data: {
          url: `https://audio.test/word-${n}.mp3`,
          expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
        },
      }),
    );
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
    mockPlayback((_locator, n) =>
      json(200, {
        data: {
          url: `https://audio.test/word-${n}.mp3`,
          expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
        },
      }),
    );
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
    mockPlayback((_locator, n) =>
      json(200, {
        data: {
          url: `https://audio.test/word-${n}.mp3`,
          expiresAt: new Date(nowMs + 10 * 60 * 1000).toISOString(),
        },
      }),
    );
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
});
