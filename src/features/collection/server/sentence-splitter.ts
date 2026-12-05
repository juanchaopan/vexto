// English sentence splitting for article collection and sentence migrations (.docs/design/rules.md,
// 整理一篇文章). sentencex performs primary English sentence boundary detection; pure domain rules
// then repair broken fragments and split top-level independent clauses at semicolons.
import { segment } from 'sentencex';
import { buildArticleBody, type ArticleBody } from '../domain/article-body.ts';
import { refineParagraphSentences } from '../domain/sentence-refinement.ts';

/** Splits a normalized English paragraph into complete sentences and independent clauses. */
export function splitEnglishSentences(paragraph: string): string[] {
  const trimmed = paragraph.trim();
  if (!trimmed) {
    return [];
  }
  return refineParagraphSentences(segment('en', trimmed));
}

/** Builds a normalized article body and sentence offsets using the English sentence splitter. */
export function buildEnglishArticleBody(paragraphs: readonly string[]): ArticleBody {
  return buildArticleBody(paragraphs, splitEnglishSentences);
}
