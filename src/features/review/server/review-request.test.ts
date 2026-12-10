// The review requests (.docs/design/interfaces.md, 复习): Speak, Spell and Translate all have
// next questions, a Spell answer is 0–80 characters of text (empty or blank text is allowed), a
// Translate answer is an option ID or null (null submits an empty answer), a Speak submission
// carries operationId, cardId and an optional whitelisted audio file up to 1 MiB (omitting audio
// submits an empty answer), and extra or invalid fields are refused.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../../lib/api/errors.ts';
import { parseInput } from '../../../lib/api/route.ts';
import { MAX_SPEAK_AUDIO_BYTES } from '../domain/speak.ts';
import { nextQuestionRequest, speakRequest, submitRequest } from './review-request.ts';

function invalid(work: () => unknown) {
  expect(work).toThrowError(
    expect.objectContaining({ code: 'INVALID_INPUT' }) as unknown as ApiError,
  );
}

async function invalidAsync(work: () => Promise<unknown>) {
  await expect(work()).rejects.toMatchObject({ code: 'INVALID_INPUT' } satisfies Partial<ApiError>);
}

const spell = (answer: unknown, extra = {}) => ({
  operationId: randomUUID(),
  cardId: randomUUID(),
  mode: 'spell',
  answer,
  ...extra,
});

function speakForm(
  overrides: {
    operationId?: string | File | null;
    cardId?: string | File | null;
    audio?: File | string | null;
    extra?: [string, string][];
    duplicate?: [string, string | File];
  } = {},
): FormData {
  const form = new FormData();
  const operationId = overrides.operationId === undefined ? randomUUID() : overrides.operationId;
  const cardId = overrides.cardId === undefined ? randomUUID() : overrides.cardId;
  const audio =
    overrides.audio === undefined
      ? new File([new Uint8Array([1, 2, 3, 4])], 'clip.webm', { type: 'audio/webm;codecs=opus' })
      : overrides.audio;
  if (operationId !== null) {
    form.append('operationId', operationId);
  }
  if (cardId !== null) {
    form.append('cardId', cardId);
  }
  if (audio !== null) {
    form.append('audio', audio);
  }
  if (overrides.duplicate) {
    form.append(overrides.duplicate[0], overrides.duplicate[1]);
  }
  for (const [key, value] of overrides.extra ?? []) {
    form.append(key, value);
  }
  return form;
}

describe('the next question request', () => {
  it('takes Speak, Spell and Translate', () => {
    expect(nextQuestionRequest(new URLSearchParams('mode=speak'))).toBe('speak');
    expect(nextQuestionRequest(new URLSearchParams('mode=spell'))).toBe('spell');
    expect(nextQuestionRequest(new URLSearchParams('mode=translate'))).toBe('translate');
  });

  it('refuses unknown modes, no mode, a mode given twice and other parameters', () => {
    invalid(() => nextQuestionRequest(new URLSearchParams('mode=listen')));
    invalid(() => nextQuestionRequest(new URLSearchParams('')));
    invalid(() => nextQuestionRequest(new URLSearchParams('mode=spell&mode=translate')));
    invalid(() => nextQuestionRequest(new URLSearchParams('mode=spell&round=3')));
  });
});

describe('the submit request', () => {
  it('takes a Spell answer of 0 to 80 characters, including empty and blank text', () => {
    expect(parseInput(submitRequest, spell({ text: '' }))).toMatchObject({
      mode: 'spell',
      answer: { text: '' },
    });
    expect(parseInput(submitRequest, spell({ text: '   ' }))).toMatchObject({
      mode: 'spell',
      answer: { text: '   ' },
    });
    expect(parseInput(submitRequest, spell({ text: 'resilient' })).mode).toBe('spell');
    expect(parseInput(submitRequest, spell({ text: 'x'.repeat(80) })).mode).toBe('spell');
  });

  it('refuses a longer, NUL-containing or non-string Spell answer', () => {
    invalid(() => parseInput(submitRequest, spell({ text: 'x'.repeat(81) })));
    invalid(() => parseInput(submitRequest, spell({ text: 'a\u0000b' })));
    invalid(() => parseInput(submitRequest, spell({ text: null })));
    invalid(() => parseInput(submitRequest, spell({ text: 123 })));
    invalid(() => parseInput(submitRequest, spell({})));
  });

  it('takes a Translate answer by option ID or null for an empty submission', () => {
    const optionId = randomUUID();
    const body = {
      operationId: randomUUID(),
      cardId: randomUUID(),
      mode: 'translate',
      answer: { optionId },
    };
    expect(parseInput(submitRequest, body)).toMatchObject({
      mode: 'translate',
      answer: { optionId },
    });
    expect(parseInput(submitRequest, { ...body, answer: { optionId: null } })).toMatchObject({
      mode: 'translate',
      answer: { optionId: null },
    });
    invalid(() => parseInput(submitRequest, { ...body, answer: { optionId: '' } }));
    invalid(() => parseInput(submitRequest, { ...body, answer: { optionId: 'first' } }));
    invalid(() => parseInput(submitRequest, { ...body, answer: { optionId: 123 } }));
    invalid(() => parseInput(submitRequest, { ...body, answer: {} }));
    invalid(() => parseInput(submitRequest, { ...body, answer: { text: 'resilient' } }));
    invalid(() =>
      parseInput(submitRequest, { ...body, answer: { optionId: null, correct: true } }),
    );
    invalid(() => parseInput(submitRequest, { ...body, answer: { optionId, correct: true } }));
    invalid(() => parseInput(submitRequest, { ...body, answer: { optionId: null }, round: 6 }));
  });

  it('refuses a round, another field, Speak and IDs that are not UUIDs', () => {
    invalid(() => parseInput(submitRequest, spell({ text: 'resilient' }, { round: 6 })));
    invalid(() => parseInput(submitRequest, spell({ text: 'resilient', correct: true })));
    invalid(() => parseInput(submitRequest, spell({ text: 'resilient' }, { mode: 'speak' })));
    invalid(() => parseInput(submitRequest, spell({ text: 'resilient' }, { cardId: '1' })));
  });
});

