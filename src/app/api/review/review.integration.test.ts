// The review endpoints against PostgreSQL (.docs/design/rules.md, 间隔复习 and 并发和多设备): the
// counts; which question comes next in each mode and what it holds; how a right, a wrong and a
// final answer move the round and the due time with the database's time; the Speak transcription
// and homophone pipeline with usage accounting; a repeated submit answered from its receipt; two
// devices answering the same question at once; a question that is not open; a card deleted or
// replaced meanwhile; and archiving once all three modes complete.
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { signInAsMember } from '../../../features/account/testing.ts';
import {
  AUDIO_CONTENT_TYPE,
  audioAssets,
  normalizeSpeechText,
  speechCacheKey,
} from '../../../features/audio/index.ts';
import { openAiDouble, stubOpenAiEnv } from '../../../features/lookup/testing.ts';
import { speakAnswerResult, submitAnswerResult } from '../../../features/review/index.ts';
import { insertReviewCard, minutesFromNow, uniqueWord } from '../../../features/review/testing.ts';
import { usageRecords } from '../../../features/usage/index.ts';
import { translationSets, vocabularyCards } from '../../../features/vocabulary/index.ts';
import { cardRows, setProgress } from '../../../features/vocabulary/testing.ts';
import { expectApiError, readSuccess } from '../../../lib/api/testing.ts';
import { speechConfig, speechVersionOf } from '../../../lib/config/speech-config.ts';
import { closeDatabase, getDatabase } from '../../../lib/db/client.ts';
import { operationReceipts } from '../../../lib/db/schema.ts';
import {
  IMMUTABLE_AUDIO_CACHE_CONTROL,
  objectStorageFromEnv,
} from '../../../lib/storage/object-storage.ts';
import { GET as listCards } from '../vocabulary/route.ts';
import {
  choice,
  nextRequest,
  readCounts,
  readNext,
  readSpeak,
  readSubmit,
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

const openai = openAiDouble({
  defaults: {
    homophone_check: (data) => {
      const acceptable = Array.isArray(data.acceptable) ? (data.acceptable as unknown[]) : [];
      const bestCandidate =
        acceptable
          .find((form): form is string => typeof form === 'string' && form.trim().length > 0)
          ?.trim() ?? 'target';
      return {
        heardIpa: '/ˈdɪfrənt/',
        bestCandidate,
        candidateIpa: '/ˈtɑːrɡɪt/',
        reason: 'different pronunciation',
        match: false,
      };
    },
  },
});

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

const HOUR = 60;
const DAY_MS = 24 * 60 * 60_000;

async function progressOf(cardId: string, mode: string) {
  const { progress } = await cardRows(cardId);
  const row = progress.find((one) => one.mode === mode);
  return { round: row?.round, dueAt: row?.dueAt ?? null };
}

/** How far a time lies from now plus `ms`, in milliseconds. */
function offFrom(time: string | Date | null, ms: number): number {
  return Math.abs(new Date(time ?? 0).getTime() - (Date.now() + ms));
}

async function stateOf(cardId: string, lemma: string): Promise<string[]> {
  const states = [];
  for (const state of ['new', 'ongoing', 'archived']) {
    const response = await listCards(
      new Request(`http://localhost:3000/api/vocabulary?state=${state}&q=${lemma}`),
    );
    const body = (await readSuccess(response)) as { data: { id: string }[] };
    if (body.data.some((card) => card.id === cardId)) {
      states.push(state);
    }
  }
  return states;
}

describe('the review counts', () => {
  it('count due questions and new words of Speak, Spell and Translate', async () => {
    const member = await signInAsMember();
    await insertReviewCard(member.id, {
      progress: {
        spell: { round: 2, dueAt: minutesFromNow(-HOUR) },
        speak: { round: 1, dueAt: minutesFromNow(-HOUR) },
      },
    });
    await insertReviewCard(member.id);
    await insertReviewCard(member.id, {
      progress: {
        spell: { round: 3, dueAt: minutesFromNow(4 * HOUR) },
        translate: { round: 7, dueAt: null },
      },
    });
    await insertReviewCard(member.id, {
      progress: {
        spell: { round: 0, dueAt: minutesFromNow(10) },
        translate: { round: 1, dueAt: minutesFromNow(-1) },
      },
    });

    expect(await readCounts()).toEqual({
      speak: { due: 1, new: 3 },
      spell: { due: 1, new: 1 },
      translate: { due: 1, new: 2 },
    });
  });

  it('are zero for an empty vocabulary', async () => {
    await signInAsMember();

    expect(await readCounts()).toEqual({
      speak: { due: 0, new: 0 },
      spell: { due: 0, new: 0 },
      translate: { due: 0, new: 0 },
    });
  });
});

describe('the next question', () => {
  it('is the earliest due card first, then the oldest new word', async () => {
    const member = await signInAsMember();
    const older = await insertReviewCard(member.id, { createdAt: new Date('2026-01-01') });
    const newer = await insertReviewCard(member.id, { createdAt: new Date('2026-02-01') });
    const later = await insertReviewCard(member.id, {
      progress: { spell: { round: 1, dueAt: minutesFromNow(-10) } },
    });
    const earlier = await insertReviewCard(member.id, {
      progress: { spell: { round: 4, dueAt: minutesFromNow(-3 * HOUR) } },
    });

    const order = [];
    for (let index = 0; index < 4; index += 1) {
      const { question } = await readNext('spell');
      order.push(question?.cardId);
      await readSubmit(spelling(question?.cardId ?? '', 'wrong'));
    }

    expect(order).toEqual([earlier.id, later.id, older.id, newer.id]);
  });

  it('asks Spell with the meaning, the part of speech and the examples around a gap', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'run',
      pos: 'verb',
      meaningZh: '跑；奔跑',
      acceptedForms: ['run', 'ran', 'running'],
      examples: ['She ran home and kept running.', 'They run every morning before work.'],
      progress: { spell: { round: 2, dueAt: minutesFromNow(-1) } },
    });

    const { question, nextDueAt } = await readNext('spell');

    expect(nextDueAt).toBeNull();
    expect(question).toEqual({
      cardId: card.id,
      mode: 'spell',
      nextRound: 3,
      pos: 'verb',
      meaningZh: '跑；奔跑',
      examples: [
        {
          id: card.examples[0].id,
          segments: [
            { start: 0, text: 'She ' },
            { gap: true },
            { start: 7, text: ' home and kept ' },
            { gap: true },
            { start: 29, text: '.' },
          ],
        },
        {
          id: card.examples[1].id,
          segments: [
            { start: 0, text: 'They ' },
            { gap: true },
            { start: 8, text: ' every morning before work.' },
          ],
        },
      ],
    });
    expect(JSON.stringify(question)).not.toMatch(/\b(run|ran|running)\b/i);
  });

  it('asks Speak with the meaning, the part of speech and the examples around a gap', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'currant',
      pos: 'noun',
      meaningZh: '醋栗；无核小葡萄干',
      acceptedForms: ['currant', 'currants'],
      examples: [
        'She sprinkled dried currants over the warm oatmeal.',
        'A tart currant sauce balances the rich roast duck.',
      ],
      progress: { speak: { round: 3, dueAt: minutesFromNow(-1) } },
    });

    const { question, nextDueAt } = await readNext('speak');

    expect(nextDueAt).toBeNull();
    expect(question).toEqual({
      cardId: card.id,
      mode: 'speak',
      nextRound: 4,
      pos: 'noun',
      meaningZh: '醋栗；无核小葡萄干',
      examples: [
        {
          id: card.examples[0].id,
          segments: [
            { start: 0, text: 'She sprinkled dried ' },
            { gap: true },
            { start: 28, text: ' over the warm oatmeal.' },
          ],
        },
        {
          id: card.examples[1].id,
          segments: [
            { start: 0, text: 'A tart ' },
            { gap: true },
            { start: 14, text: ' sauce balances the rich roast duck.' },
          ],
        },
      ],
    });
    const serialized = JSON.stringify(question);
    expect(serialized).not.toMatch(/currant|http|speech\//i);
    expect(serialized).not.toContain('exampleIds');
  });

  it('asks Translate with the lemma, the examples and the options in their order', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id);

    const { question } = await readNext('translate');

    expect(question).toEqual({
      cardId: card.id,
      mode: 'translate',
      nextRound: 1,
      lemma: card.lemma,
      pos: 'adjective',
      examples: card.examples.map((example) => ({ id: example.id, text: example.text })),
      options: card.options,
    });
    expect(JSON.stringify(question)).not.toContain('correct');
  });

  it('is none, with when the next falls due, when nothing can be asked', async () => {
    const member = await signInAsMember();
    await insertReviewCard(member.id, {
      progress: { spell: { round: 3, dueAt: minutesFromNow(4 * HOUR) } },
    });
    await insertReviewCard(member.id, {
      progress: { spell: { round: 1, dueAt: minutesFromNow(2 * HOUR) } },
    });
    await insertReviewCard(member.id, { progress: { spell: { round: 7, dueAt: null } } });

    const { question, nextDueAt } = await readNext('spell');

    expect(question).toBeNull();
    expect(offFrom(nextDueAt, 2 * HOUR * 60_000)).toBeLessThan(60_000);
  });

  it('is none with no next due time when every mode is complete or the vocabulary empty', async () => {
    const member = await signInAsMember();

    expect(await readNext('translate')).toEqual({ question: null, nextDueAt: null });
    await insertReviewCard(member.id, { progress: { translate: { round: 7, dueAt: null } } });
    expect(await readNext('translate')).toEqual({ question: null, nextDueAt: null });
  });

  it('refuses another mode', async () => {
    await signInAsMember();

    await expectApiError(await nextRequest('mode=listen'), 'INVALID_INPUT');
    await expectApiError(await nextRequest(''), 'INVALID_INPUT');
  });
});

