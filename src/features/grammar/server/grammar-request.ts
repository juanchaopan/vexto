// Path and body validation for the sentence grammar endpoints (.docs/design/interfaces.md,
// 句子语法分析): path IDs that are not UUIDs answer 404 NOT_FOUND like a missing resource, a
// sentence index that is not a non-negative 32-bit integer answers 422 INVALID_INPUT, and the
// refresh body is a strict `{ operationId }`.
import { z } from 'zod';
import { ApiError } from '../../../lib/api/errors.ts';

const MAX_PG_INT = 2_147_483_647;
const SENTENCE_INDEX_PATTERN = /^(0|[1-9]\d*)$/;

const uuid = z.uuid();

export type GrammarSentenceTarget = {
  articleId: string;
  sentenceIndex: number;
};

export type GrammarRefreshTarget = GrammarSentenceTarget & {
  analysisId: string;
};

export const refreshGrammarRequest = z.strictObject({
  operationId: uuid,
});

export type RefreshGrammarRequest = z.infer<typeof refreshGrammarRequest>;

function parseSentenceIndex(raw: string): number {
  if (!SENTENCE_INDEX_PATTERN.test(raw)) {
    throw new ApiError('INVALID_INPUT', 'The sentence index must be a non-negative integer.');
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_PG_INT) {
    throw new ApiError('INVALID_INPUT', 'The sentence index is out of range.');
  }
  return parsed;
}

/** Validates `:id` (UUID -> 404 on mismatch) and `:index` (non-negative 32-bit int -> 422). */
export function grammarSentencePath(params: { id: string; index: string }): GrammarSentenceTarget {
  const articleId = uuid.safeParse(params.id);
  if (!articleId.success) {
    throw new ApiError('NOT_FOUND', 'The article sentence was not found.');
  }
  return { articleId: articleId.data, sentenceIndex: parseSentenceIndex(params.index) };
}

/** Validates `:id`, `:index` and `:analysisId` (non-UUID IDs -> 404, invalid `:index` -> 422). */
export function grammarRefreshPath(params: {
  id: string;
  index: string;
  analysisId: string;
}): GrammarRefreshTarget {
  const sentence = grammarSentencePath(params);
  const analysisId = uuid.safeParse(params.analysisId);
  if (!analysisId.success) {
    throw new ApiError('NOT_FOUND', 'The sentence grammar analysis was not found.');
  }
  return { ...sentence, analysisId: analysisId.data };
}
