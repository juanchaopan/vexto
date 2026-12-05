// Imperative article reads (fetchArticleIds and fetchPlaybackAddress) through an access-handled
// query client: both stay fresh on every call (staleTime: 0) while remaining in the query cache
// long enough for an asynchronous session renewal and its one-minute refusal pause.
import type { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  createAccessHandledClient,
  type AccessHandling,
} from '../../../lib/api/access-handling.ts';
import { hasErrorCode } from '../../../lib/api/client.ts';
import { DEFAULT_ARTICLE_QUERY } from '../domain/article-query.ts';
import { fetchArticleIds, fetchPlaybackAddress } from './article-api.ts';

const fetchMock = vi.spyOn(globalThis, 'fetch');

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const unauthenticated = () =>
  json(401, {
    error: { code: 'UNAUTHENTICATED', message: 'Refused.', retryable: false, requestId: 'req_1' },
  });
const idsOk = (ids: string[]) => json(200, { data: { ids } });
const playbackOk = (url: string) =>
  json(200, { data: { url, expiresAt: '2026-01-01T00:10:00Z', durationMs: 60_000 } });

let answers: (() => Response)[];
let sent: string[];
let renewSession: Mock<AccessHandling['renewSession']>;
let openSignIn: Mock<AccessHandling['openSignIn']>;
let accessChanged: Mock<AccessHandling['accessChanged']>;
let queryClient: QueryClient;

beforeEach(() => {
  answers = [];
  sent = [];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) => {
    sent.push(`${init?.method ?? 'GET'} ${String(input)}`);
    return (answers.length > 1 ? answers.shift()! : answers[0])();
  });
  renewSession = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(true), 20);
      }),
  );
  openSignIn = vi.fn();
  accessChanged = vi.fn();
  queryClient = createAccessHandledClient(
    { renewSession, openSignIn, accessChanged },
    { queries: { retry: false } },
  );
});

afterEach(() => {
  queryClient.clear();
});

async function expectUnauthenticated(call: () => Promise<unknown>) {
  const error = await call().then(
    () => null,
    (failure: unknown) => failure,
  );
  expect(hasErrorCode(error, 'UNAUTHENTICATED')).toBe(true);
}

describe.each([
  {
    name: 'fetchArticleIds',
    call: () => fetchArticleIds(queryClient, DEFAULT_ARTICLE_QUERY),
    okFirst: () => idsOk(['a1', 'a2']),
    okSecond: () => idsOk(['a3']),
    firstValue: ['a1', 'a2'],
    secondValue: ['a3'],
  },
  {
    name: 'fetchPlaybackAddress',
    call: () => fetchPlaybackAddress(queryClient, 'article-1'),
    okFirst: () => playbackOk('https://cdn.example/1.mp3'),
    okSecond: () => playbackOk('https://cdn.example/2.mp3'),
    firstValue: {
      url: 'https://cdn.example/1.mp3',
      expiresAt: '2026-01-01T00:10:00Z',
      durationMs: 60_000,
    },
    secondValue: {
      url: 'https://cdn.example/2.mp3',
      expiresAt: '2026-01-01T00:10:00Z',
      durationMs: 60_000,
    },
  },
])('$name', ({ call, okFirst, okSecond, firstValue, secondValue }) => {
  it('retries once after an asynchronous session renewal without being garbage-collected', async () => {
    answers = [unauthenticated, okFirst];

    await expectUnauthenticated(call);

    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(renewSession).toHaveBeenCalledTimes(1);
    expect(openSignIn).not.toHaveBeenCalled();
  });

  it('opens the sign-in page when the post-renewal retry is also refused', async () => {
    answers = [unauthenticated];

    await expectUnauthenticated(call);

    await vi.waitFor(() => expect(openSignIn).toHaveBeenCalledTimes(1));
    expect(sent).toHaveLength(2);
  });

  it('opens the sign-in page when another call within a minute is refused', async () => {
    answers = [unauthenticated, okFirst, unauthenticated];

    await expectUnauthenticated(call);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(openSignIn).not.toHaveBeenCalled();

    await new Promise((resolve) => setTimeout(resolve, 20));
    await expectUnauthenticated(call);

    await vi.waitFor(() => expect(openSignIn).toHaveBeenCalledTimes(1));
    expect(sent).toHaveLength(3);
  });

  it('always reads fresh data on back-to-back calls', async () => {
    answers = [okFirst, okSecond];

    await expect(call()).resolves.toEqual(firstValue);
    await expect(call()).resolves.toEqual(secondValue);
    expect(sent).toHaveLength(2);
  });
});
