import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FINAL_ROUND } from '../../src/features/vocabulary/domain/review-progress.ts';
import { withTempDir } from './node-tools.ts';
import {
  importLocalVocabulary,
  VocabularyImportError,
  vocabularyImportStatements,
  type LocalVocabularyImportItemResult,
  type VocabularyDatabaseRow,
  type VocabularyImportDatabase,
  type VocabularyStatement,
} from './vocabulary-import.ts';

type RecordedQuery = VocabularyStatement & { inTransaction: boolean };

const MEMBER_ID = '11111111-1111-4111-8111-111111111111';

function deterministicRandom() {
  let n = 0;
  return {
    id: () => `22222222-2222-4222-8222-${String(++n).padStart(12, '0')}`,
    index: () => 0,
  };
}

function makeCard(overrides: Record<string, unknown> = {}) {
  return {
    lemma: 'take into account',
    pos: 'phrase',
    meaningZh: '考虑到；顾及',
    acceptedForms: ['take into account', 'took into account'],
    examples: [
      'Planners must take into account local traffic.',
      'She took into account every detail.',
    ],
    distractors: ['无视规定', '推迟决定', '提出异议'],
    ...overrides,
  };
}

function createFakeDatabase(
  handler: (statement: VocabularyStatement, inTransaction: boolean) => VocabularyDatabaseRow[],
) {
  const queries: RecordedQuery[] = [];
  let transactions = 0;

  const session = (inTransaction: boolean) => ({
    query: async (statement: VocabularyStatement) => {
      queries.push({ ...statement, inTransaction });
      return handler(statement, inTransaction);
    },
  });

  const database: VocabularyImportDatabase = {
    ...session(false),
    transaction: async (work) => {
      transactions += 1;
      return work(session(true));
    },
  };

  return { database, queries, transactionCount: () => transactions };
}

describe('vocabularyImportStatements', () => {
  it('keeps user data strictly in parameters and locks member rows with FOR UPDATE', () => {
    const email = "o'brien@example.com";
    const find = vocabularyImportStatements.findMemberByEmail(email);
    expect(find.params).toEqual([email]);
    expect(find.text).not.toContain(email);

    const lock = vocabularyImportStatements.lockMemberById(MEMBER_ID);
    expect(lock.text).toMatch(/WHERE id = \$1 FOR UPDATE$/);
    expect(lock.params).toEqual([MEMBER_ID]);
  });
});

