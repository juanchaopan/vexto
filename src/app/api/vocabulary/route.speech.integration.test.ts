// Background speech pre-synthesis for vocabulary writes against real PostgreSQL and S3Mock, with
// MSW standing in for both OpenAI and vexto-tts: saving (201) and replacing (200) a card
// sequentially pre-synthesize the lemma (`word_tts`) followed by all examples (`example_tts`)
// via Next.js `after()` without blocking the response; refreshing a card example (200)
// pre-synthesizes only the new example (`example_tts`); texts that already have a `ready` audio
// row are skipped without synthesizing or writing duplicate usage records; failures (503, network
// error, timeout, or retired row) log sanitized warnings without leaking word or example text,
// allow subsequent items to continue, leave the write response unaffected, and still fall back to
// on-demand `POST /api/media/playback`; operationId replays (sequential and concurrent) and
// non-2xx responses (409 DUPLICATE_WORD, 409 CONFLICT, 404 NOT_FOUND, 422 INVALID_INPUT) never
// trigger background pre-synthesis.
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { delay, http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushAfterTasks, signInAsMember } from '../../../features/account/testing.ts';
import { audioAssets, speechCacheKey, type SpeechRequest } from '../../../features/audio/index.ts';
import { openAiDouble, stubOpenAiEnv } from '../../../features/lookup/testing.ts';
import {
  createSpeechServiceClient,
  playbackServices,
  preSynthesizeSpeechItems,
} from '../../../features/playback/index.ts';
import {
  speechAnswerFor,
  speechServiceDouble,
  TEST_SPEECH_SERVICE_URL,
} from '../../../features/playback/testing.ts';
import { usageRecords } from '../../../features/usage/index.ts';
import {
  insertLookup,
  uniqueLemma,
  vocabularyAnswers,
} from '../../../features/vocabulary/testing.ts';
import {
  expectApiError,
  expectNotFound,
  jsonRequest,
  readSuccess,
} from '../../../lib/api/testing.ts';
import { speechConfig, speechVersionOf } from '../../../lib/config/speech-config.ts';
import { closeDatabase, getDatabase } from '../../../lib/db/client.ts';
import { testBucket } from '../../../lib/storage/testing.ts';
import { POST as play } from '../media/playback/route.ts';
import { POST as refresh } from './[id]/examples/[exampleId]/refresh/route.ts';
import { POST as replace } from './[id]/replace/route.ts';
import { POST as save } from './route.ts';

vi.mock(
  '@clerk/nextjs/server',
  async () => (await import('../../../features/account/testing.ts')).clerkServerStandIn,
);
vi.mock('next/server', async () =>
  (await import('../../../features/account/testing.ts')).nextServerStandIn(),
);

const openai = openAiDouble({ defaults: vocabularyAnswers });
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

type CardData = {
  id: string;
  lemma: string;
  meaningZh: string;
  updatedAt: string;
  examples: { id: string; position: number; text: string }[];
};

type ExampleData = { id: string; position: number; text: string };

let member: { id: string };

beforeEach(async () => {
  member = await signInAsMember();
});

const params = <T>(value: T) => ({ params: Promise.resolve(value) });

function saveRequest(lookupId: string, operationId: string = randomUUID()) {
  return save(jsonRequest('/api/vocabulary', { operationId, lookupId }));
}

async function savedCard(lookupId: string, operationId?: string): Promise<CardData> {
  return ((await readSuccess(await saveRequest(lookupId, operationId), 201)) as { data: CardData })
    .data;
}

function replaceRequest(cardId: string, body: Record<string, unknown>) {
  return replace(
    jsonRequest(`/api/vocabulary/${cardId}/replace`, { operationId: randomUUID(), ...body }),
    params({ id: cardId }),
  );
}

function refreshRequest(cardId: string, exampleId: string, operationId: string = randomUUID()) {
  return refresh(
    jsonRequest(`/api/vocabulary/${cardId}/examples/${exampleId}/refresh`, { operationId }),
    params({ id: cardId, exampleId }),
  );
}

function playRequest(locator: unknown) {
  return play(jsonRequest('/api/media/playback', locator));
}

async function audioRowsFor(text: string) {
  return db
    .select()
    .from(audioAssets)
    .where(eq(audioAssets.cacheKey, speechCacheKey(text, speechVersionOf(speechConfig))));
}

