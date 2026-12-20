import { expect as baseExpect, test, type Page, type TestInfo } from '@playwright/test';
import { storageOriginFromEnv } from '../src/lib/storage/object-storage.ts';
import { ensureClerkUser, signInAndOpen, testEmail } from './support/clerk.ts';
import { inviteMember } from './support/members.ts';
import {
  DEMO_WORDS,
  RESILIENT,
  seedReviewCard,
  seedSpeechAudio,
  STICKY,
  type ReviewCardSeed,
  type SeededSpeechAudio,
} from './support/review-cards.ts';
import {
  beginSpeakHold,
  beginSpeakStarting,
  cancelSpeakHold,
  dragSpeakHoldInside,
  dragSpeakHoldOutside,
  endSpeakHold,
  holdAndReleaseSpeak,
  installSpeakRecorder,
  resolvePendingSpeakStart,
  triggerSpeakAutoStop,
} from './support/speak-recorder.ts';

// Reviewing the vocabulary (.docs/design/screens.md, 复习, Speak, Spell and Translate) with cards
// written straight to the database: from Vocabulary into each review, right, wrong, homophone,
// invalid and archiving answers, the counts on the top bar and the mode buttons moving with them,
// the empty review, and back to Vocabulary with the focus on the mode's button. Due times count
// from the database's time. The Vocabulary screen stays in the page while hidden, so the review's
// texts are looked for in the screen that shows.

// Signing in through Clerk takes a good part of the default 30 seconds, and with both browsers
// running side by side a request to the built application can take several seconds; the tests
// of this file run one after another in one worker per browser.
test.describe.configure({ mode: 'default', timeout: 120_000 });
const expect = baseExpect.configure({ timeout: 20_000 });

const due = { round: 2, dueInMinutes: -60 };
const waiting = { round: 1, dueInMinutes: 1440 };
const complete = { round: 7, dueInMinutes: null };

const CURRANT: ReviewCardSeed = {
  lemma: 'currant',
  pos: 'noun',
  meaningZh: '红醋栗；无核小葡萄干',
  acceptedForms: ['currant', 'currants'],
  examples: ['The tart was topped with a bright red currant.'],
  wrongMeanings: ['河流；水流', '电流；潮流', '季节；时节'],
  progress: { speak: { round: 1, dueInMinutes: -30 }, spell: waiting, translate: waiting },
};

const PHISHING_RESISTANT: ReviewCardSeed = {
  lemma: 'phishing-resistant',
  pos: 'adjective',
  meaningZh: '防钓鱼攻击的',
  acceptedForms: ['phishing-resistant'],
  examples: ['Hardware keys provide phishing-resistant authentication for every account.'],
  wrongMeanings: ['防潮的；耐湿的', '耐高温的', '抗震的；耐冲击的'],
  progress: { speak: { round: 1, dueInMinutes: -20 }, spell: waiting, translate: waiting },
};

const PERSPECTIVE: ReviewCardSeed = {
  lemma: 'perspective',
  pos: 'noun',
  meaningZh: '观点；视角',
  examples: ['Living abroad gave him a new perspective on his hometown.'],
  wrongMeanings: ['距离；间隔', '工具；器具', '季节；时节'],
  progress: { speak: { round: 6, dueInMinutes: -10 }, spell: complete, translate: complete },
};

const FLEXIBLE: ReviewCardSeed = {
  lemma: 'flexible',
  pos: 'adjective',
  meaningZh: '灵活的；可弯曲的',
  acceptedForms: ['flexible'],
  examples: ['Thin rubber keeps the gloves flexible in freezing weather.'],
  wrongMeanings: ['脆弱的；易受损的', '坚硬的；刚性的', '沉重的；笨重的'],
  progress: { speak: { round: 1, dueInMinutes: -20 }, spell: complete, translate: complete },
};

const COATING: ReviewCardSeed = {
  lemma: 'coating',
  pos: 'noun',
  meaningZh: '涂层；覆盖层',
  acceptedForms: ['coating', 'coatings'],
  examples: ['A thin coating of wax protects the wooden table from water.'],
  wrongMeanings: ['裂缝；缝隙', '边缘；边界', '支架；底座'],
  progress: { speak: { round: 1, dueInMinutes: -15 }, spell: complete, translate: complete },
};

const ALLOCATE = DEMO_WORDS[1];
const SUSTAIN = DEMO_WORDS[3];
const GRADUALLY = DEMO_WORDS[5];

const DEFAULT_CARDS: readonly ReviewCardSeed[] = [
  { ...RESILIENT, progress: { speak: due, spell: due, translate: due } },
  { ...STICKY, savedMinutesAgo: 30 },
];

function cardDueOnlyIn(
  card: ReviewCardSeed,
  mode: 'speak' | 'spell' | 'translate',
  round: number,
  dueInMinutes: number,
): ReviewCardSeed {
  return {
    ...card,
    progress: {
      speak: mode === 'speak' ? { round, dueInMinutes } : complete,
      spell: mode === 'spell' ? { round, dueInMinutes } : complete,
      translate: mode === 'translate' ? { round, dueInMinutes } : complete,
    },
  };
}

/** A signed-in member who accepted the terms, with `cards`, on the Vocabulary screen. */
async function memberWithSeededCards(
  signInPage: Page,
  role: string,
  testInfo: TestInfo,
  cards: readonly ReviewCardSeed[] = DEFAULT_CARDS,
): Promise<{ page: Page; cardIds: string[] }> {
  const email = testEmail(role, testInfo);
  await ensureClerkUser(email);
  await inviteMember(email);
  const cardIds: string[] = [];
  for (const card of cards) {
    cardIds.push(await seedReviewCard(email, card));
  }
  await signInPage.goto('/sign-in');
  const page = await signInAndOpen(signInPage, email, '/license');
  const accepted = await page.request.post('/api/terms/acceptance', { data: { version: 1 } });
  expect(accepted.status()).toBe(200);
  await page.goto('/vocabulary');
  await expect(page.getByRole('heading', { name: 'Vocabulary', level: 1 })).toBeVisible();
  return { page, cardIds };
}

async function memberWithCards(
  signInPage: Page,
  role: string,
  testInfo: TestInfo,
  cards: readonly ReviewCardSeed[] = DEFAULT_CARDS,
): Promise<Page> {
  const { page } = await memberWithSeededCards(signInPage, role, testInfo, cards);
  return page;
}

const topBar = (page: Page, due: number, fresh: number) =>
  page.getByRole('link', { name: `Vocabulary, ${due} due reviews, ${fresh} new reviews` });

/** The screen that shows. */
const shown = (page: Page) => page.getByRole('main');

const button = (page: Page, name: string) => shown(page).getByRole('button', { name, exact: true });

const option = (page: Page, meaning: string) =>
  shown(page)
    .getByRole('group', { name: 'Options' })
    .getByRole('button', { name: new RegExp(`^${meaning}`) });

async function submitAndSee(page: Page, result: string) {
  await button(page, 'Submit').click();
  await expect(shown(page).getByText(result, { exact: true })).toBeVisible();
}

async function nextIsEmpty(page: Page) {
  await button(page, 'Next').click();
  await expect(shown(page).getByText('No reviews due.')).toBeVisible();
  await expect(shown(page).getByText('Next review in 10 mins.')).toBeVisible();
}

async function close(page: Page) {
  await button(page, 'Close review and return to Vocabulary').click();
  await expect(page.getByRole('heading', { name: 'Vocabulary', level: 1 })).toBeVisible();
}

type PlaybackLocator =
  | { kind: 'card-word'; cardId: string }
  | { kind: 'card-example'; cardId: string; exampleId: string };

type FakeMicStats = {
  getUserMediaCalls: number;
  trackStopCalls: number;
  audioSessionType: string;
  playedAudioCount: number;
};

type FakeAudioStats = {
  activeSrc: string | null;
  playedSrcs: string[];
  pausedSrcs: string[];
  abortedPlaybackRequests: number;
};

type FakeMicWindow = Window & {
  __vextoFakeMicStats?: FakeMicStats;
  __vextoFakeAudioStats?: FakeAudioStats;
  __vextoLastAudio?: HTMLMediaElement | null;
  __vextoPendingFakeGums?: Array<() => void>;
};

type FakeBrowserMicOptions = {
  /** Per-recording peak sample amplitude read by AnalyserNode (defaults to 0.25). */
  sampleValues?: readonly number[];
  /**
   * Simulates browser stream tainting: once a MediaStream has had its AudioContext closed or
   * MediaRecorder stopped, subsequent AnalyserNode reads on that same stream return all zeroes.
   * Defaults to true.
   */
  taintUsedStreams?: boolean;
  /** 1-based getUserMedia call numbers to defer until `resolvePendingFakeGetUserMedia`. */
  deferGetUserMediaCalls?: readonly number[];
};

/**
 * Installs deterministic browser audio APIs (`navigator.audioSession`, `getUserMedia`,
 * `MediaRecorder`, `AudioContext`, `HTMLMediaElement.prototype.play`/`pause`, and playback fetch
 * abort observation) so the real `speak-recorder.ts` audio-session routing, playback suspension,
 * background warm-up, single-use stream consumption, track release, silence classification, and
 * automatic word audio paths run end-to-end.
 */
async function installFakeBrowserMic(
  page: Page,
  payloads: readonly string[],
  options: FakeBrowserMicOptions = {},
): Promise<void> {
  await page.evaluate(
    ({ queue, sampleValues, taintUsedStreams, deferGetUserMediaCalls }) => {
      const scope = window as FakeMicWindow;
      const stats: FakeMicStats = {
        getUserMediaCalls: 0,
        trackStopCalls: 0,
        audioSessionType: 'auto',
        playedAudioCount: 0,
      };
      const audioStats: FakeAudioStats = {
        activeSrc: null,
        playedSrcs: [],
        pausedSrcs: [],
        abortedPlaybackRequests: 0,
      };
      const pendingGums: Array<() => void> = [];
      scope.__vextoFakeMicStats = stats;
      scope.__vextoFakeAudioStats = audioStats;
      scope.__vextoLastAudio = null;
      scope.__vextoPendingFakeGums = pendingGums;
      const activePlayback: { element: HTMLMediaElement | null } = { element: null };
      const playingSrcByElement = new Map<HTMLMediaElement, string>();
      const endedBound = new WeakSet<HTMLMediaElement>();
      const taintedStreams = new WeakSet<MediaStream>();
      const deferredCalls = new Set<number>(deferGetUserMediaCalls);
      let payloadIndex = 0;
      let meterIndex = 0;

      const audioSession = {
        get type() {
          return stats.audioSessionType;
        },
        set type(next: string) {
          stats.audioSessionType = next;
        },
      };

      Object.defineProperty(navigator, 'audioSession', {
        value: audioSession,
        configurable: true,
      });

      const buildStream = (): MediaStream => {
        let readyState: 'live' | 'ended' = 'live';
        const endedListeners = new Set<() => void>();
        const track = {
          kind: 'audio',
          enabled: true,
          muted: false,
          get readyState() {
            return readyState;
          },
          stop() {
            if (readyState === 'ended') {
              return;
            }
            readyState = 'ended';
            stats.trackStopCalls += 1;
            for (const listener of Array.from(endedListeners)) {
              listener();
            }
          },
          addEventListener(type: string, listener: () => void) {
            if (type === 'ended') {
              endedListeners.add(listener);
            }
          },
          removeEventListener(type: string, listener: () => void) {
            if (type === 'ended') {
              endedListeners.delete(listener);
            }
          },
        };
        return { getTracks: () => [track] } as unknown as MediaStream;
      };

      const getUserMedia = () => {
        stats.getUserMediaCalls += 1;
        const callNumber = stats.getUserMediaCalls;
        if (deferredCalls.has(callNumber)) {
          return new Promise<MediaStream>((resolve) => {
            pendingGums.push(() => resolve(buildStream()));
          });
        }
        return Promise.resolve(buildStream());
      };

      Object.defineProperty(navigator, 'mediaDevices', {
        value: { getUserMedia },
        configurable: true,
      });

      HTMLMediaElement.prototype.play = function play(this: HTMLMediaElement) {
        if (this.src) {
          if (!endedBound.has(this)) {
            endedBound.add(this);
            this.addEventListener('ended', () => {
              if (playingSrcByElement.delete(this) && activePlayback.element === this) {
                activePlayback.element = null;
                audioStats.activeSrc = null;
              }
            });
          }
          stats.playedAudioCount += 1;
          audioStats.playedSrcs.push(this.src);
          playingSrcByElement.set(this, this.src);
          scope.__vextoLastAudio = this;
          activePlayback.element = this;
          audioStats.activeSrc = this.src;
        }
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause(this: HTMLMediaElement) {
        const playingSrc = playingSrcByElement.get(this);
        if (playingSrc !== undefined) {
          playingSrcByElement.delete(this);
          audioStats.pausedSrcs.push(playingSrc);
          if (activePlayback.element === this) {
            activePlayback.element = null;
            audioStats.activeSrc = null;
          }
        }
      };

      const originalFetch = window.fetch.bind(window);
      window.fetch = function observedFetch(input: RequestInfo | URL, init?: RequestInit) {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/media/playback') && init?.signal) {
          const onAbort = () => {
            audioStats.abortedPlaybackRequests += 1;
          };
          if (init.signal.aborted) {
            onAbort();
          } else {
            init.signal.addEventListener('abort', onAbort, { once: true });
          }
        }
        return originalFetch(input, init);
      };

      class FakeMediaRecorder {
        static isTypeSupported(mime: string) {
          return mime === 'audio/webm';
        }
        mimeType: string;
        state: 'inactive' | 'recording' = 'inactive';
        private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
        private readonly stream: MediaStream;
        private activePayload = '';

        constructor(stream: MediaStream, options?: { mimeType?: string }) {
          this.stream = stream;
          this.mimeType = options?.mimeType ?? 'audio/webm';
        }

        addEventListener(type: string, listener: (event: unknown) => void) {
          let bucket = this.listeners.get(type);
          if (!bucket) {
            bucket = new Set();
            this.listeners.set(type, bucket);
          }
          bucket.add(listener);
        }

        removeEventListener(type: string, listener: (event: unknown) => void) {
          this.listeners.get(type)?.delete(listener);
        }

        start() {
          this.state = 'recording';
          this.activePayload = queue[Math.min(payloadIndex, queue.length - 1)] ?? 'transcript:word';
          payloadIndex += 1;
        }

        stop() {
          if (this.state === 'inactive') {
            return;
          }
          this.state = 'inactive';
          taintedStreams.add(this.stream);
          const data = new Blob([this.activePayload], { type: this.mimeType });
          for (const listener of Array.from(this.listeners.get('dataavailable') ?? [])) {
            listener({ data });
          }
          for (const listener of Array.from(this.listeners.get('stop') ?? [])) {
            listener({});
          }
        }
      }

      class FakeAudioContext {
        state: 'running' | 'closed' = 'running';
        private readonly connectedStreams = new Set<MediaStream>();

        resume() {
          return Promise.resolve();
        }

        createMediaStreamSource(stream: MediaStream) {
          this.connectedStreams.add(stream);
          const amplitude =
            sampleValues.length > 0
              ? (sampleValues[Math.min(meterIndex, sampleValues.length - 1)] ?? 0.25)
              : 0.25;
          meterIndex += 1;
          return {
            connect(destination: { __attachStream?: (s: MediaStream, value: number) => void }) {
              destination.__attachStream?.(stream, amplitude);
            },
            disconnect() {},
          };
        }

        createAnalyser() {
          let attachedStream: MediaStream | null = null;
          let amplitude = 0.25;
          return {
            fftSize: 2048,
            __attachStream(stream: MediaStream, value: number) {
              attachedStream = stream;
              amplitude = value;
            },
            getFloatTimeDomainData(buffer: Float32Array) {
              const tainted =
                taintUsedStreams && attachedStream !== null && taintedStreams.has(attachedStream);
              buffer.fill(tainted ? 0 : amplitude);
            },
            disconnect() {},
          };
        }

        close() {
          this.state = 'closed';
          for (const stream of this.connectedStreams) {
            taintedStreams.add(stream);
          }
          return Promise.resolve();
        }
      }

      Object.defineProperty(window, 'MediaRecorder', {
        value: FakeMediaRecorder,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(window, 'AudioContext', {
        value: FakeAudioContext,
        configurable: true,
        writable: true,
      });
    },
    {
      queue: payloads,
      sampleValues: options.sampleValues ?? [],
      taintUsedStreams: options.taintUsedStreams ?? true,
      deferGetUserMediaCalls: options.deferGetUserMediaCalls ?? [],
    },
  );
}

async function resolvePendingFakeGetUserMedia(page: Page): Promise<void> {
  await page.evaluate(() => {
    const scope = window as FakeMicWindow;
    const resolve = scope.__vextoPendingFakeGums?.shift();
    if (!resolve) {
      throw new Error('No deferred fake getUserMedia call is pending.');
    }
    resolve();
  });
}

async function readFakeMicStats(page: Page): Promise<FakeMicStats> {
  return page.evaluate(() => {
    const stats = (window as FakeMicWindow).__vextoFakeMicStats;
    if (!stats) {
      throw new Error('Fake browser microphone is not installed.');
    }
    return { ...stats };
  });
}

async function readFakeAudioStats(page: Page): Promise<FakeAudioStats> {
  return page.evaluate(() => {
    const stats = (window as FakeMicWindow).__vextoFakeAudioStats;
    if (!stats) {
      throw new Error('Fake browser audio is not installed.');
    }
    return {
      activeSrc: stats.activeSrc,
      playedSrcs: [...stats.playedSrcs],
      pausedSrcs: [...stats.pausedSrcs],
      abortedPlaybackRequests: stats.abortedPlaybackRequests,
    };
  });
}

async function holdSpeakAndRelease(page: Page, holdMs = 350): Promise<void> {
  const hold = await beginSpeakHold(shown(page));
  await page.waitForTimeout(holdMs);
  await endSpeakHold(hold);
}

async function speakFakeAndSee(page: Page, result: string, holdMs = 350): Promise<void> {
  await holdSpeakAndRelease(page, holdMs);
  await expect(shown(page).getByText(result, { exact: true })).toBeVisible();
}

async function speakScriptedAndSee(page: Page, result: string): Promise<void> {
  await holdAndReleaseSpeak(shown(page));
  await expect(shown(page).getByText(result, { exact: true })).toBeVisible();
}

function parseSpeakMultipart(raw: Buffer | null): {
  operationId: string | null;
  hasAudio: boolean;
} {
  const text = raw?.toString('utf8') ?? '';
  const match = text.match(/name="operationId"[^\r\n]*\r?\n\r?\n([^\r\n]+)/);
  return {
    operationId: match?.[1] ?? null,
    hasAudio: /name="audio"/.test(text),
  };
}

const wordAudioUrl = (cardId: string) => `https://audio.test/word-${cardId}.wav`;
const exampleAudioUrl = (cardId: string, exampleId: string) =>
  `https://audio.test/example-${cardId}-${exampleId}.wav`;
const exampleAudioPattern = (cardId: string) =>
  new RegExp(`^https://audio\\.test/example-${cardId}-`);

async function expectNoExtraAudioUi(page: Page, expectedButtons: readonly string[]): Promise<void> {
  const buttons = await shown(page)
    .getByRole('button')
    .evaluateAll((elements) =>
      elements.map((el) => el.getAttribute('aria-label') ?? el.textContent?.trim() ?? ''),
    );
  expect(buttons).toEqual(expectedButtons);
  await expect(shown(page).getByText("Audio isn't available right now.")).toHaveCount(0);
  await expect(shown(page).getByRole('alert')).toHaveCount(0);
  await expect(page.locator('div[role="status"][aria-live="polite"]')).toBeEmpty();
}

async function expectNoExtraSpeakAudioUi(page: Page): Promise<void> {
  await expectNoExtraAudioUi(page, [
    'Close review and return to Vocabulary',
    'Play the full example',
    'Select words for lookup',
    'Previous example',
    'Next example',
    'Hold to speak',
    'Next',
  ]);
}

async function expectNoExtraSpellAudioUi(page: Page): Promise<void> {
  await expectNoExtraAudioUi(page, [
    'Close review and return to Vocabulary',
    'Play the full example',
    'Select words for lookup',
    'Previous example',
    'Next example',
    'Next',
  ]);
}

type Deferred = { promise: Promise<void>; resolve: () => void };

function deferred(): Deferred {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function playbackJson(url: string) {
  return {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      data: {
        url,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    }),
  };
}

function playbackUnavailable() {
  return {
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({ error: { code: 'UNAVAILABLE', retryable: true } }),
  };
}

/**
 * Holds `/api/media/playback` requests pending until the returned release callback runs so tests
 * verifying manual `Next` navigation never race with the 1.5s fallback auto-advance timer.
 */
async function holdPendingPlayback(page: Page): Promise<() => void> {
  const gate = deferred();
  await page.route('**/api/media/playback', async (route) => {
    await gate.promise;
    await route.abort().catch(() => undefined);
  });
  return gate.resolve;
}

async function stubSilentAudio(page: Page, pattern = 'https://audio.test/**'): Promise<void> {
  const silentAudio = silentWavBuffer();
  await page.route(pattern, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'audio/wav',
      body: silentAudio,
    }),
  );
}