describe('the Speak request', () => {
  it('accepts valid UUIDs and a whitelisted audio file up to 1 MiB', async () => {
    const operationId = randomUUID();
    const cardId = randomUUID();
    const bytes = new Uint8Array([10, 20, 30]);
    const parsed = await speakRequest(
      speakForm({
        operationId,
        cardId,
        audio: new File([bytes], 'clip.webm', { type: 'audio/webm;codecs=opus' }),
      }),
    );

    expect(parsed.operationId).toBe(operationId);
    expect(parsed.cardId).toBe(cardId);
    expect(parsed.mimeType).toBe('audio/webm');
    expect(parsed.audio).toBeInstanceOf(Buffer);
    expect(parsed.audio && Buffer.compare(parsed.audio, Buffer.from(bytes))).toBe(0);
  });

  it('accepts audio at the exact 1 MiB limit', async () => {
    const exactLimit = new Uint8Array(MAX_SPEAK_AUDIO_BYTES);
    const parsed = await speakRequest(
      speakForm({ audio: new File([exactLimit], 'clip.m4a', { type: 'audio/mp4' }) }),
    );
    expect(parsed.audio?.byteLength).toBe(MAX_SPEAK_AUDIO_BYTES);
    expect(parsed.mimeType).toBe('audio/mp4');
  });

  it('accepts omitting audio as an empty Speak submission', async () => {
    const operationId = randomUUID();
    const cardId = randomUUID();
    const parsed = await speakRequest(speakForm({ operationId, cardId, audio: null }));

    expect(parsed).toEqual({ operationId, cardId, audio: null, mimeType: null });
  });

  it('refuses missing required fields, duplicate fields or extra fields', async () => {
    await invalidAsync(() => speakRequest(speakForm({ cardId: null })));
    await invalidAsync(() => speakRequest(speakForm({ operationId: null })));
    await invalidAsync(() => speakRequest(speakForm({ cardId: null, audio: null })));
    await invalidAsync(() => speakRequest(speakForm({ operationId: null, audio: null })));
    await invalidAsync(() => speakRequest(speakForm({ extra: [['round', '6']] })));
    await invalidAsync(() => speakRequest(speakForm({ audio: null, extra: [['round', '6']] })));
    await invalidAsync(() => speakRequest(speakForm({ duplicate: ['cardId', randomUUID()] })));
    await invalidAsync(() => speakRequest(speakForm({ duplicate: ['operationId', randomUUID()] })));
    await invalidAsync(() =>
      speakRequest(
        speakForm({
          duplicate: [
            'audio',
            new File([new Uint8Array([1])], 'other.webm', { type: 'audio/webm' }),
          ],
        }),
      ),
    );
  });

  it('refuses invalid UUIDs, non-file audio, empty audio, oversized audio and bad MIME types', async () => {
    await invalidAsync(() => speakRequest(speakForm({ operationId: 'not-a-uuid' })));
    await invalidAsync(() => speakRequest(speakForm({ cardId: '1' })));
    await invalidAsync(() => speakRequest(speakForm({ operationId: 'not-a-uuid', audio: null })));
    await invalidAsync(() => speakRequest(speakForm({ cardId: '1', audio: null })));
    await invalidAsync(() => speakRequest(speakForm({ audio: 'plain-string' })));
    await invalidAsync(() => speakRequest(speakForm({ audio: '' })));
    await invalidAsync(() =>
      speakRequest(speakForm({ audio: new File([], 'empty.webm', { type: 'audio/webm' }) })),
    );
    await invalidAsync(() =>
      speakRequest(
        speakForm({
          audio: new File([new Uint8Array(MAX_SPEAK_AUDIO_BYTES + 1)], 'big.webm', {
            type: 'audio/webm',
          }),
        }),
      ),
    );
    await invalidAsync(() =>
      speakRequest(
        speakForm({ audio: new File([new Uint8Array([1])], 'note.txt', { type: 'text/plain' }) }),
      ),
    );
  });
});
