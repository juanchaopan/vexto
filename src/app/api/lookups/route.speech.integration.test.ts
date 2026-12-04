// Speech warmup and background lemma pre-synthesis on POST /api/lookups against real PostgreSQL,
// with MSW standing in for both OpenAI and vexto-tts: an authenticated lookup starts GET /health
// immediately in parallel with the lookup, pre-synthesizes only the lemma (never the examples) in
// the background after any successful lookup (201 new, 200 cache hit, or operationId replay),
// skips duplicate synthesis when a ready audio row already exists for the lemma's cache key,
// never pre-synthesizes on failed lookups, and isolates warmup/pre-synthesis failures from the
// lookup response without logging the looked-up word.
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { http } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushAfterTasks, signInAsMember } from '../../../features/account/testing.ts';
import { audioAssets, speechCacheKey } from '../../../features/audio/index.ts';
import {
  openAiDouble,
  stubOpenAiEnv,
  TEST_OPENAI_BASE_URL,
} from '../../../features/lookup/testing.ts';
import {
  speechServiceDouble,
  TEST_SPEECH_SERVICE_URL,
} from '../../../features/playback/testing.ts';
import { insertArticle } from '../../../features/reading/testing.ts';
import { usageRecords } from '../../../features/usage/index.ts';
import { uniqueLemma } from '../../../features/vocabulary/testing.ts';
import {
  expectApiError,
  expectNotFound,
  jsonRequest,
  readSuccess,
} from '../../../lib/api/testing.ts';
import { speechConfig, speechVersionOf } from '../../../lib/config/speech-config.ts';
import { closeDatabase, getDatabase } from '../../../lib/db/client.ts';
import { POST } from './route.ts';

vi.mock(
  '@clerk/nextjs/server',
  async () => (await import('../../../features/account/testing.ts')).clerkServerStandIn,
);
vi.mock('next/server', async () =>
  (await import('../../../features/account/testing.ts')).nextServerStandIn(),
);

const openai = openAiDouble();
const speech = speechServiceDouble();
const db = getDatabase();
const logLines: string[] = [];

beforeAll(() => {
  stubOpenAiEnv();
  vi.stubEnv('TTS_SERVICE_URL', TEST_SPEECH_SERVICE_URL);
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    logLines.push(String(chunk));
    return true;
  });
  openai.server.use(...speech.handlers);
  openai.server.listen();
});

afterEach(async () => {
  await flushAfterTasks();
  openai.server.resetHandlers();
  openai.server.use(...speech.handlers);
  openai.reset();
  speech.reset();
  logLines.length = 0;
});

afterAll(async () => {
  openai.server.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await closeDatabase();
});

let member: { id: string };

beforeEach(async () => {
  member = await signInAsMember();
});

async function articleWithWord(word: string) {
  const sentence = `Engineers want equipment that is ${word} enough to keep working.`;
  const { id } = await insertArticle(db, { paragraphs: [[sentence]] });
  const start = sentence.indexOf(word);
  return {
    articleId: id,
    sentence,
    body(operationId = randomUUID()) {
      return {
        operationId,
        context: { kind: 'article' as const, articleId: id, firstSentence: 0, lastSentence: 0 },
        selection: { start, end: start + word.length },
      };
    },
  };
}

function lookUp(body: unknown) {
  return POST(jsonRequest('/api/lookups', body));
}

async function audioRowsFor(text: string) {
  return db
    .select()
    .from(audioAssets)
    .where(eq(audioAssets.cacheKey, speechCacheKey(text, speechVersionOf(speechConfig))));
}

async function wordTtsUsageFor(ownerId: string, resourceId: string) {
  return db
    .select()
    .from(usageRecords)
    .where(
      and(
        eq(usageRecords.ownerId, ownerId),
        eq(usageRecords.kind, 'word_tts'),
        eq(usageRecords.resourceId, resourceId),
      ),
    );
}

