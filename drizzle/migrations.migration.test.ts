import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateTestDatabase, POSTGRES_IMAGE } from '../scripts/lib/test-services.ts';

// The migration scripts build the database of .docs/design/data.md from empty, as a deployment
// does. Every case runs in a transaction that is rolled back, so the cases do not see each
// other's rows.

let container: StartedPostgreSqlContainer;
let sql: postgres.Sql;

beforeAll(async () => {
  container = await new PostgreSqlContainer(POSTGRES_IMAGE).withDatabase('vexto').start();
  await migrateTestDatabase(container.getConnectionUri());
  sql = postgres(container.getConnectionUri(), { max: 2, onnotice: () => {} });
}, 180_000);

afterAll(async () => {
  await sql?.end();
  await container?.stop();
});

class Rollback extends Error {}

/** Runs the case in a transaction that is always rolled back. */
async function inRolledBack(work: (tx: postgres.TransactionSql) => Promise<void>) {
  await sql
    .begin(async (tx) => {
      await work(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) {
        throw error;
      }
    });
}

/** Expects the statement to fail on the named constraint; a savepoint keeps the case going. */
async function expectViolation(tx: postgres.TransactionSql, constraint: string, statement: string) {
  await expect(tx.savepoint((sp) => sp.unsafe(statement))).rejects.toMatchObject({
    constraint_name: constraint,
  });
}

async function names(query: postgres.PendingQuery<{ name: string }[]>) {
  return (await query).map((row) => row.name).sort();
}

const tables = [
  'article_sentences',
  'articles',
  'audio_assets',
  'examples',
  'feed_cursors',
  'job_leases',
  'lookup_entries',
  'members',
  'operation_receipts',
  'review_progress',
  'seen_items',
  'sentence_grammar',
  'synthesis_cpu_months',
  'translation_sets',
  'usage_records',
  'visits',
  'vocabulary_cards',
  'vocabulary_examples',
];

describe('the first migration scripts', () => {
  it('create exactly the tables of the data design', async () => {
    const created = await names(
      sql`select table_name as name from information_schema.tables
          where table_schema = 'public' and table_type = 'BASE TABLE'`,
    );

    expect(created).toEqual(tables);
  });

  it('run again without changing anything', async () => {
    await migrateTestDatabase(container.getConnectionUri());

    const [{ count }] = await sql<{ count: number }[]>`
      select count(*)::int as count from drizzle.__drizzle_migrations`;
    expect(count).toBe(5);
  });

  it('create the keys, foreign keys and checks', async () => {
    const constraints = await names(
      sql`select conname as name from pg_constraint
          where connamespace = 'public'::regnamespace and contype in ('p', 'u', 'f', 'c')`,
    );

    expect(constraints).toEqual(
      expect.arrayContaining([
        'members_pkey',
        'members_email_key',
        'members_clerk_user_id_key',
        'members_email_lower_check',
        'articles_body_hash_key',
        'articles_origin_check',
        'articles_ready_check',
        'article_sentences_pkey',
        'visits_pkey',
        'lookup_entries_owner_id_context_hash_selection_key',
        'examples_lookup_entry_id_position_key',
        'examples_lookup_entry_id_content_hash_key',
        'vocabulary_examples_card_id_position_key',
        'vocabulary_examples_card_id_content_hash_key',
        'translation_sets_pkey',
        'review_progress_pkey',
        'audio_assets_object_key_key',
        'operation_receipts_pkey',
        'operation_receipts_owner_id_members_id_fk',
        'sentence_grammar_pkey',
        'sentence_grammar_article_sentence_key',
        'sentence_grammar_article_sentence_fk',
        'sentence_grammar_chunks_check',
        'sentence_grammar_main_verbs_check',
        'sentence_grammar_tree_check',
        'sentence_grammar_translation_zh_check',
        'usage_records_owner_id_members_id_fk',
        'synthesis_cpu_months_month_check',
      ]),
    );
  });

  it('create the indexes the lists, searches and the collection job use', async () => {
    const indexes = await names(
      sql`select indexname as name from pg_indexes where schemaname = 'public'`,
    );

    expect(indexes).toEqual(
      expect.arrayContaining([
        'articles_state_collected_at_id_idx',
        'articles_state_title_id_idx',
        'articles_state_feed_key_id_idx',
        'articles_state_category_key_id_idx',
        'articles_body_fts_idx',
        'articles_state_retry_at_idx',
        'articles_audio_asset_id_idx',
        'visits_owner_id_last_opened_at_article_id_idx',
        'seen_items_first_seen_at_idx',
        'vocabulary_cards_owner_id_lemma_key_pos_idx',
        'vocabulary_cards_owner_id_lemma_key_id_idx',
        'vocabulary_cards_owner_id_created_at_id_idx',
        'vocabulary_cards_source_lookup_entry_id_idx',
        'vocabulary_examples_text_fts_idx',
        'review_progress_owner_id_mode_due_at_card_id_idx',
        'review_progress_owner_id_mode_round_card_id_idx',
        'audio_assets_cache_key_idx',
        'audio_assets_state_created_at_id_idx',
        'operation_receipts_created_at_idx',
      ]),
    );
    const [{ definition }] = await sql<{ definition: string }[]>`
      select indexdef as definition from pg_indexes where indexname = 'audio_assets_cache_key_idx'`;
    expect(definition).toMatch(/^CREATE UNIQUE INDEX .* WHERE \(state <> 'retiring'::text\)$/);
    const [{ definition: audioAssetIdx }] = await sql<{ definition: string }[]>`
      select indexdef as definition from pg_indexes where indexname = 'articles_audio_asset_id_idx'`;
    expect(audioAssetIdx).toMatch(/^CREATE INDEX .* WHERE \(audio_asset_id IS NOT NULL\)$/);
  });

  it('insert the collection lease, already expired', async () => {
    const leases = await sql`select name, holder, expires_at::text as expires from job_leases`;

    expect(leases).toEqual([{ name: 'collect', holder: null, expires: '-infinity' }]);
  });
});

