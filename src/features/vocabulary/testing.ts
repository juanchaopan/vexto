// Test kit for the vocabulary. Only test files import this module.
//
// - vocabularyAnswers: default answers of the save tasks for the lookup feature's openAiDouble():
//   the same-meaning check names the first saved meaning written exactly like the new one (0 when
//   none is), and the Translate options are three fixed wrong meanings.
// - insertLookup(): a lookup of the member's with two examples, written straight to the tables,
//   so a save has something to save without asking the AI for an explanation.
// - insertCard(), insertCards(): cards of the member's with examples, options and progress,
//   written straight to the tables so read-side tests do not drive the AI save flow per card.
// - cardRows(), setProgress(): what a card has in the tables, and its progress set by hand.
import { randomUUID } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { getDatabase } from '../../lib/db/client.ts';
import { sha256Hex } from '../../lib/digest.ts';
import {
  examples,
  findTargetRanges,
  lemmaKey,
  lookupEntries,
  type PartOfSpeech,
} from '../lookup/index.ts';
import { REVIEW_MODES, type ReviewMode } from './domain/review-progress.ts';
import {
  reviewProgress,
  translationSets,
  vocabularyCards,
  vocabularyExamples,
} from './server/schema.ts';

/** The wrong Translate options the double writes. */
export const TEST_DISTRACTORS = ['迅速消失的', '令人厌烦的', '非常昂贵的'];

/** Default answers by the name of the structured output, made from the data a request sent. */
export const vocabularyAnswers: Record<string, (data: Record<string, unknown>) => unknown> = {
  meaning_match(data) {
    const word = data.word as { meaningZh?: string } | undefined;
    const saved = (data.savedMeanings as { number: number; meaningZh: string }[] | undefined) ?? [];
    return { sameMeaning: saved.find((one) => one.meaningZh === word?.meaningZh)?.number ?? 0 };
  },
  translation_options: () => ({ distractors: TEST_DISTRACTORS }),
};

export type LookupSeed = {
  lemma?: string;
  pos?: PartOfSpeech;
  meaningZh?: string;
  /** Two example sentences, each with the lemma in it. */
  examples?: [string, string];
};

export type CardSeed = LookupSeed & {
  /** Progress by mode; a mode left out is a new word (round 0, dueAt null). */
  progress?: Partial<Record<ReviewMode, { round: number; dueAt: Date | null }>>;
};

const DEFAULT_MEANING_ZH = '有韧性的；经得起损耗的';

function defaultExamples(lemma: string): [string, string] {
  return [
    `The new coating keeps the camera ${lemma} in harsh desert conditions.`,
    `Engineers tested how ${lemma} the panels stayed after a long winter.`,
  ];
}

/** A made-up word no other test uses, so tests on the shared database never meet. */
export function uniqueLemma(): string {
  return `zorb${randomUUID().replaceAll('-', '').slice(0, 10)}`;
}

/** A lookup of the member's with two examples, as the lookup endpoint would have stored it. */
export async function insertLookup(ownerId: string, seed: LookupSeed = {}) {
  const lemma = seed.lemma ?? uniqueLemma();
  const meaningZh = seed.meaningZh ?? DEFAULT_MEANING_ZH;
  const texts = seed.examples ?? defaultExamples(lemma);
  const context = `A ${lemma} design ${randomUUID()}.`;
  const [entry] = await getDatabase()
    .insert(lookupEntries)
    .values({
      ownerId,
      contextText: context,
      contextHash: sha256Hex(context),
      selectionStart: 2,
      selectionEnd: 2 + lemma.length,
      selectedText: lemma,
      lemma,
      lemmaKey: lemmaKey(lemma),
      pos: seed.pos ?? 'adjective',
      meaningZh,
      acceptedForms: [lemma],
    })
    .returning({ id: lookupEntries.id });
  await getDatabase()
    .insert(examples)
    .values(
      texts.map((text, position) => ({
        lookupEntryId: entry.id,
        position,
        text,
        targetRanges: findTargetRanges(text, [lemma]),
        contentHash: sha256Hex(text),
      })),
    );
  return { lookupId: entry.id, lemma, meaningZh, examples: texts };
}

