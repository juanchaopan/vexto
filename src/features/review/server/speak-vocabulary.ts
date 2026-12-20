// The vocabulary hint of a Speak transcription (.docs/design/rules.md, Speak, step 2): the current
// card's lemma first, then the lemmas of the member's other due Speak cards, read-only and always
// through the member's own progress rows and cards.
import { and, asc, eq, gte, lt, lte, sql } from 'drizzle-orm';
import type { Executor } from '../../../lib/db/client.ts';
import { FINAL_ROUND, reviewProgress, vocabularyCards } from '../../vocabulary/index.ts';
import { buildSpeakVocabularyPrompt } from '../domain/speak.ts';

// Duplicate lemmas collapse after the query, so read more rows than the prompt can hold.
const DUE_ROWS_READ = 200;

/** The lemmas of the member's due Speak cards (rounds 1 to 6), earliest due first, then card ID. */
export async function dueSpeakLemmas(executor: Executor, ownerId: string): Promise<string[]> {
  const rows = await executor
    .select({ lemma: vocabularyCards.lemma })
    .from(reviewProgress)
    .innerJoin(vocabularyCards, eq(vocabularyCards.id, reviewProgress.cardId))
    .where(
      and(
        eq(reviewProgress.ownerId, ownerId),
        eq(vocabularyCards.ownerId, ownerId),
        eq(reviewProgress.mode, 'speak'),
        gte(reviewProgress.round, 1),
        lt(reviewProgress.round, FINAL_ROUND),
        lte(reviewProgress.dueAt, sql`now()`),
      ),
    )
    .orderBy(asc(reviewProgress.dueAt), asc(reviewProgress.cardId))
    .limit(DUE_ROWS_READ);
  return rows.map((row) => row.lemma);
}

/** The transcription prompt for a member's Speak recording of the card with `currentLemma`. */
export async function speakVocabularyPrompt(
  executor: Executor,
  ownerId: string,
  currentLemma: string,
): Promise<string> {
  return buildSpeakVocabularyPrompt(currentLemma, await dueSpeakLemmas(executor, ownerId));
}