describe('the constraints', () => {
  it('keep member emails lower-case and statuses known', async () => {
    await inRolledBack(async (tx) => {
      await expectViolation(
        tx,
        'members_email_lower_check',
        `insert into members (email, status) values ('Ada@Example.com', 'active')`,
      );
      await expectViolation(
        tx,
        'members_status_check',
        `insert into members (email, status) values ('ada@example.com', 'paused')`,
      );
    });
  });

  it('let audio rows share a cache key only with retiring rows', async () => {
    await inRolledBack(async (tx) => {
      const audio = (objectKey: string, state: string) =>
        `insert into audio_assets (cache_key, object_key, state, voice, model_revision, encoding)
         values ('key-1', '${objectKey}', '${state}', 'F1', 'rev', 'mp3-mono-32k-v1')`;
      await tx.unsafe(audio('speech/a.mp3', 'retiring'));
      await tx.unsafe(audio('speech/b.mp3', 'pending'));
      await expectViolation(tx, 'audio_assets_cache_key_idx', audio('speech/c.mp3', 'pending'));
      await expectViolation(tx, 'audio_assets_object_key_key', audio('speech/a.mp3', 'retiring'));
      await expectViolation(tx, 'audio_assets_ready_check', audio('speech/d.mp3', 'ready'));
    });
  });

  it('keep articles consistent and searchable, and delete their sentences and visits', async () => {
    await inRolledBack(async (tx) => {
      const [{ id: memberId }] = await tx`
        insert into members (email, status) values ('ada@example.com', 'active') returning id`;
      const article = (hash: string, state: string, extra = '') =>
        `insert into articles (feed_key, category_key, source_url, title, body_text, body_hash, state${extra ? ', attempts' : ''})
         values ('nasa-technology', 'technology', 'https://example.com/a', 'Satellites',
                 'Engineers launched new satellites.', '${hash}', '${state}'${extra})`;
      await expectViolation(tx, 'articles_ready_check', article('h1', 'ready'));
      await expectViolation(tx, 'articles_attempts_check', article('h2', 'preparing', ', 6'));
      await expectViolation(tx, 'articles_state_check', article('h3', 'draft'));
      await expectViolation(
        tx,
        'articles_origin_check',
        `insert into articles (feed_key, category_key, origin, title, body_text, body_hash, state)
         values ('nasa-technology', 'technology', 'manual', 'Satellites',
                 'Engineers launched new satellites.', 'h-bad-origin', 'preparing')`,
      );
      const [{ id: articleId, origin }] = await tx.unsafe(
        `${article('h4', 'preparing')} returning id, origin`,
      );
      expect(origin).toBe('feed');
      const [{ origin: importOrigin, source_url: importSourceUrl }] = await tx`
        insert into articles (feed_key, category_key, origin, source_url, title, body_text, body_hash, state)
        values ('nasa-technology', 'technology', 'import', null, 'Local Note',
                'Imported text without a source URL.', 'h-import-null-url', 'preparing')
        returning origin, source_url`;
      expect(importOrigin).toBe('import');
      expect(importSourceUrl).toBeNull();
      await expectViolation(tx, 'articles_body_hash_key', article('h4', 'preparing'));

      const [found] = await tx`
        select id from articles where body_fts @@ plainto_tsquery('english', 'satellite')`;
      expect(found.id).toBe(articleId);

      await tx`insert into article_sentences
        (article_id, sentence_index, paragraph_index, text, body_start, body_end)
        values (${articleId}, 0, 0, 'Engineers launched new satellites.', 0, 34)`;
      await tx`insert into visits (owner_id, article_id, last_opened_at)
        values (${memberId}, ${articleId}, now())`;
      await tx`delete from articles where id = ${articleId}`;
      const [{ left }] = await tx`select
        (select count(*) from article_sentences)::int + (select count(*) from visits)::int as left`;
      expect(left).toBe(0);
    });
  });

  it('check lookups, cards, examples, options and progress, and delete what a card owns', async () => {
    await inRolledBack(async (tx) => {
      const [{ id: memberId }] = await tx`
        insert into members (email, status) values ('ada@example.com', 'active') returning id`;
      const lookup = (meaning: string, forms: string) =>
        `insert into lookup_entries (owner_id, context_text, context_hash, selection_start,
           selection_end, selected_text, lemma, lemma_key, pos, meaning_zh, accepted_forms)
         values ('${memberId}', 'It was resilient.', 'ctx', 7, 16, 'resilient', 'resilient',
                 'resilient', 'adjective', '${meaning}', ${forms})`;
      await expectViolation(
        tx,
        'lookup_entries_meaning_zh_check',
        lookup('有'.repeat(31), `'{resilient}'`),
      );
      await expectViolation(tx, 'lookup_entries_accepted_forms_check', lookup('有韧性的', `'{}'`));
      const [{ id: lookupId }] = await tx.unsafe(
        `${lookup('有'.repeat(30), `'{resilient}'`)} returning id`,
      );

      await expectViolation(
        tx,
        'examples_target_ranges_check',
        `insert into examples (lookup_entry_id, position, text, target_ranges, content_hash)
         values ('${lookupId}', 0, 'She is resilient.', '[]', 'e0')`,
      );

      const [{ id: cardId }] = await tx`
        insert into vocabulary_cards (owner_id, source_lookup_entry_id, lemma, lemma_key, pos,
          meaning_zh, accepted_forms)
        values (${memberId}, ${lookupId}, 'resilient', 'resilient', 'adjective', '有韧性的',
                ${['resilient']}) returning id`;
      await tx`insert into vocabulary_examples (card_id, position, text, target_ranges, content_hash)
        values (${cardId}, 0, 'Cities are becoming more resilient.', ${tx.json([[25, 34]])}, 'v0')`;
      const [match] = await tx`select card_id from vocabulary_examples
        where text_fts @@ plainto_tsquery('english', 'becomes')`;
      expect(match.card_id).toBe(cardId);

      const options = (correct: string, count: number) =>
        JSON.stringify(
          Array.from({ length: count }, (_, i) => ({
            id: i === 0 ? correct : crypto.randomUUID(),
            pos: 'adjective',
            meaningZh: `选项${i}`,
          })),
        );
      const correctId = crypto.randomUUID();
      const translation = (json: string, correct: string) =>
        `insert into translation_sets (card_id, options, correct_option_id)
         values ('${cardId}', '${json}', '${correct}')`;
      await expectViolation(
        tx,
        'translation_sets_options_check',
        translation(options(correctId, 3), correctId),
      );
      await expectViolation(
        tx,
        'translation_sets_correct_option_check',
        translation(options(correctId, 4), crypto.randomUUID()),
      );
      await tx.unsafe(translation(options(correctId, 4), correctId));

      const progress = (mode: string, round: number, due: string) =>
        `insert into review_progress (owner_id, card_id, mode, round, due_at)
         values ('${memberId}', '${cardId}', '${mode}', ${round}, ${due})`;
      await expectViolation(tx, 'review_progress_due_at_check', progress('spell', 3, 'null'));
      await expectViolation(tx, 'review_progress_round_check', progress('spell', 8, 'now()'));
      await tx.unsafe(progress('speak', 0, 'null'));
      await tx.unsafe(progress('spell', 7, 'null'));
      await tx.unsafe(progress('translate', 2, 'now()'));

      await tx`delete from lookup_entries where id = ${lookupId}`;
      const [card] = await tx`select source_lookup_entry_id from vocabulary_cards`;
      expect(card.source_lookup_entry_id).toBeNull();

      await tx`delete from vocabulary_cards where id = ${cardId}`;
      const [{ left }] = await tx`select
        (select count(*) from vocabulary_examples)::int + (select count(*) from translation_sets)::int
        + (select count(*) from review_progress)::int as left`;
      expect(left).toBe(0);
    });
  });

  it('keep the collection state, receipts and usage records in range', async () => {
    await inRolledBack(async (tx) => {
      await expectViolation(
        tx,
        'synthesis_cpu_months_month_check',
        `insert into synthesis_cpu_months (month) values ('2026-11-02')`,
      );
      await tx`insert into synthesis_cpu_months (month) values ('2026-11-01')`;
      await tx`insert into synthesis_cpu_months (month, synthesis_seconds) values ('2026-11-01', 12.34)
        on conflict (month) do update
        set synthesis_seconds = synthesis_cpu_months.synthesis_seconds + excluded.synthesis_seconds`;
      const [{ seconds }] = await tx`
        select synthesis_seconds::text as seconds from synthesis_cpu_months`;
      expect(seconds).toBe('12.3');

      await expectViolation(
        tx,
        'feed_cursors_failed_attempts_check',
        `insert into feed_cursors (feed_key, last_occurrence_at, failed_attempts)
         values ('nasa-technology', now(), 6)`,
      );
      await expectViolation(
        tx,
        'operation_receipts_owner_id_members_id_fk',
        `insert into operation_receipts (owner_id, operation_id, kind, request_digest, response_status)
         values (gen_random_uuid(), gen_random_uuid(), 'review.submit', 'd', 200)`,
      );
      await expectViolation(
        tx,
        'usage_records_kind_check',
        `insert into usage_records (kind, provider, model, status)
         values ('speak', 'openai', 'model', 'pending')`,
      );
      await tx`insert into usage_records (kind, provider, model, status)
        values ('speak_transcribe', 'openai', 'gpt-transcribe', 'pending')`;
      await tx`insert into usage_records (kind, provider, model, status)
        values ('speak_homophone', 'openai', 'gpt-6-luna', 'pending')`;
      await tx`insert into usage_records (kind, provider, model, status)
        values ('grammar', 'openai', 'gpt-6-luna', 'pending')`;
    });
  });
});