describe('submitting an answer', () => {
  it('moves a right Spell answer one round on with its wait', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'Resilient',
      acceptedForms: ['Resilient', 'resiliently'],
      progress: { spell: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });

    const result = await readSubmit(spelling(card.id, '  resilient '));

    expect(result).toMatchObject({ result: 'correct', answer: 'Resilient', round: 3 });
    expect(offFrom(result.dueAt, 4 * DAY_MS)).toBeLessThan(60_000);
    const progress = await progressOf(card.id, 'spell');
    expect(progress.round).toBe(3);
    expect(progress.dueAt?.toISOString()).toBe(result.dueAt);
    expect(await readCounts()).toEqual({
      speak: { due: 0, new: 1 },
      spell: { due: 0, new: 0 },
      translate: { due: 0, new: 1 },
    });
  });

  it('moves a wrong answer one round back and asks again in 10 minutes', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'resilient',
      progress: { spell: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });

    const result = await readSubmit(spelling(card.id, 'resiliant'));

    expect(result).toMatchObject({ result: 'incorrect', answer: 'resilient', round: 1 });
    expect(offFrom(result.dueAt, 10 * 60_000)).toBeLessThan(60_000);
    expect((await readNext('spell')).question).toBeNull();
  });

  it('keeps a new word at round 0 after a wrong answer, no longer new', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id);

    const result = await readSubmit(choice(card.id, card.options[0].id));

    expect(result).toMatchObject({ result: 'incorrect', answer: card.meaningZh, round: 0 });
    expect(await readCounts()).toMatchObject({ translate: { due: 0, new: 0 } });
    expect(await stateOf(card.id, card.lemma)).toEqual(['ongoing']);
  });

  it('judges a Translate answer by the chosen option', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id);

    const result = await readSubmit(choice(card.id, card.correctOptionId));

    expect(result).toMatchObject({ result: 'correct', answer: card.meaningZh, round: 1 });
    expect(offFrom(result.dueAt, DAY_MS)).toBeLessThan(60_000);
  });

  it('completes the mode with the right answer at round 6', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      progress: { translate: { round: 6, dueAt: minutesFromNow(-1) } },
    });

    const result = await readSubmit(choice(card.id, card.correctOptionId));

    expect(result).toMatchObject({ result: 'correct', round: 7, dueAt: null });
    expect(await progressOf(card.id, 'translate')).toEqual({ round: 7, dueAt: null });
  });

  it('refuses a question not due yet or complete with CONFLICT and changes nothing', async () => {
    const member = await signInAsMember();
    const later = minutesFromNow(HOUR);
    const card = await insertReviewCard(member.id, {
      progress: { spell: { round: 3, dueAt: later }, translate: { round: 7, dueAt: null } },
    });

    await expectApiError(await submitRequest(spelling(card.id, card.lemma)), 'CONFLICT');
    await expectApiError(await submitRequest(choice(card.id, card.correctOptionId)), 'CONFLICT');
    expect(await progressOf(card.id, 'spell')).toEqual({ round: 3, dueAt: later });
    expect(await progressOf(card.id, 'translate')).toEqual({ round: 7, dueAt: null });
  });

  it('answers a repeated submit from its receipt and moves the round once', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      progress: { spell: { round: 1, dueAt: minutesFromNow(-1) } },
    });
    const body = spelling(card.id, card.lemma);

    const first = await readSubmit(body);
    const again = await readSubmit(body);

    expect(again).toEqual(first);
    expect((await progressOf(card.id, 'spell')).round).toBe(2);
    await expectApiError(
      await submitRequest({ ...body, answer: { text: 'other' } }),
      'OPERATION_MISMATCH',
    );
  });

  it('lets one of two devices answering at once move the round; the other gets CONFLICT', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      progress: { spell: { round: 4, dueAt: minutesFromNow(-1) } },
    });

    const responses = await Promise.all([
      submitRequest(spelling(card.id, card.lemma)),
      submitRequest(spelling(card.id, 'wrong')),
    ]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const round = (await progressOf(card.id, 'spell')).round;
    expect([3, 5]).toContain(round);
  });

  it('answers a deleted card with 404', async () => {
    await signInAsMember();

    const response = await submitRequest(spelling(randomUUID(), 'resilient'));

    await expectApiError(response, 'NOT_FOUND');
  });

  it('answers an option the card no longer has with CONFLICT', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id);

    await expectApiError(await submitRequest(choice(card.id, randomUUID())), 'CONFLICT');
    expect(await progressOf(card.id, 'translate')).toEqual({ round: 0, dueAt: null });
  });

  it('marks an empty or blank Spell submission incorrect and reschedules in 10 minutes', async () => {
    const member = await signInAsMember();
    const dueCard = await insertReviewCard(member.id, {
      lemma: 'resilient',
      progress: { spell: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });
    const blankCard = await insertReviewCard(member.id, {
      lemma: 'currant',
      progress: { spell: { round: 3, dueAt: minutesFromNow(-HOUR) } },
    });
    const newCard = await insertReviewCard(member.id, {
      lemma: 'ephemeral',
      progress: { spell: { round: 0, dueAt: null } },
    });

    const emptyResult = await readSubmit(spelling(dueCard.id, ''));
    expect(emptyResult).toMatchObject({ result: 'incorrect', answer: 'resilient', round: 1 });
    expect(offFrom(emptyResult.dueAt, 10 * 60_000)).toBeLessThan(60_000);
    const dueProgress = await progressOf(dueCard.id, 'spell');
    expect(dueProgress.round).toBe(1);
    expect(dueProgress.dueAt?.toISOString()).toBe(emptyResult.dueAt);

    const blankResult = await readSubmit(spelling(blankCard.id, '   '));
    expect(blankResult).toMatchObject({ result: 'incorrect', answer: 'currant', round: 2 });
    expect(offFrom(blankResult.dueAt, 10 * 60_000)).toBeLessThan(60_000);
    const blankProgress = await progressOf(blankCard.id, 'spell');
    expect(blankProgress.round).toBe(2);
    expect(blankProgress.dueAt?.toISOString()).toBe(blankResult.dueAt);

    const newResult = await readSubmit(spelling(newCard.id, ''));
    expect(newResult).toMatchObject({ result: 'incorrect', answer: 'ephemeral', round: 0 });
    expect(offFrom(newResult.dueAt, 10 * 60_000)).toBeLessThan(60_000);
    const newProgress = await progressOf(newCard.id, 'spell');
    expect(newProgress.round).toBe(0);
    expect(newProgress.dueAt?.toISOString()).toBe(newResult.dueAt);
    expect(await readCounts()).toMatchObject({ spell: { due: 0, new: 0 } });
    expect(await stateOf(newCard.id, newCard.lemma)).toEqual(['ongoing']);
  });

  it('replays an empty or blank Spell submission by operationId and rejects mismatched reuse', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'resilient',
      progress: { spell: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });
    const blankCard = await insertReviewCard(member.id, {
      lemma: 'currant',
      progress: { spell: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });

    const emptyBody = spelling(card.id, '');
    const firstEmpty = await readSubmit(emptyBody);
    const replayEmpty = await readSubmit(emptyBody);

    expect(replayEmpty).toEqual(firstEmpty);
    expect((await progressOf(card.id, 'spell')).round).toBe(1);
    await expectApiError(
      await submitRequest({ ...emptyBody, answer: { text: 'resilient' } }),
      'OPERATION_MISMATCH',
    );
    await expectApiError(
      await submitRequest({ ...emptyBody, answer: { text: '   ' } }),
      'OPERATION_MISMATCH',
    );

    const blankBody = spelling(blankCard.id, '   ');
    const firstBlank = await readSubmit(blankBody);
    const replayBlank = await readSubmit(blankBody);

    expect(replayBlank).toEqual(firstBlank);
    expect((await progressOf(blankCard.id, 'spell')).round).toBe(1);
    await expectApiError(
      await submitRequest({ ...blankBody, answer: { text: '' } }),
      'OPERATION_MISMATCH',
    );
  });

  it('refuses an empty or blank Spell submission for a missing, not-due or complete card', async () => {
    const member = await signInAsMember();
    const later = minutesFromNow(HOUR);
    const notDue = await insertReviewCard(member.id, {
      progress: { spell: { round: 3, dueAt: later } },
    });
    const complete = await insertReviewCard(member.id, {
      progress: { spell: { round: 7, dueAt: null } },
    });

    await expectApiError(await submitRequest(spelling(randomUUID(), '')), 'NOT_FOUND');
    await expectApiError(await submitRequest(spelling(randomUUID(), '   ')), 'NOT_FOUND');
    await expectApiError(await submitRequest(spelling(notDue.id, '')), 'CONFLICT');
    await expectApiError(await submitRequest(spelling(notDue.id, '   ')), 'CONFLICT');
    await expectApiError(await submitRequest(spelling(complete.id, '')), 'CONFLICT');
    await expectApiError(await submitRequest(spelling(complete.id, '   ')), 'CONFLICT');
    expect(await progressOf(notDue.id, 'spell')).toEqual({ round: 3, dueAt: later });
    expect(await progressOf(complete.id, 'spell')).toEqual({ round: 7, dueAt: null });
  });

  it('marks an empty Translate submission incorrect and reschedules in 10 minutes', async () => {
    const member = await signInAsMember();
    const dueCard = await insertReviewCard(member.id, {
      lemma: 'resilient',
      meaningZh: '有适应力的；能迅速恢复的',
      progress: { translate: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });
    const newCard = await insertReviewCard(member.id, {
      lemma: 'ephemeral',
      meaningZh: '短暂的；转瞬即逝的',
      progress: { translate: { round: 0, dueAt: null } },
    });

    const dueResult = await readSubmit(choice(dueCard.id, null));
    expect(dueResult).toMatchObject({
      result: 'incorrect',
      answer: dueCard.meaningZh,
      round: 1,
    });
    expect(offFrom(dueResult.dueAt, 10 * 60_000)).toBeLessThan(60_000);
    const dueProgress = await progressOf(dueCard.id, 'translate');
    expect(dueProgress.round).toBe(1);
    expect(dueProgress.dueAt?.toISOString()).toBe(dueResult.dueAt);

    const newResult = await readSubmit(choice(newCard.id, null));
    expect(newResult).toMatchObject({
      result: 'incorrect',
      answer: newCard.meaningZh,
      round: 0,
    });
    expect(offFrom(newResult.dueAt, 10 * 60_000)).toBeLessThan(60_000);
    const newProgress = await progressOf(newCard.id, 'translate');
    expect(newProgress.round).toBe(0);
    expect(newProgress.dueAt?.toISOString()).toBe(newResult.dueAt);
    expect(await readCounts()).toMatchObject({ translate: { due: 0, new: 0 } });
    expect(await stateOf(newCard.id, newCard.lemma)).toEqual(['ongoing']);
  });

  it('replays an empty Translate submission by operationId and rejects mismatched reuse', async () => {
    const member = await signInAsMember();
    const emptyCard = await insertReviewCard(member.id, {
      progress: { translate: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });
    const optionCard = await insertReviewCard(member.id, {
      progress: { translate: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });

    const emptyOp = randomUUID();
    const firstEmpty = await readSubmit(choice(emptyCard.id, null, emptyOp));
    const replayEmpty = await readSubmit(choice(emptyCard.id, null, emptyOp));

    expect(replayEmpty).toEqual(firstEmpty);
    expect((await progressOf(emptyCard.id, 'translate')).round).toBe(1);
    await expectApiError(
      await submitRequest(choice(emptyCard.id, emptyCard.correctOptionId, emptyOp)),
      'OPERATION_MISMATCH',
    );
    await expectApiError(
      await submitRequest(choice(emptyCard.id, emptyCard.options[0].id, emptyOp)),
      'OPERATION_MISMATCH',
    );

    const optionOp = randomUUID();
    const firstOption = await readSubmit(
      choice(optionCard.id, optionCard.correctOptionId, optionOp),
    );
    const replayUpper = await readSubmit(
      choice(optionCard.id, optionCard.correctOptionId.toUpperCase(), optionOp),
    );

    expect(replayUpper).toEqual(firstOption);
    expect((await progressOf(optionCard.id, 'translate')).round).toBe(3);
    await expectApiError(
      await submitRequest(choice(optionCard.id, null, optionOp)),
      'OPERATION_MISMATCH',
    );
  });

  it('refuses an empty Translate submission for a missing, not-due or complete card', async () => {
    const member = await signInAsMember();
    const later = minutesFromNow(HOUR);
    const notDue = await insertReviewCard(member.id, {
      progress: { translate: { round: 3, dueAt: later } },
    });
    const complete = await insertReviewCard(member.id, {
      progress: { translate: { round: 7, dueAt: null } },
    });
    const skippedTranslate = await insertReviewCard(member.id, {
      progress: { translate: { round: 7, dueAt: null } },
    });
    await getDatabase()
      .delete(translationSets)
      .where(eq(translationSets.cardId, skippedTranslate.id));

    await expectApiError(await submitRequest(choice(randomUUID(), null)), 'NOT_FOUND');
    await expectApiError(await submitRequest(choice(notDue.id, null)), 'CONFLICT');
    await expectApiError(await submitRequest(choice(complete.id, null)), 'CONFLICT');
    await expectApiError(await submitRequest(choice(skippedTranslate.id, null)), 'CONFLICT');
    expect(await progressOf(notDue.id, 'translate')).toEqual({ round: 3, dueAt: later });
    expect(await progressOf(complete.id, 'translate')).toEqual({ round: 7, dueAt: null });
    expect(await progressOf(skippedTranslate.id, 'translate')).toEqual({ round: 7, dueAt: null });
  });

  it('lets one of two concurrent empty Translate submissions move the round; the other gets CONFLICT', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      progress: { translate: { round: 3, dueAt: minutesFromNow(-1) } },
    });

    const responses = await Promise.all([
      submitRequest(choice(card.id, null)),
      submitRequest(choice(card.id, null)),
    ]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect((await progressOf(card.id, 'translate')).round).toBe(2);
  });
});

