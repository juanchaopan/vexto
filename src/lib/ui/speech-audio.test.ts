import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSignOutCleanups } from './sign-out-cleanup.ts';
import {
  seedSpeechCache,
  SPEECH_URL_CACHE_MS,
  SPEECH_URL_EXPIRY_MARGIN_MS,
  speechCacheValidUntil,
  speechQueryKey,
} from './speech-audio.ts';

const NOW = Date.parse('2026-12-04T12:00:00.000Z');

describe('speechCacheValidUntil', () => {
  it('uses the 5-minute client ceiling when expiresAt is omitted', () => {
    expect(speechCacheValidUntil(NOW)).toBe(NOW + SPEECH_URL_CACHE_MS);
  });

  it('caps a 10-minute server expiry at the 5-minute client ceiling', () => {
    const expiresAt = new Date(NOW + 10 * 60 * 1000).toISOString();
    expect(speechCacheValidUntil(NOW, expiresAt)).toBe(NOW + SPEECH_URL_CACHE_MS);
  });

  it('bounds the cache lifetime by expiresAt minus the safety margin when shorter than 5 minutes', () => {
    const expiresAt = new Date(NOW + 3 * 60 * 1000).toISOString();
    expect(speechCacheValidUntil(NOW, expiresAt)).toBe(
      NOW + 3 * 60 * 1000 - SPEECH_URL_EXPIRY_MARGIN_MS,
    );
  });

  it('does not allow reuse when expiresAt is within the safety margin or already in the past', () => {
    const insideMargin = new Date(NOW + SPEECH_URL_EXPIRY_MARGIN_MS - 1_000).toISOString();
    const atMargin = new Date(NOW + SPEECH_URL_EXPIRY_MARGIN_MS).toISOString();
    const past = new Date(NOW - 10_000).toISOString();

    expect(speechCacheValidUntil(NOW, insideMargin)).toBeLessThan(NOW);
    expect(speechCacheValidUntil(NOW, atMargin)).toBe(NOW);
    expect(speechCacheValidUntil(NOW, past)).toBeLessThan(NOW);
  });

  it('returns nowMs when expiresAt is empty or cannot be parsed', () => {
    expect(speechCacheValidUntil(NOW, '')).toBe(NOW);
    expect(speechCacheValidUntil(NOW, 'not-a-timestamp')).toBe(NOW);
  });
});

describe('speechQueryKey', () => {
  it('namespaces each locator under playback speech', () => {
    const word = { kind: 'lookup-word' as const, lookupId: 'lookup-1' };
    const example = { kind: 'lookup-example' as const, lookupId: 'lookup-1', exampleId: 'ex-1' };

    expect(speechQueryKey(word)).toEqual(['playback', 'speech', word]);
    expect(speechQueryKey(example)).toEqual(['playback', 'speech', example]);
    expect(speechQueryKey(word)).not.toEqual(speechQueryKey(example));
  });
});

describe('seedSpeechCache', () => {
  let nowSpy: ReturnType<typeof vi.spyOn>;
  let queryClient: QueryClient;

  beforeEach(() => {
    nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    queryClient = new QueryClient();
  });

  afterEach(() => {
    runSignOutCleanups();
    queryClient.clear();
    nowSpy.mockRestore();
  });

  it('writes valid entries bounded by the 5-minute ceiling and expiry margin, skipping expired or empty entries', () => {
    const wordLocator = { kind: 'card-word' as const, cardId: 'card-1' };
    const shortEx = { kind: 'card-example' as const, cardId: 'card-1', exampleId: 'ex-short' };
    const omittedEx = { kind: 'card-example' as const, cardId: 'card-1', exampleId: 'ex-omitted' };
    const expiredEx = { kind: 'card-example' as const, cardId: 'card-1', exampleId: 'ex-expired' };
    const marginEx = { kind: 'card-example' as const, cardId: 'card-1', exampleId: 'ex-margin' };
    const emptyEx = { kind: 'card-example' as const, cardId: 'card-1', exampleId: 'ex-empty' };

    seedSpeechCache(queryClient, [
      {
        locator: wordLocator,
        url: 'https://audio.test/word.mp3',
        expiresAt: new Date(NOW + 10 * 60 * 1000).toISOString(),
      },
      {
        locator: shortEx,
        url: 'https://audio.test/ex-short.mp3',
        expiresAt: new Date(NOW + 2 * 60 * 1000).toISOString(),
      },
      {
        locator: omittedEx,
        url: 'https://audio.test/ex-omitted.mp3',
      },
      {
        locator: expiredEx,
        url: 'https://audio.test/ex-expired.mp3',
        expiresAt: new Date(NOW - 1_000).toISOString(),
      },
      {
        locator: marginEx,
        url: 'https://audio.test/ex-margin.mp3',
        expiresAt: new Date(NOW + SPEECH_URL_EXPIRY_MARGIN_MS).toISOString(),
      },
      {
        locator: emptyEx,
        url: '',
        expiresAt: new Date(NOW + 10 * 60 * 1000).toISOString(),
      },
    ]);

    expect(queryClient.getQueryData(speechQueryKey(wordLocator))).toEqual({
      url: 'https://audio.test/word.mp3',
      validUntil: NOW + SPEECH_URL_CACHE_MS,
    });
    expect(queryClient.getQueryData(speechQueryKey(shortEx))).toEqual({
      url: 'https://audio.test/ex-short.mp3',
      validUntil: NOW + 2 * 60 * 1000 - SPEECH_URL_EXPIRY_MARGIN_MS,
    });
    expect(queryClient.getQueryData(speechQueryKey(omittedEx))).toEqual({
      url: 'https://audio.test/ex-omitted.mp3',
      validUntil: NOW + SPEECH_URL_CACHE_MS,
    });
    expect(queryClient.getQueryData(speechQueryKey(expiredEx))).toBeUndefined();
    expect(queryClient.getQueryData(speechQueryKey(marginEx))).toBeUndefined();
    expect(queryClient.getQueryData(speechQueryKey(emptyEx))).toBeUndefined();
  });

  it('tracks the query client so sign-out cleanup clears seeded entries without touching other queries', () => {
    const wordLocator = { kind: 'card-word' as const, cardId: 'card-1' };
    queryClient.setQueryData(['other-key'], 'keep');

    seedSpeechCache(queryClient, [
      {
        locator: wordLocator,
        url: 'https://audio.test/word.mp3',
        expiresAt: new Date(NOW + 10 * 60 * 1000).toISOString(),
      },
    ]);
    expect(queryClient.getQueryData(speechQueryKey(wordLocator))).toBeDefined();

    runSignOutCleanups();

    expect(queryClient.getQueryData(speechQueryKey(wordLocator))).toBeUndefined();
    expect(queryClient.getQueryData(['other-key'])).toBe('keep');
  });
});
