// Stand-ins for the component tests of the review screens: questions in the shapes the next
// question endpoint sends, answers of the submit endpoint, and routes for a fetch stand-in such
// as the vocabulary tests' standIn(). Only test files import this module.
import { act, fireEvent, screen } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import type { MockInstance } from 'vitest';
import { useReviewCounts } from '../../../lib/ui/review-counts.ts';
import { setSpeechElementFactory, type SpeechElement } from '../../../lib/ui/speech-audio.ts';
import type { ReviewableMode } from '../domain/schedule.ts';
import type {
  Question,
  ReviewAudio,
  SpeakQuestion,
  SpellQuestion,
  SubmitResult,
  TranslateQuestion,
} from './review-api.ts';
import { ReviewScreen } from './review-screen.tsx';

export const MEANING = '有适应力的；能迅速恢复的';

/** A request the fetch stand-in saw. */
export type Sent = { method: string; path: string; body: unknown };

/** Answers a request, or leaves it to the next route. */
export type ReviewRoute = (request: Sent) => Response | Promise<Response> | undefined;

const answerJson = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

/** The Speak question of the confirmed screens: `resilient` with two blanked examples. */
export function speakQuestion(change: Partial<SpeakQuestion> = {}): SpeakQuestion {
  return {
    cardId: 'card-1',
    mode: 'speak',
    nextRound: 3,
    pos: 'adjective',
    meaningZh: MEANING,
    examples: [
      {
        id: 'example-1',
        segments: [
          { start: 0, text: 'A ' },
          { gap: true },
          { start: 11, text: ' city can adapt to unexpected challenges.' },
        ],
      },
      {
        id: 'example-2',
        segments: [
          { start: 0, text: 'She remained ' },
          { gap: true },
          { start: 22, text: ' during a difficult first year abroad.' },
        ],
      },
    ],
    ...change,
  };
}

/** The Spell question of the confirmed screens: `resilient` hidden in two examples. */
export function spellQuestion(change: Partial<SpellQuestion> = {}): SpellQuestion {
  return {
    cardId: 'card-1',
    mode: 'spell',
    nextRound: 3,
    pos: 'adjective',
    meaningZh: MEANING,
    examples: [
      {
        id: 'example-1',
        segments: [
          { start: 0, text: 'A ' },
          { gap: true },
          { start: 11, text: ' city can adapt to unexpected challenges.' },
        ],
      },
      {
        id: 'example-2',
        segments: [
          { start: 0, text: 'She remained ' },
          { gap: true },
          { start: 22, text: ' during a difficult first year abroad.' },
        ],
      },
    ],
    ...change,
  };
}

/** The Translate question of the confirmed screens, the right option second. */
export function translateQuestion(change: Partial<TranslateQuestion> = {}): TranslateQuestion {
  return {
    cardId: 'card-1',
    mode: 'translate',
    nextRound: 3,
    lemma: 'resilient',
    pos: 'adjective',
    examples: [
      { id: 'example-1', text: 'A resilient city can adapt to unexpected challenges.' },
      { id: 'example-2', text: 'She remained resilient during a difficult first year abroad.' },
    ],
    options: [
      { id: 'option-1', pos: 'adjective', meaningZh: '持久的；持续很久的' },
      { id: 'option-2', pos: 'adjective', meaningZh: MEANING },
      { id: 'option-3', pos: 'adjective', meaningZh: '准确的；精确的' },
      { id: 'option-4', pos: 'adjective', meaningZh: '脆弱的；易受损的' },
    ],
    ...change,
  };
}

export const questionAnswer = (question: Question) =>
  answerJson(200, { data: { question, nextDueAt: null } });

export const noQuestionAnswer = (nextDueAt: string | null) =>
  answerJson(200, { data: { question: null, nextDueAt } });

