// Integration tests for local vocabulary card import against real PostgreSQL and S3Mock
// (.docs/design/rules.md, 本机导入词卡 & 列表; .docs/design/interfaces.md, task import-vocabulary):
// dry-run pre-checks, single-file and directory imports with and without skipped modes,
// idempotency, polysemy, per-entry batch isolation, member validation, and full Web API
// interoperability with translate-skipped imported cards.
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { POST as requestPlayback } from '../src/app/api/media/playback/route.ts';
import {
  choice,
  readCounts,
  readNext,
  readSpeak,
  readSubmit,
  speakMultipart,
  spelling,
  submitRequest,
} from '../src/app/api/review/testing.ts';
import { POST as refreshCardExample } from '../src/app/api/vocabulary/[id]/examples/[exampleId]/refresh/route.ts';
import { POST as replaceCardRoute } from '../src/app/api/vocabulary/[id]/replace/route.ts';
import {
  DELETE as deleteCardRoute,
  GET as getCardRoute,
} from '../src/app/api/vocabulary/[id]/route.ts';
import { GET as listVocabularyRoute } from '../src/app/api/vocabulary/route.ts';
import { createMember, signInAsMember, uniqueEmail } from '../src/features/account/testing.ts';
import { openAiDouble, stubOpenAiEnv } from '../src/features/lookup/testing.ts';
import { speechServiceDouble, TEST_SPEECH_SERVICE_URL } from '../src/features/playback/testing.ts';
import { minutesFromNow } from '../src/features/review/testing.ts';
import { usageRecords } from '../src/features/usage/index.ts';
import {
  cardRows,
  insertLookup,
  setProgress,
  vocabularyAnswers,
} from '../src/features/vocabulary/testing.ts';
import { expectApiError, jsonRequest, readSuccess } from '../src/lib/api/testing.ts';
import { closeDatabase, getDatabase } from '../src/lib/db/client.ts';
import { operationReceipts } from '../src/lib/db/schema.ts';
import { sha256Hex } from '../src/lib/digest.ts';
import {
  importLocalVocabulary,
  postgresVocabularyDatabase,
  VocabularyImportError,
} from './lib/vocabulary-import.ts';

vi.mock(
  '@clerk/nextjs/server',
  async () => (await import('../src/features/account/testing.ts')).clerkServerStandIn,
);
vi.mock('next/server', async () =>
  (await import('../src/features/account/testing.ts')).nextServerStandIn(),
);

const sql = postgres(process.env.DATABASE_URL ?? '', { max: 2, onnotice: () => {} });
const importDb = postgresVocabularyDatabase(sql);
const db = getDatabase();
const openai = openAiDouble({ defaults: vocabularyAnswers });
const speech = speechServiceDouble();

let workDir: string;

beforeAll(async () => {
  stubOpenAiEnv();
  vi.stubEnv('TTS_SERVICE_URL', TEST_SPEECH_SERVICE_URL);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  openai.server.listen();
  openai.server.use(...speech.handlers);
  workDir = await mkdtemp(path.join(tmpdir(), 'vexto-vocab-import-int-'));
});

afterEach(() => {
  openai.reset();
  speech.reset();
});

afterAll(async () => {
  openai.server.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  try {
    await sql.end({ timeout: 5 });
    await closeDatabase();
  } finally {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true });
    }
  }
});

type VocabListBody = {
  data: {
    id: string;
    lemma: string;
    pos: string;
    meaningZh: string;
    progress: Record<string, { round: number; dueAt: string | null }>;
  }[];
  meta: { nextCursor: string | null; totalCount: number };
};

type CardDetailBody = {
  data: {
    id: string;
    lemma: string;
    pos: string;
    meaningZh: string;
    updatedAt: string;
    progress: Record<string, { round: number; dueAt: string | null }>;
    examples: { id: string; position: number; text: string; targetRanges: [number, number][] }[];
  };
};

async function writeJsonFile(fileName: string, payload: unknown): Promise<string> {
  const dir = await mkdtemp(path.join(workDir, 'case-'));
  const filePath = path.join(dir, fileName);
  await writeFile(filePath, JSON.stringify(payload), 'utf8');
  return filePath;
}

