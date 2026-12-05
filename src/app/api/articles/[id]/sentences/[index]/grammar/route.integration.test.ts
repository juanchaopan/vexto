// POST /api/articles/:id/sentences/:index/grammar and
// POST /api/articles/:id/sentences/:index/grammar/:analysisId/refresh against a real PostgreSQL
// database with MSW standing in for OpenAI: site-wide caching across members, concurrent first
// analysis convergence, refresh with operationId idempotency and conflict detection, article
// cascade deletion, member revocation preservation, retries, semantic repair and usage tracking.
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { memberDatabase } from '../../../../../../../../scripts/lib/member-database.ts';
import { revokeMember } from '../../../../../../../../scripts/lib/members.ts';
import {
  actAsClerkUser,
  flushAfterTasks,
  signInAsMember,
} from '../../../../../../../features/account/testing.ts';
import { articles } from '../../../../../../../features/articles/index.ts';
import {
  sentenceGrammar,
  sentenceGrammarResult,
  type SentenceGrammarPayload,
} from '../../../../../../../features/grammar/index.ts';
import {
  DEMO_GRAMMAR_SENTENCE,
  demoGrammarRawOutput,
  demoRefreshedGrammarRawOutput,
  fixedGrammarOutput,
  grammarAnswers,
} from '../../../../../../../features/grammar/testing.ts';
import { modelServices } from '../../../../../../../features/lookup/index.ts';
import {
  openAiDouble,
  sentData,
  stubOpenAiEnv,
  TEST_USAGE,
} from '../../../../../../../features/lookup/testing.ts';
import { insertArticle } from '../../../../../../../features/reading/testing.ts';
import { usageRecords } from '../../../../../../../features/usage/index.ts';
import {
  expectApiError,
  expectNotFound,
  jsonRequest,
  readSuccess,
} from '../../../../../../../lib/api/testing.ts';
import { aiConfig } from '../../../../../../../lib/config/ai-config.ts';
import { priceConfig } from '../../../../../../../lib/config/price-config.ts';
import { closeDatabase, getDatabase } from '../../../../../../../lib/db/client.ts';
import { operationReceipts } from '../../../../../../../lib/db/schema.ts';
import { POST as refreshRoute } from './[analysisId]/refresh/route.ts';
import { POST as analyzeRoute } from './route.ts';

vi.mock(
  '@clerk/nextjs/server',
  async () => (await import('../../../../../../../features/account/testing.ts')).clerkServerStandIn,
);
vi.mock('next/server', async () =>
  (await import('../../../../../../../features/account/testing.ts')).nextServerStandIn(),
);

const openai = openAiDouble({ defaults: grammarAnswers });
const db = getDatabase();
const memberSql = postgres(process.env.DATABASE_URL ?? '', { max: 2, onnotice: () => {} });
const memberDb = memberDatabase(memberSql);

const SECOND_SENTENCE = 'Solar panels supply steady power during each Martian day.';

beforeAll(() => {
  stubOpenAiEnv();
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  openai.server.listen();
});

afterEach(async () => {
  await flushAfterTasks();
  openai.reset();
});

afterAll(async () => {
  openai.server.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await memberSql.end({ timeout: 5 });
  await closeDatabase();
});

type GrammarBody = { data: SentenceGrammarPayload };

let member: { id: string; email: string; clerkUserId: string };
let articleId: string;

beforeEach(async () => {
  member = await signInAsMember();
  articleId = (await insertArticle(db, { paragraphs: [[DEMO_GRAMMAR_SENTENCE, SECOND_SENTENCE]] }))
    .id;
});

function analyze(id = articleId, index = '0') {
  return analyzeRoute(
    new Request(`http://localhost:3000/api/articles/${id}/sentences/${index}/grammar`, {
      method: 'POST',
    }),
    { params: Promise.resolve({ id, index }) },
  );
}