describe('incremental migration 0002_speak_usage_kinds', () => {
  it('preserves existing usage_records rows from 0001 and widens usage_records_kind_check', async () => {
    const upgradeDb = 'vexto_upgrade_0002';
    await sql.unsafe(`create database ${upgradeDb}`);
    const upgradeUri = container.getConnectionUri().replace(/\/vexto(\?|$)/, `/${upgradeDb}$1`);
    const upgradeSql = postgres(upgradeUri, { max: 2, onnotice: () => {} });
    const stagedDir = mkdtempSync(path.join(tmpdir(), 'vexto-mig-0001-'));

    try {
      const drizzleDir = path.resolve(import.meta.dirname);
      const journal = JSON.parse(
        readFileSync(path.join(drizzleDir, 'meta', '_journal.json'), 'utf8'),
      ) as { version: string; dialect: string; entries: Array<{ tag: string }> };
      const priorEntries = journal.entries.slice(0, 2);
      mkdirSync(path.join(stagedDir, 'meta'), { recursive: true });
      for (const entry of priorEntries) {
        copyFileSync(
          path.join(drizzleDir, `${entry.tag}.sql`),
          path.join(stagedDir, `${entry.tag}.sql`),
        );
      }
      writeFileSync(
        path.join(stagedDir, 'meta', '_journal.json'),
        JSON.stringify({ ...journal, entries: priorEntries }),
      );

      await migrate(drizzle(upgradeSql), { migrationsFolder: stagedDir });

      const [{ id: memberId }] = await upgradeSql<{ id: string }[]>`
        insert into members (email, status) values ('upgrade@example.com', 'active') returning id`;
      const resourceId = crypto.randomUUID();
      const longRequestId = `req_${'a'.repeat(200)}_中文_'quoted'_"double"\\slash\nline2`;
      const longErrorCode = `err_${'x'.repeat(120)}`;
      const maxPriceVersion = 'v'.repeat(40);

      const [{ id: sparseId }] = await upgradeSql<{ id: string }[]>`
        insert into usage_records (kind, provider, model, status)
        values ('lookup', 'openai', 'gpt-6-luna', 'pending')
        returning id`;
      const [{ id: richId }] = await upgradeSql<{ id: string }[]>`
        insert into usage_records (
          kind, provider, model, engine_revision, request_id, status,
          input_tokens, output_tokens, audio_ms, cpu_ms, byte_count,
          estimated_cost, price_version, owner_id, resource_type, resource_id,
          finished_at, error_code
        )
        values (
          'article_tts', 'supertonic', 'supertonic-3', 'rev-0001', ${longRequestId}, 'failed',
          12345, 678, 300000, 680000, 9007199254740991,
          '999999.999999', ${maxPriceVersion}, ${memberId}, 'article', ${resourceId},
          now(), ${longErrorCode}
        )
        returning id`;

      // At schema 0001, Speak usage kinds are rejected by usage_records_kind_check.
      await expect(
        upgradeSql`insert into usage_records (kind, provider, model, status)
          values ('speak_transcribe', 'openai', 'gpt-transcribe', 'pending')`,
      ).rejects.toMatchObject({ constraint_name: 'usage_records_kind_check' });
      await expect(
        upgradeSql`insert into usage_records (kind, provider, model, status)
          values ('speak_homophone', 'openai', 'gpt-6-luna', 'pending')`,
      ).rejects.toMatchObject({ constraint_name: 'usage_records_kind_check' });

      await migrateTestDatabase(upgradeUri);

      const [{ count }] = await upgradeSql<{ count: number }[]>`
        select count(*)::int as count from drizzle.__drizzle_migrations`;
      expect(count).toBe(5);

      const [sparse] = await upgradeSql`select * from usage_records where id = ${sparseId}`;
      expect(sparse).toMatchObject({
        id: sparseId,
        kind: 'lookup',
        provider: 'openai',
        model: 'gpt-6-luna',
        status: 'pending',
        engine_revision: null,
        request_id: null,
        input_tokens: null,
        output_tokens: null,
        audio_ms: null,
        cpu_ms: null,
        byte_count: null,
        estimated_cost: null,
        price_version: null,
        owner_id: null,
        resource_type: null,
        resource_id: null,
        finished_at: null,
        error_code: null,
      });

      const [rich] = await upgradeSql`select * from usage_records where id = ${richId}`;
      expect(rich).toMatchObject({
        id: richId,
        kind: 'article_tts',
        provider: 'supertonic',
        model: 'supertonic-3',
        engine_revision: 'rev-0001',
        request_id: longRequestId,
        status: 'failed',
        input_tokens: 12345,
        output_tokens: 678,
        audio_ms: 300000,
        cpu_ms: 680000,
        byte_count: '9007199254740991',
        estimated_cost: '999999.999999',
        price_version: maxPriceVersion,
        owner_id: memberId,
        resource_type: 'article',
        resource_id: resourceId,
        error_code: longErrorCode,
      });

      await upgradeSql`insert into usage_records (kind, provider, model, status, audio_ms, byte_count)
        values ('speak_transcribe', 'openai', 'gpt-transcribe', 'succeeded', 2000, 18432)`;
      await upgradeSql`insert into usage_records (kind, provider, model, status, input_tokens, output_tokens)
        values ('speak_homophone', 'openai', 'gpt-6-luna', 'succeeded', 250, 40)`;
      await expect(
        upgradeSql`insert into usage_records (kind, provider, model, status)
          values ('speak', 'openai', 'gpt-transcribe', 'pending')`,
      ).rejects.toMatchObject({ constraint_name: 'usage_records_kind_check' });
    } finally {
      rmSync(stagedDir, { recursive: true, force: true });
      await upgradeSql.end();
      await sql.unsafe(`drop database if exists ${upgradeDb}`);
    }
  });
});

