import { describe, expect, it } from 'vitest';
import {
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