async function memberCounts(ownerId: string) {
  const [counts] = await sql`
    SELECT
      (SELECT count(*)::int FROM vocabulary_cards WHERE owner_id = ${ownerId}) AS cards,
      (SELECT count(*)::int FROM vocabulary_examples ve
        JOIN vocabulary_cards vc ON vc.id = ve.card_id
        WHERE vc.owner_id = ${ownerId}) AS examples,
      (SELECT count(*)::int FROM translation_sets ts
        JOIN vocabulary_cards vc ON vc.id = ts.card_id
        WHERE vc.owner_id = ${ownerId}) AS translation_sets,
      (SELECT count(*)::int FROM review_progress WHERE owner_id = ${ownerId}) AS progress,
      (SELECT count(*)::int FROM usage_records WHERE owner_id = ${ownerId}) AS usage,
      (SELECT count(*)::int FROM operation_receipts WHERE owner_id = ${ownerId}) AS receipts`;
  return counts;
}

async function listByState(state: string): Promise<VocabListBody> {
  const response = await listVocabularyRoute(
    new Request(`http://localhost:3000/api/vocabulary?state=${state}`),
  );
  return (await readSuccess(response)) as VocabListBody;
}

describe('--dry-run pre-check', () => {
  it('validates input, detects in-batch and DB duplicates, and writes zero database rows', async () => {
    const member = await createMember();
    const batchPath = await writeJsonFile('dry-run.json', [
      {
        lemma: 'mitigate',
        pos: 'verb',
        meaningZh: '减轻；缓和',
        acceptedForms: ['mitigate', 'mitigated'],
        examples: ['New coastal walls mitigated flood damage across the bay.'],
      },
      {
        lemma: 'mitigate',
        pos: 'verb',
        meaningZh: '减轻，缓和',
        acceptedForms: ['mitigate'],
        examples: ['Teams work to mitigate operational risks early.'],
      },
      {
        lemma: 'pragmatic',
        pos: 'adjective',
        meaningZh: '务实的',
        acceptedForms: ['pragmatic'],
        examples: ['A pragmatic plan works.'],
      },
      {
        lemma: 'elusive',
        pos: 'adjective',
        meaningZh: '难以捉摸的',
        acceptedForms: ['elusive'],
        examples: ['The answer stayed hidden from every researcher.'],
      },
    ]);

    const drySummary = await importLocalVocabulary({
      inputPath: batchPath,
      email: member.email,
      skipModes: ['translate'],
      dryRun: true,
      database: importDb,
    });

    expect(drySummary).toMatchObject({
      dryRun: true,
      total: 4,
      imported: 2,
      skippedDuplicate: 1,
      skippedInvalid: 1,
      failed: 0,
    });
    expect(drySummary.items.map((item) => [item.status, item.reason])).toEqual([
      ['imported', undefined],
      ['skipped_duplicate', 'duplicate_card'],
      ['imported', undefined],
      ['skipped_invalid', 'missing_target_range'],
    ]);
    expect(await memberCounts(member.id)).toEqual({
      cards: 0,
      examples: 0,
      translation_sets: 0,
      progress: 0,
      usage: 0,
      receipts: 0,
    });

    // Seed one real card, then confirm --dry-run detects DB duplicates without modifying any rows.
    const seedPath = await writeJsonFile('seed.json', {
      lemma: 'mitigate',
      pos: 'verb',
      meaningZh: '减轻；缓和',
      acceptedForms: ['mitigate'],
      examples: ['Early action can mitigate severe losses.'],
    });
    const seedSummary = await importLocalVocabulary({
      inputPath: seedPath,
      email: member.email,
      skipModes: ['translate'],
      database: importDb,
    });
    expect(seedSummary.imported).toBe(1);

    const secondDry = await importLocalVocabulary({
      inputPath: batchPath,
      email: member.email,
      skipModes: ['translate'],
      dryRun: true,
      database: importDb,
    });
    expect(secondDry).toMatchObject({
      dryRun: true,
      total: 4,
      imported: 1,
      skippedDuplicate: 2,
      skippedInvalid: 1,
      failed: 0,
    });
    expect(await memberCounts(member.id)).toEqual({
      cards: 1,
      examples: 1,
      translation_sets: 0,
      progress: 3,
      usage: 0,
      receipts: 0,
    });
  });
});