type PlaybackRouteOptions = {
  unavailableWordCardIds?: ReadonlySet<string>;
  unavailableCardIds?: ReadonlySet<string>;
  holdWhen?: (body: PlaybackLocator) => { requested: Deferred; released: Deferred } | null;
};

/**
 * Routes `/api/media/playback` to deterministic test audio URLs, recording every locator and
 * supporting per-card 503 failures and deferred holds for in-flight abort checks.
 */
async function routeTestPlayback(
  page: Page,
  options: PlaybackRouteOptions = {},
): Promise<PlaybackLocator[]> {
  const requests: PlaybackLocator[] = [];
  await page.route('**/api/media/playback', async (route) => {
    const body = route.request().postDataJSON() as PlaybackLocator;
    requests.push(body);
    if (
      options.unavailableCardIds?.has(body.cardId) ||
      (body.kind === 'card-word' && options.unavailableWordCardIds?.has(body.cardId))
    ) {
      await route.fulfill(playbackUnavailable());
      return;
    }
    const url =
      body.kind === 'card-word'
        ? wordAudioUrl(body.cardId)
        : exampleAudioUrl(body.cardId, body.exampleId);
    const held = options.holdWhen?.(body);
    if (held) {
      held.requested.resolve();
      await held.released.promise;
      await route.fulfill(playbackJson(url)).catch(() => undefined);
      return;
    }
    await route.fulfill(playbackJson(url));
  });
  await stubSilentAudio(page);
  return requests;
}

async function captureNextReviewQuestion<T>(page: Page, trigger: () => Promise<void>): Promise<T> {
  const responsePromise = page.waitForResponse(
    (response) =>
      response.url().includes('/api/review/next') &&
      response.request().method() === 'GET' &&
      response.status() === 200,
  );
  await trigger();
  const payload = (await (await responsePromise).json()) as {
    data: { question: T | null };
  };
  if (!payload.data.question) {
    throw new Error('Expected a review question from /api/review/next.');
  }
  return payload.data.question;
}

async function expectActiveAudio(page: Page, expected: string | RegExp | null): Promise<void> {
  const poll = expect.poll(async () => (await readFakeAudioStats(page)).activeSrc);
  if (expected instanceof RegExp) {
    await poll.toMatch(expected);
  } else {
    await poll.toBe(expected);
  }
}

async function expectWordThenExampleAutoAdvance(
  page: Page,
  cardId: string,
  expectedExample: string | RegExp,
  nextText: string,
): Promise<void> {
  await expectActiveAudio(page, wordAudioUrl(cardId));
  await finishLastAudioPlayback(page);
  await expectActiveAudio(page, expectedExample);
  await finishLastAudioPlayback(page);
  await expect(shown(page).getByText(nextText, { exact: true })).toBeVisible();
  expect((await readFakeAudioStats(page)).activeSrc).toBeNull();
}

async function expectInterruptedAdvance(
  page: Page,
  cardId: string,
  playbackRequests: readonly PlaybackLocator[],
  interrupt: () => Promise<void>,
  nextMeaningZh: string,
): Promise<void> {
  await expectActiveAudio(page, wordAudioUrl(cardId));
  await interrupt();
  await expect(shown(page).getByText(nextMeaningZh, { exact: true })).toBeVisible();
  expect((await readFakeAudioStats(page)).activeSrc).toBeNull();
  expect((await readFakeAudioStats(page)).pausedSrcs).toContain(wordAudioUrl(cardId));
  expect(
    playbackRequests.some(
      (request) => request.kind === 'card-example' && request.cardId === cardId,
    ),
  ).toBe(false);
}

async function expectPlayExampleCancelsAutoAdvance(
  page: Page,
  cardId: string,
  meaningZh: string,
  resultText: string,
  nextMeaningZh: string,
): Promise<void> {
  await expectActiveAudio(page, wordAudioUrl(cardId));
  await shown(page).getByRole('button', { name: 'Play the full example' }).click();
  await expectActiveAudio(page, exampleAudioPattern(cardId));
  expect((await readFakeAudioStats(page)).pausedSrcs).toContain(wordAudioUrl(cardId));
  await finishLastAudioPlayback(page);
  await page.waitForTimeout(600);
  await expect(shown(page).getByText(meaningZh, { exact: true })).toBeVisible();
  await expect(shown(page).getByText(resultText, { exact: true })).toBeVisible();
  await button(page, 'Next').click();
  await expect(shown(page).getByText(nextMeaningZh, { exact: true })).toBeVisible();
}

async function expectInteractionCancelsAutoAdvance(
  page: Page,
  cardId: string,
  playbackRequests: readonly PlaybackLocator[],
  meaningZh: string,
  resultText: string,
  interact: () => Promise<void>,
  nextMeaningZh: string,
): Promise<void> {
  await expectActiveAudio(page, wordAudioUrl(cardId));
  await interact();
  expect((await readFakeAudioStats(page)).activeSrc).toBeNull();
  expect((await readFakeAudioStats(page)).pausedSrcs).toContain(wordAudioUrl(cardId));
  await page.waitForTimeout(600);
  await expect(shown(page).getByText(meaningZh, { exact: true })).toBeVisible();
  await expect(shown(page).getByText(resultText, { exact: true })).toBeVisible();
  expect(
    playbackRequests.some(
      (request) => request.kind === 'card-example' && request.cardId === cardId,
    ),
  ).toBe(false);
  await button(page, 'Next').click();
  await expect(shown(page).getByText(nextMeaningZh, { exact: true })).toBeVisible();
}

async function expectWordFailureSkipsToExample(
  page: Page,
  cardId: string,
  playbackRequests: readonly PlaybackLocator[],
  checkUi: () => Promise<void>,
  nextMeaningZh: string,
): Promise<void> {
  await expectActiveAudio(page, exampleAudioPattern(cardId));
  expect(
    playbackRequests.some((request) => request.kind === 'card-word' && request.cardId === cardId),
  ).toBe(true);
  await checkUi();
  await finishLastAudioPlayback(page);
  await expect(shown(page).getByText(nextMeaningZh, { exact: true })).toBeVisible();
}

async function expectBothFailuresFallbackAdvance(
  page: Page,
  cardId: string,
  playbackRequests: readonly PlaybackLocator[],
  checkUi: () => Promise<void>,
  nextMeaningZh: string,
): Promise<void> {
  await expect
    .poll(
      () =>
        playbackRequests
          .filter((request) => request.cardId === cardId)
          .map((request) => request.kind),
      { intervals: [50] },
    )
    .toEqual(['card-word', 'card-example']);
  const failedAt = performance.now();
  await checkUi();
  expect((await readFakeAudioStats(page)).activeSrc).toBeNull();
  await expect(shown(page).getByText(nextMeaningZh, { exact: true })).toBeVisible();
  expect(performance.now() - failedAt).toBeGreaterThanOrEqual(1100);
}

async function expectCloseStopsActivePlayback(
  page: Page,
  cardId: string,
  playbackRequests: readonly PlaybackLocator[],
): Promise<void> {
  await expectActiveAudio(page, wordAudioUrl(cardId));
  await close(page);
  expect((await readFakeAudioStats(page)).activeSrc).toBeNull();
  expect((await readFakeAudioStats(page)).pausedSrcs).toContain(wordAudioUrl(cardId));
  await page.waitForTimeout(400);
  await expect(page.getByRole('heading', { name: 'Vocabulary', level: 1 })).toBeVisible();
  expect(
    playbackRequests.some(
      (request) => request.kind === 'card-example' && request.cardId === cardId,
    ),
  ).toBe(false);
}

async function expectCloseAbortsInFlightPlayback(
  page: Page,
  requested: Deferred,
  released: Deferred,
  submitAndVerify: () => Promise<void>,
): Promise<void> {
  const playedBefore = (await readFakeMicStats(page)).playedAudioCount;
  const abortedBefore = (await readFakeAudioStats(page)).abortedPlaybackRequests;
  await submitAndVerify();
  await requested.promise;
  expect((await readFakeAudioStats(page)).abortedPlaybackRequests).toBe(abortedBefore);
  await close(page);
  await expect
    .poll(async () => (await readFakeAudioStats(page)).abortedPlaybackRequests)
    .toBe(abortedBefore + 1);
  released.resolve();
  await page.waitForTimeout(100);
  expect((await readFakeMicStats(page)).playedAudioCount).toBe(playedBefore);
  expect((await readFakeAudioStats(page)).activeSrc).toBeNull();
}

/**
 * Builds a minimal valid 16-bit mono PCM WAV buffer of silence for stubbed media URLs.
 * Serving a decodable audio payload keeps the browser `<audio>` element from firing a network or
 * decode `error` event while `HTMLMediaElement.prototype.play` is stubbed, so playback stays
 * active until `finishLastAudioPlayback` explicitly dispatches `ended`.
 */