async function ttsUsageFor(ownerId: string, resourceId: string) {
  return db
    .select()
    .from(usageRecords)
    .where(
      and(
        eq(usageRecords.ownerId, ownerId),
        inArray(usageRecords.kind, ['word_tts', 'example_tts']),
        eq(usageRecords.resourceId, resourceId),
      ),
    );
}

async function allTtsUsageFor(ownerId: string) {
  return db
    .select()
    .from(usageRecords)
    .where(
      and(
        eq(usageRecords.ownerId, ownerId),
        inArray(usageRecords.kind, ['word_tts', 'example_tts']),
      ),
    );
}

describe('POST /api/vocabulary background speech pre-synthesis', () => {
  it('returns 201 without blocking, sequentially pre-synthesizes lemma then examples, and serves ready audio on playback', async () => {
    const bucket = testBucket();
    const lookup = await insertLookup(member.id);
    let inFlight = 0;
    let maxInFlight = 0;
    const seenOrder: string[] = [];

    openai.server.use(
      http.post(`${TEST_SPEECH_SERVICE_URL}/synthesize`, async ({ request }) => {
        const body = (await request.json()) as SpeechRequest;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        seenOrder.push(body.text);
        await delay(30);
        await bucket.put(body.key, `mp3:${body.text}`);
        inFlight -= 1;
        return HttpResponse.json(speechAnswerFor(body));
      }),
    );

    const response = await saveRequest(lookup.lookupId);
    const { data: card } = (await readSuccess(response, 201)) as { data: CardData };

    // Response returned before background pre-synthesis finished.
    expect(await audioRowsFor(card.lemma)).toEqual([]);

    await flushAfterTasks();

    const expectedTexts = [card.lemma, ...card.examples.map((example) => example.text)];
    expect(maxInFlight).toBe(1);
    expect(seenOrder).toEqual(expectedTexts);

    const [lemmaRow] = await audioRowsFor(card.lemma);
    expect(lemmaRow).toMatchObject({
      state: 'ready',
      objectKey: `speech/${lemmaRow.id}.mp3`,
      byteSize: card.lemma.length * 160,
    });
    expect(await bucket.has(lemmaRow.objectKey)).toBe(true);
    expect(await ttsUsageFor(member.id, lemmaRow.id)).toEqual([
      expect.objectContaining({ status: 'succeeded', kind: 'word_tts', ownerId: member.id }),
    ]);

    for (const example of card.examples) {
      const [exampleRow] = await audioRowsFor(example.text);
      expect(exampleRow).toMatchObject({
        state: 'ready',
        objectKey: `speech/${exampleRow.id}.mp3`,
        byteSize: example.text.length * 160,
      });
      expect(await bucket.has(exampleRow.objectKey)).toBe(true);
      expect(await ttsUsageFor(member.id, exampleRow.id)).toEqual([
        expect.objectContaining({ status: 'succeeded', kind: 'example_tts', ownerId: member.id }),
      ]);
    }

    // Subsequent playback uses the pre-synthesized ready rows without calling vexto-tts again.
    const countBeforePlayback = seenOrder.length;
    const wordPlay = (await readSuccess(
      await playRequest({ kind: 'card-word', cardId: card.id }),
    )) as { data: { url: string; durationMs: number } };
    const examplePlay = (await readSuccess(
      await playRequest({
        kind: 'card-example',
        cardId: card.id,
        exampleId: card.examples[0].id,
      }),
    )) as { data: { url: string; durationMs: number } };

    expect(new URL(wordPlay.data.url).pathname).toBe(
      `/${process.env.S3_BUCKET}/${lemmaRow.objectKey}`,
    );
    const [firstExampleRow] = await audioRowsFor(card.examples[0].text);
    expect(new URL(examplePlay.data.url).pathname).toBe(
      `/${process.env.S3_BUCKET}/${firstExampleRow.objectKey}`,
    );
    expect(seenOrder).toHaveLength(countBeforePlayback);
  });

  it('skips lemma and examples that already have ready audio without re-synthesizing or duplicating usage', async () => {
    const firstLookup = await insertLookup(member.id);
    await savedCard(firstLookup.lookupId);
    await flushAfterTasks();

    const [lemmaRow] = await audioRowsFor(firstLookup.lemma);
    const [reusedExampleRow] = await audioRowsFor(firstLookup.examples[0]);
    speech.reset();
    openai.reset();

    // Save a second card (different part of speech) sharing the lemma and first example, plus one new example.
    const newExample = `The ${firstLookup.lemma} framework survived every stress test easily.`;
    const secondLookup = await insertLookup(member.id, {
      lemma: firstLookup.lemma,
      pos: 'noun',
      examples: [firstLookup.examples[0], newExample],
    });
    await savedCard(secondLookup.lookupId);
    await flushAfterTasks();

    expect(speech.requests.map((request) => request.body.text)).toEqual([newExample]);
    expect(await ttsUsageFor(member.id, lemmaRow.id)).toHaveLength(1);
    expect(await ttsUsageFor(member.id, reusedExampleRow.id)).toHaveLength(1);
    const [newExampleRow] = await audioRowsFor(newExample);
    expect(newExampleRow.state).toBe('ready');
    expect(await ttsUsageFor(member.id, newExampleRow.id)).toEqual([
      expect.objectContaining({ status: 'succeeded', kind: 'example_tts', ownerId: member.id }),
    ]);
  });
});

