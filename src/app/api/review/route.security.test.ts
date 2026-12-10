// The reviews and hostile input (.docs/design/rules.md, 权限和数据隔离, 间隔复习, Speak and Spell):
// only signed-in members who accepted the terms reach the endpoints; another member's card is the
// same 404 as one that does not exist, is never asked, never counted and never triggers OpenAI;
// invalid bodies, uploads or made-up IDs change nothing; and Speak and Spell questions never give
// away the hidden word in any of its forms.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  actAsClerkUser,
  signInAsMember,
  signInToClerk,
  signOutOfClerk,
  uniqueEmail,
} from '../../../features/account/testing.ts';
import { openAiDouble, stubOpenAiEnv } from '../../../features/lookup/testing.ts';
import { MAX_SPEAK_AUDIO_BYTES } from '../../../features/review/domain/speak.ts';
import { insertReviewCard, minutesFromNow } from '../../../features/review/testing.ts';
import { cardRows } from '../../../features/vocabulary/testing.ts';
import { expectApiError, expectNotFound } from '../../../lib/api/testing.ts';
import { closeDatabase } from '../../../lib/db/client.ts';
import {
  choice,
  countsRequest,
  nextRequest,
  readCounts,
  readNext,
  speakMultipart,
  speakUploadRequest,
  spelling,
  submitRequest,
} from './testing.ts';

vi.mock(
  '@clerk/nextjs/server',
  async () => (await import('../../../features/account/testing.ts')).clerkServerStandIn,
);
vi.mock('next/server', async () =>
  (await import('../../../features/account/testing.ts')).nextServerStandIn(),
);

const openai = openAiDouble();