function refresh(
  analysisId: string,
  body: unknown = { operationId: randomUUID() },
  id = articleId,
  index = '0',
) {
  return refreshRoute(
    jsonRequest(`/api/articles/${id}/sentences/${index}/grammar/${analysisId}/refresh`, body),
    { params: Promise.resolve({ id, index, analysisId }) },
  );
}

async function grammarUsageOf(ownerId: string) {
  return db
    .select()
    .from(usageRecords)
    .where(and(eq(usageRecords.ownerId, ownerId), eq(usageRecords.kind, 'grammar')))
    .orderBy(usageRecords.startedAt);
}

async function cachedRows(id = articleId) {
  return db.select().from(sentenceGrammar).where(eq(sentenceGrammar.articleId, id));
}

describe('POST /api/articles/:id/sentences/:index/grammar', () => {
  it('analyzes a sentence on first request (201), persists it, and records grammar usage', async () => {
    const { data } = (await readSuccess(await analyze(), 201)) as GrammarBody;

    expect(data).toEqual({
      id: expect.any(String),
      chunks: [
        [0, 23],
        [24, 50],
        [51, 59],
      ],
      mainVerbs: [[10, 15]],
      tree: [
        { role: '主语', start: 0, end: 9, noteZh: null, children: [] },
        { role: '谓语动词', start: 10, end: 15, noteZh: '主句核心动词', children: [] },
        {
          role: '宾语',
          start: 16,
          end: 23,
          noteZh: null,
          children: [
            {
              role: '定语从句',
              start: 24,
              end: 58,
              noteZh: '修饰 rover',
              children: [
                { role: '介词短语', start: 51, end: 58, noteZh: '地点状语', children: [] },
              ],
            },
          ],
        },
      ],
      translationZh: demoGrammarRawOutput.translationZh,
    });

    expect(await cachedRows()).toEqual([
      expect.objectContaining({
        id: data.id,
        articleId,
        sentenceIndex: 0,
        translationZh: demoGrammarRawOutput.translationZh,
      }),
    ]);

    const [request] = openai.requests;
    expect(request).toMatchObject({
      model: aiConfig.grammar.model,
      max_output_tokens: aiConfig.grammar.maxOutputTokens,
      reasoning: { effort: aiConfig.grammar.reasoningEffort },
      store: false,
      text: { format: { type: 'json_schema', name: 'sentence_grammar', strict: true } },
    });
    expect(request.tools).toBeUndefined();
    expect(sentData(request)).toEqual({ sentence: DEMO_GRAMMAR_SENTENCE });

    expect(await grammarUsageOf(member.id)).toEqual([
      expect.objectContaining({
        kind: 'grammar',
        status: 'succeeded',
        provider: 'openai',
        model: aiConfig.grammar.model,
        resourceType: 'article',
        resourceId: articleId,
        ownerId: member.id,
        requestId: expect.stringMatching(/^req_/),
        inputTokens: TEST_USAGE.inputTokens,
        outputTokens: TEST_USAGE.outputTokens,
        estimatedCost: '0.000129',
        priceVersion: priceConfig.version,
      }),
    ]);
  });

  it('serves the cached analysis (200) to the same member and another member without calling OpenAI', async () => {
    const first = (await readSuccess(await analyze(), 201)) as GrammarBody;

    const sameMemberAgain = (await readSuccess(await analyze(), 200)) as GrammarBody;
    expect(sameMemberAgain.data).toEqual(first.data);

    await signInAsMember();
    const otherMember = (await readSuccess(await analyze(), 200)) as GrammarBody;
    expect(otherMember.data).toEqual(first.data);

    expect(openai.requests).toHaveLength(1);
  });

  it('converges concurrent first analyses onto the single first-written row', async () => {
    openai.answerNext(
      { delayMs: 40, then: { output: demoGrammarRawOutput } },
      { delayMs: 80, then: { output: demoRefreshedGrammarRawOutput } },
    );

    const [firstResponse, secondResponse] = await Promise.all([analyze(), analyze()]);
    const statuses = [firstResponse.status, secondResponse.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 201]);

    const firstBody = (await firstResponse.json()) as GrammarBody;
    const secondBody = (await secondResponse.json()) as GrammarBody;
    expect(firstBody.data).toEqual(secondBody.data);
    expect(firstBody.data.translationZh).toBe(demoGrammarRawOutput.translationZh);

    const rows = await cachedRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(firstBody.data.id);
    expect(openai.requests).toHaveLength(2);
  });

  it('returns 404 for missing, preparing, or failed articles, invalid article UUID, or out-of-range index', async () => {
    const preparing = await insertArticle(db, {
      state: 'preparing',
      paragraphs: [[DEMO_GRAMMAR_SENTENCE]],
    });
    const failed = await insertArticle(db, {
      state: 'failed',
      paragraphs: [[DEMO_GRAMMAR_SENTENCE]],
    });

    await expectNotFound(await analyze(randomUUID(), '0'));
    await expectNotFound(await analyze(preparing.id, '0'));
    await expectNotFound(await analyze(failed.id, '0'));
    await expectNotFound(await analyze('not-a-uuid', '0'));
    await expectNotFound(await analyze(articleId, '2'));
    expect(openai.requests).toHaveLength(0);
  });

  it('returns 422 INVALID_INPUT for negative or non-integer sentence indices', async () => {
    for (const badIndex of ['-1', '01', '1.5', 'abc', '2147483648']) {
      await expectApiError(await analyze(articleId, badIndex), 'INVALID_INPUT');
    }
    expect(openai.requests).toHaveLength(0);
  });
});