describe('POST /api/vocabulary/:id/replace background speech pre-synthesis', () => {
  it('pre-synthesizes only missing texts when replacing a card whose lemma is already ready', async () => {
    const firstLookup = await insertLookup(member.id);
    const card = await savedCard(firstLookup.lookupId);
    await flushAfterTasks();
    speech.reset();
    openai.reset();

    const replacement = await insertLookup(member.id, {
      lemma: card.lemma,
      meaningZh: '经得起考验的',
      examples: [
        `Her ${card.lemma} spirit helped the whole team through a very hard year.`,
        `A ${card.lemma} economy recovers quickly after a sudden shock to prices.`,
      ],
    });

    await readSuccess(
      await replaceRequest(card.id, {
        lookupId: replacement.lookupId,
        updatedAt: card.updatedAt,
      }),
    );
    await flushAfterTasks();

    expect(speech.requests.map((request) => request.body.text)).toEqual(replacement.examples);
    const [lemmaRow] = await audioRowsFor(card.lemma);
    expect(await ttsUsageFor(member.id, lemmaRow.id)).toHaveLength(1);
    for (const text of replacement.examples) {
      const [row] = await audioRowsFor(text);
      expect(row.state).toBe('ready');
      expect(await ttsUsageFor(member.id, row.id)).toEqual([
        expect.objectContaining({ status: 'succeeded', kind: 'example_tts', ownerId: member.id }),
      ]);
    }
  });

  it('pre-synthesizes lemma followed by all new examples when the lemma is not ready yet', async () => {
    const firstLookup = await insertLookup(member.id);
    speech.answerWith('refuse');
    const card = await savedCard(firstLookup.lookupId);
    await flushAfterTasks();
    expect((await audioRowsFor(card.lemma))[0].state).toBe('pending');

    speech.reset();
    openai.reset();
    const replacement = await insertLookup(member.id, {
      lemma: card.lemma,
      meaningZh: '有韧性的',
      examples: [
        `A ${card.lemma} bridge endures harsh winter winds without cracking.`,
        `The ${card.lemma} crew kept going after the sudden power outage.`,
      ],
    });

    await readSuccess(
      await replaceRequest(card.id, {
        lookupId: replacement.lookupId,
        updatedAt: card.updatedAt,
      }),
    );
    await flushAfterTasks();

    expect(speech.requests.map((request) => request.body.text)).toEqual([
      card.lemma,
      ...replacement.examples,
    ]);
    expect((await audioRowsFor(card.lemma))[0].state).toBe('ready');
    for (const text of replacement.examples) {
      expect((await audioRowsFor(text))[0].state).toBe('ready');
    }
  });
});

