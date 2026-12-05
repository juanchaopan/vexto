import path from 'node:path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateTestDatabase, POSTGRES_IMAGE } from '../../scripts/lib/test-services.ts';
import { resplitArticleSentencesMigration } from './0003_resplit_article_sentences.ts';
import { DataMigrationError, runDataMigrations } from './runner.ts';

let container: StartedPostgreSqlContainer;
let sql: postgres.Sql;
let connectionUri: string;

beforeAll(async () => {
  container = await new PostgreSqlContainer(POSTGRES_IMAGE).withDatabase('vexto').start();
  connectionUri = container.getConnectionUri();
  sql = postgres(connectionUri, { max: 2, onnotice: () => {} });
}, 180_000);

afterAll(async () => {
  try {
    await sql?.end({ timeout: 5 });
  } finally {
    await container?.stop();
  }
});

async function resetToSqlMigrations(): Promise<void> {
  await sql`drop schema if exists drizzle cascade`;
  await sql`drop schema if exists public cascade`;
  await sql`create schema public`;
  const drizzleDir = path.resolve(import.meta.dirname, '..');
  await migrate(drizzle(sql), { migrationsFolder: drizzleDir });
}

type SeedSentence = {
  paragraphIndex: number;
  text: string;
  startMs: number | null;
  endMs: number | null;
};

type MigratedSentenceRow = {
  sentence_index: number;
  paragraph_index: number;
  text: string;
  body_start: number;
  body_end: number;
  start_ms: number | null;
  end_ms: number | null;
};

async function insertReadyAudio(key: string, durationMs: number): Promise<string> {
  const [{ id }] = await sql<{ id: string }[]>`
    insert into audio_assets (
      cache_key, object_key, state, byte_size, duration_ms, voice, model_revision, encoding
    )
    values (
      ${`cache-${key}`}, ${`articles/${key}.mp3`}, 'ready', 65536, ${durationMs},
      'F1', 'rev-1', 'mp3-mono-32k-v1'
    )
    returning id
  `;
  return id;
}

