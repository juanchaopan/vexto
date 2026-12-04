import { afterEach, describe, expect, it, vi } from 'vitest';
import { speechConfig } from '../../../lib/config/speech-config.ts';
import { stubSpeechService } from '../testing.ts';
import {
  preSynthesizeWordSpeech,
  warmUpSpeechService,
  type PlaybackServices,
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