describe('incremental migration 0003_article_origin_and_nullable_source_url', () => {
  it('defaults existing articles to origin=feed, allows null source_url for imports, and adds partial index', async () => {
    const upgradeDb = 'vexto_upgrade_0003';
    await sql.unsafe(`create database ${upgradeDb}`);
    const upgradeUri = container.getConnectionUri().replace(/\/vexto(\?|$)/, `/${upgradeDb}$1`);
    const upgradeSql = postgres(upgradeUri, { max: 2, onnotice: () => {} });
    const stagedDir = mkdtempSync(path.join(tmpdir(), 'vexto-mig-0002-'));

    try {
      const drizzleDir = path.resolve(import.meta.dirname);
      const journal = JSON.parse(
        readFileSync(path.join(drizzleDir, 'meta', '_journal.json'), 'utf8'),
      ) as { version: string; dialect: string; entries: Array<{ tag: string }> };
      const priorEntries = journal.entries.slice(0, 3);
      mkdirSync(path.join(stagedDir, 'meta'), { recursive: true });
      for (const entry of priorEntries) {
        copyFileSync(
          path.join(drizzleDir, `${entry.tag}.sql`),
          path.join(stagedDir, `${entry.tag}.sql`),
        );
      }
      writeFileSync(
        path.join(stagedDir, 'meta', '_journal.json'),
        JSON.stringify({ ...journal, entries: priorEntries }),
      );

      await migrate(drizzle(upgradeSql), { migrationsFolder: stagedDir });

      const [{ id: readyAudioId }] = await upgradeSql<{ id: string }[]>`
        insert into audio_assets (
          cache_key, object_key, state, byte_size, duration_ms, voice, model_revision, encoding
        )
        values (
          'upgrade-0003-ready-audio', 'articles/upgrade-0003-ready.mp3', 'ready', 65536, 12000,
          'F1', 'rev-1', 'mp3-mono-32k-v1'
        )
        returning id`;

      const specialUrl = 'https://news.example.org/articles/caf%C3%A9?ref=a&note=1';
      const specialTitle = `NASA's "Lunar" & Café Guide — 2026`;
      const specialAuthor = `O'Brien, José`;
      const readyBody = `Engineers tested "quoted" optics & café logs. Telemetry remained steady.`;

      const [{ id: readyId }] = await upgradeSql<{ id: string }[]>`
        insert into articles (
          feed_key, category_key, source_url, title, author, body_text, body_hash,
          state, attempts, audio_asset_id, collected_at
        )
        values (
          'nasa-technology', 'technology', ${specialUrl}, ${specialTitle}, ${specialAuthor},
          ${readyBody}, 'hash-0003-ready', 'ready', 1, ${readyAudioId}, '2026-11-22T09:00:00Z'
        )
        returning id`;
      await upgradeSql`
        insert into article_sentences (
          article_id, sentence_index, paragraph_index, text, body_start, body_end, start_ms, end_ms
        )
        values
          (${readyId}, 0, 0, 'Engineers tested "quoted" optics & café logs.', 0, 44, 0, 6000),
          (${readyId}, 1, 0, 'Telemetry remained steady.', 45, 71, 6300, 11700)`;

      const [{ id: preparingId }] = await upgradeSql<{ id: string }[]>`
        insert into articles (
          feed_key, category_key, source_url, title, author, body_text, body_hash, state
        )
        values (
          'nist-news', 'technology', 'https://nist.example.org/prep', 'Preparing', null,
          'A preparing article waits for audio.', 'hash-0003-preparing', 'preparing'
        )
        returning id`;
      await upgradeSql`
        insert into article_sentences (
          article_id, sentence_index, paragraph_index, text, body_start, body_end
        )
        values (${preparingId}, 0, 0, 'A preparing article waits for audio.', 0, 36)`;

      const [{ id: failedId }] = await upgradeSql<{ id: string }[]>`
        insert into articles (
          feed_key, category_key, source_url, title, body_text, body_hash,
          state, attempts, last_error_code
        )
        values (
          'loc-inside-adams', 'history', 'https://loc.example.org/failed', 'Failed',
          'A failed article keeps its error.', 'hash-0003-failed', 'failed', 5, 'tts_error'
        )
        returning id`;
      await upgradeSql`
        insert into article_sentences (
          article_id, sentence_index, paragraph_index, text, body_start, body_end
        )
        values (${failedId}, 0, 0, 'A failed article keeps its error.', 0, 33)`;

      // At schema 0002, source_url is still NOT NULL.
      await expect(
        upgradeSql`insert into articles (
            feed_key, category_key, source_url, title, body_text, body_hash, state
          )
          values (
            'nasa-technology', 'technology', null, 'Null URL', 'Body.', 'hash-0002-null', 'preparing'
          )`,
      ).rejects.toMatchObject({ code: '23502', column_name: 'source_url' });

      await migrateTestDatabase(upgradeUri);

      const [{ count }] = await upgradeSql<{ count: number }[]>`
        select count(*)::int as count from drizzle.__drizzle_migrations`;
      expect(count).toBe(5);

      const [ready] = await upgradeSql`select * from articles where id = ${readyId}`;
      expect(ready).toMatchObject({
        id: readyId,
        origin: 'feed',
        source_url: specialUrl,
        title: specialTitle,
        author: specialAuthor,
        body_text: readyBody,
        state: 'ready',
        attempts: 1,
        audio_asset_id: readyAudioId,
      });

      const [preparing] = await upgradeSql`select * from articles where id = ${preparingId}`;
      expect(preparing).toMatchObject({
        id: preparingId,
        origin: 'feed',
        source_url: 'https://nist.example.org/prep',
        author: null,
        state: 'preparing',
        audio_asset_id: null,
        collected_at: null,
      });

      const [failed] = await upgradeSql`select * from articles where id = ${failedId}`;
      expect(failed).toMatchObject({
        id: failedId,
        origin: 'feed',
        source_url: 'https://loc.example.org/failed',
        state: 'failed',
        attempts: 5,
        last_error_code: 'tts_error',
      });

      // Post-migration DB accepts origin = 'import' with null and non-null source_url.
      const [{ id: importAudioId }] = await upgradeSql<{ id: string }[]>`
        insert into audio_assets (
          cache_key, object_key, state, byte_size, duration_ms, voice, model_revision, encoding
        )
        values (
          'upgrade-0003-import-audio', 'articles/upgrade-0003-import.mp3', 'ready', 32768, 6000,
          'F1', 'rev-1', 'mp3-mono-32k-v1'
        )
        returning id`;
      const [{ origin: nullUrlOrigin, source_url: nullUrlValue }] = await upgradeSql`
        insert into articles (
          feed_key, category_key, origin, source_url, title, body_text, body_hash,
          state, audio_asset_id, collected_at
        )
        values (
          'nasa-technology', 'technology', 'import', null, 'Imported without URL',
          'Imported prose without a source URL.', 'hash-0003-import-null',
          'ready', ${importAudioId}, '2026-11-23T09:00:00Z'
        )
        returning origin, source_url`;
      expect(nullUrlOrigin).toBe('import');
      expect(nullUrlValue).toBeNull();

      const [{ origin: withUrlOrigin, source_url: withUrlValue }] = await upgradeSql`
        insert into articles (
          feed_key, category_key, origin, source_url, title, body_text, body_hash, state
        )
        values (
          'nasa-technology', 'technology', 'import', 'https://curated.example.org/essay',
          'Imported with URL', 'Imported prose with a source URL.', 'hash-0003-import-url',
          'preparing'
        )
        returning origin, source_url`;
      expect(withUrlOrigin).toBe('import');
      expect(withUrlValue).toBe('https://curated.example.org/essay');

      await expect(
        upgradeSql`insert into articles (
            feed_key, category_key, origin, source_url, title, body_text, body_hash, state
          )
          values (
            'nasa-technology', 'technology', 'manual', null, 'Bad origin',
            'Invalid origin body.', 'hash-0003-bad-origin', 'preparing'
          )`,
      ).rejects.toMatchObject({ constraint_name: 'articles_origin_check' });

      const [{ definition }] = await upgradeSql<{ definition: string }[]>`
        select indexdef as definition from pg_indexes where indexname = 'articles_audio_asset_id_idx'`;
      expect(definition).toMatch(/^CREATE INDEX .* WHERE \(audio_asset_id IS NOT NULL\)$/);
    } finally {
      rmSync(stagedDir, { recursive: true, force: true });
      await upgradeSql.end();
      await sql.unsafe(`drop database if exists ${upgradeDb}`);
    }
  });
});