describe('formal import with --skip-modes translate', () => {
  it('imports a single-object JSON file with normalized fields, short and long exam examples, and no translation_sets', async () => {
    const member = await createMember();
    const shortExample = 'She runs fast.';
    const longExample =
      'Although the marathon course climbed steep coastal hills in gusty winds, the veteran athlete kept running steadily past every mile marker until she crossed the finish line well ahead of the predicted schedule.';
    expect(shortExample.split(' ').length).toBeLessThan(8);
    expect(longExample.split(' ').length).toBeGreaterThan(20);
    expect(longExample.length).toBeLessThanOrEqual(300);

    const filePath = await writeJsonFile('single.json', {
      lemma: '  Run  ',
      pos: 'verb',
      meaningZh: '奔跑；跑步',
      acceptedForms: ['ran', 'RUN', 'runs', 'running'],
      examples: [shortExample, longExample],
      distractors: ['站立', '坐下', '睡眠'],
    });

    const summary = await importLocalVocabulary({
      inputPath: filePath,
      email: member.email.toUpperCase(),
      skipModes: ['translate'],
      database: importDb,
    });

    expect(summary).toMatchObject({
      dryRun: false,
      total: 1,
      imported: 1,
      skippedDuplicate: 0,
      skippedInvalid: 0,
      failed: 0,
    });
    const cardId = summary.items[0].cardId!;
    expect(cardId).toEqual(expect.any(String));

    const rows = await cardRows(cardId);
    expect(rows.card).toMatchObject({
      id: cardId,
      ownerId: member.id,
      sourceLookupEntryId: null,
      lemma: 'Run',
      lemmaKey: 'run',
      pos: 'verb',
      meaningZh: '奔跑；跑步',
      acceptedForms: ['Run', 'ran', 'runs', 'running'],
    });
    expect(rows.examples).toHaveLength(2);
    expect(rows.examples[0]).toMatchObject({
      position: 0,
      text: shortExample,
      contentHash: sha256Hex(shortExample),
    });
    expect(
      rows.examples[0].targetRanges.map(([start, end]) => shortExample.slice(start, end)),
    ).toEqual(['runs']);
    expect(rows.examples[1]).toMatchObject({
      position: 1,
      text: longExample,
      contentHash: sha256Hex(longExample),
    });
    expect(
      rows.examples[1].targetRanges.map(([start, end]) => longExample.slice(start, end)),
    ).toEqual(['running']);
    expect(rows.options).toBeUndefined();
    expect(rows.progress.map((row) => [row.mode, row.round, row.dueAt])).toEqual([
      ['speak', 0, null],
      ['spell', 0, null],
      ['translate', 7, null],
    ]);

    expect(await db.select().from(usageRecords).where(eq(usageRecords.ownerId, member.id))).toEqual(
      [],
    );
    expect(
      await db.select().from(operationReceipts).where(eq(operationReceipts.ownerId, member.id)),
    ).toEqual([]);
  });

  it('imports an array JSON file and a directory of .json files in lexicographical order, ignoring hidden and non-JSON files', async () => {
    const member = await createMember();
    const arrayPath = await writeJsonFile('array.json', [
      {
        lemma: 'bolster',
        pos: 'verb',
        meaningZh: '加强；支撑',
        acceptedForms: ['bolster', 'bolstered'],
        examples: ['Strong exports bolstered quarterly growth.'],
      },
      {
        lemma: 'candid',
        pos: 'adjective',
        meaningZh: '坦率的',
        acceptedForms: ['candid'],
        examples: ['Her candid feedback saved weeks of rework.'],
      },
    ]);

    const arraySummary = await importLocalVocabulary({
      inputPath: arrayPath,
      email: member.email,
      skipModes: ['translate'],
      database: importDb,
    });
    expect(arraySummary).toMatchObject({
      total: 2,
      imported: 2,
      skippedDuplicate: 0,
      skippedInvalid: 0,
      failed: 0,
    });

    const batchDir = await mkdtemp(path.join(workDir, 'dir-'));
    await mkdir(path.join(batchDir, 'nested'));
    await writeFile(
      path.join(batchDir, '.hidden.json'),
      JSON.stringify({
        lemma: 'hidden',
        pos: 'adjective',
        meaningZh: '隐藏的',
        acceptedForms: ['hidden'],
        examples: ['A hidden door opened slowly.'],
      }),
      'utf8',
    );
    await writeFile(path.join(batchDir, 'notes.txt'), 'ignored file', 'utf8');
    await writeFile(
      path.join(batchDir, '02-second.json'),
      JSON.stringify({
        lemma: 'lucid',
        pos: 'adjective',
        meaningZh: '清晰的；易懂的',
        acceptedForms: ['lucid'],
        examples: ['His lucid summary clarified every point.'],
      }),
      'utf8',
    );
    await writeFile(
      path.join(batchDir, '01-first.json'),
      JSON.stringify([
        {
          lemma: 'astute',
          pos: 'adjective',
          meaningZh: '敏锐的；精明的',
          acceptedForms: ['astute'],
          examples: ['An astute observer noticed the tiny crack.'],
        },
      ]),
      'utf8',
    );

    const dirSummary = await importLocalVocabulary({
      inputPath: batchDir,
      email: member.email,
      skipModes: ['translate'],
      database: importDb,
    });
    expect(dirSummary).toMatchObject({
      total: 2,
      imported: 2,
      skippedDuplicate: 0,
      skippedInvalid: 0,
      failed: 0,
    });
    expect(dirSummary.items.map((item) => item.label)).toEqual([
      '01-first.json#1',
      '02-second.json#1',
    ]);
    expect(await memberCounts(member.id)).toEqual({
      cards: 4,
      examples: 4,
      translation_sets: 0,
      progress: 12,
      usage: 0,
      receipts: 0,
    });
  });
});