describe('POST /api/vocabulary/:id/examples/:exampleId/refresh background speech pre-synthesis', () => {
  it('pre-synthesizes only the newly generated example and skips if it is already ready', async () => {
    const firstLookup = await insertLookup(member.id);
    const card = await savedCard(firstLookup.lookupId);
    await flushAfterTasks();
    speech.reset();
    openai.reset();

    const { data: refreshed } = (await readSuccess(
      await refreshRequest(card.id, card.examples[1].id),
    )) as { data: ExampleData };
    await flushAfterTasks();

    expect(speech.requests.map((request) => request.body.text)).toEqual([refreshed.text]);
    const [refreshedRow] = await audioRowsFor(refreshed.text);
    expect(refreshedRow.state).toBe('ready');
    expect(await ttsUsageFor(member.id, refreshedRow.id)).toEqual([
      expect.objectContaining({ status: 'succeeded', kind: 'example_tts', ownerId: member.id }),
    ]);

    // Pre-create a ready audio row for the next generated example and verify refresh skips TTS.
    speech.reset();
    openai.reset();
    const preReadyText = `Every ${card.lemma} spacecraft passes vibration trials before launch.`;
    await preSynthesizeSpeechItems({
      ownerId: member.id,
      items: [{ text: preReadyText, usageKind: 'example_tts' }],
    });
    const [preReadyRow] = await audioRowsFor(preReadyText);
    expect(preReadyRow.state).toBe('ready');
    speech.reset();

    openai.answerNext({ output: { example: preReadyText } });
    const { data: secondRefresh } = (await readSuccess(
      await refreshRequest(card.id, card.examples[0].id),
    )) as { data: ExampleData };
    await flushAfterTasks();

    expect(secondRefresh.text).toBe(preReadyText);
    expect(speech.requests).toEqual([]);
    expect(await ttsUsageFor(member.id, preReadyRow.id)).toHaveLength(1);
  });
});

describe('failure isolation, sanitized logs, and playback fallback', () => {
  it('continues past mid-sequence 503 and network errors, logs sanitized warnings, and allows on-demand playback fallback', async () => {
    const lookup = await insertLookup(member.id);
    const [firstExample, secondExample] = lookup.examples;

    openai.server.use(
      http.post(`${TEST_SPEECH_SERVICE_URL}/synthesize`, async ({ request }) => {
        const body = (await request.json()) as SpeechRequest;
        if (body.text === lookup.lemma) {
          return HttpResponse.json(
            { error: { code: 'UNAVAILABLE', message: 'Busy', retryable: true } },
            { status: 503 },
          );
        }
        if (body.text === firstExample) {
          return HttpResponse.error();
        }
        return HttpResponse.json(speechAnswerFor(body));
      }),
    );

    const card = await savedCard(lookup.lookupId);
    await flushAfterTasks();

    expect((await audioRowsFor(card.lemma))[0].state).toBe('pending');
    expect((await audioRowsFor(firstExample))[0].state).toBe('pending');
    expect((await audioRowsFor(secondExample))[0].state).toBe('ready');

    const logs = logLines.join('');
    expect(logs).not.toContain(card.lemma);
    expect(logs).not.toContain(firstExample);
    expect(logs).not.toContain(secondExample);
    const warningEntries = logLines
      .map((line) => JSON.parse(line) as { severity?: string })
      .filter((entry) => entry.severity === 'WARNING');
    // One sanitized warning per failed item, never double-logged.
    expect(warningEntries).toHaveLength(2);

    // Once vexto-tts recovers, on-demand playback synthesizes the pending lemma and example.
    openai.server.resetHandlers();
    openai.server.use(...speech.handlers);
    const wordPlay = (await readSuccess(
      await playRequest({ kind: 'card-word', cardId: card.id }),
    )) as { data: { url: string; durationMs: number } };
    const examplePlay = (await readSuccess(
      await playRequest({ kind: 'card-example', cardId: card.id, exampleId: card.examples[0].id }),
    )) as { data: { url: string; durationMs: number } };

    expect(wordPlay.data.durationMs).toBe(card.lemma.length * 40);
    expect(examplePlay.data.durationMs).toBe(firstExample.length * 40);
    expect((await audioRowsFor(card.lemma))[0].state).toBe('ready');
    expect((await audioRowsFor(firstExample))[0].state).toBe('ready');
  });

  it('isolates vexto-tts timeouts, logs sanitized warnings, and continues with the next item', async () => {
    const word = uniqueLemma();
    const example = `The ${word} prototype finished testing right on schedule.`;
    openai.server.use(
      http.post(`${TEST_SPEECH_SERVICE_URL}/synthesize`, async ({ request }) => {
        const body = (await request.json()) as SpeechRequest;
        if (body.text === word) {
          await delay(200);
        }
        return HttpResponse.json(speechAnswerFor(body));
      }),
    );

    const services = {
      ...playbackServices(),
      speechService: createSpeechServiceClient({
        serviceUrl: TEST_SPEECH_SERVICE_URL,
        idToken: async () => null,
        timeoutMs: 40,
      }),
    };

    await expect(
      preSynthesizeSpeechItems(
        {
          ownerId: member.id,
          items: [
            { text: word, usageKind: 'word_tts' },
            { text: example, usageKind: 'example_tts' },
          ],
        },
        services,
      ),
    ).resolves.toBeUndefined();

    expect((await audioRowsFor(word))[0].state).toBe('pending');
    expect((await audioRowsFor(example))[0].state).toBe('ready');
    expect(logLines.join('')).not.toContain(word);
    expect(logLines.join('')).not.toContain(example);
  });

  it('cleans up a retired audio object, logs a sanitized warning, and continues with remaining items', async () => {
    const bucket = testBucket();
    const lookup = await insertLookup(member.id);
    let retiredKey = '';

    openai.server.use(
      http.post(`${TEST_SPEECH_SERVICE_URL}/synthesize`, async ({ request }) => {
        const body = (await request.json()) as SpeechRequest;
        await bucket.put(body.key, 'mp3');
        if (body.text === lookup.lemma) {
          retiredKey = body.key;
          const [row] = await audioRowsFor(lookup.lemma);
          await db.update(audioAssets).set({ state: 'retiring' }).where(eq(audioAssets.id, row.id));
        }
        return HttpResponse.json(speechAnswerFor(body));
      }),
    );

    const card = await savedCard(lookup.lookupId);
    await flushAfterTasks();

    expect(retiredKey).not.toBe('');
    expect(await bucket.has(retiredKey)).toBe(false);
    expect((await audioRowsFor(card.examples[0].text))[0].state).toBe('ready');
    expect((await audioRowsFor(card.examples[1].text))[0].state).toBe('ready');
    expect(logLines.join('')).not.toContain(card.lemma);
    expect(logLines.join('')).toContain('Pre-synthesizing speech item failed.');
  });

  it('keeps replace and refresh responses 200 when vexto-tts fails without logging card text', async () => {
    const lookup = await insertLookup(member.id);
    const card = await savedCard(lookup.lookupId);
    await flushAfterTasks();

    speech.reset();
    openai.reset();
    logLines.length = 0;
    speech.answerWith('refuse');

    const replacement = await insertLookup(member.id, {
      lemma: card.lemma,
      meaningZh: '经得起考验的',
      examples: [
        `A ${card.lemma} material bends without snapping under pressure.`,
        `The ${card.lemma} garden recovered quickly after the heavy frost.`,
      ],
    });
    const replaced = (
      (await readSuccess(
        await replaceRequest(card.id, {
          lookupId: replacement.lookupId,
          updatedAt: card.updatedAt,
        }),
      )) as { data: CardData }
    ).data;
    await flushAfterTasks();

    const refreshed = (
      (await readSuccess(await refreshRequest(replaced.id, replaced.examples[0].id))) as {
        data: ExampleData;
      }
    ).data;
    await flushAfterTasks();

    const logs = logLines.join('');
    expect(logs).not.toContain(card.lemma);
    for (const example of replacement.examples) {
      expect(logs).not.toContain(example);
    }
    expect(logs).not.toContain(refreshed.text);
  });
});