/** The plain texts a Speak verdict carries for the question's examples. */
export const PLAIN_EXAMPLES = [
  { id: 'example-1', text: 'A resilient city can adapt to unexpected challenges.' },
  { id: 'example-2', text: 'She remained resilient during a difficult first year abroad.' },
];

/** A judged answer; right at round 3 by default. */
export const resultAnswer = (change: Partial<SubmitResult> = {}) =>
  answerJson(200, {
    data: {
      result: 'correct',
      answer: 'resilient',
      round: 3,
      dueAt: null,
      examples: PLAIN_EXAMPLES,
      ...change,
    },
  });

/** A Speak answer judged invalid (no recognizable word). */
export const speakInvalidAnswer = () => answerJson(200, { data: { result: 'invalid' } });

/** Answers the next question requests in turn with these answers; the last one repeats. */
export function nextRoute(...answers: (() => Response)[]): ReviewRoute {
  let asked = 0;
  return (request) => {
    if (request.path !== '/api/review/next') {
      return undefined;
    }
    const answer = answers[Math.min(asked, answers.length - 1)];
    asked += 1;
    return answer();
  };
}

/** Answers the submits with `answer`. */
export function submitRoute(answer: (request: Sent) => Response | Promise<Response>): ReviewRoute {
  return (request) => (request.path === '/api/review/submit' ? answer(request) : undefined);
}

/** Answers Speak audio submits with `answer`. */
export function speakSubmitRoute(
  answer: (request: Sent) => Response | Promise<Response>,
): ReviewRoute {
  return (request) => (request.path === '/api/review/speak' ? answer(request) : undefined);
}

export const submits = (sent: Sent[]) =>
  sent.filter((request) => request.path === '/api/review/submit');

export const speakSubmits = (sent: Sent[]) =>
  sent.filter((request) => request.path === '/api/review/speak');

export const nextRequests = (sent: Sent[]) =>
  sent.filter((request) => request.path === '/api/review/next');

export const countRequests = (sent: Sent[]) =>
  sent.filter((request) => request.path === '/api/review/counts');

/** A failed request that got no response, as when the device is offline. */
export function noResponse(): Response {
  throw new TypeError('Failed to fetch');
}

/** Reads the review counts the way the top bar does, so a test sees them asked for again. */
function CountsReader() {
  useReviewCounts();
  return null;
}

/** The review screen of a mode with a reader of the counts beside it. */
export function reviewPage(mode: ReviewableMode) {
  return (
    <>
      <ReviewScreen mode={mode} />
      <CountsReader />
    </>
  );
}

/** A response whose completion a test controls to simulate an in-flight request. */
export function deferredResponse(): {
  promise: Promise<Response>;
  resolve: (response: Response) => void;
} {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function LeaveableReview({ mode, destination }: { mode: ReviewableMode; destination?: ReactNode }) {
  const [left, setLeft] = useState(false);
  return (
    <>
      {left ? (
        <>
          <div>Other page</div>
          {destination}
        </>
      ) : (
        <>
          <ReviewScreen mode={mode} />
          <button type="button" onClick={() => setLeft(true)}>
            Leave review
          </button>
        </>
      )}
      <CountsReader />
    </>
  );
}

/** A review screen the test can leave for another page while the cache, counts and notices stay. */
export function leaveableReviewPage(mode: ReviewableMode, destination?: ReactNode) {
  return <LeaveableReview mode={mode} destination={destination} />;
}

/** Leaves the review page, resolves the in-flight submit, and waits for async handlers to settle. */
export async function leaveAndSettle(
  resolve: (response: Response) => void,
  response: Response,
): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: 'Leave review' }));
  await screen.findByText('Other page');
  await act(async () => {
    resolve(response);
    await new Promise((done) => setTimeout(done, 20));
  });
}

/** Deterministic stand-in for HTMLAudioElement used by review speech tests. */
export class FakeSpeech extends EventTarget implements SpeechElement {
  private _src = '';
  srcAssignments: string[] = [];
  preload = '';
  loadCount = 0;
  removedAttributes: string[] = [];
  playCalls: string[] = [];
  pauseCount = 0;
  nextPlayError: Error | null = null;