describe('idempotent re-run, polysemy and batch isolation', () => {
  it('skips previously imported cards on re-run, allows polysemy, deduplicates within batch, and isolates invalid entries', async () => {
    const member = await createMember();
    const firstBatchPath = await writeJsonFile('first-batch.json', [
      {
        lemma: 'charge',
        pos: 'noun',
        meaningZh: '费用；收费',
        acceptedForms: ['charge', 'charges'],
        examples: ['The hotel added a small delivery charge to the bill.'],
      },
      {
        lemma: 'charge',
        pos: 'noun',
        meaningZh: '费用，收费',
        acceptedForms: ['charge'],
        examples: ['There is no extra charge for luggage.'],
      },
      {
        lemma: 'foster',
        pos: 'verb',
        meaningZh: '培养；促进',
        acceptedForms: ['foster', 'fostering'],
        examples: ['Small seminars foster lively discussion among students.'],
      },
    ]);

    const firstRun = await importLocalVocabulary({
      inputPath: firstBatchPath,
      email: member.email,
      skipModes: ['translate'],
      database: importDb,
    });
    expect(firstRun).toMatchObject({
      total: 3,
      imported: 2,
      skippedDuplicate: 1,
      skippedInvalid: 0,
      failed: 0,
    });

    // Re-running the same file skips 100% of cards with zero duplicate DB rows.
    const rerun = await importLocalVocabulary({
      inputPath: firstBatchPath,
      email: member.email,
      skipModes: ['translate'],
      database: importDb,
    });
    expect(rerun).toMatchObject({
      total: 3,
      imported: 0,
      skippedDuplicate: 3,
      skippedInvalid: 0,
      failed: 0,
    });

    // Importing the same (lemma_key, pos) with a different Chinese meaning succeeds as a second card,
    // while invalid entries in the same batch are isolated without rolling back valid cards.
    const mixedBatchPath = await writeJsonFile('mixed-batch.json', [
      {
        lemma: 'charge',
        pos: 'noun',
        meaningZh: '指控；控告',
        acceptedForms: ['charge', 'charges'],
        examples: ['Prosecutors dropped the formal charge after reviewing the footage.'],
      },
      {
        lemma: 'missingrange',
        pos: 'noun',
        meaningZh: '缺少命中',
        acceptedForms: ['missingrange'],
        examples: ['This sentence does not include the word at all.'],
      },
      {
        lemma: 'longmeaning',
        pos: 'noun',
        meaningZh: '这是一个远远超过三十个汉字上限的中文释义用来验证本机导入长度限制校验',
        acceptedForms: ['longmeaning'],
        examples: ['The longmeaning entry should fail validation.'],
      },
      {
        lemma: 'longform',
        pos: 'noun',
        meaningZh: '超长词形',
        acceptedForms: ['longform', 'a'.repeat(81)],
        examples: ['The longform entry carries an oversized form.'],
      },
      {
        lemma: 'longexample',
        pos: 'noun',
        meaningZh: '超长例句',
        acceptedForms: ['longexample'],
        examples: [`This longexample sentence ${'exceeds '.repeat(40)}the three-hundred limit.`],
      },
      {
        lemma: 'tangible',
        pos: 'adjective',
        meaningZh: '有形的；切实的',
        acceptedForms: ['tangible'],
        examples: ['Volunteers saw tangible improvements within weeks.'],
      },
    ]);

    const mixedRun = await importLocalVocabulary({
      inputPath: mixedBatchPath,
      email: member.email,
      skipModes: ['translate'],
      database: importDb,
    });
    expect(mixedRun).toMatchObject({
      total: 6,
      imported: 2,
      skippedDuplicate: 0,
      skippedInvalid: 4,
      failed: 0,
    });
    expect(mixedRun.items.map((item) => [item.status, item.reason])).toEqual([
      ['imported', undefined],
      ['skipped_invalid', 'missing_target_range'],
      ['skipped_invalid', 'invalid_meaning'],
      ['skipped_invalid', 'invalid_forms'],
      ['skipped_invalid', 'invalid_examples'],
      ['imported', undefined],
    ]);

    const chargeRows = await sql`
      SELECT meaning_zh FROM vocabulary_cards
      WHERE owner_id = ${member.id} AND lemma_key = 'charge' AND pos = 'noun'
      ORDER BY meaning_zh`;
    expect(chargeRows.map((row) => row.meaning_zh)).toEqual(['指控；控告', '费用；收费']);
    expect(await memberCounts(member.id)).toEqual({
      cards: 4,
      examples: 4,
      translation_sets: 0,
      progress: 12,
      usage: 0,
      receipts: 0,
    });
  });

  it('rejects NUL bytes and lone UTF-16 surrogates consistently as skippedInvalid in both --dry-run and formal import', async () => {
    const member = await createMember();
    const batchPath = await writeJsonFile('invalid-db-text.json', [
      {
        lemma: 'nullmeaning',
        pos: 'noun',
        meaningZh: '包含\u0000空字节',
        acceptedForms: ['nullmeaning'],
        examples: ['A nullmeaning card must be skipped.'],
        distractors: ['选项一', '选项二', '选项三'],
      },
      {
        lemma: 'surrogateexample',
        pos: 'noun',
        meaningZh: '孤立代理例句',
        acceptedForms: ['surrogateexample'],
        examples: ['This surrogateexample contains \uD800 inside.'],
        distractors: ['选项一', '选项二', '选项三'],
      },
      {
        lemma: 'nulldistractor',
        pos: 'noun',
        meaningZh: '正常中文释义',
        acceptedForms: ['nulldistractor'],
        examples: ['The nulldistractor card has a bad distractor.'],
        distractors: ['干扰\u0000项', '选项二', '选项三'],
      },
      {
        lemma: 'surrogatemeaning',
        pos: 'noun',
        meaningZh: '孤立\uD800代理',
        acceptedForms: ['surrogatemeaning'],
        examples: ['The surrogatemeaning card must be skipped.'],
        distractors: ['选项一', '选项二', '选项三'],
      },
      {
        lemma: 'coherent',
        pos: 'adjective',
        meaningZh: '连贯的；条理清晰的',
        acceptedForms: ['coherent'],
        examples: ['Her coherent argument convinced the panel.'],
        distractors: ['混乱的', '模糊的', '冗长的'],
      },
    ]);

    const expectedItems = [
      ['skipped_invalid', 'invalid_meaning'],
      ['skipped_invalid', 'invalid_examples'],
      ['skipped_invalid', 'invalid_distractors'],
      ['skipped_invalid', 'invalid_meaning'],
      ['imported', undefined],
    ];

    const drySummary = await importLocalVocabulary({
      inputPath: batchPath,
      email: member.email,
      skipModes: [],
      dryRun: true,
      database: importDb,
    });
    expect(drySummary).toMatchObject({
      dryRun: true,
      total: 5,
      imported: 1,
      skippedDuplicate: 0,
      skippedInvalid: 4,
      failed: 0,
    });
    expect(drySummary.items.map((item) => [item.status, item.reason])).toEqual(expectedItems);
    expect(await memberCounts(member.id)).toEqual({
      cards: 0,
      examples: 0,
      translation_sets: 0,
      progress: 0,
      usage: 0,
      receipts: 0,
    });

    const formalSummary = await importLocalVocabulary({
      inputPath: batchPath,
      email: member.email,
      skipModes: [],
      database: importDb,
    });
    expect(formalSummary).toMatchObject({
      dryRun: false,
      total: 5,
      imported: 1,
      skippedDuplicate: 0,
      skippedInvalid: 4,
      failed: 0,
    });
    expect(formalSummary.items.map((item) => [item.status, item.reason])).toEqual(expectedItems);
    expect(await memberCounts(member.id)).toEqual({
      cards: 1,
      examples: 1,
      translation_sets: 1,
      progress: 3,
      usage: 0,
      receipts: 0,
    });
  });
});