describe('POST /api/articles/:id/sentences/:index/grammar/:analysisId/refresh', () => {
  it('replaces the analysis with a new ID, updates the site-wide cache, and records usage and receipt', async () => {
    const initial = (await readSuccess(await analyze(), 201)) as GrammarBody;
    openai.reset();

    const operationId = randomUUID();
    openai.answerNext({ output: demoRefreshedGrammarRawOutput });
    const refreshed = (await readSuccess(
      await refresh(initial.data.id, { operationId }),
      200,
    )) as GrammarBody;

    expect(refreshed.data.id).not.toBe(initial.data.id);
    expect(refreshed.data.translationZh).toBe(demoRefreshedGrammarRawOutput.translationZh);

    const [receipt] = await db
      .select()
      .from(operationReceipts)
      .where(
        and(
          eq(operationReceipts.ownerId, member.id),
          eq(operationReceipts.operationId, operationId),
        ),
      );
    expect(receipt).toMatchObject({
      kind: 'grammar.refresh',
      responseStatus: 200,
    });

    const usage = await grammarUsageOf(member.id);
    expect(usage).toHaveLength(2);
    expect(usage[1]).toMatchObject({
      kind: 'grammar',
      status: 'succeeded',
      resourceType: 'article',
      resourceId: articleId,
      ownerId: member.id,
    });

    await signInAsMember();
    const otherMemberView = (await readSuccess(await analyze(), 200)) as GrammarBody;
    expect(otherMemberView.data).toEqual(refreshed.data);
    expect(openai.requests).toHaveLength(1);
  });

  it('replays a repeated operationId and rejects mismatched analysisId or sentenceIndex', async () => {
    const initial = (await readSuccess(await analyze(), 201)) as GrammarBody;
    const secondInitial = (await readSuccess(await analyze(articleId, '1'), 201)) as GrammarBody;
    openai.reset();

    const operationId = randomUUID();
    openai.answerNext({ output: demoRefreshedGrammarRawOutput });
    const first = (await readSuccess(
      await refresh(initial.data.id, { operationId }),
      200,
    )) as GrammarBody;

    const replayed = (await readSuccess(
      await refresh(initial.data.id, { operationId }),
      200,
    )) as GrammarBody;
    expect(replayed).toEqual(first);
    expect(openai.requests).toHaveLength(1);

    await expectApiError(
      await refresh(randomUUID(), { operationId }, articleId, '0'),
      'OPERATION_MISMATCH',
    );
    await expectApiError(
      await refresh(secondInitial.data.id, { operationId }, articleId, '1'),
      'OPERATION_MISMATCH',
    );
    expect(openai.requests).toHaveLength(1);
  });

  it('returns 409 CONFLICT for a stale analysisId or missing analysis without calling OpenAI', async () => {
    await expectApiError(await refresh(randomUUID()), 'CONFLICT');
    expect(openai.requests).toHaveLength(0);

    const initial = (await readSuccess(await analyze(), 201)) as GrammarBody;
    openai.reset();

    await signInAsMember();
    openai.answerNext({ output: demoRefreshedGrammarRawOutput });
    await readSuccess(await refresh(initial.data.id), 200);
    expect(openai.requests).toHaveLength(1);

    actAsClerkUser(member.clerkUserId);
    await expectApiError(await refresh(initial.data.id), 'CONFLICT');
    expect(openai.requests).toHaveLength(1);
  });

  it('returns 409 CONFLICT when another member wins a refresh mid-flight and preserves the winner', async () => {
    const initial = (await readSuccess(await analyze(), 201)) as GrammarBody;
    openai.reset();

    const slowAnswer = fixedGrammarOutput(DEMO_GRAMMAR_SENTENCE, '较慢的刷新结果。');
    const fastAnswer = demoRefreshedGrammarRawOutput;
    openai.answerNext({ delayMs: 250, then: { output: slowAnswer } }, { output: fastAnswer });

    const slowPromise = refresh(initial.data.id, { operationId: randomUUID() });
    await vi.waitFor(() => {
      expect(openai.requests).toHaveLength(1);
    });

    await signInAsMember();
    const winner = (await readSuccess(
      await refresh(initial.data.id, { operationId: randomUUID() }),
      200,
    )) as GrammarBody;
    expect(winner.data.translationZh).toBe(fastAnswer.translationZh);

    const loserResponse = await slowPromise;
    await expectApiError(loserResponse, 'CONFLICT');

    const rows = await cachedRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(winner.data.id);
    expect(rows[0].translationZh).toBe(fastAnswer.translationZh);
  });

  it('validates path IDs, sentence index, and strict refresh body', async () => {
    const initial = (await readSuccess(await analyze(), 201)) as GrammarBody;
    openai.reset();

    await expectNotFound(await refresh('not-a-uuid'));
    await expectNotFound(await refresh(initial.data.id, { operationId: randomUUID() }, 'bad-id'));
    await expectNotFound(
      await refresh(initial.data.id, { operationId: randomUUID() }, randomUUID()),
    );
    await expectNotFound(
      await refresh(initial.data.id, { operationId: randomUUID() }, articleId, '9'),
    );
    await expectApiError(
      await refresh(initial.data.id, { operationId: randomUUID() }, articleId, '-1'),
      'INVALID_INPUT',
    );
    for (const badBody of [
      {},
      { operationId: 'not-a-uuid' },
      { operationId: randomUUID(), extra: 1 },
      '{"operationId":',
    ]) {
      await expectApiError(await refresh(initial.data.id, badBody), 'INVALID_INPUT');
    }
    expect(openai.requests).toHaveLength(0);
  });
});

