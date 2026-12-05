import { describe, expect, it } from 'vitest';
import committed from '../../../config/ai.json' with { type: 'json' };
import { aiConfig, parseAiConfig } from './ai-config.ts';
import { ConfigError } from './config-error.ts';

function problems(value: unknown) {
  try {
    parseAiConfig(value);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error('The configuration passed its validation.');
}

describe('aiConfig', () => {
  it('reads the committed provider, model, transcription, grammar and call parameters', () => {
    expect(aiConfig).toEqual(committed);
    expect(aiConfig.provider).toBe('openai');
    expect(aiConfig.transcription).toEqual({
      model: 'gpt-transcribe',
      requestTimeoutMs: 15_000,
    });
    expect(aiConfig.grammar).toEqual({
      model: 'gpt-6-luna',
      requestTimeoutMs: 30_000,
      maxOutputTokens: 4_000,
      reasoningEffort: 'low',
    });
  });
});

describe('parseAiConfig', () => {
  it('refuses a provider the code does not call', () => {
    expect(problems({ ...committed, provider: 'other' })).toMatch(
      /config\/ai\.json is invalid: provider/,
    );
  });

  it('refuses a timeout outside one second to a minute', () => {
    expect(problems({ ...committed, requestTimeoutMs: 500 })).toContain('requestTimeoutMs');
    expect(problems({ ...committed, requestTimeoutMs: 120_000 })).toContain('requestTimeoutMs');
  });

  it('refuses an unknown reasoning effort and unknown fields', () => {
    expect(problems({ ...committed, reasoningEffort: 'extreme' })).toContain('reasoningEffort');
    expect(problems({ ...committed, apiKey: 'sk-test' })).toContain('config/ai.json');
  });

  it('refuses invalid or missing transcription configuration', () => {
    const { transcription: _, ...withoutTranscription } = committed;
    void _;
    expect(problems(withoutTranscription)).toContain('transcription');
    expect(
      problems({ ...committed, transcription: { ...committed.transcription, model: 'Bad Name' } }),
    ).toContain('transcription.model');
    expect(
      problems({
        ...committed,
        transcription: { ...committed.transcription, requestTimeoutMs: 500 },
      }),
    ).toContain('transcription.requestTimeoutMs');
    expect(
      problems({
        ...committed,
        transcription: { ...committed.transcription, requestTimeoutMs: 120_000 },
      }),
    ).toContain('transcription.requestTimeoutMs');
    expect(
      problems({
        ...committed,
        transcription: { ...committed.transcription, prompt: 'leak' },
      }),
    ).toContain('transcription');
  });

  it('refuses invalid or missing grammar configuration', () => {
    const { grammar: _, ...withoutGrammar } = committed;
    void _;
    expect(problems(withoutGrammar)).toContain('grammar');
    expect(
      problems({ ...committed, grammar: { ...committed.grammar, model: 'Bad Name' } }),
    ).toContain('grammar.model');
    expect(
      problems({ ...committed, grammar: { ...committed.grammar, requestTimeoutMs: 500 } }),
    ).toContain('grammar.requestTimeoutMs');
    expect(
      problems({ ...committed, grammar: { ...committed.grammar, requestTimeoutMs: 120_000 } }),
    ).toContain('grammar.requestTimeoutMs');
    expect(
      problems({ ...committed, grammar: { ...committed.grammar, maxOutputTokens: 100 } }),
    ).toContain('grammar.maxOutputTokens');
    expect(
      problems({ ...committed, grammar: { ...committed.grammar, maxOutputTokens: 50_000 } }),
    ).toContain('grammar.maxOutputTokens');
    expect(
      problems({ ...committed, grammar: { ...committed.grammar, reasoningEffort: 'extreme' } }),
    ).toContain('grammar.reasoningEffort');
    expect(
      problems({ ...committed, grammar: { ...committed.grammar, temperature: 0.5 } }),
    ).toContain('grammar');
  });
});