function silentWavBuffer(): Buffer {
  const sampleRate = 44_100;
  const channels = 1;
  const bitsPerSample = 16;
  const samples = 441;
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const dataSize = samples * blockAlign;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

async function finishLastAudioPlayback(page: Page): Promise<void> {
  await page.evaluate(() => {
    const audio = (window as FakeMicWindow).__vextoLastAudio;
    if (!audio) {
      throw new Error('No fake audio playback is active.');
    }
    audio.dispatchEvent(new Event('ended'));
  });
}

async function setPageVisibility(page: Page, state: 'hidden' | 'visible'): Promise<void> {
  await page.evaluate((next) => {
    Object.defineProperty(document, 'visibilityState', {
      value: next,
      configurable: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

test('a member spells a word right and one wrong, and goes back to Vocabulary', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberWithCards(signInPage, 'review-spell', testInfo);
  await expect(topBar(page, 3, 3)).toBeVisible();

  const releasePlayback = await holdPendingPlayback(page);
  try {
    await page.getByRole('button', { name: 'Spell, 1 due, 1 new' }).click();
    await expect(page.getByRole('heading', { name: 'Spell', level: 1 })).toBeVisible();
    await expect(shown(page).getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();
    await expect(shown(page).getByText('Round 3')).toBeVisible();
    await expect(shown(page).getByRole('img', { name: 'Hidden word' })).toHaveCount(1);
    const answer = shown(page).getByRole('textbox', { name: 'Your answer' });
    await answer.fill('Resilient');
    // Keyboard flow in Spell: Enter submits the answer and a second Enter advances to Next.
    await page.keyboard.press('Enter');
    await expect(
      shown(page).getByText('Correct · Next review in 4 days', { exact: true }),
    ).toBeVisible();
    await expect(topBar(page, 2, 3)).toBeVisible();

    await page.keyboard.press('Enter');
    await expect(shown(page).getByText(STICKY.meaningZh, { exact: true })).toBeVisible();
    await expect(shown(page).getByText('Round 1')).toBeVisible();
    await answer.fill('stiky');
    await submitAndSee(page, 'sticky · Try again in 10 mins');
    await expect(topBar(page, 2, 2)).toBeVisible();
    await nextIsEmpty(page);

    await close(page);
    await expect(page.getByRole('button', { name: 'Spell, 0 due, 0 new' })).toBeFocused();
    await expect(page.getByRole('group', { name: 'Spell, Round 4, 4 days' })).toBeVisible();
  } finally {
    releasePlayback();
  }
});

test('a member chooses a wrong meaning and a right one, and goes back to Vocabulary', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberWithCards(signInPage, 'review-translate', testInfo);

  await page.getByRole('button', { name: 'Translate, 1 due, 1 new' }).click();
  await expect(page.getByRole('heading', { name: 'Translate', level: 1 })).toBeVisible();
  await expect(shown(page).getByText('Round 3')).toBeVisible();
  // Keyboard flow in Translate: digit 1–4 submits immediately; Enter advances Next.
  const optionButtons = shown(page).getByRole('group', { name: 'Options' }).getByRole('button');
  const labels = await optionButtons.allTextContents();
  const wrongIndex = labels.findIndex((text) => text.startsWith(RESILIENT.wrongMeanings[0]));
  expect(wrongIndex).toBeGreaterThanOrEqual(0);
  await page.keyboard.press(String(wrongIndex + 1));
  await expect(
    shown(page).getByText(`${RESILIENT.meaningZh} · Try again in 10 mins`, { exact: true }),
  ).toBeVisible();
  const wrongState = await option(page, RESILIENT.wrongMeanings[0]).evaluate((element) => ({
    pressed: element.getAttribute('aria-pressed'),
    disabled: (element as HTMLButtonElement).disabled,
  }));
  expect(wrongState).toEqual({ pressed: 'true', disabled: true });

  await page.keyboard.press('Enter');
  await expect(shown(page).getByText('Round 1')).toBeVisible();
  await expect(topBar(page, 2, 3)).toBeVisible();
  await option(page, STICKY.meaningZh).click();
  await expect(
    shown(page).getByText('Correct · Next review in 1 day', { exact: true }),
  ).toBeVisible();
  await expect(topBar(page, 2, 2)).toBeVisible();
  await expect(shown(page).getByText('No reviews due.')).toBeVisible();
  await expect(shown(page).getByText('Next review in 10 mins.')).toBeVisible();

  await close(page);
  await expect(page.getByRole('button', { name: 'Translate, 0 due, 0 new' })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Spell, 1 due, 1 new' })).toBeVisible();
});

type TranslateSubmitBody = {
  operationId: string;
  cardId: string;
  mode: string;
  answer: { optionId: string | null };
};

async function expectEmptyTranslateOptionsUnmarked(page: Page): Promise<void> {
  const optionsGroup = shown(page).getByRole('group', { name: 'Options' });
  await expect(optionsGroup.locator('[data-icon="x"]')).toHaveCount(0);
  const optionsState = await optionsGroup.getByRole('button').evaluateAll((elements) =>
    elements.map((element) => ({
      disabled: (element as HTMLButtonElement).disabled,
      pressed: element.getAttribute('aria-pressed'),
      hasDanger: element.className.includes('danger'),
    })),
  );
  expect(optionsState).toHaveLength(4);
  expect(
    optionsState.every((item) => item.disabled && item.pressed === 'false' && !item.hasDanger),
  ).toBe(true);
}

async function expectTranslateCancelAutoAdvance(
  page: Page,
  card: ReviewCardSeed,
  interact: () => Promise<void>,
  advance: () => Promise<void>,
  nextLemma: string,
): Promise<void> {
  await option(page, card.wrongMeanings[0]).click();
  const resultText = `${card.meaningZh} · Try again in 10 mins`;
  await expect(shown(page).getByText(resultText, { exact: true })).toBeVisible();
  await interact();
  await page.waitForTimeout(1700);
  await expect(shown(page).locator('p[lang="en"]')).toHaveText(card.lemma);
  await expect(shown(page).getByText(resultText, { exact: true })).toBeVisible();
  await advance();
  await expect(shown(page).locator('p[lang="en"]')).toHaveText(nextLemma);
}

test('Translate submits options immediately, supports empty submit, timed auto-advance without audio, cancels on interaction or close, and retries 503/offline cleanly', async ({
  page: signInPage,
}, testInfo) => {
  const { page } = await memberWithSeededCards(signInPage, 'review-translate-flow', testInfo, [
    cardDueOnlyIn(RESILIENT, 'translate', 2, -100),
    cardDueOnlyIn(CURRANT, 'translate', 1, -90),
    cardDueOnlyIn(STICKY, 'translate', 1, -80),
    cardDueOnlyIn(PERSPECTIVE, 'translate', 6, -70),
    cardDueOnlyIn(ALLOCATE, 'translate', 1, -60),
    cardDueOnlyIn(FLEXIBLE, 'translate', 1, -50),
    cardDueOnlyIn(COATING, 'translate', 1, -40),
    cardDueOnlyIn(SUSTAIN, 'translate', 1, -30),
    cardDueOnlyIn(GRADUALLY, 'translate', 1, -20),
  ]);

  let playbackRequestCount = 0;
  let nextReviewRequestCount = 0;
  page.on('request', (request) => {
    const url = request.url();
    if (url.includes('/api/media/playback') && request.method() === 'POST') {
      playbackRequestCount += 1;
    }
    if (url.includes('/api/review/next') && request.method() === 'GET') {
      nextReviewRequestCount += 1;
    }
  });

  const submitRequests: TranslateSubmitBody[] = [];
  let nextSubmitAction: 'continue' | '503' | 'offline' = 'continue';
  let holdSubmit: Promise<void> | null = null;
  await page.route('**/api/review/submit', async (route) => {
    submitRequests.push(route.request().postDataJSON() as TranslateSubmitBody);
    if (holdSubmit) {
      const gate = holdSubmit;
      holdSubmit = null;
      await gate;
    }
    const action = nextSubmitAction;
    if (action === '503') {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'UNAVAILABLE',
            message: 'Temporary error',
            retryable: true,
            requestId: 'req_translate_503',
          },
        }),
      });
      return;
    }
    if (action === 'offline') {
      await route.abort('internetdisconnected');
      return;
    }
    await route.continue();
  });

  const toastViewport = page.locator('div[role="status"][aria-live="polite"]');

  await page.getByRole('button', { name: 'Translate, 9 due, 0 new' }).click();
  await expect(page.getByRole('heading', { name: 'Translate', level: 1 })).toBeVisible();
  await expect(shown(page).locator('p[lang="en"]')).toHaveText(RESILIENT.lemma);

  // 1. Clicking an option immediately submits, locks options, updates counts, and auto-advances after ~800 ms.
  let releaseSubmit: () => void = () => undefined;
  holdSubmit = new Promise<void>((resolve) => {
    releaseSubmit = resolve;
  });
  try {
    await option(page, RESILIENT.meaningZh).click();
    await expect.poll(() => submitRequests.length).toBe(1);
    await expect(option(page, RESILIENT.meaningZh)).toHaveAttribute('aria-pressed', 'true');
    await expect(option(page, RESILIENT.meaningZh)).toBeDisabled();
  } finally {
    releaseSubmit();
  }
  const correctSubmittedAt = performance.now();
  await expect(
    shown(page).getByText('Correct · Next review in 4 days', { exact: true }),
  ).toBeVisible();
  await expect(topBar(page, 8, 0)).toBeVisible();
  await expect(shown(page).locator('p[lang="en"]')).toHaveText(CURRANT.lemma);
  expect(performance.now() - correctSubmittedAt).toBeGreaterThanOrEqual(650);

  // 2. Empty submit via Submit button judges incorrect without toast or red option marks, then auto-advances after ~1500 ms.
  const emptyButtonSubmittedAt = performance.now();
  await button(page, 'Submit').click();
  await expect(
    shown(page).getByText(`${CURRANT.meaningZh} · Try again in 10 mins`, { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Select an option.')).toHaveCount(0);
  await expect(toastViewport).toBeEmpty();
  await expectEmptyTranslateOptionsUnmarked(page);
  await expect(topBar(page, 7, 0)).toBeVisible();
  await expect(shown(page).locator('p[lang="en"]')).toHaveText(STICKY.lemma);
  expect(performance.now() - emptyButtonSubmittedAt).toBeGreaterThanOrEqual(1300);

  // 3. Switching examples (ArrowRight) during the auto-advance wait cancels auto-advance until pressing Enter.
  await expect(shown(page).getByText('1 / 2')).toBeVisible();
  await expectTranslateCancelAutoAdvance(
    page,
    STICKY,
    async () => {
      await page.keyboard.press('ArrowRight');
      await expect(shown(page).getByText('2 / 2')).toBeVisible();
    },
    () => page.keyboard.press('Enter'),
    PERSPECTIVE.lemma,
  );

  // 4. Opening Select words (w) during the auto-advance wait cancels auto-advance until clicking Next.
  await expectTranslateCancelAutoAdvance(
    page,
    PERSPECTIVE,
    async () => {
      await page.keyboard.press('w');
      await expect(page.getByRole('dialog', { name: 'Select words' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog', { name: 'Select words' })).toHaveCount(0);
    },
    () => button(page, 'Next').click(),
    ALLOCATE.lemma,
  );

  // 5. Clicking a word in the example to look up cancels auto-advance until clicking Next.
  await expectTranslateCancelAutoAdvance(
    page,
    ALLOCATE,
    async () => {
      await shown(page).locator('[data-word-start]', { hasText: 'school' }).click();
      const closeSheet = page.getByRole('button', { name: 'Close this explanation' });
      await expect(closeSheet).toBeVisible();
      await closeSheet.click();
      await expect(closeSheet).toHaveCount(0);
    },
    () => button(page, 'Next').click(),
    FLEXIBLE.lemma,
  );

  // 6. 503 failure does not auto-advance, unlocks options keeping the failed choice pressed, shows
  // retryable toast; clicking a new option sends a new operationId, and toast Retry resends the same one.
  await expect(topBar(page, 4, 0)).toBeVisible();
  const submitsBefore503 = submitRequests.length;
  nextSubmitAction = '503';
  await option(page, FLEXIBLE.wrongMeanings[0]).click();
  await expect.poll(() => submitRequests.length).toBe(submitsBefore503 + 1);
  await expect(toastViewport.getByText("Couldn't save your answer.")).toBeVisible();
  await expect(toastViewport.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
  await expect(option(page, FLEXIBLE.wrongMeanings[0])).toBeEnabled();
  await expect(option(page, FLEXIBLE.wrongMeanings[0])).toHaveAttribute('aria-pressed', 'true');
  await expect(topBar(page, 4, 0)).toBeVisible();
  await page.waitForTimeout(1700);
  await expect(shown(page).locator('p[lang="en"]')).toHaveText(FLEXIBLE.lemma);
  const first503 = submitRequests.at(-1)!;

  await option(page, FLEXIBLE.meaningZh).click();
  await expect.poll(() => submitRequests.length).toBe(submitsBefore503 + 2);
  await expect(option(page, FLEXIBLE.meaningZh)).toBeEnabled();
  await expect(option(page, FLEXIBLE.meaningZh)).toHaveAttribute('aria-pressed', 'true');
  await expect(option(page, FLEXIBLE.wrongMeanings[0])).toHaveAttribute('aria-pressed', 'false');
  await expect(toastViewport.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
  const second503 = submitRequests.at(-1)!;
  expect(second503.operationId).not.toBe(first503.operationId);
  expect(second503.answer.optionId).not.toBe(first503.answer.optionId);

  nextSubmitAction = 'continue';
  await toastViewport.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.poll(() => submitRequests.length).toBe(submitsBefore503 + 3);
  const retried503 = submitRequests.at(-1)!;
  expect(retried503.operationId).toBe(second503.operationId);
  expect(retried503.answer.optionId).toBe(second503.answer.optionId);
  await expect(
    shown(page).getByText('Correct · Next review in 2 days', { exact: true }),
  ).toBeVisible();
  await expect(shown(page).locator('p[lang="en"]')).toHaveText(COATING.lemma);

  // 7. Offline (NO_RESPONSE) locks options, shows offline row + Retry without auto-advancing;
  // pressing Enter resends the same operationId and succeeds.
  await expect(topBar(page, 3, 0)).toBeVisible();
  const submitsBeforeOffline = submitRequests.length;
  nextSubmitAction = 'offline';
  await option(page, COATING.meaningZh).click();
  await expect.poll(() => submitRequests.length).toBe(submitsBeforeOffline + 1);
  await expect(
    shown(page).getByText('Not saved. Reconnect to check the result.', { exact: true }),
  ).toBeVisible();
  await expect(button(page, 'Retry')).toBeEnabled();
  await expect(option(page, COATING.meaningZh)).toBeDisabled();
  await expect(option(page, COATING.meaningZh)).toHaveAttribute('aria-pressed', 'true');
  await expect(topBar(page, 3, 0)).toBeVisible();
  await page.waitForTimeout(1700);
  await expect(shown(page).locator('p[lang="en"]')).toHaveText(COATING.lemma);
  const offlineSubmit = submitRequests.at(-1)!;

  nextSubmitAction = 'continue';
  await page.keyboard.press('Enter');
  await expect.poll(() => submitRequests.length).toBe(submitsBeforeOffline + 2);
  const retriedOffline = submitRequests.at(-1)!;
  expect(retriedOffline.operationId).toBe(offlineSubmit.operationId);
  expect(retriedOffline.answer.optionId).toBe(offlineSubmit.answer.optionId);
  await expect(
    shown(page).getByText('Correct · Next review in 2 days', { exact: true }),
  ).toBeVisible();
  await expect(shown(page).locator('p[lang="en"]')).toHaveText(SUSTAIN.lemma);

  // 8. Closing Translate while the auto-advance timer is pending cancels it without a stale /api/review/next.
  await option(page, SUSTAIN.wrongMeanings[0]).click();
  await expect(
    shown(page).getByText(`${SUSTAIN.meaningZh} · Try again in 10 mins`, { exact: true }),
  ).toBeVisible();
  const nextRequestsBeforeClose = nextReviewRequestCount;
  await close(page);
  await page.waitForTimeout(1700);
  await expect(page.getByRole('heading', { name: 'Vocabulary', level: 1 })).toBeVisible();
  expect(nextReviewRequestCount).toBe(nextRequestsBeforeClose);

  // 9. Re-entering on the last card, empty submit via Enter judges incorrect without red marks and
  // auto-advances after ~1500 ms to No reviews due.
  await page.getByRole('button', { name: 'Translate, 1 due, 0 new' }).click();
  await expect(page.getByRole('heading', { name: 'Translate', level: 1 })).toBeVisible();
  await expect(shown(page).locator('p[lang="en"]')).toHaveText(GRADUALLY.lemma);

  const emptyEnterSubmittedAt = performance.now();
  await page.keyboard.press('Enter');
  await expect(
    shown(page).getByText(`${GRADUALLY.meaningZh} · Try again in 10 mins`, { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Select an option.')).toHaveCount(0);
  await expect(toastViewport).toBeEmpty();
  await expectEmptyTranslateOptionsUnmarked(page);
  await expect(topBar(page, 0, 0)).toBeVisible();
  await expect(shown(page).getByText('No reviews due.')).toBeVisible();
  await expect(shown(page).getByText('Next review in 10 mins.')).toBeVisible();
  expect(performance.now() - emptyEnterSubmittedAt).toBeGreaterThanOrEqual(1300);

  expect(playbackRequestCount).toBe(0);
});

test('a member speaks exact, homophone, invalid, wrong and archiving words, then goes back to Vocabulary', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberWithCards(signInPage, 'review-speak', testInfo, [
    { ...RESILIENT, progress: { speak: due, spell: due, translate: due } },
    CURRANT,
    PHISHING_RESISTANT,
    PERSPECTIVE,
    { ...STICKY, savedMinutesAgo: 10, progress: { spell: waiting, translate: waiting } },
  ]);
  await expect(topBar(page, 6, 1)).toBeVisible();

  const releasePlayback = await holdPendingPlayback(page);
  try {
    await page.getByRole('button', { name: 'Speak, 4 due, 1 new' }).click();
    await expect(page.getByRole('heading', { name: 'Speak', level: 1 })).toBeVisible();
    await expect(shown(page).getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();
    await expect(shown(page).getByText('adjective', { exact: true })).toBeVisible();
    await expect(shown(page).getByRole('button', { name: 'Play the full example' })).toBeVisible();
    await expect(shown(page).getByText('Round 3')).toBeVisible();
    const promptText = (await shown(page).textContent()) ?? '';
    expect(promptText.toLowerCase()).not.toContain('resilient');
    expect(promptText).not.toContain(RESILIENT.examples[0]);
    expect(promptText).not.toContain(RESILIENT.examples[1]);

    await installSpeakRecorder(page, [
      { kind: 'clip', payload: 'transcript-blank', durationSeconds: 1.2 },
      { kind: 'clip', payload: 'transcript:Resilient.', durationSeconds: 1.8 },
      { kind: 'clip', payload: 'transcript:Current.', durationSeconds: 1.8 },
      { kind: 'clip', payload: 'transcript:Fishing resistant.', durationSeconds: 1.8 },
      { kind: 'clip', payload: 'transcript:perspective', durationSeconds: 1.8 },
      { kind: 'clip', payload: 'transcript:ship', durationSeconds: 1.8 },
    ]);

    await speakScriptedAndSee(page, "Couldn't hear a word. Try again.");
    await expect(topBar(page, 6, 1)).toBeVisible();
    await expect(button(page, 'Hold to speak')).toBeEnabled();
    await expect(button(page, 'Submit')).toBeEnabled();
    await expect(shown(page).getByText(/Recorded ·/)).toHaveCount(0);

    await speakScriptedAndSee(page, 'Correct · resilient · Next review in 4 days');
    await expect(topBar(page, 5, 1)).toBeVisible();
    await expect(button(page, 'Hold to speak')).toBeDisabled();

    await button(page, 'Next').click();
    await expect(shown(page).getByText(CURRANT.meaningZh, { exact: true })).toBeVisible();
    await expect(shown(page).getByText('Round 2')).toBeVisible();
    await speakScriptedAndSee(page, 'Correct · currant · Next review in 2 days');
    await expect(topBar(page, 4, 1)).toBeVisible();

    await button(page, 'Next').click();
    await expect(
      shown(page).getByText(PHISHING_RESISTANT.meaningZh, { exact: true }),
    ).toBeVisible();
    await expect(shown(page).getByText('Round 2')).toBeVisible();
    await speakScriptedAndSee(page, 'Correct · phishing-resistant · Next review in 2 days');
    await expect(topBar(page, 3, 1)).toBeVisible();

    await button(page, 'Next').click();
    await expect(shown(page).getByText(PERSPECTIVE.meaningZh, { exact: true })).toBeVisible();
    await expect(shown(page).getByText('Round 7')).toBeVisible();
    await speakScriptedAndSee(page, 'Correct · perspective · Complete');
    await expect(topBar(page, 2, 1)).toBeVisible();

    await button(page, 'Next').click();
    await expect(shown(page).getByText(STICKY.meaningZh, { exact: true })).toBeVisible();
    await expect(shown(page).getByText('Round 1')).toBeVisible();
    await speakScriptedAndSee(page, 'sticky · Try again in 10 mins');
    await expect(topBar(page, 2, 0)).toBeVisible();
    await nextIsEmpty(page);

    await close(page);
    await expect(page.getByRole('button', { name: 'Speak, 0 due, 0 new' })).toBeFocused();
    await page
      .getByRole('tablist', { name: 'Word state' })
      .getByRole('tab', { name: 'Archived', exact: true })
      .click();
    await expect(page.getByText('1 word', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'perspective', exact: true })).toBeVisible();
  } finally {
    releasePlayback();
  }
});

test('Speak shows blanked examples with lookup, restores full examples after correct and incorrect, and keeps them blanked when invalid', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberWithCards(signInPage, 'review-speak-blank', testInfo, [
    { ...RESILIENT, progress: { speak: due, spell: due, translate: due } },
    CURRANT,
  ]);
  const releasePlayback = await holdPendingPlayback(page);
  const lookupBodies: string[] = [];
  await page.route('**/api/lookups', async (route) => {
    lookupBodies.push(route.request().postData() ?? '');
    await route.fallback();
  });
  try {
    const first = await captureNextReviewQuestion<{
      cardId: string;
      examples: { id: string; segments: unknown[] }[];
    }>(page, () => page.getByRole('button', { name: /^Speak, 2 due/ }).click());
    expect(first.examples).toHaveLength(2);
    await expect(shown(page).getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();

    // 1. The prompt shows the blanked example, Play example and Select words, and leaks nothing.
    await expect(shown(page).getByRole('button', { name: 'Play the full example' })).toBeVisible();
    await expect(button(page, 'Select words for lookup')).toBeVisible();
    await expect(shown(page).getByRole('img', { name: 'Hidden word' })).toHaveCount(1);
    await expect(shown(page).getByText('1 / 2')).toBeVisible();
    const promptText = ((await shown(page).textContent()) ?? '').toLowerCase();
    expect(promptText).not.toContain('resilient');
    expect(promptText).toContain('city can adapt to unexpected challenges');

    // 2. A word beside the blank opens a lookup with the speak-example context.
    await shown(page).locator('[data-word-start]', { hasText: 'city' }).click();
    const closeSheet = page.getByRole('button', { name: 'Close this explanation' });
    await expect(closeSheet).toBeVisible();
    expect(lookupBodies.some((body) => body.includes('speak-example'))).toBe(true);
    await closeSheet.click();
    await expect(closeSheet).toHaveCount(0);

    await installSpeakRecorder(page, [
      { kind: 'clip', payload: 'transcript-blank', durationSeconds: 1.2 },
      { kind: 'clip', payload: 'transcript:Resilient.', durationSeconds: 1.8 },
      { kind: 'clip', payload: 'transcript:Wrong.', durationSeconds: 1.8 },
    ]);

    // 3. Invalid keeps the example blanked and returns no examples.
    const invalid = await captureVerdict(page, '/api/review/speak', () =>
      holdAndReleaseSpeak(shown(page)),
    );
    expect(invalid.result).toBe('invalid');
    expect(invalid.examples).toBeUndefined();
    await expect(shown(page).getByRole('img', { name: 'Hidden word' })).toHaveCount(1);

    // 4. Correct restores the full examples, for the shown one and the other one.
    const correct = await captureVerdict(page, '/api/review/speak', () =>
      holdAndReleaseSpeak(shown(page)),
    );
    expect(correct.result).toBe('correct');
    expect(correct.examples?.map((example) => example.id)).toEqual(
      first.examples.map((example) => example.id),
    );
    expect(correct.examples?.map((example) => example.text)).toEqual(RESILIENT.examples);
    await expect(shown(page).getByRole('img', { name: 'Hidden word' })).toHaveCount(0);
    await expect(shown(page).getByText(RESILIENT.examples[0], { exact: true })).toBeVisible();
    await button(page, 'Next example').click();
    await expect(shown(page).getByText(RESILIENT.examples[1], { exact: true })).toBeVisible();

    // 5. Incorrect restores the full example as well.
    await button(page, 'Next').click();
    await expect(shown(page).getByText(CURRANT.meaningZh, { exact: true })).toBeVisible();
    await expect(shown(page).getByRole('img', { name: 'Hidden word' })).toHaveCount(1);
    const incorrect = await captureVerdict(page, '/api/review/speak', () =>
      holdAndReleaseSpeak(shown(page)),
    );
    expect(incorrect.result).toBe('incorrect');
    expect(incorrect.examples?.map((example) => example.text)).toEqual(CURRANT.examples);
    await expect(shown(page).getByRole('img', { name: 'Hidden word' })).toHaveCount(0);
    await expect(shown(page).getByText(CURRANT.examples[0], { exact: true })).toBeVisible();
  } finally {
    releasePlayback();
  }
});
test('Speak keeps playback audioSession until post-playback warm-up or hold, suspends on playback and answer, and releases on hide and close', async ({
  page: signInPage,
}, testInfo) => {
  const {
    page,
    cardIds: [resilientId],
  } = await memberWithSeededCards(signInPage, 'review-speak-mic-lifecycle', testInfo, [
    { ...RESILIENT, progress: { speak: due, spell: complete, translate: complete } },
    CURRANT,
    cardDueOnlyIn(STICKY, 'speak', 1, -10),
  ]);
  const exampleAudioUrl = 'https://audio.test/example.wav';
  const wordAudioUrl = 'https://audio.test/word.wav';
  const playbackRequests: PlaybackLocator[] = [];
  await page.route('**/api/media/playback', (route) => {
    const body = route.request().postDataJSON() as PlaybackLocator;
    playbackRequests.push(body);
    return route.fulfill(playbackJson(body.kind === 'card-word' ? wordAudioUrl : exampleAudioUrl));
  });
  await stubSilentAudio(page);
  await installFakeBrowserMic(page, [
    'transcript:cancelled',
    'transcript:Resilient.',
    'transcript:Current.',
  ]);

  // Entering Speak sets playback routing without opening the microphone.
  await page.getByRole('button', { name: 'Speak, 3 due, 0 new' }).click();
  await expect(page.getByRole('heading', { name: 'Speak', level: 1 })).toBeVisible();
  await expect(button(page, 'Hold to speak')).toBeEnabled();
  await expect
    .poll(() => readFakeMicStats(page))
    .toEqual({
      getUserMediaCalls: 0,
      trackStopCalls: 0,
      audioSessionType: 'playback',
      playedAudioCount: 0,
    });

  // Playing the example keeps playback routing; ending it warms one untouched stream while Hold stays enabled.
  await shown(page).getByRole('button', { name: 'Play the full example' }).click();
  await expect
    .poll(() => readFakeMicStats(page))
    .toEqual({
      getUserMediaCalls: 0,
      trackStopCalls: 0,
      audioSessionType: 'playback',
      playedAudioCount: 1,
    });
  await finishLastAudioPlayback(page);
  await expect
    .poll(() => readFakeMicStats(page))
    .toEqual({
      getUserMediaCalls: 1,
      trackStopCalls: 0,
      audioSessionType: 'auto',
      playedAudioCount: 1,
    });
  await expect(button(page, 'Hold to speak')).toBeEnabled();

  // First hold consumes the pre-warmed stream without another getUserMedia call and stops its track on cancel.
  const firstHold = await beginSpeakHold(shown(page));
  expect((await readFakeMicStats(page)).getUserMediaCalls).toBe(1);
  await dragSpeakHoldOutside(firstHold);
  await cancelSpeakHold(firstHold);
  await expect(button(page, 'Hold to speak')).toBeEnabled();
  await expect
    .poll(() => readFakeMicStats(page))
    .toEqual({
      getUserMediaCalls: 1,
      trackStopCalls: 1,
      audioSessionType: 'playback',
      playedAudioCount: 1,
    });

  // Second hold acquires a fresh stream, auto-submits on release, releases its track, restores
  // playback routing, and auto-plays word audio -> example audio -> auto-advances without warming.
  await speakFakeAndSee(page, 'Correct · resilient · Next review in 4 days');
  await expect
    .poll(() => readFakeMicStats(page))
    .toEqual({
      getUserMediaCalls: 2,
      trackStopCalls: 2,
      audioSessionType: 'playback',
      playedAudioCount: 2,
    });
  expect(playbackRequests.filter((request) => request.kind === 'card-word')).toEqual([
    { kind: 'card-word', cardId: resilientId },
  ]);
  expect((await readFakeAudioStats(page)).activeSrc).toBe(wordAudioUrl);

  // Finishing auto-played word audio pauses ~300ms then auto-plays the current example on playback.
  await finishLastAudioPlayback(page);
  await expect.poll(async () => (await readFakeAudioStats(page)).activeSrc).toBe(exampleAudioUrl);
  expect(await readFakeMicStats(page)).toEqual({
    getUserMediaCalls: 2,
    trackStopCalls: 2,
    audioSessionType: 'playback',
    playedAudioCount: 3,
  });

  // Finishing auto-played example audio pauses ~300ms then auto-advances to CURRANT on playback.
  await finishLastAudioPlayback(page);
  await expect(shown(page).getByText(CURRANT.meaningZh, { exact: true })).toBeVisible();
  expect((await readFakeAudioStats(page)).activeSrc).toBeNull();
  await expect(button(page, 'Hold to speak')).toBeEnabled();
  expect(await readFakeMicStats(page)).toEqual({
    getUserMediaCalls: 2,
    trackStopCalls: 2,
    audioSessionType: 'playback',
    playedAudioCount: 3,
  });

  // Warming on CURRANT then hiding immediately stops the live track and restores playback;
  // returning to visible does not auto-warm.
  await shown(page).getByRole('button', { name: 'Play the full example' }).click();
  await expect.poll(() => readFakeMicStats(page)).toMatchObject({ playedAudioCount: 4 });
  await finishLastAudioPlayback(page);
  await expect
    .poll(() => readFakeMicStats(page))
    .toEqual({
      getUserMediaCalls: 3,
      trackStopCalls: 2,
      audioSessionType: 'auto',
      playedAudioCount: 4,
    });

  await setPageVisibility(page, 'hidden');
  await expect
    .poll(() => readFakeMicStats(page))
    .toEqual({
      getUserMediaCalls: 3,
      trackStopCalls: 3,
      audioSessionType: 'playback',
      playedAudioCount: 4,
    });

  await setPageVisibility(page, 'visible');
  const keyboardHold = button(page, 'Hold to speak');
  await expect(keyboardHold).toBeEnabled();
  expect(await readFakeMicStats(page)).toEqual({
    getUserMediaCalls: 3,
    trackStopCalls: 3,
    audioSessionType: 'playback',
    playedAudioCount: 4,
  });

  // Space hold acquires a fresh stream, auto-submits on release, stops its track, and plays word audio.
  await keyboardHold.focus();
  await page.keyboard.down(' ');
  await expect(shown(page).getByText(/Recording… 0:00/)).toBeVisible();
  await page.waitForTimeout(350);
  await page.keyboard.up(' ');
  await expect(
    shown(page).getByText('Correct · currant · Next review in 2 days', { exact: true }),
  ).toBeVisible();
  await expect
    .poll(() => readFakeMicStats(page))
    .toEqual({
      getUserMediaCalls: 4,
      trackStopCalls: 4,
      audioSessionType: 'playback',
      playedAudioCount: 5,
    });

  // Advancing to STICKY, warming via Play example, and closing Speak stops the warmed track and restores playback.
  await button(page, 'Next').click();
  await expect(shown(page).getByText(STICKY.meaningZh, { exact: true })).toBeVisible();
  await shown(page).getByRole('button', { name: 'Play the full example' }).click();
  await expect.poll(() => readFakeMicStats(page)).toMatchObject({ playedAudioCount: 6 });
  await finishLastAudioPlayback(page);
  await expect
    .poll(() => readFakeMicStats(page))
    .toEqual({
      getUserMediaCalls: 5,
      trackStopCalls: 4,
      audioSessionType: 'auto',
      playedAudioCount: 6,
    });

  await close(page);
  await expect
    .poll(() => readFakeMicStats(page))
    .toEqual({
      getUserMediaCalls: 5,
      trackStopCalls: 5,
      audioSessionType: 'playback',
      playedAudioCount: 6,
    });
});

test('Speak interrupts loading or playing example audio to record, and submits empty answers directly', async ({
  page: signInPage,
}, testInfo) => {
  const {
    page,
    cardIds: [resilientId, currantId, stickyId],
  } = await memberWithSeededCards(signInPage, 'review-speak-interrupt-empty', testInfo, [
    cardDueOnlyIn(RESILIENT, 'speak', 2, -60),
    cardDueOnlyIn(CURRANT, 'speak', 1, -50),
    cardDueOnlyIn(STICKY, 'speak', 1, -40),
  ]);

  let resilientExampleIds: string[] = [];
  let loadingExampleAttempts = 0;
  const loadingRequested = [deferred(), deferred()];
  const loadingReleased = [deferred(), deferred()];

  await routeTestPlayback(page, {
    holdWhen(body) {
      if (
        body.kind === 'card-example' &&
        body.cardId === resilientId &&
        body.exampleId === resilientExampleIds[0] &&
        loadingExampleAttempts < 2
      ) {
        const attempt = loadingExampleAttempts;
        loadingExampleAttempts += 1;
        return { requested: loadingRequested[attempt], released: loadingReleased[attempt] };
      }
      return null;
    },
  });
  await installFakeBrowserMic(page, [
    'transcript-blank',
    'transcript-blank',
    'transcript:Resilient.',
  ]);

  const toastViewport = page.locator('div[role="status"][aria-live="polite"]');

  try {
    const firstQuestion = await captureNextReviewQuestion<{
      cardId: string;
      examples: { id: string }[];
    }>(page, () => page.getByRole('button', { name: 'Speak, 3 due, 0 new' }).click());
    resilientExampleIds = firstQuestion.examples.map((example) => example.id);
    expect(resilientExampleIds).toHaveLength(2);
    await expect(page.getByRole('heading', { name: 'Speak', level: 1 })).toBeVisible();
    await expect(shown(page).getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();

    // 1. Holding Hold to speak (pointer) while Play example is loading aborts fetch, records, and auto-submits cleanly.
    await shown(page).getByRole('button', { name: 'Play the full example' }).click();
    await loadingRequested[0].promise;
    await expect(
      shown(page).getByRole('button', { name: 'Generating example audio' }),
    ).toBeVisible();
    const pointerHold = await beginSpeakHold(shown(page));
    await expect.poll(async () => (await readFakeAudioStats(page)).abortedPlaybackRequests).toBe(1);
    await page.waitForTimeout(350);
    await endSpeakHold(pointerHold);
    await expect(
      shown(page).getByText("Couldn't hear a word. Try again.", { exact: true }),
    ).toBeVisible();
    await expect(shown(page).getByRole('button', { name: 'Play the full example' })).toBeVisible();
    await expect(shown(page).getByRole('alert')).toHaveCount(0);
    await expect(shown(page).getByText("Audio isn't available right now.")).toHaveCount(0);
    await expect(toastViewport).toBeEmpty();
    loadingReleased[0].resolve();
    await page.waitForTimeout(50);
    expect((await readFakeAudioStats(page)).activeSrc).toBeNull();

    // 2. Holding Space (without calling blur) while Play example is loading aborts fetch, records, and auto-submits cleanly.
    const playExampleButton = shown(page).getByRole('button', { name: 'Play the full example' });
    await playExampleButton.click();
    await loadingRequested[1].promise;
    await expect(
      shown(page).getByRole('button', { name: 'Generating example audio' }),
    ).not.toBeFocused();
    await page.keyboard.down(' ');
    await expect(shown(page).getByText(/Recording… 0:00/)).toBeVisible();
    await expect.poll(async () => (await readFakeAudioStats(page)).abortedPlaybackRequests).toBe(2);
    await page.waitForTimeout(350);
    await page.keyboard.up(' ');
    await expect(
      shown(page).getByText("Couldn't hear a word. Try again.", { exact: true }),
    ).toBeVisible();
    await expect(shown(page).getByRole('alert')).toHaveCount(0);
    await expect(shown(page).getByText("Audio isn't available right now.")).toHaveCount(0);
    await expect(toastViewport).toBeEmpty();
    loadingReleased[1].resolve();
    await page.waitForTimeout(50);
    expect((await readFakeAudioStats(page)).activeSrc).toBeNull();

    // 3. Holding Space (without calling blur) while Play example is actively playing pauses audio, records, and auto-submits.
    await button(page, 'Next example').click();
    await expect(shown(page).getByText('2 / 2')).toBeVisible();
    await shown(page).getByRole('button', { name: 'Play the full example' }).click();
    const secondExampleUrl = exampleAudioUrl(resilientId, resilientExampleIds[1]);
    await expectActiveAudio(page, secondExampleUrl);
    await page.keyboard.down(' ');
    await expect(shown(page).getByText(/Recording… 0:00/)).toBeVisible();
    expect((await readFakeAudioStats(page)).activeSrc).toBeNull();
    expect((await readFakeAudioStats(page)).pausedSrcs).toContain(secondExampleUrl);
    await page.waitForTimeout(350);
    await page.keyboard.up(' ');
    await expect(
      shown(page).getByText('Correct · resilient · Next review in 4 days', { exact: true }),
    ).toBeVisible();
    await expect(shown(page).getByRole('alert')).toHaveCount(0);
    await expect(toastViewport).toBeEmpty();

    await expectActiveAudio(page, wordAudioUrl(resilientId));
    await button(page, 'Next').click();
    await expect(shown(page).getByText(CURRANT.meaningZh, { exact: true })).toBeVisible();
    await expect(topBar(page, 2, 0)).toBeVisible();

    // 4. Empty Speak submission via Submit button judges incorrect directly and runs auto-playback -> auto-advance.
    await expect(button(page, 'Hold to speak')).toBeVisible();
    await button(page, 'Submit').click();
    await expect(
      shown(page).getByText('currant · Try again in 10 mins', { exact: true }),
    ).toBeVisible();
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await expect(topBar(page, 1, 0)).toBeVisible();
    await expectNoExtraSpeakAudioUi(page);
    await expectWordThenExampleAutoAdvance(
      page,
      currantId,
      exampleAudioPattern(currantId),
      STICKY.meaningZh,
    );

    // 5. Empty Speak submission via Enter judges incorrect directly and auto-advances to No reviews due.
    await expect(button(page, 'Hold to speak')).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(
      shown(page).getByText('sticky · Try again in 10 mins', { exact: true }),
    ).toBeVisible();
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await expect(topBar(page, 0, 0)).toBeVisible();
    await expectNoExtraSpeakAudioUi(page);
    await expectWordThenExampleAutoAdvance(
      page,
      stickyId,
      exampleAudioPattern(stickyId),
      'No reviews due.',
    );
    await expect(shown(page).getByText('Next review in 10 mins.')).toBeVisible();
  } finally {
    loadingReleased[0].resolve();
    loadingReleased[1].resolve();
  }
});

test('Speak auto-plays word and selected example to next card, handles manual interrupts, degrades silently, and cleans up on close', async ({
  page: signInPage,
}, testInfo) => {
  const {
    page,
    cardIds: [resilientId, currantId, phishingId, perspectiveId, flexibleId, coatingId, stickyId],
  } = await memberWithSeededCards(signInPage, 'review-speak-auto-advance', testInfo, [
    cardDueOnlyIn(RESILIENT, 'speak', 2, -60),
    cardDueOnlyIn(CURRANT, 'speak', 1, -50),
    cardDueOnlyIn(PHISHING_RESISTANT, 'speak', 1, -40),
    cardDueOnlyIn(PERSPECTIVE, 'speak', 6, -30),
    FLEXIBLE,
    COATING,
    cardDueOnlyIn(STICKY, 'speak', 1, -10),
  ]);

  const stickyWordRequested = deferred();
  const stickyWordReleased = deferred();
  const playbackRequests = await routeTestPlayback(page, {
    unavailableWordCardIds: new Set([perspectiveId]),
    unavailableCardIds: new Set([flexibleId]),
    holdWhen: (body) =>
      body.kind === 'card-word' && body.cardId === stickyId
        ? { requested: stickyWordRequested, released: stickyWordReleased }
        : null,
  });

  await installFakeBrowserMic(page, [
    'transcript-blank',
    'transcript:Resilient.',
    'transcript:Current.',
    'transcript:Fishing resistant.',
    'transcript:perspective',
    'transcript:flexible',
    'transcript:coating',
    'transcript:sticky',
  ]);

  try {
    const resilientQuestion = await captureNextReviewQuestion<{
      cardId: string;
      examples: { id: string }[];
    }>(page, () => page.getByRole('button', { name: 'Speak, 7 due, 0 new' }).click());
    const secondResilientExampleId = resilientQuestion.examples[1]?.id;
    expect(secondResilientExampleId).toBeTruthy();
    await expect(page.getByRole('heading', { name: 'Speak', level: 1 })).toBeVisible();
    await expect(shown(page).getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();

    // 1. An invalid recording verdict must not request playback or auto-advance.
    await speakFakeAndSee(page, "Couldn't hear a word. Try again.");
    await page.waitForTimeout(350);
    await expect(shown(page).getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();
    expect(playbackRequests).toEqual([]);
    expect(await readFakeAudioStats(page)).toEqual({
      activeSrc: null,
      playedSrcs: [],
      pausedSrcs: [],
      abortedPlaybackRequests: 0,
    });

    // 2. Switching to example 2 before speaking plays word -> selected 2nd example -> auto-advances.
    await button(page, 'Next example').click();
    await expect(shown(page).getByText('2 / 2')).toBeVisible();
    await speakFakeAndSee(page, 'Correct · resilient · Next review in 4 days');
    await expectActiveAudio(page, wordAudioUrl(resilientId));
    expect(playbackRequests).toEqual([{ kind: 'card-word', cardId: resilientId }]);
    await expectNoExtraSpeakAudioUi(page);

    await finishLastAudioPlayback(page);
    await expectActiveAudio(page, exampleAudioUrl(resilientId, secondResilientExampleId));
    expect(playbackRequests).toEqual([
      { kind: 'card-word', cardId: resilientId },
      { kind: 'card-example', cardId: resilientId, exampleId: secondResilientExampleId },
    ]);

    await finishLastAudioPlayback(page);
    await expect(shown(page).getByText(CURRANT.meaningZh, { exact: true })).toBeVisible();
    expect((await readFakeAudioStats(page)).activeSrc).toBeNull();

    // 3. Clicking Next during auto-playback immediately interrupts audio and advances.
    await speakFakeAndSee(page, 'Correct · currant · Next review in 2 days');
    await expectInterruptedAdvance(
      page,
      currantId,
      playbackRequests,
      () => button(page, 'Next').click(),
      PHISHING_RESISTANT.meaningZh,
    );

    // 4. Clicking Play example during auto-playback cancels auto-advance until user clicks Next.
    await speakFakeAndSee(page, 'Correct · phishing-resistant · Next review in 2 days');
    await expectPlayExampleCancelsAutoAdvance(
      page,
      phishingId,
      PHISHING_RESISTANT.meaningZh,
      'Correct · phishing-resistant · Next review in 2 days',
      PERSPECTIVE.meaningZh,
    );

    // 5. Word 503 silently skips straight to example audio and auto-advances without any error UI.
    await speakFakeAndSee(page, 'Correct · perspective · Complete');
    await expectWordFailureSkipsToExample(
      page,
      perspectiveId,
      playbackRequests,
      () => expectNoExtraSpeakAudioUi(page),
      FLEXIBLE.meaningZh,
    );

    // 6. Both word and example 503 degrade silently, stay on result row ~1.5s, then auto-advance.
    await speakFakeAndSee(page, 'Correct · flexible · Next review in 2 days');
    await expectBothFailuresFallbackAdvance(
      page,
      flexibleId,
      playbackRequests,
      () => expectNoExtraSpeakAudioUi(page),
      COATING.meaningZh,
    );

    // 7. Closing Speak review while auto-playback is playing immediately pauses and cancels advancing.
    await speakFakeAndSee(page, 'Correct · coating · Next review in 2 days');
    await expectCloseStopsActivePlayback(page, coatingId, playbackRequests);

    // 8. Closing Speak review while an auto-playback request is in flight aborts it without playing.
    await page.getByRole('button', { name: 'Speak, 1 due, 0 new' }).click();
    await expect(page.getByRole('heading', { name: 'Speak', level: 1 })).toBeVisible();
    await expect(shown(page).getByText(STICKY.meaningZh, { exact: true })).toBeVisible();
    await expectCloseAbortsInFlightPlayback(page, stickyWordRequested, stickyWordReleased, () =>
      speakFakeAndSee(page, 'Correct · sticky · Next review in 2 days'),
    );
  } finally {
    stickyWordReleased.resolve();
  }
});

test('Spell submits empty and whitespace answers directly, plays word then selected example, and auto-advances', async ({
  page: signInPage,
}, testInfo) => {
  const {
    page,
    cardIds: [resilientId, currantId],
  } = await memberWithSeededCards(signInPage, 'review-spell-empty-auto', testInfo, [
    cardDueOnlyIn(RESILIENT, 'spell', 2, -60),
    cardDueOnlyIn(CURRANT, 'spell', 1, -50),
  ]);

  const playbackRequests = await routeTestPlayback(page);
  await installFakeBrowserMic(page, []);

  const resilientQuestion = await captureNextReviewQuestion<{
    cardId: string;
    examples: { id: string }[];
  }>(page, () => page.getByRole('button', { name: 'Spell, 2 due, 0 new' }).click());
  expect(resilientQuestion.examples).toHaveLength(2);
  const secondResilientExampleId = resilientQuestion.examples[1].id;
  await expect(page.getByRole('heading', { name: 'Spell', level: 1 })).toBeVisible();
  await expect(shown(page).getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();

  // 1. Switching to example 2 and pressing Enter on empty input submits directly, locks input,
  // plays word -> 2nd example, and auto-advances to CURRANT.
  await button(page, 'Next example').click();
  await expect(shown(page).getByText('2 / 2')).toBeVisible();
  const answer = shown(page).getByRole('textbox', { name: 'Your answer' });
  await page.keyboard.press('i');
  await expect(answer).toBeFocused();
  await expect(answer).toHaveValue('');
  await page.keyboard.press('Enter');
  await expect(
    shown(page).getByText('resilient · Try again in 10 mins', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Enter your answer.')).toHaveCount(0);
  await expect(answer).toHaveAttribute('readonly', '');
  await expect(topBar(page, 1, 0)).toBeVisible();
  await expectNoExtraSpellAudioUi(page);

  await expectWordThenExampleAutoAdvance(
    page,
    resilientId,
    exampleAudioUrl(resilientId, secondResilientExampleId),
    CURRANT.meaningZh,
  );
  expect(playbackRequests).toEqual([
    { kind: 'card-word', cardId: resilientId },
    { kind: 'card-example', cardId: resilientId, exampleId: secondResilientExampleId },
  ]);

  // The new card does not auto-play its example, unlocks input, and focuses it on fine-pointer desktops.
  await expect(answer).not.toHaveAttribute('readonly', '');
  await expect(answer).toHaveValue('');
  const hasFinePointer = await page.evaluate(
    () => window.matchMedia?.('(pointer: fine)').matches ?? false,
  );
  if (hasFinePointer) {
    await expect(answer).toBeFocused();
  }
  await page.waitForTimeout(200);
  expect((await readFakeAudioStats(page)).activeSrc).toBeNull();
  expect(playbackRequests).toHaveLength(2);

  // 2. Whitespace-only input submitted via Submit judges incorrect directly and auto-advances to empty state.
  await answer.fill('   ');
  await button(page, 'Submit').click();
  await expect(
    shown(page).getByText('currant · Try again in 10 mins', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Enter your answer.')).toHaveCount(0);
  await expect(answer).toHaveAttribute('readonly', '');
  await expect(topBar(page, 0, 0)).toBeVisible();
  await expectNoExtraSpellAudioUi(page);

  await expectWordThenExampleAutoAdvance(
    page,
    currantId,
    exampleAudioPattern(currantId),
    'No reviews due.',
  );
  await expect(shown(page).getByText('Next review in 10 mins.')).toBeVisible();
});

test('Spell handles manual interrupts, cancels auto-advance on interactions, degrades silently, and cleans up on close', async ({
  page: signInPage,
}, testInfo) => {
  const {
    page,
    cardIds: [
      resilientId,
      currantId,
      phishingId,
      stickyId,
      perspectiveId,
      allocateId,
      flexibleId,
      coatingId,
      sustainId,
      graduallyId,
    ],
  } = await memberWithSeededCards(signInPage, 'review-spell-auto-advance', testInfo, [
    cardDueOnlyIn(RESILIENT, 'spell', 2, -100),
    cardDueOnlyIn(CURRANT, 'spell', 1, -90),
    cardDueOnlyIn(PHISHING_RESISTANT, 'spell', 1, -80),
    cardDueOnlyIn(STICKY, 'spell', 1, -70),
    cardDueOnlyIn(PERSPECTIVE, 'spell', 6, -60),
    cardDueOnlyIn(ALLOCATE, 'spell', 1, -50),
    cardDueOnlyIn(FLEXIBLE, 'spell', 1, -40),
    cardDueOnlyIn(COATING, 'spell', 1, -30),
    cardDueOnlyIn(SUSTAIN, 'spell', 1, -20),
    cardDueOnlyIn(GRADUALLY, 'spell', 1, -10),
  ]);

  const graduallyWordRequested = deferred();
  const graduallyWordReleased = deferred();
  const playbackRequests = await routeTestPlayback(page, {
    unavailableWordCardIds: new Set([flexibleId]),
    unavailableCardIds: new Set([coatingId]),
    holdWhen: (body) =>
      body.kind === 'card-word' && body.cardId === graduallyId
        ? { requested: graduallyWordRequested, released: graduallyWordReleased }
        : null,
  });
  await installFakeBrowserMic(page, []);

  try {
    await page.getByRole('button', { name: 'Spell, 10 due, 0 new' }).click();
    await expect(page.getByRole('heading', { name: 'Spell', level: 1 })).toBeVisible();
    await expect(shown(page).getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();

    const answer = shown(page).getByRole('textbox', { name: 'Your answer' });

    // 1. Pressing Enter while focus stays on the read-only input immediately interrupts playback and advances.
    await page.keyboard.press('i');
    await expect(answer).toBeFocused();
    await page.keyboard.type('Resilient');
    await page.keyboard.press('Enter');
    await expect(
      shown(page).getByText('Correct · Next review in 4 days', { exact: true }),
    ).toBeVisible();
    await expect(answer).toBeFocused();
    await expect(answer).toHaveAttribute('readonly', '');
    await expectInterruptedAdvance(
      page,
      resilientId,
      playbackRequests,
      () => page.keyboard.press('Enter'),
      CURRANT.meaningZh,
    );

    // 2. Clicking Next during auto-playback immediately interrupts playback and advances.
    await answer.fill('currant');
    await submitAndSee(page, 'Correct · Next review in 2 days');
    await expectInterruptedAdvance(
      page,
      currantId,
      playbackRequests,
      () => button(page, 'Next').click(),
      PHISHING_RESISTANT.meaningZh,
    );

    // 3. Clicking Play example during auto-playback cancels auto-advance until manual Next.
    await answer.fill('phishing-resistant');
    await submitAndSee(page, 'Correct · Next review in 2 days');
    await expectPlayExampleCancelsAutoAdvance(
      page,
      phishingId,
      PHISHING_RESISTANT.meaningZh,
      'Correct · Next review in 2 days',
      STICKY.meaningZh,
    );

    // 4. Switching examples during auto-playback pauses playback and cancels auto-advance.
    await answer.fill('sticky');
    await submitAndSee(page, 'Correct · Next review in 2 days');
    await expectInteractionCancelsAutoAdvance(
      page,
      stickyId,
      playbackRequests,
      STICKY.meaningZh,
      'Correct · Next review in 2 days',
      async () => {
        await button(page, 'Next example').click();
        await expect(shown(page).getByText('2 / 2')).toBeVisible();
      },
      PERSPECTIVE.meaningZh,
    );

    // 5. Opening Select words during auto-playback pauses playback and cancels auto-advance.
    await answer.fill('perspective');
    await submitAndSee(page, 'Correct · Complete');
    await expectInteractionCancelsAutoAdvance(
      page,
      perspectiveId,
      playbackRequests,
      PERSPECTIVE.meaningZh,
      'Correct · Complete',
      async () => {
        await button(page, 'Select words for lookup').click();
        await expect(page.getByRole('dialog', { name: 'Select words' })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog', { name: 'Select words' })).toHaveCount(0);
      },
      ALLOCATE.meaningZh,
    );

    // 6. Clicking a word on the example during auto-playback pauses playback and cancels auto-advance.
    await answer.fill('allocate');
    await submitAndSee(page, 'Correct · Next review in 2 days');
    await expectInteractionCancelsAutoAdvance(
      page,
      allocateId,
      playbackRequests,
      ALLOCATE.meaningZh,
      'Correct · Next review in 2 days',
      async () => {
        await shown(page).locator('[data-word-start]', { hasText: 'school' }).click();
        const closeSheet = page.getByRole('button', { name: 'Close this explanation' });
        await expect(closeSheet).toBeVisible();
        await closeSheet.click();
        await expect(closeSheet).toHaveCount(0);
      },
      FLEXIBLE.meaningZh,
    );

    // 7. Word 503 silently skips straight to example audio and auto-advances without any error UI.
    await answer.fill('flexible');
    await submitAndSee(page, 'Correct · Next review in 2 days');
    await expectWordFailureSkipsToExample(
      page,
      flexibleId,
      playbackRequests,
      () => expectNoExtraSpellAudioUi(page),
      COATING.meaningZh,
    );

    // 8. Both word and example 503 degrade silently, stay on result row ~1.5s, then auto-advance.
    await answer.fill('coating');
    await submitAndSee(page, 'Correct · Next review in 2 days');
    await expectBothFailuresFallbackAdvance(
      page,
      coatingId,
      playbackRequests,
      () => expectNoExtraSpellAudioUi(page),
      SUSTAIN.meaningZh,
    );

    // 9. Closing Spell review while auto-playback is playing immediately pauses and cancels advancing.
    await answer.fill('sustain');
    await submitAndSee(page, 'Correct · Next review in 2 days');
    await expectCloseStopsActivePlayback(page, sustainId, playbackRequests);

    // 10. Closing Spell review while an auto-playback request is in flight aborts it without playing.
    await page.getByRole('button', { name: 'Spell, 1 due, 0 new' }).click();
    await expect(page.getByRole('heading', { name: 'Spell', level: 1 })).toBeVisible();
    await expect(shown(page).getByText(GRADUALLY.meaningZh, { exact: true })).toBeVisible();
    await expectCloseAbortsInFlightPlayback(
      page,
      graduallyWordRequested,
      graduallyWordReleased,
      async () => {
        await answer.fill('gradually');
        await submitAndSee(page, 'Correct · Next review in 2 days');
      },
    );
  } finally {
    graduallyWordReleased.resolve();
  }
});

test('Speak shows Starting feedback, cancels silently on drag-out, recovers on drag-back, and supports Space hold', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberWithCards(signInPage, 'review-speak-ux', testInfo, [
    { ...RESILIENT, progress: { speak: due, spell: complete, translate: complete } },
    CURRANT,
  ]);

  let speakSubmits = 0;
  page.on('request', (request) => {
    if (request.url().includes('/api/review/speak') && request.method() === 'POST') {
      speakSubmits += 1;
    }
  });

  const releasePlayback = await holdPendingPlayback(page);
  try {
    await page.getByRole('button', { name: 'Speak, 2 due, 0 new' }).click();
    await expect(page.getByRole('heading', { name: 'Speak', level: 1 })).toBeVisible();
    await expect(button(page, 'Hold to speak')).toBeEnabled();

    await installSpeakRecorder(page, [
      { kind: 'clip', payload: 'transcript-blank', durationSeconds: 1.2, deferStart: true },
      { kind: 'clip', payload: 'transcript:ship', durationSeconds: 1.5 },
      { kind: 'clip', payload: 'transcript:ship', durationSeconds: 2.1, deferStart: true },
      { kind: 'clip', payload: 'transcript:Resilient.', durationSeconds: 1.8 },
      { kind: 'clip', payload: 'transcript:Current.', durationSeconds: 2.4 },
    ]);

    const toastViewport = page.locator('div[role="status"][aria-live="polite"]');

    // 1. Deferred start: immediate `Starting…` feedback transitions into `Recording…` and auto-submits on release.
    const deferredHold = await beginSpeakStarting(shown(page));
    await expect(deferredHold).toHaveAttribute('aria-busy', 'true');
    await expect(shown(page).getByRole('button', { name: 'Play the full example' })).toBeDisabled();
    await expect(button(page, 'Submit')).toBeDisabled();
    await resolvePendingSpeakStart(page);
    await expect(shown(page).getByText('Recording… 0:00')).toBeVisible();
    await endSpeakHold(deferredHold);
    await expect(
      shown(page).getByText("Couldn't hear a word. Try again.", { exact: true }),
    ).toBeVisible();
    await expect(shown(page).getByText(/Recorded ·/)).toHaveCount(0);
    await expect(button(page, 'Hold to speak')).toBeEnabled();
    expect(speakSubmits).toBe(1);

    // 2. Dragging outside beyond 12px and releasing cancels silently without submitting or showing alerts.
    const cancelHold = await beginSpeakHold(shown(page));
    await dragSpeakHoldOutside(cancelHold);
    await expect(shown(page).getByRole('button', { name: 'Release to cancel' })).toBeVisible();
    await expect(shown(page).getByText(/Recording…/)).toHaveCount(0);
    await expect(shown(page).getByRole('button', { name: 'Play the full example' })).toBeDisabled();
    await expect(button(page, 'Submit')).toBeDisabled();
    await cancelSpeakHold(cancelHold);
    await expect(button(page, 'Hold to speak')).toBeEnabled();
    await expect(shown(page).getByRole('alert')).toHaveCount(0);
    await expect(toastViewport).toBeEmpty();
    expect(speakSubmits).toBe(1);

    // 3. Dragging outside during `Starting…` cancels silently with no too-short error or submission.
    const earlyCancelHold = await beginSpeakStarting(shown(page));
    await dragSpeakHoldOutside(earlyCancelHold);
    await expect(shown(page).getByRole('button', { name: 'Release to cancel' })).toBeVisible();
    await cancelSpeakHold(earlyCancelHold);
    await resolvePendingSpeakStart(page);
    await expect(button(page, 'Hold to speak')).toBeEnabled();
    await expect(shown(page).getByRole('alert')).toHaveCount(0);
    await expect(toastViewport).toBeEmpty();
    expect(speakSubmits).toBe(1);

    // 4. Dragging outside and moving back inside recovers recording and auto-submits on release.
    const recoverHold = await beginSpeakHold(shown(page));
    await dragSpeakHoldOutside(recoverHold);
    await expect(shown(page).getByRole('button', { name: 'Release to cancel' })).toBeVisible();
    await dragSpeakHoldInside(recoverHold);
    await expect(shown(page).getByText('Recording… 0:00')).toBeVisible();
    await endSpeakHold(recoverHold);
    await expect(
      shown(page).getByText('Correct · resilient · Next review in 4 days', { exact: true }),
    ).toBeVisible();
    expect(speakSubmits).toBe(2);

    // 5. Keyboard Space hold records and auto-submits directly on release.
    await button(page, 'Next').click();
    await expect(shown(page).getByText(CURRANT.meaningZh, { exact: true })).toBeVisible();
    const spaceHold = button(page, 'Hold to speak');
    await spaceHold.focus();
    await page.keyboard.down(' ');
    await expect(shown(page).getByText('Recording… 0:00')).toBeVisible();
    await page.keyboard.up(' ');
    await expect(
      shown(page).getByText('Correct · currant · Next review in 2 days', { exact: true }),
    ).toBeVisible();
    expect(speakSubmits).toBe(3);
  } finally {
    releasePlayback();
  }
});

test('Speak slide-out cancel during recording or Starting recovers cleanly on immediate second hold without false silence', async ({
  page: signInPage,
}, testInfo) => {
  const {
    page,
    cardIds: [resilientId, currantId],
  } = await memberWithSeededCards(signInPage, 'review-speak-cancel-recover', testInfo, [
    cardDueOnlyIn(RESILIENT, 'speak', 2, -60),
    cardDueOnlyIn(CURRANT, 'speak', 1, -50),
  ]);

  await routeTestPlayback(page);
  await installFakeBrowserMic(
    page,
    ['transcript:cancelled', 'transcript:Resilient.', 'transcript:Current.'],
    { taintUsedStreams: true, deferGetUserMediaCalls: [3] },
  );

  const speakRequests: Array<{ operationId: string | null; hasAudio: boolean }> = [];
  await page.route('**/api/review/speak', async (route) => {
    speakRequests.push(parseSpeakMultipart(route.request().postDataBuffer()));
    await route.continue();
  });

  const toastViewport = page.locator('div[role="status"][aria-live="polite"]');

  await page.getByRole('button', { name: 'Speak, 2 due, 0 new' }).click();
  await expect(page.getByRole('heading', { name: 'Speak', level: 1 })).toBeVisible();
  await expect(shown(page).getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();

  // 1. Drag-out cancel during recording tears down the tainted stream; immediate second hold acquires a fresh stream.
  const firstHold = await beginSpeakHold(shown(page));
  await dragSpeakHoldOutside(firstHold);
  await expect(shown(page).getByRole('button', { name: 'Release to cancel' })).toBeVisible();
  await cancelSpeakHold(firstHold);
  await expect(button(page, 'Hold to speak')).toBeEnabled();
  await expect(shown(page).getByRole('alert')).toHaveCount(0);
  await expect(toastViewport).toBeEmpty();
  expect(speakRequests).toHaveLength(0);
  await expect
    .poll(() => readFakeMicStats(page))
    .toMatchObject({ getUserMediaCalls: 1, trackStopCalls: 1, audioSessionType: 'playback' });

  await speakFakeAndSee(page, 'Correct · resilient · Next review in 4 days');
  expect(speakRequests).toHaveLength(1);
  expect(speakRequests[0].hasAudio).toBe(true);
  await expect(topBar(page, 1, 0)).toBeVisible();
  await expect
    .poll(() => readFakeMicStats(page))
    .toMatchObject({ getUserMediaCalls: 2, trackStopCalls: 2, audioSessionType: 'playback' });
  await expectWordThenExampleAutoAdvance(
    page,
    resilientId,
    exampleAudioPattern(resilientId),
    CURRANT.meaningZh,
  );

  // 2. Drag-out cancel during `Starting…` stops the late stream on resolution; immediate second hold succeeds.
  const startingHold = await beginSpeakStarting(shown(page));
  await dragSpeakHoldOutside(startingHold);
  await expect(shown(page).getByRole('button', { name: 'Release to cancel' })).toBeVisible();
  await cancelSpeakHold(startingHold);
  await resolvePendingFakeGetUserMedia(page);
  await expect(button(page, 'Hold to speak')).toBeEnabled();
  await expect(shown(page).getByRole('alert')).toHaveCount(0);
  await expect(toastViewport).toBeEmpty();
  expect(speakRequests).toHaveLength(1);
  await expect
    .poll(() => readFakeMicStats(page))
    .toMatchObject({ getUserMediaCalls: 3, trackStopCalls: 3, audioSessionType: 'playback' });

  await speakFakeAndSee(page, 'Correct · currant · Next review in 2 days');
  expect(speakRequests).toHaveLength(2);
  expect(speakRequests[1].hasAudio).toBe(true);
  await expect(topBar(page, 0, 0)).toBeVisible();
  await expect
    .poll(() => readFakeMicStats(page))
    .toMatchObject({ getUserMediaCalls: 4, trackStopCalls: 4, audioSessionType: 'playback' });
  await expectWordThenExampleAutoAdvance(
    page,
    currantId,
    exampleAudioPattern(currantId),
    'No reviews due.',
  );
});

test('Speak silent recording auto-submits an empty answer without audio and judges incorrect', async ({
  page: signInPage,
}, testInfo) => {
  const {
    page,
    cardIds: [resilientId],
  } = await memberWithSeededCards(signInPage, 'review-speak-silent', testInfo, [
    cardDueOnlyIn(RESILIENT, 'speak', 2, -60),
    cardDueOnlyIn(CURRANT, 'speak', 1, -50),
  ]);

  await routeTestPlayback(page);
  await installFakeBrowserMic(page, ['transcript:Resilient.'], { sampleValues: [0] });

  const speakRequests: Array<{ operationId: string | null; hasAudio: boolean }> = [];
  await page.route('**/api/review/speak', async (route) => {
    speakRequests.push(parseSpeakMultipart(route.request().postDataBuffer()));
    await route.continue();
  });

  await page.getByRole('button', { name: 'Speak, 2 due, 0 new' }).click();
  await expect(page.getByRole('heading', { name: 'Speak', level: 1 })).toBeVisible();
  await expect(shown(page).getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();

  await speakFakeAndSee(page, 'resilient · Try again in 10 mins');
  expect(speakRequests).toHaveLength(1);
  expect(speakRequests[0].operationId).toBeTruthy();
  expect(speakRequests[0].hasAudio).toBe(false);
  await expect(topBar(page, 1, 0)).toBeVisible();
  await expectNoExtraSpeakAudioUi(page);
  await expectWordThenExampleAutoAdvance(
    page,
    resilientId,
    exampleAudioPattern(resilientId),
    CURRANT.meaningZh,
  );
});

test('Speak 10-second auto-stop shows inline prompt inside bounds and cancels silently outside', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberWithCards(signInPage, 'review-speak-timeout', testInfo, [
    cardDueOnlyIn(RESILIENT, 'speak', 2, -60),
  ]);

  let speakSubmits = 0;
  page.on('request', (request) => {
    if (request.url().includes('/api/review/speak') && request.method() === 'POST') {
      speakSubmits += 1;
    }
  });

  const releasePlayback = await holdPendingPlayback(page);
  try {
    await page.getByRole('button', { name: 'Speak, 1 due, 0 new' }).click();
    await expect(page.getByRole('heading', { name: 'Speak', level: 1 })).toBeVisible();

    await installSpeakRecorder(page, [
      { kind: 'clip', payload: 'transcript:Resilient.', durationSeconds: 10 },
      { kind: 'clip', payload: 'transcript:Resilient.', durationSeconds: 10 },
      { kind: 'clip', payload: 'transcript:Resilient.', durationSeconds: 1.8 },
    ]);

    const toastViewport = page.locator('div[role="status"][aria-live="polite"]');

    // 1. Auto-stop while held inside bounds discards the clip and shows the inline timeout alert.
    await beginSpeakHold(shown(page));
    await triggerSpeakAutoStop(page);
    await expect(shown(page).getByRole('alert')).toHaveText(
      'Recording reached the 10s limit. Hold and try again.',
    );
    await expect(button(page, 'Hold to speak')).toBeEnabled();
    await expect(button(page, 'Submit')).toBeEnabled();
    expect(speakSubmits).toBe(0);

    // 2. Starting a new hold clears the alert; auto-stop while dragged outside cancels silently.
    const outsideHold = await beginSpeakHold(shown(page));
    await expect(shown(page).getByRole('alert')).toHaveCount(0);
    await dragSpeakHoldOutside(outsideHold);
    await expect(shown(page).getByRole('button', { name: 'Release to cancel' })).toBeVisible();
    await triggerSpeakAutoStop(page);
    await expect(button(page, 'Hold to speak')).toBeEnabled();
    await expect(shown(page).getByRole('alert')).toHaveCount(0);
    await expect(toastViewport).toBeEmpty();
    expect(speakSubmits).toBe(0);

    // 3. A subsequent normal hold auto-submits and succeeds.
    await speakScriptedAndSee(page, 'Correct · resilient · Next review in 4 days');
    expect(speakSubmits).toBe(1);
  } finally {
    releasePlayback();
  }
});

test('Speak auto-submit recovers from 503 and offline failures by retrying with the same operationId and audio', async ({
  page: signInPage,
}, testInfo) => {
  const {
    page,
    cardIds: [resilientId, currantId],
  } = await memberWithSeededCards(signInPage, 'review-speak-retry', testInfo, [
    cardDueOnlyIn(RESILIENT, 'speak', 2, -60),
    cardDueOnlyIn(CURRANT, 'speak', 1, -50),
  ]);

  const playbackRequests = await routeTestPlayback(page);
  await installFakeBrowserMic(page, []);

  const speakAttempts: Array<{ operationId: string | null; hasAudio: boolean }> = [];
  await page.route('**/api/review/speak', async (route) => {
    const attempt = speakAttempts.length + 1;
    speakAttempts.push(parseSpeakMultipart(route.request().postDataBuffer()));
    if (attempt === 1) {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'UNAVAILABLE',
            message: 'Temporary error',
            retryable: true,
            requestId: 'req_speak_503',
          },
        }),
      });
      return;
    }
    if (attempt === 3) {
      await route.abort('internetdisconnected');
      return;
    }
    await route.continue();
  });

  await page.getByRole('button', { name: 'Speak, 2 due, 0 new' }).click();
  await expect(page.getByRole('heading', { name: 'Speak', level: 1 })).toBeVisible();
  await expect(shown(page).getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();

  await installSpeakRecorder(page, [
    { kind: 'clip', payload: 'transcript:Resilient.', durationSeconds: 1.8 },
    { kind: 'clip', payload: 'transcript:Current.', durationSeconds: 1.8 },
  ]);

  // 1. Auto-submit hits 503: shows retryable toast, skips auto-advance, and Retry resends the same operationId with audio.
  await holdAndReleaseSpeak(shown(page));
  const toastViewport = page.locator('div[role="status"][aria-live="polite"]');
  await expect(toastViewport.getByText("Couldn't save your answer.")).toBeVisible();
  await expect(button(page, 'Hold to speak')).toBeEnabled();
  await expect(topBar(page, 2, 0)).toBeVisible();
  expect(playbackRequests).toEqual([]);
  expect(speakAttempts).toHaveLength(1);
  expect(speakAttempts[0].operationId).toBeTruthy();
  expect(speakAttempts[0].hasAudio).toBe(true);

  await toastViewport.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(
    shown(page).getByText('Correct · resilient · Next review in 4 days', { exact: true }),
  ).toBeVisible();
  expect(speakAttempts).toHaveLength(2);
  expect(speakAttempts[1]).toEqual(speakAttempts[0]);
  await expect(topBar(page, 1, 0)).toBeVisible();
  await expectActiveAudio(page, wordAudioUrl(resilientId));
  await button(page, 'Next').click();
  await expect(shown(page).getByText(CURRANT.meaningZh, { exact: true })).toBeVisible();

  // 2. Auto-submit hits offline (NO_RESPONSE): locks Hold, shows offline row + Retry, and Retry resends the same operationId with audio.
  await holdAndReleaseSpeak(shown(page));
  await expect(
    shown(page).getByText('Not saved. Reconnect to check the result.', { exact: true }),
  ).toBeVisible();
  await expect(button(page, 'Hold to speak')).toBeDisabled();
  await expect(button(page, 'Retry')).toBeEnabled();
  await expect(topBar(page, 1, 0)).toBeVisible();
  expect(playbackRequests.some((request) => request.cardId === currantId)).toBe(false);
  expect(speakAttempts).toHaveLength(3);
  expect(speakAttempts[2].operationId).toBeTruthy();
  expect(speakAttempts[2].hasAudio).toBe(true);

  await button(page, 'Retry').click();
  await expect(
    shown(page).getByText('Correct · currant · Next review in 2 days', { exact: true }),
  ).toBeVisible();
  expect(speakAttempts).toHaveLength(4);
  expect(speakAttempts[3]).toEqual(speakAttempts[2]);
  await expect(topBar(page, 0, 0)).toBeVisible();
  await expectActiveAudio(page, wordAudioUrl(currantId));
});

test('desktop keyboard shortcuts drive Speak, Spell and Translate reviews without a mouse', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberWithCards(signInPage, 'review-keyboard', testInfo);
  const exampleAudioUrl = 'https://audio.test/keyboard-example.wav';
  const wordAudioUrl = 'https://audio.test/keyboard-word.wav';
  await page.route('**/api/media/playback', (route) => {
    const body = route.request().postDataJSON() as PlaybackLocator;
    return route.fulfill(playbackJson(body.kind === 'card-word' ? wordAudioUrl : exampleAudioUrl));
  });
  await stubSilentAudio(page);
  await installFakeBrowserMic(page, ['transcript:Resilient.']);

  // Speak: enter via r + Enter, play example with e, verify bare Escape stays on Speak, verify
  // pressing p does nothing (no playback bar), hold Space globally (without focusing Hold to speak)
  // to record and auto-submit on release, interrupt word audio and advance with Enter, and return
  // to Vocabulary with Shift+Escape.
  await page.keyboard.press('r');
  await expect(page.locator('[data-review-mode="speak"]')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Speak', level: 1 })).toBeVisible();
  await expect(shown(page).getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();

  await page.keyboard.press('e');
  await expect.poll(async () => (await readFakeMicStats(page)).playedAudioCount).toBe(1);
  await finishLastAudioPlayback(page);

  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { name: 'Speak', level: 1 })).toBeVisible();

  await page.keyboard.press('p');
  await expect(shown(page).getByRole('button', { name: 'Play your recording' })).toHaveCount(0);
  expect((await readFakeMicStats(page)).playedAudioCount).toBe(1);

  await expect(button(page, 'Hold to speak')).not.toBeFocused();
  await page.keyboard.down(' ');
  await expect(shown(page).getByText(/Recording… 0:\d\d/)).toBeVisible();
  await page.waitForTimeout(350);
  await page.keyboard.up(' ');
  await expect(
    shown(page).getByText('Correct · resilient · Next review in 4 days', { exact: true }),
  ).toBeVisible();
  await expect(shown(page).getByText(/Recorded ·/)).toHaveCount(0);
  await expect(shown(page).getByRole('button', { name: 'Play your recording' })).toHaveCount(0);
  await expect.poll(async () => (await readFakeAudioStats(page)).activeSrc).toBe(wordAudioUrl);
  await expect.poll(async () => (await readFakeMicStats(page)).playedAudioCount).toBe(2);

  await page.keyboard.press('p');
  expect((await readFakeMicStats(page)).playedAudioCount).toBe(2);

  await page.keyboard.press('Enter');
  await expect(shown(page).getByText(STICKY.meaningZh, { exact: true })).toBeVisible();
  expect((await readFakeAudioStats(page)).activeSrc).toBeNull();
  expect((await readFakeAudioStats(page)).pausedSrcs).toContain(wordAudioUrl);

  await page.keyboard.press('Shift+Escape');
  await expect(page.getByRole('heading', { name: 'Vocabulary', level: 1 })).toBeVisible();
  await expect(page.locator('[data-review-mode="speak"]')).toBeFocused();

  // Spell: enter via r + ArrowRight + Enter; Shift+Enter inside Your answer replays the example
  // without submitting, Escape blurs without exiting, e/w/i work, Enter submits & advances, and
  // Shift+Escape returns to Vocabulary.
  await page.keyboard.press('r');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('[data-review-mode="spell"]')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Spell', level: 1 })).toBeVisible();
  await expect(shown(page).getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();

  const answer = shown(page).getByRole('textbox', { name: 'Your answer' });
  await page.keyboard.press('i');
  await expect(answer).toBeFocused();

  const beforeReplay = (await readFakeMicStats(page)).playedAudioCount;
  await page.keyboard.press('Shift+Enter');
  await expect
    .poll(async () => (await readFakeMicStats(page)).playedAudioCount)
    .toBe(beforeReplay + 1);
  await expect(answer).toBeFocused();
  await expect(button(page, 'Submit')).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(answer).not.toBeFocused();
  await expect(page.getByRole('heading', { name: 'Spell', level: 1 })).toBeVisible();

  await page.keyboard.press('e');
  await expect
    .poll(async () => (await readFakeMicStats(page)).playedAudioCount)
    .toBe(beforeReplay + 2);

  await page.keyboard.press('w');
  await expect(page.getByRole('dialog', { name: 'Select words' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Select words' })).toHaveCount(0);

  await page.keyboard.press('i');
  await expect(answer).toBeFocused();
  await page.keyboard.type('Resilient');
  const pausedWordBeforeSpell = (await readFakeAudioStats(page)).pausedSrcs.filter(
    (src) => src === wordAudioUrl,
  ).length;
  await page.keyboard.press('Enter');
  await expect(
    shown(page).getByText('Correct · Next review in 4 days', { exact: true }),
  ).toBeVisible();
  await expect(answer).toBeFocused();
  await expect(answer).toHaveAttribute('readonly', '');
  await expectActiveAudio(page, wordAudioUrl);
  await expect
    .poll(async () => (await readFakeMicStats(page)).playedAudioCount)
    .toBe(beforeReplay + 3);
  await page.keyboard.press('Enter');
  await expect(shown(page).getByText(STICKY.meaningZh, { exact: true })).toBeVisible();
  expect((await readFakeAudioStats(page)).activeSrc).toBeNull();
  expect(
    (await readFakeAudioStats(page)).pausedSrcs.filter((src) => src === wordAudioUrl).length,
  ).toBe(pausedWordBeforeSpell + 1);

  if (await answer.evaluate((element) => element === document.activeElement)) {
    await page.keyboard.press('Escape');
  }
  await page.keyboard.press('Shift+Escape');
  await expect(page.getByRole('heading', { name: 'Vocabulary', level: 1 })).toBeVisible();
  await expect(page.locator('[data-review-mode="spell"]')).toBeFocused();

  // Translate: enter via r + ArrowRight x2 + Enter; ArrowRight steps examples, w opens Select
  // words, 1–4 submits immediately, Enter advances Next, and Shift+Escape returns to Vocabulary.
  await page.keyboard.press('r');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('[data-review-mode="translate"]')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Translate', level: 1 })).toBeVisible();
  await expect(shown(page).getByText('1 / 2')).toBeVisible();

  await page.keyboard.press('ArrowRight');
  await expect(shown(page).getByText('2 / 2')).toBeVisible();

  await page.keyboard.press('w');
  await expect(page.getByRole('dialog', { name: 'Select words' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Select words' })).toHaveCount(0);

  const optionButtons = shown(page).getByRole('group', { name: 'Options' }).getByRole('button');
  const labels = await optionButtons.allTextContents();
  const wrongIndex = labels.findIndex((text) => text.startsWith(RESILIENT.wrongMeanings[0]));
  expect(wrongIndex).toBeGreaterThanOrEqual(0);
  await page.keyboard.press(String(wrongIndex + 1));
  await expect(
    shown(page).getByText(`${RESILIENT.meaningZh} · Try again in 10 mins`, { exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(shown(page).locator('p[lang="en"]')).toHaveText(STICKY.lemma);
  await expect(shown(page).getByText('Round 1')).toBeVisible();
  await expect(button(page, 'Submit')).toBeVisible();

  await page.keyboard.press('Shift+Escape');
  await expect(page.getByRole('heading', { name: 'Vocabulary', level: 1 })).toBeVisible();
  await expect(page.locator('[data-review-mode="translate"]')).toBeFocused();
});

// Dedicated vocabulary cards for pre-signed review audio and fallback E2E coverage so their
// site-wide `audio_assets` rows never collide with cards used by other parallel tests.
const LANTERN: ReviewCardSeed = {
  lemma: 'lantern',
  pos: 'noun',
  meaningZh: '灯笼；提灯',
  acceptedForms: ['lantern', 'lanterns'],
  examples: [
    'A warm lantern lit the stone path behind the cottage.',
    'Each brass lantern glowed softly in the evening mist.',
  ],
  wrongMeanings: ['河流；水流', '季节；时节', '工具；器具'],
};

const HARBOR: ReviewCardSeed = {
  lemma: 'harbor',
  pos: 'noun',
  meaningZh: '港口；避风港',
  acceptedForms: ['harbor', 'harbors'],
  examples: [
    'Fishing boats returned to the quiet harbor before dawn.',
    'A tall lighthouse marks the narrow harbor entrance.',
  ],
  wrongMeanings: ['高原；台地', '沙漠；荒漠', '森林；林地'],
};

const MEADOW: ReviewCardSeed = {
  lemma: 'meadow',
  pos: 'noun',
  meaningZh: '草地；牧场',
  acceptedForms: ['meadow', 'meadows'],
  examples: [
    'Wildflowers spread across the sunny meadow after rain.',
    'Cattle grazed peacefully along the green meadow edge.',
  ],
  wrongMeanings: ['桥梁；桥身', '隧道；地道', '码头；船坞'],
};

const COMPASS: ReviewCardSeed = {
  lemma: 'compass',
  pos: 'noun',
  meaningZh: '指南针；罗盘',
  acceptedForms: ['compass', 'compasses'],
  examples: [
    'Her pocket compass pointed north through the dense fog.',
    'Sailors relied on a steady compass across open water.',
  ],
  wrongMeanings: ['钟表；计时器', '秤砣；天平', '卷尺；标尺'],
};

const ORCHARD: ReviewCardSeed = {
  lemma: 'orchard',
  pos: 'noun',
  meaningZh: '果园',
  acceptedForms: ['orchard', 'orchards'],
  examples: ['Sweet apples ripened throughout the hillside orchard in autumn.'],
  wrongMeanings: ['池塘；水洼', '矿井；矿场', '车站；站点'],
};

const CANYON: ReviewCardSeed = {
  lemma: 'canyon',
  pos: 'noun',
  meaningZh: '峡谷',
  acceptedForms: ['canyon', 'canyons'],
  examples: ['Red cliffs rose high above the winding canyon floor.'],
  wrongMeanings: ['海湾；港湾', '岛屿；海岛', '瀑布；飞瀑'],
};

function cardDueInSpeakAndSpell(
  card: ReviewCardSeed,
  round: number,
  dueInMinutes: number,
): ReviewCardSeed {
  return {
    ...card,
    progress: {
      speak: { round, dueInMinutes },
      spell: { round, dueInMinutes },
      translate: complete,
    },
  };
}

type VerdictAudioItem = {
  url: string;
  expiresAt: string;
  durationMs: number;
};

type VerdictAudio = {
  word?: VerdictAudioItem;
  examples?: Record<string, VerdictAudioItem>;
};

type VerdictPayload = {
  result: 'correct' | 'incorrect' | 'invalid';
  answer?: string;
  audio?: VerdictAudio;
  examples?: { id: string; text: string }[];
};

function requiredStorageOrigin(): string {
  const origin = storageOriginFromEnv();
  expect(origin).toBeTruthy();
  const parsed = new URL(origin!);
  expect(parsed.pathname).toBe('/');
  expect(parsed.username).toBe('');
  expect(parsed.password).toBe('');
  expect(parsed.search).toBe('');
  return origin!;
}

async function readHeadPreconnectHrefs(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(document.head.querySelectorAll('link[rel="preconnect"]'), (el) =>
      el.getAttribute('href'),
    ).filter((href): href is string => href !== null),
  );
}

async function seedReadyCardAudio(card: ReviewCardSeed): Promise<{
  word: SeededSpeechAudio;
  examples: SeededSpeechAudio[];
}> {
  const word = await seedSpeechAudio(card.lemma, { state: 'ready', durationMs: 300 });
  const examples: SeededSpeechAudio[] = [];
  for (const example of card.examples) {
    examples.push(await seedSpeechAudio(example, { state: 'ready', durationMs: 300 }));
  }
  return { word, examples };
}

async function captureVerdict(
  page: Page,
  endpoint: '/api/review/speak' | '/api/review/submit',
  trigger: () => Promise<void>,
): Promise<VerdictPayload> {
  const responsePromise = page.waitForResponse(
    (response) =>
      response.url().includes(endpoint) &&
      response.request().method() === 'POST' &&
      response.status() === 200,
  );
  await trigger();
  const payload = (await (await responsePromise).json()) as { data: VerdictPayload };
  return payload.data;
}

function trackMediaPlaybackPosts(page: Page): PlaybackLocator[] {
  const calls: PlaybackLocator[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/media/playback') && request.method() === 'POST') {
      calls.push(request.postDataJSON() as PlaybackLocator);
    }
  });
  return calls;
}

async function speakBySpaceKey(page: Page, holdMs = 350): Promise<void> {
  const hold = button(page, 'Hold to speak');
  await expect(hold).toBeEnabled();
  await hold.focus();
  await page.keyboard.down(' ');
  await expect(shown(page).getByText(/Recording… 0:00/)).toBeVisible();
  if (holdMs > 0) {
    await page.waitForTimeout(holdMs);
  }
  await page.keyboard.up(' ');
}

function expectPresignedUrlFor(item: VerdictAudioItem | undefined, origin: string, key: string) {
  expect(item).toBeDefined();
  expect(item!.url.startsWith(`${origin}/`)).toBe(true);
  expect(item!.url).toContain(key);
  expect(Date.parse(item!.expiresAt)).toBeGreaterThan(Date.now());
  expect(item!.durationMs).toBeGreaterThan(0);
}

test('Speak and Spell pages emit S3 <link rel="preconnect"> in <head> while Translate omits it', async ({
  page: signInPage,
}, testInfo) => {
  const origin = requiredStorageOrigin();
  const bucket = process.env.S3_BUCKET ?? '';
  const page = await memberWithCards(signInPage, 'review-preconnect', testInfo);

  for (const [path, heading] of [
    ['/review/speak', 'Speak'],
    ['/review/spell', 'Spell'],
  ] as const) {
    await page.goto(path);
    await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
    const hrefs = await readHeadPreconnectHrefs(page);
    expect(hrefs).toContain(origin);
    if (bucket) {
      expect(hrefs.some((href) => href.includes(bucket))).toBe(false);
    }
  }

  await page.goto('/review/translate');
  await expect(page.getByRole('heading', { name: 'Translate', level: 1 })).toBeVisible();
  const translateHrefs = await readHeadPreconnectHrefs(page);
  expect(translateHrefs).not.toContain(origin);
});

test('Speak and Spell auto-play ready verdict audio from S3 and auto-advance with zero POST /api/media/playback calls', async ({
  page: signInPage,
}, testInfo) => {
  const origin = requiredStorageOrigin();
  const lanternAudio = await seedReadyCardAudio(LANTERN);
  const harborAudio = await seedReadyCardAudio(HARBOR);

  const page = await memberWithCards(signInPage, 'review-ready-audio', testInfo, [
    cardDueInSpeakAndSpell(LANTERN, 2, -60),
    cardDueInSpeakAndSpell(HARBOR, 1, -50),
  ]);

  const playbackPosts = trackMediaPlaybackPosts(page);
  const fetchedStorageKeys = new Set<string>();
  page.on('response', (response) => {
    if (response.url().startsWith(`${origin}/`) && response.ok()) {
      fetchedStorageKeys.add(new URL(response.url()).pathname);
    }
  });

  // 1. Speak: verdict attaches ready word and example presigned URLs; real audio plays word ->
  // selected 2nd example -> auto-advances to HARBOR, then empty Enter submit auto-advances to empty.
  const speakFirst = await captureNextReviewQuestion<{
    cardId: string;
    examples: { id: string }[];
  }>(page, () => page.getByRole('button', { name: 'Speak, 2 due, 0 new' }).click());
  await expect(page.getByRole('heading', { name: 'Speak', level: 1 })).toBeVisible();
  await expect(shown(page).getByText(LANTERN.meaningZh, { exact: true })).toBeVisible();
  await installSpeakRecorder(page, [
    { kind: 'clip', payload: 'transcript:Lantern.', durationSeconds: 1.5 },
  ]);

  await button(page, 'Next example').click();
  await expect(shown(page).getByText('2 / 2')).toBeVisible();
  const speakLanternVerdict = await captureVerdict(page, '/api/review/speak', () =>
    speakBySpaceKey(page, 0),
  );
  expect(speakLanternVerdict.result).toBe('correct');
  expectPresignedUrlFor(speakLanternVerdict.audio?.word, origin, lanternAudio.word.objectKey);
  expectPresignedUrlFor(
    speakLanternVerdict.audio?.examples?.[speakFirst.examples[1].id],
    origin,
    lanternAudio.examples[1].objectKey,
  );
  await expect(shown(page).getByText(HARBOR.meaningZh, { exact: true })).toBeVisible();
  expect([...fetchedStorageKeys].some((path) => path.includes(lanternAudio.word.objectKey))).toBe(
    true,
  );
  expect(
    [...fetchedStorageKeys].some((path) => path.includes(lanternAudio.examples[1].objectKey)),
  ).toBe(true);

  const speakHarborVerdict = await captureVerdict(page, '/api/review/speak', () =>
    page.keyboard.press('Enter'),
  );
  expect(speakHarborVerdict.result).toBe('incorrect');
  expectPresignedUrlFor(speakHarborVerdict.audio?.word, origin, harborAudio.word.objectKey);
  expect(Object.keys(speakHarborVerdict.audio?.examples ?? {})).toHaveLength(2);
  await expect(shown(page).getByText('No reviews due.')).toBeVisible();
  await expect(shown(page).getByText(/Next review in (10|11) mins\./)).toBeVisible();
  expect(playbackPosts).toEqual([]);
  await close(page);

  // 2. Spell: verdict attaches ready word and example presigned URLs; real audio plays and
  // auto-advances through both cards to No reviews due with zero /api/media/playback calls.
  await page.goto('/vocabulary');
  await expect(page.getByRole('heading', { name: 'Vocabulary', level: 1 })).toBeVisible();
  const spellFirst = await captureNextReviewQuestion<{
    cardId: string;
    examples: { id: string }[];
  }>(page, () => page.getByRole('button', { name: 'Spell, 2 due, 0 new' }).click());
  await expect(page.getByRole('heading', { name: 'Spell', level: 1 })).toBeVisible();
  await expect(shown(page).getByText(LANTERN.meaningZh, { exact: true })).toBeVisible();

  const answer = shown(page).getByRole('textbox', { name: 'Your answer' });
  await answer.fill('lantern');
  const spellLanternVerdict = await captureVerdict(page, '/api/review/submit', () =>
    page.keyboard.press('Enter'),
  );
  expect(spellLanternVerdict.result).toBe('correct');
  expectPresignedUrlFor(spellLanternVerdict.audio?.word, origin, lanternAudio.word.objectKey);
  expectPresignedUrlFor(
    spellLanternVerdict.audio?.examples?.[spellFirst.examples[0].id],
    origin,
    lanternAudio.examples[0].objectKey,
  );
  await expect(shown(page).getByText(HARBOR.meaningZh, { exact: true })).toBeVisible();

  await answer.fill('harbor');
  const spellHarborVerdict = await captureVerdict(page, '/api/review/submit', () =>
    button(page, 'Submit').click(),
  );
  expect(spellHarborVerdict.result).toBe('correct');
  expectPresignedUrlFor(spellHarborVerdict.audio?.word, origin, harborAudio.word.objectKey);
  await expect(shown(page).getByText('No reviews due.')).toBeVisible();
  expect(playbackPosts).toEqual([]);
  await expect(shown(page).getByRole('alert')).toHaveCount(0);
  await expect(page.locator('div[role="status"][aria-live="polite"]')).toBeEmpty();
});

async function runPartialAudioFallbackFlow(params: {
  page: Page;
  mode: 'speak' | 'spell';
  origin: string;
  orchardId: string;
  canyonId: string;
  orchardWordKey: string;
  canyonExampleKey: string;
  playbackRequests: PlaybackLocator[];
  submitOrchard: () => Promise<VerdictPayload>;
  submitCanyon: () => Promise<VerdictPayload>;
  checkUi: () => Promise<void>;
}): Promise<void> {
  const { page, mode, origin, orchardId, canyonId, playbackRequests } = params;
  const endpointHeading = mode === 'speak' ? 'Speak' : 'Spell';
  const entryButton = page.getByRole('button', { name: `${endpointHeading}, 2 due, 0 new` });
  const firstQuestion = await captureNextReviewQuestion<{
    cardId: string;
    examples: { id: string }[];
  }>(page, () => entryButton.click());
  const orchardExampleId = firstQuestion.examples[0]?.id ?? '';
  expect(orchardExampleId).toBeTruthy();
  await expect(page.getByRole('heading', { name: endpointHeading, level: 1 })).toBeVisible();
  await expect(shown(page).getByText(ORCHARD.meaningZh, { exact: true })).toBeVisible();

  // ORCHARD: word is ready (verdict presigned), example is pending (omitted -> fallback POST).
  const orchardVerdict = await params.submitOrchard();
  expectPresignedUrlFor(orchardVerdict.audio?.word, origin, params.orchardWordKey);
  expect(orchardVerdict.audio?.examples).toBeUndefined();
  await expectActiveAudio(page, orchardVerdict.audio!.word!.url);
  expect(playbackRequests).toEqual([]);
  await finishLastAudioPlayback(page);
  await expectActiveAudio(page, exampleAudioUrl(orchardId, orchardExampleId));
  expect(playbackRequests).toEqual([
    { kind: 'card-example', cardId: orchardId, exampleId: orchardExampleId },
  ]);
  await params.checkUi();
  await finishLastAudioPlayback(page);
  await expect(shown(page).getByText(CANYON.meaningZh, { exact: true })).toBeVisible();

  // CANYON: word is missing (omitted -> fallback POST), example is ready (verdict presigned).
  const canyonVerdict = await params.submitCanyon();
  expect(canyonVerdict.audio?.word).toBeUndefined();
  const canyonExampleAudio = Object.values(canyonVerdict.audio?.examples ?? {})[0];
  expectPresignedUrlFor(canyonExampleAudio, origin, params.canyonExampleKey);
  await expectActiveAudio(page, wordAudioUrl(canyonId));
  expect(playbackRequests).toEqual([
    { kind: 'card-example', cardId: orchardId, exampleId: orchardExampleId },
    { kind: 'card-word', cardId: canyonId },
  ]);
  await finishLastAudioPlayback(page);
  await expectActiveAudio(page, canyonExampleAudio!.url);
  expect(playbackRequests).toEqual([
    { kind: 'card-example', cardId: orchardId, exampleId: orchardExampleId },
    { kind: 'card-word', cardId: canyonId },
  ]);
  await params.checkUi();
  await finishLastAudioPlayback(page);
  await expect(shown(page).getByText('No reviews due.')).toBeVisible();
}

test('Speak and Spell fall back to POST /api/media/playback only for pending or missing audio without error UI', async ({
  page: signInPage,
}, testInfo) => {
  const origin = requiredStorageOrigin();
  const orchardWord = await seedSpeechAudio(ORCHARD.lemma, { state: 'ready', durationMs: 300 });
  await seedSpeechAudio(ORCHARD.examples[0], { state: 'pending' });
  const canyonExample = await seedSpeechAudio(CANYON.examples[0], {
    state: 'ready',
    durationMs: 300,
  });

  const {
    page,
    cardIds: [orchardId, canyonId],
  } = await memberWithSeededCards(signInPage, 'review-unready-fallback', testInfo, [
    cardDueInSpeakAndSpell(ORCHARD, 2, -60),
    cardDueInSpeakAndSpell(CANYON, 1, -50),
  ]);

  const playbackRequests = await routeTestPlayback(page);
  await installFakeBrowserMic(page, []);
  await installSpeakRecorder(page, [
    { kind: 'clip', payload: 'transcript:Orchard.', durationSeconds: 1.5 },
    { kind: 'clip', payload: 'transcript:Canyon.', durationSeconds: 1.5 },
  ]);

  await runPartialAudioFallbackFlow({
    page,
    mode: 'speak',
    origin,
    orchardId,
    canyonId,
    orchardWordKey: orchardWord.objectKey,
    canyonExampleKey: canyonExample.objectKey,
    playbackRequests,
    submitOrchard: () =>
      captureVerdict(page, '/api/review/speak', () => holdAndReleaseSpeak(shown(page))),
    submitCanyon: () =>
      captureVerdict(page, '/api/review/speak', () => holdAndReleaseSpeak(shown(page))),
    checkUi: () => expectNoExtraSpeakAudioUi(page),
  });

  // Reload Vocabulary so Spell starts with a cold speech URL cache.
  playbackRequests.length = 0;
  await page.goto('/vocabulary');
  await expect(page.getByRole('heading', { name: 'Vocabulary', level: 1 })).toBeVisible();
  await installFakeBrowserMic(page, []);
  const answer = shown(page).getByRole('textbox', { name: 'Your answer' });

  await runPartialAudioFallbackFlow({
    page,
    mode: 'spell',
    origin,
    orchardId,
    canyonId,
    orchardWordKey: orchardWord.objectKey,
    canyonExampleKey: canyonExample.objectKey,
    playbackRequests,
    submitOrchard: async () => {
      await answer.fill('orchard');
      return captureVerdict(page, '/api/review/submit', () => button(page, 'Submit').click());
    },
    submitCanyon: async () => {
      await answer.fill('canyon');
      return captureVerdict(page, '/api/review/submit', () => button(page, 'Submit').click());
    },
    checkUi: () => expectNoExtraSpellAudioUi(page),
  });
});

async function runPresignedInterruptionFlow(params: {
  page: Page;
  mode: 'speak' | 'spell';
  origin: string;
  playbackPosts: readonly PlaybackLocator[];
  submitCard: (lemma: string) => Promise<VerdictPayload>;
  expectedResult: (lemma: string, wait: string) => string;
}): Promise<void> {
  const { page, mode, origin, playbackPosts } = params;
  const heading = mode === 'speak' ? 'Speak' : 'Spell';
  await page.getByRole('button', { name: `${heading}, 4 due, 0 new` }).click();
  await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
  await expect(shown(page).getByText(LANTERN.meaningZh, { exact: true })).toBeVisible();

  // 1. Clicking Next during pre-signed word playback pauses audio and advances without playing example.
  const lanternVerdict = await params.submitCard(LANTERN.lemma);
  const lanternWordUrl = lanternVerdict.audio?.word?.url ?? '';
  expect(lanternWordUrl.startsWith(`${origin}/`)).toBe(true);
  await expectActiveAudio(page, lanternWordUrl);
  await button(page, 'Next').click();
  await expect(shown(page).getByText(HARBOR.meaningZh, { exact: true })).toBeVisible();
  expect((await readFakeAudioStats(page)).activeSrc).toBeNull();
  expect((await readFakeAudioStats(page)).pausedSrcs).toContain(lanternWordUrl);

  // 2. Clicking Play example during pre-signed word playback plays the cached presigned example
  // with zero /api/media/playback calls and cancels auto-advance until manual Next.
  const harborVerdict = await params.submitCard(HARBOR.lemma);
  const harborWordUrl = harborVerdict.audio?.word?.url ?? '';
  const harborExampleUrls = Object.values(harborVerdict.audio?.examples ?? {}).map((e) => e.url);
  expect(harborWordUrl.startsWith(`${origin}/`)).toBe(true);
  expect(harborExampleUrls).toHaveLength(2);
  await expectActiveAudio(page, harborWordUrl);
  await shown(page).getByRole('button', { name: 'Play the full example' }).click();
  await expect
    .poll(async () => {
      const src = (await readFakeAudioStats(page)).activeSrc;
      return src !== null && harborExampleUrls.includes(src);
    })
    .toBe(true);
  expect((await readFakeAudioStats(page)).pausedSrcs).toContain(harborWordUrl);
  await finishLastAudioPlayback(page);
  await page.waitForTimeout(600);
  await expect(shown(page).getByText(HARBOR.meaningZh, { exact: true })).toBeVisible();
  await expect(
    shown(page).getByText(params.expectedResult(HARBOR.lemma, '2 days'), { exact: true }),
  ).toBeVisible();
  await button(page, 'Next').click();
  await expect(shown(page).getByText(MEADOW.meaningZh, { exact: true })).toBeVisible();

  // 3. Switching example during pre-signed word playback pauses audio and cancels auto-advance.
  const meadowVerdict = await params.submitCard(MEADOW.lemma);
  const meadowWordUrl = meadowVerdict.audio?.word?.url ?? '';
  expect(meadowWordUrl.startsWith(`${origin}/`)).toBe(true);
  await expectActiveAudio(page, meadowWordUrl);
  await button(page, 'Next example').click();
  await expect(shown(page).getByText('2 / 2')).toBeVisible();
  expect((await readFakeAudioStats(page)).activeSrc).toBeNull();
  expect((await readFakeAudioStats(page)).pausedSrcs).toContain(meadowWordUrl);
  await page.waitForTimeout(600);
  await expect(shown(page).getByText(MEADOW.meaningZh, { exact: true })).toBeVisible();
  await expect(
    shown(page).getByText(params.expectedResult(MEADOW.lemma, '2 days'), { exact: true }),
  ).toBeVisible();
  await button(page, 'Next').click();
  await expect(shown(page).getByText(COMPASS.meaningZh, { exact: true })).toBeVisible();

  // 4. Leaving the review page during pre-signed word playback pauses audio and cancels auto-advance.
  const compassVerdict = await params.submitCard(COMPASS.lemma);
  const compassWordUrl = compassVerdict.audio?.word?.url ?? '';
  expect(compassWordUrl.startsWith(`${origin}/`)).toBe(true);
  await expectActiveAudio(page, compassWordUrl);
  await close(page);
  expect((await readFakeAudioStats(page)).activeSrc).toBeNull();
  expect((await readFakeAudioStats(page)).pausedSrcs).toContain(compassWordUrl);
  await page.waitForTimeout(400);
  await expect(page.getByRole('heading', { name: 'Vocabulary', level: 1 })).toBeVisible();
  expect(playbackPosts).toEqual([]);
}

test('manual Next, Play example, example switch, and leaving cleanly interrupt pre-signed playback in Speak and Spell', async ({
  page: signInPage,
}, testInfo) => {
  const origin = requiredStorageOrigin();
  for (const card of [LANTERN, HARBOR, MEADOW, COMPASS]) {
    await seedReadyCardAudio(card);
  }

  const page = await memberWithCards(signInPage, 'review-presigned-interrupt', testInfo, [
    cardDueInSpeakAndSpell(LANTERN, 2, -60),
    cardDueInSpeakAndSpell(HARBOR, 1, -50),
    cardDueInSpeakAndSpell(MEADOW, 1, -40),
    cardDueInSpeakAndSpell(COMPASS, 1, -30),
  ]);

  const playbackPosts = trackMediaPlaybackPosts(page);
  await installFakeBrowserMic(page, []);
  await installSpeakRecorder(page, [
    { kind: 'clip', payload: 'transcript:Lantern.', durationSeconds: 1.5 },
    { kind: 'clip', payload: 'transcript:Harbor.', durationSeconds: 1.5 },
    { kind: 'clip', payload: 'transcript:Meadow.', durationSeconds: 1.5 },
    { kind: 'clip', payload: 'transcript:Compass.', durationSeconds: 1.5 },
  ]);

  await runPresignedInterruptionFlow({
    page,
    mode: 'speak',
    origin,
    playbackPosts,
    submitCard: () =>
      captureVerdict(page, '/api/review/speak', () => holdAndReleaseSpeak(shown(page))),
    expectedResult: (lemma, wait) => `Correct · ${lemma} · Next review in ${wait}`,
  });

  await page.goto('/vocabulary');
  await expect(page.getByRole('heading', { name: 'Vocabulary', level: 1 })).toBeVisible();
  await installFakeBrowserMic(page, []);
  const answer = shown(page).getByRole('textbox', { name: 'Your answer' });

  await runPresignedInterruptionFlow({
    page,
    mode: 'spell',
    origin,
    playbackPosts,
    submitCard: async (lemma) => {
      await answer.fill(lemma);
      return captureVerdict(page, '/api/review/submit', () => button(page, 'Submit').click());
    },
    expectedResult: (_lemma, wait) => `Correct · Next review in ${wait}`,
  });

  expect(playbackPosts).toEqual([]);
});