describe('lifecycle: eviction cascade and member revocation', () => {
  it('cascade-deletes sentence_grammar rows when their article is deleted/evicted', async () => {
    await readSuccess(await analyze(), 201);
    expect(await cachedRows()).toHaveLength(1);

    await db.delete(articles).where(eq(articles.id, articleId));

    expect(await cachedRows()).toEqual([]);
  });

  it('preserves site-wide sentence_grammar rows when the generating member is revoked and nulls usage owner_id', async () => {
    const created = (await readSuccess(await analyze(), 201)) as GrammarBody;
    const operationId = randomUUID();
    openai.answerNext({ output: demoRefreshedGrammarRawOutput });
    const refreshed = (await readSuccess(
      await refresh(created.data.id, { operationId }),
      200,
    )) as GrammarBody;

    const usageIds = (await grammarUsageOf(member.id)).map((row) => row.id);
    expect(usageIds).toHaveLength(2);

    await expect(revokeMember(memberDb, member.email)).resolves.toBe('revoked');

    const rows = await cachedRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(refreshed.data.id);

    for (const id of usageIds) {
      const [usage] = await db.select().from(usageRecords).where(eq(usageRecords.id, id));
      expect(usage.ownerId).toBeNull();
    }

    await signInAsMember();
    const afterRevoke = (await readSuccess(await analyze(), 200)) as GrammarBody;
    expect(afterRevoke.data).toEqual(refreshed.data);
  });
});

