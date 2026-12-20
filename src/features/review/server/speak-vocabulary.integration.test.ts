// Integration tests for the Speak vocabulary query against PostgreSQL (.docs/design/rules.md,
// Speak, step 2): only the member's own due Speak cards (including round-0 retries once due,
// excluding new cards without a due time), earliest due first then card ID, and a prompt of at
// most 30 lemmas that starts with the current card.
import { afterAll, describe, expect, it } from 'vitest';
import { signInAsMember } from '../../account/testing.ts';
import { closeDatabase, getDatabase } from '../../../lib/db/client.ts';
import { insertReviewCard, minutesFromNow, uniqueWord } from '../testing.ts';
import { dueSpeakLemmas, speakVocabularyPrompt } from './speak-vocabulary.ts';

afterAll(async () => {
  await closeDatabase();
});

const db = getDatabase();

describe('dueSpeakLemmas', () => {
  it('lists only the member’s own due Speak cards in due order', async () => {
    const member = await signInAsMember();
    const other = await signInAsMember();
    const later = await insertReviewCard(member.id, {
      progress: { speak: { round: 2, dueAt: minutesFromNow(-10) } },
    });
    const earlier = await insertReviewCard(member.id, {
      progress: { speak: { round: 6, dueAt: minutesFromNow(-90) } },
    });
    const notDue = await insertReviewCard(member.id, {
      progress: { speak: { round: 2, dueAt: minutesFromNow(60) } },
    });
    const isNew = await insertReviewCard(member.id);
    const finished = await insertReviewCard(member.id, {
      progress: { speak: { round: 7, dueAt: minutesFromNow(-30) } },
    });
    const otherModeOnly = await insertReviewCard(member.id, {
      progress: { spell: { round: 2, dueAt: minutesFromNow(-30) } },
    });
    const foreign = await insertReviewCard(other.id, {
      progress: { speak: { round: 2, dueAt: minutesFromNow(-120) } },
    });

    const lemmas = await dueSpeakLemmas(db, member.id);

    expect(lemmas).toEqual([earlier.lemma, later.lemma]);
    for (const card of [notDue, isNew, finished, otherModeOnly, foreign]) {
      expect(lemmas).not.toContain(card.lemma);
    }
    expect(await dueSpeakLemmas(db, other.id)).toEqual([foreign.lemma]);
  });

  it('orders cards with the same due time by card ID', async () => {
    const member = await signInAsMember();
    const dueAt = minutesFromNow(-45);
    const cards = [];
    for (let index = 0; index < 3; index += 1) {
      cards.push(
        await insertReviewCard(member.id, {
          progress: { speak: { round: 1, dueAt } },
        }),
      );
    }

    const lemmas = await dueSpeakLemmas(db, member.id);

    expect(lemmas).toEqual([...cards].sort((a, b) => (a.id < b.id ? -1 : 1)).map((c) => c.lemma));
  });

  it('includes round-0 due cards while excluding round-0 new cards without a due time', async () => {
    const member = await signInAsMember();
    const roundZeroDue = await insertReviewCard(member.id, {
      progress: { speak: { round: 0, dueAt: minutesFromNow(-5) } },
    });
    const roundZeroFuture = await insertReviewCard(member.id, {
      progress: { speak: { round: 0, dueAt: minutesFromNow(10) } },
    });
    const roundZeroNew = await insertReviewCard(member.id, {
      progress: { speak: { round: 0, dueAt: null } },
    });

    const lemmas = await dueSpeakLemmas(db, member.id);

    expect(lemmas).toEqual([roundZeroDue.lemma]);
    expect(lemmas).not.toContain(roundZeroFuture.lemma);
    expect(lemmas).not.toContain(roundZeroNew.lemma);
  });
});

describe('speakVocabularyPrompt', () => {
  it('starts with the current lemma, dedupes it and holds at most 30 lemmas', async () => {
    const member = await signInAsMember();
    const current = await insertReviewCard(member.id, {
      progress: { speak: { round: 3, dueAt: minutesFromNow(-1) } },
    });
    for (let index = 0; index < 34; index += 1) {
      await insertReviewCard(member.id, {
        lemma: uniqueWord(),
        progress: { speak: { round: 1, dueAt: minutesFromNow(-100 + index) } },
      });
    }

    const prompt = await speakVocabularyPrompt(db, member.id, current.lemma);
    const words = prompt.replace('Vocabulary: ', '').split(', ');

    expect(prompt.startsWith(`Vocabulary: ${current.lemma}, `)).toBe(true);
    expect(words).toHaveLength(30);
    expect(new Set(words).size).toBe(30);
  });

  it('includes the current lemma even when the member has no other due card', async () => {
    const member = await signInAsMember();
    const lemma = uniqueWord();

    expect(await speakVocabularyPrompt(db, member.id, lemma)).toBe(`Vocabulary: ${lemma}`);
  });
});
