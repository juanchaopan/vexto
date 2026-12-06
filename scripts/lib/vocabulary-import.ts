// Local batch import of structured vocabulary cards into a member's vocabulary tables
// (.docs/design/rules.md, 本机导入词卡, and data.md, 生词本). Statements run through a small
// parameterized database interface so unit tests run without PostgreSQL while the CLI and
// integration tests connect it to postgres.js.
import type postgres from 'postgres';
import { z } from 'zod';
import {
  FINAL_ROUND,
  REVIEW_MODES,
  type ReviewMode,
} from '../../src/features/vocabulary/domain/review-progress.ts';
import type { TranslationRandom } from '../../src/features/vocabulary/domain/translation-set.ts';
import { extractPostgresSqlState } from './local-import-cli.ts';
import {
  cardDedupKey,
  prepareVocabularyCard,
  readLocalVocabularyEntries,
  VocabularyImportError,
  type PreparedVocabularyCard,
} from './vocabulary-import-input.ts';

export { cardDedupKey, VocabularyImportError };

export type VocabularyStatementParam = string | number | boolean | null | string[];

/** A parameterized SQL statement; values are never interpolated into the SQL text. */
export type VocabularyStatement = {
  text: string;
  params: readonly VocabularyStatementParam[];
};

export type VocabularyDatabaseRow = Readonly<Record<string, unknown>>;

export type VocabularyImportSession = {
  query(statement: VocabularyStatement): Promise<readonly VocabularyDatabaseRow[]>;
};

export type VocabularyImportDatabase = VocabularyImportSession & {
  /** Runs `work` in one transaction, committed when it resolves and rolled back when it rejects. */
  transaction<T>(work: (session: VocabularyImportSession) => Promise<T>): Promise<T>;
};

export type LocalVocabularyImportStatus =
  'imported' | 'skipped_duplicate' | 'skipped_invalid' | 'failed';

export type LocalVocabularyImportItemResult = {
  label: string;
  index: number;
  total: number;
  status: LocalVocabularyImportStatus;
  cardId?: string;
  exampleCount?: number;
  skippedModes?: ReviewMode[];
  /** Safe short skip or failure code; never contains card text, emails or secrets. */
  reason?: string;
};

export type LocalVocabularyImportSummary = {
  dryRun: boolean;
  total: number;
  imported: number;
  skippedDuplicate: number;
  skippedInvalid: number;
  failed: number;
  items: LocalVocabularyImportItemResult[];
};

export type LocalVocabularyImportOptions = {
  inputPath: string;
  email: string;
  skipModes: readonly ReviewMode[];
  dryRun?: boolean;
  database: VocabularyImportDatabase;
  random?: TranslationRandom;
  onMemberVerified?: () => void;
  onProgress?: (event: LocalVocabularyImportItemResult) => void;
};

export const vocabularyImportStatements = {
  findMemberByEmail: (email: string): VocabularyStatement => ({
    text: 'SELECT id, status FROM members WHERE email = $1',
    params: [email],
  }),
  lockMemberById: (memberId: string): VocabularyStatement => ({
    text: 'SELECT id, status FROM members WHERE id = $1 FOR UPDATE',
    params: [memberId],
  }),
  listMemberCards: (ownerId: string): VocabularyStatement => ({
    text: 'SELECT lemma_key, pos, meaning_zh FROM vocabulary_cards WHERE owner_id = $1',
    params: [ownerId],
  }),
  listSameWordMeanings: (ownerId: string, lemmaKey: string, pos: string): VocabularyStatement => ({
    text: 'SELECT meaning_zh FROM vocabulary_cards WHERE owner_id = $1 AND lemma_key = $2 AND pos = $3',
    params: [ownerId, lemmaKey, pos],
  }),
  insertCard: (ownerId: string, card: PreparedVocabularyCard): VocabularyStatement => ({
    text:
      'INSERT INTO vocabulary_cards ' +
      '(id, owner_id, source_lookup_entry_id, lemma, lemma_key, pos, meaning_zh, accepted_forms, created_at, updated_at) ' +
      "VALUES (gen_random_uuid(), $1, NULL, $2, $3, $4, $5, $6::text[], now(), date_trunc('milliseconds', now())) " +
      'RETURNING id',
    params: [ownerId, card.lemma, card.lemmaKey, card.pos, card.meaningZh, [...card.acceptedForms]],
  }),
  insertExamples: (
    cardId: string,
    examples: readonly PreparedVocabularyCard['examples'][number][],
  ): VocabularyStatement => {
    if (examples.length === 0) {
      throw new VocabularyImportError('A vocabulary card must have at least one example.');
    }
    const tuples: string[] = [];
    const params: VocabularyStatementParam[] = [cardId];
    for (let index = 0; index < examples.length; index += 1) {
      const example = examples[index];
      const offset = 2 + index * 4;
      tuples.push(
        `(gen_random_uuid(), $1, $${offset}, $${offset + 1}, $${offset + 2}::text::jsonb, $${offset + 3})`,
      );
      params.push(
        example.position,
        example.text,
        JSON.stringify(example.targetRanges),
        example.contentHash,
      );
    }
    return {
      text:
        'INSERT INTO vocabulary_examples (id, card_id, position, text, target_ranges, content_hash) ' +
        `VALUES ${tuples.join(', ')}`,
      params,
    };
  },
  insertTranslationSet: (
    cardId: string,
    set: NonNullable<PreparedVocabularyCard['translationSet']>,
  ): VocabularyStatement => ({
    text:
      'INSERT INTO translation_sets (card_id, options, correct_option_id) ' +
      'VALUES ($1, $2::text::jsonb, $3)',
    params: [cardId, JSON.stringify(set.options), set.correctOptionId],
  }),
  insertReviewProgress: (
    ownerId: string,
    cardId: string,
    skipModeSet: ReadonlySet<ReviewMode>,
  ): VocabularyStatement => {
    const tuples: string[] = [];
    const params: VocabularyStatementParam[] = [ownerId, cardId];
    for (let index = 0; index < REVIEW_MODES.length; index += 1) {
      const mode = REVIEW_MODES[index];
      const offset = 3 + index * 2;
      tuples.push(`($1, $2, $${offset}, $${offset + 1}, NULL)`);
      params.push(mode, skipModeSet.has(mode) ? FINAL_ROUND : 0);
    }
    return {
      text:
        'INSERT INTO review_progress (owner_id, card_id, mode, round, due_at) ' +
        `VALUES ${tuples.join(', ')}`,
      params,
    };
  },
};