describe('AI retries, timeouts and semantic repair', () => {
  it('retries once on a transient 503 error and succeeds', async () => {
    openai.answerNext({ status: 503 });

    const response = await analyze();
    expect(response.status).toBe(201);
    expect((await grammarUsageOf(member.id)).map((row) => [row.status, row.errorCode])).toEqual([
      ['failed', 'http_503'],
      ['succeeded', null],
    ]);
  });

  it('retries once on timeout and returns UNAVAILABLE when retries are exhausted', async () => {
    const quick = () => ({
      ...modelServices(),
      config: { ...aiConfig, grammar: { ...aiConfig.grammar, requestTimeoutMs: 200 } },
    });
    const requester = { ownerId: member.id, requestId: 'req_test' };
    openai.answerNext({ delayMs: 1000 }, { delayMs: 1000 });

    await expect(
      sentenceGrammarResult(requester, { articleId, sentenceIndex: 0 }, { model: quick }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(await cachedRows()).toEqual([]);
    expect((await grammarUsageOf(member.id)).map((row) => [row.status, row.errorCode])).toEqual([
      ['unknown', 'timeout'],
      ['unknown', 'timeout'],
    ]);

    openai.answerNext({ delayMs: 1000 });
    const retried = await sentenceGrammarResult(
      requester,
      { articleId, sentenceIndex: 0 },
      { model: quick },
    );
    expect(retried.status).toBe(201);
  });

  it('repairs invalid AI output once and succeeds', async () => {
    openai.answerNext({
      output: { ...demoGrammarRawOutput, mainVerbs: [{ text: 'nonexistent', occurrence: 1 }] },
    });

    const response = await analyze();
    expect(response.status).toBe(201);
    expect(openai.requests).toHaveLength(2);
    expect(openai.requests[1].input[2].content).toContain('was not found in the sentence');
    expect((await grammarUsageOf(member.id)).map((row) => [row.status, row.errorCode])).toEqual([
      ['failed', 'invalid_output'],
      ['succeeded', null],
    ]);
  });

  it('returns 503 UNAVAILABLE and writes nothing (or keeps prior row on refresh) when repairs fail', async () => {
    const broken = { output: { ...demoGrammarRawOutput, chunks: ['Engineers'] } };
    openai.answerNext(broken, broken);

    await expectApiError(await analyze(), 'UNAVAILABLE');
    expect(await cachedRows()).toEqual([]);
    expect(openai.requests).toHaveLength(2);

    openai.reset();
    const initial = (await readSuccess(await analyze(), 201)) as GrammarBody;
    openai.reset();

    openai.answerNext(broken, broken);
    await expectApiError(await refresh(initial.data.id), 'UNAVAILABLE');
    const rows = await cachedRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(initial.data.id);
    expect(rows[0].translationZh).toBe(demoGrammarRawOutput.translationZh);
  });
});