beforeAll(() => {
  stubOpenAiEnv();
  openai.server.listen();
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

afterEach(() => {
  openai.reset();
});

afterAll(async () => {
  openai.server.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await closeDatabase();
});

const due = () => ({ round: 2, dueAt: minutesFromNow(-60) });

async function progressRows(cardId: string) {
  return (await cardRows(cardId)).progress.map(({ mode, round, dueAt }) => ({
    mode,
    round,
    dueAt,
  }));
}

/** A member with a due card, then a second member with nothing, signed in as the second. */
async function intruderAndCard() {
  const owner = await signInAsMember();
  const card = await insertReviewCard(owner.id, {
    progress: { speak: due(), spell: due(), translate: due() },
  });
  const intruder = await signInAsMember();
  actAsClerkUser(intruder.clerkUserId);
  return { card };
}

async function everyEndpointAnswers(code: 'UNAUTHENTICATED' | 'TERMS_REQUIRED' | 'NOT_A_MEMBER') {
  await expectApiError(await countsRequest(), code);
  await expectApiError(await nextRequest('mode=speak'), code);
  await expectApiError(await nextRequest('mode=spell'), code);
  await expectApiError(await submitRequest(spelling(randomUUID(), 'resilient')), code);
  await expectApiError(await submitRequest(spelling(randomUUID(), '')), code);
  await expectApiError(await submitRequest(choice(randomUUID(), null)), code);
  await expectApiError(await speakUploadRequest(speakMultipart(randomUUID())), code);
  await expectApiError(
    await speakUploadRequest(speakMultipart(randomUUID(), { omitAudio: true })),
    code,
  );
}

describe('the review endpoints', () => {
  it('answer a signed-out request with 401', async () => {
    signOutOfClerk();

    await everyEndpointAnswers('UNAUTHENTICATED');
  });

  it('answer a member who has not accepted the terms with 403 and change nothing', async () => {
    const member = await signInAsMember({ termsVersion: null });
    const card = await insertReviewCard(member.id, {
      progress: { speak: due(), spell: due(), translate: due() },
    });
    const before = await progressRows(card.id);

    await everyEndpointAnswers('TERMS_REQUIRED');
    await expectApiError(await submitRequest(spelling(card.id, card.lemma)), 'TERMS_REQUIRED');
    await expectApiError(await submitRequest(spelling(card.id, '')), 'TERMS_REQUIRED');
    await expectApiError(await submitRequest(choice(card.id, null)), 'TERMS_REQUIRED');
    await expectApiError(
      await speakUploadRequest(speakMultipart(card.id, { omitAudio: true })),
      'TERMS_REQUIRED',
    );
    expect(await progressRows(card.id)).toEqual(before);
  });

  it('answer someone who is not on the member list or is revoked with 403', async () => {
    signInToClerk([{ address: uniqueEmail('outsider') }]);

    await everyEndpointAnswers('NOT_A_MEMBER');

    const revoked = await signInAsMember({ status: 'revoked' });
    const card = await insertReviewCard(revoked.id, {
      progress: { spell: due(), translate: due() },
    });
    const before = await progressRows(card.id);

    await everyEndpointAnswers('NOT_A_MEMBER');
    await expectApiError(await submitRequest(spelling(card.id, '')), 'NOT_A_MEMBER');
    await expectApiError(await submitRequest(choice(card.id, null)), 'NOT_A_MEMBER');
    expect(await progressRows(card.id)).toEqual(before);
    expect(openai.transcriptionRequests).toHaveLength(0);
  });

  it('never ask or count another member’s card', async () => {
    await intruderAndCard();

    expect(await readNext('speak')).toEqual({ question: null, nextDueAt: null });
    expect(await readNext('spell')).toEqual({ question: null, nextDueAt: null });
    expect(await readNext('translate')).toEqual({ question: null, nextDueAt: null });
    expect(await readCounts()).toEqual({
      speak: { due: 0, new: 0 },
      spell: { due: 0, new: 0 },
      translate: { due: 0, new: 0 },
    });
  });

  it('answer a submit for another member’s card with 404 and leave its progress', async () => {
    const { card } = await intruderAndCard();
    const before = await progressRows(card.id);

    await expectNotFound(await submitRequest(spelling(card.id, card.lemma)));
    await expectNotFound(await submitRequest(spelling(card.id, '')));
    await expectNotFound(await submitRequest(choice(card.id, card.correctOptionId)));
    await expectNotFound(await submitRequest(choice(card.id, null)));
    await expectNotFound(await speakUploadRequest(speakMultipart(card.id)));
    await expectNotFound(await speakUploadRequest(speakMultipart(card.id, { omitAudio: true })));
    expect(openai.transcriptionRequests).toHaveLength(0);
    expect(openai.requests).toHaveLength(0);
    expect(await progressRows(card.id)).toEqual(before);
  });

  it('answer a made-up card ID with 404, and one that is not a UUID as invalid input', async () => {
    await signInAsMember();

    await expectNotFound(await submitRequest(spelling(randomUUID(), 'resilient')));
    await expectNotFound(await submitRequest(choice(randomUUID(), null)));
    await expectApiError(
      await submitRequest(spelling("1' or '1'='1", 'resilient')),
      'INVALID_INPUT',
    );
    await expectApiError(await submitRequest(choice("1' or '1'='1", null)), 'INVALID_INPUT');
  });

  it('refuse an option of another card of the member’s and change nothing', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, { progress: { translate: due() } });
    const other = await insertReviewCard(member.id);
    const before = await progressRows(card.id);

    await expectApiError(await submitRequest(choice(card.id, other.correctOptionId)), 'CONFLICT');
    expect(await progressRows(card.id)).toEqual(before);
  });

  it('refuse a round sent along, a mode without questions and an answer of the wrong kind', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      progress: { spell: due(), translate: due() },
    });
    const before = await progressRows(card.id);
    const body = spelling(card.id, card.lemma);

    await expectApiError(await submitRequest({ ...body, round: 6 }), 'INVALID_INPUT');
    await expectApiError(await submitRequest({ ...body, mode: 'speak' }), 'INVALID_INPUT');
    await expectApiError(
      await submitRequest({ ...body, answer: { optionId: card.correctOptionId } }),
      'INVALID_INPUT',
    );
    await expectApiError(
      await submitRequest({ ...body, answer: { text: card.lemma, correct: true } }),
      'INVALID_INPUT',
    );
    await expectApiError(
      await submitRequest({ ...body, answer: { text: 'x'.repeat(81) } }),
      'INVALID_INPUT',
    );
    await expectApiError(
      await submitRequest({ ...spelling(card.id, ''), round: 6 }),
      'INVALID_INPUT',
    );
    await expectApiError(
      await submitRequest({ ...spelling(card.id, ''), answer: { text: '', correct: true } }),
      'INVALID_INPUT',
    );
    await expectApiError(
      await submitRequest({ ...choice(card.id, null), round: 6 }),
      'INVALID_INPUT',
    );
    await expectApiError(
      await submitRequest({ ...choice(card.id, null), answer: { optionId: null, correct: true } }),
      'INVALID_INPUT',
    );
    await expectApiError(
      await submitRequest({ ...choice(card.id, null), answer: { optionId: '' } }),
      'INVALID_INPUT',
    );
    await expectApiError(
      await submitRequest({ ...choice(card.id, null), answer: {} }),
      'INVALID_INPUT',
    );
    expect(await progressRows(card.id)).toEqual(before);
  });

  it('take a hostile answer as text only', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, { progress: { spell: due() } });

    const response = await submitRequest(spelling(card.id, "x' OR '1'='1"));

    expect(response.status).toBe(200);
    expect((await progressRows(card.id)).find((row) => row.mode === 'spell')?.round).toBe(1);
  });

  it('never give away the hidden word of a Spell or Speak question in any form or case', async () => {
    const member = await signInAsMember();
    await insertReviewCard(member.id, {
      lemma: 'mouse',
      pos: 'noun',
      meaningZh: '老鼠',
      acceptedForms: ['mouse', 'mice'],
      examples: ['Mice ran across the floor.', 'A mouse lives in the old barn; the MOUSE is shy.'],
      progress: { speak: due(), spell: due() },
    });

    const spell = await readNext('spell');
    const speak = await readNext('speak');

    expect(JSON.stringify(spell.question)).not.toMatch(/mouse|mice/i);
    expect(JSON.stringify(speak.question)).not.toMatch(/mouse|mice|floor|barn|shy/i);
  });

  it('refuse invalid Speak uploads with 422 and never call OpenAI', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, { progress: { speak: due() } });
    const before = await progressRows(card.id);

    await expectApiError(
      await speakUploadRequest(speakMultipart(card.id, { mimeType: 'text/plain' })),
      'INVALID_INPUT',
    );
    for (const prototypeKey of [
      'constructor',
      'constructor;codecs=opus',
      '__proto__',
      'toString',
    ]) {
      await expectApiError(
        await speakUploadRequest(speakMultipart(card.id, { mimeType: prototypeKey })),
        'INVALID_INPUT',
      );
    }
    await expectApiError(
      await speakUploadRequest(speakMultipart(card.id, { bytes: new Uint8Array(0) })),
      'INVALID_INPUT',
    );
    await expectApiError(
      await speakUploadRequest(
        speakMultipart(card.id, { bytes: new Uint8Array(MAX_SPEAK_AUDIO_BYTES + 1) }),
      ),
      'INVALID_INPUT',
    );
    await expectApiError(
      await speakUploadRequest(
        new Request('http://localhost:3000/api/review/speak', {
          method: 'POST',
          headers: {
            'content-type': 'multipart/form-data; boundary=----oversized',
            'content-length': String(MAX_SPEAK_AUDIO_BYTES + 128 * 1024),
          },
          body: 'not read',
        }),
      ),
      'INVALID_INPUT',
    );

    const extraField = speakMultipart(card.id);
    extraField.append('round', '6');
    await expectApiError(await speakUploadRequest(extraField), 'INVALID_INPUT');

    const emptyExtraField = speakMultipart(card.id, { omitAudio: true });
    emptyExtraField.append('round', '6');
    await expectApiError(await speakUploadRequest(emptyExtraField), 'INVALID_INPUT');

    await expectApiError(await speakUploadRequest(speakMultipart('not-a-uuid')), 'INVALID_INPUT');
    await expectApiError(
      await speakUploadRequest(speakMultipart('not-a-uuid', { omitAudio: true })),
      'INVALID_INPUT',
    );
    await expectApiError(
      await speakUploadRequest(
        new Request('http://localhost:3000/api/review/speak', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ cardId: card.id }),
        }),
      ),
      'INVALID_INPUT',
    );

    expect(openai.transcriptionRequests).toHaveLength(0);
    expect(openai.requests).toHaveLength(0);
    expect(await progressRows(card.id)).toEqual(before);
  });
});