const memberRowSchema = z.object({
  id: z.string(),
  status: z.enum(['active', 'revoked']),
});

const existingCardRowSchema = z.object({
  lemma_key: z.string(),
  pos: z.string(),
  meaning_zh: z.string(),
});

const meaningRowSchema = z.object({
  meaning_zh: z.string(),
});

const insertedCardRowSchema = z.object({
  id: z.string(),
});

function parseRows<T>(schema: z.ZodType<T>, rows: readonly VocabularyDatabaseRow[]): T[] {
  const result = z.array(schema).safeParse(rows);
  if (!result.success) {
    throw new VocabularyImportError(
      'The target database returned an unexpected row shape; check that migrations are up to date.',
    );
  }
  return result.data;
}

function sessionOf(connection: postgres.ISql): VocabularyImportSession {
  return {
    query: async ({ text, params }) => [
      ...(await connection.unsafe(text, [...params] as postgres.ParameterOrJSON<never>[])),
    ],
  };
}

/** Runs vocabulary import statements on a postgres.js connection pool. */
export function postgresVocabularyDatabase(sql: postgres.Sql): VocabularyImportDatabase {
  return {
    ...sessionOf(sql),
    transaction: <T>(work: (session: VocabularyImportSession) => Promise<T>) =>
      sql.begin((transaction) => work(sessionOf(transaction))) as Promise<T>,
  };
}

function classifyCardDbError(error: unknown): string {
  const sqlState = extractPostgresSqlState(error);
  return sqlState ? `db_sqlstate_${sqlState.toLowerCase()}` : 'db_error';
}

function canonicalSkipModes(modes: readonly ReviewMode[]): ReviewMode[] {
  const selected = new Set(modes);
  if (selected.size >= REVIEW_MODES.length) {
    throw new VocabularyImportError(
      'Cannot skip all review modes; at least one review mode must remain active.',
    );
  }
  return REVIEW_MODES.filter((mode) => selected.has(mode));
}

async function verifyActiveMember(
  database: VocabularyImportDatabase,
  email: string,
): Promise<string> {
  const rows = parseRows(
    memberRowSchema,
    await database.query(vocabularyImportStatements.findMemberByEmail(email)),
  );
  const member = rows[0];
  if (!member) {
    throw new VocabularyImportError('Target member was not found in the database.');
  }
  if (member.status !== 'active') {
    throw new VocabularyImportError('Target member is not active.');
  }
  return member.id;
}

async function loadExistingCardKeys(
  database: VocabularyImportDatabase,
  ownerId: string,
): Promise<Set<string>> {
  const rows = parseRows(
    existingCardRowSchema,
    await database.query(vocabularyImportStatements.listMemberCards(ownerId)),
  );
  return new Set(rows.map((row) => cardDedupKey(row.lemma_key, row.pos, row.meaning_zh)));
}

type CardInsertResult = { outcome: 'duplicate' } | { outcome: 'imported'; cardId: string };

