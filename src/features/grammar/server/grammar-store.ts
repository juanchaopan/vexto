// Persistence for the site-wide sentence grammar cache (.docs/design/data.md, sentence_grammar,
// and rules.md, 缓存、刷新和并发). Rows have no owner_id and belong to a ready article's sentence.
// First-analysis writes ignore conflicts so concurrent first requests converge on the first row;
// refreshes lock the sentence and analysis row, reject stale or missing analysis IDs as CONFLICT,
// and replace the row in place with a fresh UUID.
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { ApiError } from '../../../lib/api/errors.ts';
import type { Executor, Transaction } from '../../../lib/db/client.ts';
import { articles, articleSentences } from '../../articles/index.ts';
import type { GrammarRange, GrammarTreeNode, SentenceGrammar } from '../domain/grammar.ts';
import type { GrammarRefreshTarget, GrammarSentenceTarget } from './grammar-request.ts';
import { sentenceGrammar } from './schema.ts';

/** A sentence grammar analysis as the endpoints return it. */
export type SentenceGrammarPayload = {
  id: string;
  chunks: readonly GrammarRange[];
  mainVerbs: readonly GrammarRange[];
  tree: readonly GrammarTreeNode[];
  translationZh: string;
};

const grammarPayloadColumns = {
  id: sentenceGrammar.id,
  chunks: sentenceGrammar.chunks,
  mainVerbs: sentenceGrammar.mainVerbs,
  tree: sentenceGrammar.tree,
  translationZh: sentenceGrammar.translationZh,
};

function readyArticleSentenceCondition(articleId: string, sentenceIndex: number) {
  return and(
    eq(articles.id, articleId),
    eq(articles.state, 'ready'),
    eq(articleSentences.sentenceIndex, sentenceIndex),
  );
}

/**
 * Reads the sentence text and any cached grammar analysis when the article is `ready` and holds
 * `sentenceIndex`; returns undefined when the article or sentence does not exist or is not ready.
 */
export async function readReadySentenceWithGrammar(
  executor: Executor,
  articleId: string,
  sentenceIndex: number,
): Promise<{ text: string; grammar: SentenceGrammarPayload | null } | undefined> {
  const [row] = await executor
    .select({
      text: articleSentences.text,
      grammar: grammarPayloadColumns,
    })
    .from(articleSentences)
    .innerJoin(articles, eq(articles.id, articleSentences.articleId))
    .leftJoin(
      sentenceGrammar,
      and(
        eq(sentenceGrammar.articleId, articleSentences.articleId),
        eq(sentenceGrammar.sentenceIndex, articleSentences.sentenceIndex),
      ),
    )
    .where(readyArticleSentenceCondition(articleId, sentenceIndex));
  return row;
}

/** Reads the cached grammar analysis of an article's sentence, or undefined when none is stored. */
export async function findSentenceGrammar(
  executor: Executor,
  articleId: string,
  sentenceIndex: number,
): Promise<SentenceGrammarPayload | undefined> {
  const [row] = await executor
    .select(grammarPayloadColumns)
    .from(sentenceGrammar)
    .where(
      and(
        eq(sentenceGrammar.articleId, articleId),
        eq(sentenceGrammar.sentenceIndex, sentenceIndex),
      ),
    );
  return row;
}

// Lock parent `articles` before `article_sentences` (and before `sentence_grammar` in callers)
// to match the top-down cascade lock order of article retirement and prevent deadlocks.
async function lockReadyArticleSentence(
  tx: Transaction,
  target: GrammarSentenceTarget,
  mode: 'share' | 'update',
): Promise<void> {
  const [sentence] = await tx
    .select({ sentenceIndex: articleSentences.sentenceIndex })
    .from(articles)
    .innerJoin(articleSentences, eq(articleSentences.articleId, articles.id))
    .where(readyArticleSentenceCondition(target.articleId, target.sentenceIndex))
    .for(mode);
  if (!sentence) {
    throw new ApiError('NOT_FOUND', 'The article sentence was not found.');
  }
}

/**
 * Re-verifies the ready sentence inside the transaction, then inserts the analysis if no
 * concurrent request already stored one; otherwise returns the first-written row.
 */
export async function storeSentenceGrammar(
  tx: Transaction,
  target: GrammarSentenceTarget,
  analysis: SentenceGrammar,
): Promise<{ grammar: SentenceGrammarPayload; created: boolean }> {
  await lockReadyArticleSentence(tx, target, 'share');
  const [inserted] = await tx
    .insert(sentenceGrammar)
    .values({
      articleId: target.articleId,
      sentenceIndex: target.sentenceIndex,
      chunks: analysis.chunks,
      mainVerbs: analysis.mainVerbs,
      tree: analysis.tree,
      translationZh: analysis.translationZh,
    })
    .onConflictDoNothing({ target: [sentenceGrammar.articleId, sentenceGrammar.sentenceIndex] })
    .returning(grammarPayloadColumns);
  if (inserted) {
    return { grammar: inserted, created: true };
  }
  const existing = await findSentenceGrammar(tx, target.articleId, target.sentenceIndex);
  if (!existing) {
    throw new Error('A sentence grammar row conflicted on insert but could not be read.');
  }
  return { grammar: existing, created: false };
}

/**
 * Locks the ready article sentence and its grammar row (`FOR UPDATE`), verifies the row still
 * carries `target.analysisId`, and updates it with a brand-new UUID and the refreshed analysis.
 */
export async function replaceSentenceGrammar(
  tx: Transaction,
  target: GrammarRefreshTarget,
  analysis: SentenceGrammar,
): Promise<SentenceGrammarPayload> {
  await lockReadyArticleSentence(tx, target, 'update');
  const [existing] = await tx
    .select({ id: sentenceGrammar.id })
    .from(sentenceGrammar)
    .where(
      and(
        eq(sentenceGrammar.articleId, target.articleId),
        eq(sentenceGrammar.sentenceIndex, target.sentenceIndex),
      ),
    )
    .for('update');
  if (!existing || existing.id !== target.analysisId) {
    throw new ApiError(
      'CONFLICT',
      'This sentence grammar analysis was already refreshed or removed.',
    );
  }
  const [updated] = await tx
    .update(sentenceGrammar)
    .set({
      id: randomUUID(),
      chunks: analysis.chunks,
      mainVerbs: analysis.mainVerbs,
      tree: analysis.tree,
      translationZh: analysis.translationZh,
    })
    .where(
      and(
        eq(sentenceGrammar.articleId, target.articleId),
        eq(sentenceGrammar.sentenceIndex, target.sentenceIndex),
        eq(sentenceGrammar.id, target.analysisId),
      ),
    )
    .returning(grammarPayloadColumns);
  return updated;
}