describe('incremental migration 0004_sentence_grammar', () => {
  it('preserves 0003 rows, creates sentence_grammar with checks and cascade FK, and widens kind checks', async () => {
    const upgradeDb = 'vexto_upgrade_0004';
    await sql.unsafe(`create database ${upgradeDb}`);
    const upgradeUri = container.getConnectionUri().replace(/\/vexto(\?|$)/, `/${upgradeDb}$1`);
    const upgradeSql = postgres(upgradeUri, { max: 2, onnotice: () => {} });
    const stagedDir = mkdtempSync(path.join(tmpdir(), 'vexto-mig-0003-'));

    try {
      const drizzleDir = path.resolve(import.meta.dirname);
      const journal = JSON.parse(
        readFileSync(path.join(drizzleDir, 'meta', '_journal.json'), 'utf8'),
      ) as { version: string; dialect: string; entries: Array<{ tag: string }> };
      const priorEntries = journal.entries.slice(0, 4);
      mkdirSync(path.join(stagedDir, 'meta'), { recursive: true });
      for (const entry of priorEntries) {
        copyFileSync(
          path.join(drizzleDir, `${entry.tag}.sql`),
          path.join(stagedDir, `${entry.tag}.sql`),
        );
      }
      writeFileSync(
        path.join(stagedDir, 'meta', '_journal.json'),
        JSON.stringify({ ...journal, entries: priorEntries }),
      );

      await migrate(drizzle(upgradeSql), { migrationsFolder: stagedDir });

      const [{ id: memberId }] = await upgradeSql<{ id: string }[]>`
        insert into members (email, status) values ('grammar-upgrade@example.com', 'active') returning id`;
      const [{ id: audioId }] = await upgradeSql<{ id: string }[]>`
        insert into audio_assets (
          cache_key, object_key, state, byte_size, duration_ms, voice, model_revision, encoding
        )
        values (
          'upgrade-0004-audio', 'articles/upgrade-0004.mp3', 'ready', 40960, 8000,
          'F1', 'rev-1', 'mp3-mono-32k-v1'
        )
        returning id`;

      const sentence0 = `NASA's "Lunar" gloves — designed for flexibility — remain tough.`;
      const sentence1 = `Café telemetry stayed steady.`;
      const [{ id: articleId }] = await upgradeSql<{ id: string }[]>`
        insert into articles (
          feed_key, category_key, origin, source_url, title, author, body_text, body_hash,
          state, audio_asset_id, collected_at
        )
        values (
          'nasa-technology', 'technology', 'import', null, 'Grammar Upgrade', null,
          ${`${sentence0} ${sentence1}`}, 'hash-0004-article', 'ready', ${audioId},
          '2026-12-05T09:00:00Z'
        )
        returning id`;
      await upgradeSql`
        insert into article_sentences (
          article_id, sentence_index, paragraph_index, text, body_start, body_end, start_ms, end_ms
        )
        values
          (${articleId}, 0, 0, ${sentence0}, 0, ${sentence0.length}, 0, 5000),
          (${articleId}, 1, 0, ${sentence1}, ${sentence0.length + 1}, ${sentence0.length + 1 + sentence1.length}, 5300, 8000)`;

      const sparseOpId = crypto.randomUUID();
      const richOpId = crypto.randomUUID();
      const richDigest = 'f'.repeat(64);
      const richBody = { note: `quoted "value" & 中文\\slash` };
      await upgradeSql`
        insert into operation_receipts (
          owner_id, operation_id, kind, request_digest, response_status, response_body
        )
        values
          (${memberId}, ${sparseOpId}, 'vocabulary.delete', 'digest-sparse', 204, null),
          (${memberId}, ${richOpId}, 'lookup.create', ${richDigest}, 201, ${JSON.stringify(richBody)}::jsonb)`;

      const [{ id: existingUsageId }] = await upgradeSql<{ id: string }[]>`
        insert into usage_records (kind, provider, model, status, request_id, owner_id)
        values ('lookup', 'openai', 'gpt-6-luna', 'succeeded', ${`req_${'a'.repeat(120)}`}, ${memberId})
        returning id`;

      // At schema 0003, grammar usage and grammar.refresh receipt kinds are rejected.
      await expect(
        upgradeSql`insert into usage_records (kind, provider, model, status)
          values ('grammar', 'openai', 'gpt-6-luna', 'pending')`,
      ).rejects.toMatchObject({ constraint_name: 'usage_records_kind_check' });
      await expect(
        upgradeSql`insert into operation_receipts (
            owner_id, operation_id, kind, request_digest, response_status
          )
          values (${memberId}, ${crypto.randomUUID()}, 'grammar.refresh', 'digest-0003', 200)`,
      ).rejects.toMatchObject({ constraint_name: 'operation_receipts_kind_check' });

      await migrateTestDatabase(upgradeUri);

      const [{ count }] = await upgradeSql<{ count: number }[]>`
        select count(*)::int as count from drizzle.__drizzle_migrations`;
      expect(count).toBe(5);

      // Existing rows survive the upgrade unchanged.
      const [existingArticle] = await upgradeSql`select * from articles where id = ${articleId}`;
      expect(existingArticle).toMatchObject({
        id: articleId,
        origin: 'import',
        source_url: null,
        author: null,
      });
      const existingReceipts = await upgradeSql`
        select operation_id, kind, request_digest, response_status, response_body
        from operation_receipts
        where owner_id = ${memberId}
        order by response_status asc`;
      expect(existingReceipts).toEqual([
        {
          operation_id: richOpId,
          kind: 'lookup.create',
          request_digest: richDigest,
          response_status: 201,
          response_body: richBody,
        },
        {
          operation_id: sparseOpId,
          kind: 'vocabulary.delete',
          request_digest: 'digest-sparse',
          response_status: 204,
          response_body: null,
        },
      ]);
      const [existingUsage] = await upgradeSql`
        select id, kind, status from usage_records where id = ${existingUsageId}`;
      expect(existingUsage).toMatchObject({
        id: existingUsageId,
        kind: 'lookup',
        status: 'succeeded',
      });

      // Widened usage_records and operation_receipts checks accept grammar kinds and reject unknown ones.
      await upgradeSql`
        insert into usage_records (kind, provider, model, status, input_tokens, output_tokens, owner_id, resource_type, resource_id)
        values ('grammar', 'openai', 'gpt-6-luna', 'succeeded', 300, 900, ${memberId}, 'article', ${articleId})`;
      await upgradeSql`
        insert into operation_receipts (owner_id, operation_id, kind, request_digest, response_status, response_body)
        values (${memberId}, ${crypto.randomUUID()}, 'grammar.refresh', 'digest-refresh', 200, ${JSON.stringify({ id: crypto.randomUUID() })}::jsonb)`;
      await expect(
        upgradeSql`insert into usage_records (kind, provider, model, status)
          values ('grammar_bad', 'openai', 'gpt-6-luna', 'pending')`,
      ).rejects.toMatchObject({ constraint_name: 'usage_records_kind_check' });
      await expect(
        upgradeSql`insert into operation_receipts (owner_id, operation_id, kind, request_digest, response_status)
          values (${memberId}, ${crypto.randomUUID()}, 'grammar.bad', 'digest-bad', 200)`,
      ).rejects.toMatchObject({ constraint_name: 'operation_receipts_kind_check' });

      // Valid sentence_grammar inserts succeed, including max 300-char translation_zh.
      const sampleTree = JSON.stringify([
        { role: '谓语动词', start: 0, end: 5, noteZh: null, children: [] },
      ]);
      const oneSpan = JSON.stringify([[0, 5]]);
      const maxTranslation = '译'.repeat(300);
      await upgradeSql`
        insert into sentence_grammar (article_id, sentence_index, chunks, main_verbs, tree, translation_zh)
        values
          (${articleId}, 0, ${JSON.stringify([[0, sentence0.length]])}::jsonb, ${JSON.stringify([[51, 57]])}::jsonb, ${sampleTree}::jsonb, ${maxTranslation}),
          (${articleId}, 1, ${JSON.stringify([[0, sentence1.length]])}::jsonb, ${JSON.stringify([[15, 21]])}::jsonb, ${sampleTree}::jsonb, '咖啡馆遥测保持稳定。')`;

      // Unique and foreign key constraints are enforced.
      await expect(
        upgradeSql`insert into sentence_grammar (article_id, sentence_index, chunks, main_verbs, tree, translation_zh)
          values (${articleId}, 0, ${oneSpan}::jsonb, ${oneSpan}::jsonb, ${sampleTree}::jsonb, '重复句。')`,
      ).rejects.toMatchObject({ constraint_name: 'sentence_grammar_article_sentence_key' });
      await expect(
        upgradeSql`insert into sentence_grammar (article_id, sentence_index, chunks, main_verbs, tree, translation_zh)
          values (${articleId}, 99, ${oneSpan}::jsonb, ${oneSpan}::jsonb, ${sampleTree}::jsonb, '越界句。')`,
      ).rejects.toMatchObject({ constraint_name: 'sentence_grammar_article_sentence_fk' });

      // All 4 CHECK constraints reject invalid payloads.
      await upgradeSql`
        insert into article_sentences (article_id, sentence_index, paragraph_index, text, body_start, body_end)
        values (${articleId}, 2, 0, 'Extra.', 0, 6)`;
      const thirteenChunks = JSON.stringify(Array.from({ length: 13 }, (_, i) => [i, i + 1]));
      const fiveVerbs = JSON.stringify(Array.from({ length: 5 }, (_, i) => [i, i + 1]));
      await expect(
        upgradeSql`insert into sentence_grammar (article_id, sentence_index, chunks, main_verbs, tree, translation_zh)
          values (${articleId}, 2, '[]'::jsonb, ${oneSpan}::jsonb, ${sampleTree}::jsonb, '空断句。')`,
      ).rejects.toMatchObject({ constraint_name: 'sentence_grammar_chunks_check' });
      await expect(
        upgradeSql`insert into sentence_grammar (article_id, sentence_index, chunks, main_verbs, tree, translation_zh)
          values (${articleId}, 2, '{}'::jsonb, ${oneSpan}::jsonb, ${sampleTree}::jsonb, '非数组断句。')`,
      ).rejects.toMatchObject({ constraint_name: 'sentence_grammar_chunks_check' });
      await expect(
        upgradeSql`insert into sentence_grammar (article_id, sentence_index, chunks, main_verbs, tree, translation_zh)
          values (${articleId}, 2, ${thirteenChunks}::jsonb, ${oneSpan}::jsonb, ${sampleTree}::jsonb, '过多断句。')`,
      ).rejects.toMatchObject({ constraint_name: 'sentence_grammar_chunks_check' });
      await expect(
        upgradeSql`insert into sentence_grammar (article_id, sentence_index, chunks, main_verbs, tree, translation_zh)
          values (${articleId}, 2, ${oneSpan}::jsonb, '[]'::jsonb, ${sampleTree}::jsonb, '空谓语。')`,
      ).rejects.toMatchObject({ constraint_name: 'sentence_grammar_main_verbs_check' });
      await expect(
        upgradeSql`insert into sentence_grammar (article_id, sentence_index, chunks, main_verbs, tree, translation_zh)
          values (${articleId}, 2, ${oneSpan}::jsonb, ${fiveVerbs}::jsonb, ${sampleTree}::jsonb, '过多谓语。')`,
      ).rejects.toMatchObject({ constraint_name: 'sentence_grammar_main_verbs_check' });
      await expect(
        upgradeSql`insert into sentence_grammar (article_id, sentence_index, chunks, main_verbs, tree, translation_zh)
          values (${articleId}, 2, ${oneSpan}::jsonb, ${oneSpan}::jsonb, '[]'::jsonb, '空语法树。')`,
      ).rejects.toMatchObject({ constraint_name: 'sentence_grammar_tree_check' });
      await expect(
        upgradeSql`insert into sentence_grammar (article_id, sentence_index, chunks, main_verbs, tree, translation_zh)
          values (${articleId}, 2, ${oneSpan}::jsonb, ${oneSpan}::jsonb, ${sampleTree}::jsonb, '')`,
      ).rejects.toMatchObject({ constraint_name: 'sentence_grammar_translation_zh_check' });
      await expect(
        upgradeSql`insert into sentence_grammar (article_id, sentence_index, chunks, main_verbs, tree, translation_zh)
          values (${articleId}, 2, ${oneSpan}::jsonb, ${oneSpan}::jsonb, ${sampleTree}::jsonb, ${'译'.repeat(301)})`,
      ).rejects.toMatchObject({ constraint_name: 'sentence_grammar_translation_zh_check' });

      // Deleting one sentence cascades only its grammar row; deleting the article cascades the rest.
      await upgradeSql`
        delete from article_sentences where article_id = ${articleId} and sentence_index = 0`;
      const remainingAfterSentenceDelete = await upgradeSql<{ sentence_index: number }[]>`
        select sentence_index from sentence_grammar where article_id = ${articleId}`;
      expect(remainingAfterSentenceDelete).toEqual([{ sentence_index: 1 }]);

      await upgradeSql`delete from articles where id = ${articleId}`;
      const [{ left }] = await upgradeSql<{ left: number }[]>`
        select count(*)::int as left from sentence_grammar where article_id = ${articleId}`;
      expect(left).toBe(0);
    } finally {
      rmSync(stagedDir, { recursive: true, force: true });
      await upgradeSql.end();
      await sql.unsafe(`drop database if exists ${upgradeDb}`);
    }
  });
});