async function insertCardInTransaction(
  database: VocabularyImportDatabase,
  ownerId: string,
  card: PreparedVocabularyCard,
  skipModeSet: ReadonlySet<ReviewMode>,
): Promise<CardInsertResult> {
  return database.transaction(async (session) => {
    const lockedRows = parseRows(
      memberRowSchema,
      await session.query(vocabularyImportStatements.lockMemberById(ownerId)),
    );
    const locked = lockedRows[0];
    if (!locked || locked.status !== 'active') {
      throw new VocabularyImportError('Target member is no longer active.');
    }

    const sameWordRows = parseRows(
      meaningRowSchema,
      await session.query(
        vocabularyImportStatements.listSameWordMeanings(ownerId, card.lemmaKey, card.pos),
      ),
    );
    if (
      sameWordRows.some(
        (row) => cardDedupKey(card.lemmaKey, card.pos, row.meaning_zh) === card.dedupKey,
      )
    ) {
      return { outcome: 'duplicate' };
    }

    const insertedRows = parseRows(
      insertedCardRowSchema,
      await session.query(vocabularyImportStatements.insertCard(ownerId, card)),
    );
    const inserted = insertedRows[0];
    if (!inserted) {
      throw new VocabularyImportError('Inserting a vocabulary card returned no card ID.');
    }

    await session.query(vocabularyImportStatements.insertExamples(inserted.id, card.examples));
    if (card.translationSet !== null) {
      await session.query(
        vocabularyImportStatements.insertTranslationSet(inserted.id, card.translationSet),
      );
    }
    await session.query(
      vocabularyImportStatements.insertReviewProgress(ownerId, inserted.id, skipModeSet),
    );
    return { outcome: 'imported', cardId: inserted.id };
  });
}

/**
 * Imports local JSON vocabulary cards into one active member's vocabulary.
 * Verifies the member is active before processing any cards, deduplicates against both existing
 * database cards and earlier entries in the same batch, and isolates each write in a short
 * per-card transaction that re-locks the member row.
 */
export async function importLocalVocabulary(
  options: LocalVocabularyImportOptions,
): Promise<LocalVocabularyImportSummary> {
  const dryRun = options.dryRun ?? false;
  const email = options.email.trim().toLowerCase();
  const skipModes = canonicalSkipModes(options.skipModes);
  const skipModeSet = new Set<ReviewMode>(skipModes);

  const ownerId = await verifyActiveMember(options.database, email);
  options.onMemberVerified?.();

  const entries = await readLocalVocabularyEntries(options.inputPath);
  const dryRunKeys =
    dryRun && entries.length > 0 ? await loadExistingCardKeys(options.database, ownerId) : null;

  const total = entries.length;
  const items: LocalVocabularyImportItemResult[] = [];
  const counts: Record<LocalVocabularyImportStatus, number> = {
    imported: 0,
    skipped_duplicate: 0,
    skipped_invalid: 0,
    failed: 0,
  };

  const record = (item: LocalVocabularyImportItemResult) => {
    counts[item.status] += 1;
    items.push(item);
    options.onProgress?.(item);
  };

  for (let idx = 0; idx < total; idx += 1) {
    const entry = entries[idx];
    const index = idx + 1;

    const prepared = prepareVocabularyCard(entry.raw, { skipModes, random: options.random });
    if (!prepared.ok) {
      record({
        label: entry.label,
        index,
        total,
        status: 'skipped_invalid',
        reason: prepared.reason,
      });
      continue;
    }

    const { card } = prepared;
    if (dryRunKeys !== null) {
      if (dryRunKeys.has(card.dedupKey)) {
        record({
          label: entry.label,
          index,
          total,
          status: 'skipped_duplicate',
          reason: 'duplicate_card',
        });
      } else {
        dryRunKeys.add(card.dedupKey);
        record({
          label: entry.label,
          index,
          total,
          status: 'imported',
          exampleCount: card.examples.length,
          skippedModes: [...skipModes],
        });
      }
      continue;
    }

    let result: CardInsertResult;
    try {
      result = await insertCardInTransaction(options.database, ownerId, card, skipModeSet);
    } catch (error) {
      if (error instanceof VocabularyImportError) {
        throw error;
      }
      record({
        label: entry.label,
        index,
        total,
        status: 'failed',
        reason: classifyCardDbError(error),
      });
      continue;
    }

    if (result.outcome === 'duplicate') {
      record({
        label: entry.label,
        index,
        total,
        status: 'skipped_duplicate',
        reason: 'duplicate_card',
      });
    } else {
      record({
        label: entry.label,
        index,
        total,
        status: 'imported',
        cardId: result.cardId,
        exampleCount: card.examples.length,
        skippedModes: [...skipModes],
      });
    }
  }

  return {
    dryRun,
    total,
    imported: counts.imported,
    skippedDuplicate: counts.skipped_duplicate,
    skippedInvalid: counts.skipped_invalid,
    failed: counts.failed,
    items,
  };
}