describe('POST /api/lookups speech warmup and lemma pre-synthesis', () => {
  it('warms up vexto-tts in parallel with OpenAI and pre-synthesizes only the lemma in the background', async () => {
    const word = uniqueLemma();
    const fixture = await articleWithWord(word);
    let healthCountBeforeOpenAiFinished = 0;
    openai.server.use(
      http.post(`${TEST_OPENAI_BASE_URL}/responses`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        healthCountBeforeOpenAiFinished = speech.healthRequests.length;
        return undefined;
      }),
    );

    const response = await lookUp(fixture.body());
    const { data } = (await readSuccess(response, 201)) as {
      data: { lemma: string; examples: { text: string }[] };
    };
    expect(data.lemma).toBe(word);
    expect(healthCountBeforeOpenAiFinished).toBe(1);

    await flushAfterTasks();

    expect(speech.healthRequests).toHaveLength(1);
    expect(speech.requests.map((request) => request.body.text)).toEqual([word]);
    for (const example of data.examples) {
      expect(speech.requests.some((request) => request.body.text === example.text)).toBe(false);
    }
    const [row] = await audioRowsFor(word);
    expect(row).toMatchObject({ state: 'ready', byteSize: word.length * 160 });
    expect(await wordTtsUsageFor(member.id, row.id)).toEqual([
      expect.objectContaining({ status: 'succeeded', kind: 'word_tts', ownerId: member.id }),
    ]);
  });

  it('does not block the lookup response while lemma pre-synthesis is still running', async () => {
    const word = uniqueLemma();
    const fixture = await articleWithWord(word);
    speech.answerWith('slow');
    speech.answerHealthWith('answer');

    const response = await lookUp(fixture.body());

    expect(response.status).toBe(201);
    expect(await audioRowsFor(word)).toEqual([]);

    await flushAfterTasks();

    const [row] = await audioRowsFor(word);
    expect(row.state).toBe('ready');
  });

  it('warms up without re-synthesizing when a ready audio row already exists for a cached lookup or replay', async () => {
    const word = uniqueLemma();
    const fixture = await articleWithWord(word);
    const firstBody = fixture.body();

    await readSuccess(await lookUp(firstBody), 201);
    await flushAfterTasks();
    expect(speech.healthRequests).toHaveLength(1);
    expect(speech.requests).toHaveLength(1);
    const [row] = await audioRowsFor(word);

    // Cached lookup (200) for a new operationId
    await readSuccess(await lookUp(fixture.body()), 200);
    await flushAfterTasks();

    // operationId replay (201) for the first request
    await readSuccess(await lookUp(firstBody), 201);
    await flushAfterTasks();

    expect(speech.healthRequests).toHaveLength(3);
    expect(speech.requests).toHaveLength(1);
    expect(await wordTtsUsageFor(member.id, row.id)).toHaveLength(1);
  });

  it('triggers background lemma pre-synthesis on cached lookups (200) and operationId replays when audio is not ready yet', async () => {
    // Case 1: cached lookup (200) after initial pre-synthesis failed
    const cachedWord = uniqueLemma();
    const cachedFixture = await articleWithWord(cachedWord);
    speech.answerWith('refuse');

    await readSuccess(await lookUp(cachedFixture.body()), 201);
    await flushAfterTasks();
    expect((await audioRowsFor(cachedWord))[0].state).toBe('pending');

    speech.reset();
    await readSuccess(await lookUp(cachedFixture.body()), 200);
    await flushAfterTasks();

    expect(speech.healthRequests).toHaveLength(1);
    expect(speech.requests.map((request) => request.body.text)).toEqual([cachedWord]);
    expect((await audioRowsFor(cachedWord))[0].state).toBe('ready');

    // Case 2: operationId replay (201) after initial pre-synthesis failed
    const replayWord = uniqueLemma();
    const replayFixture = await articleWithWord(replayWord);
    const replayBody = replayFixture.body();
    speech.reset();
    speech.answerWith('refuse');

    await readSuccess(await lookUp(replayBody), 201);
    await flushAfterTasks();
    expect((await audioRowsFor(replayWord))[0].state).toBe('pending');

    speech.reset();
    await readSuccess(await lookUp(replayBody), 201);
    await flushAfterTasks();

    expect(speech.healthRequests).toHaveLength(1);
    expect(speech.requests.map((request) => request.body.text)).toEqual([replayWord]);
    expect((await audioRowsFor(replayWord))[0].state).toBe('ready');
  });

  it('still returns the lookup response when warmup fails with 503 or a network error, without logging the word or writing usage', async () => {
    for (const mode of ['refuse', 'network-error'] as const) {
      const word = uniqueLemma();
      const fixture = await articleWithWord(word);
      speech.reset();
      logLines.length = 0;
      speech.answerHealthWith(mode);

      const { data } = (await readSuccess(await lookUp(fixture.body()), 201)) as {
        data: { lemma: string };
      };
      await flushAfterTasks();

      expect(data.lemma).toBe(word);
      expect(speech.healthRequests).toHaveLength(1);
      expect(speech.requests.map((request) => request.body.text)).toEqual([word]);
      expect(logLines.join('')).toContain('Warming up the speech service failed.');
      expect(logLines.join('')).not.toContain(word);
      const [row] = await audioRowsFor(word);
      expect(row.state).toBe('ready');
      // Only the successful pre-synthesis wrote a word_tts usage record; warmup wrote none.
      expect(await wordTtsUsageFor(member.id, row.id)).toHaveLength(1);
    }
  });

  it('still returns the lookup response when pre-synthesis fails with 503 or a network error', async () => {
    for (const mode of ['refuse', 'network-error'] as const) {
      const word = uniqueLemma();
      const fixture = await articleWithWord(word);
      speech.reset();
      logLines.length = 0;
      speech.answerWith(mode);
      speech.answerHealthWith('answer');

      const { data } = (await readSuccess(await lookUp(fixture.body()), 201)) as {
        data: { lemma: string };
      };
      await flushAfterTasks();

      expect(data.lemma).toBe(word);
      expect(speech.healthRequests).toHaveLength(1);
      expect(speech.requests.map((request) => request.body.text)).toEqual([word]);
      const [row] = await audioRowsFor(word);
      expect(row.state).toBe('pending');
      expect(logLines.join('')).not.toContain(word);
      const warningEntries = logLines
        .map((line) => JSON.parse(line) as { severity?: string })
        .filter((entry) => entry.severity === 'WARNING');
      // Logged once by synthesizedAudio, never double-logged by preSynthesizeWordSpeech.
      expect(warningEntries).toHaveLength(1);
    }
  });

  it('does not trigger lemma pre-synthesis when the lookup fails', async () => {
    const word = uniqueLemma();
    const fixture = await articleWithWord(word);

    // 404 NOT_FOUND (unknown article)
    await expectNotFound(
      await lookUp({
        ...fixture.body(),
        context: { kind: 'article', articleId: randomUUID(), firstSentence: 0, lastSentence: 0 },
      }),
    );

    // 422 INVALID_INPUT (selection beyond sentence)
    await expectApiError(
      await lookUp({ ...fixture.body(), selection: { start: 0, end: 500 } }),
      'INVALID_INPUT',
    );

    // 503 UNAVAILABLE (OpenAI fails twice)
    openai.answerNext({ status: 500 }, { status: 503 });
    await expectApiError(await lookUp(fixture.body()), 'UNAVAILABLE');

    await flushAfterTasks();
    expect(speech.requests).toHaveLength(0);

    // 409 OPERATION_MISMATCH
    const first = fixture.body();
    await readSuccess(await lookUp(first), 201);
    await flushAfterTasks();
    speech.reset();

    await expectApiError(
      await lookUp({ ...fixture.body(first.operationId), selection: { start: 0, end: 9 } }),
      'OPERATION_MISMATCH',
    );
    await flushAfterTasks();
    expect(speech.requests).toHaveLength(0);
  });
});
