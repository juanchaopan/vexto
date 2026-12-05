// Re-splits stored article_sentences for all articles using the current English sentence splitter
// and remaps existing audio timestamps onto the new sentence boundaries without modifying
// articles.body_text, articles.body_hash, audio_assets, or external storage
// (.docs/design/rules.md, 存量文章的句子迁移).
import type postgres from 'postgres';
import {
  remapArticleSentences,
  sentencesMatch,
  splitEnglishSentences,
  type ArticleSentenceState,
  type ExistingArticleSentence,
} from '../../src/features/collection/index.ts';
import { DataMigrationError, fileChecksum, type DataMigration } from './runner.ts';

type ArticleRow = {
  id: string;
  state: ArticleSentenceState;
  body_text: string;
  duration_ms: number | null;
};

type SentenceRow = {
  article_id: string;
  sentence_index: number;
  paragraph_index: number;
  text: string;
  body_start: number;
  body_end: number;
  start_ms: number | null;
  end_ms: number | null;
};

const INSERT_BATCH_SIZE = 2000;

function groupSentencesByArticle(
  rows: readonly SentenceRow[],
): Map<string, ExistingArticleSentence[]> {
  const byArticle = new Map<string, ExistingArticleSentence[]>();
  for (const row of rows) {
    let list = byArticle.get(row.article_id);
    if (!list) {
      list = [];
      byArticle.set(row.article_id, list);
    }
    list.push({
      sentenceIndex: row.sentence_index,
      paragraphIndex: row.paragraph_index,
      text: row.text,
      bodyStart: row.body_start,
      bodyEnd: row.body_end,
      startMs: row.start_ms,
      endMs: row.end_ms,
    });
  }
  return byArticle;
}

async function insertSentenceBatches(
  tx: postgres.TransactionSql,
  rows: readonly SentenceRow[],
): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += INSERT_BATCH_SIZE) {
    const batch = rows.slice(offset, offset + INSERT_BATCH_SIZE);
    await tx`
      insert into article_sentences ${tx(
        batch,
        'article_id',
        'sentence_index',
        'paragraph_index',
        'text',
        'body_start',
        'body_end',
        'start_ms',
        'end_ms',
      )}
    `;
  }
}

async function resplitStoredArticleSentences(tx: postgres.TransactionSql): Promise<void> {
  // Lock the collection job lease row for the duration of the migration so no collection run can
  // start concurrently, and abort if a collection run currently holds an active lease.
  const [collectLease] = await tx<{ holder: string | null; active: boolean }[]>`
    select holder, expires_at > now() as active
    from job_leases
    where name = 'collect'
    for update
  `;
  if (collectLease?.active) {
    throw new DataMigrationError(
      'Cannot run 0003_resplit_article_sentences while the collect job holds its lease; retry after it finishes.',
    );
  }

  const articles = await tx<ArticleRow[]>`
    select a.id, a.state, a.body_text, aa.duration_ms
    from articles a
    left join audio_assets aa on aa.id = a.audio_asset_id
    order by a.id asc
    for no key update of a
  `;
  if (articles.length === 0) {
    return;
  }

  const articleIds = articles.map((article) => article.id);
  const sentenceRows = await tx<SentenceRow[]>`
    select
      article_id,
      sentence_index,
      paragraph_index,
      text,
      body_start,
      body_end,
      start_ms,
      end_ms
    from article_sentences
    where article_id = any(${articleIds}::uuid[])
    order by article_id asc, sentence_index asc
  `;
  const sentencesByArticle = groupSentencesByArticle(sentenceRows);
  const changedArticleIds: string[] = [];
  const rowsToInsert: SentenceRow[] = [];

  for (const article of articles) {
    const existingSentences = sentencesByArticle.get(article.id) ?? [];
    const remapped = remapArticleSentences({
      bodyText: article.body_text,
      state: article.state,
      existingSentences,
      audioDurationMs: article.duration_ms,
      splitParagraph: splitEnglishSentences,
    });
    if (sentencesMatch(existingSentences, remapped)) {
      continue;
    }

    changedArticleIds.push(article.id);
    for (const sentence of remapped) {
      rowsToInsert.push({
        article_id: article.id,
        sentence_index: sentence.sentenceIndex,
        paragraph_index: sentence.paragraphIndex,
        text: sentence.text,
        body_start: sentence.bodyStart,
        body_end: sentence.bodyEnd,
        start_ms: sentence.startMs,
        end_ms: sentence.endMs,
      });
    }
  }

  if (changedArticleIds.length === 0) {
    return;
  }

  await tx`delete from article_sentences where article_id = any(${changedArticleIds}::uuid[])`;
  await insertSentenceBatches(tx, rowsToInsert);
}

export const resplitArticleSentencesMigration: DataMigration = {
  id: '0003_resplit_article_sentences',
  checksum: fileChecksum(import.meta.url),
  run: resplitStoredArticleSentences,
};