async function seedArticle(input: {
  key: string;
  state: 'preparing' | 'ready' | 'failed';
  bodyText: string;
  audioDurationMs?: number;
  sentences: readonly SeedSentence[];
}): Promise<{ id: string; bodyHash: string; bodyText: string; durationMs: number | null }> {
  const audioAssetId =
    input.state === 'ready' ? await insertReadyAudio(input.key, input.audioDurationMs!) : null;
  const bodyHash = `hash-${input.key}`;
  const attempts = input.state === 'failed' ? 5 : 0;
  const lastErrorCode = input.state === 'failed' ? 'tts_error' : null;
  const collectedAt = input.state === 'ready' ? '2026-11-01T12:00:00Z' : null;

  const [{ id }] = await sql<{ id: string }[]>`
    insert into articles (
      feed_key, category_key, source_url, title, body_text, body_hash,
      state, attempts, last_error_code, audio_asset_id, collected_at
    )
    values (
      'nasa-technology', 'technology', ${`https://example.com/${input.key}`},
      ${`Title ${input.key}`}, ${input.bodyText}, ${bodyHash},
      ${input.state}, ${attempts}, ${lastErrorCode}, ${audioAssetId}, ${collectedAt}
    )
    returning id
  `;

  let cursor = 0;
  for (let i = 0; i < input.sentences.length; i += 1) {
    const sentence = input.sentences[i];
    const bodyStart = input.bodyText.indexOf(sentence.text, cursor);
    if (bodyStart === -1) {
      throw new Error(`Seed sentence not found in bodyText: ${sentence.text}`);
    }
    const bodyEnd = bodyStart + sentence.text.length;
    cursor = bodyEnd;
    await sql`
      insert into article_sentences (
        article_id, sentence_index, paragraph_index, text, body_start, body_end, start_ms, end_ms
      )
      values (
        ${id}, ${i}, ${sentence.paragraphIndex}, ${sentence.text},
        ${bodyStart}, ${bodyEnd}, ${sentence.startMs}, ${sentence.endMs}
      )
    `;
  }

  return {
    id,
    bodyHash,
    bodyText: input.bodyText,
    durationMs: input.state === 'ready' ? input.audioDurationMs! : null,
  };
}

async function fetchSentences(articleId: string): Promise<MigratedSentenceRow[]> {
  return sql<MigratedSentenceRow[]>`
    select
      sentence_index,
      paragraph_index,
      text,
      body_start,
      body_end,
      start_ms,
      end_ms
    from article_sentences
    where article_id = ${articleId}
    order by sentence_index asc
  `;
}

function summarizeSentences(rows: readonly MigratedSentenceRow[]) {
  return rows.map((row) => ({
    index: row.sentence_index,
    paragraph: row.paragraph_index,
    text: row.text,
    start: row.start_ms,
    end: row.end_ms,
  }));
}

describe('data migration 0003_resplit_article_sentences', () => {
  it('re-splits stored articles across all states, remaps timings, preserves body and lookups, and is idempotent', async () => {
    // Apply only the SQL migrations first so we can seed pre-migration data in the previous format.
    await resetToSqlMigrations();

    // 1. Ready article with broken fragments from old Intl.Segmenter (U.S., Dr., (p. 42).).
    const brokenBody =
      'The U.S. agency tested new optics. Dr. Elena Vance reviewed the logs (p. 42).';
    const brokenArticle = await seedArticle({
      key: 'broken-fragments',
      state: 'ready',
      bodyText: brokenBody,
      audioDurationMs: 7500,
      sentences: [
        { paragraphIndex: 0, text: 'The U.S.', startMs: 0, endMs: 900 },
        { paragraphIndex: 0, text: 'agency tested new optics.', startMs: 1200, endMs: 3100 },
        { paragraphIndex: 0, text: 'Dr.', startMs: 3400, endMs: 3800 },
        {
          paragraphIndex: 0,
          text: 'Elena Vance reviewed the logs (p.',
          startMs: 4100,
          endMs: 6200,
        },
        { paragraphIndex: 0, text: '42).', startMs: 6500, endMs: 7200 },
      ],
    });

    // 2. Ready article with an independent-clause semicolon and a list-semicolon sentence.
    const clause1 = 'The rover landed safely;';
    const clause2 = 'its cameras began scanning the horizon.';
    const listSentence =
      'Three sites were surveyed: Pasadena, California; Houston, Texas; and Greenbelt, Maryland.';
    const semicolonBody = `${clause1} ${clause2}\n\n${listSentence}`;
    const semicolonArticle = await seedArticle({
      key: 'semicolons',
      state: 'ready',
      bodyText: semicolonBody,
      audioDurationMs: 10500,
      sentences: [
        { paragraphIndex: 0, text: `${clause1} ${clause2}`, startMs: 0, endMs: 4000 },
        { paragraphIndex: 1, text: listSentence, startMs: 4300, endMs: 10200 },
      ],
    });

    // 3. Ready article with compound merge + semicolon split and endMs exceeding audio duration_ms.
    const compoundBody = 'Dr. Ada arrived early; the lab opened promptly. Data flowed steadily.';
    const compoundArticle = await seedArticle({
      key: 'compound',
      state: 'ready',
      bodyText: compoundBody,
      audioDurationMs: 6000,
      sentences: [
        { paragraphIndex: 0, text: 'Dr.', startMs: 0, endMs: 500 },
        {
          paragraphIndex: 0,
          text: 'Ada arrived early; the lab opened promptly.',
          startMs: 800,
          endMs: 4800,
        },
        { paragraphIndex: 0, text: 'Data flowed steadily.', startMs: 5100, endMs: 6400 },
      ],
    });

    // 4. Ready article with clean multi-paragraph text, emoji surrogate pairs, quotes and escapes.
    const cleanPara0Sent0 = 'She noted "path C:\\orbit\\logs" in her café\'s logbook 🚀.';
    const cleanPara0Sent1 = 'Telemetry stayed nominal — zero faults.';
    const cleanPara1Sent0 = 'Another day began smoothly.';
    const cleanBody = `${cleanPara0Sent0} ${cleanPara0Sent1}\n\n${cleanPara1Sent0}`;
    const cleanArticle = await seedArticle({
      key: 'clean-unicode',
      state: 'ready',
      bodyText: cleanBody,
      audioDurationMs: 8500,
      sentences: [
        { paragraphIndex: 0, text: cleanPara0Sent0, startMs: 0, endMs: 3200 },
        { paragraphIndex: 0, text: cleanPara0Sent1, startMs: 3500, endMs: 6100 },
        { paragraphIndex: 1, text: cleanPara1Sent0, startMs: 6400, endMs: 8200 },
      ],
    });

    // 5. Preparing and failed articles with null timings and null audio_asset_id.
    const preparingBody = 'Dr. Lin checked the mirror; the signal improved immediately.';
    const preparingArticle = await seedArticle({
      key: 'preparing',
      state: 'preparing',
      bodyText: preparingBody,
      sentences: [
        { paragraphIndex: 0, text: 'Dr.', startMs: null, endMs: null },
        {
          paragraphIndex: 0,
          text: 'Lin checked the mirror; the signal improved immediately.',
          startMs: null,
          endMs: null,
        },
      ],
    });

    const failedBody = 'The U.K. probe sent a report (p. 7).';
    const failedArticle = await seedArticle({
      key: 'failed',
      state: 'failed',
      bodyText: failedBody,
      sentences: [
        { paragraphIndex: 0, text: 'The U.K.', startMs: null, endMs: null },
        { paragraphIndex: 0, text: 'probe sent a report (p.', startMs: null, endMs: null },
        { paragraphIndex: 0, text: '7).', startMs: null, endMs: null },
      ],
    });

    // 6. Existing lookup_entries row referencing text from one of the migrated articles.
    const [{ id: memberId }] = await sql<{ id: string }[]>`
      insert into members (email, status) values ('reader@example.com', 'active') returning id
    `;
    const [{ id: lookupId }] = await sql<{ id: string }[]>`
      insert into lookup_entries (
        owner_id, context_text, context_hash, selection_start, selection_end,
        selected_text, lemma, lemma_key, pos, meaning_zh, accepted_forms
      )
      values (
        ${memberId}, ${`${clause1} ${clause2}`}, 'ctx-rover', 4, 9,
        'rover', 'rover', 'rover', 'noun', '漫游车', ${['rover']}
      )
      returning id
    `;

    const allArticles = [
      { ...brokenArticle, state: 'ready' as const },
      { ...semicolonArticle, state: 'ready' as const },
      { ...compoundArticle, state: 'ready' as const },
      { ...cleanArticle, state: 'ready' as const },
      { ...preparingArticle, state: 'preparing' as const },
      { ...failedArticle, state: 'failed' as const },
    ];

    // Execute the full `task migrate` path.
    await migrateTestDatabase(connectionUri);

    // Tracking table records 0003_resplit_article_sentences with matching checksum.
    const recorded = await sql<{ id: string; checksum: string }[]>`
      select id, checksum from drizzle.__vexto_data_migrations order by id asc
    `;
    expect(recorded).toEqual([
      {
        id: resplitArticleSentencesMigration.id,
        checksum: resplitArticleSentencesMigration.checksum,
      },
    ]);

    // Every article's body_text and body_hash remain completely unchanged.
    const storedArticles = await sql<{ id: string; body_text: string; body_hash: string }[]>`
      select id, body_text, body_hash from articles
    `;
    const storedById = new Map(storedArticles.map((row) => [row.id, row]));
    for (const article of allArticles) {
      expect(storedById.get(article.id)).toEqual({
        id: article.id,
        body_text: article.bodyText,
        body_hash: article.bodyHash,
      });
    }

    // Universal invariants on every migrated article_sentences row.
    for (const article of allArticles) {
      const rows = await fetchSentences(article.id);
      expect(rows.length).toBeGreaterThan(0);
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        expect(row.sentence_index).toBe(i);
        expect(article.bodyText.slice(row.body_start, row.body_end)).toBe(row.text);
        if (article.state === 'ready') {
          expect(row.start_ms).not.toBeNull();
          expect(row.end_ms).not.toBeNull();
          expect(row.start_ms!).toBeGreaterThanOrEqual(0);
          expect(row.start_ms!).toBeLessThanOrEqual(row.end_ms!);
          expect(row.end_ms!).toBeLessThanOrEqual(article.durationMs!);
          if (i > 0) {
            expect(rows[i - 1].end_ms!).toBeLessThanOrEqual(row.start_ms!);
          }
        } else {
          expect(row.start_ms).toBeNull();
          expect(row.end_ms).toBeNull();
        }
      }
    }

    // Case 1: Broken fragments merged with [firstOld.start_ms, lastOld.end_ms].
    const brokenRows = await fetchSentences(brokenArticle.id);
    expect(summarizeSentences(brokenRows)).toEqual([
      {
        index: 0,
        paragraph: 0,
        text: 'The U.S. agency tested new optics.',
        start: 0,
        end: 3100,
      },
      {
        index: 1,
        paragraph: 0,
        text: 'Dr. Elena Vance reviewed the logs (p. 42).',
        start: 3400,
        end: 7200,
      },
    ]);

    // Case 2: Independent-clause semicolon splits proportionally & seamlessly; list stays intact.
    const expectedSemicolonCut = Math.round(
      (4000 * clause1.length) / (clause1.length + clause2.length),
    );
    const semicolonRows = await fetchSentences(semicolonArticle.id);
    expect(summarizeSentences(semicolonRows)).toEqual([
      { index: 0, paragraph: 0, text: clause1, start: 0, end: expectedSemicolonCut },
      { index: 1, paragraph: 0, text: clause2, start: expectedSemicolonCut, end: 4000 },
      { index: 2, paragraph: 1, text: listSentence, start: 4300, end: 10200 },
    ]);
    expect(semicolonRows[1].start_ms).toBe(semicolonRows[0].end_ms);

    // Case 3: Compound merge + semicolon split + clamping to audio_assets.duration_ms (6000).
    const overlapLen0 = 'Ada arrived early;'.length;
    const overlapLen1 = 'the lab opened promptly.'.length;
    const expectedCompoundCut =
      800 + Math.round(((4800 - 800) * overlapLen0) / (overlapLen0 + overlapLen1));
    const compoundRows = await fetchSentences(compoundArticle.id);
    expect(summarizeSentences(compoundRows)).toEqual([
      {
        index: 0,
        paragraph: 0,
        text: 'Dr. Ada arrived early;',
        start: 0,
        end: expectedCompoundCut,
      },
      {
        index: 1,
        paragraph: 0,
        text: 'the lab opened promptly.',
        start: expectedCompoundCut,
        end: 4800,
      },
      { index: 2, paragraph: 0, text: 'Data flowed steadily.', start: 5100, end: 6000 },
    ]);

    // Case 4: Clean multi-paragraph + emoji + special characters keeps exact timings.
    const cleanRows = await fetchSentences(cleanArticle.id);
    expect(summarizeSentences(cleanRows)).toEqual([
      { index: 0, paragraph: 0, text: cleanPara0Sent0, start: 0, end: 3200 },
      { index: 1, paragraph: 0, text: cleanPara0Sent1, start: 3500, end: 6100 },
      { index: 2, paragraph: 1, text: cleanPara1Sent0, start: 6400, end: 8200 },
    ]);

    // Case 5: Preparing and failed articles re-split with null timestamps.
    const preparingRows = await fetchSentences(preparingArticle.id);
    expect(preparingRows.map((r) => [r.text, r.start_ms, r.end_ms])).toEqual([
      ['Dr. Lin checked the mirror;', null, null],
      ['the signal improved immediately.', null, null],
    ]);

    const failedRows = await fetchSentences(failedArticle.id);
    expect(failedRows.map((r) => [r.text, r.start_ms, r.end_ms])).toEqual([
      ['The U.K. probe sent a report (p. 7).', null, null],
    ]);

    // Case 6: Existing lookup_entries row remains intact.
    const [lookup] = await sql`select * from lookup_entries where id = ${lookupId}`;
    expect(lookup).toMatchObject({
      id: lookupId,
      owner_id: memberId,
      context_text: `${clause1} ${clause2}`,
      context_hash: 'ctx-rover',
      selection_start: 4,
      selection_end: 9,
      selected_text: 'rover',
      lemma: 'rover',
      meaning_zh: '漫游车',
    });

    // Idempotency: re-running migrateTestDatabase leaves tracking and sentence rows unchanged.
    const beforeSecondRun = await sql`
      select * from article_sentences order by article_id asc, sentence_index asc
    `;
    await migrateTestDatabase(connectionUri);

    const recordedAfterSecondRun = await sql<{ id: string; checksum: string }[]>`
      select id, checksum from drizzle.__vexto_data_migrations order by id asc
    `;
    expect(recordedAfterSecondRun).toEqual(recorded);

    const afterSecondRun = await sql`
      select * from article_sentences order by article_id asc, sentence_index asc
    `;
    expect(afterSecondRun).toEqual(beforeSecondRun);
  }, 30_000);

  it('aborts cleanly while collect holds an active lease and succeeds once the lease expires', async () => {
    await resetToSqlMigrations();

    const bodyText = 'The U.S. agency tested optics.';
    const article = await seedArticle({
      key: 'active-lease',
      state: 'ready',
      bodyText,
      audioDurationMs: 3000,
      sentences: [
        { paragraphIndex: 0, text: 'The U.S.', startMs: 0, endMs: 900 },
        { paragraphIndex: 0, text: 'agency tested optics.', startMs: 1200, endMs: 2800 },
      ],
    });

    await sql`
      update job_leases
      set holder = gen_random_uuid(), expires_at = now() + interval '10 minutes'
      where name = 'collect'
    `;

    await expect(runDataMigrations(sql, [resplitArticleSentencesMigration])).rejects.toThrow(
      DataMigrationError,
    );

    const untouchedRows = await fetchSentences(article.id);
    expect(summarizeSentences(untouchedRows)).toEqual([
      { index: 0, paragraph: 0, text: 'The U.S.', start: 0, end: 900 },
      { index: 1, paragraph: 0, text: 'agency tested optics.', start: 1200, end: 2800 },
    ]);
    const recordedWhileActive = await sql<{ id: string }[]>`
      select id from drizzle.__vexto_data_migrations
    `;
    expect(recordedWhileActive).toEqual([]);

    await sql`
      update job_leases
      set expires_at = now() - interval '1 second'
      where name = 'collect'
    `;

    expect(await runDataMigrations(sql, [resplitArticleSentencesMigration])).toEqual([
      resplitArticleSentencesMigration.id,
    ]);

    const migratedRows = await fetchSentences(article.id);
    expect(summarizeSentences(migratedRows)).toEqual([
      { index: 0, paragraph: 0, text: bodyText, start: 0, end: 2800 },
    ]);
    const recordedAfterExpiry = await sql<{ id: string; checksum: string }[]>`
      select id, checksum from drizzle.__vexto_data_migrations
    `;
    expect(recordedAfterExpiry).toEqual([
      {
        id: resplitArticleSentencesMigration.id,
        checksum: resplitArticleSentencesMigration.checksum,
      },
    ]);
  }, 30_000);
});