  get src(): string {
    return this._src;
  }

  set src(value: string) {
    this._src = value;
    this.srcAssignments.push(value);
  }

  play(): Promise<void> {
    this.playCalls.push(this._src);
    if (this._src !== '' && this.nextPlayError) {
      const error = this.nextPlayError;
      this.nextPlayError = null;
      return Promise.reject(error);
    }
    return Promise.resolve();
  }

  pause(): void {
    this.pauseCount += 1;
  }

  load(): void {
    this.loadCount += 1;
  }

  removeAttribute(name: string): void {
    this.removedAttributes.push(name);
    if (name === 'src') {
      this._src = '';
    }
  }
}

/** Installs a dual-slot speech factory returning two distinct FakeSpeech instances. */
export function installDualSpeechSlots(): [FakeSpeech, FakeSpeech] {
  const pair: [FakeSpeech, FakeSpeech] = [new FakeSpeech(), new FakeSpeech()];
  let created = 0;
  setSpeechElementFactory(() => {
    const next = pair[created] ?? new FakeSpeech();
    created += 1;
    return next;
  });
  return pair;
}

/** Builds a server-shaped `audio` payload for Speak/Spell verdict responses in tests. */
export function readyCardAudio(
  cardId = 'card-1',
  options: { word?: boolean; exampleIds?: readonly string[]; expiresAt?: string } = {},
): ReviewAudio {
  const expiresAt = options.expiresAt ?? futureExpiry();
  const audio: ReviewAudio = {};
  if (options.word !== false) {
    audio.word = {
      url: `https://audio.test/word-${cardId}.mp3`,
      expiresAt,
      durationMs: 750,
    };
  }
  const exampleIds = options.exampleIds ?? ['example-1', 'example-2'];
  if (exampleIds.length > 0) {
    audio.examples = Object.fromEntries(
      exampleIds.map((exampleId) => [
        exampleId,
        {
          url: `https://audio.test/ex-${cardId}-${exampleId}.mp3`,
          expiresAt,
          durationMs: 1850,
        },
      ]),
    );
  }
  return audio;
}

export function futureExpiry(): string {
  return new Date(Date.now() + 10 * 60 * 1000).toISOString();
}

export function playbackRequests(sent: Array<{ path: string; body: unknown }>) {
  return sent.filter((request) => request.path === '/api/media/playback');
}

export function lastPlaybackSignal(
  fetchMock: MockInstance<typeof window.fetch>,
): AbortSignal | undefined {
  const calls = fetchMock.mock.calls.filter(
    ([input]) => new URL(String(input), window.location.href).pathname === '/api/media/playback',
  );
  return calls[calls.length - 1]?.[1]?.signal ?? undefined;
}

export function cardWordUrlRoute(
  override?: (body: {
    kind?: string;
    cardId?: string;
    exampleId?: string;
  }) => Response | Promise<Response> | undefined,
): ReviewRoute {
  return (request) => {
    if (request.path !== '/api/media/playback') {
      return undefined;
    }
    const body =
      (request.body as { kind?: string; cardId?: string; exampleId?: string } | undefined) ?? {};
    const custom = override?.(body);
    if (custom !== undefined) {
      return custom;
    }
    if (body.kind === 'card-word') {
      return answerJson(200, {
        data: {
          url: `https://audio.test/word-${body.cardId ?? 'unknown'}.mp3`,
          expiresAt: futureExpiry(),
          durationMs: 1,
        },
      });
    }
    return answerJson(200, {
      data: {
        url: `https://audio.test/ex-${body.cardId ?? 'unknown'}-${body.exampleId ?? '1'}.mp3`,
        expiresAt: futureExpiry(),
        durationMs: 1,
      },
    });
  };
}
