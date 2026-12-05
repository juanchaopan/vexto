// The sentence grammar endpoints (.docs/design/interfaces.md, 句子语法分析):
//   - `POST /api/articles/:id/sentences/:index/grammar` returns the site-wide cached grammar
//     analysis (200) or asks the AI outside any transaction and stores it (201, or 200 if a
//     concurrent request stored it first).
//   - `POST /api/articles/:id/sentences/:index/grammar/:analysisId/refresh` replaces the cached
//     analysis with a new one and a new ID (200), deduplicated by `operationId` and guarded
//     against concurrent refreshes by comparing `analysisId` both before the AI call and under a
//     row lock afterwards.
import { ApiError } from '../../../lib/api/errors.ts';
import { dataResult, type ApiResult } from '../../../lib/api/responses.ts';
import { getDatabase, inTransaction } from '../../../lib/db/client.ts';
import {
  findOperationResult,
  runOperation,
  type Operation,
} from '../../../lib/db/operation-receipts.ts';
import {
  modelServices,
  runModelTask,
  type ModelServices,
  type RequestMember,
} from '../../lookup/index.ts';
import type { GrammarRefreshTarget, GrammarSentenceTarget } from './grammar-request.ts';
import {
  findSentenceGrammar,
  readReadyArticleSentence,
  replaceSentenceGrammar,
  storeSentenceGrammar,
} from './grammar-store.ts';
import { sentenceGrammarTask } from './grammar-task.ts';

export type GrammarDependencies = {
  /** The AI client and parameters, made only when a call is needed. */
  model?: () => ModelServices;
};

/** `POST /api/articles/:id/sentences/:index/grammar` for an active member. */
export async function sentenceGrammarResult(
  member: RequestMember,
  target: GrammarSentenceTarget,
  { model = modelServices }: GrammarDependencies = {},
): Promise<ApiResult> {
  const database = getDatabase();
  const sentence = await readReadyArticleSentence(database, target.articleId, target.sentenceIndex);
  if (sentence === undefined) {
    throw new ApiError('NOT_FOUND', 'The article sentence was not found.');
  }
  const cached = await findSentenceGrammar(database, target.articleId, target.sentenceIndex);
  if (cached) {
    return dataResult(cached, 200);
  }
  const services = model();
  const analysis = await runModelTask(
    services,
    sentenceGrammarTask({
      sentence,
      articleId: target.articleId,
      ownerId: member.ownerId,
      config: services.config,
    }),
  );
  const stored = await inTransaction((tx) => storeSentenceGrammar(tx, target, analysis));
  return dataResult(stored.grammar, stored.created ? 201 : 200);
}

export type RefreshSentenceGrammarTarget = GrammarRefreshTarget & {
  operationId: string;
};

/** `POST /api/articles/:id/sentences/:index/grammar/:analysisId/refresh` for an active member. */
export async function refreshSentenceGrammarResult(
  member: RequestMember,
  target: RefreshSentenceGrammarTarget,
  { model = modelServices }: GrammarDependencies = {},
): Promise<ApiResult> {
  const { ownerId, requestId } = member;
  const database = getDatabase();
  const operation: Operation = {
    ownerId,
    operationId: target.operationId,
    kind: 'grammar.refresh',
    request: {
      articleId: target.articleId,
      sentenceIndex: target.sentenceIndex,
      analysisId: target.analysisId,
    },
  };
  const replayed = await findOperationResult(database, operation);
  if (replayed) {
    return replayed;
  }
  const sentence = await readReadyArticleSentence(database, target.articleId, target.sentenceIndex);
  if (sentence === undefined) {
    throw new ApiError('NOT_FOUND', 'The article sentence was not found.');
  }
  const current = await findSentenceGrammar(database, target.articleId, target.sentenceIndex);
  if (!current || current.id !== target.analysisId) {
    throw new ApiError(
      'CONFLICT',
      'This sentence grammar analysis was already refreshed or removed.',
    );
  }
  const services = model();
  const analysis = await runModelTask(
    services,
    sentenceGrammarTask({
      sentence,
      articleId: target.articleId,
      ownerId,
      config: services.config,
    }),
  );
  return inTransaction((tx) =>
    runOperation(tx, { ...operation, requestId }, async (work) =>
      dataResult(await replaceSentenceGrammar(work, target, analysis)),
    ),
  );
}
