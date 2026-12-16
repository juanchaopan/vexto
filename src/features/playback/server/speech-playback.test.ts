import { afterEach, describe, expect, it, vi } from 'vitest';
import { speechConfig, speechVersionOf } from '../../../lib/config/speech-config.ts';
import { speechCacheKey } from '../../audio/index.ts';
import { PLAYBACK_URL_SECONDS } from '../domain/playback.ts';
import { stubSpeechService } from '../testing.ts';
import {
  preSynthesizeSpeechItems,
  preSynthesizeWordSpeech,
  readyCardSpeechPlaybacks,
  warmUpSpeechService,
  type PlaybackServices,
  type ReadyPlaybackServices,
} from './speech-playback.ts';
import { SpeechServiceError } from './speech-service-client.ts';

function captureLogs() {
  const lines: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  return {
    lines,
    entries: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

function unusedServices(): PlaybackServices {
  return {
    database: {} as PlaybackServices['database'],
    speechService: stubSpeechService(),
    urls: { getUrl: async () => 'https://example.test/audio.mp3' },
    storage: {
      putObject: async () => undefined,
      deleteObject: async () => undefined,
    },
    config: speechConfig,
    now: () => new Date(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('warmUpSpeechService', () => {
  it('calls speechService.warmUp without logging on success', async () => {
    const logs = captureLogs();
    const speechService = stubSpeechService();

    await expect(warmUpSpeechService({ speechService })).resolves.toBeUndefined();

    expect(speechService.warmUpCount).toBe(1);
    expect(logs.lines).toEqual([]);
  });

  it('catches errors, logs a warning with errorFields only, and never throws', async () => {
    const logs = captureLogs();
    const speechService = stubSpeechService(
      new SpeechServiceError('failed', 'http_503', 'Service failed for secret-word'),
    );

    await expect(warmUpSpeechService({ speechService })).resolves.toBeUndefined();

    expect(speechService.warmUpCount).toBe(1);
    const [entry] = logs.entries();
    expect(entry).toMatchObject({
      severity: 'WARNING',
      message: 'Warming up the speech service failed.',
      error: { name: 'SpeechServiceError', code: 'http_503' },
    });
    expect(logs.lines.join('')).not.toContain('secret-word');
  });

  it('does not require S3 environment variables when called without arguments', async () => {
    const logs = captureLogs();
    vi.stubEnv('TTS_SERVICE_URL', '');
    vi.stubEnv('S3_ENDPOINT', '');
    vi.stubEnv('S3_BUCKET', '');

    await expect(warmUpSpeechService()).resolves.toBeUndefined();

    expect(logs.entries()).toEqual([
      expect.objectContaining({
        severity: 'WARNING',
        error: { name: 'SpeechServiceError', code: 'not_configured' },
      }),
    ]);
    vi.unstubAllEnvs();
  });
});

describe('preSynthesizeWordSpeech', () => {
  it('catches unexpected errors, logs a warning without the word text, and never throws', async () => {
    const logs = captureLogs();
    const word = 'supersecretword'.repeat(25);

    await expect(
      preSynthesizeWordSpeech({ text: word, ownerId: 'member-1' }, unusedServices()),
    ).resolves.toBeUndefined();

    expect(logs.entries()).toEqual([
      expect.objectContaining({
        severity: 'WARNING',
        message: 'Pre-synthesizing word speech failed.',
        error: { name: 'Error' },
      }),
    ]);
    expect(logs.lines.join('')).not.toContain('supersecretword');
  });
});

describe('preSynthesizeSpeechItems', () => {
  it('does nothing when the item list is empty', async () => {
    const logs = captureLogs();
    vi.stubEnv('TTS_SERVICE_URL', '');
    vi.stubEnv('S3_ENDPOINT', '');
    vi.stubEnv('S3_BUCKET', '');

    await expect(
      preSynthesizeSpeechItems({ items: [], ownerId: 'member-1' }),
    ).resolves.toBeUndefined();

    expect(logs.lines).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('catches service setup errors, logs a sanitized warning, and never throws', async () => {
    const logs = captureLogs();
    vi.stubEnv('TTS_SERVICE_URL', '');
    vi.stubEnv('S3_ENDPOINT', '');
    vi.stubEnv('S3_BUCKET', '');

    await expect(
      preSynthesizeSpeechItems({
        items: [{ text: 'supersecretlemma', usageKind: 'word_tts' }],
        ownerId: 'member-1',
      }),
    ).resolves.toBeUndefined();

    expect(logs.entries()).toEqual([
      expect.objectContaining({
        severity: 'WARNING',
        message: 'Pre-synthesizing speech items failed.',
      }),
    ]);
    expect(logs.lines.join('')).not.toContain('supersecretlemma');
    vi.unstubAllEnvs();
  });

  it('deduplicates normalized texts, isolates item failures, and never logs the texts', async () => {
    const logs = captureLogs();
    const tooLong = 'supersecretlemma'.repeat(25);
    const secondTooLong = 'anothersecretexample'.repeat(20);

    await expect(
      preSynthesizeSpeechItems(
        {
          items: [
            { text: `  ${tooLong}  `, usageKind: 'word_tts' },
            { text: tooLong, usageKind: 'example_tts' },
            { text: secondTooLong, usageKind: 'example_tts' },
          ],
          ownerId: 'member-1',
        },
        unusedServices(),
      ),
    ).resolves.toBeUndefined();

    // The duplicate normalized first item is skipped; both distinct failing items log once.
    expect(logs.entries()).toEqual([
      expect.objectContaining({
        severity: 'WARNING',
        message: 'Pre-synthesizing speech item failed.',
        error: { name: 'Error' },
      }),
      expect.objectContaining({
        severity: 'WARNING',
        message: 'Pre-synthesizing speech item failed.',
        error: { name: 'Error' },
      }),
    ]);
    expect(logs.lines.join('')).not.toContain('supersecretlemma');
    expect(logs.lines.join('')).not.toContain('anothersecretexample');
  });
});

function fakeReadyDatabase(
  rows: readonly {
    id: string;
    cacheKey: string;
    objectKey: string;
    byteSize: number | null;
    durationMs: number | null;
  }[],
) {
  const select = vi.fn(() => ({
    from: () => ({
      where: async () => rows,
    }),
  }));
  return {
    database: { select } as unknown as ReadyPlaybackServices['database'],
    select,
  };
}

describe('readyCardSpeechPlaybacks', () => {
  const version = speechVersionOf(speechConfig);
  const fixedNow = new Date('2026-12-16T10:00:00.000Z');
  const expectedExpiry = new Date(fixedNow.getTime() + PLAYBACK_URL_SECONDS * 1000).toISOString();

  it('returns undefined without querying the database when all texts are empty or overlength', async () => {
    const { database, select } = fakeReadyDatabase([]);
    const getUrl = vi.fn();

    const result = await readyCardSpeechPlaybacks(
      {
        lemma: '   ',
        examples: [{ id: 'ex-1', text: 'a'.repeat(301) }],
      },
      {
        database,
        urls: { getUrl },
        config: speechConfig,
        now: () => fixedNow,
      },
    );

    expect(result).toBeUndefined();
    expect(select).not.toHaveBeenCalled();
    expect(getUrl).not.toHaveBeenCalled();
  });

  it('runs one query, locally signs ready word and examples, and deduplicates shared cache keys', async () => {
    const wordKey = speechCacheKey('resilient', version);
    const ex1Key = speechCacheKey('She stayed resilient.', version);
    const { database, select } = fakeReadyDatabase([
      {
        id: 'audio-word',
        cacheKey: wordKey,
        objectKey: 'speech/audio-word.mp3',
        byteSize: 2048,
        durationMs: 620,
      },
      {
        id: 'audio-ex1',
        cacheKey: ex1Key,
        objectKey: 'speech/audio-ex1.mp3',
        byteSize: 4096,
        durationMs: 1850,
      },
    ]);
    const getUrl = vi.fn(
      async (key: string, seconds: number) => `https://s3.example.test/${key}?exp=${seconds}`,
    );

    const result = await readyCardSpeechPlaybacks(
      {
        lemma: '  resilient  ',
        examples: [
          { id: 'ex-1', text: 'She stayed   resilient.' },
          { id: 'ex-2', text: 'She stayed resilient.' },
          { id: 'ex-3', text: 'Not ready yet.' },
        ],
      },
      {
        database,
        urls: { getUrl },
        config: speechConfig,
        now: () => fixedNow,
      },
    );

    expect(select).toHaveBeenCalledTimes(1);
    expect(getUrl).toHaveBeenCalledTimes(2);
    expect(getUrl).toHaveBeenCalledWith('speech/audio-word.mp3', PLAYBACK_URL_SECONDS);
    expect(getUrl).toHaveBeenCalledWith('speech/audio-ex1.mp3', PLAYBACK_URL_SECONDS);
    expect(result).toEqual({
      word: {
        url: 'https://s3.example.test/speech/audio-word.mp3?exp=600',
        expiresAt: expectedExpiry,
        durationMs: 620,
      },
      examples: {
        'ex-1': {
          url: 'https://s3.example.test/speech/audio-ex1.mp3?exp=600',
          expiresAt: expectedExpiry,
          durationMs: 1850,
        },
        'ex-2': {
          url: 'https://s3.example.test/speech/audio-ex1.mp3?exp=600',
          expiresAt: expectedExpiry,
          durationMs: 1850,
        },
      },
    });
  });

  it('omits examples when only word is ready, omits word when only examples are ready, and returns undefined when none are ready', async () => {
    const wordKey = speechCacheKey('steady', version);
    const exKey = speechCacheKey('Keep a steady pace.', version);
    const urls = {
      getUrl: async (key: string) => `https://s3.example.test/${key}`,
    };

    const wordOnly = await readyCardSpeechPlaybacks(
      { lemma: 'steady', examples: [{ id: 'ex-1', text: 'Keep a steady pace.' }] },
      {
        database: fakeReadyDatabase([
          {
            id: 'a1',
            cacheKey: wordKey,
            objectKey: 'speech/a1.mp3',
            byteSize: 1000,
            durationMs: 500,
          },
        ]).database,
        urls,
        config: speechConfig,
        now: () => fixedNow,
      },
    );
    expect(wordOnly).toEqual({
      word: {
        url: 'https://s3.example.test/speech/a1.mp3',
        expiresAt: expectedExpiry,
        durationMs: 500,
      },
    });
    expect(wordOnly).not.toHaveProperty('examples');

    const exampleOnly = await readyCardSpeechPlaybacks(
      { lemma: 'steady', examples: [{ id: 'ex-1', text: 'Keep a steady pace.' }] },
      {
        database: fakeReadyDatabase([
          {
            id: 'a2',
            cacheKey: exKey,
            objectKey: 'speech/a2.mp3',
            byteSize: 2000,
            durationMs: 1400,
          },
        ]).database,
        urls,
        config: speechConfig,
        now: () => fixedNow,
      },
    );
    expect(exampleOnly).toEqual({
      examples: {
        'ex-1': {
          url: 'https://s3.example.test/speech/a2.mp3',
          expiresAt: expectedExpiry,
          durationMs: 1400,
        },
      },
    });
    expect(exampleOnly).not.toHaveProperty('word');

    const noneReady = await readyCardSpeechPlaybacks(
      { lemma: 'steady', examples: [{ id: 'ex-1', text: 'Keep a steady pace.' }] },
      {
        database: fakeReadyDatabase([]).database,
        urls,
        config: speechConfig,
        now: () => fixedNow,
      },
    );
    expect(noneReady).toBeUndefined();
  });
});