/**
 * Inserts one or more cards of the member with their examples, Translate options and review
 * progress in batched statements. Returns the inserted card IDs in seed order.
 */
export async function insertCards(ownerId: string, seeds: readonly CardSeed[]): Promise<string[]> {
  if (seeds.length === 0) {
    return [];
  }
  const db = getDatabase();
  const prepared = seeds.map((seed) => {
    const lemma = seed.lemma ?? uniqueLemma();
    const pos = seed.pos ?? 'adjective';
    const meaningZh = seed.meaningZh ?? DEFAULT_MEANING_ZH;
    const texts = seed.examples ?? defaultExamples(lemma);
    return { lemma, pos, meaningZh, texts, progress: seed.progress };
  });
  const inserted = await db
    .insert(vocabularyCards)
    .values(
      prepared.map(({ lemma, pos, meaningZh }) => ({
        ownerId,
        lemma,
        lemmaKey: lemmaKey(lemma),
        pos,
        meaningZh,
        acceptedForms: [lemma],
      })),
    )
    .returning({ id: vocabularyCards.id });
  const exampleRows = inserted.flatMap(({ id }, index) => {
    const { lemma, texts } = prepared[index];
    return texts.map((text, position) => ({
      cardId: id,
      position,
      text,
      targetRanges: findTargetRanges(text, [lemma]),
      contentHash: sha256Hex(text),
    }));
  });
  const optionRows = inserted.map(({ id }, index) => {
    const { pos, meaningZh } = prepared[index];
    const correctId = randomUUID();
    const options = [
      { id: correctId, pos, meaningZh },
      ...TEST_DISTRACTORS.map((distractor) => ({ id: randomUUID(), pos, meaningZh: distractor })),
    ];
    return { cardId: id, options, correctOptionId: correctId };
  });
  const progressRows = inserted.flatMap(({ id }, index) => {
    const progress = prepared[index].progress;
    return REVIEW_MODES.map((mode) => ({
      ownerId,
      cardId: id,
      mode,
      round: progress?.[mode]?.round ?? 0,
      dueAt: progress?.[mode]?.dueAt ?? null,
    }));
  });
  await Promise.all([
    db.insert(vocabularyExamples).values(exampleRows),
    db.insert(translationSets).values(optionRows),
    db.insert(reviewProgress).values(progressRows),
  ]);
  return inserted.map((row) => row.id);
}

/** Inserts one card of the member with its examples, options and progress. */
export async function insertCard(ownerId: string, seed: CardSeed = {}): Promise<string> {
  const [id] = await insertCards(ownerId, [seed]);
  return id;
}

/** Everything the tables hold for a card: the row, its examples, options and progress. */
export async function cardRows(cardId: string) {
  const db = getDatabase();
  const [card] = await db.select().from(vocabularyCards).where(eq(vocabularyCards.id, cardId));
  const cardExamples = await db
    .select()
    .from(vocabularyExamples)
    .where(eq(vocabularyExamples.cardId, cardId))
    .orderBy(asc(vocabularyExamples.position));
  const [options] = await db
    .select()
    .from(translationSets)
    .where(eq(translationSets.cardId, cardId));
  const progress = await db
    .select()
    .from(reviewProgress)
    .where(eq(reviewProgress.cardId, cardId))
    .orderBy(asc(reviewProgress.mode));
  return { card, examples: cardExamples, options, progress };
}

/** Sets one mode's progress of a card, as answering reviews would have. */
export async function setProgress(
  ownerId: string,
  cardId: string,
  mode: ReviewMode,
  round: number,
  dueAt: Date | null,
): Promise<void> {
  await getDatabase()
    .update(reviewProgress)
    .set({ round, dueAt })
    .where(
      and(
        eq(reviewProgress.ownerId, ownerId),
        eq(reviewProgress.cardId, cardId),
        eq(reviewProgress.mode, mode),
      ),
    );
}