describe('importLocalVocabulary', () => {
  it('fails immediately when the target member does not exist or is revoked', async () => {
    await withTempDir('vexto-vocab-member-', async (dir) => {
      const filePath = path.join(dir, 'cards.json');
      await writeFile(filePath, JSON.stringify([makeCard()]), 'utf8');

      const missingDb = createFakeDatabase(() => []);
      await expect(
        importLocalVocabulary({
          inputPath: filePath,
          email: 'missing@example.com',
          skipModes: [],
          database: missingDb.database,
        }),
      ).rejects.toThrow(/Target member was not found/);
      expect(missingDb.transactionCount()).toBe(0);

      const revokedDb = createFakeDatabase(() => [{ id: MEMBER_ID, status: 'revoked' }]);
      await expect(
        importLocalVocabulary({
          inputPath: filePath,
          email: 'revoked@example.com',
          skipModes: [],
          database: revokedDb.database,
        }),
      ).rejects.toThrow(/Target member is not active/);
      expect(revokedDb.transactionCount()).toBe(0);
    });
  });

  it('rejects skipping all three review modes', async () => {
    const fake = createFakeDatabase(() => [{ id: MEMBER_ID, status: 'active' }]);
    await expect(
      importLocalVocabulary({
        inputPath: 'unused.json',
        email: 'user@example.com',
        skipModes: ['speak', 'spell', 'translate'],
        database: fake.database,
      }),
    ).rejects.toThrow(VocabularyImportError);
    expect(fake.queries).toHaveLength(0);
  });

  it('inserts cards, examples, translation_sets and review_progress in per-card transactions', async () => {
    await withTempDir('vexto-vocab-full-', async (dir) => {
      const filePath = path.join(dir, 'cards.json');
      await writeFile(filePath, JSON.stringify([makeCard()]), 'utf8');

      let nextCardId = 1;
      const fake = createFakeDatabase((statement) => {
        if (statement.text.includes('FROM members')) {
          return [{ id: MEMBER_ID, status: 'active' }];
        }
        if (statement.text.startsWith('INSERT INTO vocabulary_cards')) {
          return [{ id: `33333333-3333-4333-8333-${String(nextCardId++).padStart(12, '0')}` }];
        }
        return [];
      });

      const events: LocalVocabularyImportItemResult[] = [];
      let verified = false;
      const summary = await importLocalVocabulary({
        inputPath: filePath,
        email: '  Active@Example.COM ',
        skipModes: [],
        database: fake.database,
        random: deterministicRandom(),
        onMemberVerified: () => {
          verified = true;
        },
        onProgress: (event) => events.push(event),
      });

      expect(verified).toBe(true);
      expect(summary).toMatchObject({
        dryRun: false,
        total: 1,
        imported: 1,
        skippedDuplicate: 0,
        skippedInvalid: 0,
        failed: 0,
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        label: 'item #1',
        status: 'imported',
        exampleCount: 2,
        skippedModes: [],
      });
      expect(fake.transactionCount()).toBe(1);
      expect(
        fake.queries.some((q) =>
          q.text.startsWith('SELECT lemma_key, pos, meaning_zh FROM vocabulary_cards'),
        ),
      ).toBe(false);

      const txQueries = fake.queries.filter((query) => query.inTransaction);
      expect(txQueries[0].text).toContain('FOR UPDATE');
      expect(txQueries[1].text).toContain('SELECT meaning_zh FROM vocabulary_cards');
      expect(txQueries[2].text).toContain('INSERT INTO vocabulary_cards');
      expect(txQueries[2].text).toContain('NULL');
      expect(txQueries[2].text).toContain("date_trunc('milliseconds', now())");

      const exampleInserts = txQueries.filter((q) =>
        q.text.startsWith('INSERT INTO vocabulary_examples'),
      );
      expect(exampleInserts).toHaveLength(1);
      expect(exampleInserts[0].text).toContain('$4::text::jsonb');
      expect(exampleInserts[0].text).toContain('$8::text::jsonb');
      expect(exampleInserts[0].params).toHaveLength(1 + 2 * 4);
      expect(exampleInserts[0].params[1]).toBe(0);
      expect(exampleInserts[0].params[5]).toBe(1);

      const translationInserts = txQueries.filter((q) =>
        q.text.startsWith('INSERT INTO translation_sets'),
      );
      expect(translationInserts).toHaveLength(1);

      const progressInserts = txQueries.filter((q) =>
        q.text.startsWith('INSERT INTO review_progress'),
      );
      expect(progressInserts).toHaveLength(1);
      expect(progressInserts[0].params.slice(2)).toEqual(['speak', 0, 'spell', 0, 'translate', 0]);
    });
  });

  it('omits translation_sets when translate is skipped and initializes skipped modes to FINAL_ROUND', async () => {
    await withTempDir('vexto-vocab-skip-', async (dir) => {
      const filePath = path.join(dir, 'cards.json');
      await writeFile(filePath, JSON.stringify(makeCard({ distractors: undefined })), 'utf8');

      const fake = createFakeDatabase((statement) => {
        if (statement.text.includes('FROM members')) {
          return [{ id: MEMBER_ID, status: 'active' }];
        }
        if (statement.text.startsWith('INSERT INTO vocabulary_cards')) {
          return [{ id: '44444444-4444-4444-8444-444444444444' }];
        }
        return [];
      });

      const summary = await importLocalVocabulary({
        inputPath: filePath,
        email: 'user@example.com',
        skipModes: ['translate', 'speak'],
        database: fake.database,
      });

      expect(summary.imported).toBe(1);
      expect(summary.items[0].skippedModes).toEqual(['speak', 'translate']);
      expect(fake.queries.some((q) => q.text.startsWith('INSERT INTO translation_sets'))).toBe(
        false,
      );

      const progressInserts = fake.queries.filter((q) =>
        q.text.startsWith('INSERT INTO review_progress'),
      );
      expect(progressInserts).toHaveLength(1);
      expect(progressInserts[0].params.slice(2)).toEqual([
        'speak',
        FINAL_ROUND,
        'spell',
        0,
        'translate',
        FINAL_ROUND,
      ]);
    });
  });

  it('deduplicates against existing DB cards, concurrent inserts and earlier batch entries while allowing polysemy', async () => {
    await withTempDir('vexto-vocab-dedup-', async (dir) => {
      const filePath = path.join(dir, 'cards.json');
      const batch = [
        // Duplicate of existing DB card (punctuation ignored by meaningKey).
        makeCard({
          lemma: 'resilient',
          pos: 'adjective',
          meaningZh: '坚韧的',
          acceptedForms: ['resilient'],
          examples: ['She is resilient.'],
          distractors: undefined,
        }),
        // New meaning of same lemma + pos (polysemy allowed).
        makeCard({
          lemma: 'resilient',
          pos: 'adjective',
          meaningZh: '有弹性的',
          acceptedForms: ['resilient'],
          examples: ['The resilient rubber bounced back.'],
          distractors: undefined,
        }),
        // Duplicate of item #2 within the same batch.
        makeCard({
          lemma: 'Resilient',
          pos: 'adjective',
          meaningZh: '有弹性的。',
          acceptedForms: ['resilient'],
          examples: ['A resilient surface absorbs shocks.'],
          distractors: undefined,
        }),
        // Concurrent duplicate discovered inside transaction.
        makeCard({
          lemma: 'swift',
          pos: 'adjective',
          meaningZh: '迅速的',
          acceptedForms: ['swift'],
          examples: ['A swift river ran past.'],
          distractors: undefined,
        }),
      ];
      await writeFile(filePath, JSON.stringify(batch), 'utf8');

      const committedCards = [
        { lemmaKey: 'resilient', pos: 'adjective', meaningZh: '坚韧的。' },
        { lemmaKey: 'swift', pos: 'adjective', meaningZh: '迅速的' },
      ];
      const fake = createFakeDatabase((statement, inTransaction) => {
        if (statement.text.includes('FROM members')) {
          return [{ id: MEMBER_ID, status: 'active' }];
        }
        if (inTransaction && statement.text.includes('SELECT meaning_zh FROM vocabulary_cards')) {
          return committedCards
            .filter(
              (row) => row.lemmaKey === statement.params[1] && row.pos === statement.params[2],
            )
            .map((row) => ({ meaning_zh: row.meaningZh }));
        }
        if (statement.text.startsWith('INSERT INTO vocabulary_cards')) {
          committedCards.push({
            lemmaKey: String(statement.params[2]),
            pos: String(statement.params[3]),
            meaningZh: String(statement.params[4]),
          });
          return [{ id: '55555555-5555-4555-8555-555555555555' }];
        }
        return [];
      });

      const summary = await importLocalVocabulary({
        inputPath: filePath,
        email: 'user@example.com',
        skipModes: ['translate'],
        database: fake.database,
      });

      expect(summary).toMatchObject({
        total: 4,
        imported: 1,
        skippedDuplicate: 3,
        skippedInvalid: 0,
        failed: 0,
      });
      expect(summary.items.map((item) => item.status)).toEqual([
        'skipped_duplicate',
        'imported',
        'skipped_duplicate',
        'skipped_duplicate',
      ]);
      expect(fake.transactionCount()).toBe(4);
      expect(
        fake.queries.some((q) =>
          q.text.startsWith('SELECT lemma_key, pos, meaning_zh FROM vocabulary_cards'),
        ),
      ).toBe(false);
    });
  });

  it('performs zero transactions or write queries during --dry-run while loading existing cards and tracking in-batch duplicates', async () => {
    await withTempDir('vexto-vocab-dry-', async (dir) => {
      const filePath = path.join(dir, 'cards.json');
      await writeFile(
        filePath,
        JSON.stringify([
          makeCard({
            lemma: 'resilient',
            pos: 'adjective',
            meaningZh: '坚韧的',
            acceptedForms: ['resilient'],
            examples: ['She is resilient.'],
            distractors: undefined,
          }),
          makeCard({ distractors: undefined }),
          makeCard({ meaningZh: '考虑到；顾及！', distractors: undefined }),
        ]),
        'utf8',
      );

      const fake = createFakeDatabase((statement) => {
        if (statement.text.includes('FROM members')) {
          return [{ id: MEMBER_ID, status: 'active' }];
        }
        if (statement.text.startsWith('SELECT lemma_key, pos, meaning_zh FROM vocabulary_cards')) {
          return [{ lemma_key: 'resilient', pos: 'adjective', meaning_zh: '坚韧的。' }];
        }
        return [];
      });

      const summary = await importLocalVocabulary({
        inputPath: filePath,
        email: 'user@example.com',
        skipModes: ['translate'],
        dryRun: true,
        database: fake.database,
      });

      expect(summary).toMatchObject({
        dryRun: true,
        total: 3,
        imported: 1,
        skippedDuplicate: 2,
        skippedInvalid: 0,
        failed: 0,
      });
      expect(fake.transactionCount()).toBe(0);
      expect(
        fake.queries.some((q) =>
          q.text.startsWith('SELECT lemma_key, pos, meaning_zh FROM vocabulary_cards'),
        ),
      ).toBe(true);
      expect(fake.queries.every((q) => q.text.startsWith('SELECT '))).toBe(true);
    });
  });

  it('isolates invalid items and non-fatal DB errors so subsequent cards still import', async () => {
    await withTempDir('vexto-vocab-fault-', async (dir) => {
      const filePath = path.join(dir, 'cards.json');
      await writeFile(
        filePath,
        JSON.stringify([
          makeCard({ pos: 'not-a-pos', distractors: undefined }),
          makeCard({
            lemma: 'broken',
            acceptedForms: ['broken'],
            examples: ['It was broken.'],
            meaningZh: '坏掉的',
            distractors: undefined,
          }),
          makeCard({
            lemma: 'steady',
            acceptedForms: ['steady'],
            examples: ['Keep a steady pace.'],
            meaningZh: '稳定的',
            distractors: undefined,
          }),
        ]),
        'utf8',
      );

      const fake = createFakeDatabase((statement) => {
        if (statement.text.includes('FROM members')) {
          return [{ id: MEMBER_ID, status: 'active' }];
        }
        if (statement.text.startsWith('INSERT INTO vocabulary_cards')) {
          if (statement.params[1] === 'broken') {
            throw Object.assign(new Error('secret raw SQL detail'), {
              name: 'PostgresError',
              code: '23514',
            });
          }
          return [{ id: '66666666-6666-4666-8666-666666666666' }];
        }
        return [];
      });

      const summary = await importLocalVocabulary({
        inputPath: filePath,
        email: 'user@example.com',
        skipModes: ['translate'],
        database: fake.database,
      });

      expect(summary).toMatchObject({
        total: 3,
        imported: 1,
        skippedDuplicate: 0,
        skippedInvalid: 1,
        failed: 1,
      });
      expect(summary.items.map((item) => [item.status, item.reason])).toEqual([
        ['skipped_invalid', 'invalid_pos'],
        ['failed', 'db_sqlstate_23514'],
        ['imported', undefined],
      ]);
    });
  });

  it('aborts the remaining batch if the member is revoked before a per-card transaction commits', async () => {
    await withTempDir('vexto-vocab-revoke-', async (dir) => {
      const filePath = path.join(dir, 'cards.json');
      await writeFile(
        filePath,
        JSON.stringify([
          makeCard({
            lemma: 'first',
            acceptedForms: ['first'],
            examples: ['First step works.'],
            meaningZh: '第一的',
            distractors: undefined,
          }),
          makeCard({
            lemma: 'second',
            acceptedForms: ['second'],
            examples: ['Second step waits.'],
            meaningZh: '第二的',
            distractors: undefined,
          }),
        ]),
        'utf8',
      );

      let lockCalls = 0;
      const fake = createFakeDatabase((statement, inTransaction) => {
        if (!inTransaction && statement.text.includes('FROM members')) {
          return [{ id: MEMBER_ID, status: 'active' }];
        }
        if (inTransaction && statement.text.includes('FOR UPDATE')) {
          lockCalls += 1;
          return [{ id: MEMBER_ID, status: 'revoked' }];
        }
        return [];
      });

      await expect(
        importLocalVocabulary({
          inputPath: filePath,
          email: 'user@example.com',
          skipModes: ['translate'],
          database: fake.database,
        }),
      ).rejects.toThrow(/Target member is no longer active/);
      expect(lockCalls).toBe(1);
    });
  });

  it('still checks member revocation in a transaction for cards that already exist in the database', async () => {
    await withTempDir('vexto-vocab-mid-revoke-', async (dir) => {
      const filePath = path.join(dir, 'cards.json');
      await writeFile(
        filePath,
        JSON.stringify([
          makeCard({
            lemma: 'first',
            pos: 'adjective',
            acceptedForms: ['first'],
            examples: ['First step works.'],
            meaningZh: '第一的',
            distractors: undefined,
          }),
          makeCard({
            lemma: 'existing',
            pos: 'adjective',
            acceptedForms: ['existing'],
            examples: ['Existing cards stay checked.'],
            meaningZh: '已存在的',
            distractors: undefined,
          }),
        ]),
        'utf8',
      );

      let lockCalls = 0;
      const fake = createFakeDatabase((statement, inTransaction) => {
        if (!inTransaction && statement.text.includes('FROM members')) {
          return [{ id: MEMBER_ID, status: 'active' }];
        }
        if (inTransaction && statement.text.includes('FOR UPDATE')) {
          lockCalls += 1;
          return [{ id: MEMBER_ID, status: lockCalls === 1 ? 'active' : 'revoked' }];
        }
        if (inTransaction && statement.text.includes('SELECT meaning_zh FROM vocabulary_cards')) {
          return statement.params[1] === 'existing' ? [{ meaning_zh: '已存在的' }] : [];
        }
        if (statement.text.startsWith('INSERT INTO vocabulary_cards')) {
          return [{ id: '77777777-7777-4777-8777-777777777777' }];
        }
        return [];
      });

      await expect(
        importLocalVocabulary({
          inputPath: filePath,
          email: 'user@example.com',
          skipModes: ['translate'],
          database: fake.database,
        }),
      ).rejects.toThrow(/Target member is no longer active/);
      expect(lockCalls).toBe(2);
      expect(
        fake.queries.some((q) =>
          q.text.startsWith('SELECT lemma_key, pos, meaning_zh FROM vocabulary_cards'),
        ),
      ).toBe(false);
    });
  });

  it('propagates errors thrown by onProgress instead of recording them as db_error failures', async () => {
    await withTempDir('vexto-vocab-progress-err-', async (dir) => {
      const filePath = path.join(dir, 'cards.json');
      await writeFile(
        filePath,
        JSON.stringify([
          makeCard({
            lemma: 'first',
            pos: 'adjective',
            acceptedForms: ['first'],
            examples: ['First step works.'],
            meaningZh: '第一的',
            distractors: undefined,
          }),
          makeCard({
            lemma: 'second',
            pos: 'adjective',
            acceptedForms: ['second'],
            examples: ['Second step waits.'],
            meaningZh: '第二的',
            distractors: undefined,
          }),
        ]),
        'utf8',
      );

      const fake = createFakeDatabase((statement) => {
        if (statement.text.includes('FROM members')) {
          return [{ id: MEMBER_ID, status: 'active' }];
        }
        if (statement.text.startsWith('INSERT INTO vocabulary_cards')) {
          return [{ id: '88888888-8888-4888-8888-888888888888' }];
        }
        return [];
      });

      const seenStatuses: string[] = [];
      await expect(
        importLocalVocabulary({
          inputPath: filePath,
          email: 'user@example.com',
          skipModes: ['translate'],
          database: fake.database,
          onProgress: (event) => {
            seenStatuses.push(`${event.status}:${event.reason ?? ''}`);
            if (event.status === 'imported') {
              throw new Error('progress callback failed');
            }
          },
        }),
      ).rejects.toThrow('progress callback failed');

      expect(seenStatuses).toEqual(['imported:']);
      expect(fake.transactionCount()).toBe(1);
    });
  });
});
