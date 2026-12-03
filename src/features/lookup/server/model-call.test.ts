// Unit tests for OpenAI blind transcription calls (.docs/design/rules.md, Speak and 用量记录):
// duration-based usage tracking, unknown-duration handling, single retry on temporary failures,
// non-retryable API errors, and timeout usage outcomes.
import OpenAI, { APIConnectionTimeoutError, APIError } from 'openai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../../lib/api/errors.ts';
import { aiConfig } from '../../../lib/config/ai-config.ts';
import type { Executor } from '../../../lib/db/client.ts';
import type { TrackedCall, UsageOutcome, UsageStart } from '../../usage/index.ts';
import { runTranscription, type ModelServices, type TranscriptionTask } from './model-call.ts';

const recorded: { start: UsageStart; outcome: UsageOutcome }[] = [];

vi.mock('../../usage/index.ts', () => ({
  trackUsage: async <T>(
    _database: Executor,
    start: UsageStart,
    call: () => Promise<TrackedCall<T>>,
    outcomeOfError: (error: unknown) => UsageOutcome,
  ): Promise<T> => {
    try {
      const tracked = await call();
      recorded.push({ start, outcome: tracked.outcome });
      return tracked.result;
    } catch (error) {
      recorded.push({ start, outcome: outcomeOfError(error) });
      throw error;
    }
  },
}));

const task: TranscriptionTask = {
  usage: {
    kind: 'speak_transcribe',
    ownerId: 'owner-1',
    resourceType: 'card',
    resourceId: 'card-1',
  },
  audio: new Uint8Array([1, 2, 3, 4, 5]),
  filename: 'recording.webm',
  mimeType: 'audio/webm',
};

function servicesWith(create: ReturnType<typeof vi.fn>): ModelServices {
  const client = { audio: { transcriptions: { create } } } as unknown as OpenAI;
  return { database: {} as Executor, client, config: aiConfig };
}