describe('submitting a Speak recording', () => {
  async function cardUsage(cardId: string) {
    return getDatabase().select().from(usageRecords).where(eq(usageRecords.resourceId, cardId));
  }

  async function receiptCount(ownerId: string) {
    return (
      await getDatabase()
        .select()
        .from(operationReceipts)
        .where(eq(operationReceipts.ownerId, ownerId))
    ).length;
  }

  it('advances round on exact transcription match without calling homophone check', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'resilient',
      acceptedForms: ['resilient'],
      progress: { speak: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });
    openai.answerNextTranscription({ text: 'Resilient!', languages: ['en'], seconds: 1.8 });

    const result = await readSpeak(speakMultipart(card.id, { bytes: new Uint8Array([1, 2, 3]) }));

    expect(result).toMatchObject({ result: 'correct', answer: 'resilient', round: 3 });
    expect(result.result === 'correct' ? offFrom(result.dueAt, 4 * DAY_MS) : Infinity).toBeLessThan(
      60_000,
    );
    expect((await progressOf(card.id, 'speak')).round).toBe(3);
    expect(openai.transcriptionRequests).toHaveLength(1);
    expect(openai.requests).toHaveLength(0);
    const usage = await cardUsage(card.id);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      kind: 'speak_transcribe',
      status: 'succeeded',
      audioMs: 1800,
      byteCount: 3,
    });
    expect(usage[0].estimatedCost).not.toBeNull();
    expect(usage[0].priceVersion).not.toBeNull();
  });

  it('judges a homophone via gpt-6-luna and records both usage rows', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'currant',
      acceptedForms: ['currant'],
      progress: { speak: { round: 0, dueAt: null } },
    });
    openai.answerNextTranscription({ text: 'Current.', languages: ['en'], seconds: 1.2 });
    openai.answerNext({
      output: {
        heardIpa: '/ˈkɜːrənt/',
        bestCandidate: 'currant',
        candidateIpa: '/ˈkɜːrənt/',
        reason: 'Exact homophone in US and UK English.',
        match: true,
      },
    });

    const result = await readSpeak(speakMultipart(card.id));

    expect(result).toMatchObject({ result: 'correct', answer: 'currant', round: 1 });
    expect((await progressOf(card.id, 'speak')).round).toBe(1);
    expect(openai.transcriptionRequests).toHaveLength(1);
    expect(openai.requests).toHaveLength(1);
    const usage = await cardUsage(card.id);
    expect(usage.map((row) => row.kind).sort()).toEqual(['speak_homophone', 'speak_transcribe']);
  });

  it('steps round back on wrong transcription after homophone check rejects', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'sheep',
      acceptedForms: ['sheep'],
      progress: { speak: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });
    openai.answerNextTranscription({ text: 'Ship.', languages: ['en'], seconds: 1 });
    openai.answerNext({
      output: {
        heardIpa: '/ʃɪp/',
        bestCandidate: 'sheep',
        candidateIpa: '/ʃiːp/',
        reason: 'Minimal pair with different vowel.',
        match: false,
      },
    });

    const result = await readSpeak(speakMultipart(card.id));

    expect(result).toMatchObject({ result: 'incorrect', answer: 'sheep', round: 1 });
    expect(
      result.result === 'incorrect' ? offFrom(result.dueAt, 10 * 60_000) : Infinity,
    ).toBeLessThan(60_000);
    expect((await progressOf(card.id, 'speak')).round).toBe(1);
  });

  it('rejects a very long rambling transcript as incorrect without calling homophone check', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'resilient',
      acceptedForms: ['resilient'],
      progress: { speak: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });
    openai.answerNextTranscription({
      text: 'I forgot the word so I will just keep talking about unrelated things for a long time instead of saying the target word.',
      languages: ['en'],
      seconds: 4.2,
    });

    const result = await readSpeak(speakMultipart(card.id));

    expect(result).toMatchObject({ result: 'incorrect', answer: 'resilient', round: 1 });
    expect((await progressOf(card.id, 'speak')).round).toBe(1);
    expect(openai.transcriptionRequests).toHaveLength(1);
    expect(openai.requests).toHaveLength(0);
    const usage = await cardUsage(card.id);
    expect(usage).toHaveLength(1);
    expect(usage[0].kind).toBe('speak_transcribe');
  });

  it('sends the current lemma first and then the member’s due Speak lemmas as the transcription prompt', async () => {
    const member = await signInAsMember();
    const current = await insertReviewCard(member.id, {
      lemma: 'fall ill',
      acceptedForms: ['fall ill', 'falls ill'],
      progress: { speak: { round: 2, dueAt: minutesFromNow(-2 * HOUR) } },
    });
    const second = await insertReviewCard(member.id, {
      lemma: 'attain',
      acceptedForms: ['attain', 'attained'],
      progress: { speak: { round: 1, dueAt: minutesFromNow(-HOUR) } },
    });
    await insertReviewCard(member.id, {
      lemma: 'notdue',
      progress: { speak: { round: 1, dueAt: minutesFromNow(HOUR) } },
    });
    openai.answerNextTranscription({ text: 'Fall ill.', languages: ['en'], seconds: 1 });

    const result = await readSpeak(speakMultipart(second.id));

    expect(result).toMatchObject({ result: 'incorrect', answer: 'attain' });
    expect(openai.transcriptionRequests).toHaveLength(1);
    expect(openai.transcriptionRequests[0].prompt).toBe('Vocabulary: attain, fall ill');
    expect(openai.transcriptionRequests[0].prompt).not.toContain('falls ill');
    expect(current.lemma).toBe('fall ill');
  });

  it('returns invalid when every segment is probably silent, even with text and languages', async () => {
    const member = await signInAsMember();
    const dueAt = minutesFromNow(-HOUR);
    const card = await insertReviewCard(member.id, {
      progress: { speak: { round: 3, dueAt } },
    });
    openai.answerNextTranscription(
      { text: 'Thank you for watching.', languages: ['en'], noSpeechProbs: [0.9, 0.6], seconds: 1 },
      { text: card.lemma, languages: ['en'], noSpeechProbs: [0.9, 0.1], seconds: 1 },
    );

    expect(await readSpeak(speakMultipart(card.id))).toEqual({ result: 'invalid' });
    expect(await progressOf(card.id, 'speak')).toEqual({ round: 3, dueAt });
    expect(await readSpeak(speakMultipart(card.id))).toMatchObject({ result: 'correct' });
  });

  it('judges a transcription without languages or segments by its text', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      progress: { speak: { round: 3, dueAt: minutesFromNow(-HOUR) } },
    });
    openai.answerNextTranscription({ text: card.lemma, seconds: null });

    expect(await readSpeak(speakMultipart(card.id))).toMatchObject({ result: 'correct' });
    const usage = await cardUsage(card.id);
    expect(usage[0].audioMs).toBeNull();
    expect(usage[0].estimatedCost).toBeNull();
  });

  it('returns invalid for blank text or empty languages, leaving progress and receipts untouched', async () => {
    const member = await signInAsMember();
    const dueAt = minutesFromNow(-HOUR);
    const card = await insertReviewCard(member.id, {
      progress: { speak: { round: 3, dueAt } },
    });
    openai.answerNextTranscription(
      { text: '   ... ', languages: ['en'], seconds: 1 },
      { text: 'uh', languages: [], seconds: 1 },
    );

    expect(await readSpeak(speakMultipart(card.id))).toEqual({ result: 'invalid' });
    expect(await readSpeak(speakMultipart(card.id))).toEqual({ result: 'invalid' });
    expect(await progressOf(card.id, 'speak')).toEqual({ round: 3, dueAt });
    expect(await receiptCount(member.id)).toBe(0);
    expect(openai.requests).toHaveLength(0);
    const usage = await cardUsage(card.id);
    expect(usage).toHaveLength(2);
    expect(usage.every((row) => row.kind === 'speak_transcribe')).toBe(true);
  });

  it('leaves audio_ms, estimated_cost and price_version null when duration is unknown', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'resilient',
      acceptedForms: ['resilient'],
    });
    openai.answerNextTranscription({ text: 'resilient', languages: ['en'], seconds: null });

    await readSpeak(speakMultipart(card.id));

    const [usage] = await cardUsage(card.id);
    expect(usage.kind).toBe('speak_transcribe');
    expect(usage.audioMs).toBeNull();
    expect(usage.estimatedCost).toBeNull();
    expect(usage.priceVersion).toBeNull();
  });

  it('replays cached result for the same operationId without calling OpenAI, and rejects mismatch', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'resilient',
      acceptedForms: ['resilient'],
    });
    const operationId = randomUUID();
    const bytes = new Uint8Array([9, 8, 7, 6]);
    openai.answerNextTranscription({ text: 'resilient', languages: ['en'], seconds: 1.5 });

    const first = await readSpeak(speakMultipart(card.id, { operationId, bytes }));
    const replay = await readSpeak(speakMultipart(card.id, { operationId, bytes }));

    expect(replay).toEqual(first);
    expect(first).toMatchObject({
      examples: card.examples.map((example) => ({ id: example.id, text: example.text })),
    });
    expect(openai.transcriptionRequests).toHaveLength(1);
    expect((await progressOf(card.id, 'speak')).round).toBe(1);

    await expectApiError(
      await speakUploadRequest(
        speakMultipart(card.id, { operationId, bytes: new Uint8Array([1, 1, 1, 1]) }),
      ),
      'OPERATION_MISMATCH',
    );
    expect(openai.transcriptionRequests).toHaveLength(1);
  });

  it('rejects a second concurrent or duplicate Speak submit with CONFLICT and moves round once', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'resilient',
      acceptedForms: ['resilient'],
      progress: { speak: { round: 4, dueAt: minutesFromNow(-1) } },
    });
    openai.answerNextTranscription(
      { delayMs: 40, then: { text: 'resilient', languages: ['en'], seconds: 1 } },
      { delayMs: 40, then: { text: 'resilient', languages: ['en'], seconds: 1 } },
    );

    const responses = await Promise.all([
      speakUploadRequest(speakMultipart(card.id)),
      speakUploadRequest(speakMultipart(card.id)),
    ]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect((await progressOf(card.id, 'speak')).round).toBe(5);
  });

  it('returns 503 UNAVAILABLE on OpenAI outage and leaves progress unchanged', async () => {
    const member = await signInAsMember();
    const dueAt = minutesFromNow(-HOUR);
    const card = await insertReviewCard(member.id, {
      progress: { speak: { round: 2, dueAt } },
    });
    openai.answerNextTranscription({ status: 503 }, { status: 503 });

    await expectApiError(await speakUploadRequest(speakMultipart(card.id)), 'UNAVAILABLE');
    expect(await progressOf(card.id, 'speak')).toEqual({ round: 2, dueAt });
    expect(await receiptCount(member.id)).toBe(0);
  });

  it('uses vocabulary-prompted transcription and an IPA-first strict homophone schema with multi-form matching rules', async () => {
    const member = await signInAsMember();
    const phishingCard = await insertReviewCard(member.id, {
      lemma: 'phishing-resistant',
      acceptedForms: ['phishing-resistant'],
      progress: { speak: { round: 0, dueAt: null } },
    });
    const currantCard = await insertReviewCard(member.id, {
      lemma: 'currant',
      acceptedForms: ['currant', 'currants'],
      progress: { speak: { round: 0, dueAt: null } },
    });
    openai.answerNextTranscription(
      { text: 'Fishing resistant.', languages: ['en'], seconds: 1.4 },
      { text: 'Current.', languages: ['en'], seconds: 1.1 },
    );
    openai.answerNext(
      {
        output: {
          heardIpa: '/ˈfɪʃɪŋ rɪˈzɪstənt/',
          bestCandidate: 'phishing-resistant',
          candidateIpa: '/ˈfɪʃɪŋ rɪˈzɪstənt/',
          reason: 'ph is pronounced /f/, so both phrases share the exact same pronunciation.',
          match: true,
        },
      },
      {
        output: {
          heardIpa: '/ˈkɜːrənt/',
          bestCandidate: 'currant',
          candidateIpa: '/ˈkɜːrənt/',
          reason: 'Matches the singular acceptable form currant identically.',
          match: true,
        },
      },
    );

    const phishingResult = await readSpeak(speakMultipart(phishingCard.id));
    const currantResult = await readSpeak(speakMultipart(currantCard.id));

    expect(phishingResult).toMatchObject({ result: 'correct', answer: 'phishing-resistant' });
    expect(currantResult).toMatchObject({ result: 'correct', answer: 'currant' });
    expect(openai.transcriptionRequests).toHaveLength(2);
    for (const transcriptionRequest of openai.transcriptionRequests) {
      expect(transcriptionRequest.fieldNames).toEqual([
        'file',
        'language',
        'model',
        'prompt',
        'response_format',
      ]);
      expect(transcriptionRequest.model).toBe('whisper-1');
      expect(transcriptionRequest.responseFormat).toBe('verbose_json');
      expect(transcriptionRequest.prompt).toMatch(/^Vocabulary: /u);
    }

    const homophoneRequest = openai.requests[0];
    expect(homophoneRequest).toBeDefined();
    expect(homophoneRequest.model).toBe('gpt-6-luna');
    expect(homophoneRequest.reasoning).toEqual({ effort: 'low' });
    expect(homophoneRequest.store).toBe(false);
    expect(homophoneRequest.text.format.strict).toBe(true);
    expect(homophoneRequest.text.format.name).toBe('homophone_check');

    const schema = homophoneRequest.text.format.schema as {
      properties: Record<string, unknown>;
      required: string[];
      additionalProperties: boolean;
    };
    const expectedFieldOrder = ['heardIpa', 'bestCandidate', 'candidateIpa', 'reason', 'match'];
    expect(Object.keys(schema.properties)).toEqual(expectedFieldOrder);
    expect(schema.required).toEqual(expectedFieldOrder);
    expect(schema.additionalProperties).toBe(false);

    const instructions = homophoneRequest.instructions.toLowerCase();
    expect(instructions).toContain('ipa');
    expect(instructions).toContain('heardipa');
    expect(instructions).toContain('bestcandidate');
    expect(instructions).toContain('candidateipa');
    expect(instructions).toMatch(/any one|single|at least one/);
    expect(instructions).toMatch(/other entries|other forms|another entry|another form/);
  });

  it('rejects a 2-field homophone answer missing IPA fields and triggers semantic repair', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'phishing-resistant',
      acceptedForms: ['phishing-resistant'],
      progress: { speak: { round: 0, dueAt: null } },
    });
    openai.answerNextTranscription({
      text: 'Fishing resistant.',
      languages: ['en'],
      seconds: 1.4,
    });
    openai.answerNext(
      { output: { match: false, reason: 'different pronunciation' } },
      {
        output: {
          heardIpa: '/ˈfɪʃɪŋ rɪˈzɪstənt/',
          bestCandidate: 'phishing-resistant',
          candidateIpa: '/ˈfɪʃɪŋ rɪˈzɪstənt/',
          reason: 'Same pronunciation.',
          match: true,
        },
      },
    );

    const result = await readSpeak(speakMultipart(card.id));

    expect(result).toMatchObject({ result: 'correct', answer: 'phishing-resistant' });
    expect(openai.requests).toHaveLength(2);
  });

  it('passes exact Obligation match without Stage 2 and rejects Application via Stage 2', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'obligation',
      pos: 'noun',
      meaningZh: '义务；责任',
      acceptedForms: ['obligation', 'obligations'],
      progress: { speak: { round: 0, dueAt: null } },
    });
    openai.answerNextTranscription(
      { text: 'Obligation.', languages: ['en'], seconds: 1.2 },
      { text: 'Application.', languages: ['en'], seconds: 1.3 },
    );
    openai.answerNext({
      output: {
        heardIpa: '/ˌæplɪˈkeɪʃən/',
        bestCandidate: 'obligation',
        candidateIpa: '/ˌɑːblɪˈɡeɪʃən/',
        reason: 'Different initial vowel and medial consonants.',
        match: false,
      },
    });

    const exactResult = await readSpeak(speakMultipart(card.id));

    expect(exactResult).toMatchObject({ result: 'correct', answer: 'obligation', round: 1 });
    expect(openai.transcriptionRequests).toHaveLength(1);
    expect(openai.requests).toHaveLength(0);

    await setProgress(member.id, card.id, 'speak', 2, minutesFromNow(-HOUR));
    const mismatchResult = await readSpeak(speakMultipart(card.id));

    expect(mismatchResult).toMatchObject({ result: 'incorrect', answer: 'obligation', round: 1 });
    expect(openai.transcriptionRequests).toHaveLength(2);
    expect(openai.requests).toHaveLength(1);
  });

  it('rejects minimal pairs with vocabulary-prompted transcription', async () => {
    const member = await signInAsMember();
    const phishingCard = await insertReviewCard(member.id, {
      lemma: 'phishing-resistant',
      acceptedForms: ['phishing-resistant'],
      progress: { speak: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });
    const dessertCard = await insertReviewCard(member.id, {
      lemma: 'dessert',
      pos: 'noun',
      meaningZh: '甜点；餐后甜食',
      acceptedForms: ['dessert'],
      progress: { speak: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });
    openai.answerNextTranscription(
      { text: 'Fission resistant.', languages: ['en'], seconds: 1.5 },
      { text: 'Desert.', languages: ['en'], seconds: 1.0 },
    );
    openai.answerNext(
      {
        output: {
          heardIpa: '/ˈfɪʃən rɪˈzɪstənt/',
          bestCandidate: 'phishing-resistant',
          candidateIpa: '/ˈfɪʃɪŋ rɪˈzɪstənt/',
          reason: 'Ends in /ən/ instead of /ɪŋ/.',
          match: false,
        },
      },
      {
        output: {
          heardIpa: '/ˈdezərt/',
          bestCandidate: 'dessert',
          candidateIpa: '/dɪˈzɜːrt/',
          reason: 'Stress and vowel quality differ.',
          match: false,
        },
      },
    );

    const phishingResult = await readSpeak(speakMultipart(phishingCard.id));
    const dessertResult = await readSpeak(speakMultipart(dessertCard.id));

    expect(phishingResult).toMatchObject({
      result: 'incorrect',
      answer: 'phishing-resistant',
      round: 1,
    });
    expect(dessertResult).toMatchObject({ result: 'incorrect', answer: 'dessert', round: 1 });
    expect(openai.transcriptionRequests).toHaveLength(2);
    for (const transcriptionRequest of openai.transcriptionRequests) {
      expect(transcriptionRequest.fieldNames).toEqual([
        'file',
        'language',
        'model',
        'prompt',
        'response_format',
      ]);
      expect(transcriptionRequest.model).toBe('whisper-1');
      expect(transcriptionRequest.responseFormat).toBe('verbose_json');
      expect(transcriptionRequest.prompt).toMatch(/^Vocabulary: /u);
    }
    expect(openai.requests).toHaveLength(2);
  });

  it('fails with 503 UNAVAILABLE and records invalid_output when blank IPA or reason fields fail repair', async () => {
    const member = await signInAsMember();
    const dueAt = minutesFromNow(-HOUR);
    const card = await insertReviewCard(member.id, {
      lemma: 'phishing-resistant',
      acceptedForms: ['phishing-resistant'],
      progress: { speak: { round: 2, dueAt } },
    });
    openai.answerNextTranscription({
      text: 'Fishing resistant.',
      languages: ['en'],
      seconds: 1.4,
    });
    openai.answerNext(
      {
        output: {
          heardIpa: '   ',
          bestCandidate: 'phishing-resistant',
          candidateIpa: '/ˈfɪʃɪŋ rɪˈzɪstənt/',
          reason: 'Same pronunciation.',
          match: true,
        },
      },
      {
        output: {
          heardIpa: '/ˈfɪʃɪŋ rɪˈzɪstənt/',
          bestCandidate: 'phishing-resistant',
          candidateIpa: '/ˈfɪʃɪŋ rɪˈzɪstənt/',
          reason: '   ',
          match: true,
        },
      },
    );

    await expectApiError(await speakUploadRequest(speakMultipart(card.id)), 'UNAVAILABLE');
    expect(openai.requests).toHaveLength(2);
    expect(openai.requests[1].input.at(-1)?.content).toContain('heardIpa must be non-empty');
    expect(await progressOf(card.id, 'speak')).toEqual({ round: 2, dueAt });
    expect(await receiptCount(member.id)).toBe(0);
    const homophoneUsage = (await cardUsage(card.id)).filter(
      (row) => row.kind === 'speak_homophone',
    );
    expect(homophoneUsage.map((row) => [row.status, row.errorCode])).toEqual([
      ['failed', 'invalid_output'],
      ['failed', 'invalid_output'],
    ]);
  });

  it('triggers semantic repair when bestCandidate is not in acceptedForms and uses the repaired answer', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'phishing-resistant',
      acceptedForms: ['phishing-resistant'],
      progress: { speak: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });
    openai.answerNextTranscription({
      text: 'Fishing.',
      languages: ['en'],
      seconds: 1.2,
    });
    openai.answerNext(
      {
        output: {
          heardIpa: '/ˈfɪʃɪŋ/',
          bestCandidate: 'phishing',
          candidateIpa: '/ˈfɪʃɪŋ/',
          reason: 'Same pronunciation.',
          match: true,
        },
      },
      {
        output: {
          heardIpa: '/ˈfɪʃɪŋ/',
          bestCandidate: 'phishing-resistant',
          candidateIpa: '/ˈfɪʃɪŋ rɪˈzɪstənt/',
          reason: 'Missing the second word resistant.',
          match: false,
        },
      },
    );

    const result = await readSpeak(speakMultipart(card.id));

    expect(result).toMatchObject({ result: 'incorrect', answer: 'phishing-resistant', round: 1 });
    expect(openai.requests).toHaveLength(2);
    expect(openai.requests[1].input.at(-1)?.content).toContain(
      'bestCandidate must be one of the entries in acceptable',
    );
  });

  it('marks an empty Speak submission incorrect without calling OpenAI or writing usage', async () => {
    const member = await signInAsMember();
    const dueCard = await insertReviewCard(member.id, {
      lemma: 'resilient',
      progress: { speak: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });
    const newCard = await insertReviewCard(member.id, {
      lemma: 'currant',
      progress: { speak: { round: 0, dueAt: null } },
    });

    const dueResult = await readSpeak(speakMultipart(dueCard.id, { omitAudio: true }));

    expect(dueResult).toMatchObject({ result: 'incorrect', answer: 'resilient', round: 1 });
    expect(
      dueResult.result === 'incorrect' ? offFrom(dueResult.dueAt, 10 * 60_000) : Infinity,
    ).toBeLessThan(60_000);
    const dueProgress = await progressOf(dueCard.id, 'speak');
    expect(dueProgress.round).toBe(1);
    expect(dueProgress.dueAt?.toISOString()).toBe(
      dueResult.result === 'incorrect' ? dueResult.dueAt : null,
    );

    const newResult = await readSpeak(speakMultipart(newCard.id, { omitAudio: true }));

    expect(newResult).toMatchObject({ result: 'incorrect', answer: 'currant', round: 0 });
    expect(
      newResult.result === 'incorrect' ? offFrom(newResult.dueAt, 10 * 60_000) : Infinity,
    ).toBeLessThan(60_000);
    const newProgress = await progressOf(newCard.id, 'speak');
    expect(newProgress.round).toBe(0);
    expect(newProgress.dueAt?.toISOString()).toBe(
      newResult.result === 'incorrect' ? newResult.dueAt : null,
    );
    expect(await readCounts()).toMatchObject({ speak: { due: 0, new: 0 } });
    expect(await stateOf(newCard.id, newCard.lemma)).toEqual(['ongoing']);
    expect(openai.transcriptionRequests).toHaveLength(0);
    expect(openai.requests).toHaveLength(0);
    expect(await cardUsage(dueCard.id)).toHaveLength(0);
    expect(await cardUsage(newCard.id)).toHaveLength(0);
  });

  it('replays an empty Speak submission by operationId and rejects mismatched reuse', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'resilient',
      progress: { speak: { round: 2, dueAt: minutesFromNow(-HOUR) } },
    });
    const otherCard = await insertReviewCard(member.id, {
      lemma: 'currant',
      progress: { speak: { round: 1, dueAt: minutesFromNow(-HOUR) } },
    });
    const emptyOp = randomUUID();

    const first = await readSpeak(
      speakMultipart(card.id, { operationId: emptyOp, omitAudio: true }),
    );
    const replay = await readSpeak(
      speakMultipart(card.id, { operationId: emptyOp, omitAudio: true }),
    );

    expect(replay).toEqual(first);
    expect(first).toMatchObject({
      result: 'incorrect',
      examples: card.examples.map((example) => ({ id: example.id, text: example.text })),
    });
    expect((await progressOf(card.id, 'speak')).round).toBe(1);

    await expectApiError(
      await speakUploadRequest(speakMultipart(card.id, { operationId: emptyOp })),
      'OPERATION_MISMATCH',
    );
    await expectApiError(
      await speakUploadRequest(
        speakMultipart(otherCard.id, { operationId: emptyOp, omitAudio: true }),
      ),
      'OPERATION_MISMATCH',
    );
    expect(openai.transcriptionRequests).toHaveLength(0);
    expect(openai.requests).toHaveLength(0);

    const recordedOp = randomUUID();
    openai.answerNextTranscription({ text: 'currant', languages: ['en'], seconds: 1.1 });
    await readSpeak(speakMultipart(otherCard.id, { operationId: recordedOp }));
    await expectApiError(
      await speakUploadRequest(
        speakMultipart(otherCard.id, { operationId: recordedOp, omitAudio: true }),
      ),
      'OPERATION_MISMATCH',
    );
  });

  it('refuses an empty Speak submission for a not-due, complete or missing card', async () => {
    const member = await signInAsMember();
    const later = minutesFromNow(HOUR);
    const notDue = await insertReviewCard(member.id, {
      progress: { speak: { round: 3, dueAt: later } },
    });
    const complete = await insertReviewCard(member.id, {
      progress: { speak: { round: 7, dueAt: null } },
    });

    await expectApiError(
      await speakUploadRequest(speakMultipart(notDue.id, { omitAudio: true })),
      'CONFLICT',
    );
    await expectApiError(
      await speakUploadRequest(speakMultipart(complete.id, { omitAudio: true })),
      'CONFLICT',
    );
    await expectApiError(
      await speakUploadRequest(speakMultipart(randomUUID(), { omitAudio: true })),
      'NOT_FOUND',
    );
    expect(await progressOf(notDue.id, 'speak')).toEqual({ round: 3, dueAt: later });
    expect(await progressOf(complete.id, 'speak')).toEqual({ round: 7, dueAt: null });
    expect(openai.transcriptionRequests).toHaveLength(0);
    expect(openai.requests).toHaveLength(0);
  });

  it('lets one of two concurrent empty Speak submissions move the round; the other gets CONFLICT', async () => {
    const member = await signInAsMember();
    const card = await insertReviewCard(member.id, {
      lemma: 'resilient',
      progress: { speak: { round: 3, dueAt: minutesFromNow(-1) } },
    });

    const responses = await Promise.all([
      speakUploadRequest(speakMultipart(card.id, { omitAudio: true })),
      speakUploadRequest(speakMultipart(card.id, { omitAudio: true })),
    ]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect((await progressOf(card.id, 'speak')).round).toBe(2);
    expect(openai.transcriptionRequests).toHaveLength(0);
  });
});