describe('non-triggering paths', () => {
  it('does not trigger pre-synthesis on sequential operationId replays for save, replace, and refresh', async () => {
    // Make initial pre-synthesis fail so audio rows remain pending; replays must still NOT call TTS.
    speech.answerWith('refuse');
    const lookup = await insertLookup(member.id);
    const saveOp = randomUUID();
    const card = await savedCard(lookup.lookupId, saveOp);
    await flushAfterTasks();

    const replacement = await insertLookup(member.id, {
      lemma: card.lemma,
      meaningZh: '经得起考验的',
      examples: [
        `Her ${card.lemma} spirit helped the whole team through a very hard year.`,
        `A ${card.lemma} economy recovers quickly after a sudden shock to prices.`,
      ],
    });
    const replaceOp = randomUUID();
    const replaced = (
      (await readSuccess(
        await replaceRequest(card.id, {
          operationId: replaceOp,
          lookupId: replacement.lookupId,
          updatedAt: card.updatedAt,
        }),
      )) as { data: CardData }
    ).data;
    await flushAfterTasks();

    const refreshOp = randomUUID();
    await readSuccess(await refreshRequest(replaced.id, replaced.examples[0].id, refreshOp));
    await flushAfterTasks();

    // Recover vexto-tts and count existing TTS usage records before replaying all three operations.
    speech.reset();
    openai.reset();
    const usageBefore = (await allTtsUsageFor(member.id)).length;

    await readSuccess(await saveRequest(lookup.lookupId, saveOp), 201);
    await readSuccess(
      await replaceRequest(card.id, {
        operationId: replaceOp,
        lookupId: replacement.lookupId,
        updatedAt: card.updatedAt,
      }),
    );
    await readSuccess(await refreshRequest(replaced.id, replaced.examples[0].id, refreshOp));
    await flushAfterTasks();

    expect(speech.requests).toEqual([]);
    expect((await allTtsUsageFor(member.id)).length).toBe(usageBefore);
  });

  it('triggers pre-synthesis only once when two concurrent saves share the same operationId', async () => {
    const lookup = await insertLookup(member.id);
    const operationId = randomUUID();
    // Refusing TTS ensures a second trigger would attempt all 3 items again instead of hitting ready rows.
    speech.answerWith('refuse');
    openai.answerNext({ delayMs: 120 }, { delayMs: 120 });

    const [one, two] = await Promise.all([
      saveRequest(lookup.lookupId, operationId),
      saveRequest(lookup.lookupId, operationId),
    ]);
    await flushAfterTasks();

    expect(await readSuccess(two, 201)).toEqual(await readSuccess(one, 201));
    expect(speech.requests.map((request) => request.body.text)).toEqual([
      lookup.lemma,
      ...lookup.examples,
    ]);
  });

  it('does not trigger pre-synthesis on DUPLICATE_WORD, CONFLICT, NOT_FOUND, or INVALID_INPUT', async () => {
    // Create one card whose audio stays pending so any accidental trigger would call vexto-tts.
    speech.answerWith('refuse');
    const lookup = await insertLookup(member.id);
    const card = await savedCard(lookup.lookupId);
    await flushAfterTasks();

    speech.reset();
    openai.reset();
    const usageBefore = (await allTtsUsageFor(member.id)).length;

    // 409 DUPLICATE_WORD (same lookup)
    await expectApiError(await saveRequest(lookup.lookupId), 'DUPLICATE_WORD');

    // 409 DUPLICATE_WORD (same meaning lookup)
    const sameMeaning = await insertLookup(member.id, {
      lemma: card.lemma,
      examples: [
        `Her ${card.lemma} outlook kept the expedition moving forward.`,
        `Their ${card.lemma} design handled every unexpected surge.`,
      ],
    });
    await expectApiError(await saveRequest(sameMeaning.lookupId), 'DUPLICATE_WORD');

    // 409 CONFLICT on replace (stale updatedAt)
    const stale = new Date(Date.parse(card.updatedAt) - 1000).toISOString();
    await expectApiError(
      await replaceRequest(card.id, { lookupId: sameMeaning.lookupId, updatedAt: stale }),
      'CONFLICT',
    );

    // 409 CONFLICT on refresh (unknown exampleId on existing card)
    await expectApiError(await refreshRequest(card.id, randomUUID()), 'CONFLICT');

    // 404 NOT_FOUND on save, replace, refresh
    await expectNotFound(await saveRequest(randomUUID()));
    await expectNotFound(
      await replaceRequest(randomUUID(), {
        lookupId: sameMeaning.lookupId,
        updatedAt: card.updatedAt,
      }),
    );
    await expectNotFound(await refreshRequest(randomUUID(), card.examples[0].id));

    // 422 INVALID_INPUT on save, replace (different pos), refresh (missing operationId)
    await expectApiError(
      await save(jsonRequest('/api/vocabulary', { operationId: randomUUID(), lookupId: 'bad' })),
      'INVALID_INPUT',
    );
    const otherPos = await insertLookup(member.id, { lemma: card.lemma, pos: 'noun' });
    await expectApiError(
      await replaceRequest(card.id, {
        lookupId: otherPos.lookupId,
        updatedAt: card.updatedAt,
      }),
      'INVALID_INPUT',
    );
    await expectApiError(
      await refresh(
        jsonRequest(`/api/vocabulary/${card.id}/examples/${card.examples[0].id}/refresh`, {}),
        params({ id: card.id, exampleId: card.examples[0].id }),
      ),
      'INVALID_INPUT',
    );

    await flushAfterTasks();

    expect(speech.requests).toEqual([]);
    expect((await allTtsUsageFor(member.id)).length).toBe(usageBefore);
  });
});
