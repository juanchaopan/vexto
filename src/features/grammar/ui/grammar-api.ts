// The browser side of the sentence grammar endpoints (.docs/design/interfaces.md, 句子语法分析).
// Both initial analysis and refresh may call the AI and write to the shared cache, so both go
// through writeRequest (never auto-replayed on a 401 session renewal; see .docs/design/rules.md,
// 错误和断网).
import type { QueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { writeRequest } from '../../../lib/api/access-handling.ts';
import { dataBody } from '../../../lib/api/client.ts';
import { GRAMMAR_ROLES, type GrammarTreeNode } from '../domain/grammar.ts';

const rangeSchema = z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]);

const treeNodeSchema: z.ZodType<GrammarTreeNode> = z.lazy(() =>
  z.object({
    role: z.enum(GRAMMAR_ROLES),
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
    noteZh: z.string().nullable(),
    children: z.array(treeNodeSchema),
  }),
);

const sentenceGrammarSchema = z.object({
  id: z.string(),
  chunks: z.array(rangeSchema),
  mainVerbs: z.array(rangeSchema),
  tree: z.array(treeNodeSchema),
  translationZh: z.string(),
});

export type SentenceGrammarResult = z.infer<typeof sentenceGrammarSchema>;

/** `POST /api/articles/:id/sentences/:index/grammar`: cached or newly analyzed sentence grammar. */
export async function fetchSentenceGrammar(
  queryClient: QueryClient,
  articleId: string,
  sentenceIndex: number,
  signal?: AbortSignal,
): Promise<SentenceGrammarResult> {
  const path = `/api/articles/${encodeURIComponent(articleId)}/sentences/${sentenceIndex}/grammar`;
  const { data } = await writeRequest(queryClient, path, dataBody(sentenceGrammarSchema), {
    method: 'POST',
    signal,
  });
  return data;
}

/** `POST /api/articles/:id/sentences/:index/grammar/:analysisId/refresh`: replaces cached analysis. */
export async function refreshSentenceGrammar(
  queryClient: QueryClient,
  articleId: string,
  sentenceIndex: number,
  analysisId: string,
  operationId: string,
  signal?: AbortSignal,
): Promise<SentenceGrammarResult> {
  const path = `/api/articles/${encodeURIComponent(articleId)}/sentences/${sentenceIndex}/grammar/${encodeURIComponent(analysisId)}/refresh`;
  const { data } = await writeRequest(queryClient, path, dataBody(sentenceGrammarSchema), {
    method: 'POST',
    body: { operationId },
    signal,
  });
  return data;
}