beforeEach(() => {
  recorded.length = 0;
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

describe('runTranscription', () => {
  it('returns the transcript and records audioMs, byteCount and requestId when duration is present', async () => {
    const create = vi.fn().mockResolvedValue({
      text: 'Resilient.',
      languages: [{ code: 'en' }],
      usage: { type: 'duration', seconds: 1.85 },
      _request_id: 'req_transcribe_1',
    });

    const result = await runTranscription(servicesWith(create), task);

    expect(result).toEqual({ text: 'Resilient.', languages: ['en'] });
    expect(create).toHaveBeenCalledTimes(1);
    const [params, options] = create.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(params).toMatchObject({
      model: aiConfig.transcription.model,
      language: 'en',
      response_format: 'json',
    });
    expect(options).toEqual({ timeout: aiConfig.transcription.requestTimeoutMs, maxRetries: 0 });
    expect(recorded).toEqual([
      {
        start: {
          ...task.usage,
          provider: aiConfig.provider,
          model: aiConfig.transcription.model,
        },
        outcome: {
          status: 'succeeded',
          requestId: 'req_transcribe_1',
          audioMs: 1850,
          byteCount: 5,
        },
      },
    ]);
  });

  it('leaves audioMs undefined when usage duration is absent or invalid', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({ text: 'Hello.', _request_id: 'req_no_usage' })
      .mockResolvedValueOnce({
        text: 'Hello.',
        usage: { type: 'duration', seconds: -1 },
        _request_id: 'req_bad_usage',
      });

    await runTranscription(servicesWith(create), task);
    await runTranscription(servicesWith(create), task);

    expect(recorded[0].outcome.audioMs).toBeUndefined();
    expect(recorded[1].outcome.audioMs).toBeUndefined();
  });

  it('leaves audioMs and estimatedCost undefined when usage duration exceeds PostgreSQL int4', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({
        text: 'Hello.',
        usage: { type: 'duration', seconds: 2_147_483.648 },
        _request_id: 'req_overflow_edge',
      })
      .mockResolvedValueOnce({
        text: 'Hello.',
        usage: { type: 'duration', seconds: 1e20 },
        _request_id: 'req_overflow_huge',
      })
      .mockResolvedValueOnce({
        text: 'Hello.',
        usage: { type: 'duration', seconds: 2_147_483.647 },
        _request_id: 'req_max_pg_int',
      });

    await expect(runTranscription(servicesWith(create), task)).resolves.toEqual({ text: 'Hello.' });
    await expect(runTranscription(servicesWith(create), task)).resolves.toEqual({ text: 'Hello.' });
    await expect(runTranscription(servicesWith(create), task)).resolves.toEqual({ text: 'Hello.' });

    expect(recorded[0].outcome.audioMs).toBeUndefined();
    expect(recorded[0].outcome.estimatedCost).toBeUndefined();
    expect(recorded[0].outcome.priceVersion).toBeUndefined();
    expect(recorded[1].outcome.audioMs).toBeUndefined();
    expect(recorded[1].outcome.estimatedCost).toBeUndefined();
    expect(recorded[1].outcome.priceVersion).toBeUndefined();
    expect(recorded[2].outcome.audioMs).toBe(2_147_483_647);
  });

  it('retries once on a temporary 503 error and succeeds on the second attempt', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(new APIError(503, undefined, 'overloaded', new Headers()))
      .mockResolvedValueOnce({
        text: 'Current.',
        languages: [],
        usage: { type: 'duration', seconds: 1 },
        _request_id: 'req_retry_ok',
      });

    const result = await runTranscription(servicesWith(create), task);

    expect(result).toEqual({ text: 'Current.', languages: [] });
    expect(create).toHaveBeenCalledTimes(2);
    expect(recorded.map((entry) => entry.outcome.status)).toEqual(['failed', 'succeeded']);
    expect(recorded[0].outcome.errorCode).toBe('http_503');
    expect(recorded[0].outcome.byteCount).toBe(5);
  });

  it('fails immediately as UNAVAILABLE on a non-retryable 400 error', async () => {
    const create = vi
      .fn()
      .mockRejectedValue(new APIError(400, undefined, 'bad audio', new Headers()));

    await expect(runTranscription(servicesWith(create), task)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    } satisfies Partial<ApiError>);
    expect(create).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].outcome).toMatchObject({
      status: 'failed',
      errorCode: 'http_400',
      byteCount: 5,
    });
  });

  it('records unknown usage on timeout and throws UNAVAILABLE after one retry', async () => {
    const create = vi
      .fn()
      .mockRejectedValue(new APIConnectionTimeoutError({ message: 'timed out' }));

    await expect(runTranscription(servicesWith(create), task)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    } satisfies Partial<ApiError>);
    expect(create).toHaveBeenCalledTimes(2);
    expect(recorded).toHaveLength(2);
    expect(recorded[0].outcome).toEqual({ status: 'unknown', errorCode: 'timeout', byteCount: 5 });
    expect(recorded[1].outcome).toEqual({ status: 'unknown', errorCode: 'timeout', byteCount: 5 });
  });

  it.each([
    ['empty object', { _request_id: 'req_empty', usage: { type: 'duration', seconds: 1.2 } }, 1200],
    ['null text', { text: null, _request_id: 'req_null_text' }, undefined],
    ['primitive string', 'not json', undefined],
  ])(
    'records invalid_output and throws UNAVAILABLE when 200 payload is %s',
    async (_, payload, expectedAudioMs) => {
      const create = vi.fn().mockResolvedValue(payload);

      await expect(runTranscription(servicesWith(create), task)).rejects.toMatchObject({
        code: 'UNAVAILABLE',
      } satisfies Partial<ApiError>);
      expect(create).toHaveBeenCalledTimes(1);
      expect(recorded).toHaveLength(1);
      expect(recorded[0].outcome).toMatchObject({
        status: 'failed',
        errorCode: 'invalid_output',
        byteCount: 5,
      });
      expect(recorded[0].outcome.audioMs).toBe(expectedAudioMs);
    },
  );

  it('records invalid_output and throws UNAVAILABLE when SDK throws SyntaxError on corrupt 200 JSON', async () => {
    const create = vi.fn().mockRejectedValue(new SyntaxError('Unexpected end of JSON input'));

    await expect(runTranscription(servicesWith(create), task)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    } satisfies Partial<ApiError>);
    expect(create).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].outcome).toEqual({
      status: 'failed',
      errorCode: 'invalid_output',
      byteCount: 5,
    });
  });
});
