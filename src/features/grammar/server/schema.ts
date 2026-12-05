// Site-wide cache of sentence grammar analyses (.docs/design/data.md, 句子语法分析). Rows are
// shared across all members (no owner_id) and cascade-deleted when the parent article or its
// sentences are removed or rewritten by a migration.
import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { uuidPrimaryKey } from '../../../lib/db/columns.ts';
import { articleSentences } from '../../articles/index.ts';
import {
  GRAMMAR_MAX_CHUNKS,
  GRAMMAR_MAX_MAIN_VERBS,
  GRAMMAR_MAX_TRANSLATION_LENGTH,
  GRAMMAR_MIN_CHUNKS,
  GRAMMAR_MIN_MAIN_VERBS,
  type GrammarRange,
  type GrammarTreeNode,
} from '../domain/grammar.ts';

export const sentenceGrammar = pgTable(
  'sentence_grammar',
  {
    id: uuidPrimaryKey(),
    articleId: uuid('article_id').notNull(),
    sentenceIndex: integer('sentence_index').notNull(),
    chunks: jsonb('chunks').$type<readonly GrammarRange[]>().notNull(),
    mainVerbs: jsonb('main_verbs').$type<readonly GrammarRange[]>().notNull(),
    tree: jsonb('tree').$type<readonly GrammarTreeNode[]>().notNull(),
    translationZh: text('translation_zh').notNull(),
  },
  (t) => [
    unique('sentence_grammar_article_sentence_key').on(t.articleId, t.sentenceIndex),
    foreignKey({
      name: 'sentence_grammar_article_sentence_fk',
      columns: [t.articleId, t.sentenceIndex],
      foreignColumns: [articleSentences.articleId, articleSentences.sentenceIndex],
    }).onDelete('cascade'),
    check(
      'sentence_grammar_chunks_check',
      sql`jsonb_typeof(${t.chunks}) = 'array' and jsonb_array_length(${t.chunks}) between ${sql.raw(String(GRAMMAR_MIN_CHUNKS))} and ${sql.raw(String(GRAMMAR_MAX_CHUNKS))}`,
    ),
    check(
      'sentence_grammar_main_verbs_check',
      sql`jsonb_typeof(${t.mainVerbs}) = 'array' and jsonb_array_length(${t.mainVerbs}) between ${sql.raw(String(GRAMMAR_MIN_MAIN_VERBS))} and ${sql.raw(String(GRAMMAR_MAX_MAIN_VERBS))}`,
    ),
    check(
      'sentence_grammar_tree_check',
      sql`jsonb_typeof(${t.tree}) = 'array' and jsonb_array_length(${t.tree}) >= 1`,
    ),
    check(
      'sentence_grammar_translation_zh_check',
      sql`char_length(${t.translationZh}) between 1 and ${sql.raw(String(GRAMMAR_MAX_TRANSLATION_LENGTH))}`,
    ),
  ],
);