describe('formal import without skipping translate', () => {
  it('writes translation_sets and round=0 translate progress when distractors are valid, and rejects missing distractors', async () => {
    const member = await signInAsMember();
    const batchPath = await writeJsonFile('with-translate.json', [
      {
        lemma: 'take into account',
        pos: 'phrase',
        meaningZh: '考虑到；顾及',
        acceptedForms: ['take into account', 'took into account'],
        examples: ['Planners must take into account local traffic patterns.'],
        distractors: ['完全忽视', '推迟决定', '提出异议'],
      },
      {
        lemma: 'overlook',
        pos: 'verb',
        meaningZh: '忽略；俯瞰',
        acceptedForms: ['overlook'],
        examples: ['Do not overlook small warning signs.'],
      },
    ]);

    const summary = await importLocalVocabulary({
      inputPath: batchPath,
      email: member.email,
      skipModes: [],
      database: importDb,
    });

    expect(summary).toMatchObject({
      total: 2,
      imported: 1,
      skippedDuplicate: 0,
      skippedInvalid: 1,
      failed: 0,
    });
    expect(summary.items[1]).toMatchObject({
      status: 'skipped_invalid',
      reason: 'invalid_distractors',
    });

    const cardId = summary.items[0].cardId!;
    const rows = await cardRows(cardId);
    expect(rows.options).toBeDefined();
    expect(rows.options.options).toHaveLength(4);
    expect(rows.options.options.every((opt) => opt.pos === 'phrase')).toBe(true);
    const correct = rows.options.options.filter((opt) => opt.id === rows.options.correctOptionId);
    expect(correct).toHaveLength(1);
    expect(correct[0].meaningZh).toBe('考虑到；顾及');
    expect(rows.options.options.map((opt) => opt.meaningZh).sort()).toEqual(
      ['考虑到；顾及', '完全忽视', '推迟决定', '提出异议'].sort(),
    );
    expect(rows.progress.map((row) => [row.mode, row.round, row.dueAt])).toEqual([
      ['speak', 0, null],
      ['spell', 0, null],
      ['translate', 0, null],
    ]);

    const nextTranslate = await readNext('translate');
    expect(nextTranslate.question).toMatchObject({
      cardId,
      mode: 'translate',
      lemma: 'take into account',
    });
  });
});