describe('archiving', () => {
  it('happens once Speak, Spell and Translate are all complete', async () => {
    const member = await signInAsMember();
    const lemma = uniqueWord();
    const card = await insertReviewCard(member.id, {
      lemma,
      acceptedForms: [lemma],
      progress: {
        speak: { round: 6, dueAt: minutesFromNow(-1) },
        spell: { round: 7, dueAt: null },
        translate: { round: 7, dueAt: null },
      },
    });
    openai.answerNextTranscription({ text: lemma, languages: ['en'], seconds: 1.1 });

    const result = await readSpeak(speakMultipart(card.id));

    expect(result).toMatchObject({ result: 'correct', round: 7, dueAt: null });
    expect(await stateOf(card.id, lemma)).toEqual(['archived']);
  });

  it('does not archive while Speak is not yet complete', async () => {
    const member = await signInAsMember();
    const lemma = uniqueWord();
    const card = await insertReviewCard(member.id, {
      lemma,
      progress: {
        spell: { round: 7, dueAt: null },
        translate: { round: 6, dueAt: minutesFromNow(-1) },
      },
    });
    await setProgress(member.id, card.id, 'speak', 5, minutesFromNow(HOUR));

    await readSubmit(choice(card.id, card.correctOptionId));

    expect(await stateOf(card.id, lemma)).toEqual(['ongoing']);
  });
});

