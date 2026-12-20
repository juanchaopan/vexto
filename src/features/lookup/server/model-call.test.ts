// Unit tests for OpenAI Responses API tasks and blind transcription calls (.docs/design/rules.md,
// 输出, 句子语法分析, Speak and 用量记录): per-task call overrides, duration-based usage tracking,
// unknown-duration handling, single retry on temporary failures, non-retryable API errors, and
// timeout usage outcomes.
import OpenAI, { APIConnectionTimeoutError, APIError } from 'openai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../../lib/api/errors.ts';
import { aiConfig } from '../../../lib/config/ai-config.ts';
import type { Executor } from '../../../lib/db/client.ts';
import type { TrackedCall, UsageOutcome, UsageStart } from '../../usage/index.ts';
import {
  runModelTask,
  runTranscription,
  strictObject,
  type ModelServices,
  type ModelTask,
  type TranscriptionTask,
} from './model-call.ts';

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

function responseServicesWith(create: ReturnType<typeof vi.fn>): ModelServices {
  const client = { responses: { create } } as unknown as OpenAI;
  return { database: {} as Executor, client, config: aiConfig };
}

function sampleModelTask(overrides?: Partial<ModelTask<string>>): ModelTask<string> {
  return {
    usage: {
      kind: 'grammar',
      ownerId: 'owner-1',
      resourceType: 'article',
      resourceId: 'article-1',
    },
    instructions: 'Analyze the sentence.',
    input: JSON.stringify({ sentence: 'Satellites orbit Earth.' }),
    format: { name: 'grammar_test', schema: strictObject({ ok: { type: 'string' } }) },
    check: (answer) => {
      if (typeof answer === 'object' && answer !== null && 'ok' in answer) {
        return { ok: true, value: String((answer as { ok: unknown }).ok) };
      }
      return { ok: false, problems: ['missing ok'] };
    },
    ...overrides,
  };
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
      response_format: 'verbose_json',
    });
    expect(params).not.toHaveProperty('prompt');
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

  it('sends the vocabulary prompt and returns languages and segment no-speech probabilities', async () => {
    const create = vi.fn().mockResolvedValue({
      text: 'Fall ill.',
      languages: ['en'],
      segments: [{ no_speech_prob: 0.02 }, { no_speech_prob: 0.7 }, { text: 'no probability' }],
      usage: { type: 'duration', seconds: 2 },
    });

    const result = await runTranscription(servicesWith(create), {
      ...task,
      prompt: 'Vocabulary: fall ill, attain',
    });

    expect(result).toEqual({ text: 'Fall ill.', languages: ['en'], noSpeechProbs: [0.02, 0.7] });
    const [params] = create.mock.calls[0] as [Record<string, unknown>];
    expect(params).toMatchObject({
      model: 'whisper-1',
      language: 'en',
      response_format: 'verbose_json',
      prompt: 'Vocabulary: fall ill, attain',
    });
  });

  it('accepts a response without languages, segments or usage and leaves audioMs and cost empty', async () => {
    const create = vi.fn().mockResolvedValue({ text: 'Hello.', _request_id: 'req_bare' });

    const result = await runTranscription(servicesWith(create), task);

    expect(result).toEqual({ text: 'Hello.' });
    expect(recorded[0].outcome.status).toBe('succeeded');
    expect(recorded[0].outcome.audioMs).toBeUndefined();
    expect(recorded[0].outcome.estimatedCost).toBeUndefined();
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

describe('runModelTask', () => {
  it('uses shared config defaults when task.call is omitted', async () => {
    const create = vi.fn().mockResolvedValue({
      status: 'completed',
      output_text: JSON.stringify({ ok: 'done' }),
      usage: { input_tokens: 120, output_tokens: 45 },
      _request_id: 'req_default_1',
    });

    const result = await runModelTask(responseServicesWith(create), sampleModelTask());

    expect(result).toBe('done');
    const [params, options] = create.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(params).toMatchObject({
      model: aiConfig.model,
      reasoning: { effort: aiConfig.reasoningEffort },
      max_output_tokens: aiConfig.maxOutputTokens,
      store: false,
    });
    expect(options).toEqual({ timeout: aiConfig.requestTimeoutMs, maxRetries: 0 });
    expect(recorded).toEqual([
      {
        start: {
          kind: 'grammar',
          ownerId: 'owner-1',
          resourceType: 'article',
          resourceId: 'article-1',
          provider: aiConfig.provider,
          model: aiConfig.model,
        },
        outcome: {
          status: 'succeeded',
          requestId: 'req_default_1',
          inputTokens: 120,
          outputTokens: 45,
          errorCode: undefined,
        },
      },
    ]);
  });

  it('passes per-task call overrides to OpenAI and records the overridden model on usage', async () => {
    const create = vi.fn().mockResolvedValue({
      status: 'completed',
      output_text: JSON.stringify({ ok: 'analyzed' }),
      usage: { input_tokens: 240, output_tokens: 910 },
      _request_id: 'req_grammar_1',
    });

    const taskWithOverrides = sampleModelTask({
      call: {
        model: 'gpt-6-luna-alt',
        requestTimeoutMs: 30_000,
        maxOutputTokens: 4_000,
        reasoningEffort: 'medium',
      },
    });
    const result = await runModelTask(responseServicesWith(create), taskWithOverrides);

    expect(result).toBe('analyzed');
    const [params, options] = create.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(params).toMatchObject({
      model: 'gpt-6-luna-alt',
      reasoning: { effort: 'medium' },
      max_output_tokens: 4_000,
      store: false,
    });
    expect(options).toEqual({ timeout: 30_000, maxRetries: 0 });
    expect(recorded).toEqual([
      {
        start: {
          kind: 'grammar',
          ownerId: 'owner-1',
          resourceType: 'article',
          resourceId: 'article-1',
          provider: aiConfig.provider,
          model: 'gpt-6-luna-alt',
        },
        outcome: {
          status: 'succeeded',
          requestId: 'req_grammar_1',
          inputTokens: 240,
          outputTokens: 910,
          errorCode: undefined,
        },
      },
    ]);
  });

  it('supports partial task.call overrides by falling back to shared config for unset fields', async () => {
    const create = vi.fn().mockResolvedValue({
      status: 'completed',
      output_text: JSON.stringify({ ok: 'partial' }),
      usage: { input_tokens: 80, output_tokens: 20 },
      _request_id: 'req_partial_1',
    });

    await runModelTask(
      responseServicesWith(create),
      sampleModelTask({ call: { requestTimeoutMs: aiConfig.grammar.requestTimeoutMs } }),
    );

    const [params, options] = create.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(params).toMatchObject({
      model: aiConfig.model,
      reasoning: { effort: aiConfig.reasoningEffort },
      max_output_tokens: aiConfig.maxOutputTokens,
    });
    expect(options).toEqual({ timeout: aiConfig.grammar.requestTimeoutMs, maxRetries: 0 });
    expect(recorded[0].start.model).toBe(aiConfig.model);
  });
});