describe('member validation', () => {
  it('throws VocabularyImportError without echoing email for nonexistent or revoked members and writes zero rows', async () => {
    const filePath = await writeJsonFile('member-check.json', {
      lemma: 'verify',
      pos: 'verb',
      meaningZh: '核实；验证',
      acceptedForms: ['verify'],
      examples: ['Please verify every figure before publishing.'],
    });

    const missingEmail = uniqueEmail('ghost');
    let missingError: unknown;
    try {
      await importLocalVocabulary({
        inputPath: filePath,
        email: missingEmail,
        skipModes: ['translate'],
        database: importDb,
      });
    } catch (error) {
      missingError = error;
    }
    expect(missingError).toBeInstanceOf(VocabularyImportError);
    expect((missingError as Error).message).not.toContain(missingEmail);

    const revoked = await createMember({ status: 'revoked' });
    let revokedError: unknown;
    try {
      await importLocalVocabulary({
        inputPath: filePath,
        email: revoked.email,
        skipModes: ['translate'],
        database: importDb,
      });
    } catch (error) {
      revokedError = error;
    }
    expect(revokedError).toBeInstanceOf(VocabularyImportError);
    expect((revokedError as Error).message).not.toContain(revoked.email);
    expect(await memberCounts(revoked.id)).toEqual({
      cards: 0,
      examples: 0,
      translation_sets: 0,
      progress: 0,
      usage: 0,
      receipts: 0,
    });
  });
});