async function seedSpeechAudio(
  text: string,
  options: {
    state?: 'ready' | 'pending' | 'retiring';
    durationMs?: number;
    bytes?: Uint8Array;
  } = {},
) {
  const db = getDatabase();
  const version = speechVersionOf(speechConfig);
  const state = options.state ?? 'ready';
  const id = randomUUID();
  const objectKey = `speech/${id}.mp3`;
  const bytes = options.bytes ?? new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00]);
  if (state === 'ready') {
    await objectStorageFromEnv().putObject(objectKey, bytes, AUDIO_CONTENT_TYPE, {
      cacheControl: IMMUTABLE_AUDIO_CACHE_CONTROL,
    });
  }
  const cacheKey = speechCacheKey(normalizeSpeechText(text), version);
  await db.insert(audioAssets).values({
    id,
    cacheKey,
    objectKey,
    state,
    byteSize: state === 'pending' ? null : bytes.byteLength,
    durationMs: state === 'pending' ? null : (options.durationMs ?? 1230),
    voice: version.voice,
    modelRevision: version.modelRevision,
    encoding: version.encoding,
  });
  return { id, cacheKey, objectKey, bytes };
}

describe('post-verdict ready review audio', () => {
  it('attaches freshly presigned ready word and example audio to Spell verdicts without storing it in operation_receipts', async () => {
    const member = await signInAsMember();
    const lemma = uniqueWord();
    const readyExample = `The ${lemma} bridge held firm during the storm.`;
    const pendingExample = `Engineers praised the ${lemma} design yesterday.`;
    const retiringExample = `A ${lemma} frame resists coastal winds.`;
    const card = await insertReviewCard(member.id, {
      lemma,
      acceptedForms: [lemma],
      examples: [readyExample, pendingExample, retiringExample],
      progress: { spell: { round: 1, dueAt: minutesFromNow(-5) } },
    });

    const wordAudio = await seedSpeechAudio(lemma, { durationMs: 680 });
    const ex0Audio = await seedSpeechAudio(readyExample, { durationMs: 2140 });
    await seedSpeechAudio(pendingExample, { state: 'pending' });
    await seedSpeechAudio(retiringExample, { state: 'retiring', durationMs: 1500 });

    const operationId = randomUUID();
    const verdict = await readSubmit(spelling(card.id, lemma, operationId));

    expect(verdict).toMatchObject({
      result: 'correct',
      answer: lemma,
      round: 2,
    });
    expect(verdict.audio?.word).toMatchObject({
      durationMs: 680,
      expiresAt: expect.any(String),
      url: expect.stringContaining(wordAudio.objectKey),
    });
    expect(Object.keys(verdict.audio?.examples ?? {})).toEqual([card.examples[0].id]);
    expect(verdict.audio?.examples?.[card.examples[0].id]).toMatchObject({
      durationMs: 2140,
      expiresAt: expect.any(String),
      url: expect.stringContaining(ex0Audio.objectKey),
    });
    expect(offFrom(verdict.audio?.word?.expiresAt ?? null, 10 * 60_000)).toBeLessThan(15_000);

    // The presigned URLs work directly against S3Mock.
    const wordDownload = await fetch(verdict.audio!.word!.url);
    expect(wordDownload.status).toBe(200);
    expect(new Uint8Array(await wordDownload.arrayBuffer())).toEqual(wordAudio.bytes);

    // No pending rows or audio usage records were created for unready examples.
    const db = getDatabase();
    const cardCacheKeys = [
      speechCacheKey(lemma, speechVersionOf(speechConfig)),
      ...card.examples.map((example) =>
        speechCacheKey(example.text, speechVersionOf(speechConfig)),
      ),
    ];
    const rows = await db
      .select({ id: audioAssets.id, state: audioAssets.state })
      .from(audioAssets)
      .where(inArray(audioAssets.cacheKey, cardCacheKeys));
    expect(rows).toHaveLength(4);
    const audioUsage = await db
      .select({ id: usageRecords.id })
      .from(usageRecords)
      .where(eq(usageRecords.ownerId, member.id));
    expect(audioUsage).toHaveLength(0);

    // operation_receipts never persists presigned audio URLs.
    const [receipt] = await db
      .select({ responseBody: operationReceipts.responseBody })
      .from(operationReceipts)
      .where(eq(operationReceipts.operationId, operationId));
    expect(receipt.responseBody).toEqual({
      data: {
        result: 'correct',
        answer: lemma,
        round: 2,
        dueAt: verdict.dueAt,
      },
    });
    expect(JSON.stringify(receipt.responseBody)).not.toContain('audio');
    expect(JSON.stringify(receipt.responseBody)).not.toContain('X-Amz-Signature');

    // Replaying the operationId re-queries live ready audio and omits audio that was retired.
    await db.update(audioAssets).set({ state: 'retiring' }).where(eq(audioAssets.id, wordAudio.id));
    const replayed = await readSubmit(spelling(card.id, lemma, operationId));
    expect(replayed.result).toBe('correct');
    expect(replayed.audio?.word).toBeUndefined();
    expect(Object.keys(replayed.audio?.examples ?? {})).toEqual([card.examples[0].id]);

    // Deleting the card before replay cleanly omits audio while still returning the receipt verdict.
    await db.delete(vocabularyCards).where(eq(vocabularyCards.id, card.id));
    const replayedAfterDelete = await readSubmit(spelling(card.id, lemma, operationId));
    expect(replayedAfterDelete).toEqual({
      result: 'correct',
      answer: lemma,
      round: 2,
      dueAt: verdict.dueAt,
    });
    expect(replayedAfterDelete).not.toHaveProperty('audio');
  });

  it('attaches ready audio to Speak verdicts (recorded and empty), omits it for invalid Speak and Translate, and never leaks it in GET /api/review/next', async () => {
    const member = await signInAsMember();
    const lemma = uniqueWord();
    const exampleText = `Her ${lemma} voice carried across the hall.`;
    const card = await insertReviewCard(member.id, {
      lemma,
      acceptedForms: [lemma],
      examples: [exampleText],
      progress: {
        speak: { round: 2, dueAt: minutesFromNow(-5) },
        translate: { round: 1, dueAt: minutesFromNow(-5) },
      },
    });
    const wordAudio = await seedSpeechAudio(lemma, { durationMs: 540 });
    const exAudio = await seedSpeechAudio(exampleText, { durationMs: 1890 });

    // GET /api/review/next never includes audio.
    const nextSpeak = await readNext('speak');
    expect(JSON.stringify(nextSpeak)).not.toContain('X-Amz-Signature');
    expect(nextSpeak.question).not.toHaveProperty('audio');

    // Speak invalid omits audio.
    openai.answerNextTranscription({ text: '', languages: [], seconds: 0.4 });
    const invalidVerdict = await readSpeak(speakMultipart(card.id));
    expect(invalidVerdict).toEqual({ result: 'invalid' });
    expect(invalidVerdict).not.toHaveProperty('audio');

    // Recorded Speak correct attaches audio and keeps receipts clean.
    const speakOpId = randomUUID();
    const audioBytes = new Uint8Array([9, 8, 7, 6]);
    openai.answerNextTranscription({ text: lemma, languages: ['en'], seconds: 1.0 });
    const speakVerdict = await readSpeak(
      speakMultipart(card.id, { operationId: speakOpId, bytes: audioBytes }),
    );
    expect(speakVerdict).toMatchObject({
      result: 'correct',
      answer: lemma,
      round: 3,
      audio: {
        word: {
          url: expect.stringContaining(wordAudio.objectKey),
          expiresAt: expect.any(String),
          durationMs: 540,
        },
        examples: {
          [card.examples[0].id]: {
            url: expect.stringContaining(exAudio.objectKey),
            expiresAt: expect.any(String),
            durationMs: 1890,
          },
        },
      },
    });

    const db = getDatabase();
    const [speakReceipt] = await db
      .select({ responseBody: operationReceipts.responseBody })
      .from(operationReceipts)
      .where(eq(operationReceipts.operationId, speakOpId));
    expect(JSON.stringify(speakReceipt.responseBody)).not.toContain('audio');

    // Replaying recorded Speak re-attaches fresh audio without re-calling OpenAI.
    const transcriptionCount = openai.transcriptionRequests.length;
    const replayedSpeak = await readSpeak(
      speakMultipart(card.id, { operationId: speakOpId, bytes: audioBytes }),
    );
    expect(openai.transcriptionRequests).toHaveLength(transcriptionCount);
    expect(replayedSpeak).toMatchObject({
      result: 'correct',
      audio: { word: { durationMs: 540 } },
    });

    // Empty Speak submission also attaches ready audio on incorrect verdict.
    const emptyCard = await insertReviewCard(member.id, {
      lemma,
      acceptedForms: [lemma],
      examples: [exampleText],
      progress: { speak: { round: 2, dueAt: minutesFromNow(-5) } },
    });
    const emptyVerdict = await readSpeak(speakMultipart(emptyCard.id, { omitAudio: true }));
    expect(emptyVerdict).toMatchObject({
      result: 'incorrect',
      answer: lemma,
      round: 1,
      audio: {
        word: { durationMs: 540 },
        examples: { [emptyCard.examples[0].id]: { durationMs: 1890 } },
      },
    });

    // Translate submit NEVER attaches audio even when ready rows exist.
    const translateVerdict = await readSubmit(choice(card.id, card.correctOptionId));
    expect(translateVerdict).toMatchObject({ result: 'correct', round: 2 });
    expect(translateVerdict).not.toHaveProperty('audio');
  });

  it('omits audio and logs a sanitized warning without card text when audio lookup fails', async () => {
    const member = await signInAsMember();
    const secretLemma = `secretlemma${randomUUID().slice(0, 8)}`;
    const secretExample = `This contains ${secretLemma} and secretphrase.`;
    const card = await insertReviewCard(member.id, {
      lemma: secretLemma,
      acceptedForms: [secretLemma],
      examples: [secretExample],
      progress: {
        spell: { round: 1, dueAt: minutesFromNow(-5) },
        speak: { round: 1, dueAt: minutesFromNow(-5) },
      },
    });

    const loggedLines: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      loggedLines.push(String(chunk));
      return true;
    });

    try {
      const failingLookup = async () => {
        throw new Error(`Signing failed for ${secretLemma} / ${secretExample}`);
      };

      const spellResult = await submitAnswerResult(
        { ownerId: member.id, requestId: randomUUID() },
        {
          operationId: randomUUID(),
          cardId: card.id,
          mode: 'spell',
          answer: { text: secretLemma },
        },
        { readyCardAudio: failingLookup },
      );
      expect(spellResult.status).toBe(200);
      expect((spellResult.body as { data: Record<string, unknown> }).data).toMatchObject({
        result: 'correct',
        answer: secretLemma,
        round: 2,
      });
      expect((spellResult.body as { data: Record<string, unknown> }).data).not.toHaveProperty(
        'audio',
      );

      const speakResult = await speakAnswerResult(
        { ownerId: member.id, requestId: randomUUID() },
        {
          operationId: randomUUID(),
          cardId: card.id,
          audio: null,
          mimeType: null,
        },
        { readyCardAudio: failingLookup },
      );
      expect(speakResult.status).toBe(200);
      expect((speakResult.body as { data: Record<string, unknown> }).data).toMatchObject({
        result: 'incorrect',
        answer: secretLemma,
        round: 0,
      });
      expect((speakResult.body as { data: Record<string, unknown> }).data).not.toHaveProperty(
        'audio',
      );

      const warnings = loggedLines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => entry.severity === 'WARNING');
      expect(warnings).toHaveLength(2);
      for (const warning of warnings) {
        expect(warning).toMatchObject({
          severity: 'WARNING',
          message: 'Attaching ready review audio failed.',
          cardId: card.id,
          error: { name: 'Error' },
        });
      }
      expect(loggedLines.join('')).not.toContain(secretLemma);
      expect(loggedLines.join('')).not.toContain('secretphrase');
    } finally {
      writeSpy.mockImplementation(() => true);
    }
  });
});