describe('Web API interoperability for translate-skipped imported cards', () => {
  it('works across list, detail, review counts/next/submit/speak, media playback, refresh, replace and delete', async () => {
    const member = await signInAsMember();
    const lemma = 'take into account';
    const filePath = await writeJsonFile('web-interop.json', {
      lemma,
      pos: 'phrase',
      meaningZh: '考虑到；顾及',
      acceptedForms: [lemma, 'took into account', 'taking into account'],
      examples: [
        'Planners must take into account local traffic before widening the road.',
        'The committee took into account every resident comment last spring.',
      ],
    });

    const summary = await importLocalVocabulary({
      inputPath: filePath,
      email: member.email,
      skipModes: ['translate'],
      database: importDb,
    });
    expect(summary.imported).toBe(1);
    const cardId = summary.items[0].cardId!;

    // 1. List tabs: appears under New only.
    expect((await listByState('new')).data.map((card) => card.id)).toEqual([cardId]);
    expect((await listByState('ongoing')).data).toEqual([]);
    expect((await listByState('archived')).data).toEqual([]);

    // 2. Detail endpoint: returns examples and progress (speak 0/null, spell 0/null, translate 7/null).
    const detail = (await readSuccess(
      await getCardRoute(new Request(`http://localhost:3000/api/vocabulary/${cardId}`), {
        params: Promise.resolve({ id: cardId }),
      }),
    )) as CardDetailBody;
    expect(detail.data).toMatchObject({
      id: cardId,
      lemma,
      pos: 'phrase',
      meaningZh: '考虑到；顾及',
      progress: {
        speak: { round: 0, dueAt: null },
        spell: { round: 0, dueAt: null },
        translate: { round: 7, dueAt: null },
      },
    });
    expect(detail.data.examples).toHaveLength(2);
    const [firstExample, secondExample] = detail.data.examples;

    // 3. Review counts: counted under speak.new and spell.new, 0 under translate.
    expect(await readCounts()).toEqual({
      speak: { due: 0, new: 1 },
      spell: { due: 0, new: 1 },
      translate: { due: 0, new: 0 },
    });

    // 4. Translate next is empty and direct translate submit returns 409 CONFLICT.
    expect(await readNext('translate')).toEqual({ question: null, nextDueAt: null });
    await expectApiError(await submitRequest(choice(cardId, randomUUID())), 'CONFLICT');

    // 5. Speak next returns a blanked question without leaking lemma or example text.
    const speakNext = await readNext('speak');
    expect(speakNext.nextDueAt).toBeNull();
    expect(speakNext.question).toEqual({
      cardId,
      mode: 'speak',
      nextRound: 1,
      pos: 'phrase',
      meaningZh: '考虑到；顾及',
      examples: [
        { id: firstExample.id, segments: expect.any(Array) },
        { id: secondExample.id, segments: expect.any(Array) },
      ],
    });
    expect(JSON.stringify(speakNext.question)).not.toMatch(
      /take into account|took into account|taking into account/i,
    );

    // 6. Spell next returns cloze gaps hiding both lemma and inflected accepted forms.
    const spellNext = await readNext('spell');
    expect(spellNext.nextDueAt).toBeNull();
    expect(spellNext.question).toMatchObject({
      cardId,
      mode: 'spell',
      nextRound: 1,
      pos: 'phrase',
      meaningZh: '考虑到；顾及',
    });
    expect(spellNext.question?.examples).toHaveLength(2);
    for (const example of spellNext.question?.examples ?? []) {
      expect(example.segments?.some((segment) => 'gap' in segment && segment.gap)).toBe(true);
    }
    expect(JSON.stringify(spellNext.question)).not.toMatch(
      /take into account|took into account|taking into account/i,
    );

    // 7. Media playback synthesizes and signs both card-word and card-example cleanly.
    const wordPlay = (await readSuccess(
      await requestPlayback(jsonRequest('/api/media/playback', { kind: 'card-word', cardId })),
    )) as { data: { url: string; expiresAt: string; durationMs: number } };
    expect(wordPlay.data.url).toMatch(/^https?:\/\//);
    expect(wordPlay.data.durationMs).toBeGreaterThan(0);

    const examplePlay = (await readSuccess(
      await requestPlayback(
        jsonRequest('/api/media/playback', {
          kind: 'card-example',
          cardId,
          exampleId: firstExample.id,
        }),
      ),
    )) as { data: { url: string; expiresAt: string; durationMs: number } };
    expect(examplePlay.data.url).toMatch(/^https?:\/\//);
    expect(examplePlay.data.durationMs).toBeGreaterThan(0);
    expect(speech.requests.map((req) => req.body.text)).toEqual([lemma, firstExample.text]);

    // 8. Answering spell moves the card from New to Ongoing; completing speak & spell archives it.
    const spellResult = await readSubmit(spelling(cardId, 'took into account'));
    expect(spellResult).toMatchObject({ result: 'correct', answer: lemma, round: 1 });
    expect((await listByState('new')).data).toEqual([]);
    expect((await listByState('ongoing')).data.map((card) => card.id)).toEqual([cardId]);
    expect((await listByState('archived')).data).toEqual([]);

    await setProgress(member.id, cardId, 'spell', 6, minutesFromNow(-1));
    await setProgress(member.id, cardId, 'speak', 6, minutesFromNow(-1));
    expect(await readSubmit(spelling(cardId, lemma))).toMatchObject({
      result: 'correct',
      round: 7,
      dueAt: null,
    });
    openai.answerNextTranscription({ text: lemma, languages: ['en'], seconds: 1.2 });
    expect(await readSpeak(speakMultipart(cardId))).toMatchObject({
      result: 'correct',
      round: 7,
      dueAt: null,
    });
    expect((await listByState('ongoing')).data).toEqual([]);
    expect((await listByState('archived')).data.map((card) => card.id)).toEqual([cardId]);

    // 9. Refreshing an example works on an imported card.
    const refreshed = (await readSuccess(
      await refreshCardExample(
        jsonRequest(`/api/vocabulary/${cardId}/examples/${secondExample.id}/refresh`, {
          operationId: randomUUID(),
        }),
        { params: Promise.resolve({ id: cardId, exampleId: secondExample.id }) },
      ),
    )) as { data: CardDetailBody['data']['examples'][number] };
    expect(refreshed.data.id).not.toBe(secondExample.id);
    expect(refreshed.data.position).toBe(1);
    expect(refreshed.data.targetRanges.length).toBeGreaterThan(0);

    // 10. Replacing the imported card from a lookup upserts translation_sets, sets
    // source_lookup_entry_id, and preserves all review_progress rows unchanged.
    const currentDetail = (await readSuccess(
      await getCardRoute(new Request(`http://localhost:3000/api/vocabulary/${cardId}`), {
        params: Promise.resolve({ id: cardId }),
      }),
    )) as CardDetailBody;
    const progressBeforeReplace = (await cardRows(cardId)).progress;
    const replacementLookup = await insertLookup(member.id, {
      lemma,
      pos: 'phrase',
      meaningZh: '把某事考虑在内',
      examples: [
        'Designers should take into account winter temperatures across the northern region.',
        'Good budgets always take into account unexpected maintenance expenses each year.',
      ],
    });
    const replaced = (await readSuccess(
      await replaceCardRoute(
        jsonRequest(`/api/vocabulary/${cardId}/replace`, {
          operationId: randomUUID(),
          lookupId: replacementLookup.lookupId,
          updatedAt: currentDetail.data.updatedAt,
        }),
        { params: Promise.resolve({ id: cardId }) },
      ),
    )) as CardDetailBody;
    expect(replaced.data.meaningZh).toBe('把某事考虑在内');
    const afterReplace = await cardRows(cardId);
    expect(afterReplace.card.sourceLookupEntryId).toBe(replacementLookup.lookupId);
    expect(afterReplace.options).toBeDefined();
    expect(afterReplace.options.options).toHaveLength(4);
    expect(
      afterReplace.options.options.find((opt) => opt.id === afterReplace.options.correctOptionId),
    ).toMatchObject({ pos: 'phrase', meaningZh: '把某事考虑在内' });
    expect(afterReplace.progress).toEqual(progressBeforeReplace);

    // 11. Deleting the imported card cascades cleanly across all child tables.
    const deleted = await deleteCardRoute(
      jsonRequest(`/api/vocabulary/${cardId}`, { operationId: randomUUID() }, 'DELETE'),
      { params: Promise.resolve({ id: cardId }) },
    );
    expect(deleted.status).toBe(204);
    expect(await cardRows(cardId)).toEqual({
      card: undefined,
      examples: [],
      options: undefined,
      progress: [],
    });
  });
});
